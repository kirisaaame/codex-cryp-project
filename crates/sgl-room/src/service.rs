//! 房间服务：串行命令队列、连接绑定、断线中止、AI 调度与运行计数。
//!
//! 传输层只负责把已验证的消息交进来；本服务在任何网络写失败时都不等待，
//! 由传输层负责关闭对应连接并回调 `disconnected`。

use crate::cache::fingerprint;
use crate::chat::{
    ChatInput, ChatOutbound, ChatReason, ChatSend, ChatTarget, ChatWritten, Role, Step,
};
use crate::config::RoomConfig;
use crate::project;
use crate::room::{Entropy, Room, UuidSource, new_player};
use sgl_domain::{ActionLog, CardKind, CardRef, GameState, Phase, Player};
use sgl_protocol::{
    Action, Body, Command, CommandResult, Control, ControlResult, JoinRoomResult, LeaveRoomResult,
    Request, RoomClosed, StateUpdate, Status, Target, Uuid, WebBody,
};
use sgl_transport::{ChatFrame, ChatWrite, ConnectionContext, Handler, Peer, SendError};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Instant;
use tokio::sync::mpsc::{self, error::TrySendError};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::sleep;

/// 对外可读的运行计数。`enqueued/dequeued/decided/cleaned` 只增不减。
/// `scenario` 与 `experiment_run_id` 标明本实例是普通对局还是业务实验。
/// `chat_*` 是协作流的独立计数，与游戏计数互不影响。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Metrics {
    pub scenario: &'static str,
    pub experiment_run_id: Option<Uuid>,
    pub rooms: usize,
    pub bindings: usize,
    pub ai_tasks: usize,
    pub cache_entries: usize,
    pub enqueued: u64,
    pub dequeued: u64,
    pub decided: u64,
    pub cleaned: u64,
    /// 当前有待定申请或绑定会话的房间数（即时量）。
    pub chat_active: usize,
    /// 累计分配的聊天代次。
    pub chat_bindings: u64,
    /// 累计写出到对端的记录帧。
    pub chat_frames: u64,
    /// 累计结束的聊天会话。
    pub chat_closed: u64,
}

/// 停服日志的四项资源量。`at_stop` 是清理前的实测值，`reclaimed` 是清理后的计数。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ShutdownCounts {
    pub rooms: usize,
    pub bindings: usize,
    pub cache_entries: usize,
    pub ai_tasks: usize,
}

/// 停服报告：日志与回归用例共用同一份数据，计数与格式不会各写一遍。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ShutdownReport {
    pub connections: usize,
    pub at_stop: ShutdownCounts,
    pub reclaimed: ShutdownCounts,
}

impl ShutdownReport {
    /// 两行日志的字段顺序固定，验收解析器按位置读取。
    pub fn lines(&self) -> [String; 2] {
        [
            format!(
                "event=room_shutdown rooms={} connections={} bindings={} cache_entries={} ai_tasks={}",
                self.at_stop.rooms,
                self.connections,
                self.at_stop.bindings,
                self.at_stop.cache_entries,
                self.at_stop.ai_tasks
            ),
            format!(
                "event=room_reclaimed rooms={} bindings={} cache_entries={} ai_tasks={}",
                self.reclaimed.rooms,
                self.reclaimed.bindings,
                self.reclaimed.cache_entries,
                self.reclaimed.ai_tasks
            ),
        ]
    }
}

#[derive(Default)]
struct Counters {
    rooms: AtomicUsize,
    bindings: AtomicUsize,
    ai_tasks: AtomicUsize,
    cache_entries: AtomicUsize,
    chat_active: AtomicUsize,
    enqueued: AtomicU64,
    dequeued: AtomicU64,
    decided: AtomicU64,
    cleaned: AtomicU64,
    chat_bindings: AtomicU64,
    chat_frames: AtomicU64,
    chat_closed: AtomicU64,
}

impl Counters {
    fn metrics(&self, scenario: &'static str, experiment_run_id: Option<Uuid>) -> Metrics {
        Metrics {
            scenario,
            experiment_run_id,
            rooms: self.rooms.load(Ordering::Relaxed),
            bindings: self.bindings.load(Ordering::Relaxed),
            ai_tasks: self.ai_tasks.load(Ordering::Relaxed),
            cache_entries: self.cache_entries.load(Ordering::Relaxed),
            enqueued: self.enqueued.load(Ordering::Relaxed),
            dequeued: self.dequeued.load(Ordering::Relaxed),
            decided: self.decided.load(Ordering::Relaxed),
            cleaned: self.cleaned.load(Ordering::Relaxed),
            chat_active: self.chat_active.load(Ordering::Relaxed),
            chat_bindings: self.chat_bindings.load(Ordering::Relaxed),
            chat_frames: self.chat_frames.load(Ordering::Relaxed),
            chat_closed: self.chat_closed.load(Ordering::Relaxed),
        }
    }
}

/// 房间到连接的投递抽象。生产实现是 `Peer`，测试实现记录并校验每条消息。
pub trait Sink: Send + Sync {
    fn connection_id(&self) -> Uuid;
    fn send(&self, command_id: Option<Uuid>, body: Body) -> bool;
    fn send_and_finish(&self, command_id: Option<Uuid>, body: Body) -> bool;
    fn mark_joined(&self) -> bool;
    fn send_web(&self, command_id: Uuid, body: WebBody) -> bool;
    /// 协作流写出。三态：`Queued` 已进第二条流写队列、`Full` 写队列已满、
    /// `Closed` 该句柄的流已封口。房间层只在 `Queued` 时把帧转记 inflight。
    fn send_chat(&self, frame: ChatOutbound) -> ChatSend;
}

impl Sink for Peer {
    fn connection_id(&self) -> Uuid {
        self.context().connection_id
    }

    fn send(&self, command_id: Option<Uuid>, body: Body) -> bool {
        Peer::send(self, command_id, body).is_ok()
    }

    fn send_and_finish(&self, command_id: Option<Uuid>, body: Body) -> bool {
        Peer::send_and_finish(self, command_id, body).is_ok()
    }

    fn mark_joined(&self) -> bool {
        Peer::mark_joined(self).is_ok()
    }

    fn send_web(&self, command_id: Uuid, body: WebBody) -> bool {
        Peer::send_web(self, command_id, body).is_ok()
    }

    /// 协作流写出：外层字段转成 chat-v1 帧后交给第二条流，三态直接来自传输层。
    /// 编码或校验不通过、以及该连接没有协作流句柄时按 `Closed` 处理，结束本代，不重投。
    fn send_chat(&self, frame: ChatOutbound) -> ChatSend {
        let Some(wire) = sgl_transport::ChatFrame::outbound(crate::wire::encode(&frame)) else {
            return ChatSend::Closed;
        };
        match Peer::send_chat(self, wire) {
            Ok(()) => ChatSend::Queued,
            Err(SendError::Full) => ChatSend::Full,
            Err(SendError::Closed) => ChatSend::Closed,
        }
    }
}

