//! 协作流外层 JSON 映射：房间层的 `ChatInput`/`ChatOutbound` 与 chat-v1 帧一一对应。
//!
//! 字节、长度头、严格 UTF-8 与 Schema 校验都在传输层完成；这里只搬运字段，
//! `data` 始终按不透明字符串原样带过，不解析也不记录。

use crate::chat::{ChatForward, ChatInput, ChatOutbound, ChatReason, ChatWritten, Direction};
use serde_json::{Value, json};
use sgl_transport::ChatWrite;

/// 房间层发往协作流的帧 → chat-v1 JSON。字段与原约定同名同序，不做额外包装。
pub(crate) fn encode(frame: &ChatOutbound) -> Value {
    match frame {
        ChatOutbound::Reject { reason } => {
            json!({"v": 1, "kind": "reject", "reason": reason.as_str()})
        }
        ChatOutbound::Bound { generation, role } => json!({
            "v": 1,
            "kind": "bound",
            "generation": generation,
            "role": role.as_str(),
        }),
        ChatOutbound::Relay {
            generation,
            direction,
            seq,
            status,
        } => json!({
            "v": 1,
            "kind": "relay",
            "generation": generation,
            "direction": direction.as_str(),
            "seq": seq,
            "status": status.as_str(),
        }),
        ChatOutbound::Close { generation, reason } => json!({
            "v": 1,
            "kind": "close",
            "generation": generation,
            "reason": reason.as_str(),
        }),
        ChatOutbound::Forward(forward) => match forward {
            ChatForward::Handshake {
                generation,
                direction,
                step,
                data,
            } => json!({
                "v": 1,
                "kind": "handshake",
                "generation": generation,
                "direction": direction.as_str(),
                "step": step,
                "data": data,
            }),
            ChatForward::Record {
                generation,
                direction,
                seq,
                data,
            } => json!({
                "v": 1,
                "kind": "record",
                "generation": generation,
                "direction": direction.as_str(),
                "seq": seq,
                "data": data,
            }),
        },
    }
}

/// 已通过外层校验的客户端帧 → 房间层输入；形状不符返回 `None`。
pub(crate) fn decode(value: &Value) -> Option<ChatInput> {
    let number = |key: &str| value[key].as_u64().and_then(|n| u32::try_from(n).ok());
    let direction = || direction_of(value["direction"].as_str()?);
    let data = || value["data"].as_str().map(str::to_string);
    match value["kind"].as_str()? {
        "open" => Some(ChatInput::Open),
        "cancel" => Some(ChatInput::Cancel),
        "handshake" => Some(ChatInput::Handshake {
            generation: number("generation")?,
            direction: direction()?,
            step: u8::try_from(number("step")?).ok()?,
            data: data()?,
        }),
        "record" => Some(ChatInput::Record {
            generation: number("generation")?,
            direction: direction()?,
            seq: number("seq")?,
            data: data()?,
        }),
        "close" => Some(ChatInput::Close {
            generation: number("generation")?,
            reason: reason_of(value["reason"].as_str()?)?,
        }),
        _ => None,
    }
}

/// 传输层的写完通知 → 房间层回调参数。控制帧不派生回执。
pub(crate) fn written(write: ChatWrite) -> Option<ChatWritten> {
    match write {
        ChatWrite::Handshake { generation, step } => Some(ChatWritten::Handshake {
            generation,
            // 握手固定 1、3 由发起方发，2 由应答方发。
            direction: if step == 2 {
                Direction::R2i
            } else {
                Direction::I2r
            },
            step,
        }),
        ChatWrite::Record {
            generation,
            direction,
            seq,
        } => Some(ChatWritten::Record {
            generation,
            direction: direction_of(direction)?,
            seq,
        }),
        ChatWrite::Control => None,
    }
}

fn direction_of(text: &str) -> Option<Direction> {
    match text {
        "i2r" => Some(Direction::I2r),
        "r2i" => Some(Direction::R2i),
        _ => None,
    }
}

