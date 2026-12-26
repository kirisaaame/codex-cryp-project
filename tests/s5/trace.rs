//! Alias-only observations. A delivered request is not proof of room admission.
use serde_json::{Value, json};
use sgl_protocol::Uuid;
use sgl_transport::ConnectionContext;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

#[derive(Default)]
struct Log {
    connections: HashMap<ConnectionContext, usize>,
    commands: HashMap<Uuid, usize>,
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
    pub fn observe(&self, ctx: ConnectionContext, id: Option<Uuid>, event: Observation) {
        self.append(ctx, id, json!({"event":format!("{event:?}")}));
    }

    pub(super) fn client(
        &self,
        ctx: ConnectionContext,
        id: Option<Uuid>,
        event: &str,
        seq: u64,
        payload: &Value,
    ) {
        // Only validated protocol enums and counters. Never include the full payload.
        self.append(
            ctx,
            id,
            json!({"event":event,"seq":seq,"code":payload["code"],
            "status":payload["status"],"revision":payload["snapshot"]["revision"]}),
        );
    }

    fn append(&self, ctx: ConnectionContext, id: Option<Uuid>, mut row: Value) {
        let mut log = self.0.lock().unwrap();
        let next = log.connections.len() + 1;
        let connection = log.connections.entry(ctx).or_insert(next);
        row["connection"] = json!(format!("C{connection}"));
        if let Some(id) = id {
            let next = log.commands.len() + 1;
            let command = log.commands.entry(id).or_insert(next);
            row["command"] = json!(format!("Q{command}"));
        }
        row["order"] = json!(log.entries.len() + 1);
        log.entries.push(row);
    }

    pub fn report(&self) -> Value {
        let log = self.0.lock().unwrap();
        let missing = ["Enqueued", "Dequeued", "Decided", "Cleaned"]
            .into_iter()
            .filter(|stage| !log.entries.iter().any(|row| row["event"] == *stage))
            .collect::<Vec<_>>();
        json!({"observations":log.entries,"unobserved":missing})
    }
}
