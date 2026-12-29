//! 协作流房间层用例：成员资格、双端同意、代次与座位绑定、转发资格、限流与回收。
//!
//! 聊天事件与游戏事件走同一个 actor 队列，因此每条用例都用一次 `SyncState` 回执
//! 确认聊天事件已经处理完，再核对写出的帧，不依赖睡眠时长。

use super::*;
use crate::chat::{
    Chat, ChatForward, ChatInput, ChatLimits, ChatOutbound, ChatReason, ChatSend, ChatWritten,
    Direction, RelayStatus, Role,
};

/// 4 字节占位数据，只用来验证外层编码形状，不是任何密码库的测试向量。
const DATA: &str = "AQIDBA==";

/// 直接驱动房间层状态机，不经过 actor；用于逐条核对 A 的九项复验口径。
fn feed(
    chat: &mut Chat,
    state: &GameState,
    role: Role,
    input: ChatInput,
    now: std::time::Instant,
) -> Vec<ChatOutbound> {
    let mut out = Vec::new();
    chat.submit(state, role, input, now, &mut |_, frame| {
        out.push(frame);
        ChatSend::Queued
    });
    out
}

/// 直接驱动“整帧写完”回调：只有记录才产生 `relay(written)`。
fn written(chat: &mut Chat, event: ChatWritten) -> Vec<ChatOutbound> {
    let mut out = Vec::new();
    chat.written(event, &mut |_, frame| {
        out.push(frame);
        ChatSend::Queued
    });
    out
}

fn chat_state(id: &str) -> (Chat, GameState) {
    (Chat::new(ChatLimits::default()), fixture_named(id))
}

fn count_closed(out: &[ChatOutbound], reason: ChatReason) -> usize {
    out.iter()
        .filter(|frame| {
            matches!(
                frame,
                ChatOutbound::Close {
                    reason: actual,
                    ..
                } if *actual == reason
            )
        })
        .count()
}

fn count_reject(out: &[ChatOutbound], reason: ChatReason) -> usize {
    out.iter()
        .filter(|frame| {
            matches!(
                frame,
                ChatOutbound::Reject {
                    reason: actual,
                } if *actual == reason
            )
        })
        .count()
}

fn count_bound(out: &[ChatOutbound]) -> usize {
    out.iter()
        .filter(|frame| matches!(frame, ChatOutbound::Bound { .. }))
        .count()
}

fn count_forward(out: &[ChatOutbound]) -> usize {
    out.iter()
        .filter(|frame| matches!(frame, ChatOutbound::Forward(_)))
        .count()
}

fn generation_of(out: &[ChatOutbound]) -> Option<u32> {
    out.iter().find_map(|frame| match frame {
        ChatOutbound::Bound { generation, .. } => Some(*generation),
        _ => None,
    })
}

fn open(chat: &mut Chat, state: &GameState, now: std::time::Instant) -> Vec<ChatOutbound> {
    let mut out = feed(chat, state, Role::Initiator, ChatInput::Open, now);
    out.extend(feed(chat, state, Role::Responder, ChatInput::Open, now));
    out
}

/// 两端先后同意，返回绑定的代次。
fn paired(id: &str) -> (Chat, GameState, u32, std::time::Instant) {
    let (mut chat, state) = chat_state(id);
    let now = std::time::Instant::now();
    let out = open(&mut chat, &state, now);
    assert_eq!(count_bound(&out), 2, "两端各一条 bound: {out:?}");
    let generation = generation_of(&out).expect("绑定代次");
    (chat, state, generation, now)
}

fn step_of(generation: u32, role: Role, step: u8) -> ChatInput {
    ChatInput::Handshake {
        generation,
        direction: role.direction(),
        step,
        data: DATA.to_string(),
    }
}

fn seq_of(generation: u32, role: Role, seq: u32) -> ChatInput {
    ChatInput::Record {
        generation,
        direction: role.direction(),
        seq,
        data: DATA.to_string(),
    }
}

/// `paired` 之后走完 1→2→1 三步握手，并按传输层口径回报整帧写完。
fn handshaked(id: &str) -> (Chat, GameState, u32, std::time::Instant) {
    let (mut chat, state, generation, now) = paired(id);
    for (role, step) in [
        (Role::Initiator, 1),
        (Role::Responder, 2),
        (Role::Initiator, 3),
    ] {
        let out = feed(
            &mut chat,
            &state,
            role,
            step_of(generation, role, step),
            now,
        );
        assert_eq!(count_forward(&out), 1, "第 {step} 步应转发");
        let done = written(
            &mut chat,
            ChatWritten::Handshake {
                generation,
                direction: role.direction(),
                step,
            },
        );
        assert!(done.is_empty(), "控制帧写完不回报 relay");
    }
    (chat, state, generation, now)
}

fn chat_config(wait: Duration) -> RoomConfig {
    RoomConfig {
        chat: ChatLimits {
            wait,
            ..ChatLimits::default()
        },
        ..fixed_config()
    }
}

/// 固定开局换成给定状态，其余上限与 `fixed_config` 一致。
fn config_with(state: GameState) -> RoomConfig {
    RoomConfig {
        abort_grace: Duration::from_millis(20),
        bot_delay: Duration::from_millis(5),
        ..RoomConfig::default()
    }
    .fixed(state)
}

/// 两名真人按座位 1、2 进入固定开局房间，返回连接、接收端与房号。
async fn seated(service: &RoomService) -> (Arc<Mock>, MockReceiver, Arc<Mock>, MockReceiver, Uuid) {
    let room = fixture_room();
    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    let created = join(
        service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "甲",
    )
    .await;
    assert_eq!(status(&created), "applied");
    assert_eq!(seat(&created), 1);
    let joined = join(
        service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "乙",
    )
    .await;
    assert_eq!(status(&joined), "applied");
    assert_eq!(seat(&joined), 2);
    (alpha, alpha_rx, beta, beta_rx, room)
}

/// 等 actor 处理完此前入队的聊天事件。
async fn settle(service: &RoomService, sink: &Arc<Mock>, rx: &mut MockReceiver, room: Uuid) {
    sync(service, sink, rx, room).await;
}

/// 两端先后申请，返回绑定代次；同时清掉 `bound` 帧，便于后续逐帧核对。
async fn bound(
    service: &RoomService,
    alpha: &Arc<Mock>,
    alpha_rx: &mut MockReceiver,
    beta: &Arc<Mock>,
    beta_rx: &mut MockReceiver,
    room: Uuid,
) -> u32 {
    bound_on(service, alpha, alpha_rx, beta, beta_rx, room, 1).await
}

/// 在同一代次口径下换用指定的第二条流编号申请两端，用于覆盖换流与旧流通知。
async fn bound_on(
    service: &RoomService,
    alpha: &Arc<Mock>,
    alpha_rx: &mut MockReceiver,
    beta: &Arc<Mock>,
    beta_rx: &mut MockReceiver,
    room: Uuid,
    stream: u64,
) -> u32 {
    service.chat(alpha, stream, ChatInput::Open);
    settle(service, alpha, alpha_rx, room).await;
    let pending = alpha.take_chat();
    assert!(pending.is_empty(), "单侧申请不产生任何帧: {pending:?}");
    service.chat(beta, stream, ChatInput::Open);
    settle(service, beta, beta_rx, room).await;
    let frames = alpha.take_chat();
    assert_eq!(frames.len(), 1, "发起方只收到一条 bound: {frames:?}");
    let ChatOutbound::Bound { generation, role } = frames[0].clone() else {
        panic!("应为 bound: {frames:?}");
    };
    assert_eq!(role, Role::Initiator, "座位 1 是发起方");
    assert_eq!(
        beta.take_chat(),
        vec![ChatOutbound::Bound {
            generation,
            role: Role::Responder,
        }],
        "座位 2 是应答方"
    );
    generation
}