enum Event {
    Command {
        sink: Arc<dyn Sink>,
        command: Box<Command>,
        #[cfg(feature = "s9-timing")]
        decoded_at: Option<Instant>,
    },
    Web {
        sink: Arc<dyn Sink>,
        control: Control,
    },
    Chat {
        sink: Arc<dyn Sink>,
        /// 入站帧所在的第二条流编号：与座位一起记下来，`chat_closed` 只认这一条流。
        stream: u64,
        input: ChatInput,
    },
    /// 传输层报告某座位的第二条流已关闭（FIN、取消读取或写端封口）。
    ChatClosed {
        connection: Uuid,
        stream: u64,
    },
    /// 传输层第二条流恢复可写：按连接重试停在队首的协作流帧。
    ChatWritable {
        connection: Uuid,
    },
    /// 传输层报告某一帧已整帧写完：只有记录才回 `relay(written)`。
    ChatWritten {
        connection: Uuid,
        written: ChatWritten,
    },
    ChatDeadline {
        room_id: Uuid,
        token: u64,
    },
    Disconnected(ConnectionContext),
    Bot(Uuid),
    Expire(Uuid),
    Shutdown(oneshot::Sender<ShutdownReport>),
}

struct Inner {
    config: RoomConfig,
    counters: Arc<Counters>,
    tx: mpsc::Sender<Event>,
}

#[derive(Clone)]
pub struct RoomService {
    inner: Arc<Inner>,
}

impl RoomService {
    /// 启动房间 actor。必须在 Tokio 运行时内调用。
    pub fn spawn(config: RoomConfig) -> Self {
        Self::spawn_with(config, |_| {})
    }

    /// 仅由本机房间主入口调用。LAN 子进程仍调用 spawn。
    #[cfg(feature = "s9-timing")]
    pub fn spawn_local(config: RoomConfig) -> Self {
        Self::spawn_with(config, |actor| {
            if actor.config.scenario == "normal"
                && actor.config.fixture.is_none()
                && std::env::var_os("SGL_QUIC_ISOLATION").is_none()
                && sgl_transport::s9_timing_requested()
            {
                actor.timing = Some(crate::s9::Clock::start());
            }
        })
    }

    fn spawn_with(config: RoomConfig, init: impl FnOnce(&mut Actor)) -> Self {
        let (tx, rx) = mpsc::channel(config.queue.max(1));
        let counters = Arc::new(Counters::default());
        let service = Self {
            inner: Arc::new(Inner {
                config: config.clone(),
                counters: counters.clone(),
                tx: tx.clone(),
            }),
        };
        // 初始计数与配置、对外就绪分开：只有固定开局会在启动时预置一房。
        println!(
            "event=room_init rooms={}",
            usize::from(config.fixture.is_some())
        );
        let mut actor = Actor::new(config, rx, tx, counters);
        init(&mut actor);
        tokio::spawn(actor.run());
        service
    }

    #[cfg(all(test, feature = "s9-timing"))]
    pub(crate) fn test_timed_room(
        config: RoomConfig,
        trace: tokio::sync::mpsc::UnboundedSender<(Instant, Instant, String)>,
    ) -> Self {
        Self::spawn_with(config, |actor| {
            let mut clock = crate::s9::Clock::start();
            clock.trace = Some(trace);
            actor.timing = Some(clock);
        })
    }

    #[cfg(all(test, feature = "s9-timing"))]
    pub(crate) fn test_timed_submit(&self, sink: Arc<dyn Sink>, command: Command, start: Instant) {
        self.enqueue(&sink, Request::Game(command), Some(start));
    }

    pub fn metrics(&self) -> Metrics {
        self.inner.counters.metrics(
            self.inner.config.scenario,
            self.inner.config.experiment_run_id,
        )
    }

    /// 关闭全部房间并等待 actor 清空。之后不再接受新请求。
    /// 返回本次停服的实测报告；actor 已退出时返回 `None`，调用方不会重复打印。
    pub async fn shutdown(&self) -> Option<ShutdownReport> {
        let (done, wait) = oneshot::channel();
        if self.inner.tx.send(Event::Shutdown(done)).await.is_ok() {
            return wait.await.ok();
        }
        None
    }

    fn submit(&self, sink: &Arc<dyn Sink>, request: Request) {
        self.enqueue(
            sink,
            request,
            #[cfg(feature = "s9-timing")]
            None,
        );
    }

    fn enqueue(
        &self,
        sink: &Arc<dyn Sink>,
        request: Request,
        #[cfg(feature = "s9-timing")] decoded_at: Option<Instant>,
    ) {
        let id = request.id();
        let connection = sink.connection_id();
        let game = matches!(request, Request::Game(_));
        let event = match request {
            Request::Game(command) => Event::Command {
                sink: sink.clone(),
                command: Box::new(command),
                #[cfg(feature = "s9-timing")]
                decoded_at,
            },
            Request::Web(control) => Event::Web {
                sink: sink.clone(),
                control,
            },
        };
        match self.inner.tx.try_send(event) {
            Ok(()) => {
                self.inner.counters.enqueued.fetch_add(1, Ordering::Relaxed);
                println!("event=room_enqueued connection_id={connection} command_id={id}");
            }
            Err(TrySendError::Full(_)) => {
                println!(
                    "event=room_enqueued result=full connection_id={connection} command_id={id}"
                );
                if game {
                    let event = project::event(
                        Some(id),
                        None,
                        None,
                        "authorize",
                        "rejected",
                        Some("SERVER_BUSY"),
                        0,
                    );
                    let _ = sink.send(
                        Some(id),
                        Body::ProtocolError {
                            code: "SERVER_BUSY",
                            stage: "session",
                            fatal: false,
                            events: vec![event],
                        },
                    );
                } else {
                    let _ = sink.send_web(id, WebBody::ControlResult(rejected("SERVER_BUSY")));
                }
            }
            Err(TrySendError::Closed(_)) => {
                println!(
                    "event=room_enqueued result=closed connection_id={connection} command_id={id}"
                );
            }
        }
    }

