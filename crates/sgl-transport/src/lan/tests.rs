use super::*;
use sgl_protocol::{Command, Control};
use tokio::io::AsyncWriteExt;

fn setup() -> (Arc<Gate>, mpsc::Receiver<Event>) {
    let (events, rx) = mpsc::channel(32);
    let (failed, _) = watch::channel(false);
    (
        Arc::new(Gate {
            instance: Uuid::new_v4(),
            state: Mutex::default(),
            events,
            failed,
        }),
        rx,
    )
}

fn host(gate: &Gate) -> Issue {
    Issue {
        server_instance_id: gate.instance,
        reservation_id: Uuid::new_v4(),
        seat: 1,
        mode: "create".into(),
        target_room_id: None,
        ttl_ms: 45_000,
    }
}

fn issue(gate: &Arc<Gate>, events: &mut mpsc::Receiver<Event>) -> (Uuid, Vec<u8>) {
    let req = host(gate);
    let id = req.reservation_id;
    gate.issue(req).unwrap();
    let Event::Ticket {
        ticket,
        reservation_id,
        ..
    } = events.try_recv().unwrap()
    else {
        panic!()
    };
    assert_eq!(reservation_id, id);
    (id, [b"LAC1".as_slice(), &ticket].concat())
}

fn join(instance: Uuid, target: Option<Uuid>) -> Request {
    Request::Game(Command {
        protocol_version: 1,
        command_id: Uuid::new_v4(),
        server_instance_id: Some(instance),
        room_id: None,
        battle_id: None,
        round: None,
        action: Action::JoinRoom {
            mode: if target.is_none() { "create" } else { "join" }.into(),
            target_room_id: target,
            display_name: "same".into(),
            experiment_run_id: None,
        },
    })
}

#[tokio::test]
async fn split_prefix_preserves_coalesced_game_and_cannot_be_reused() {
    let (gate, mut events) = setup();
    let (id, bytes) = issue(&gate, &mut events);
    let (mut writer, mut reader) = tokio::io::duplex(64);
    let connection = Uuid::new_v4();
    let send = async {
        writer.write_all(&bytes[..5]).await.unwrap();
        tokio::task::yield_now().await;
        writer
            .write_all(&[&bytes[5..], b"game"].concat())
            .await
            .unwrap();
    };
    let (result, _) = tokio::join!(gate.redeem(&mut reader, connection), send);
    let committed = result.unwrap();
    let mut tail = [0; 4];
    reader.read_exact(&mut tail).await.unwrap();
    assert_eq!(&tail, b"game");
    assert!(
        gate.redeem(&mut bytes.as_slice(), Uuid::new_v4())
            .await
            .is_err()
    );
    assert!(!gate.seated(connection));
    assert!(
        gate.authorize(Uuid::new_v4(), &join(gate.instance, None), false)
            .is_err()
    );
    assert!(
        gate.authorize(connection, &join(Uuid::new_v4(), None), false)
            .is_err()
    );
    assert!(
        gate.authorize(
            connection,
            &join(gate.instance, Some(Uuid::new_v4())),
            false
        )
        .is_err()
    );
    let ai = Request::Web(Control::QuickStart {
        web_demo_version: 1,
        command_id: Uuid::new_v4(),
        scenario: "normal".into(),
        display_name: "same".into(),
    });
    assert!(gate.authorize(connection, &ai, false).is_err());
    assert!(!gate.can_commit(connection));
    gate.authorize(connection, &join(gate.instance, None), false)
        .unwrap();
    assert!(gate.can_commit(connection));
    assert!(
        gate.authorize(connection, &join(gate.instance, None), false)
            .is_err()
    );
    gate.revoke(id);
    assert!(committed.await.is_err());
    assert!(!gate.can_commit(connection));
}