#[tokio::test]
async fn chat_binds_after_both_sides_open() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let before = service.metrics();

    service.chat(&alpha, 1, ChatInput::Open);
    assert_eq!(
        service.metrics().enqueued,
        before.enqueued,
        "聊天帧不进游戏命令计数"
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert!(alpha.take_chat().is_empty(), "先申请的这端不收到任何帧");
    assert!(beta.take_chat().is_empty(), "另一端的聊天视图不受影响");
    assert_eq!(service.metrics().chat_active, 1, "等待同意也算占用资源");

    service.chat(&beta, 1, ChatInput::Open);
    settle(&service, &beta, &mut beta_rx, room).await;
    assert_eq!(
        alpha.take_chat(),
        vec![ChatOutbound::Bound {
            generation: 1,
            role: Role::Initiator,
        }]
    );
    assert_eq!(
        beta.take_chat(),
        vec![ChatOutbound::Bound {
            generation: 1,
            role: Role::Responder,
        }]
    );

    let metrics = service.metrics();
    assert_eq!(metrics.chat_bindings, 1);
    assert_eq!(metrics.chat_frames, 0);
    assert_eq!(metrics.chat_closed, 0);
    assert_eq!(metrics.chat_active, 1);
    assert_eq!(metrics.decided, before.decided, "聊天不得进入裁决");
}

