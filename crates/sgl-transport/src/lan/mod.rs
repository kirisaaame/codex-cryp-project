//! One normal room per inherited control pipe. No ticket enters the room actor.
mod control;
#[cfg(test)]
mod tests;
pub use control::start;

use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use sgl_protocol::{Action, JoinRoomResult, Request, Status, Uuid};
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::{mpsc, oneshot, watch},
    time::Instant,
};
use zeroize::Zeroizing;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Issue {
    server_instance_id: Uuid,
    reservation_id: Uuid,
    seat: u8,
    mode: String,
    target_room_id: Option<Uuid>,
    ttl_ms: u64,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Event {
    Ready {
        server_instance_id: Uuid,
        pid: u32,
        port: u16,
        address: std::net::Ipv4Addr,
    },
    Ticket {
        server_instance_id: Uuid,
        reservation_id: Uuid,
        ticket: [u8; 32],
    },
    Released {
        server_instance_id: Uuid,
        reservation_id: Uuid,
    },
    Joined {
        server_instance_id: Uuid,
        reservation_id: Uuid,
        room_id: Uuid,
        seat: u8,
    },
    Departed {
        server_instance_id: Uuid,
        seat: u8,
    },
}

enum Stage {
    Issued(Zeroizing<[u8; 32]>),
    Bound(Uuid),
    Joining(Uuid, Uuid),
}

struct Slot {
    id: Uuid,
    target: Option<Uuid>,
    until: Instant,
    stage: Stage,
    // Dropping the sender interrupts even an idle, already redeemed connection.
    committed: Option<oneshot::Sender<()>>,
}
impl Slot {
    fn owns(&self, connection: Uuid) -> bool {
        matches!(self.stage, Stage::Bound(c) | Stage::Joining(c, _) if c == connection)
    }
}

#[derive(Default)]
struct State {
    room: Option<Uuid>,
    seats: [Option<Uuid>; 2],
    slot: Option<Slot>,
    used: HashSet<Uuid>,
    closed: bool,
}

pub(crate) struct Gate {
    pub(crate) instance: Uuid,
    state: Mutex<State>,
    events: mpsc::Sender<Event>,
    failed: watch::Sender<bool>,
}

impl Gate {
    pub(crate) fn fail(&self) {
        self.failed.send_replace(true);
    }

    fn emit(&self, event: Event) {
        if self.events.try_send(event).is_err() {
            self.failed.send_replace(true);
        }
    }
    fn released(&self, reservation_id: Uuid) {
        self.emit(Event::Released {
            server_instance_id: self.instance,
            reservation_id,
        });
    }

    fn issue(self: &Arc<Self>, req: Issue) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        let id = req.reservation_id;
        // IDs are never renewed within a launch, even after a failed redemption.
        ensure!(req.server_instance_id == self.instance && id.get_version_num() == 4);
        ensure!(state.used.len() < 4096 && state.used.insert(id));
        let expected = if state.room.is_some() {
            (2, "join")
        } else {
            (1, "create")
        };
        if state.closed
            || state.seats[1].is_some()
            || state.slot.is_some()
            || (req.seat, req.mode.as_str()) != expected
            || req.target_room_id != state.room
            || !(1..=45_000).contains(&req.ttl_ms)
        {
            self.released(id);
            return Ok(());
        }
        let until = Instant::now() + Duration::from_millis(req.ttl_ms);
        let mut ticket = Zeroizing::new([0; 32]);
        getrandom::fill(&mut *ticket).map_err(|_| anyhow::anyhow!("random source"))?;
        self.emit(Event::Ticket {
            server_instance_id: self.instance,
            reservation_id: id,
            ticket: *ticket,
        });
        state.slot = Some(Slot {
            id,
            target: state.room,
            until,
            stage: Stage::Issued(ticket),
            committed: None,
        });
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::time::sleep_until(until).await;
            if let Some(gate) = weak.upgrade() {
                gate.revoke(id);
            }
        });
        Ok(())
    }

    fn revoke(&self, id: Uuid) {
        let mut state = self.state.lock().unwrap();
        if state.slot.as_ref().is_some_and(|s| s.id == id) {
            state.slot.take();
            self.released(id);
        }
    }

    pub(crate) async fn redeem(
        &self,
        input: &mut (impl AsyncRead + Unpin),
        connection: Uuid,
    ) -> Result<oneshot::Receiver<()>> {
        let mut prefix = Zeroizing::new([0u8; 36]);
        input.read_exact(&mut *prefix).await?;
        ensure!(&prefix[..4] == b"LAC1");
        let mut state = self.state.lock().unwrap();
        let slot = state
            .slot
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("no reservation"))?;
        ensure!(Instant::now() < slot.until);
        ensure!(
            matches!(&slot.stage, Stage::Issued(key) if bool::from(key[..].ct_eq(&prefix[4..])))
        );
        let (tx, rx) = oneshot::channel();
        slot.stage = Stage::Bound(connection);
        slot.committed = Some(tx);
        Ok(rx)
    }

    pub(crate) fn authorize(&self, connection: Uuid, req: &Request, hello: bool) -> Result<()> {
        let Request::Game(cmd) = req else {
            anyhow::bail!("game only")
        };
        let mut state = self.state.lock().unwrap();
        if hello {
            ensure!(matches!(cmd.action, Action::Hello { .. }) && cmd.server_instance_id.is_none());
        } else {
            ensure!(cmd.server_instance_id == Some(self.instance));
        }
        if state.seats.contains(&Some(connection)) {
            ensure!(!matches!(
                cmd.action,
                Action::JoinRoom { .. } | Action::Hello { .. }
            ));
            return Ok(());
        }
        let slot = state
            .slot
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("no pending seat"))?;
        ensure!(
            Instant::now() < slot.until && matches!(slot.stage, Stage::Bound(c) if c == connection)
        );
        if !hello {
            let Action::JoinRoom {
                mode,
                target_room_id,
                experiment_run_id: None,
                ..
            } = &cmd.action
            else {
                anyhow::bail!("join required")
            };
            ensure!(
                *target_room_id == slot.target
                    && mode
                        == if slot.target.is_some() {
                            "join"
                        } else {
                            "create"
                        }
            );
            slot.stage = Stage::Joining(connection, cmd.command_id);
        }
        Ok(())
    }

    pub(crate) fn can_commit(&self, connection: Uuid) -> bool {
        self.state
            .lock()
            .unwrap()
            .slot
            .as_ref()
            .is_some_and(|slot| {
                Instant::now() < slot.until
                    && matches!(slot.stage, Stage::Joining(c, _) if c == connection)
            })
    }

    pub(crate) fn joined(
        &self,
        connection: Uuid,
        command: Option<Uuid>,
        result: &JoinRoomResult,
    ) -> bool {
        let mut state = self.state.lock().unwrap();
        let Some(slot) = state.slot.as_ref() else {
            return false;
        };
        let seat = if slot.target.is_some() { 2 } else { 1 };
        let Some(snap) = &result.snapshot else {
            return false;
        };
        if !matches!(slot.stage, Stage::Joining(c,id) if c == connection && Some(id) == command)
            || Instant::now() >= slot.until
            || !matches!(result.status, Status::Applied)
            || snap.scenario != "normal"
            || snap.experiment_run_id.is_some()
            || slot.target.is_some_and(|room| room != snap.room_id)
            || result.player_id != Some(snap.viewer_player_id)
            || !snap
                .players
                .iter()
                .any(|p| p.connected && p.player_id == snap.viewer_player_id && p.seat == seat)
            || (seat == 1) != (snap.host_player_id == snap.viewer_player_id)
        {
            return false;
        }
        let mut slot = state.slot.take().unwrap();
        state.room = Some(snap.room_id);
        state.seats[usize::from(seat - 1)] = Some(connection);
        self.emit(Event::Joined {
            server_instance_id: self.instance,
            reservation_id: slot.id,
            room_id: snap.room_id,
            seat,
        });
        let _ = slot.committed.take().unwrap().send(());
        true
    }

    pub(crate) fn seated(&self, connection: Uuid) -> bool {
        self.state.lock().unwrap().seats.contains(&Some(connection))
    }

    pub(crate) fn disconnect(&self, connection: Uuid) {
        let mut state = self.state.lock().unwrap();
        if let Some(index) = state.seats.iter().position(|c| *c == Some(connection)) {
            state.closed = true;
            state.seats[index] = None;
            self.emit(Event::Departed {
                server_instance_id: self.instance,
                seat: index as u8 + 1,
            });
        }
        if (state.closed || state.slot.as_ref().is_some_and(|s| s.owns(connection)))
            && let Some(slot) = state.slot.take()
        {
            self.released(slot.id);
        }
    }
}
