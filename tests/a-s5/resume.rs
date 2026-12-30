//! S7-05. Observe only a public ticket limit, never the ticket or a session secret.
//! Reuse the observation pattern of prototypes/quic-echo/examples/session-check.rs.
use super::*;
use rustls::{
    NamedGroup,
    client::{
        ClientSessionMemoryCache, ClientSessionStore, Resumption, Tls12ClientSessionValue,
        Tls13ClientSessionValue,
    },
    pki_types::ServerName,
};

#[derive(Debug)]
struct ObservedCache(ClientSessionMemoryCache, Mutex<Vec<u32>>);
impl ClientSessionStore for ObservedCache {
    fn set_kx_hint(&self, name: ServerName<'static>, group: NamedGroup) {
        self.0.set_kx_hint(name, group)
    }
    fn kx_hint(&self, name: &ServerName<'_>) -> Option<NamedGroup> {
        self.0.kx_hint(name)
    }
    fn set_tls12_session(&self, name: ServerName<'static>, value: Tls12ClientSessionValue) {
        self.0.set_tls12_session(name, value)
    }
    fn tls12_session(&self, name: &ServerName<'_>) -> Option<Tls12ClientSessionValue> {
        self.0.tls12_session(name)
    }
    fn remove_tls12_session(&self, name: &ServerName<'static>) {
        self.0.remove_tls12_session(name)
    }
    fn insert_tls13_ticket(&self, name: ServerName<'static>, value: Tls13ClientSessionValue) {
        self.0.insert_tls13_ticket(name, value)
    }
    fn take_tls13_ticket(&self, name: &ServerName<'static>) -> Option<Tls13ClientSessionValue> {
        let value = self.0.take_tls13_ticket(name)?;
        self.1.lock().unwrap().push(value.max_early_data_size());
        Some(value)
    }
}

#[tokio::test]
async fn s7_05_ticket() -> Result<()> {
    serve(RoomConfig::default(), None, 0, async |lab| {
        let store = Arc::new(ObservedCache(ClientSessionMemoryCache::new(8), Mutex::default()));
        let client = Wire::endpoint(Some(Resumption::store(store.clone())))?;
        for attempt in 0..2 {
            // open returns only after the matching HelloAck. No room request can precede it.
            let mut c = Wire::open(lab.port, client.clone()).await?;
            ensure!(lab.log.lock().unwrap().commands.len() == attempt);
            ensure!(c.seq == 1);
            if attempt == 0 {
                ensure!(store.1.lock().unwrap().is_empty());
            } else {
                ensure!(*store.1.lock().unwrap() == [0], "expected one ticket offer with no early data");
            }
            let join = c.command("JoinRoom", None, json!({
                "mode":"create", "display_name":"probe", "target_room_id":null, "experiment_run_id":null
            }));
            c.send(&join).await?;
            let reply = c.receive().await?;
            ensure!(reply["type"] == "JoinRoomResult" && reply["command_id"] == join["command_id"]
                && reply["payload"]["status"] == "applied");
            c.close();
        }
        lab.finish(2, 2, 0).await?;
        println!("a_result=offers=1 early_limit=0 hello_ack=2 joins=2");
        Ok(())
    }).await
}
