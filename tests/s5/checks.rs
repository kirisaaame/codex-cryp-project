use super::*;
use std::fs;

fn examples(file: &str) -> Value {
    serde_json::from_slice(&fs::read(Path::new(env!("S5_PROTOCOL")).join(file)).unwrap()).unwrap()
}

fn reply(name: &str) -> Value {
    examples("server-examples.json")["examples"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["name"] == name)
        .unwrap()["message"]
        .clone()
}

fn context() -> ConnectionContext {
    ConnectionContext {
        server_instance_id: serde_json::from_value(reply("hello_ack")["server_instance_id"].take())
            .unwrap(),
        connection_id: Uuid::new_v4(),
    }
}

#[test]
fn integration_contract_examples() {
    for (file, count) in [("examples.json", 17), ("server-examples.json", 10)] {
        let doc = examples(file);
        let rows = doc["examples"].as_array().unwrap();
        assert!(rows.len() >= count);
        for row in rows {
            let text = row["message"].to_string();
            let valid = if file == "examples.json" {
                wire::decode(&text).is_ok()
            } else {
                decode(&text).is_ok()
            };
            assert_eq!(row["expected_schema_valid"], valid, "{}", row["name"]);
        }
    }
}

#[test]
fn outbound_intents_match_documented_messages() -> Result<()> {
    let ctx = context();
    let mut view: Snapshot =
        serde_json::from_value(reply("play_applied")["payload"]["snapshot"].take())?;
    let doc = examples("examples.json");
    let mut checked = 0;
    for row in doc["examples"].as_array().unwrap() {
        let m = &row["message"];
        let uuid = |v: &Value| serde_json::from_value::<Uuid>(v.clone()).unwrap();
        let payload = &m["payload"];
        let intent = match row["name"].as_str().unwrap() {
            "join_room" | "create_room" => Intent::Join {
                name: payload["display_name"].as_str().unwrap(),
                target: serde_json::from_value(payload["target_room_id"].clone())?,
            },
            "ready" => Intent::Ready(true),
            "start" => Intent::Start,
            "play_card" => Intent::Play {
                card: uuid(&payload["card_instance_id"]),
                kind: "enemy",
                target: uuid(&payload["target"]["entity_id"]),
            },
            "restart" => Intent::Restart,
            "end_turn" => Intent::End,
            "leave" => Intent::Leave,
            "sync" => Intent::Sync,
            _ => continue,
        };
        view.battle_id = serde_json::from_value(m["battle_id"].clone())?;
        view.round = serde_json::from_value(m["round"].clone())?;
        let packet = Packet::build(ctx, Some(&view), uuid(&m["command_id"]), intent)?;
        ensure!(
            serde_json::from_str::<Value>(&packet.text)? == *m,
            "request differs from fixture"
        );
        checked += 1;
    }
    assert_eq!(checked, 9);
    assert!(Packet::build(ctx, None, Uuid::new_v4(), Intent::Sync).is_err());
    Ok(())
}

fn admitted() -> Result<Session> {
    let mut session = Session::new(context());
    let join = reply("join_applied");
    let id = serde_json::from_value(join["command_id"].clone())?;
    session.sent(&Packet::build(
        session.ctx,
        None,
        id,
        Intent::Join {
            name: "same",
            target: None,
        },
    )?);
    session.accept(Some(&join.to_string()), "JoinRoomResult", Some(id), false)?;
    Ok(session)
}

