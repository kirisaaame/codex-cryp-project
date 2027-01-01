//! 权威房间服务。
//!
//! 房间串行处理已验证的命令，维护连接身份、幂等缓存和个性化快照，
//! 并在真人离开时按协议减少玩家、归档中止或关闭房间。
//! 传输层负责证书、帧与连接；本 crate 不读取网络或文件系统。

mod cache;
mod chat;
mod config;
mod project;
mod room;
#[cfg(feature = "s9-timing")]
mod s9;
mod service;
mod wire;

#[cfg(test)]
mod tests;

pub use chat::{
    ChatForward, ChatInput, ChatLimits, ChatOutbound, ChatReason, ChatSend, ChatWritten, Direction,
    RelayStatus, Role,
};
pub use config::RoomConfig;
pub use service::{Metrics, RoomService, ShutdownCounts, ShutdownReport, Sink};
