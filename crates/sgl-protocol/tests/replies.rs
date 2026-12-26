use serde_json::{Value, from_value, json};
use sgl_protocol::*;

fn parse(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn example(name: &str) -> Value {
    let samples = parse(include_str!("../../../protocol/server-examples.json"));
    samples["examples"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["name"] == name)
        .unwrap()["message"]
        .clone()
}

fn game(m: &Value) -> Reply {
    let p = m["payload"].clone();
    let body = match m["type"].as_str().unwrap() {
        "HelloAck" => Body::HelloAck {
            connection_id: from_value(p["connection_id"].clone()).unwrap(),
            ruleset_version: "coop-demo-v1",
            scenario: "normal",
            experiment_run_id: None,
        },
        "JoinRoomResult" => Body::JoinRoomResult(from_value(p).unwrap()),
        "CommandResult" => Body::CommandResult(from_value(p).unwrap()),
        "StateUpdate" => Body::StateUpdate(from_value(p).unwrap()),
        "LeaveRoomResult" => Body::LeaveRoomResult(from_value(p).unwrap()),
        "RoomClosed" => Body::RoomClosed(from_value(p).unwrap()),
        "ProtocolError" => Body::ProtocolError {
            code: "UNKNOWN_FIELD",
            stage: "decode",
            fatal: false,
            events: from_value(p["events"].clone()).unwrap(),
        },
        _ => panic!("unknown reply"),
    };
    Reply {
        protocol_version: 1,
        message_seq: m["message_seq"].as_u64().unwrap(),
        command_id: from_value(m["command_id"].clone()).unwrap(),
        server_instance_id: from_value(m["server_instance_id"].clone()).unwrap(),
        body,
    }
}

#[test]
fn round_trip_web_and_game_examples() {
    let samples = parse(include_str!("../../../protocol/server-examples.json"));
    for sample in samples["examples"].as_array().unwrap() {
        let m = &sample["message"];
        let wire = encode(&game(m)).unwrap();
        assert_eq!(parse(&wire), *m);
        assert!(valid_reply(&wire));
    }
    let web = parse(include_str!("../../../protocol/web-reply-examples.json"));
    for pair in web["examples"].as_array().unwrap() {
        let id = decode(&pair["request"].to_string()).unwrap().id();
        let m = &pair["message"];
        let body = from_value(json!({"type":m["type"],"payload":m["payload"]})).unwrap();
        let wire = encode_web(id, &body).unwrap();
        assert_eq!(parse(&wire), *m);
        assert!(valid_reply(&wire));
        assert!(!valid_reply(&wire.replacen('{', "{\"message_seq\":2,", 1)));
    }
}

#[test]
fn sync_keeps_both_private_projections_intact() {
    let views = parse(include_str!("../../../tests/fixtures/snapshots.json"));
    for viewer in ["viewer_a", "viewer_b"] {
        let mut sync = example("peer_state_update");
        sync["command_id"] = example("join_applied")["command_id"].clone();
        sync["payload"] = json!({"reason":"sync","snapshot":views[viewer]});
        let wire = encode(&game(&sync)).unwrap();
        assert_eq!(parse(&wire), sync);
        let mut leak = views[viewer].clone();
        leak["players"][0]["hand"] = views["viewer_b"]["self_hand"].clone();
        assert!(from_value::<Snapshot>(leak).is_err());
    }
}

#[test]
fn shared_error_codes_and_duplicate_verdicts() {
    let schema = parse(include_str!("../../../protocol/server-message.schema.json"));
    let mut rejected = example("business_rejected");
    rejected["payload"]["events"] = json!([]);
    for code in schema["$defs"]["rejection_code"]["enum"]
        .as_array()
        .unwrap()
    {
        rejected["payload"]["code"] = code.clone();
        assert!(encode(&game(&rejected)).is_some(), "{code}");
    }
    rejected["payload"]["code"] = json!("UNKNOWN_CODE");
    assert!(encode(&game(&rejected)).is_none());
    let mut dup = example("duplicate");
    for (status, code) in [("rejected", Some("INVALID_PHASE")), ("noop", None)] {
        dup["payload"]["original"] =
            json!({"status":status,"code":code,"committed_revision":code.is_none().then_some(7)});
        assert!(encode(&game(&dup)).is_some(), "{status}");
    }
}

#[test]
fn two_views_allow_same_name_but_not_conflicting_seats_or_cards() {
    let mut sample = example("play_applied");
    let s = &mut sample["payload"]["snapshot"];
    s["players"][1]["display_name"] = s["players"][0]["display_name"].clone();
    assert!(encode(&game(&sample)).is_some());
    let view = &sample["payload"]["snapshot"];
    for (field, value) in [
        ("/host_player_id", sample["command_id"].clone()),
        (
            "/players/1/player_id",
            view["players"][0]["player_id"].clone(),
        ),
        ("/players/1/seat", json!(1)),
        ("/players", json!([view["players"][1], view["players"][0]])),
        (
            "/self_hand/1/card_instance_id",
            view["self_hand"][0]["card_instance_id"].clone(),
        ),
    ] {
        let mut m = sample.clone();
        *m["payload"]["snapshot"].pointer_mut(field).unwrap() = value;
        assert!(encode(&game(&m)).is_none(), "{field}");
        assert!(!valid_reply(&m.to_string()), "{field}");
    }
}

#[test]
fn reject_contradictory_receipts_before_writing() {
    for (name, path, replacement) in [
        (
            "join_applied",
            "/payload/player_id",
            example("hello_ack")["command_id"].clone(),
        ),
        (
            "play_applied",
            "/payload/snapshot/players/0/hand_count",
            json!(0),
        ),
        (
            "duplicate",
            "/payload/original/committed_revision",
            json!(900),
        ),
        (
            "duplicate",
            "/payload/events",
            example("play_applied")["payload"]["events"].clone(),
        ),
        (
            "business_rejected",
            "/payload/events/0/code",
            json!("NOT_HOST"),
        ),
        ("play_applied", "/payload/events/1/sequence", json!(0)),
        (
            "unknown_field",
            "/payload/events/0/explanation_key",
            json!("decode.passed"),
        ),
        (
            "peer_state_update",
            "/command_id",
            example("leave")["command_id"].clone(),
        ),
    ] {
        let mut m = example(name);
        *m.pointer_mut(path).unwrap() = replacement;
        assert!(encode(&game(&m)).is_none(), "{name} {path}");
        assert!(!valid_reply(&m.to_string()));
    }
    let bad = WebBody::ControlResult(ControlResult {
        status: Status::Rejected,
        code: Some("SERVER_BUSY".into()),
        bot_player_id: Some(Uuid::new_v4()),
    });
    assert!(encode_web(Uuid::new_v4(), &bad).is_none());
    let wire = example("leave").to_string();
    assert!(!valid_reply(&wire.replacen(
        '{',
        "{\"protocol_version\":1,",
        1
    )));
    assert!(!valid_reply(&(wire + &" ".repeat(MAX_MESSAGE_BYTES))));
}