fn reason_of(text: &str) -> Option<ChatReason> {
    const REASONS: [ChatReason; 17] = [
        ChatReason::Cancelled,
        ChatReason::Unsupported,
        ChatReason::NotEligible,
        ChatReason::AlreadyOpen,
        ChatReason::Timeout,
        ChatReason::BadFrame,
        ChatReason::BadOrder,
        ChatReason::Stale,
        ChatReason::Duplicate,
        ChatReason::Gap,
        ChatReason::Limit,
        ChatReason::HandshakeFailed,
        ChatReason::Unverified,
        ChatReason::AuthFailed,
        ChatReason::InvalidContent,
        ChatReason::Expired,
        ChatReason::Ended,
    ];
    REASONS.into_iter().find(|reason| reason.as_str() == text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::{ChatInput, RelayStatus, Role};
    use serde_json::json;
    use sgl_transport::ChatFrame;

    const DATA: &str = "AQIDBA==";

    /// 房间层写出的每一类帧都要能通过传输层的 chat-v1 校验。
    #[test]
    fn outbound_frames_pass_the_transport_contract() {
        for frame in [
            ChatOutbound::Reject {
                reason: ChatReason::NotEligible,
            },
            ChatOutbound::Bound {
                generation: 7,
                role: Role::Responder,
            },
            ChatOutbound::Relay {
                generation: 7,
                direction: Direction::I2r,
                seq: 3,
                status: RelayStatus::Queued,
            },
            ChatOutbound::Forward(ChatForward::Handshake {
                generation: 7,
                direction: Direction::R2i,
                step: 2,
                data: DATA.to_string(),
            }),
            ChatOutbound::Forward(ChatForward::Record {
                generation: 7,
                direction: Direction::I2r,
                seq: 3,
                data: DATA.to_string(),
            }),
            ChatOutbound::Close {
                generation: 7,
                reason: ChatReason::Limit,
            },
        ] {
            let value = encode(&frame);
            assert!(
                ChatFrame::outbound(value.clone()).is_some(),
                "传输层拒收：{value}"
            );
        }
    }

    #[test]
    fn inbound_frames_map_to_room_inputs() {
        assert_eq!(
            decode(&json!({"v": 1, "kind": "open", "purpose": "tactics"})),
            Some(ChatInput::Open)
        );
        assert_eq!(
            decode(&json!({"v": 1, "kind": "cancel"})),
            Some(ChatInput::Cancel)
        );
        assert_eq!(
            decode(&json!({
                "v": 1, "kind": "handshake", "generation": 7,
                "direction": "r2i", "step": 2, "data": DATA,
            })),
            Some(ChatInput::Handshake {
                generation: 7,
                direction: Direction::R2i,
                step: 2,
                data: DATA.to_string(),
            })
        );
        assert_eq!(
            decode(&json!({
                "v": 1, "kind": "record", "generation": 7,
                "direction": "i2r", "seq": 3, "data": DATA,
            })),
            Some(ChatInput::Record {
                generation: 7,
                direction: Direction::I2r,
                seq: 3,
                data: DATA.to_string(),
            })
        );
        assert_eq!(
            decode(&json!({"v": 1, "kind": "close", "generation": 7, "reason": "ENDED"})),
            Some(ChatInput::Close {
                generation: 7,
                reason: ChatReason::Ended,
            })
        );
        assert_eq!(
            decode(&json!({"v": 1, "kind": "bound", "generation": 7, "role": "initiator"})),
            None,
            "服务器帧不是合法输入"
        );
    }

    #[test]
    fn written_notifications_keep_direction_and_skip_control() {
        assert_eq!(
            written(ChatWrite::Handshake {
                generation: 7,
                step: 2,
            }),
            Some(ChatWritten::Handshake {
                generation: 7,
                direction: Direction::R2i,
                step: 2,
            })
        );
        assert_eq!(
            written(ChatWrite::Handshake {
                generation: 7,
                step: 3,
            }),
            Some(ChatWritten::Handshake {
                generation: 7,
                direction: Direction::I2r,
                step: 3,
            })
        );
        assert_eq!(
            written(ChatWrite::Record {
                generation: 7,
                direction: "r2i",
                seq: 4,
            }),
            Some(ChatWritten::Record {
                generation: 7,
                direction: Direction::R2i,
                seq: 4,
            })
        );
        assert_eq!(written(ChatWrite::Control), None, "控制帧不派生回执");
    }
}
