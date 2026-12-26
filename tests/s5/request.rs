//! Immutable attempts. Replaying a packet never rebuilds it from a newer snapshot.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sgl_protocol::{self as wire, Action, Request, Snapshot, Uuid};
use sgl_transport::ConnectionContext;

pub enum Intent<'a> {
    Join {
        name: &'a str,
        target: Option<Uuid>,
    },
    Ready(bool),
    Start,
    Play {
        card: Uuid,
        kind: &'a str,
        target: Uuid,
    },
    End,
    Restart,
    Sync,
    Leave,
}

pub struct Packet {
    pub(super) owner: ConnectionContext,
    pub(super) text: String,
    pub(super) id: Uuid,
    pub(super) reply: &'static str,
    pub(super) room: Option<Uuid>,
    pub(super) variant: &'static str,
}

impl Packet {
    pub fn id(&self) -> Uuid {
        self.id
    }

    /// Web control uses its own envelope and never carries a v1 room or battle ID.
    pub fn quick_start(owner: ConnectionContext, id: Uuid) -> Result<Self> {
        let text = json!({"web_demo_version":1, "type":"QuickStart", "command_id":id,
            "scenario":"normal", "display_name":"test-name"})
        .to_string();
        ensure!(
            matches!(wire::decode(&text), Ok(Request::Web(wire::Control::QuickStart { command_id, .. })) if command_id == id),
            "invalid QuickStart"
        );
        Ok(Self {
            owner,
            text,
            id,
            reply: "ControlResult",
            room: None,
            variant: "control",
        })
    }

    pub(super) fn build(
        owner: ConnectionContext,
        view: Option<&Snapshot>,
        id: Uuid,
        intent: Intent<'_>,
    ) -> Result<Self> {
        let mut message = json!({"protocol_version":1,"command_id":id,
            "server_instance_id":owner.server_instance_id,"room_id":null,
            "battle_id":null,"round":null,"payload":{}});
        let kind = if let Intent::Join { name, target } = intent {
            message["payload"] = json!({"mode":if target.is_some() {"join"} else {"create"},
                "display_name":name,"target_room_id":target,"experiment_run_id":null});
            "JoinRoom"
        } else {
            let s = view.context("need JoinRoomResult first")?;
            message["room_id"] = json!(s.room_id);
            if matches!(intent, Intent::Play { .. } | Intent::End | Intent::Restart) {
                message["battle_id"] = json!(s.battle_id);
                if !matches!(intent, Intent::Restart) {
                    message["round"] = json!(s.round);
                }
            }
            match intent {
                Intent::Ready(ready) => {
                    message["payload"] =
                        json!({"lobby_generation":s.lobby_generation,"ready":ready});
                    "SetReady"
                }
                Intent::Start => {
                    message["payload"] = json!({"lobby_generation":s.lobby_generation});
                    "StartBattle"
                }
                Intent::Play { card, kind, target } => {
                    message["payload"] =
                        json!({"card_instance_id":card,"target":{"kind":kind,"entity_id":target}});
                    "PlayCard"
                }
                Intent::End => "EndTurn",
                Intent::Restart => "RestartBattle",
                Intent::Sync => "SyncState",
                Intent::Leave => "LeaveRoom",
                Intent::Join { .. } => unreachable!(),
            }
        };
        message["type"] = json!(kind);
        Self::checked(owner, message)
    }

    // Deliberate negative test only. Never modify the saved original.
    pub fn change(&self, edit: impl FnOnce(&mut Value)) -> Result<Self> {
        let mut message: Value = serde_json::from_str(&self.text)?;
        edit(&mut message);
        let mut other = Self::checked(self.owner, message)?;
        ensure!(
            other.id == self.id
                && serde_json::from_str::<Value>(&other.text)?
                    != serde_json::from_str::<Value>(&self.text)?,
            "expected a changed same-ID request"
        );
        other.variant = "modified";
        Ok(other)
    }

    /// Reorder top-level keys on the wire without canonicalizing them back via Value.
    pub fn reordered(&self) -> Result<Self> {
        let message: Value = serde_json::from_str(&self.text)?;
        let mut fields = message
            .as_object()
            .context("expected object")?
            .iter()
            .map(|(k, v)| Ok(format!("{}:{}", serde_json::to_string(k)?, v)))
            .collect::<Result<Vec<_>>>()?;
        fields.reverse();
        let text = format!("{{{}}}", fields.join(","));
        ensure!(
            text != self.text && serde_json::from_str::<Value>(&text)? == message,
            "reordering must change bytes only"
        );
        ensure!(wire::decode(&text).is_ok(), "invalid reordered request");
        Ok(Self {
            owner: self.owner,
            text,
            id: self.id,
            reply: self.reply,
            room: self.room,
            variant: "reordered",
        })
    }

    fn checked(owner: ConnectionContext, message: Value) -> Result<Self> {
        let text = message.to_string();
        let Ok(Request::Game(cmd)) = wire::decode(&text) else {
            anyhow::bail!("invalid game request")
        };
        let (reply, room) = match cmd.action {
            Action::Hello { .. } => anyhow::bail!("Hello belongs to connect"),
            Action::JoinRoom { target_room_id, .. } => ("JoinRoomResult", target_room_id),
            Action::SyncState {} => ("StateUpdate", cmd.room_id),
            Action::LeaveRoom {} => ("LeaveRoomResult", cmd.room_id),
            _ => ("CommandResult", cmd.room_id),
        };
        Ok(Self {
            owner,
            text,
            id: cmd.command_id,
            reply,
            room,
            variant: "original",
        })
    }
}
