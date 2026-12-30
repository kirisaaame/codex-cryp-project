//! Outbound wire types. The room builds one projection per recipient.
//! Closed vocabularies and numeric bounds are enforced by the bundled schemas.
use super::{CONTROL_REPLY, SERVER, Uuid, strict};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub const MAX_MESSAGE_BYTES: usize = 65_536;

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlayerView {
    pub player_id: Uuid,
    pub seat: u8,
    pub display_name: String,
    pub ready: bool,
    pub connected: bool,
    pub hp: u8,
    pub max_hp: u8,
    pub energy: u8,
    pub block: u16,
    pub ended_turn: bool,
    pub draw_count: u8,
    pub hand_count: u8,
    pub discard_count: u8,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HandCard {
    pub card_instance_id: Uuid,
    pub definition_id: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnemyView {
    pub entity_id: Uuid,
    pub definition_id: String,
    pub hp: u8,
    pub max_hp: u8,
    pub block: u16,
    pub intent_damage: u8,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PublicAction {
    pub event_id: Uuid,
    pub trace_id: Uuid,
    pub revision: u64,
    pub kind: String,
    pub actor_id: Option<Uuid>,
    pub target_id: Option<Uuid>,
    pub card_definition_id: Option<String>,
    pub amount: Option<u16>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub room_id: Uuid,
    pub revision: u64,
    pub lobby_generation: u32,
    pub host_player_id: Uuid,
    pub viewer_player_id: Uuid,
    pub scenario: String,
    pub experiment_run_id: Option<Uuid>,
    pub ruleset_version: String,
    pub phase: String,
    pub battle_id: Option<Uuid>,
    pub round: Option<u32>,
    pub players: Vec<PlayerView>,
    pub self_hand: Vec<HandCard>,
    pub enemy: Option<EnemyView>,
    pub public_log: Vec<PublicAction>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TeachingEvent {
    pub event_id: Uuid,
    pub trace_id: Uuid,
    pub source: String,
    pub producer: String,
    pub node: String,
    pub outcome: String,
    pub sequence: u16,
    pub room_id: Option<Uuid>,
    pub battle_id: Option<Uuid>,
    pub command_id: Option<Uuid>,
    pub code: Option<String>,
    pub explanation_key: String,
    pub evidence_ref: Option<Uuid>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Applied,
    Rejected,
    Noop,
    Duplicate,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Original {
    pub status: Status,
    pub code: Option<String>,
    pub committed_revision: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JoinRoomResult {
    pub status: Status,
    pub code: Option<String>,
    pub player_id: Option<Uuid>,
    pub snapshot: Option<Box<Snapshot>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandResult {
    pub status: Status,
    pub code: Option<String>,
    pub original: Option<Original>,
    pub snapshot: Box<Snapshot>,
    pub events: Vec<TeachingEvent>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StateUpdate {
    pub reason: String,
    pub snapshot: Box<Snapshot>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoomClosed {
    pub reason: String,
    pub snapshot: Box<Snapshot>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LeaveRoomResult {
    pub status: Status,
    pub code: Option<String>,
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
    JoinRoomResult(JoinRoomResult),
    CommandResult(CommandResult),
    StateUpdate(StateUpdate),
    LeaveRoomResult(LeaveRoomResult),
    RoomClosed(RoomClosed),
    ProtocolError {
        code: &'static str,
        stage: &'static str,
        fatal: bool,
        events: Vec<TeachingEvent>,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlResult {
    pub status: Status,
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_player_id: Option<Uuid>,
}

/// Only for the independent Node TLS probe. A QUIC connection observation
/// belongs to the connection trace, never to this control response.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CertificateResult {
    pub run_id: Uuid,
    pub event_id: Uuid,
    pub case: String,
    pub source: String,
    pub executor: String,
    pub verified: bool,
    pub blocked: bool,
    pub code: Option<String>,
    pub category: String,
    pub duration_ms: f64,
    pub protocol: Option<String>,
    pub cipher: Option<String>,
    pub certificate_fingerprint256: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload", deny_unknown_fields)]
pub enum WebBody {
    ControlResult(ControlResult),
    CertificateResult(Box<CertificateResult>),
}

pub fn encode(reply: &Reply) -> Option<String> {
    let value = serde_json::to_value(reply).ok()?;
    if !valid_game(&value) {
        return None;
    }
    bounded(&value)
}

pub fn encode_web(command_id: Uuid, body: &WebBody) -> Option<String> {
    let mut value = serde_json::to_value(body).ok()?;
    value["protocol_version"] = "web-demo/1".into();
    value["command_id"] = command_id.to_string().into();
    if !CONTROL_REPLY.is_valid(&value) {
        return None;
    }
    bounded(&value)
}

fn bounded(value: &Value) -> Option<String> {
    let text = value.to_string();
    (text.len() <= MAX_MESSAGE_BYTES).then_some(text)
}

pub fn valid_reply(text: &str) -> bool {
    text.len() <= MAX_MESSAGE_BYTES
        && strict::parse(text).is_ok_and(|value| {
            if value["protocol_version"] == "web-demo/1" {
                CONTROL_REPLY.is_valid(&value)
            } else {
                valid_game(&value)
            }
        })
}

// Keep these cross-field checks in sync with protocol/replies.mjs. The schema
// checks the shape first, so equality and ordering below operate on known types.
fn valid_game(m: &Value) -> bool {
    if !strict::integers(m) || !SERVER.is_valid(m) {
        return false;
    }
    let p = &m["payload"];
    if let Some(s) = p.get("snapshot").filter(|s| !s.is_null()) {
        let Some(players) = s["players"].as_array() else {
            return false;
        };
        // A sorted two-seat roster has at most one owner per seat. Names may repeat.
        let Some(hand) = s["self_hand"].as_array() else {
            return false;
        };
        let mut cards = HashSet::new();
        if !players
            .iter()
            .any(|p| p["player_id"] == s["host_player_id"])
            || players.windows(2).any(|pair| {
                pair[0]["seat"].as_u64() >= pair[1]["seat"].as_u64()
                    || pair[0]["player_id"] == pair[1]["player_id"]
            })
            || hand
                .iter()
                .any(|card| !cards.insert(&card["card_instance_id"]))
        {
            return false;
        }
        let Some(viewer) = players
            .iter()
            .find(|v| v["player_id"] == s["viewer_player_id"])
        else {
            return false;
        };
        if (m["type"] == "JoinRoomResult" && p["player_id"] != s["viewer_player_id"])
            || viewer["hand_count"].as_u64() != Some(hand.len() as u64)
            || p["original"]["committed_revision"].as_u64() > s["revision"].as_u64()
        {
            return false;
        }
    }
    let Some(events) = p["events"].as_array() else {
        return true;
    };
    const DECODE: usize = 1;
    const AUTHORIZE: usize = 2;
    const DEDUP: usize = 3;
    const COMMIT: usize = 5;
    let stages = [
        "command_received",
        "decode",
        "authorize",
        "dedup",
        "rule_check",
        "state_commit",
    ];
    let failure = (m["type"] == "ProtocolError").then_some(if p["stage"] == "session" {
        AUTHORIZE
    } else {
        DECODE
    });
    let last = failure.unwrap_or(if p["status"] == "duplicate" {
        DEDUP
    } else {
        COMMIT
    });
    let mut previous: Option<(usize, u64, bool, bool)> = None;
    let mut seen = HashSet::new();
    for e in events {
        let Some(stage) = stages.iter().position(|name| e["node"] == *name) else {
            return false;
        };
        let outcome = e["outcome"].as_str().unwrap_or_default();
        let Some(sequence) = e["sequence"].as_u64() else {
            return false;
        };
        if stage > last
            || !seen.insert(&e["event_id"])
            || e["command_id"] != m["command_id"]
            || (!m["command_id"].is_null() && e["trace_id"] != m["command_id"])
            || e["explanation_key"] != format!("{}.{outcome}", stages[stage])
            || (!p["snapshot"].is_null()
                && !e["room_id"].is_null()
                && e["room_id"] != p["snapshot"]["room_id"])
            || (stage == COMMIT && p["status"] != "applied")
            || (failure == Some(stage) && !matches!(outcome, "entered" | "rejected"))
        {
            return false;
        }
        if let Some((prev, seq, entered, terminal)) = previous
            && (terminal
                || sequence <= seq
                || stage < prev
                || (stage == prev && (!entered || outcome == "entered")))
        {
            return false;
        }
        let duplicate = stage == DEDUP && outcome == "info";
        if outcome == "rejected" {
            if e["code"] != p["code"]
                || (failure.is_none() && p["status"] != "rejected")
                || failure.is_some_and(|v| v != stage)
            {
                return false;
            }
        } else if duplicate {
            if p["status"] != "duplicate" || e["code"] != "DUPLICATE_COMMAND" {
                return false;
            }
        } else if !e["code"].is_null()
            || (p["status"] == "duplicate" && stage == DEDUP && outcome != "entered")
        {
            return false;
        }
        previous = Some((
            stage,
            sequence,
            outcome == "entered",
            outcome == "rejected" || duplicate,
        ));
    }
    true
}