#[tokio::test]
async fn chat_rejects_ineligible_duplicate_and_ai() {
    // 大厅里双方座位有效但还没开战。
    let service = RoomService::spawn(RoomConfig::default());
    let (host, mut host_rx) = mock();
    let created = join(&service, &host, &mut host_rx, Uuid::new_v4(), None, "甲").await;
    let room = room_of(&created);
    service.chat(&host, 1, ChatInput::Open);
    let _ = sync(&service, &host, &mut host_rx, room).await;
    assert_eq!(
        host.take_chat(),
        vec![ChatOutbound::Reject {
            reason: ChatReason::NotEligible,
        }],
        "大厅阶段不在协作流范围内"
    );

    // AI 座位：同一房间只有一名真人。
    let mut state = fixture();
    state.players[1].bot = true;
    let room = Uuid::parse_str(state.room_id.as_str()).expect("固定房号");
    let service = RoomService::spawn(config_with(state));
    let (human, mut human_rx) = mock();
    join(
        &service,
        &human,
        &mut human_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    service.chat(&human, 1, ChatInput::Open);
    let _ = sync(&service, &human, &mut human_rx, room).await;
    assert_eq!(
        human.take_chat(),
        vec![ChatOutbound::Reject {
            reason: ChatReason::NotEligible,
        }],
        "AI 座位不在协作流范围内"
    );

    // 同一端重复申请只拒绝，不影响已有申请。
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    service.chat(&alpha, 1, ChatInput::Open);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    service.chat(&alpha, 1, ChatInput::Open);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert_eq!(
        alpha.take_chat(),
        vec![ChatOutbound::Reject {
            reason: ChatReason::AlreadyOpen,
        }]
    );
    service.chat(&beta, 1, ChatInput::Open);
    settle(&service, &beta, &mut beta_rx, room).await;
    assert_eq!(
        alpha.take_chat(),
        vec![ChatOutbound::Bound {
            generation: 1,
            role: Role::Initiator,
        }],
        "重复申请被拒后原申请仍然有效"
    );
    assert_eq!(
        beta.take_chat(),
        vec![ChatOutbound::Bound {
            generation: 1,
            role: Role::Responder,
        }]
    );
    assert_eq!(service.metrics().chat_bindings, 1, "重复申请不额外消耗代次");
}

/// 单步握手：对端原样收到这一步，发送端不回报 relay；写完回调只释放占用。
#[allow(clippy::too_many_arguments)]
async fn handshake_step(
    service: &RoomService,
    from: &Arc<Mock>,
    from_rx: &mut MockReceiver,
    to: &Arc<Mock>,
    room: Uuid,
    generation: u32,
    direction: Direction,
    step: u8,
) {
    service.chat(
        from,
        1,
        ChatInput::Handshake {
            generation,
            direction,
            step,
            data: DATA.to_string(),
        },
    );
    settle(service, from, from_rx, room).await;
    assert_eq!(
        to.take_chat(),
        vec![ChatOutbound::Forward(ChatForward::Handshake {
            generation,
            direction,
            step,
            data: DATA.to_string(),
        })],
        "第 {step} 步原样转发"
    );
    assert!(from.take_chat().is_empty(), "握手不回报 relay");

    // 传输层报告整帧写完：控制帧只释放占用，不能派生回执。
    service.chat_written(
        from.id,
        ChatWritten::Handshake {
            generation,
            direction,
            step,
        },
    );
    settle(service, from, from_rx, room).await;
    assert!(from.take_chat().is_empty(), "控制帧写完也不回报 relay");
}

/// 走完 1→2→1 三步握手，两端都不留帧，便于后续只核对记录。
async fn handshake_all(
    service: &RoomService,
    alpha: &Arc<Mock>,
    alpha_rx: &mut MockReceiver,
    beta: &Arc<Mock>,
    beta_rx: &mut MockReceiver,
    room: Uuid,
    generation: u32,
) {
    handshake_step(
        service,
        alpha,
        alpha_rx,
        beta,
        room,
        generation,
        Direction::I2r,
        1,
    )
    .await;
    handshake_step(
        service,
        beta,
        beta_rx,
        alpha,
        room,
        generation,
        Direction::R2i,
        2,
    )
    .await;
    handshake_step(
        service,
        alpha,
        alpha_rx,
        beta,
        room,
        generation,
        Direction::I2r,
        3,
    )
    .await;
}

#[tokio::test]
async fn chat_forwards_handshake_and_records() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;

    // 握手按 1、2、3 单向推进，执行方与方向必须与座位一致。
    handshake_step(
        &service,
        &alpha,
        &mut alpha_rx,
        &beta,
        room,
        generation,
        Direction::I2r,
        1,
    )
    .await;
    handshake_step(
        &service,
        &beta,
        &mut beta_rx,
        &alpha,
        room,
        generation,
        Direction::R2i,
        2,
    )
    .await;
    handshake_step(
        &service,
        &alpha,
        &mut alpha_rx,
        &beta,
        room,
        generation,
        Direction::I2r,
        3,
    )
    .await;

    // 记录：发送端先看到 queued，传输层回报整帧写完后才看到 written。
    service.chat(
        &alpha,
        1,
        ChatInput::Record {
            generation,
            direction: Direction::I2r,
            seq: 1,
            data: DATA.to_string(),
        },
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert_eq!(
        alpha.take_chat(),
        vec![ChatOutbound::Relay {
            generation,
            direction: Direction::I2r,
            seq: 1,
            status: RelayStatus::Queued,
        }],
        "入队只回报 queued"
    );
    assert_eq!(
        beta.take_chat(),
        vec![ChatOutbound::Forward(ChatForward::Record {
            generation,
            direction: Direction::I2r,
            seq: 1,
            data: DATA.to_string(),
        })]
    );

    service.chat_written(
        alpha.id,
        ChatWritten::Record {
            generation,
            direction: Direction::I2r,
            seq: 1,
        },
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert_eq!(
        alpha.take_chat(),
        vec![ChatOutbound::Relay {
            generation,
            direction: Direction::I2r,
            seq: 1,
            status: RelayStatus::Written,
        }],
        "整帧写完才回报 written"
    );
    assert!(beta.take_chat().is_empty(), "写完回调不产生对端帧");

    service.chat(
        &beta,
        1,
        ChatInput::Record {
            generation,
            direction: Direction::R2i,
            seq: 1,
            data: DATA.to_string(),
        },
    );
    settle(&service, &beta, &mut beta_rx, room).await;
    assert_eq!(
        alpha.take_chat(),
        vec![ChatOutbound::Forward(ChatForward::Record {
            generation,
            direction: Direction::R2i,
            seq: 1,
            data: DATA.to_string(),
        })],
        "反方向用自己的序号空间"
    );

    let metrics = service.metrics();
    assert_eq!(metrics.chat_frames, 2, "只统计已写出的记录帧");
    assert_eq!(metrics.decided, 0, "聊天不改变裁决计数");
    assert_eq!(metrics.chat_active, 1);
}

#[tokio::test]
async fn chat_drops_repeat_and_stale_and_closes_gap() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    handshake_all(
        &service,
        &alpha,
        &mut alpha_rx,
        &beta,
        &mut beta_rx,
        room,
        generation,
    )
    .await;

    let record = ChatInput::Record {
        generation,
        direction: Direction::I2r,
        seq: 1,
        data: DATA.to_string(),
    };
    service.chat(&alpha, 1, record.clone());
    settle(&service, &alpha, &mut alpha_rx, room).await;
    let _ = alpha.take_chat();
    let _ = beta.take_chat();

    // 重复投递：不转发、不回报、不关闭。
    service.chat(&alpha, 1, record);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert!(alpha.take_chat().is_empty(), "重复记录不占序号");
    assert!(beta.take_chat().is_empty(), "重复记录不展示");
    assert_eq!(service.metrics().chat_active, 1, "重复记录不关闭会话");

    // 缺号：关闭本次聊天并要求重新核验。
    service.chat(
        &alpha,
        1,
        ChatInput::Record {
            generation,
            direction: Direction::I2r,
            seq: 3,
            data: DATA.to_string(),
        },
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    for frames in [alpha.take_chat(), beta.take_chat()] {
        assert_eq!(
            frames,
            vec![ChatOutbound::Close {
                generation,
                reason: ChatReason::Gap,
            }],
            "缺号两端都要关闭"
        );
    }
    let metrics = service.metrics();
    assert_eq!(metrics.chat_active, 0);
    assert_eq!(metrics.chat_closed, 1);

    // 重新申请拿到新代次；旧代记录与旧代关闭都不能影响新会话。
    let next = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    assert_eq!(next, generation + 1, "代次只增不复用");
    service.chat(
        &alpha,
        1,
        ChatInput::Record {
            generation,
            direction: Direction::I2r,
            seq: 2,
            data: DATA.to_string(),
        },
    );
    service.chat(
        &alpha,
        1,
        ChatInput::Close {
            generation,
            reason: ChatReason::Ended,
        },
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert!(alpha.take_chat().is_empty(), "旧代记录与旧代关闭都被丢弃");
    assert!(beta.take_chat().is_empty());
    assert_eq!(service.metrics().chat_active, 1, "新会话仍然有效");

    // 新代次的正常关闭对两端各生效一次。
    service.chat(
        &beta,
        1,
        ChatInput::Close {
            generation: next,
            reason: ChatReason::Ended,
        },
    );
    settle(&service, &beta, &mut beta_rx, room).await;
    assert_eq!(
        alpha.take_chat(),
        vec![ChatOutbound::Close {
            generation: next,
            reason: ChatReason::Ended,
        }]
    );
    assert_eq!(service.metrics().chat_closed, 2, "重复收尾没有副作用");
}

#[tokio::test]
async fn chat_limits_rate_and_queue() {
    // 限速：首条确认另计，其余滚动 1 秒内 5 条；序号 7 才关闭。
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    handshake_all(
        &service,
        &alpha,
        &mut alpha_rx,
        &beta,
        &mut beta_rx,
        room,
        generation,
    )
    .await;
    for seq in 1..=6u32 {
        service.chat(
            &alpha,
            1,
            ChatInput::Record {
                generation,
                direction: Direction::I2r,
                seq,
                data: DATA.to_string(),
            },
        );
    }
    settle(&service, &alpha, &mut alpha_rx, room).await;
    let _ = alpha.take_chat();
    assert_eq!(
        beta.take_chat().len(),
        6,
        "序号 1 是确认帧，2～6 都在窗口配额内"
    );
    service.chat(
        &alpha,
        1,
        ChatInput::Record {
            generation,
            direction: Direction::I2r,
            seq: 7,
            data: DATA.to_string(),
        },
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert_eq!(
        beta.take_chat(),
        vec![ChatOutbound::Close {
            generation,
            reason: ChatReason::Limit,
        }],
        "序号 7 不转发，直接关闭"
    );
    assert_eq!(service.metrics().chat_active, 0);

    // 队列：对端写不出去时逐帧留在队列，第 17 帧触发 LIMIT。
    let service = RoomService::spawn(RoomConfig {
        chat: ChatLimits {
            wait: Duration::from_secs(30),
            rate: 64,
            ..ChatLimits::default()
        },
        ..fixed_config()
    });
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    handshake_all(
        &service,
        &alpha,
        &mut alpha_rx,
        &beta,
        &mut beta_rx,
        room,
        generation,
    )
    .await;
    beta.chat_down.store(true, Ordering::Relaxed);
    for seq in 1..=16u32 {
        service.chat(
            &alpha,
            1,
            ChatInput::Record {
                generation,
                direction: Direction::I2r,
                seq,
                data: DATA.to_string(),
            },
        );
    }
    settle(&service, &alpha, &mut alpha_rx, room).await;
    let queued = alpha.take_chat();
    assert_eq!(queued.len(), 16, "每帧只回报 queued: {queued:?}");
    assert!(
        queued.iter().all(|frame| matches!(
            frame,
            ChatOutbound::Relay {
                status: RelayStatus::Queued,
                ..
            }
        )),
        "写不出去时不回报 written"
    );
    assert!(beta.take_chat().is_empty(), "对端一帧也没收到");
    service.chat(
        &alpha,
        1,
        ChatInput::Record {
            generation,
            direction: Direction::I2r,
            seq: 17,
            data: DATA.to_string(),
        },
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert_eq!(
        alpha.take_chat(),
        vec![ChatOutbound::Close {
            generation,
            reason: ChatReason::Limit,
        }],
        "队列满即关闭，不跳帧继续解密"
    );
    assert_eq!(service.metrics().chat_active, 0);
}

#[tokio::test]
async fn chat_cancel_before_and_after_bind() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;

    service.chat(&alpha, 1, ChatInput::Open);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    service.chat(&alpha, 1, ChatInput::Cancel);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert_eq!(service.metrics().chat_active, 0, "取消后申请不再占用资源");
    assert!(alpha.take_chat().is_empty(), "取消不需要回帧");
    assert!(beta.take_chat().is_empty());

    // 取消后对方单独申请仍然只是等待，不会直接绑定。
    service.chat(&beta, 1, ChatInput::Open);
    settle(&service, &beta, &mut beta_rx, room).await;
    assert!(beta.take_chat().is_empty(), "单侧申请不绑定");
    assert_eq!(service.metrics().chat_bindings, 0);
    service.chat(&beta, 1, ChatInput::Cancel);
    settle(&service, &beta, &mut beta_rx, room).await;

    // 取消与分配交错：以取消为准，两端都要清理。
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    service.chat(&alpha, 1, ChatInput::Cancel);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    for (frames, role) in [
        (alpha.take_chat(), Role::Initiator),
        (beta.take_chat(), Role::Responder),
    ] {
        assert_eq!(
            frames,
            vec![ChatOutbound::Close {
                generation,
                reason: ChatReason::Cancelled,
            }],
            "{role:?} 也要收到取消"
        );
    }
    assert_eq!(service.metrics().chat_active, 0);
}

#[tokio::test]
async fn chat_times_out_and_never_reuses_generation() {
    let service = RoomService::spawn(chat_config(Duration::from_millis(40)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;

    service.chat(&alpha, 1, ChatInput::Open);
    tokio::time::sleep(Duration::from_millis(120)).await;
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert_eq!(
        alpha.take_chat(),
        vec![ChatOutbound::Reject {
            reason: ChatReason::Timeout,
        }],
        "超过期限只回拒绝"
    );
    assert_eq!(service.metrics().chat_active, 0);

    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    assert_eq!(generation, 1, "超时没有分配代次");
    service.chat(
        &alpha,
        1,
        ChatInput::Close {
            generation,
            reason: ChatReason::Ended,
        },
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    let _ = alpha.take_chat();
    let _ = beta.take_chat();

    let next = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    assert_eq!(next, 2, "重新申请拿到新代次，旧代不可复用");
    assert_eq!(service.metrics().chat_bindings, 2);
}

#[tokio::test]
async fn chat_ends_on_leave_disconnect_and_battle_end() {
    // 主动离房：队友收到 close，随后是 Leaving 推送。
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    let leave_id = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(leave_id, Some(room), None, None, Action::LeaveRoom {}),
    );
    let left = reply(&mut alpha_rx, leave_id).await;
    assert_eq!(status(&left), "applied");
    let _ = until(&mut beta_rx, |value| value["type"] == "StateUpdate").await;
    assert_eq!(
        beta.take_chat(),
        vec![ChatOutbound::Close {
            generation,
            reason: ChatReason::Ended,
        }],
        "成员变更即结束协作"
    );

    // 断线：中止沿用游戏规则，聊天先收尾。
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    service.test_disconnect(alpha.id);
    let aborted = push(&mut beta_rx, "aborted").await;
    assert_eq!(payload(&aborted)["snapshot"]["phase"], "Aborted");
    assert_eq!(
        beta.take_chat(),
        vec![ChatOutbound::Close {
            generation,
            reason: ChatReason::Ended,
        }]
    );
    assert_eq!(service.metrics().chat_active, 0);

    // 战斗结束：出牌把敌人打到 0，聊天随战斗结束收尾，裁决计数照常加一。
    let doc = fixture_doc("F-WIN");
    let state: GameState = serde_json::from_value(doc["state"].clone()).expect("固定状态");
    let room = Uuid::parse_str(state.room_id.as_str()).expect("固定房号");
    let battle = Uuid::parse_str(doc["state"]["battle_id"].as_str().unwrap()).unwrap();
    let card = Uuid::parse_str(
        doc["state"]["players"][0]["hand"][0]["card_instance_id"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let enemy = Uuid::parse_str(doc["state"]["enemy"]["entity_id"].as_str().unwrap()).unwrap();
    let service = RoomService::spawn(config_with(state));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room_id) = {
        let (alpha, mut alpha_rx) = mock();
        let (beta, mut beta_rx) = mock();
        join(
            &service,
            &alpha,
            &mut alpha_rx,
            Uuid::new_v4(),
            Some(room),
            "甲",
        )
        .await;
        join(
            &service,
            &beta,
            &mut beta_rx,
            Uuid::new_v4(),
            Some(room),
            "乙",
        )
        .await;
        (alpha, alpha_rx, beta, beta_rx, room)
    };
    let generation = bound(
        &service,
        &alpha,
        &mut alpha_rx,
        &beta,
        &mut beta_rx,
        room_id,
    )
    .await;
    let before = service.metrics();
    let play_id = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(
            play_id,
            Some(room_id),
            Some(battle),
            Some(1),
            Action::PlayCard {
                card_instance_id: card,
                target: Target {
                    kind: "enemy".to_string(),
                    entity_id: enemy,
                },
            },
        ),
    );
    let played = reply(&mut alpha_rx, play_id).await;
    assert_eq!(status(&played), "applied");
    assert_eq!(payload(&played)["snapshot"]["phase"], "Victory");
    let _ = push(&mut beta_rx, "card_played").await;
    for frames in [alpha.take_chat(), beta.take_chat()] {
        assert!(frames.contains(&ChatOutbound::Close {
            generation,
            reason: ChatReason::Ended,
        }));
    }
    let metrics = service.metrics();
    assert_eq!(metrics.decided, before.decided + 1, "出牌照常裁决一次");
    assert_eq!(metrics.chat_closed, before.chat_closed + 1);
    assert_eq!(metrics.chat_frames, before.chat_frames);
    assert_eq!(metrics.chat_active, 0);

    // 终局后重新申请：不是正常战斗，直接拒绝。
    service.chat(&alpha, 1, ChatInput::Open);
    settle(&service, &alpha, &mut alpha_rx, room_id).await;
    assert_eq!(
        alpha.take_chat(),
        vec![ChatOutbound::Reject {
            reason: ChatReason::NotEligible,
        }]
    );
}

#[tokio::test]
async fn chat_cross_room_isolation_and_unjoined() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));

    // 房间一：固定开局的两名真人。
    let (first, mut first_rx, first_peer, mut first_peer_rx, room) = seated(&service).await;

    // 房间二：大厅新建、双方就绪后开战，同样是两名真人。
    let (second, mut second_rx) = mock();
    let created = join(
        &service,
        &second,
        &mut second_rx,
        Uuid::new_v4(),
        None,
        "丙",
    )
    .await;
    let other = room_of(&created);
    assert_ne!(room, other);
    let (second_peer, mut second_peer_rx) = mock();
    join(
        &service,
        &second_peer,
        &mut second_peer_rx,
        Uuid::new_v4(),
        Some(other),
        "丁",
    )
    .await;
    ready(&service, &second, &mut second_rx, other, true).await;
    ready(&service, &second_peer, &mut second_peer_rx, other, true).await;
    let started = start(&service, &second, &mut second_rx, other).await;
    assert_eq!(status(&started), "applied");
    assert_eq!(payload(&started)["snapshot"]["phase"], "PlayerPhase");

    let generation = bound(
        &service,
        &first,
        &mut first_rx,
        &first_peer,
        &mut first_peer_rx,
        room,
    )
    .await;
    handshake_all(
        &service,
        &first,
        &mut first_rx,
        &first_peer,
        &mut first_peer_rx,
        room,
        generation,
    )
    .await;

    // 另一房间用同一代次号发记录：没有绑定，一律丢弃，不影响本房间会话。
    service.chat(
        &second,
        1,
        ChatInput::Record {
            generation,
            direction: Direction::I2r,
            seq: 1,
            data: DATA.to_string(),
        },
    );
    settle(&service, &second, &mut second_rx, other).await;
    assert!(second.take_chat().is_empty());
    assert!(first_peer.take_chat().is_empty(), "跨房帧不会送到本房队友");

    // 本房间的记录仍按自己的绑定转发。
    service.chat(
        &first,
        1,
        ChatInput::Record {
            generation,
            direction: Direction::I2r,
            seq: 1,
            data: DATA.to_string(),
        },
    );
    settle(&service, &first, &mut first_rx, room).await;
    assert_eq!(
        first_peer.take_chat(),
        vec![ChatOutbound::Forward(ChatForward::Record {
            generation,
            direction: Direction::I2r,
            seq: 1,
            data: DATA.to_string(),
        })]
    );

    // 未入房的连接只会收到拒绝，不创建房间、不改变任何房间。
    let (ghost, _ghost_rx) = mock();
    service.chat(&ghost, 1, ChatInput::Open);
    settle(&service, &first, &mut first_rx, room).await;
    assert_eq!(
        ghost.take_chat(),
        vec![ChatOutbound::Reject {
            reason: ChatReason::NotEligible,
        }]
    );
    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 2);
    assert_eq!(metrics.bindings, 4);
    assert_eq!(metrics.chat_bindings, 1);
    assert_eq!(metrics.chat_active, 1, "只有第一房间有会话");
}

/// `chat_active` 数的是“房间”，不是会话或流：两房各有一个绑定会话时为 2，
/// 逐房收尾后递减到 0；不同房间的代次互不影响，各自都从第 1 代开始。
/// 浏览器读不到该进程内指标，双房对冲由房间层单独核对。
#[tokio::test]
async fn chat_active_counts_rooms_not_generations() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (first, mut first_rx, first_peer, mut first_peer_rx, room) = seated(&service).await;

    // 房间二：大厅新建、双方就绪后开战。
    let (second, mut second_rx) = mock();
    let created = join(
        &service,
        &second,
        &mut second_rx,
        Uuid::new_v4(),
        None,
        "丙",
    )
    .await;
    let other = room_of(&created);
    assert_ne!(room, other);
    let (second_peer, mut second_peer_rx) = mock();
    join(
        &service,
        &second_peer,
        &mut second_peer_rx,
        Uuid::new_v4(),
        Some(other),
        "丁",
    )
    .await;
    ready(&service, &second, &mut second_rx, other, true).await;
    ready(&service, &second_peer, &mut second_peer_rx, other, true).await;
    let started = start(&service, &second, &mut second_rx, other).await;
    assert_eq!(status(&started), "applied");

    let first_gen = bound(
        &service,
        &first,
        &mut first_rx,
        &first_peer,
        &mut first_peer_rx,
        room,
    )
    .await;
    let second_gen = bound(
        &service,
        &second,
        &mut second_rx,
        &second_peer,
        &mut second_peer_rx,
        other,
    )
    .await;
    assert_eq!((first_gen, second_gen), (1, 1), "两个房间各自从第 1 代开始");
    assert_eq!(service.metrics().chat_active, 2, "两房各有绑定会话");

    // 只关房间一：计数减一，另一房不受影响。
    service.chat(
        &first,
        1,
        ChatInput::Close {
            generation: first_gen,
            reason: ChatReason::Ended,
        },
    );
    settle(&service, &first, &mut first_rx, room).await;
    let ended = vec![ChatOutbound::Close {
        generation: first_gen,
        reason: ChatReason::Ended,
    }];
    assert_eq!(first.take_chat(), ended, "发起方收到一次关闭");
    assert_eq!(first_peer.take_chat(), ended, "对端收到一次关闭");
    assert_eq!(service.metrics().chat_active, 1, "房间二仍在会话");

    // 房间一再次绑定：同房代次递增到 2，计数回到 2。
    let again = bound(
        &service,
        &first,
        &mut first_rx,
        &first_peer,
        &mut first_peer_rx,
        room,
    )
    .await;
    assert_eq!(again, 2, "同房代次递增");
    assert_eq!(service.metrics().chat_active, 2);

    // 关房间二后只剩房间一；房间一收尾才归零。
    service.chat(
        &second,
        1,
        ChatInput::Close {
            generation: second_gen,
            reason: ChatReason::Ended,
        },
    );
    settle(&service, &second, &mut second_rx, other).await;
    assert_eq!(service.metrics().chat_active, 1, "只剩房间一");
    service.chat(
        &first,
        1,
        ChatInput::Close {
            generation: again,
            reason: ChatReason::Ended,
        },
    );
    settle(&service, &first, &mut first_rx, room).await;
    assert_eq!(service.metrics().chat_active, 0, "两房都收尾后归零");
}

#[tokio::test]
async fn chat_counters_stay_separate_and_return_to_baseline() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    handshake_all(
        &service,
        &alpha,
        &mut alpha_rx,
        &beta,
        &mut beta_rx,
        room,
        generation,
    )
    .await;
    service.chat(
        &alpha,
        1,
        ChatInput::Record {
            generation,
            direction: Direction::I2r,
            seq: 1,
            data: DATA.to_string(),
        },
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    let before = service.metrics();
    assert_eq!(before.chat_frames, 1);
    assert_eq!(before.decided, 0);

    service.shutdown().await;
    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 0);
    assert_eq!(metrics.bindings, 0);
    assert_eq!(metrics.chat_active, 0, "停服后聊天资源回到基线");
    assert_eq!(metrics.chat_closed, 1, "停服也算结束一次会话");
    assert_eq!(metrics.chat_bindings, before.chat_bindings);
    assert_eq!(metrics.chat_frames, before.chat_frames);
    assert_eq!(metrics.decided, 0, "停服不产生裁决");
    assert!(
        beta.take_chat().contains(&ChatOutbound::Close {
            generation,
            reason: ChatReason::Ended,
        }),
        "停服尽力通知在绑队友"
    );
}

