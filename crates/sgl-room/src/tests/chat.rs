//! 协作流房间层用例：成员资格、双端同意、代次与座位绑定、转发资格、限流与回收。
//!
//! 聊天事件与游戏事件走同一个 actor 队列，因此每条用例都用一次 `SyncState` 回执
//! 确认聊天事件已经处理完，再核对写出的帧，不依赖睡眠时长。

use super::*;
use crate::chat::{
    ChatForward, ChatInput, ChatLimits, ChatOutbound, ChatReason, Direction, RelayStatus, Role,
};

/// 4 字节占位数据，只用来验证外层编码形状，不是任何密码库的测试向量。
const DATA: &str = "AQIDBA==";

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
    service.chat(alpha, ChatInput::Open);
    settle(service, alpha, alpha_rx, room).await;
    assert!(alpha.take_chat().is_empty(), "单侧申请不产生任何帧");
    service.chat(beta, ChatInput::Open);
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

    service.chat(&alpha, ChatInput::Open);
    assert_eq!(
        service.metrics().enqueued,
        before.enqueued,
        "聊天帧不进游戏命令计数"
    );
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert!(alpha.take_chat().is_empty(), "先申请的这端不收到任何帧");
    assert!(beta.take_chat().is_empty(), "另一端的聊天视图不受影响");
    assert_eq!(service.metrics().chat_active, 1, "等待同意也算占用资源");

    service.chat(&beta, ChatInput::Open);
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
    service.chat(&host, ChatInput::Open);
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
    service.chat(&human, ChatInput::Open);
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
    service.chat(&alpha, ChatInput::Open);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    service.chat(&alpha, ChatInput::Open);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert_eq!(
        alpha.take_chat(),
        vec![ChatOutbound::Reject {
            reason: ChatReason::AlreadyOpen,
        }]
    );
    service.chat(&beta, ChatInput::Open);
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

/// 单步握手：对端原样收到这一步，发送端不回报 relay。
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

    // 记录：发送端先看到 queued、写出后看到 written，对端拿到同一条不透明数据。
    service.chat(
        &alpha,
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
        vec![
            ChatOutbound::Relay {
                generation,
                direction: Direction::I2r,
                seq: 1,
                status: RelayStatus::Queued,
            },
            ChatOutbound::Relay {
                generation,
                direction: Direction::I2r,
                seq: 1,
                status: RelayStatus::Written,
            },
        ]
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

    service.chat(
        &beta,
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

    let record = ChatInput::Record {
        generation,
        direction: Direction::I2r,
        seq: 1,
        data: DATA.to_string(),
    };
    service.chat(&alpha, record.clone());
    settle(&service, &alpha, &mut alpha_rx, room).await;
    let _ = alpha.take_chat();
    let _ = beta.take_chat();

    // 重复投递：不转发、不回报、不关闭。
    service.chat(&alpha, record);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert!(alpha.take_chat().is_empty(), "重复记录不占序号");
    assert!(beta.take_chat().is_empty(), "重复记录不展示");
    assert_eq!(service.metrics().chat_active, 1, "重复记录不关闭会话");

    // 缺号：关闭本次聊天并要求重新核验。
    service.chat(
        &alpha,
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
        ChatInput::Record {
            generation,
            direction: Direction::I2r,
            seq: 2,
            data: DATA.to_string(),
        },
    );
    service.chat(
        &alpha,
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
    // 限速：每发送端滚动 1 秒内 5 条，第 6 条关闭。
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    for seq in 1..=5u32 {
        service.chat(
            &alpha,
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
    let _ = beta.take_chat();
    service.chat(
        &alpha,
        ChatInput::Record {
            generation,
            direction: Direction::I2r,
            seq: 6,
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
        "第 6 条不转发，直接关闭"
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
    beta.chat_down.store(true, Ordering::Relaxed);
    for seq in 1..=16u32 {
        service.chat(
            &alpha,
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

    service.chat(&alpha, ChatInput::Open);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    service.chat(&alpha, ChatInput::Cancel);
    settle(&service, &alpha, &mut alpha_rx, room).await;
    assert_eq!(service.metrics().chat_active, 0, "取消后申请不再占用资源");
    assert!(alpha.take_chat().is_empty(), "取消不需要回帧");
    assert!(beta.take_chat().is_empty());

    // 取消后对方单独申请仍然只是等待，不会直接绑定。
    service.chat(&beta, ChatInput::Open);
    settle(&service, &beta, &mut beta_rx, room).await;
    assert!(beta.take_chat().is_empty(), "单侧申请不绑定");
    assert_eq!(service.metrics().chat_bindings, 0);
    service.chat(&beta, ChatInput::Cancel);
    settle(&service, &beta, &mut beta_rx, room).await;

    // 取消与分配交错：以取消为准，两端都要清理。
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    service.chat(&alpha, ChatInput::Cancel);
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

    service.chat(&alpha, ChatInput::Open);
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
    service.chat(&alpha, ChatInput::Open);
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

    // 另一房间用同一代次号发记录：没有绑定，一律丢弃，不影响本房间会话。
    service.chat(
        &second,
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
    service.chat(&ghost, ChatInput::Open);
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

#[tokio::test]
async fn chat_counters_stay_separate_and_return_to_baseline() {
    let service = RoomService::spawn(chat_config(Duration::from_secs(30)));
    let (alpha, mut alpha_rx, beta, mut beta_rx, room) = seated(&service).await;
    let generation = bound(&service, &alpha, &mut alpha_rx, &beta, &mut beta_rx, room).await;
    service.chat(
        &alpha,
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
