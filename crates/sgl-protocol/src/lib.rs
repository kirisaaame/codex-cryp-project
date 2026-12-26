mod strict;

use jsonschema::{Validator, error::ValidationErrorKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::LazyLock;
pub use uuid::Uuid;

fn contract(source: &str) -> Validator {
    jsonschema::validator_for(&serde_json::from_str(source).expect("bundled JSON"))
        .expect("bundled schema")
}
static CLIENT: LazyLock<Validator> =
    LazyLock::new(|| contract(include_str!("../../../protocol/client-message.schema.json")));
static SERVER: LazyLock<Validator> =
    LazyLock::new(|| contract(include_str!("../../../protocol/server-message.schema.json")));
fn web_contract(branch: &str) -> Validator {
    let mut schema: Value =
        serde_json::from_str(include_str!("../../../protocol/web-demo.schema.json")).unwrap();
    // Select one direction while retaining the root for local references.
    schema.as_object_mut().unwrap().remove("anyOf");
    schema["$ref"] = format!("#/$defs/{branch}").into();
    jsonschema::validator_for(&schema).expect("bundled web contract")
}
static CONTROL: LazyLock<Validator> = LazyLock::new(|| web_contract("request"));
static CONTROL_REPLY: LazyLock<Validator> = LazyLock::new(|| web_contract("response"));

pub fn prepare() {
    LazyLock::force(&CLIENT);
    LazyLock::force(&SERVER);
    LazyLock::force(&CONTROL);
    LazyLock::force(&CONTROL_REPLY);
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub kind: String,
    pub entity_id: Uuid,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", content = "payload", deny_unknown_fields)]
pub enum Action {
    Hello {
        client_version: String,
    },
    JoinRoom {
        mode: String,
        target_room_id: Option<Uuid>,
        display_name: String,
        experiment_run_id: Option<Uuid>,
    },
    SetReady {
        ready: bool,
        lobby_generation: u32,
    },
    StartBattle {
        lobby_generation: u32,
    },
    PlayCard {
        card_instance_id: Uuid,
        target: Target,
    },
    EndTurn {},
    RestartBattle {},
    SyncState {},
    LeaveRoom {},
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Command {
    pub protocol_version: u8,
    pub command_id: Uuid,
    pub server_instance_id: Option<Uuid>,
    pub room_id: Option<Uuid>,
    pub battle_id: Option<Uuid>,
    pub round: Option<u32>,
    pub action: Action,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum Control {
    QuickStart {
        web_demo_version: u8,
        command_id: Uuid,
        scenario: String,
        display_name: String,
    },
    CertificateProbe {
        web_demo_version: u8,
        command_id: Uuid,
        case: String,
    },
}

#[derive(Debug)]
pub enum Request {
    Game(Command),
    Web(Control),
}
impl Request {
    pub fn id(&self) -> Uuid {
        match self {
            Self::Game(c) => c.command_id,
            Self::Web(
                Control::QuickStart { command_id, .. }
                | Control::CertificateProbe { command_id, .. },
            ) => *command_id,
        }
    }
}

#[derive(Debug)]
pub struct Fault {
    pub code: &'static str,
    pub id: Option<Uuid>,
}

pub fn decode(text: &str) -> Result<Request, Fault> {
    let malformed = Fault {
        code: "MALFORMED_MESSAGE",
        id: None,
    };
    let mut value = strict::parse(text)
        .ok()
        .filter(strict::integers)
        .ok_or(malformed)?;
    let id = value["command_id"].as_str().and_then(|s| {
        Uuid::parse_str(s).ok().filter(|id| {
            id.get_version_num() == 4
                && id.get_variant() == uuid::Variant::RFC4122
                && id.to_string() == s
        })
    });
    let fault = |code| Fault { code, id };
    let control = value.get("web_demo_version").is_some();
    let (version, schema) = if control {
        ("web_demo_version", &*CONTROL)
    } else {
        ("protocol_version", &*CLIENT)
    };
    if value.get(version).is_some_and(|v| v != 1) {
        return Err(fault("UNSUPPORTED_VERSION"));
    }
    if !schema.is_valid(&value) {
        let unknown = schema.iter_errors(&value).any(|e| {
            e.schema_path().as_str().ends_with("/additionalProperties")
                || matches!(e.kind(), ValidationErrorKind::FalseSchema)
        });
        return Err(fault(if unknown {
            "UNKNOWN_FIELD"
        } else {
            "MALFORMED_MESSAGE"
        }));
    }
    let invalid = |_| fault("MALFORMED_MESSAGE");
    if control {
        return serde_json::from_value(value)
            .map(Request::Web)
            .map_err(invalid);
    }
    // Move only schema-checked fields into the tagged enum, without flatten.
    let fields = value
        .as_object_mut()
        .ok_or_else(|| fault("MALFORMED_MESSAGE"))?;
    let action =
        serde_json::json!({"type": fields.remove("type"), "payload": fields.remove("payload")});
    fields.insert("action".into(), action);
    serde_json::from_value(value)
        .map(Request::Game)
        .map_err(invalid)
}

#[derive(Debug, Serialize)]
pub struct Reply {
    pub protocol_version: u8,
    pub server_instance_id: Uuid,
    pub message_seq: u64,
    pub command_id: Option<Uuid>,
    #[serde(flatten)]
    pub body: Body,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", content = "payload")]
pub enum Body {
    HelloAck {
        connection_id: Uuid,
        ruleset_version: &'static str,
        scenario: &'static str,
        experiment_run_id: Option<Uuid>,
    },
    ProtocolError {
        code: &'static str,
        stage: &'static str,
        fatal: bool,
        events: Vec<Value>,
    },
}

pub fn encode(reply: &Reply) -> Option<String> {
    let value = serde_json::to_value(reply).ok()?;
    SERVER.is_valid(&value).then(|| value.to_string())
}

pub fn valid_reply(text: &str) -> bool {
    strict::parse(text).is_ok_and(|v| {
        (strict::integers(&v) && SERVER.is_valid(&v))
            || (v["protocol_version"] == "web-demo/1" && CONTROL_REPLY.is_valid(&v))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_input_boundaries() {
        for bad in [
            r#"{"x":1,"x":2}"#,
            r#"{"x":{"a":1,"\u0061":2}}"#,
            "{}{}",
            r#""\ud800""#,
        ] {
            assert!(strict::parse(bad).is_err());
        }
        for n in [16, 17] {
            let text = "[".repeat(n) + &"]".repeat(n);
            assert_eq!(strict::parse(&text).is_ok(), n == 16);
        }
        let doc: Value =
            serde_json::from_str(include_str!("../../../protocol/examples.json")).unwrap();
        let mut command = doc["examples"][3]["message"].clone();
        command["payload"]["lobby_generation"] = u32::MAX.into();
        assert!(decode(&command.to_string()).is_ok());
        for n in [0_u64, 4294967296, 9007199254740992] {
            command["payload"]["lobby_generation"] = n.into();
            assert!(decode(&command.to_string()).is_err());
        }
        command["payload"]["lobby_generation"] = 1.0.into();
        assert!(decode(&command.to_string()).is_err());
        let mut play = doc["examples"][5]["message"].clone();
        play["round"] = 1000000.into();
        assert!(decode(&play.to_string()).is_ok());
        play["round"] = 1000001.into();
        assert!(decode(&play.to_string()).is_err());
        play["round"] = 1.into();
        play["payload"]["target"]["evil"] = true.into();
        assert_eq!(decode(&play.to_string()).unwrap_err().code, "UNKNOWN_FIELD");
        play["command_id"] = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa".to_uppercase().into();
        assert_eq!(decode(&play.to_string()).unwrap_err().id, None);
    }

    #[test]
    fn separate_control_version() {
        let mut command = serde_json::json!({"web_demo_version":1,"type":"CertificateProbe","case":"hostname","command_id":Uuid::new_v4()});
        assert!(matches!(decode(&command.to_string()), Ok(Request::Web(_))));
        command["web_demo_version"] = 2.into();
        assert_eq!(
            decode(&command.to_string()).unwrap_err().code,
            "UNSUPPORTED_VERSION"
        );
        command["web_demo_version"] = 1.into();
        command["url"] = "localhost".into();
        assert_eq!(
            decode(&command.to_string()).unwrap_err().code,
            "UNKNOWN_FIELD"
        );
        let quick = serde_json::json!({"web_demo_version":1,"type":"QuickStart","scenario":"normal","display_name":"旅人","command_id":Uuid::new_v4()});
        assert!(matches!(decode(&quick.to_string()), Ok(Request::Web(_))));
        assert!(!valid_reply(&quick.to_string()));
        let mut invalid = quick.clone();
        invalid["case"] = "hostname".into();
        assert_eq!(
            decode(&invalid.to_string()).unwrap_err().code,
            "UNKNOWN_FIELD"
        );
        let reply = serde_json::json!({"protocol_version":"web-demo/1","type":"ControlResult",
            "command_id":quick["command_id"], "payload":{"status":"rejected","code":"SERVER_BUSY"}});
        assert!(valid_reply(&reply.to_string()));
        assert!(decode(&reply.to_string()).is_err());
    }

    #[test]
    fn shared_contracts() {
        for (source, amount, client) in [
            (include_str!("../../../protocol/examples.json"), 17, true),
            (
                include_str!("../../../protocol/server-examples.json"),
                10,
                false,
            ),
        ] {
            let doc: Value = serde_json::from_str(source).unwrap();
            let cases = doc["examples"].as_array().unwrap();
            assert_eq!(cases.len(), amount);
            for case in cases {
                let text = case["message"].to_string();
                let valid = if client {
                    decode(&text).is_ok()
                } else {
                    valid_reply(&text)
                };
                assert_eq!(valid, case["expected_schema_valid"], "{}", case["name"]);
            }
        }
    }
}
