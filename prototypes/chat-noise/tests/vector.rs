// Read the public fixture from the exact snow package selected by Cargo.lock.
use serde_json::Value;
use snow::{Builder, HandshakeState};

const SUITE: &str = "Noise_XX_25519_AESGCM_SHA256";

fn participant(v: &Value, role: &str) -> HandshakeState {
    let bytes = |tag: &str| hex::decode(v[format!("{role}_{tag}")].as_str().unwrap()).unwrap();
    let (key, eph, context) = (bytes("static"), bytes("ephemeral"), bytes("prologue"));
    let b = Builder::new(SUITE.parse().unwrap())
        .local_private_key(&key)
        .unwrap()
        .fixed_ephemeral_key_for_testing_only(&eph)
        .prologue(&context)
        .unwrap();
    if role == "init" {
        b.build_initiator()
    } else {
        b.build_responder()
    }
    .unwrap()
}

#[test]
fn cacophony_xx_aesgcm_sha256() {
    let path = std::env::var("SNOW_VECTOR").expect("use tests/b19/build.mjs");
    let data: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let v = data["vectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["protocol_name"] == SUITE)
        .unwrap();
    let (mut a, mut b) = (participant(v, "init"), participant(v, "resp"));
    let (mut out, mut inner) = ([0; 4096], [0; 4096]);
    let messages = v["messages"].as_array().unwrap();
    assert!(messages.len() >= 5);
    macro_rules! check {
        ($send:expr, $recv:expr, $msg:expr) => {{
            let bytes = hex::decode($msg["payload"].as_str().unwrap()).unwrap();
            let len = $send.write_message(&bytes, &mut out).unwrap();
            assert!(hex::encode(&out[..len]) == $msg["ciphertext"]);
            let n = $recv.read_message(&out[..len], &mut inner).unwrap();
            assert!(inner[..n] == bytes);
        }};
    }
    for (i, msg) in messages.iter().take(3).enumerate() {
        if i % 2 == 0 {
            check!(a, b, msg);
        } else {
            check!(b, a, msg);
        }
    }
    assert!(hex::encode(a.get_handshake_hash()) == v["handshake_hash"]);
    assert!(b.get_handshake_hash() == a.get_handshake_hash());
    let (mut a, mut b) = (
        a.into_transport_mode().unwrap(),
        b.into_transport_mode().unwrap(),
    );
    for (i, msg) in messages.iter().enumerate().skip(3) {
        if i % 2 == 0 {
            check!(a, b, msg);
        } else {
            check!(b, a, msg);
        }
    }
}
