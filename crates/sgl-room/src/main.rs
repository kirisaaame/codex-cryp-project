//! 房间服务启动入口。
//!
//! 仅使用本地配置：端口、证书目录、固定开局与实验场景/编号。客户端不能选择场景或固定开局。
//!
//! 启动信号分三层：`room_config` 只说明配置，`room_init` 报告预置房间数，
//! `room_ready` 在端点绑定成功后发布；绑定失败时进程非零退出，不打印 `room_ready`。

use anyhow::{Context, Result, bail};
use serde_json::Value;
use sgl_domain::GameState;
use sgl_protocol::Uuid;
use sgl_room::{RoomConfig, RoomService};
use sgl_transport::Server;
use std::path::PathBuf;
use std::time::Duration;

mod lan_child;

fn main() -> Result<()> {
    if matches!(
        std::env::args().nth(1).as_deref(),
        Some("--lan-chat" | "--lan-chat-test")
    ) {
        return lan_child::run().map_err(|_| anyhow::anyhow!("LAN child stopped"));
    }
    // S6 can opt into the private timing pipe without enabling isolation,
    // changing the ordinary runtime or polling for early cancellation.
    let start = std::time::Instant::now();
    let isolated = std::env::var_os("SGL_QUIC_ISOLATION").is_some();
    let observed = isolated || std::env::var("SGL_S6_STARTUP_TRACE").as_deref() == Ok("1");
    let phase = |name: &str| {
        if observed {
            eprintln!("room_phase={name} {}", start.elapsed().as_millis());
        }
    };
    // Bracket the first stderr write. The supervisor may already have read
    // the line before this thread resumes. Never use wall time for deadlines.
    if observed {
        let clock = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        let before = clock();
        phase("entered");
        let after = clock();
        if let Ok(origin) = std::env::var("SGL_SPAWN_MS")
            && let Ok(origin) = origin.parse::<u128>()
            && let (Ok(before), Ok(after)) = (before, after)
            && let Some(before) = before.as_millis().checked_sub(origin)
            && let Some(after) = after.as_millis().checked_sub(origin)
        {
            eprintln!("room_entry_write={before} {after}");
        }
    }
    // On Windows the console listener can subscribe synchronously. A PID
    // cancellation can then be queued while Tokio and the fixture load.
    #[cfg(windows)]
    let mut interrupts = {
        let listener = tokio::signal::windows::ctrl_c()?;
        phase("signal_ready");
        listener
    };
    // Each isolated room is a separate process. Drive the actor and QUIC
    // tasks on this thread instead of starting a worker pool before serving.
    let mut runtime = if isolated {
        tokio::runtime::Builder::new_current_thread()
    } else {
        tokio::runtime::Builder::new_multi_thread()
    };
    runtime.enable_all();
    phase("runtime_build_start");
    let runtime = runtime.build()?;
    phase("runtime_ready");
    runtime.block_on(async {
        #[cfg(unix)]
        let mut interrupts = {
            let listener =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
            phase("signal_ready");
            listener
        };
        serve(std::env::args().skip(1), phase, isolated, interrupts.recv()).await
    })
}

