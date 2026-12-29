//! 协作流（战术聊天室）的房间层：成员资格、双端同意、座位与代次绑定、转发资格与回收。
//!
//! 本模块只处理服务端可见的外层帧。内层正文始终是不透明数据：不解析、不记录、
//! 不落盘，也不让它进入游戏裁决路径（不占游戏序号、命令预算与幂等缓存）。
//! 传输层按 [docs/20 第 7.2 节](../../../docs/20-混合信道加密与战术聊天室.md) 完成
//! 长度头、严格 UTF-8、重复键与 Schema 校验后，才把帧交给 `RoomService::chat`。

use sgl_domain::{GameState, Phase};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// 每方向滚动窗口内最多转发的记录条数。
pub const RATE: usize = 5;
/// 限速滚动窗口长度。
pub const WINDOW: Duration = Duration::from_millis(1000);
/// 每方向待写帧上限：房间待发 + 传输已收、等写完，同一帧只计一次。
pub const QUEUE: usize = 16;
/// 首个合法申请后等待对端同意的上限。
pub const WAIT: Duration = Duration::from_secs(30);

/// 协作流的时间与容量上限。默认值即第 7 节的约定，测试可缩短。
#[derive(Clone, Copy, Debug)]
pub struct ChatLimits {
    pub wait: Duration,
    pub window: Duration,
    pub rate: usize,
    pub queue: usize,
}

impl Default for ChatLimits {
    fn default() -> Self {
        Self {
            wait: WAIT,
            window: WINDOW,
            rate: RATE,
            queue: QUEUE,
        }
    }
}

/// 座位决定的角色：座位 1 是发起方，座位 2 是应答方。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Initiator,
    Responder,
}

impl Role {
    /// 座位号到角色。座位只有 1、2 有效。
    pub fn of(seat: u8) -> Option<Self> {
        match seat {
            1 => Some(Self::Initiator),
            2 => Some(Self::Responder),
            _ => None,
        }
    }

    pub fn seat(self) -> u8 {
        match self {
            Self::Initiator => 1,
            Self::Responder => 2,
        }
    }

    pub fn peer(self) -> Self {
        match self {
            Self::Initiator => Self::Responder,
            Self::Responder => Self::Initiator,
        }
    }

    pub fn direction(self) -> Direction {
        match self {
            Self::Initiator => Direction::I2r,
            Self::Responder => Direction::R2i,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Initiator => "initiator",
            Self::Responder => "responder",
        }
    }

    pub(crate) fn index(self) -> usize {
        match self {
            Self::Initiator => 0,
            Self::Responder => 1,
        }
    }
}

/// 帧方向：`i2r` 为发起方到应答方，`r2i` 反之。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    I2r,
    R2i,
}

impl Direction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::I2r => "i2r",
            Self::R2i => "r2i",
        }
    }

    /// 该方向的发送侧：`i2r` 属发起方，`r2i` 属应答方。
    pub fn sender(self) -> Role {
        match self {
            Self::I2r => Role::Initiator,
            Self::R2i => Role::Responder,
        }
    }
}

/// 房间层把一帧交给第二条流时的三态结果。
///
/// `Queued` 只表示进了传输层写队列，帧要等 `ChatWritten` 回调才算写完；
/// `Full` 表示写队列已满，帧留在房间队首等 `chat_writable`；`Closed` 表示该
/// 句柄对应的流已封口（换流或断开后的旧句柄），本次不再重试。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatSend {
    Queued,
    Full,
    Closed,
}

/// 传输层报告“某帧已经整帧写完”。控制帧不派生回执，只有记录才回 `relay(written)`。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatWritten {
    Handshake {
        generation: u32,
        direction: Direction,
        step: u8,
    },
    Record {
        generation: u32,
        direction: Direction,
        seq: u32,
    },
}

/// 回调对应的已完成帧，用于与队首比对。
#[derive(Clone, Copy)]
enum Done {
    Handshake(u8),
    Record(u32),
}