/// 第二条流由不可写转为可写时，房间层按 `chat_writable` 重试停在队首的帧。
#[tokio::test]
async fn chat_writable_retries_stalled_queue() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    handshake_all(
        &service,
        &alpha,
        &mut alpha_rx,
        &beta,
        &mut beta_rx,
        room,
        generation,
    )
    .await;

    // 对端写不出去：帧留在房间层队列，发送端只看到 queued。
    beta.chat_down.store(true, Ordering::Relaxed);
    for seq in 1..=3u32 {
        service.chat(
            &alpha,
            1,
            ChatInput::Record {
                generation,
                direction: Direction::I2r,
                seq,
                data: DATA.to_string(),
            },
        );
    }
    settle(&service, &alpha, &mut alpha_rx, room).await;
    let queued = alpha.take_chat();
    assert_eq!(queued.len(), 3, "每帧只回报 queued: {queued:?}");
    assert!(
        queued.iter().all(|frame| matches!(
            frame,
            ChatOutbound::Relay {
                status: RelayStatus::Queued,
                ..
            }
        )),
        "写不出去只回报 queued"
    );
    assert!(beta.take_chat().is_empty());
    assert_eq!(service.metrics().chat_frames, 0);

    // 恢复可写：一次回调把三帧连续交给第二条流，回执仍等写完回调。
    beta.chat_down.store(false, Ordering::Relaxed);
    service.chat_writable(beta.id);
    settle(&service, &beta, &mut beta_rx, room).await;
    assert_eq!(
        beta.take_chat(),
        (1..=3u32)
            .map(|seq| ChatOutbound::Forward(ChatForward::Record {
                generation,
                direction: Direction::I2r,
                seq,
                data: DATA.to_string(),
            }))
            .collect::<Vec<_>>(),
        "队首帧按序补齐"
    );
    assert!(alpha.take_chat().is_empty(), "交给写队列不等于写完");
    assert_eq!(service.metrics().chat_frames, 3);

    // 传输层逐帧回报整帧写完：每条记录才回一次 written。
    for seq in 1..=3u32 {
        service.chat_written(
            beta.id,
            ChatWritten::Record {
                generation,
                direction: Direction::I2r,
                seq,
            },
        );
        settle(&service, &beta, &mut beta_rx, room).await;
    }
    let relayed = alpha.take_chat();
    assert_eq!(relayed.len(), 3, "每条记录回一次 written: {relayed:?}");
    assert!(
        relayed.iter().all(|frame| matches!(
            frame,
            ChatOutbound::Relay {
                status: RelayStatus::Written,
                ..
            }
        )),
        "写完回调才回报 written"
    );
    assert_eq!(service.metrics().chat_frames, 3, "回执不重复计数");
    assert_eq!(service.metrics().decided, 0, "重试不进裁决");

    // 未绑定连接的回调直接忽略，不创建房间、不动计数。
    let before = service.metrics();
    service.chat_writable(Uuid::new_v4());
    service.chat_written(
        Uuid::new_v4(),
        ChatWritten::Record {
            generation,
            direction: Direction::I2r,
            seq: 1,
        },
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    let after = service.metrics();
    assert_eq!(after.rooms, before.rooms);
    assert_eq!(after.bindings, before.bindings);
    assert_eq!(after.chat_frames, before.chat_frames);
}