    /// 协作流入口：传输层按第 7.2 节校验完外层帧后调用。
    ///
    /// 房间与座位只取自连接绑定，调用方不能指定收件人；未入房的连接只会收到
    /// `reject{NOT_ELIGIBLE}`，不会创建房间或改变计数。`stream` 是传输层给这条
    /// 第二条流的编号，按座位记下，供 `chat_closed` 判断通知是否属于当前绑定。
    pub fn chat<S: Sink + 'static>(&self, sink: &Arc<S>, stream: u64, input: ChatInput) {
        let sink: Arc<dyn Sink> = sink.clone();
        self.submit_chat(&sink, stream, input);
    }

    fn submit_chat(&self, sink: &Arc<dyn Sink>, stream: u64, input: ChatInput) {
        let event = Event::Chat {
            sink: sink.clone(),
            stream,
            input,
        };
        match self.inner.tx.try_send(event) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => println!("event=chat_submitted result=full"),
            Err(TrySendError::Closed(_)) => println!("event=chat_submitted result=closed"),
        }
    }

    /// 协作流关闭入口：传输层某条第二条流结束时调用。
    ///
    /// 只按「连接 + 流编号」匹配当前绑定：当前流关闭即结束本代并释放该座位的待定
    /// 申请，游戏连接与房间状态都不受影响；旧流或重复通知直接忽略，不会结束新会话，
    /// 也不会重复计数。未绑定的连接不创建房间、不动计数。
    ///
    /// 关流通知不能因为房间队列暂时写满而丢：`try_send` 失败时改用异步排队补投，
    /// 处理端按「连接 + 流编号」去重，重复补投不会多算一次关闭。
    pub fn chat_closed(&self, connection: Uuid, stream: u64) {
        let event = Event::ChatClosed { connection, stream };
        match self.inner.tx.try_send(event) {
            Ok(()) => {}
            Err(TrySendError::Full(event)) => {
                println!("event=chat_close_submitted result=deferred");
                let tx = self.inner.tx.clone();
                match tokio::runtime::Handle::try_current() {
                    Ok(handle) => {
                        handle.spawn(async move {
                            let _ = tx.send(event).await;
                        });
                    }
                    Err(_) => {
                        let _ = self.inner.tx.blocking_send(event);
                    }
                }
            }
            Err(TrySendError::Closed(_)) => println!("event=chat_close_submitted result=closed"),
        }
    }

    /// 协作流写通道恢复可写（含一次写出完成）后的回调入口。
    ///
    /// 传输层的第二条流由「不可写」转为「可写」时调用；房间层据此重试停在队首的帧，
    /// 一次调用会连续写出直到再次失败。未绑定的连接直接忽略，不创建房间、不动计数。
    pub fn chat_writable(&self, connection: Uuid) {
        let event = Event::ChatWritable { connection };
        match self.inner.tx.try_send(event) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => println!("event=chat_writable result=full"),
            Err(TrySendError::Closed(_)) => println!("event=chat_writable result=closed"),
        }
    }

    /// 传输层报告一帧协作流已整帧写完。
    ///
    /// 只有记录才向发送端回 `relay(written)`；控制帧只释放占用。旧代次、方向或序号
    /// 与队首不符的回调一律忽略。未绑定的连接不创建房间、不动计数。
    pub fn chat_written(&self, connection: Uuid, written: ChatWritten) {
        let event = Event::ChatWritten {
            connection,
            written,
        };
        match self.inner.tx.try_send(event) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => println!("event=chat_written result=full"),
            Err(TrySendError::Closed(_)) => println!("event=chat_written result=closed"),
        }
    }

    /// 测试专用入口：与 `Handler::handle` 走同一条入队路径。
    #[cfg(test)]
    pub(crate) fn test_submit<S: Sink + 'static>(&self, sink: &Arc<S>, command: Command) {
        let sink: Arc<dyn Sink> = sink.clone();
        self.submit(&sink, Request::Game(command));
    }

    #[cfg(test)]
    pub(crate) fn test_submit_web<S: Sink + 'static>(&self, sink: &Arc<S>, control: Control) {
        let sink: Arc<dyn Sink> = sink.clone();
        self.submit(&sink, Request::Web(control));
    }

    #[cfg(test)]
    pub(crate) fn test_disconnect(&self, connection: Uuid) {
        let _ = self
            .inner
            .tx
            .try_send(Event::Disconnected(ConnectionContext {
                server_instance_id: Uuid::new_v4(),
                connection_id: connection,
            }));
    }
}

impl Handler for RoomService {
    fn experiment(&self) -> Option<(&'static str, Uuid)> {
        self.inner
            .config
            .experiment_run_id
            .map(|id| (self.inner.config.scenario, id))
    }

    fn handle(&self, peer: &Peer, request: Request) {
        let sink: Arc<dyn Sink> = Arc::new(peer.clone());
        self.submit(&sink, request);
    }

    #[cfg(feature = "s9-timing")]
    fn handle_timed(&self, peer: &Peer, request: Request, decoded_at: Instant) {
        let sink: Arc<dyn Sink> = Arc::new(peer.clone());
        self.enqueue(&sink, request, Some(decoded_at));
    }

    /// 第二条流带来的当次帧。传输层已完成字节与 Schema 校验，这里只做字段映射；
    /// 只有形状对不上时才记一行 `bad_frame`，不创建房间、不动计数。
    fn handle_chat(&self, peer: &Peer, stream: u64, frame: ChatFrame) {
        let Some(input) = crate::wire::decode(frame.value()) else {
            println!("event=chat_submitted result=bad_frame");
            return;
        };
        let sink: Arc<dyn Sink> = Arc::new(peer.clone());
        self.submit_chat(&sink, stream, input);
    }

    /// 第二条流结束（对端 FIN、取消读取、写端封口）：按连接与流编号结束本代。
    fn chat_closed(&self, context: ConnectionContext, stream: u64) {
        RoomService::chat_closed(self, context.connection_id, stream);
    }

    fn chat_written(&self, context: ConnectionContext, _stream: u64, write: ChatWrite) {
        if let Some(written) = crate::wire::written(write) {
            RoomService::chat_written(self, context.connection_id, written);
        }
    }

    fn chat_writable(&self, context: ConnectionContext, _stream: u64) {
        RoomService::chat_writable(self, context.connection_id);
    }

    fn disconnected(&self, context: ConnectionContext) {
        // 队列满时把清理动作排到后台，断线回收不能丢。
        if let Err(TrySendError::Full(event)) = self.inner.tx.try_send(Event::Disconnected(context))
        {
            let tx = self.inner.tx.clone();
            tokio::spawn(async move {
                let _ = tx.send(event).await;
            });
        }
    }
}

struct Binding {
    room: Uuid,
    player: String,
    sink: Arc<dyn Sink>,
    /// 首次成功入房的编号与指纹，用于同号重发与冲突判定。
    join: (Uuid, String),
}

struct Actor {
    #[cfg(feature = "s9-timing")]
    timing: Option<crate::s9::Clock>,
    config: RoomConfig,
    rx: mpsc::Receiver<Event>,
    tx: mpsc::Sender<Event>,
    counters: Arc<Counters>,
    rooms: HashMap<Uuid, Room>,
    bindings: HashMap<Uuid, Binding>,
    bots: HashMap<Uuid, JoinHandle<()>>,
    expiring: HashMap<Uuid, JoinHandle<()>>,
    /// 协作流的等待期限任务，按（房间，令牌）登记，绑定或取消后立即撤销。
    chat_deadlines: HashMap<(Uuid, u64), JoinHandle<()>>,
    entropy: Entropy,
    ids: UuidSource,
}

impl Actor {
    fn new(
        config: RoomConfig,
        rx: mpsc::Receiver<Event>,
        tx: mpsc::Sender<Event>,
        counters: Arc<Counters>,
    ) -> Self {
        let mut rooms = HashMap::new();
        if let Some(state) = config.fixture.clone() {
            // 启动器已在读取配置时校验过房号，这里只是内部不变量。
            let room_id = Uuid::parse_str(&state.room_id).expect("fixture room_id");
            rooms.insert(
                room_id,
                Room::fixed(state, config.command_budget, config.chat),
            );
        }
        let actor = Self {
            #[cfg(feature = "s9-timing")]
            timing: None,
            config,
            rx,
            tx,
            counters,
            rooms,
            bindings: HashMap::new(),
            bots: HashMap::new(),
            expiring: HashMap::new(),
            chat_deadlines: HashMap::new(),
            entropy: Entropy::new(),
            ids: UuidSource,
        };
        actor.refresh();
        actor
    }