fn start(
    mut args: impl Iterator<Item = String>,
    service: &mut Option<RoomService>,
    mut check: impl FnMut(&'static str, Option<u16>) -> Result<()>,
) -> Result<(Server, &'static str, String)> {
    check("config_start", None)?;
    let mut port = 4433_u16;
    let mut certs = PathBuf::from("local-data/certs/quic");
    let mut scenario: Option<&'static str> = None;
    let mut experiment_run: Option<Uuid> = None;
    let mut fixture: Option<PathBuf> = None;
    while let Some(flag) = args.next() {
        let value = args
            .next()
            .with_context(|| format!("{flag} 需要一个取值"))?;
        match flag.as_str() {
            "--port" => port = value.parse().context("--port")?,
            "--certs" => certs = value.into(),
            "--scenario" => {
                scenario = Some(match value.as_str() {
                    "duplicate_request" => "duplicate_request",
                    "forged_value" => "forged_value",
                    other => bail!("未知实验场景 {other}"),
                })
            }
            "--experiment-run" => {
                experiment_run = Some(Uuid::parse_str(&value).context("--experiment-run")?)
            }
            "--fixture" => fixture = Some(value.into()),
            other => bail!("未知参数 {other}"),
        }
    }

    // 普通对局不带场景与编号；业务实验必须成对给出，客户端无法在加入时改写。
    let mut config = match (scenario, experiment_run) {
        (None, None) => RoomConfig::default(),
        (Some(name), Some(run)) => RoomConfig::default().experiment(name, run),
        _ => bail!("--scenario 与 --experiment-run 需要同时给出"),
    };
    // 固定开局随配置由启动器加载；文件里的场景与编号必须与本轮声明一致，否则不绑定、不占座。
    let fixture_id = match fixture {
        None => "none".to_string(),
        Some(path) => {
            check("fixture_start", None)?;
            let text = std::fs::read_to_string(&path)
                .with_context(|| format!("读取固定开局 {}", path.display()))?;
            check("fixture_read", None)?;
            let document: Value = serde_json::from_str(&text)
                .with_context(|| format!("解析固定开局 {}", path.display()))?;
            let state: GameState = serde_json::from_value(
                document
                    .get("state")
                    .cloned()
                    .unwrap_or_else(|| document.clone()),
            )
            .with_context(|| format!("固定开局缺少状态 {}", path.display()))?;
            let file_run = state
                .experiment_run_id
                .as_deref()
                .map(Uuid::parse_str)
                .transpose()
                .context("固定开局 experiment_run_id")?;
            // 房号是预置房间的唯一身份，必须在启动前校验：非法时给出可读配置错误并非零退出，
            // 不进入房间、不打印初始计数与就绪，也不绑定端点。
            Uuid::parse_str(&state.room_id)
                .with_context(|| format!("固定开局房号无效：{}", state.room_id))?;
            let declared = scenario.unwrap_or("normal");
            if state.scenario != declared || file_run != experiment_run {
                let file_run = file_run.map_or_else(|| "none".to_string(), |id| id.to_string());
                bail!(
                    "固定开局必须与本轮场景和编号一致：文件为 {} / {}",
                    state.scenario,
                    file_run
                );
            }
            config = config.fixed(state);
            document
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("inline")
                .to_string()
        }
    };
    check("config_ready", None)?;
    let run = config
        .experiment_run_id
        .map_or_else(|| "none".to_string(), |id| id.to_string());
    let scenario = config.scenario;
    println!("event=room_config scenario={scenario} experiment_run={run} fixture={fixture_id}");

    #[cfg(feature = "s9-timing")]
    let room = RoomService::spawn_local(config);
    #[cfg(not(feature = "s9-timing"))]
    let room = RoomService::spawn(config);
    *service = Some(room);
    check("bind_start", None)?;
    let server = Server::bind_observed(port, &certs, Duration::from_secs(30), &mut check)?;
    check("bound", None)?;
    Ok((server, scenario, run))
}

async fn serve(
    args: impl Iterator<Item = String>,
    phase: impl Fn(&str),
    isolated: bool,
    interrupt: impl Future<Output = Option<()>>,
) -> Result<()> {
    let mut interrupt = std::pin::pin!(interrupt);
    let mut service = None;
    let mut received = None;
    let result = start(args, &mut service, |name, port| {
        if isolated && let Some(port) = port {
            eprintln!("room_udp_port={port}");
        }
        phase(name);
        if isolated {
            // Sample the same pinned listener between synchronous operations.
            // A pending listener is polled again by the service with its real
            // waker. A blocking system call itself cannot be preempted here.
            let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
            if let std::task::Poll::Ready(signal) = interrupt.as_mut().poll(&mut cx) {
                received = Some(signal);
                bail!("startup interrupted");
            }
        }
        Ok(())
    });
    if let Some(signal) = received {
        phase("startup_stopping");
        shutdown_on_signal(service.as_ref(), signal, phase).await?;
        println!("event=stopped");
        return Ok(());
    }
    let (server, scenario, run) = result?;
    let service = service.context("房间服务未启动")?;
    // 端点绑定成功后才发布对外就绪；本次端口与场景编号随行，便于和传输 event=ready 对齐。
    println!(
        "event=room_ready port={} scenario={scenario} experiment_run={run}",
        server.port()
    );
    // 关房必须早于传输关闭端点：此时在房连接仍可写，RoomClosed(server_shutdown) 才能发出。
    let stop = async { shutdown_on_signal(Some(&service), interrupt.await, phase).await };
    let result = server.serve(service.clone(), stop).await;
    // serve 异常返回时 stop 未触发，这里兜底；正常路径第二次调用返回 None，不会再打一组。
    service.shutdown().await;
    result
}

async fn shutdown_on_signal(
    service: Option<&RoomService>,
    signal: Option<()>,
    phase: impl FnOnce(&str),
) -> Result<()> {
    phase(if signal.is_some() {
        "interrupted"
    } else {
        "signal_closed"
    });
    if let Some(service) = service {
        service.shutdown().await.context("房间服务未完成清理")?;
    }
    signal.context("中断信号通道已关闭")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn queued_stop_precedes_configuration_and_needs_no_actor() {
        let phases = std::cell::RefCell::new(Vec::new());
        serve(
            std::iter::once_with(|| panic!("cancelled startup read arguments")),
            |name| phases.borrow_mut().push(name.to_owned()),
            true,
            std::future::ready(Some(())),
        )
        .await
        .unwrap();
        assert_eq!(
            *phases.borrow(),
            ["config_start", "startup_stopping", "interrupted"]
        );
    }

    #[tokio::test]
    async fn stop_after_actor_creation_skips_bind_and_waits_for_shutdown() {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let stop = std::cell::Cell::new(Some(tx));
        let phases = std::cell::RefCell::new(Vec::new());
        serve(
            ["--certs", "missing"].into_iter().map(String::from),
            |name| {
                phases.borrow_mut().push(name.to_owned());
                if name == "bind_start" {
                    stop.take().unwrap().send(()).unwrap();
                }
            },
            true,
            async { rx.await.ok() },
        )
        .await
        .unwrap();
        assert_eq!(
            *phases.borrow(),
            [
                "config_start",
                "config_ready",
                "bind_start",
                "startup_stopping",
                "interrupted"
            ]
        );
    }

    #[tokio::test]
    async fn signal_channel_closure_shuts_down_before_reporting_error() {
        let service = RoomService::spawn(RoomConfig::default());
        let error = shutdown_on_signal(Some(&service), None, |name| {
            assert_eq!(name, "signal_closed")
        })
        .await
        .unwrap_err();
        assert_eq!(error.to_string(), "中断信号通道已关闭");
        assert!(service.shutdown().await.is_none());
    }
}