/// 当前绑定的协作流关闭即结束本代：队友恰好收一次同代 `close{ENDED}`，游戏连接不受影响。
#[tokio::test]
async fn chat_stream_closed_ends_generation_and_notifies_peer() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    let before = service.metrics();

    // 该座位自己的流已经封口：写 `close` 失败只丢弃，不递归收尾。
    alpha.chat_sealed.store(true, Ordering::Relaxed);
    service.chat_closed(alpha.id, 1);
    // 这一步的 `SyncState` 回执同时证明游戏连接照常可用。
    settle(&service, &beta, &mut beta_rx, room).await;
    assert!(alpha.take_chat().is_empty(), "已封口的端点不再收帧");
    assert_eq!(
        beta.take_chat(),
        vec![ChatOutbound::Close {
            generation,
            reason: ChatReason::Ended,
        }],
        "仍可写的队友恰好收一次同代 close"
    );
    let after = service.metrics();
    assert_eq!(after.chat_closed, before.chat_closed + 1, "本代只结束一次");
    assert_eq!(after.chat_active, 0, "旧代清零");
    assert_eq!(after.chat_frames, before.chat_frames, "中断不产生新转发");
    assert_eq!(after.decided, before.decided, "聊天中断不进裁决");

    // 换流后重新申请：分配更大的新代次，并在新流上重新握手。
    alpha.chat_sealed.store(false, Ordering::Relaxed);
    let next = bound_on(
        &service,
        &alpha,
        &mut alpha_rx,
        &beta,
        &mut beta_rx,
        room,
        2,
    )
    .await;
    assert!(
        next > generation,
        "新流分配更大的代次 {next} > {generation}"
    );
    service.chat(
        &alpha,
        2,
        ChatInput::Handshake {
            generation: next,
            direction: Direction::I2r,
            step: 1,
            data: DATA.to_string(),
        },
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert!(alpha.take_chat().is_empty(), "握手不回报 relay");
    assert_eq!(
        beta.take_chat(),
        vec![ChatOutbound::Forward(ChatForward::Handshake {
            generation: next,
            direction: Direction::I2r,
            step: 1,
            data: DATA.to_string(),
        })],
        "新代在新流上重新握手核验"
    );
}