#[tokio::test]
async fn wrong_prefix_or_token_cannot_displace_the_holder() {
    let (gate, mut events) = setup();
    let (id, bytes) = issue(&gate, &mut events);
    for offset in [0, 4, 35] {
        let mut invalid = bytes.clone();
        invalid[offset] ^= 1;
        assert!(
            gate.redeem(&mut invalid.as_slice(), Uuid::new_v4())
                .await
                .is_err()
        );
    }
    assert!(
        gate.redeem(&mut &bytes[..35], Uuid::new_v4())
            .await
            .is_err()
    );
    let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
    let (mut x, mut y) = (bytes.as_slice(), bytes.as_slice());
    let (left, right) = tokio::join!(gate.redeem(&mut x, a), gate.redeem(&mut y, b));
    assert_ne!(left.is_ok(), right.is_ok());
    gate.disconnect(if left.is_ok() { a } else { b });
    assert!(
        matches!(events.try_recv(),Ok(Event::Released{reservation_id,..}) if reservation_id == id)
    );
    let (_, fresh) = issue(&gate, &mut events);
    gate.revoke(id);
    assert!(gate.redeem(&mut bytes.as_slice(), a).await.is_err());
    assert!(gate.redeem(&mut fresh.as_slice(), b).await.is_ok());
}

#[tokio::test(start_paused = true)]
async fn expiry_before_and_after_claim_never_renews() {
    let (gate, mut events) = setup();
    let (id, bytes) = issue(&gate, &mut events);
    tokio::time::advance(Duration::from_secs(45)).await;
    assert!(
        gate.redeem(&mut bytes.as_slice(), Uuid::new_v4())
            .await
            .is_err()
    );
    assert!(
        matches!(events.recv().await,Some(Event::Released{reservation_id,..}) if reservation_id == id)
    );
    let (_, bytes) = issue(&gate, &mut events);
    tokio::time::advance(Duration::from_millis(44999)).await;
    let connection = Uuid::new_v4();
    let committed = gate
        .redeem(&mut bytes.as_slice(), connection)
        .await
        .unwrap();
    tokio::time::advance(Duration::from_millis(1)).await;
    assert!(committed.await.is_err());
    assert!(!gate.can_commit(connection));
    assert!(gate.state.lock().unwrap().slot.is_none());
}

#[tokio::test]
async fn issuance_enforces_instance_phase_seat_room_and_budget() {
    let (gate, mut events) = setup();
    let room = Uuid::new_v4();
    assert!(
        gate.issue(Issue {
            server_instance_id: Uuid::new_v4(),
            ..host(&gate)
        })
        .is_err()
    );
    for req in [
        Issue {
            seat: 2,
            ..host(&gate)
        },
        Issue {
            mode: "join".into(),
            ..host(&gate)
        },
        Issue {
            target_room_id: Some(room),
            ..host(&gate)
        },
        Issue {
            ttl_ms: 0,
            ..host(&gate)
        },
        Issue {
            ttl_ms: 45001,
            ..host(&gate)
        },
    ] {
        gate.issue(req).unwrap();
        assert!(matches!(events.try_recv(), Ok(Event::Released { .. })));
    }
    gate.state.lock().unwrap().room = Some(room);
    for target in [None, Some(Uuid::new_v4()), Some(room)] {
        let req = Issue {
            seat: 2,
            mode: "join".into(),
            target_room_id: target,
            ..host(&gate)
        };
        gate.issue(req).unwrap();
        assert_eq!(
            matches!(events.try_recv(), Ok(Event::Ticket { .. })),
            target == Some(room)
        );
    }
    gate.issue(host(&gate)).unwrap();
    assert!(matches!(events.try_recv(), Ok(Event::Released { .. })));
}

#[tokio::test]
async fn occupied_udp_is_not_replaced_or_retried() -> Result<()> {
    use crate::{CertificateDer, PrivateKeyDer, Server, config_with_key};
    let owner = std::net::UdpSocket::bind(("127.0.0.1", 0))?;
    let address = owner.local_addr()?;
    let identity = wtransport::Identity::self_signed(["localhost"])?;
    let config = config_with_key(
        address,
        Duration::from_secs(30),
        CertificateDer::from(identity.certificate_chain().as_slice()[0].der().to_vec()),
        PrivateKeyDer::try_from(identity.private_key().secret_der().to_vec()).unwrap(),
        false,
    )?;
    let (gate, mut events) = setup();
    assert!(Server::lan(config, gate, "localhost", 3000).is_err());
    assert!(events.try_recv().is_err());
    assert_eq!(owner.local_addr()?, address);
    Ok(())
}