    async fn run(mut self) {
        while let Some(event) = self.rx.recv().await {
            match event {
                Event::Command {
                    sink,
                    command,
                    #[cfg(feature = "s9-timing")]
                    decoded_at,
                } => {
                    self.counters.dequeued.fetch_add(1, Ordering::Relaxed);
                    println!(
                        "event=room_dequeued connection_id={} command_id={}",
                        sink.connection_id(),
                        command.command_id
                    );
                    self.command(
                        sink,
                        *command,
                        #[cfg(feature = "s9-timing")]
                        decoded_at,
                    );
                }
                Event::Web { sink, control } => {
                    self.counters.dequeued.fetch_add(1, Ordering::Relaxed);
                    self.web(sink, control);
                }
                Event::Chat {
                    sink,
                    stream,
                    input,
                } => self.chat(sink, stream, input),
                Event::ChatClosed { connection, stream } => self.chat_closed(connection, stream),
                Event::ChatWritable { connection } => self.chat_writable(connection),
                Event::ChatWritten {
                    connection,
                    written,
                } => self.chat_written(connection, written),
                Event::ChatDeadline { room_id, token } => self.chat_deadline(room_id, token),
                Event::Disconnected(context) => self.disconnected(context),
                Event::Bot(room_id) => self.bot(room_id),
                Event::Expire(room_id) => self.expire(room_id),
                Event::Shutdown(done) => {
                    let report = self.shutdown();
                    let _ = done.send(report);
                    // 显式停服只走一次：两行日志在这里产出，actor 随后退出。
                    return;
                }
            }
            self.refresh();
        }
        // 通道关闭时不再有客户端可通知，只回收，不打印停服两行。
        self.cleanup();
    }

    fn refresh(&self) {
        self.counters
            .rooms
            .store(self.rooms.len(), Ordering::Relaxed);
        self.counters
            .bindings
            .store(self.bindings.len(), Ordering::Relaxed);
        self.counters
            .ai_tasks
            .store(self.bots.len(), Ordering::Relaxed);
        self.counters.cache_entries.store(
            self.rooms.values().map(|room| room.cache.len()).sum(),
            Ordering::Relaxed,
        );
        self.counters.chat_active.store(
            self.rooms
                .values()
                .filter(|room| room.chat.active())
                .count(),
            Ordering::Relaxed,
        );
    }

    /// 协作流事件：只从连接绑定取房间与座位，绝不把帧送进游戏裁决。
    fn chat(&mut self, sink: Arc<dyn Sink>, stream: u64, input: ChatInput) {
        let Some(binding) = self.bindings.get(&sink.connection_id()) else {
            // 未入房或已断线：只拒绝本次申请，不创建房间、不动计数。
            let _ = sink.send_chat(ChatOutbound::Reject {
                reason: ChatReason::NotEligible,
            });
            return;
        };
        let room_id = binding.room;
        let player = binding.player.clone();
        let Some(mut room) = self.rooms.remove(&room_id) else {
            let _ = sink.send_chat(ChatOutbound::Reject {
                reason: ChatReason::NotEligible,
            });
            return;
        };
        let seat = room
            .state
            .players
            .iter()
            .find(|entry| entry.player_id == player && !entry.bot)
            .map(|entry| entry.seat);
        let Some(role) = seat.and_then(Role::of) else {
            // AI 座位、观战与非法座位一律不在协作流范围内。
            self.rooms.insert(room_id, room);
            let _ = sink.send_chat(ChatOutbound::Reject {
                reason: ChatReason::NotEligible,
            });
            return;
        };
        if room.chat_streams[role.index()].is_some_and(|bound| stream < bound) {
            // 旧流上的迟到帧整帧丢弃：`Cancel` 自身不带代次，放行旧流的取消会撤掉
            // 新流刚提交的申请（active 从 1 掉到 0）。句柄、流编号与计数都不动。
            self.rooms.insert(room_id, room);
            return;
        }
        let step = {
            let Room {
                chat,
                state,
                sinks,
                chat_sinks,
                chat_streams,
                ..
            } = &mut room;
            // 只认当次协作流句柄：入站帧带来的 Peer 就是本次流的写句柄。
            // 流编号与句柄一起记：同一连接的新流编号更大，旧流的关闭通知随即失效。
            chat_sinks[role.index()] = Some(sink.clone());
            chat_streams[role.index()] = Some(stream);
            let mut write = chat_writer(state, sinks, chat_sinks);
            chat.submit(state, role, input, Instant::now(), &mut write)
        };
        self.settle_chat(room_id, &mut room, step);
        self.rooms.insert(room_id, room);
    }

    /// 协作流关闭：只有「连接 + 流编号」都指向该座位当前绑定的流才收尾。
    ///
    /// 当前流关闭即结束本代并释放该座位的待定申请：两端重新 `open` 才分配更大的
    /// 新代次，游戏连接与房间状态不动。迟到的旧流通知与同一条流的重复通知都不匹配
    /// 记录，自然幂等；完成后清掉座位上的流记录，避免旧句柄再被写。
    fn chat_closed(&mut self, connection: Uuid, stream: u64) {
        let Some(binding) = self.bindings.get(&connection) else {
            return;
        };
        let room_id = binding.room;
        let player = binding.player.clone();
        let Some(mut room) = self.rooms.remove(&room_id) else {
            return;
        };
        let role = room
            .state
            .players
            .iter()
            .find(|entry| entry.player_id == player && !entry.bot)
            .and_then(|entry| Role::of(entry.seat));
        let Some(role) = role else {
            self.rooms.insert(room_id, room);
            return;
        };
        if room.chat_streams[role.index()] != Some(stream) {
            // 旧流或重复通知：当前绑定不在这一条流上，不动申请、会话与计数。
            self.rooms.insert(room_id, room);
            return;
        }
        let step = {
            let Room {
                chat,
                state,
                sinks,
                chat_sinks,
                chat_streams,
                ..
            } = &mut room;
            let mut write = chat_writer(state, sinks, chat_sinks);
            let step = chat.stream_closed(role, &mut write);
            drop(write);
            chat_sinks[role.index()] = None;
            chat_streams[role.index()] = None;
            step
        };
        self.settle_chat(room_id, &mut room, step);
        self.rooms.insert(room_id, room);
    }

    /// 等待对端同意的期限到达。
    fn chat_deadline(&mut self, room_id: Uuid, token: u64) {
        if let Some(handle) = self.chat_deadlines.remove(&(room_id, token)) {
            handle.abort();
        }
        let Some(mut room) = self.rooms.remove(&room_id) else {
            return;
        };
        let step = {
            let Room {
                chat,
                state,
                sinks,
                chat_sinks,
                ..
            } = &mut room;
            let mut write = chat_writer(state, sinks, chat_sinks);
            chat.expire_token(token, Instant::now(), &mut write)
        };
        self.settle_chat(room_id, &mut room, step);
        self.rooms.insert(room_id, room);
    }

    /// 第二条流恢复可写：找到连接所在房间，重试没写出去的帧。
    fn chat_writable(&mut self, connection: Uuid) {
        let Some(binding) = self.bindings.get(&connection) else {
            return;
        };
        let room_id = binding.room;
        let Some(mut room) = self.rooms.remove(&room_id) else {
            return;
        };
        let step = {
            let Room {
                chat,
                state,
                sinks,
                chat_sinks,
                ..
            } = &mut room;
            let mut write = chat_writer(state, sinks, chat_sinks);
            chat.resume(&mut write)
        };
        self.settle_chat(room_id, &mut room, step);
        self.rooms.insert(room_id, room);
    }