/// 同一条流的重复通知与迟到的旧流通知都不结束新会话、不重复计数。
#[tokio::test]
async fn chat_stream_closed_ignores_stale_and_duplicate_notifications() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let first = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    service.chat_closed(alpha.id, 1);
    settle(&service, &beta, &mut beta_rx, room).await;
    assert_eq!(
        beta.take_chat(),
        vec![ChatOutbound::Close {
            generation: first,
            reason: ChatReason::Ended,
        }]
    );
    alpha.take_chat();

    // 同一条流再报一次：没有会话可结束，不回帧、不计数。
    let before = service.metrics();
    service.chat_closed(alpha.id, 1);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert!(
        alpha.take_chat().is_empty() && beta.take_chat().is_empty(),
        "重复通知不再发关闭帧"
    );
    assert_eq!(
        service.metrics().chat_closed,
        before.chat_closed,
        "重复通知不重复计数"
    );

    // 新流绑定更大的代次后，迟到的旧流通知不得动它。
    let second = bound_on(
        &service,
        &alpha,
        &mut alpha_rx,
        &beta,
        &mut beta_rx,
        room,
        2,
    )
    .await;
    assert!(second > first, "新流分配更大的代次 {second} > {first}");
    let before = service.metrics();
    service.chat_closed(alpha.id, 1);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert!(
        alpha.take_chat().is_empty() && beta.take_chat().is_empty(),
        "旧流通知被忽略"
    );
    let after = service.metrics();
    assert_eq!(after.chat_closed, before.chat_closed, "旧流通知不计数");
    assert_eq!(after.chat_active, 1, "新会话仍在绑定");
    assert_eq!(after.decided, before.decided, "旧流通知不进裁决");
}

/// 待定申请失去对应流时立即释放：不回帧、不计结束次数、不分配代次。
#[tokio::test]
async fn chat_stream_closed_releases_pending() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    service.chat(&alpha, 1, ChatInput::Open);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert_eq!(service.metrics().chat_active, 1, "单侧申请留下待定");

    service.chat_closed(alpha.id, 1);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert!(alpha.take_chat().is_empty(), "释放待定申请不回帧");
    assert_eq!(service.metrics().chat_active, 0, "待定申请已释放");
    assert_eq!(service.metrics().chat_closed, 0, "没有会话就不计结束");

    // 释放后对端单独申请只是新的等待，不与旧申请配对。
    service.chat(&beta, 2, ChatInput::Open);
    settle(&service, &beta, &mut beta_rx, room).await;
    assert!(
        alpha.take_chat().is_empty() && beta.take_chat().is_empty(),
        "只剩单侧申请"
    );
    assert_eq!(service.metrics().chat_active, 1, "对端申请成为新的待定");
    assert_eq!(service.metrics().chat_bindings, 0, "不分配代次");
}

/// 队友暂时写不出去时关闭通知留在队首，恢复可写后按序交付恰好一次。
#[tokio::test]
async fn chat_stream_closed_keeps_notice_under_backpressure() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;

    beta.chat_down.store(true, Ordering::Relaxed);
    service.chat_closed(alpha.id, 1);
    settle(&service, &beta, &mut beta_rx, room).await;
    assert!(beta.take_chat().is_empty(), "写不出去时关闭通知留在队首");

    beta.chat_down.store(false, Ordering::Relaxed);
    service.chat_writable(beta.id);
    settle(&service, &beta, &mut beta_rx, room).await;
    assert_eq!(
        beta.take_chat(),
        vec![ChatOutbound::Close {
            generation,
            reason: ChatReason::Ended,
        }],
        "恢复可写后按序交付一次"
    );
    service.chat_writable(beta.id);
    settle(&service, &beta, &mut beta_rx, room).await;
    assert!(beta.take_chat().is_empty(), "不再重复交付");
    assert_eq!(service.metrics().chat_closed, 1, "关闭只计一次");
}

/// A 的九项复验之一（资格）：实验开局的两端都只能拿到 `NOT_ELIGIBLE`。
#[tokio::test]
async fn chat_rejects_experiment_rooms() {
    for id in ["F-DUP", "F-FORGED"] {
        let state = fixture_named(id);
        let room = Uuid::parse_str(state.room_id.as_str()).expect("固定房号");
        let run = Uuid::parse_str(state.experiment_run_id.as_deref().expect("实验编号"))
            .expect("实验编号");
        let service = RoomService::spawn(config_with(state));

        let (alpha, mut alpha_rx) = mock();
        let id_alpha = Uuid::new_v4();
        service.test_submit(
            &alpha,
            cmd(
                id_alpha,
                None,
                None,
                None,
                join_run(Some(room), "甲", Some(run)),
            ),
        );
        assert_eq!(status(&reply(&mut alpha_rx, id_alpha).await), "applied");
        let (beta, mut beta_rx) = mock();
        let id_beta = Uuid::new_v4();
        service.test_submit(
            &beta,
            cmd(
                id_beta,
                None,
                None,
                None,
                join_run(Some(room), "乙", Some(run)),
            ),
        );
        assert_eq!(status(&reply(&mut beta_rx, id_beta).await), "applied");
        let _ = push(&mut alpha_rx, "joined").await;

        for (sink, rx, who) in [
            (&alpha, &mut alpha_rx, "座位 1"),
            (&beta, &mut beta_rx, "座位 2"),
        ] {
            service.chat(sink, 1, ChatInput::Open);
            settle(&service, sink, rx, room).await;
            assert_eq!(
                sink.take_chat(),
                vec![ChatOutbound::Reject {
                    reason: ChatReason::NotEligible,
                }],
                "{id} {who} 不在协作流范围内"
            );
        }
        let metrics = service.metrics();
        assert_eq!(metrics.chat_active, 0, "{id} 不留下待定申请");
        assert_eq!(metrics.chat_bindings, 0, "{id} 不分配代次");
    }
}

