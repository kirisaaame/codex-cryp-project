//! Test observations, scoped to a single case. Reports contain aliases only.
use serde_json::{Value, json};
use sgl_protocol::Uuid;
use sgl_transport::ConnectionContext;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Instant,
};

#[derive(Default)]
struct Attempt {
    handled: bool,
    answered: bool,
}

#[derive(Default)]
struct Log {
    stream: bool,
    started: Option<Instant>,
    connections: HashMap<ConnectionContext, usize>,
    commands: HashMap<Uuid, usize>,
    rooms: HashMap<Uuid, usize>,
    battles: HashMap<Uuid, usize>,
    admitted: HashMap<ConnectionContext, Uuid>,
    attempts: HashMap<(ConnectionContext, Uuid), Vec<Attempt>>,
    entries: Vec<Value>,
}

#[derive(Clone, Default)]
pub struct Trace(Arc<Mutex<Log>>);

#[derive(Debug)]
pub enum Observation {
    HandlerCalled,
    Enqueued,
    Dequeued,
    Decided,
    Disconnected,
    Cleaned,
}

impl Trace {
    // Interleave alias-only observations with the room's log on a private pipe.
    pub fn stream(&self) {
        self.0.lock().unwrap().stream = true;
    }

    /// Only the captured S6 child uses this private pipe. Join the identifiers already
    /// emitted by the transport to the client's aliases, then discard them in memory.
    pub fn pipe_links(&self) {
        let log = self.0.lock().unwrap();
        for (ctx, alias) in &log.connections {
            println!(
                "b16_link=C{alias} {} {}",
                ctx.server_instance_id, ctx.connection_id
            );
        }
        for (id, alias) in &log.commands {
            println!("b16_link=Q{alias} {id}");
        }
        for (id, alias) in &log.rooms {
            println!("b16_link=R{alias} {id}");
        }
    }

    pub fn observe(&self, ctx: ConnectionContext, id: Option<Uuid>, event: Observation) {
        self.append(ctx, id, None, json!({"event":format!("{event:?}")}));
    }

    // Register before the first await. A handler can run before write() returns.
    pub(super) fn writing(
        &self,
        ctx: ConnectionContext,
        id: Uuid,
        room: Option<Uuid>,
        variant: &'static str,
        text: &str,
    ) {
        let mut row = json!({"event":"writing","variant":variant});
        if self.0.lock().unwrap().stream {
            row["action"] =
                serde_json::from_str::<Value>(text).expect("checked packet")["type"].take();
        }
        self.append(ctx, Some(id), room, row);
    }

    pub(super) fn client(
        &self,
        ctx: ConnectionContext,
        id: Option<Uuid>,
        event: &str,
        seq: u64,
        payload: &Value,
    ) {
        let room = payload["snapshot"]["room_id"]
            .as_str()
            .and_then(|s| s.parse().ok());
        let battle = payload["snapshot"]["battle_id"].as_str().and_then(|s| {
            let mut log = self.0.lock().unwrap();
            let next = log.battles.len() + 1;
            let alias = log.battles.entry(s.parse().ok()?).or_insert(next);
            Some(format!("B{alias}"))
        });
        self.append(
            ctx,
            id,
            room,
            json!({
                "event":event, "seq":seq, "code":payload["code"], "status":payload["status"],
                "battle":battle,
                "commits":payload["events"].as_array().map(|events| events.iter()
                    .filter(|e| e["node"] == "state_commit").count()),
                "revision":payload["snapshot"]["revision"],
                "phase":payload["snapshot"]["phase"],
                "round":payload["snapshot"]["round"],
                "reason":payload["reason"],
                "original_revision":payload["original"]["committed_revision"]
            }),
        );
    }

    fn append(&self, ctx: ConnectionContext, id: Option<Uuid>, room: Option<Uuid>, mut row: Value) {
        let mut log = self.0.lock().unwrap();
        row["elapsed_ms"] = json!(
            log.started
                .get_or_insert_with(Instant::now)
                .elapsed()
                .as_millis()
        );
        let next = log.connections.len() + 1;
        let connection = *log.connections.entry(ctx).or_insert(next);
        row["connection"] = json!(format!("C{connection}"));
        if let Some(room) = room.or_else(|| log.admitted.get(&ctx).copied()) {
            if row["event"] == "JoinRoomResult" {
                log.admitted.insert(ctx, room);
            }
            let next = log.rooms.len() + 1;
            let index = log.rooms.entry(room).or_insert(next);
            row["room"] = json!(format!("R{index}"));
        }
        if let Some(id) = id {
            let next = log.commands.len() + 1;
            let command = log.commands.entry(id).or_insert(next);
            row["command"] = json!(format!("Q{command}"));
            let attempts = log.attempts.entry((ctx, id)).or_default();
            // Track callbacks and direct replies independently. Unnumbered pushes
            // never consume an attempt. A session rejection can skip the handler.
            let number = match row["event"].as_str().unwrap() {
                "writing" => {
                    attempts.push(Attempt::default());
                    Some(attempts.len())
                }
                "sent" | "write_failed" => Some(attempts.len()),
                "HandlerCalled" => attempts
                    .iter_mut()
                    .enumerate()
                    .find(|(_, a)| !a.handled && !a.answered)
                    .map(|(i, a)| {
                        a.handled = true;
                        i + 1
                    }),
                "HelloAck" => Some(1),
                "Enqueued" | "Dequeued" | "Decided" => None,
                _ => attempts
                    .iter_mut()
                    .enumerate()
                    .find(|(_, a)| !a.answered)
                    .map(|(i, a)| {
                        a.answered = true;
                        i + 1
                    }),
            };
            if let Some(n) = number {
                row["attempt"] = json!(n);
            }
        }
        row["order"] = json!(log.entries.len() + 1);
        if log.stream {
            println!("b15_trace={row}");
        }
        log.entries.push(row);
    }

    pub fn report(&self) -> Value {
        let log = self.0.lock().unwrap();
        let missing = ["Enqueued", "Dequeued", "Decided", "Cleaned"]
            .into_iter()
            .filter(|stage| !log.entries.iter().any(|row| row["event"] == *stage))
            .collect::<Vec<_>>();
        json!({"observations":log.entries,"unobserved":missing,"mode":"tools","formal":"pending"})
    }
}
