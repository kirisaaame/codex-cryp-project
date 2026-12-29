//! Framing for the optional tactical stream. The game decoder never calls this module.
//! This layer checks the outer envelope only. The caller owns stream identity,
//! session state, role binding and the lifetime of each sequence counter.
use crate::strict;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use jsonschema::Validator;
use serde_json::Value;
use std::{fmt, sync::LazyLock};

pub const CHAT_MAX_BODY: usize = 4096;
static WIRE: LazyLock<Validator> =
    LazyLock::new(|| crate::contract(include_str!("../../../protocol/chat-v1.schema.json")));

/// The actual writer of this hop. Never infer it from untrusted fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatSource {
    Client,
    Server,
}

/// Opaque validated envelope shared by transport and room. No DerefMut, no
/// deserialization shortcut and no raw contents in diagnostics.
#[derive(Clone, PartialEq, Eq)]
pub struct ChatFrame(Value);

impl ChatFrame {
    /// Construct a server-to-client envelope. Ok to use for relay frames too.
    /// Network input must go through decode_chat or decode_chat_body.
    pub fn outbound(value: Value) -> Option<Self> {
        validate(&value, ChatSource::Server).ok()?;
        (value.to_string().len() <= CHAT_MAX_BODY).then_some(Self(value))
    }

    pub fn value(&self) -> &Value {
        &self.0
    }
}

impl fmt::Debug for ChatFrame {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ChatFrame(<redacted>)")
    }
}

/// Do not propagate malformed contents, field names or library errors to logs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BadChatFrame;
impl fmt::Display for BadChatFrame {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("BAD_FRAME")
    }
}
impl std::error::Error for BadChatFrame {}

/// Read exactly four bytes, then call this before allocating a body.
pub fn chat_body_len(header: [u8; 4]) -> Result<usize, BadChatFrame> {
    let n = u32::from_be_bytes(header) as usize;
    if (1..=CHAT_MAX_BODY).contains(&n) {
        Ok(n)
    } else {
        Err(BadChatFrame)
    }
}

fn validate(value: &Value, source: ChatSource) -> Result<(), BadChatFrame> {
    let allowed = match value["kind"].as_str() {
        Some("open" | "cancel") => source == ChatSource::Client,
        Some("reject" | "bound" | "relay") => source == ChatSource::Server,
        Some("handshake" | "record" | "close") => true,
        _ => false,
    };
    if !allowed || !WIRE.is_valid(value) || !strict::integers(value) {
        return Err(BadChatFrame);
    }
    // Schema checks alphabet and padding shape. Also reject non-zero trailing bits.
    if let Some(data) = value["data"].as_str() {
        STANDARD.decode(data).map_err(|_| BadChatFrame)?;
    }
    Ok(())
}

/// For a stream reader that has already consumed the length prefix.
pub fn decode_chat_body(body: &[u8], source: ChatSource) -> Result<ChatFrame, BadChatFrame> {
    if !(1..=CHAT_MAX_BODY).contains(&body.len()) {
        return Err(BadChatFrame);
    }
    let text = std::str::from_utf8(body).map_err(|_| BadChatFrame)?;
    if text.starts_with('\u{feff}') {
        return Err(BadChatFrame);
    }
    let value = strict::parse(text).map_err(|_| BadChatFrame)?;
    validate(&value, source)?;
    Ok(ChatFrame(value))
}

/// Decode one complete length-prefixed frame. Reject trailing bytes or a partial frame.
pub fn decode_chat(bytes: &[u8], source: ChatSource) -> Result<ChatFrame, BadChatFrame> {
    let (header, body) = bytes.split_first_chunk::<4>().ok_or(BadChatFrame)?;
    if chat_body_len(*header)? != body.len() {
        return Err(BadChatFrame);
    }
    decode_chat_body(body, source)
}

/// Produce exactly one frame, including its four-byte big-endian length.
pub fn encode_chat(frame: &ChatFrame, source: ChatSource) -> Result<Vec<u8>, BadChatFrame> {
    validate(frame.value(), source)?;
    let mut bytes = vec![0; 4];
    serde_json::to_writer(&mut bytes, frame.value()).map_err(|_| BadChatFrame)?;
    let length = bytes.len() - 4;
    if length > CHAT_MAX_BODY {
        return Err(BadChatFrame);
    }
    bytes[..4].copy_from_slice(&(length as u32).to_be_bytes());
    Ok(bytes)
}