/// A 的九项复验之一（资格）：夹具直接驱动状态机时同样是两条拒绝、零绑定。
#[test]
fn chat_direct_fixtures_only_allow_normal_battle() {
    for id in ["F-DUP", "F-FORGED"] {
        let (mut chat, state) = chat_state(id);
        let out = open(&mut chat, &state, std::time::Instant::now());
        assert_eq!(count_reject(&out, ChatReason::NotEligible), 2, "{id}");
        assert_eq!(count_bound(&out), 0, "{id}");
        assert!(!chat.active(), "{id} 不留待定申请或绑定");
    }
}

/// A 的九项复验之一（阶段）：座位 2 不得发第一步，方向与角色必须同时对上。
#[test]
fn chat_direct_handshake_follows_seat_order() {
    let (mut chat, state, generation, now) = paired("F-NORMAL");
    let out = feed(
        &mut chat,
        &state,
        Role::Responder,
        step_of(generation, Role::Responder, 1),
        now,
    );
    assert_eq!(count_closed(&out, ChatReason::BadOrder), 2, "两端都关闭");
    assert_eq!(count_forward(&out), 0, "不转发错误阶段");
    assert!(!chat.active());
}

/// A 的九项复验之一（阶段）：第三步完成前不得转发记录。
#[test]
fn chat_direct_record_waits_for_handshake() {
    let (mut chat, state, generation, now) = paired("F-NORMAL");
    let out = feed(
        &mut chat,
        &state,
        Role::Initiator,
        seq_of(generation, Role::Initiator, 1),
        now,
    );
    assert_eq!(count_closed(&out, ChatReason::BadOrder), 2);
    assert_eq!(count_forward(&out), 0);
    assert!(!chat.active());
}

/// A 的九项复验之一（限速）：首条确认单独计，2～6 转发，7 才超限。
#[test]
fn chat_direct_confirmation_is_counted_separately() {
    let (mut chat, state, generation, now) = handshaked("F-NORMAL");
    let confirm = feed(
        &mut chat,
        &state,
        Role::Responder,
        seq_of(generation, Role::Responder, 1),
        now,
    );
    assert_eq!(count_forward(&confirm), 1, "对端确认先转发");
    for seq in 1..=6 {
        let out = feed(
            &mut chat,
            &state,
            Role::Initiator,
            seq_of(generation, Role::Initiator, seq),
            now,
        );
        assert_eq!(count_forward(&out), 1, "同一窗口内序号 {seq} 仍可转发");
    }
    let limited = feed(
        &mut chat,
        &state,
        Role::Initiator,
        seq_of(generation, Role::Initiator, 7),
        now,
    );
    assert_eq!(
        count_closed(&limited, ChatReason::Limit),
        2,
        "序号 7 才超限"
    );
    assert_eq!(count_forward(&limited), 0);
}

/// A 的九项复验之一（限速对照）：确认已满 1000 ms 时窗口同样从记录重新起算。
#[test]
fn chat_direct_aged_confirmation_keeps_window() {
    let (mut chat, state, generation, now) = handshaked("F-NORMAL");
    let confirm = feed(
        &mut chat,
        &state,
        Role::Responder,
        seq_of(generation, Role::Responder, 1),
        now,
    );
    assert_eq!(count_forward(&confirm), 1);
    let later = now + Duration::from_millis(1000);
    for seq in 1..=6 {
        let out = feed(
            &mut chat,
            &state,
            Role::Initiator,
            seq_of(generation, Role::Initiator, seq),
            later,
        );
        assert_eq!(count_forward(&out), 1, "序号 {seq} 在移出窗口后仍可转发");
    }
    let limited = feed(
        &mut chat,
        &state,
        Role::Initiator,
        seq_of(generation, Role::Initiator, 7),
        later,
    );
    assert_eq!(count_closed(&limited, ChatReason::Limit), 2);
}

/// A 的九项复验之一（清理）：上一代的 `close` 不得作废新申请。
#[test]
fn chat_direct_stale_close_keeps_new_request() {
    let (mut chat, state, generation, now) = paired("F-NORMAL");
    let stale = ChatInput::Close {
        generation,
        reason: ChatReason::Cancelled,
    };
    let _ = feed(&mut chat, &state, Role::Initiator, stale.clone(), now);
    assert!(!chat.active(), "当前会话按代次正常结束");

    let _ = feed(&mut chat, &state, Role::Initiator, ChatInput::Open, now);
    let token = chat.pending_token().expect("新申请");
    let _ = feed(&mut chat, &state, Role::Initiator, stale, now);
    assert_eq!(chat.pending_token(), Some(token), "旧代关闭不影响新申请");

    let out = feed(&mut chat, &state, Role::Responder, ChatInput::Open, now);
    assert_eq!(
        out,
        vec![
            ChatOutbound::Bound {
                generation: generation + 1,
                role: Role::Initiator,
            },
            ChatOutbound::Bound {
                generation: generation + 1,
                role: Role::Responder,
            },
        ],
        "新申请仍能绑定下一代"
    );
}

/// A 的九项复验之一（清理）：对端离开同样撤销待定申请与期限任务。
#[test]
fn chat_direct_member_change_clears_pending() {
    let (mut chat, state) = chat_state("F-NORMAL");
    let now = std::time::Instant::now();
    let _ = feed(&mut chat, &state, Role::Initiator, ChatInput::Open, now);
    assert!(chat.pending_token().is_some(), "先有待定申请");
    let step = chat.leave(Role::Responder, &mut |_, _| ChatSend::Queued);
    assert!(!chat.active(), "成员变更即撤销申请");
    assert!(step.deadline.is_none(), "期限任务随申请一并撤销");
}

/// 序号上界：`u32::MAX` 是最后一条可转发记录，之后只要求重新申请核验，不回绕。
#[test]
fn chat_direct_seq_max_is_last_record() {
    let (mut chat, state, generation, now) = handshaked("F-NORMAL");
    chat.set_next_seq(Role::Initiator, u32::MAX);

    let last = feed(
        &mut chat,
        &state,
        Role::Initiator,
        seq_of(generation, Role::Initiator, u32::MAX),
        now,
    );
    assert_eq!(count_forward(&last), 1, "最后一条仍然转发");
    assert_eq!(
        count_closed(&last, ChatReason::Limit),
        0,
        "不在最后一条上关闭"
    );

    let exhausted = feed(
        &mut chat,
        &state,
        Role::Initiator,
        seq_of(generation, Role::Initiator, u32::MAX),
        now,
    );
    assert_eq!(count_forward(&exhausted), 0, "用尽后的重复不转发");
    assert_eq!(
        count_closed(&exhausted, ChatReason::Limit),
        0,
        "先不关闭，等写完通知"
    );
    assert!(chat.active(), "未收到写完通知前会话仍在");

    // 最后一条写完：只回一次 written，随后两端各收 close{LIMIT} 结束本代。
    let done = written(
        &mut chat,
        ChatWritten::Record {
            generation,
            direction: Direction::I2r,
            seq: u32::MAX,
        },
    );
    assert_eq!(
        done.iter()
            .filter(|frame| matches!(frame, ChatOutbound::Relay { .. }))
            .count(),
        1,
        "最后一条只回报一次 written"
    );
    assert_eq!(
        count_closed(&done, ChatReason::Limit),
        2,
        "写完通知后两端各收一次 close"
    );
    assert!(!chat.active(), "用完即结束本代");

    // 结束后再来记录：静默丢弃，不重启会话、不产生新帧。
    let after = feed(
        &mut chat,
        &state,
        Role::Initiator,
        seq_of(generation, Role::Initiator, 1),
        now,
    );
    assert!(after.is_empty(), "结束后的记录不产生任何输出");
    assert!(!chat.active(), "不回绕、不重新绑定");
}