    /// 传输层回报整帧写完：找到连接所在房间，记录帧才向发送端回 `written`。
    fn chat_written(&mut self, connection: Uuid, written: ChatWritten) {
        let Some(binding) = self.bindings.get(&connection) else {
            return;
        };
        let room_id = binding.room;
        let Some(mut room) = self.rooms.remove(&room_id) else {
            return;
        };
        let step = {
            let Room {
                chat,
                state,
                sinks,
                chat_sinks,
                ..
            } = &mut room;
            let mut write = chat_writer(state, sinks, chat_sinks);
            chat.written(written, &mut write)
        };
        self.settle_chat(room_id, &mut room, step);
        self.rooms.insert(room_id, room);
    }

    /// 战斗结束、重开或换绑后按权威状态收尾，不推进游戏版本。
    fn reconcile_chat(&mut self, room_id: Uuid, room: &mut Room) {
        let step = {
            let Room {
                chat,
                state,
                sinks,
                chat_sinks,
                ..
            } = room;
            let mut write = chat_writer(state, sinks, chat_sinks);
            chat.reconcile(state, &mut write)
        };
        self.settle_chat(room_id, room, step);
    }

    /// 玩家离房或断线：作废申请、结束会话，再把剩下的通知发给队友。
    fn leave_chat(&mut self, room_id: Uuid, room: &mut Room, player: &str) {
        let role = room
            .state
            .players
            .iter()
            .find(|entry| entry.player_id == player && !entry.bot)
            .and_then(|entry| Role::of(entry.seat));
        let step = {
            let Room {
                chat,
                state,
                sinks,
                chat_sinks,
                ..
            } = room;
            let mut write = chat_writer(state, sinks, chat_sinks);
            match role {
                Some(role) => chat.leave(role, &mut write),
                None => chat.abort(ChatReason::Ended, &mut write),
            }
        };
        self.settle_chat(room_id, room, step);
    }

    /// 房间关闭或停服：尽力通知在绑两端后清空，不等待传输层排空。
    fn abort_chat(&mut self, room_id: Uuid, room: &mut Room, reason: ChatReason) {
        let step = {
            let Room {
                chat,
                state,
                sinks,
                chat_sinks,
                ..
            } = room;
            let mut write = chat_writer(state, sinks, chat_sinks);
            chat.abort(reason, &mut write)
        };
        self.settle_chat(room_id, room, step);
    }

    /// 应用一次协作流事件的结果：撤销过期期限、更新独立计数并留下脱敏日志。
    fn settle_chat(&mut self, room_id: Uuid, room: &mut Room, step: Step) {
        let active = room.chat.pending_token();
        self.chat_deadlines.retain(|(id, token), handle| {
            if *id == room_id && Some(*token) != active {
                handle.abort();
                false
            } else {
                true
            }
        });
        if let Some(token) = step.deadline
            && !self.chat_deadlines.contains_key(&(room_id, token))
        {
            let tx = self.tx.clone();
            let wait = self.config.chat.wait;
            let handle = tokio::spawn(async move {
                sleep(wait).await;
                let _ = tx.send(Event::ChatDeadline { room_id, token }).await;
            });
            self.chat_deadlines.insert((room_id, token), handle);
        }
        // 协作流日志不带房间、连接或玩家标识：只留本轮代次、条数与结果码，
        // 由计数区分来源，原始标识一个字符都不落地。
        if let Some(generation) = step.bound {
            self.counters.chat_bindings.fetch_add(1, Ordering::Relaxed);
            println!("event=chat_bound generation={generation}");
        }
        if step.queued > 0 {
            self.counters
                .chat_frames
                .fetch_add(step.queued, Ordering::Relaxed);
            println!("event=chat_forwarded records={}", step.queued);
        }
        if step.written > 0 {
            println!("event=chat_written records={}", step.written);
        }
        if let Some((generation, reason)) = step.closed {
            self.counters.chat_closed.fetch_add(1, Ordering::Relaxed);
            println!(
                "event=chat_closed generation={generation} cause={}",
                reason.as_str()
            );
        }
    }

    fn command(
        &mut self,
        sink: Arc<dyn Sink>,
        command: Command,
        #[cfg(feature = "s9-timing")] decoded_at: Option<Instant>,
    ) {
        if matches!(command.action, Action::JoinRoom { .. }) {
            self.join(sink, command);
            return;
        }
        let connection = sink.connection_id();
        let id = command.command_id;
        let Some(binding) = self.bindings.get(&connection) else {
            return self.protocol_error(sink, id, "NOT_JOINED");
        };
        let room_id = binding.room;
        let player = binding.player.clone();
        let reply = binding.sink.clone();
        let Some(mut room) = self.rooms.remove(&room_id) else {
            self.bindings.remove(&connection);
            return self.protocol_error(sink, id, "NOT_JOINED");
        };
        if command.room_id != room.room_id() {
            self.rooms.insert(room_id, room);
            return self.protocol_error(sink, id, "NOT_ROOM_MEMBER");
        }
        match &command.action {
            Action::SyncState {} => {
                let snapshot = Box::new(room.snapshot(&player));
                reply.send(
                    Some(id),
                    Body::StateUpdate(StateUpdate {
                        reason: "sync".to_string(),
                        snapshot,
                    }),
                );
                self.rooms.insert(room_id, room);
            }
            Action::LeaveRoom {} => {
                reply.send_and_finish(
                    Some(id),
                    Body::LeaveRoomResult(LeaveRoomResult {
                        status: Status::Applied,
                        code: None,
                    }),
                );
                self.bindings.remove(&connection);
                self.depart(room_id, room, &player);
            }
            _ => {
                // 只有房主在终局申请重开、且大厅代数确实耗尽时才关房；
                // 战斗中提前重开同样回 INVALID_PHASE，但必须保持对局可用。
                let restart_at_end = matches!(command.action, Action::RestartBattle {})
                    && matches!(room.state.phase, Phase::Victory | Phase::Defeat)
                    && room.state.host_player_id == player
                    && room.state.lobby_generation == u32::MAX;
                #[cfg(not(feature = "s9-timing"))]
                let decision = room.apply(&player, &command, &mut self.entropy, &mut self.ids);
                #[cfg(feature = "s9-timing")]
                let decision = room.apply_observed(
                    &player,
                    &command,
                    &mut self.entropy,
                    &mut self.ids,
                    |status| {
                        if let (Some(clock), Some(start), Action::PlayCard { .. }) =
                            (&mut self.timing, decoded_at, &command.action)
                        {
                            let end = Instant::now();
                            println!("{}", clock.record(start, end, status));
                        }
                    },
                );
                let generation_limit =
                    restart_at_end && decision.code.as_deref() == Some("INVALID_PHASE");
                self.counters.decided.fetch_add(1, Ordering::Relaxed);
                println!(
                    "event=room_decided room_id={room_id} player_id={player} command_id={id} status={:?} code={:?}",
                    decision.status, decision.code
                );
                let snapshot = Box::new(room.snapshot(&player));
                reply.send(
                    Some(id),
                    Body::CommandResult(CommandResult {
                        status: decision.status,
                        code: decision.code,
                        original: decision.original,
                        snapshot,
                        events: decision.events,
                    }),
                );
                let bot_due = matches!(command.action, Action::EndTurn {})
                    || (room.state.phase == Phase::PlayerPhase
                        && room
                            .state
                            .players
                            .iter()
                            .any(|player| !player.bot && player.hp <= 0));
                if generation_limit {
                    self.rooms.insert(room_id, room);
                    self.close_room(room_id);
                    return;
                }
                // 战斗结束、重开或换绑后协作流一并收尾，但不改游戏版本与裁决计数。
                self.reconcile_chat(room_id, &mut room);
                self.rooms.insert(room_id, room);
                if bot_due {
                    self.schedule_bot(room_id);
                }
            }
        }
    }