/// `relay` 状态。两者都不能作为对端已读依据。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RelayStatus {
    Queued,
    Written,
}

impl RelayStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Written => "written",
        }
    }
}

/// 结果码闭集，与第 7.3 节一致。服务器只发出其中一部分。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatReason {
    Cancelled,
    Unsupported,
    NotEligible,
    AlreadyOpen,
    Timeout,
    BadFrame,
    BadOrder,
    Stale,
    Duplicate,
    Gap,
    Limit,
    HandshakeFailed,
    Unverified,
    AuthFailed,
    InvalidContent,
    Expired,
    Ended,
}

impl ChatReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cancelled => "CANCELLED",
            Self::Unsupported => "UNSUPPORTED",
            Self::NotEligible => "NOT_ELIGIBLE",
            Self::AlreadyOpen => "ALREADY_OPEN",
            Self::Timeout => "TIMEOUT",
            Self::BadFrame => "BAD_FRAME",
            Self::BadOrder => "BAD_ORDER",
            Self::Stale => "STALE",
            Self::Duplicate => "DUPLICATE",
            Self::Gap => "GAP",
            Self::Limit => "LIMIT",
            Self::HandshakeFailed => "HANDSHAKE_FAILED",
            Self::Unverified => "UNVERIFIED",
            Self::AuthFailed => "AUTH_FAILED",
            Self::InvalidContent => "INVALID_CONTENT",
            Self::Expired => "EXPIRED",
            Self::Ended => "ENDED",
        }
    }
}

/// 转发给对端的帧：外层字段原样带出，`data` 不解读。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChatForward {
    Handshake {
        generation: u32,
        direction: Direction,
        step: u8,
        data: String,
    },
    Record {
        generation: u32,
        direction: Direction,
        seq: u32,
        data: String,
    },
}

/// 服务器发往协作流的帧。传输层负责编码为第 7.2 节的 JSON 并加长度头。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChatOutbound {
    Reject {
        reason: ChatReason,
    },
    Bound {
        generation: u32,
        role: Role,
    },
    Relay {
        generation: u32,
        direction: Direction,
        seq: u32,
        status: RelayStatus,
    },
    Forward(ChatForward),
    Close {
        generation: u32,
        reason: ChatReason,
    },
}

/// 客户端提交的帧。传输层已完成 Schema 校验，房间层只做绑定、方向、次序与容量判定。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChatInput {
    /// 本端同意开启（首帧 `open`）。
    Open,
    /// 绑定前取消；与分配交错时以取消为准。
    Cancel,
    Handshake {
        generation: u32,
        direction: Direction,
        step: u8,
        data: String,
    },
    Record {
        generation: u32,
        direction: Direction,
        seq: u32,
        data: String,
    },
    Close {
        generation: u32,
        reason: ChatReason,
    },
}

/// 投递目标：按角色寻址，房间层不保存也不需要玩家标识。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ChatTarget {
    Role(Role),
}

/// 一次事件的结果，供 actor 更新计数、日志与等待期限。
#[derive(Default)]
pub(crate) struct Step {
    /// 当前待定申请的期限令牌；与已有的同一令牌不重复调度。
    pub deadline: Option<u64>,
    /// 本次分配的聊天代次。
    pub bound: Option<u32>,
    /// 本次结束的会话代次与原因。
    pub closed: Option<(u32, ChatReason)>,
    /// 本次交给传输层写队列的记录帧数（不含只留在房间队首的帧）。
    pub queued: u64,
    /// 本次由传输层回报整帧写完的记录条数。
    pub written: u64,
}

struct Pending {
    role: Role,
    token: u64,
    at: Instant,
    battle: String,
}

