use ChatSource::{Client, Server};
use serde_json::{Value, json};
use sgl_protocol::{
    BadChatFrame, CHAT_MAX_BODY, ChatFrame, ChatSource, chat_body_len, decode_chat,
    decode_chat_body, encode_chat,
};

fn framed(body: &[u8]) -> Vec<u8> {
    let mut bytes = (body.len() as u32).to_be_bytes().to_vec();
    bytes.extend_from_slice(body);
    bytes
}

#[test]
fn shared_v1_examples_round_trip_only_on_allowed_hops() {
    let examples: Value =
        serde_json::from_str(include_str!("../../../protocol/chat-v1.examples.json")).unwrap();
    let wire = &examples["wire"];
    let good = wire["accept"].as_array().unwrap();
    let bad = wire["reject"].as_array().unwrap();
    assert!(good.len() >= 12 && !bad.is_empty());
    for value in good {
        let bytes = framed(&serde_json::to_vec(value).unwrap());
        let hops: &[ChatSource] = match value["kind"].as_str().unwrap() {
            "open" | "cancel" => &[Client],
            "bound" | "reject" | "relay" => &[Server],
            _ => &[Client, Server],
        };
        let frame = decode_chat(&bytes, hops[0]).unwrap();
        assert_eq!(frame.value(), value);
        assert_eq!(
            ChatFrame::outbound(value.clone()).is_some(),
            hops.contains(&Server)
        );
        for source in [Client, Server] {
            if !hops.contains(&source) {
                assert_eq!(decode_chat(&bytes, source), Err(BadChatFrame));
                assert_eq!(encode_chat(&frame, source), Err(BadChatFrame));
                continue;
            }
            let encoded = encode_chat(&frame, source).unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&encoded[4..]).unwrap(),
                *value
            );
            assert_eq!(decode_chat(&encoded, source).unwrap(), frame);
            assert_eq!(decode_chat_body(&encoded[4..], source).unwrap(), frame);
        }
    }
    for value in bad {
        let bytes = framed(&serde_json::to_vec(value).unwrap());
        for source in [Client, Server] {
            assert_eq!(decode_chat(&bytes, source), Err(BadChatFrame));
        }
    }
}

#[test]
fn bound_before_allocation_and_consume_one_exact_frame() {
    for n in [0_u32, 4097, u32::MAX] {
        assert_eq!(chat_body_len(n.to_be_bytes()), Err(BadChatFrame));
    }
    assert_eq!(chat_body_len(1_u32.to_be_bytes()), Ok(1));
    assert_eq!(chat_body_len(4096_u32.to_be_bytes()), Ok(CHAT_MAX_BODY));
    let mut text = br#"{"kind":"cancel","v":1}"#.to_vec();
    text.resize(CHAT_MAX_BODY, b' ');
    let full = framed(&text);
    assert_eq!(
        decode_chat(&full, Client).unwrap().value(),
        &json!({"v":1,"kind":"cancel"})
    );
    for end in [0, 1, 2, 3, 4, full.len() - 1] {
        assert_eq!(decode_chat(&full[..end], Client), Err(BadChatFrame));
    }
    assert_eq!(
        decode_chat(&[&full[..], &full[..]].concat(), Client),
        Err(BadChatFrame)
    );
    text.push(b' ');
    assert_eq!(decode_chat_body(&text, Client), Err(BadChatFrame));
    assert_eq!(decode_chat(&framed(&text), Client), Err(BadChatFrame));
}

#[test]
fn reject_noncanonical_input_and_private_data_without_echo() {
    let bad:&[&[u8]]=&[
        b"\xef\xbb\xbf{\"v\":1,\"kind\":\"cancel\"}",
        b"{\"v\":1,\"kind\":\"\xff\"}",
        br#"{"v":1,"\u0076":1,"kind":"cancel"}"#,
        br#"{"v":1.0,"kind":"cancel"}"#,
        br#"{"v":1e0,"kind":"cancel"}"#,
        br#"{"v":1,"kind":"cancel"}{}"#,
        br#"{"v":1,"kind":"\uDEAD"}"#,
        br#"{"v":1,"kind":"text","text":"private"}"#,
        br#"{"v":1,"kind":"cancel","room_id":"private"}"#,
        br#"{"v":1,"kind":"record","direction":"i2r","generation":1,"seq":1,"data":"AB=="}"#,
        br#"{"v":1,"kind":"record","direction":"i2r","generation":1,"seq":1,"data":"AAB="}"#,
        br#"{"v":1,"kind":"record","direction":"r2i","generation":1,"seq":4294967296,"data":"AA=="}"#,
    ];
    for body in bad {
        for s in [Client, Server] {
            let e = decode_chat_body(body, s).unwrap_err();
            assert_eq!(e.to_string(), "BAD_FRAME");
        }
    }
}

fn record(generation: u32, seq: u32, data: &str) -> Value {
    json!({"v":1,"kind":"record","generation":generation,"direction":"i2r","seq":seq,"data":data})
}

#[test]
fn last_sequence_and_generation_are_legal_but_zero_is_not() {
    let frame = ChatFrame::outbound(record(u32::MAX, u32::MAX, "AQIDBA==")).unwrap();
    for s in [Client, Server] {
        let bytes = encode_chat(&frame, s).unwrap();
        assert_eq!(decode_chat(&bytes, s).unwrap(), frame);
    }
    for invalid in [
        record(0, 1, "AA=="),
        record(1, 0, "AA=="),
        record(1, 1, "AB=="),
        record(1, 1, &"A".repeat(CHAT_MAX_BODY)),
        record(1, 1, ""),
    ] {
        assert!(ChatFrame::outbound(invalid).is_none());
    }
    assert!(!format!("{frame:?}").contains("AQIDBA"));
}

#[test]
fn handshake_order_and_reason_subsets_checked_on_send() {
    for f in [
        json!({"v":1,"kind":"handshake","generation":1,"direction":"r2i","step":1,"data":"AA=="}),
        json!({"v":1,"kind":"reject","reason":"AUTH_FAILED"}),
        json!({"v":1,"kind":"close","generation":1,"reason":"NOT_ELIGIBLE"}),
    ] {
        assert!(ChatFrame::outbound(f).is_none());
    }
    let frame =
        ChatFrame::outbound(json!({"v":1,"kind":"close","generation":1,"reason":"AUTH_FAILED"}))
            .unwrap();
    assert_eq!(frame.value()["kind"], "close");
}