    fn join(&mut self, sink: Arc<dyn Sink>, command: Command) {
        let Action::JoinRoom {
            mode,
            target_room_id,
            display_name,
            experiment_run_id,
        } = &command.action
        else {
            return;
        };
        let id = command.command_id;
        let connection = sink.connection_id();
        let print = fingerprint(&command);

        if let Some(binding) = self.bindings.get(&connection) {
            let response = if binding.join.0 == id {
                if binding.join.1 != print {
                    join_rejected("COMMAND_ID_CONFLICT")
                } else {
                    let snapshot = self
                        .rooms
                        .get(&binding.room)
                        .map(|room| Box::new(room.snapshot(&binding.player)));
                    JoinRoomResult {
                        status: Status::Duplicate,
                        code: Some("DUPLICATE_COMMAND".to_string()),
                        player_id: Some(project::id(&binding.player)),
                        snapshot,
                    }
                }
            } else {
                join_rejected("ALREADY_JOINED")
            };
            sink.send(Some(id), Body::JoinRoomResult(response));
            return;
        }
        if *experiment_run_id != self.config.experiment_run_id {
            sink.send(
                Some(id),
                Body::JoinRoomResult(join_rejected("EXPERIMENT_MISMATCH")),
            );
            return;
        }

        let mut room;
        let created;
        if mode == "create" {
            if self.rooms.len() >= self.config.max_rooms {
                sink.send(Some(id), Body::JoinRoomResult(join_rejected("SERVER_BUSY")));
                return;
            }
            room = Room::lobby(
                Uuid::new_v4(),
                self.config.scenario,
                self.config.experiment_run_id,
                self.config.command_budget,
                self.config.chat,
            );
            created = true;
        } else {
            let Some(target) = target_room_id else {
                sink.send(
                    Some(id),
                    Body::JoinRoomResult(join_rejected("ROOM_NOT_FOUND")),
                );
                return;
            };
            let Some(existing) = self.rooms.remove(target) else {
                sink.send(
                    Some(id),
                    Body::JoinRoomResult(join_rejected("ROOM_NOT_FOUND")),
                );
                return;
            };
            room = existing;
            created = false;
            let run = self.config.experiment_run_id.map(|run| run.to_string());
            if room.state.scenario != self.config.scenario || room.state.experiment_run_id != run {
                self.rooms.insert(*target, room);
                sink.send(
                    Some(id),
                    Body::JoinRoomResult(join_rejected("EXPERIMENT_MISMATCH")),
                );
                return;
            }
            // 固定房跳过大厅阶段检查；房间一中止就不再接纳新连接，
            // 否则断线玩家的座位会被新连接重新占用。
            let code = if room.fixed {
                (room.state.phase == Phase::Aborted).then_some("INVALID_PHASE")
            } else if room.state.players.len() >= 2 {
                Some("ROOM_FULL")
            } else if room.state.phase != Phase::Waiting {
                Some("INVALID_PHASE")
            } else {
                None
            };
            if let Some(code) = code {
                self.rooms.insert(*target, room);
                sink.send(Some(id), Body::JoinRoomResult(join_rejected(code)));
                return;
            }
        }

        let Some(room_id) = room.room_id() else {
            panic!("room state holds a non-uuid room id");
        };
        let baseline = (!room.fixed).then(|| room.state.clone());
        let player = if room.fixed {
            let Some(player) = room.free_fixed_seat() else {
                self.rooms.insert(room_id, room);
                sink.send(Some(id), Body::JoinRoomResult(join_rejected("ROOM_FULL")));
                return;
            };
            if let Some(entry) = room.state.player_mut(&player) {
                entry.connected = true;
            }
            player
        } else {
            let player = Uuid::new_v4().to_string();
            let seat = room.state.players.len() as u8 + 1;
            room.state.players.push(new_player(
                player.clone(),
                seat,
                display_name.clone(),
                false,
                false,
            ));
            if room.state.host_player_id.is_empty() {
                room.state.host_player_id = player.clone();
            }
            room.state.revision += 1;
            player
        };

        if !sink.mark_joined() {
            // 旧句柄已关闭：撤销本次绑定，座位保持可用。
            if let Some(baseline) = baseline {
                room.state = baseline;
            } else if let Some(entry) = room.state.player_mut(&player) {
                entry.connected = false;
            }
            if !created {
                self.rooms.insert(room_id, room);
            }
            return;
        }

        room.sinks.insert(player.clone(), sink.clone());
        self.bindings.insert(
            connection,
            Binding {
                room: room_id,
                player: player.clone(),
                sink: sink.clone(),
                join: (id, print),
            },
        );
        let snapshot = Box::new(room.snapshot(&player));
        sink.send(
            Some(id),
            Body::JoinRoomResult(JoinRoomResult {
                status: Status::Applied,
                code: None,
                player_id: Some(project::id(&player)),
                snapshot: Some(snapshot),
            }),
        );
        room.broadcast(Some(&player), "joined");
        self.rooms.insert(room_id, room);
    }

    fn disconnected(&mut self, context: ConnectionContext) {
        let Some(binding) = self.bindings.remove(&context.connection_id) else {
            return;
        };
        let Some(room) = self.rooms.remove(&binding.room) else {
            return;
        };
        println!(
            "event=room_disconnected room_id={} player_id={}",
            binding.room, binding.player
        );
        self.depart(binding.room, room, &binding.player);
    }

    /// 一个玩家离开后：无幸存者立即回收，否则中止并广播，最后按期限关闭。
    fn depart(&mut self, room_id: Uuid, mut room: Room, player: &str) {
        room.sinks.remove(player);
        // 成员变更即结束本次协作，队友先收到 close 再收到游戏侧推送。
        self.leave_chat(room_id, &mut room, player);
        if let Some(entry) = room.state.player_mut(player) {
            entry.connected = false;
        }
        if room.sinks.is_empty() {
            self.remove_room(room_id);
            return;
        }
        let aborted = matches!(room.state.phase, Phase::PlayerPhase | Phase::Aborted);
        room.state.phase = if aborted {
            Phase::Aborted
        } else {
            Phase::Closed
        };
        room.state.revision += 1;
        push_aborted(&mut room.state);
        room.broadcast(None, if aborted { "aborted" } else { "closed" });
        self.rooms.insert(room_id, room);
        if aborted {
            self.schedule_expire(room_id);
        } else {
            self.close_room(room_id);
        }
    }