struct Side {
    /// 本方向下一个期望的记录序号，1 起；`u32::MAX` 用过后为 `2^32`（已用尽）。
    next_seq: u64,
    /// 首条记录是确认帧，只占独立配额。
    first: bool,
    /// 滚动窗口内的记录时刻。
    recent: VecDeque<Instant>,
    /// 待交给第二条流的帧，队首写不进去就停在这里。
    queue: VecDeque<Queued>,
    /// 已交给第二条流、等 `ChatWritten` 回调的帧，按写出顺序排列。
    inflight: VecDeque<Queued>,
}

impl Default for Side {
    fn default() -> Self {
        Self {
            next_seq: 1,
            first: true,
            recent: VecDeque::new(),
            queue: VecDeque::new(),
            inflight: VecDeque::new(),
        }
    }
}

#[derive(Clone)]
enum Queued {
    Handshake { step: u8, data: String },
    Record { seq: u32, data: String },
}

struct Session {
    generation: u32,
    battle: String,
    /// 已完成的握手步数。
    step: u8,
    sides: [Side; 2],
}

/// 房间内的协作流状态。随房间一起创建、一起回收，没有跨房共享。
pub(crate) struct Chat {
    limits: ChatLimits,
    /// 本房间累计分配的最新一代，只增不复用。
    generations: u32,
    tokens: u64,
    pending: Option<Pending>,
    session: Option<Session>,
    /// 每座位待写的控制帧（`reject`/`bound`/`relay`/`close`）。
    ///
    /// 控制帧同样要过第二条流的写队列：写满时留在队首等 `resume` 补投，
    /// 恰好投递一次；旧流封口（`Closed`）时丢弃，不重投到新流。
    outbox: [VecDeque<ChatOutbound>; 2],
    /// 本次事件里写出返回 `Closed` 的座位：该座位的第二条流已封口。
    ///
    /// 收尾推迟到事件末尾统一做，避免在借用座位队列时重入 `end`。
    sealed: [bool; 2],
}

impl Chat {
    pub(crate) fn new(limits: ChatLimits) -> Self {
        Self {
            limits,
            generations: 0,
            tokens: 0,
            pending: None,
            session: None,
            outbox: [VecDeque::new(), VecDeque::new()],
            sealed: [false; 2],
        }
    }

    /// 仍有待定申请或绑定会话。
    pub(crate) fn active(&self) -> bool {
        self.pending.is_some() || self.session.is_some()
    }

    /// 待定申请的期限令牌，没有申请时为 `None`。
    pub(crate) fn pending_token(&self) -> Option<u64> {
        self.pending.as_ref().map(|pending| pending.token)
    }

    /// 控制帧入队并尽力写出：写满时留在队首等下一次 `resume` 补投。
    fn deliver(
        &mut self,
        target: Role,
        frame: ChatOutbound,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
    ) {
        self.outbox[target.index()].push_back(frame);
        self.pump(target, write);
    }

    /// 按顺序写出该座位的控制帧：写满即停；旧流封口（`Closed`）则清空该座位的队列
    /// （旧帧不续投到新流）并记下本次事件末尾收尾。
    fn pump(&mut self, target: Role, write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend) {
        let mut sealed = false;
        let queue = &mut self.outbox[target.index()];
        while let Some(front) = queue.front() {
            match write(ChatTarget::Role(target), front.clone()) {
                ChatSend::Queued => {
                    queue.pop_front();
                }
                ChatSend::Closed => {
                    queue.clear();
                    sealed = true;
                    break;
                }
                ChatSend::Full => break,
            }
        }
        if sealed {
            self.sealed[target.index()] = true;
        }
    }

    /// 两端各补投一次：入口在判定前重试上次没写出去的控制帧。
    fn pump_all(&mut self, write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend) {
        for role in [Role::Initiator, Role::Responder] {
            self.pump(role, write);
        }
    }

    /// 测试专用：把某方向的期望序号推到指定位置，用于覆盖序号空间边界。
    #[cfg(test)]
    pub(crate) fn set_next_seq(&mut self, role: Role, next_seq: u32) {
        if let Some(session) = self.session.as_mut() {
            session.sides[role.index()].next_seq = u64::from(next_seq);
        }
    }