#[test]
fn reject_invalid_envelopes_without_consuming_pending_request() -> Result<()> {
    let mut session = admitted()?;
    let id = Uuid::new_v4();
    let packet = Packet::build(session.ctx, session.view.as_ref(), id, Intent::Sync)?;
    session.sent(&packet);
    let control_id = Uuid::new_v4();
    session.sent(&Packet::quick_start(session.ctx, control_id)?);
    let control = json!({"protocol_version":"web-demo/1", "type":"ControlResult",
        "command_id":control_id, "payload":{"status":"rejected","code":"ALREADY_JOINED"}});
    let mut numbered = control.clone();
    numbered["message_seq"] = json!(3);
    let mut wrong = control.clone();
    wrong["command_id"] = json!(id);
    for (frame, expected) in [(&numbered, control_id), (&wrong, control_id), (&wrong, id)] {
        assert!(
            session
                .accept(
                    Some(&frame.to_string()),
                    "ControlResult",
                    Some(expected),
                    false
                )
                .is_err()
        );
    }
    session.accept(
        Some(&control.to_string()),
        "ControlResult",
        Some(control_id),
        false,
    )?;
    assert_eq!(session.seq, 2);
    let mut sync = reply("peer_state_update");
    sync["payload"]["snapshot"] = reply("play_applied")["payload"]["snapshot"].take();
    sync["payload"]["reason"] = json!("sync");
    sync["message_seq"] = json!(3);
    sync["command_id"] = json!(id);
    for (path, value) in [
        ("/message_seq", json!(4)),
        ("/server_instance_id", json!(Uuid::new_v4())),
        ("/command_id", json!(Uuid::new_v4())),
        ("/payload/snapshot/room_id", json!(Uuid::new_v4())),
        ("/payload/reason", json!("turn_ended")),
        ("/protocol_version", json!(2)),
    ] {
        let mut wrong = sync.clone();
        *wrong.pointer_mut(path).unwrap() = value;
        assert!(
            session
                .accept(Some(&wrong.to_string()), "StateUpdate", Some(id), false)
                .is_err()
        );
    }
    let mut leave = reply("leave");
    leave["command_id"] = json!(id);
    leave["message_seq"] = json!(3);
    assert!(decode(&leave.to_string()).is_ok());
    assert!(
        session
            .accept(Some(&leave.to_string()), "LeaveRoomResult", Some(id), false)
            .is_err()
    );
    assert!(
        session
            .accept(None, "StateUpdate", Some(id), false)
            .is_err()
    );
    assert_eq!(session.seq, 2);
    session.accept(Some(&sync.to_string()), "StateUpdate", Some(id), false)?;
    assert!(session.pending.is_empty());
    sync["message_seq"] = json!(4);
    assert!(
        session
            .accept(Some(&sync.to_string()), "StateUpdate", Some(id), false)
            .is_err()
    );
    Ok(())
}

#[test]
fn reject_schema_valid_foreign_view_and_hidden_hand() -> Result<()> {
    let mut session = admitted()?;
    let mut push = reply("peer_state_update");
    push["message_seq"] = json!(3);
    assert!(decode(&push.to_string()).is_ok());
    let error = session
        .accept(Some(&push.to_string()), "StateUpdate", None, false)
        .unwrap_err();
    assert_eq!(error.to_string(), "wrong room or viewer");
    push["payload"]["snapshot"] = reply("play_applied")["payload"]["snapshot"].take();
    let card = Uuid::new_v4();
    session.hidden.insert(card);
    let mut leak = push.clone();
    leak["payload"]["snapshot"]["self_hand"][0]["card_instance_id"] = json!(card);
    assert!(decode(&leak.to_string()).is_ok());
    let error = session
        .accept(Some(&leak.to_string()), "StateUpdate", None, false)
        .unwrap_err();
    assert_eq!(error.to_string(), "opponent card ID leaked");
    session.accept(Some(&push.to_string()), "StateUpdate", None, false)?;
    push["message_seq"] = json!(4);
    push["payload"]["snapshot"]["revision"] = json!(6);
    assert!(
        session
            .accept(Some(&push.to_string()), "StateUpdate", None, false)
            .is_err()
    );
    Ok(())
}

#[test]
fn compare_both_views_without_trusting_the_viewer_label() -> Result<()> {
    let mut samples: Value = serde_json::from_slice(&fs::read(
        Path::new(env!("B14_FIXTURES")).join("snapshots.json"),
    )?)?;
    let a: Snapshot = serde_json::from_value(samples["viewer_a"].take())?;
    let mut b: Snapshot = serde_json::from_value(samples["viewer_b"].take())?;
    check_views(&a, &b)?;
    assert!(check_views(&a, &a).is_err());
    b.revision += 1;
    assert!(check_views(&a, &b).is_err());
    b.revision -= 1;
    b.self_hand[0].card_instance_id = a.self_hand[0].card_instance_id;
    assert!(check_views(&a, &b).is_err());
    Ok(())
}