    fn schedule_expire(&mut self, room_id: Uuid) {
        if self.expiring.contains_key(&room_id) {
            return;
        }
        let tx = self.tx.clone();
        let grace = self.config.abort_grace;
        let handle = tokio::spawn(async move {
            sleep(grace).await;
            let _ = tx.send(Event::Expire(room_id)).await;
        });
        self.expiring.insert(room_id, handle);
    }

    fn expire(&mut self, room_id: Uuid) {
        if let Some(handle) = self.expiring.remove(&room_id) {
            handle.abort();
        }
        self.close_room(room_id);
    }

    /// 关闭房间：固定一条终态投影，逐个发送 RoomClosed 并封口。
    fn close_room(&mut self, room_id: Uuid) {
        let Some(mut room) = self.rooms.remove(&room_id) else {
            return;
        };
        room.state.phase = Phase::Closed;
        room.state.revision += 1;
        // 先释放协作流，再给游戏流封口：聊天不阻塞 RoomClosed。
        self.abort_chat(room_id, &mut room, ChatReason::Ended);
        for (player, sink) in &room.sinks {
            let snapshot = Box::new(room.snapshot(player));
            let _ = sink.send_and_finish(
                None,
                Body::RoomClosed(RoomClosed {
                    reason: "expired".to_string(),
                    snapshot,
                }),
            );
        }
        let links: Vec<String> = room
            .sinks
            .iter()
            .map(|(player, sink)| format!("{}:{}", sink.connection_id(), player))
            .collect();
        self.bindings.retain(|_, binding| binding.room != room_id);
        self.remove_tasks(room_id);
        self.counters.cleaned.fetch_add(1, Ordering::Relaxed);
        println!(
            "event=room_cleaned room_id={room_id} cause=expired bindings={} connections={}",
            links.len(),
            links.join(",")
        );
    }

    fn remove_room(&mut self, room_id: Uuid) {
        let links: Vec<String> = self
            .bindings
            .iter()
            .filter(|(_, binding)| binding.room == room_id)
            .map(|(connection, binding)| format!("{connection}:{}", binding.player))
            .collect();
        self.rooms.remove(&room_id);
        self.bindings.retain(|_, binding| binding.room != room_id);
        self.remove_tasks(room_id);
        self.counters.cleaned.fetch_add(1, Ordering::Relaxed);
        println!(
            "event=room_cleaned room_id={room_id} cause=emptied bindings={} connections={}",
            links.len(),
            links.join(",")
        );
    }

    fn remove_tasks(&mut self, room_id: Uuid) {
        if let Some(handle) = self.bots.remove(&room_id) {
            handle.abort();
        }
        if let Some(handle) = self.expiring.remove(&room_id) {
            handle.abort();
        }
        self.chat_deadlines.retain(|(id, _), handle| {
            if *id == room_id {
                handle.abort();
                false
            } else {
                true
            }
        });
    }

    fn schedule_bot(&mut self, room_id: Uuid) {
        if self.bots.contains_key(&room_id) {
            return;
        }
        if !self.rooms.get(&room_id).is_some_and(Room::needs_bot) {
            return;
        }
        let tx = self.tx.clone();
        let delay = self.config.bot_delay;
        let handle = tokio::spawn(async move {
            sleep(delay).await;
            let _ = tx.send(Event::Bot(room_id)).await;
        });
        self.bots.insert(room_id, handle);
    }

    fn bot(&mut self, room_id: Uuid) {
        if let Some(handle) = self.bots.remove(&room_id) {
            handle.abort();
        }
        let Some(mut room) = self.rooms.remove(&room_id) else {
            return;
        };
        self.act(&mut room);
        self.rooms.insert(room_id, room);
    }

    /// AI 与真人共用同一条裁决入口：每回合最多四张牌，然后结束回合。
    fn act(&mut self, room: &mut Room) {
        let Some(bot_id) = room
            .state
            .players
            .iter()
            .find(|player| player.bot && player.hp > 0 && !player.ended_turn)
            .map(|player| player.player_id.clone())
        else {
            return;
        };
        for _ in 0..4 {
            if room.state.phase != Phase::PlayerPhase {
                return;
            }
            let Some(bot) = room.state.player(&bot_id).cloned() else {
                return;
            };
            if bot.hp <= 0 || bot.ended_turn {
                break;
            }
            let Some(card) = choose_card(&bot) else {
                break;
            };
            let (Some(room_id), Some(battle_id)) = (room.room_id(), room.battle_id()) else {
                return;
            };
            let Some(target) = target_for(&room.state, &bot, &card) else {
                return;
            };
            let command = Command {
                protocol_version: 1,
                command_id: Uuid::new_v4(),
                server_instance_id: None,
                room_id: Some(room_id),
                battle_id: Some(battle_id),
                round: room.state.round,
                action: Action::PlayCard {
                    card_instance_id: project::id(&card.card_instance_id),
                    target,
                },
            };
            if room
                .apply(&bot.player_id, &command, &mut self.entropy, &mut self.ids)
                .code
                .is_some()
            {
                break;
            }
        }
        if room.state.phase != Phase::PlayerPhase {
            return;
        }
        let (Some(room_id), Some(battle_id)) = (room.room_id(), room.battle_id()) else {
            return;
        };
        let command = Command {
            protocol_version: 1,
            command_id: Uuid::new_v4(),
            server_instance_id: None,
            room_id: Some(room_id),
            battle_id: Some(battle_id),
            round: room.state.round,
            action: Action::EndTurn {},
        };
        let _ = room.apply(&bot_id, &command, &mut self.entropy, &mut self.ids);
    }

    fn web(&mut self, sink: Arc<dyn Sink>, control: Control) {
        let (id, scenario, display_name) = match control {
            Control::QuickStart {
                command_id,
                scenario,
                display_name,
                ..
            } => (command_id, scenario, display_name),
            Control::CertificateProbe { command_id, .. } => {
                let _ = sink.send_web(command_id, WebBody::ControlResult(rejected("SERVER_BUSY")));
                return;
            }
        };
        if self.bindings.contains_key(&sink.connection_id()) {
            let _ = sink.send_web(id, WebBody::ControlResult(rejected("ALREADY_JOINED")));
            return;
        }
        if scenario != self.config.scenario || self.rooms.len() >= self.config.max_rooms {
            let _ = sink.send_web(id, WebBody::ControlResult(rejected("SERVER_BUSY")));
            return;
        }
        let room_id = Uuid::new_v4();
        let mut room = Room::lobby(
            room_id,
            self.config.scenario,
            self.config.experiment_run_id,
            self.config.command_budget,
            self.config.chat,
        );
        let human = Uuid::new_v4().to_string();
        room.state
            .players
            .push(new_player(human.clone(), 1, display_name, false, true));
        room.state.host_player_id = human.clone();
        room.state.revision += 1;
        let bot = Uuid::new_v4().to_string();
        room.state.players.push(new_player(
            bot.clone(),
            2,
            "回声 · AI 队友".to_string(),
            true,
            true,
        ));
        room.state.revision += 1;
        if !self.start(&mut room, &human) {
            let _ = sink.send_web(id, WebBody::ControlResult(rejected("INTERNAL_ERROR")));
            return;
        }
        if !sink.mark_joined() {
            return;
        }
        room.sinks.insert(human.clone(), sink.clone());
        let snapshot = Box::new(room.snapshot(&human));
        self.bindings.insert(
            sink.connection_id(),
            Binding {
                room: room_id,
                player: human.clone(),
                sink: sink.clone(),
                join: (id, String::new()),
            },
        );
        self.rooms.insert(room_id, room);
        let _ = sink.send_web(
            id,
            WebBody::ControlResult(ControlResult {
                status: Status::Applied,
                code: None,
                bot_player_id: Some(project::id(&bot)),
            }),
        );
        sink.send(
            None,
            Body::StateUpdate(StateUpdate {
                reason: "battle_started".to_string(),
                snapshot,
            }),
        );
    }