    /// 处理一条已通过外层校验的帧。
    pub(crate) fn submit(
        &mut self,
        state: &GameState,
        role: Role,
        input: ChatInput,
        now: Instant,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
    ) -> Step {
        let mut step = Step::default();
        self.pump_all(write);
        self.seal(write, &mut step);
        self.expire(now, write);
        self.reconcile_into(state, write, &mut step);
        match input {
            ChatInput::Open => self.open(state, role, now, write, &mut step),
            ChatInput::Cancel => self.cancel(role, write, &mut step),
            ChatInput::Handshake {
                generation,
                direction,
                step: number,
                data,
            } => self.handshake(role, generation, direction, number, &data, write, &mut step),
            ChatInput::Record {
                generation,
                direction,
                seq,
                data,
            } => self.record(
                role, generation, direction, seq, &data, now, write, &mut step,
            ),
            ChatInput::Close { generation, reason } => {
                self.close(generation, reason, write, &mut step)
            }
        }
        self.seal(write, &mut step);
        step.deadline = self.pending_token();
        step
    }

    /// 等待期限到达：只有令牌仍对应同一次申请时才回 `TIMEOUT`。
    pub(crate) fn expire_token(
        &mut self,
        token: u64,
        now: Instant,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
    ) -> Step {
        let mut step = Step::default();
        self.pump_all(write);
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| pending.token == token)
        {
            self.expire(now, write);
        }
        self.seal(write, &mut step);
        step.deadline = self.pending_token();
        step
    }

    /// 玩家离开（离房或断线）：申请作废，绑定会话结束。
    ///
    /// 任何一员变更都会让待定申请失去意义：申请方离开无人可绑定，对端离开
    /// 则再无人同意。期限任务由调用方按返回的令牌撤销。
    pub(crate) fn leave(
        &mut self,
        _role: Role,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
    ) -> Step {
        let mut step = Step::default();
        self.pump_all(write);
        self.pending = None;
        if self.session.is_some() {
            self.end(ChatReason::Ended, write, &mut step);
        }
        step.deadline = self.pending_token();
        step
    }

    /// 当前绑定的第二条流关闭（对端 FIN、取消读取、写端封口或写出返回 `Closed`）：
    /// 释放该座位的待定申请并结束本代。
    ///
    /// actor 只在「连接 + 流编号」与该座位的记录一致时调用：迟到的旧流通知与同一条
    /// 流的重复通知都不会重入这里；即便重入，没有会话也没有申请时不留任何后果。
    /// 游戏连接与房间状态完全不受影响：本代结束后两端重新 `open` 才分配更大的新代次。
    pub(crate) fn stream_closed(
        &mut self,
        role: Role,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
    ) -> Step {
        let mut step = Step::default();
        self.pump_all(write);
        self.close_seat(role, write, &mut step);
        step.deadline = self.pending_token();
        step
    }

    /// 座位对应的流已不存在：撤销它自己的待定申请，并结束本代（两端各一次 `close{ENDED}`）。
    ///
    /// `end` 先取走会话再写通知，所以对已封口的端点写 `close` 失败也不会递归收尾。
    fn close_seat(
        &mut self,
        role: Role,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
        step: &mut Step,
    ) {
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| pending.role == role)
        {
            self.pending = None;
        }
        if self.session.is_some() {
            self.end(ChatReason::Ended, write, step);
        }
    }

    /// 本次事件里写出返回 `Closed` 的座位统一收尾：旧代不继续占着绑定。
    fn seal(
        &mut self,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
        step: &mut Step,
    ) {
        let sealed = std::mem::take(&mut self.sealed);
        for role in [Role::Initiator, Role::Responder] {
            if sealed[role.index()] {
                self.close_seat(role, write, step);
            }
        }
        // 结束本代时写 `close` 失败也会置位：那是「这代已经没有可写端点」，不能留给下一次事件。
        self.sealed = [false; 2];
    }

    /// 房间关闭或停服：尽力通知在绑两端后清空，不等待传输层排空。
    pub(crate) fn abort(
        &mut self,
        reason: ChatReason,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
    ) -> Step {
        let mut step = Step::default();
        self.pump_all(write);
        self.pending = None;
        self.end(reason, write, &mut step);
        step
    }

    /// 传输层第二条流可写后重试停在队首的帧。
    ///
    /// 不改变申请与会话状态，只补一次 `flush`：进了写队列的帧才移到等写完，
    /// 记录的回执仍要等 `written` 回调。
    pub(crate) fn resume(
        &mut self,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
    ) -> Step {
        let mut step = Step::default();
        self.pump_all(write);
        // 补投控制帧时写端返回 `Closed`：本代已结束，先收尾，本次不再转发记录。
        self.seal(write, &mut step);
        self.flush(write, &mut step);
        self.seal(write, &mut step);
        step.deadline = self.pending_token();
        step
    }

    /// 传输层报告一帧已整帧写完：记录才向发送端回报 `written`，控制帧只释放占用。
    ///
    /// 旧代次、方向或序号与队首不符的回调一律忽略：换流后的旧回调不能影响新会话。
    pub(crate) fn written(
        &mut self,
        written: ChatWritten,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
    ) -> Step {
        let mut step = Step::default();
        let mut exhausted = false;
        let mut receipt = None;
        if let Some(session) = self.session.as_mut() {
            let generation = match written {
                ChatWritten::Handshake { generation, .. }
                | ChatWritten::Record { generation, .. } => generation,
            };
            if generation == session.generation {
                let (direction, done) = match written {
                    ChatWritten::Handshake {
                        direction,
                        step: number,
                        ..
                    } => (direction, Done::Handshake(number)),
                    ChatWritten::Record { direction, seq, .. } => (direction, Done::Record(seq)),
                };
                let role = direction.sender();
                let side = &mut session.sides[role.index()];
                let matched = side
                    .inflight
                    .front()
                    .is_some_and(|frame| match (frame, done) {
                        (Queued::Handshake { step, .. }, Done::Handshake(number)) => {
                            *step == number
                        }
                        (Queued::Record { seq, .. }, Done::Record(number)) => *seq == number,
                        _ => false,
                    });
                if matched {
                    let frame = side.inflight.pop_front();
                    if let Some(Queued::Record { seq, .. }) = frame {
                        step.written += 1;
                        receipt = Some((role, generation, direction, seq));
                        // 序号空间用尽的最后一条写完：结束本代，要求重新申请核验。
                        exhausted = side.next_seq > u32::MAX as u64
                            && side.inflight.is_empty()
                            && side.queue.is_empty();
                    }
                }
            }
        }
        if let Some((role, generation, direction, seq)) = receipt {
            self.deliver(
                role,
                ChatOutbound::Relay {
                    generation,
                    direction,
                    seq,
                    status: RelayStatus::Written,
                },
                write,
            );
        }
        if exhausted {
            self.end(ChatReason::Limit, write, &mut step);
        }
        self.seal(write, &mut step);
        step.deadline = self.pending_token();
        step
    }

    /// 战斗结束、重开或换绑后清空，不推进游戏状态。
    pub(crate) fn reconcile(
        &mut self,
        state: &GameState,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
    ) -> Step {
        let mut step = Step::default();
        self.pump_all(write);
        self.reconcile_into(state, write, &mut step);
        self.seal(write, &mut step);
        step.deadline = self.pending_token();
        step
    }

    fn reconcile_into(
        &mut self,
        state: &GameState,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
        step: &mut Step,
    ) {
        let battle = battle(state);
        let alive = state.phase == Phase::PlayerPhase;
        if let Some(pending) = &self.pending
            && (pending.battle != battle || !alive)
        {
            let role = pending.role;
            self.pending = None;
            self.deliver(
                role,
                ChatOutbound::Reject {
                    reason: ChatReason::Cancelled,
                },
                write,
            );
        }
        if let Some(session) = &self.session
            && (session.battle != battle || !alive)
        {
            self.end(ChatReason::Ended, write, step);
        }
    }

    fn expire(
        &mut self,
        now: Instant,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
    ) {
        let Some(pending) = &self.pending else {
            return;
        };
        if now.saturating_duration_since(pending.at) < self.limits.wait {
            return;
        }
        let role = pending.role;
        self.pending = None;
        self.deliver(
            role,
            ChatOutbound::Reject {
                reason: ChatReason::Timeout,
            },
            write,
        );
    }

    fn open(
        &mut self,
        state: &GameState,
        role: Role,
        now: Instant,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
        step: &mut Step,
    ) {
        if !eligible(state) {
            self.deliver(
                role,
                ChatOutbound::Reject {
                    reason: ChatReason::NotEligible,
                },
                write,
            );
            return;
        }
        // 已有会话时重复申请只拒绝，不挤掉原会话。
        if self.session.is_some() {
            self.deliver(
                role,
                ChatOutbound::Reject {
                    reason: ChatReason::AlreadyOpen,
                },
                write,
            );
            return;
        }
        let Some(pending) = self.pending.take() else {
            self.tokens = self.tokens.wrapping_add(1);
            self.pending = Some(Pending {
                role,
                token: self.tokens,
                at: now,
                battle: battle(state),
            });
            return;
        };
        if pending.role == role {
            self.pending = Some(pending);
            self.deliver(
                role,
                ChatOutbound::Reject {
                    reason: ChatReason::AlreadyOpen,
                },
                write,
            );
            return;
        }
        let Some(generation) = self.generations.checked_add(1) else {
            self.deliver(
                role,
                ChatOutbound::Reject {
                    reason: ChatReason::Limit,
                },
                write,
            );
            return;
        };
        self.generations = generation;
        self.session = Some(Session {
            generation,
            battle: battle(state),
            step: 0,
            sides: [Side::default(), Side::default()],
        });
        step.bound = Some(generation);
        for target in [Role::Initiator, Role::Responder] {
            self.deliver(
                target,
                ChatOutbound::Bound {
                    generation,
                    role: target,
                },
                write,
            );
        }
    }

    fn cancel(
        &mut self,
        role: Role,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
        step: &mut Step,
    ) {
        // 取消与分配交错：以取消为准，两端清理。
        if self.session.is_some() {
            self.end(ChatReason::Cancelled, write, step);
            return;
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| pending.role == role)
        {
            self.pending = None;
        }
    }

    fn close(
        &mut self,
        generation: u32,
        reason: ChatReason,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
        step: &mut Step,
    ) {
        let Some(session) = &self.session else {
            // 没有当前绑定：旧代的关闭帧不能作废任何新申请，绑定前撤回只认 `cancel`。
            return;
        };
        // 旧代控制帧不能关闭新会话。
        if generation != session.generation {
            return;
        }
        self.end(reason, write, step);
    }

    #[allow(clippy::too_many_arguments)]
    fn handshake(
        &mut self,
        role: Role,
        generation: u32,
        direction: Direction,
        number: u8,
        data: &str,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
        step: &mut Step,
    ) {
        let Some(session) = self.session.as_mut() else {
            // 未绑定：没有会话可结束，直接丢弃。
            return;
        };
        if generation != session.generation {
            return;
        }
        let index = role.index();
        // XX 候选固定 1、2、3，方向依次 `i2r`、`r2i`、`i2r`：步号与座位必须同时对上。
        let ordered = match number {
            1 | 3 => role == Role::Initiator,
            2 => role == Role::Responder,
            _ => false,
        };
        let reason = if direction != role.direction() || !ordered || number != session.step + 1 {
            Some(ChatReason::BadOrder)
        } else if !opaque(data) {
            Some(ChatReason::BadFrame)
        } else if session.sides[index].queue.len() + session.sides[index].inflight.len()
            >= self.limits.queue
        {
            Some(ChatReason::Limit)
        } else {
            None
        };
        if let Some(reason) = reason {
            self.end(reason, write, step);
            return;
        }
        session.step = number;
        session.sides[index].queue.push_back(Queued::Handshake {
            step: number,
            data: data.to_string(),
        });
        self.flush(write, step);
    }

    #[allow(clippy::too_many_arguments)]
    fn record(
        &mut self,
        role: Role,
        generation: u32,
        direction: Direction,
        seq: u32,
        data: &str,
        now: Instant,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
        step: &mut Step,
    ) {
        let Some(session) = self.session.as_mut() else {
            return;
        };
        if generation != session.generation {
            return;
        }
        let index = role.index();
        let mut reason = None;
        // 三步握手完成前不得转发记录：阶段错误按 `BAD_ORDER` 收尾。
        if direction != role.direction() || session.step < 3 {
            reason = Some(ChatReason::BadOrder);
        } else if seq == 0 {
            reason = Some(ChatReason::BadFrame);
        } else if session.sides[index].next_seq > u32::MAX as u64 {
            // 序号空间已用尽：`u32::MAX` 已转发过，本方向不再接收新记录（重复也不转发），
            // 本代在最后一条写完的通知里结束。
            return;
        } else if seq as u64 > session.sides[index].next_seq {
            reason = Some(ChatReason::Gap);
        } else if (seq as u64) < session.sides[index].next_seq {
            // 重复记录：丢弃，不调用解密、不推进计数。
            return;
        } else if !opaque(data) {
            reason = Some(ChatReason::BadFrame);
        }
        if reason.is_none() {
            let side = &mut session.sides[index];
            while side
                .recent
                .front()
                .is_some_and(|at| now.saturating_duration_since(*at) >= self.limits.window)
            {
                side.recent.pop_front();
            }
            if (!side.first && side.recent.len() >= self.limits.rate)
                || side.queue.len() + side.inflight.len() >= self.limits.queue
            {
                reason = Some(ChatReason::Limit);
            }
        }
        if let Some(reason) = reason {
            self.end(reason, write, step);
            return;
        }
        let side = &mut session.sides[index];
        side.next_seq = seq as u64 + 1;
        if side.first {
            // 首条是确认帧，只占一次独立配额，不进入滚动窗口。
            side.first = false;
        } else {
            side.recent.push_back(now);
        }
        side.queue.push_back(Queued::Record {
            seq,
            data: data.to_string(),
        });
        let generation = session.generation;
        // 回执先进该座位的控制帧队列，再交给第二条流：写满时回执不丢，等 `resume` 补投。
        self.deliver(
            role,
            ChatOutbound::Relay {
                generation,
                direction: role.direction(),
                seq,
                status: RelayStatus::Queued,
            },
            write,
        );
        // 回执写不进去说明该座位的流已封口：本代到此为止，不再把这条记录交给对端。
        self.seal(write, step);
        self.flush(write, step);
    }

    /// 按方向逐帧交给第二条流：`Queued` 才出队并转记 inflight，`Full` 停在队首等下一次
    /// 事件；`Closed` 丢弃该帧并结束本代（本次事件末尾收尾，另一方向不再写）。
    /// 记录的回执要等 `written`，这里只报 `queued`。
    fn flush(
        &mut self,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
        step: &mut Step,
    ) {
        let Some(session) = self.session.as_mut() else {
            return;
        };
        let generation = session.generation;
        let mut sealed = [false; 2];
        'sides: for (side, role) in session
            .sides
            .iter_mut()
            .zip([Role::Initiator, Role::Responder])
        {
            while let Some(front) = side.queue.front().cloned() {
                let frame = match &front {
                    Queued::Handshake { step, data } => ChatForward::Handshake {
                        generation,
                        direction: role.direction(),
                        step: *step,
                        data: data.clone(),
                    },
                    Queued::Record { seq, data } => ChatForward::Record {
                        generation,
                        direction: role.direction(),
                        seq: *seq,
                        data: data.clone(),
                    },
                };
                match write(ChatTarget::Role(role.peer()), ChatOutbound::Forward(frame)) {
                    ChatSend::Queued => {
                        let _ = side.queue.pop_front();
                        // 同一帧只占一次配额：从待发队列转到等写完，不新增占用。
                        if matches!(front, Queued::Record { .. }) {
                            step.queued += 1;
                        }
                        side.inflight.push_back(front);
                    }
                    // 旧流已封口：该帧不再重投（换流后由后续记录继续），直接丢弃；
                    // 对端流消失说明本代已无意义，本次事件末尾收尾，后续方向也不再写。
                    ChatSend::Closed => {
                        let _ = side.queue.pop_front();
                        sealed[role.peer().index()] = true;
                        break 'sides;
                    }
                    ChatSend::Full => break,
                }
            }
        }
        for role in [Role::Initiator, Role::Responder] {
            if sealed[role.index()] {
                self.sealed[role.index()] = true;
            }
        }
    }

    /// 结束当前会话：向两端各写一次 `close`，队列与绑定一并清空。
    fn end(
        &mut self,
        reason: ChatReason,
        write: &mut dyn FnMut(ChatTarget, ChatOutbound) -> ChatSend,
        step: &mut Step,
    ) {
        let Some(session) = self.session.take() else {
            return;
        };
        // 旧代的待发控制帧随本代一起作废：暂时写满的端点只保留本条关闭通知。
        self.outbox = [VecDeque::new(), VecDeque::new()];
        for role in [Role::Initiator, Role::Responder] {
            self.deliver(
                role,
                ChatOutbound::Close {
                    generation: session.generation,
                    reason,
                },
                write,
            );
        }
        step.closed = Some((session.generation, reason));
    }
}

