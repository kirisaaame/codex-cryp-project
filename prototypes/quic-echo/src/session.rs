//! S3 exercises the wire contract. No room is created in this process.
use sgl_protocol::{Action, Body, Command, Request, Uuid};
use sgl_transport::{ConnectionContext, Handler, Peer};

pub struct NoRooms(pub Option<(&'static str, Uuid)>);

impl Handler for NoRooms {
    fn experiment(&self) -> Option<(&'static str, Uuid)> {
        self.0
    }

    fn handle(&self, peer: &Peer, request: Request) {
        println!(
            "event=handled connection_id={} command_id={}",
            peer.context().connection_id,
            request.id()
        );
        let code = match &request {
            Request::Game(Command {
                action:
                    Action::JoinRoom {
                        experiment_run_id, ..
                    },
                ..
            }) if *experiment_run_id != self.0.map(|(_, id)| id) => "EXPERIMENT_MISMATCH",
            Request::Game(c) if !matches!(c.action, Action::JoinRoom { .. }) => "NOT_JOINED",
            _ => "SERVER_BUSY",
        };
        // Failed enqueue already terminates this connection.
        let _ = peer.send(
            Some(request.id()),
            Body::ProtocolError {
                code,
                stage: "session",
                fatal: false,
                events: vec![],
            },
        );
    }

    fn disconnected(&self, context: ConnectionContext) {
        println!("event=disconnected connection_id={}", context.connection_id);
    }
}