    /// 快速开局直接走领域入口；返回 false 表示开战失败。
    fn start(&mut self, room: &mut Room, actor: &str) -> bool {
        let Some(room_id) = room.room_id() else {
            return false;
        };
        let command = Command {
            protocol_version: 1,
            command_id: Uuid::new_v4(),
            server_instance_id: None,
            room_id: Some(room_id),
            battle_id: None,
            round: None,
            action: Action::StartBattle {
                lobby_generation: room.state.lobby_generation,
            },
        };
        let decision = room.apply(actor, &command, &mut self.entropy, &mut self.ids);
        matches!(decision.status, Status::Applied)
    }

    fn protocol_error(&self, sink: Arc<dyn Sink>, id: Uuid, code: &'static str) {
        let event = project::event(Some(id), None, None, "authorize", "rejected", Some(code), 0);
        sink.send(
            Some(id),
            Body::ProtocolError {
                code,
                stage: "session",
                fatal: false,
                events: vec![event],
            },
        );
    }

    /// 显式停服：清理一次并打印两行日志，报告与日志同源于一份数据。
    fn shutdown(&mut self) -> ShutdownReport {
        let report = self.cleanup();
        for line in report.lines() {
            println!("{line}");
        }
        report
    }

    /// 清理并返回两行日志的实测数据：清理前非零、清理后为零才能证明真的回收。
    /// 只做清理，不打印：通道自然关闭时没有客户端可通知，也不该再打一组日志。
    fn cleanup(&mut self) -> ShutdownReport {
        // 停服时刻的四项资源量与连接数取自清理前的房间、绑定与任务表。
        let at_stop = ShutdownCounts {
            rooms: self.rooms.len(),
            bindings: self.bindings.len(),
            cache_entries: self.rooms.values().map(|room| room.cache.len()).sum(),
            ai_tasks: self.bots.len(),
        };
        let rooms: Vec<Uuid> = self.rooms.keys().copied().collect();
        let mut closed = 0;
        for room_id in rooms {
            let Some(mut room) = self.rooms.remove(&room_id) else {
                continue;
            };
            closed += room.sinks.len();
            // 协作流先收尾，再逐个封口游戏流。
            self.abort_chat(room_id, &mut room, ChatReason::Ended);
            for (player, sink) in &room.sinks {
                let snapshot = Box::new(room.snapshot(player));
                let _ = sink.send_and_finish(
                    None,
                    Body::RoomClosed(RoomClosed {
                        reason: "server_shutdown".to_string(),
                        snapshot,
                    }),
                );
            }
        }
        self.rooms.clear();
        self.bindings.clear();
        for (_, handle) in self.bots.drain() {
            handle.abort();
        }
        for (_, handle) in self.expiring.drain() {
            handle.abort();
        }
        for (_, handle) in self.chat_deadlines.drain() {
            handle.abort();
        }
        self.refresh();
        ShutdownReport {
            connections: closed,
            at_stop,
            reclaimed: ShutdownCounts {
                rooms: self.counters.rooms.load(Ordering::Relaxed),
                bindings: self.counters.bindings.load(Ordering::Relaxed),
                cache_entries: self.counters.cache_entries.load(Ordering::Relaxed),
                ai_tasks: self.counters.ai_tasks.load(Ordering::Relaxed),
            },
        }
    }
}

/// 把房间层决定的协作流动作写到对应座位的连接上。
///
/// 优先用入站 `handle_chat` 带来的当次流句柄（`chat_sinks`）：换流后旧句柄会回
/// `Closed`，房间层保留队列等新的入站帧刷新句柄。尚未见过该座位的协作流帧时退回
/// 房间保存的连接，仍未绑定就按 `Closed` 处理。写不进去只让帧留在队列里（发送端
/// 只看到 `queued`），不阻塞游戏流；未绑定连接由独立分支直接拒绝，不经过这里。
fn chat_writer<'a>(
    state: &'a GameState,
    sinks: &'a HashMap<String, Arc<dyn Sink>>,
    chat_sinks: &'a [Option<Arc<dyn Sink>>; 2],
) -> impl FnMut(ChatTarget, ChatOutbound) -> ChatSend + 'a {
    move |target, frame| {
        let ChatTarget::Role(role) = target;
        if let Some(sink) = chat_sinks[role.index()].as_ref() {
            return sink.send_chat(frame);
        }
        state
            .players
            .iter()
            .find(|player| player.seat == role.seat())
            .and_then(|player| sinks.get(&player.player_id))
            .map_or(ChatSend::Closed, |sink| sink.send_chat(frame))
    }
}

fn join_rejected(code: &'static str) -> JoinRoomResult {
    JoinRoomResult {
        status: Status::Rejected,
        code: Some(code.to_string()),
        player_id: None,
        snapshot: None,
    }
}

fn rejected(code: &'static str) -> ControlResult {
    ControlResult {
        status: Status::Rejected,
        code: Some(code.to_string()),
        bot_player_id: None,
    }
}

/// 中止日志与领域公开日志同构，只多一条原因。
fn push_aborted(state: &mut GameState) {
    state.log.push(ActionLog {
        event_id: Uuid::new_v4().to_string(),
        trace_id: Uuid::new_v4().to_string(),
        revision: state.revision,
        kind: "aborted".to_string(),
        actor_id: None,
        target_id: None,
        card_definition_id: None,
        amount: None,
    });
    let excess = state.log.len().saturating_sub(50);
    if excess > 0 {
        state.log.drain(0..excess);
    }
}

/// AI 选牌：可负担的攻击牌优先，其次是任意可负担的牌。
fn choose_card(player: &Player) -> Option<CardRef> {
    let affordable = |card: &&CardRef| {
        sgl_domain::cards::definition(&card.definition_id)
            .is_some_and(|definition| definition.cost <= player.energy)
    };
    player
        .hand
        .iter()
        .find(|card| {
            affordable(card)
                && sgl_domain::cards::definition(&card.definition_id)
                    .is_some_and(|definition| definition.kind == CardKind::Attack)
        })
        .or_else(|| player.hand.iter().find(affordable))
        .cloned()
}

fn target_for(state: &GameState, bot: &Player, card: &CardRef) -> Option<Target> {
    let definition = sgl_domain::cards::definition(&card.definition_id)?;
    Some(match definition.kind {
        CardKind::Attack => Target {
            kind: "enemy".to_string(),
            entity_id: project::id(&state.enemy.as_ref()?.entity_id),
        },
        _ => Target {
            kind: "self".to_string(),
            entity_id: project::id(&bot.player_id),
        },
    })
}