/// 容量口径：房间待发与传输已收、等写完的帧合计占用，同一帧只计一次。
#[test]
fn chat_direct_capacity_counts_queue_and_inflight_once() {
    let mut chat = Chat::new(ChatLimits {
        rate: 64,
        ..ChatLimits::default()
    });
    let state = fixture_named("F-NORMAL");
    let now = std::time::Instant::now();
    let _ = open(&mut chat, &state, now);
    let generation = 1;
    for (role, step) in [
        (Role::Initiator, 1),
        (Role::Responder, 2),
        (Role::Initiator, 3),
    ] {
        let out = feed(
            &mut chat,
            &state,
            role,
            step_of(generation, role, step),
            now,
        );
        assert_eq!(count_forward(&out), 1, "第 {step} 步应转发");
        let _ = written(
            &mut chat,
            ChatWritten::Handshake {
                generation,
                direction: role.direction(),
                step,
            },
        );
    }

    // 16 帧全部挪到 inflight：第 17 帧按合计口径拒绝，而不是再给 16 帧。
    for seq in 1..=16u32 {
        let out = feed(
            &mut chat,
            &state,
            Role::Initiator,
            seq_of(generation, Role::Initiator, seq),
            now,
        );
        assert_eq!(count_forward(&out), 1, "序号 {seq} 在容量内");
    }
    let over = feed(
        &mut chat,
        &state,
        Role::Initiator,
        seq_of(generation, Role::Initiator, 17),
        now,
    );
    assert_eq!(count_closed(&over, ChatReason::Limit), 2, "合计满即关闭");

    // 换一场：先写出再回执，回执释放的是同一帧，不额外占额度。
    let mut chat = Chat::new(ChatLimits {
        rate: 64,
        ..ChatLimits::default()
    });
    let _ = open(&mut chat, &state, now);
    for (role, step) in [
        (Role::Initiator, 1),
        (Role::Responder, 2),
        (Role::Initiator, 3),
    ] {
        let _ = feed(
            &mut chat,
            &state,
            role,
            step_of(generation, role, step),
            now,
        );
        let _ = written(
            &mut chat,
            ChatWritten::Handshake {
                generation,
                direction: role.direction(),
                step,
            },
        );
    }
    for seq in 1..=16u32 {
        let _ = feed(
            &mut chat,
            &state,
            Role::Initiator,
            seq_of(generation, Role::Initiator, seq),
            now,
        );
    }
    let done = written(
        &mut chat,
        ChatWritten::Record {
            generation,
            direction: Direction::I2r,
            seq: 1,
        },
    );
    assert_eq!(done.len(), 1, "写完回报一次");
    let next = feed(
        &mut chat,
        &state,
        Role::Initiator,
        seq_of(generation, Role::Initiator, 17),
        now,
    );
    assert_eq!(count_forward(&next), 1, "回执腾出的额度可以继续写");
}

/// 写完回调只认当前代次、方向与队首序号：旧流或乱序回调不能影响新会话。
#[test]
fn chat_direct_written_ignores_stale_and_mismatched() {
    let (mut chat, state, generation, now) = handshaked("F-NORMAL");
    let _ = feed(
        &mut chat,
        &state,
        Role::Initiator,
        seq_of(generation, Role::Initiator, 1),
        now,
    );

    for stale in [
        ChatWritten::Record {
            generation: generation + 1,
            direction: Direction::I2r,
            seq: 1,
        },
        ChatWritten::Record {
            generation,
            direction: Direction::R2i,
            seq: 1,
        },
        ChatWritten::Record {
            generation,
            direction: Direction::I2r,
            seq: 2,
        },
        ChatWritten::Handshake {
            generation,
            direction: Direction::I2r,
            step: 1,
        },
    ] {
        assert!(
            written(&mut chat, stale).is_empty(),
            "旧代、反向、错号与已完成的回调都不回报: {stale:?}"
        );
    }

    let out = written(
        &mut chat,
        ChatWritten::Record {
            generation,
            direction: Direction::I2r,
            seq: 1,
        },
    );
    assert_eq!(
        out,
        vec![ChatOutbound::Relay {
            generation,
            direction: Direction::I2r,
            seq: 1,
            status: RelayStatus::Written,
        }],
        "只有匹配队首的记录写完整才回报 written"
    );
}

/// 控制帧同样受回压：写满时留在座位队列，可写后补投恰好一次。
#[test]
fn chat_direct_receipts_survive_backpressure() {
    let (mut chat, state, generation, now) = handshaked("F-NORMAL");
    let queued_receipt = ChatOutbound::Relay {
        generation,
        direction: Direction::I2r,
        seq: 1,
        status: RelayStatus::Queued,
    };
    let mut delivered = Vec::new();
    chat.submit(
        &state,
        Role::Initiator,
        seq_of(generation, Role::Initiator, 1),
        now,
        &mut |_, frame| {
            if frame == queued_receipt {
                return ChatSend::Full;
            }
            delivered.push(frame);
            ChatSend::Queued
        },
    );
    assert_eq!(count_forward(&delivered), 1, "回执写不出去不影响转发");
    assert!(!delivered.contains(&queued_receipt), "写满的回执留在队列");

    let mut retried = Vec::new();
    chat.resume(&mut |_, frame| {
        retried.push(frame);
        ChatSend::Queued
    });
    chat.resume(&mut |_, frame| {
        retried.push(frame);
        ChatSend::Queued
    });
    assert_eq!(retried, vec![queued_receipt.clone()], "回执只补投一次");

    let written_receipt = ChatOutbound::Relay {
        generation,
        direction: Direction::I2r,
        seq: 1,
        status: RelayStatus::Written,
    };
    chat.written(
        ChatWritten::Record {
            generation,
            direction: Direction::I2r,
            seq: 1,
        },
        &mut |_, frame| {
            assert_eq!(frame, written_receipt);
            ChatSend::Full
        },
    );
    let mut written = Vec::new();
    chat.resume(&mut |_, frame| {
        written.push(frame);
        ChatSend::Queued
    });
    chat.resume(&mut |_, frame| {
        written.push(frame);
        ChatSend::Queued
    });
    assert_eq!(written, vec![written_receipt], "写完回执也只补投一次");
}

/// 旧流封口（`Closed`）时该帧丢弃：本代随即结束，可写事件不重投、不发虚假 `written`。
#[test]
fn chat_direct_closed_drops_frame_without_replay() {
    let (mut chat, state, generation, now) = handshaked("F-NORMAL");
    let mut delivered = Vec::new();
    chat.submit(
        &state,
        Role::Initiator,
        seq_of(generation, Role::Initiator, 1),
        now,
        &mut |_, frame| {
            if matches!(frame, ChatOutbound::Forward(_)) {
                return ChatSend::Closed;
            }
            delivered.push(frame);
            ChatSend::Queued
        },
    );
    assert_eq!(count_forward(&delivered), 0, "封口的流不再重试转发");
    assert_eq!(
        delivered,
        vec![
            ChatOutbound::Relay {
                generation,
                direction: Direction::I2r,
                seq: 1,
                status: RelayStatus::Queued,
            },
            ChatOutbound::Close {
                generation,
                reason: ChatReason::Ended,
            },
            ChatOutbound::Close {
                generation,
                reason: ChatReason::Ended,
            },
        ],
        "只回报一次 queued，随后两端各一次 close{{ENDED}}"
    );
    assert!(!chat.active(), "对端流封口即结束本代");

    let mut retried = Vec::new();
    chat.resume(&mut |_, frame| {
        retried.push(frame);
        ChatSend::Queued
    });
    chat.resume(&mut |_, frame| {
        retried.push(frame);
        ChatSend::Queued
    });
    assert_eq!(count_forward(&retried), 0, "`Closed` 之后不得重投");
    assert!(retried.is_empty(), "本代结束后没有可补投的帧");
    assert!(
        written(
            &mut chat,
            ChatWritten::Record {
                generation,
                direction: Direction::I2r,
                seq: 1,
            },
        )
        .is_empty(),
        "本代结束后不再回报 written"
    );
}
