//! S3 exercises the wire contract. No room is created in this process.
use sgl_protocol::{Action, Body, Request};
use sgl_transport::{ConnectionContext, Handler, Peer};

pub struct NoRooms;

impl Handler for NoRooms {
    fn handle(&self, peer: &Peer, request: Request) {
        println!(
            "event=handled connection_id={} command_id={}",
            peer.context().connection_id,
            request.id()
        );
        let code = match &request {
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