/// 成员资格：同一场正常战斗里的两名真人，座位 1、2 且都在线。
///
/// 业务实验（`scenario != "normal"` 或带实验编号）不属于协作流范围：
/// 实验房的两端都只能收到 `NOT_ELIGIBLE`，不留下待定申请或绑定。
fn eligible(state: &GameState) -> bool {
    state.scenario == "normal"
        && state.experiment_run_id.is_none()
        && state.phase == Phase::PlayerPhase
        && state.battle_id.is_some()
        && state.players.len() == 2
        && state
            .players
            .iter()
            .all(|player| !player.bot && player.connected && Role::of(player.seat).is_some())
        && state.players[0].seat != state.players[1].seat
}

fn battle(state: &GameState) -> String {
    state.battle_id.clone().unwrap_or_default()
}

/// 规范标准 Base64：4 的倍数、必要填充、填充位为零，长度 4～4096。
fn opaque(data: &str) -> bool {
    let bytes = data.as_bytes();
    if bytes.len() < 4 || bytes.len() > 4096 || !bytes.len().is_multiple_of(4) {
        return false;
    }
    let padding = bytes.iter().rev().take_while(|byte| **byte == b'=').count();
    if padding > 2 {
        return false;
    }
    let body = &bytes[..bytes.len() - padding];
    if !body.iter().all(|byte| digit(*byte).is_some()) {
        return false;
    }
    match padding {
        0 => true,
        1 => digit(body[body.len() - 1]).is_some_and(|value| value & 0b11 == 0),
        _ => digit(body[body.len() - 1]).is_some_and(|value| value & 0b1111 == 0),
    }
}

fn digit(byte: u8) -> Option<u8> {
    Some(match byte {
        b'A'..=b'Z' => byte - b'A',
        b'a'..=b'z' => byte - b'a' + 26,
        b'0'..=b'9' => byte - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => return None,
    })
}
