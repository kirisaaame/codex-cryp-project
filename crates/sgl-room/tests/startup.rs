//! 启动信号的进程级验证：配置、初始计数与对外就绪分开，
//! 固定开局编号/房号非法或绑定失败时不得发布端点。

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::mpsc;
use std::time::Duration;

const RUN: &str = "d0000000-0000-4000-8000-000000000001";

fn sgl_room(args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_sgl-room"));
    command.args(args);
    command
}

fn run_to_exit(args: &[&str]) -> Output {
    sgl_room(args).output().expect("启动 sgl-room")
}

fn stdout_of(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn absent_certs() -> PathBuf {
    std::env::temp_dir().join(format!("sgl-room-missing-certs-{}", std::process::id()))
}

#[test]
fn timing_requires_explicit_local_opt_in_and_feature() {
    // Fail at bind after the actor starts. No port, local trust or shared env mutation required.
    let certs = absent_certs();
    let fixture = fixture("F-NORMAL.json");
    for (flag, fixed) in [
        (None, false),
        (Some("0"), false),
        (Some("1"), true),
        (Some("1"), false),
    ] {
        let mut cmd = sgl_room(&["--certs", certs.to_str().unwrap()]);
        cmd.env_remove("SGL_S9_TIMING")
            .env_remove("SGL_QUIC_ISOLATION");
        if let Some(value) = flag {
            cmd.env("SGL_S9_TIMING", value);
        }
        if fixed {
            cmd.args(["--fixture", &fixture]);
        }
        let output = cmd.output().unwrap();
        let stdout = stdout_of(&output);
        assert!(!output.status.success() && stdout.contains("event=room_init "));
        let lines: Vec<_> = stdout
            .lines()
            .filter(|line| line.starts_with("event=s9_"))
            .collect();
        if cfg!(feature = "s9-timing") && flag == Some("1") && !fixed {
            assert_eq!(lines, ["event=s9_timing version=1"]);
        } else {
            assert!(lines.is_empty());
        }
    }
}

fn certs() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../local-data/certs/quic")
}

fn fixture(name: &str) -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures")
        .join(name)
        .to_string_lossy()
        .into_owned()
}

/// 启动二进制并读到 `room_ready` 为止，然后结束进程。返回已打印的行。
fn lines_until_ready(args: &[&str]) -> Vec<String> {
    let mut child = sgl_room(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("启动 sgl-room");
    let stdout = child.stdout.take().expect("stdout 管道");
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    let mut lines = Vec::new();
    while let Ok(line) = rx.recv_timeout(Duration::from_secs(20)) {
        let ready = line.starts_with("event=room_ready");
        lines.push(line);
        if ready {
            break;
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    lines
}

#[test]
fn invalid_fixture_room_id_is_rejected_before_startup() {
    let dir = std::env::temp_dir().join(format!("sgl-room-invalid-room-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("创建临时目录");
    let path = dir.join("F-NORMAL-invalid-room.json");
    let text = std::fs::read_to_string(fixture("F-NORMAL.json")).expect("读取固定开局");
    let mut document: serde_json::Value = serde_json::from_str(&text).expect("解析固定开局");
    // 保留原文件，只改临时副本的房号。
    document["state"]["room_id"] = serde_json::Value::String("invalid".to_string());
    std::fs::write(
        &path,
        serde_json::to_string_pretty(&document).expect("写回固定开局"),
    )
    .expect("写入临时固定开局");

    let certs = absent_certs();
    let output = run_to_exit(&[
        "--port",
        "0",
        "--certs",
        certs.to_str().expect("证书路径"),
        "--fixture",
        path.to_str().expect("固定开局路径"),
    ]);
    let _ = std::fs::remove_file(&path);

    assert_eq!(output.status.code(), Some(1), "配置错误必须以 1 退出");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("固定开局房号无效"),
        "缺少可读配置错误: {stderr}"
    );
    assert!(!stderr.contains("panicked"), "配置错误不得 panic: {stderr}");
    let stdout = stdout_of(&output);
    assert!(
        !stdout.contains("event=room_init"),
        "非法房号不得进入房间: {stdout}"
    );
    assert!(
        !stdout.contains("event=room_ready"),
        "非法房号不得发布端点: {stdout}"
    );
    assert!(
        !stdout.contains("event=ready"),
        "非法房号不得出现传输就绪: {stdout}"
    );
}

#[test]
fn failed_bind_publishes_no_endpoint() {
    let certs = absent_certs();
    let output = run_to_exit(&["--port", "0", "--certs", certs.to_str().expect("证书路径")]);
    assert!(!output.status.success(), "证书目录缺失时必须非零退出");
    let stdout = stdout_of(&output);
    assert!(
        stdout.contains("event=room_config scenario=normal experiment_run=none fixture=none"),
        "缺少配置行: {stdout}"
    );
    assert!(
        stdout.contains("event=room_init rooms=0"),
        "缺少初始计数行: {stdout}"
    );
    assert!(
        !stdout.contains("event=room_ready"),
        "启动失败不得发布端点: {stdout}"
    );
    assert!(
        !stdout.contains("event=ready"),
        "启动失败不得出现传输就绪: {stdout}"
    );
}

#[test]
fn fixture_identity_must_match_launcher() {
    let certs = absent_certs();
    let certs = certs.to_str().expect("证书路径");
    let dup = fixture("F-DUP.json");
    let rejected = [
        // 场景不符
        vec![
            "--port",
            "0",
            "--certs",
            certs,
            "--fixture",
            dup.as_str(),
            "--scenario",
            "forged_value",
            "--experiment-run",
            RUN,
        ],
        // 编号不符
        vec![
            "--port",
            "0",
            "--certs",
            certs,
            "--fixture",
            dup.as_str(),
            "--scenario",
            "duplicate_request",
            "--experiment-run",
            "d0000000-0000-4000-8000-000000000002",
        ],
        // 未声明本轮场景与编号
        vec!["--port", "0", "--certs", certs, "--fixture", dup.as_str()],
    ];
    for args in rejected {
        let output = run_to_exit(&args);
        assert!(!output.status.success(), "固定开局不符时必须拒绝: {args:?}");
        let stdout = stdout_of(&output);
        assert!(
            !stdout.contains("event=room_init") && !stdout.contains("event=room_ready"),
            "拒绝的固定开局不得进入房间或发布端点: {stdout}"
        );
    }
}

#[test]
fn ready_reports_bound_port_and_round_identity() {
    let certs = certs();
    if !certs.join("ca.pem").exists() {
        eprintln!("跳过：先运行 npm run quic:certs");
        return;
    }
    let certs = certs.to_str().expect("证书路径");
    let dup = fixture("F-DUP.json");
    let lines = lines_until_ready(&[
        "--port",
        "0",
        "--certs",
        certs,
        "--fixture",
        &dup,
        "--scenario",
        "duplicate_request",
        "--experiment-run",
        RUN,
    ]);
    let init = lines
        .iter()
        .position(|line| line.starts_with("event=room_init"))
        .unwrap_or_else(|| panic!("缺少初始计数行: {lines:?}"));
    let ready = lines
        .iter()
        .position(|line| line.starts_with("event=room_ready"))
        .unwrap_or_else(|| panic!("缺少对外就绪行: {lines:?}"));
    assert!(init < ready, "初始计数必须先于对外就绪: {lines:?}");
    assert_eq!(lines[init], "event=room_init rooms=1");
    assert!(
        lines.iter().any(|line| line
            == "event=room_config scenario=duplicate_request experiment_run=d0000000-0000-4000-8000-000000000001 fixture=F-DUP"),
        "配置行应带上固定开局编号: {lines:?}"
    );
    let fields: Vec<&str> = lines[ready].split(' ').collect();
    assert_eq!(fields[0], "event=room_ready");
    let port = fields[1]
        .strip_prefix("port=")
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or_else(|| panic!("缺少端口: {lines:?}"));
    assert_ne!(port, 0, "对外就绪必须报告实际绑定端口");
    assert_eq!(fields[2], "scenario=duplicate_request");
    assert_eq!(
        fields[3],
        "experiment_run=d0000000-0000-4000-8000-000000000001"
    );
}

#[test]
fn normal_endpoint_has_no_experiment_identity() {
    let certs = certs();
    if !certs.join("ca.pem").exists() {
        eprintln!("跳过：先运行 npm run quic:certs");
        return;
    }
    let certs = certs.to_str().expect("证书路径");
    let lines = lines_until_ready(&["--port", "0", "--certs", certs]);
    assert!(
        lines.iter().any(|line| line == "event=room_init rooms=0"),
        "普通实例不得预置房间: {lines:?}"
    );
    assert!(
        lines.iter().any(
            |line| line == "event=room_config scenario=normal experiment_run=none fixture=none"
        ),
        "普通实例不得带实验身份: {lines:?}"
    );
    assert!(
        lines
            .iter()
            .any(|line| line.starts_with("event=room_ready port=")
                && line.ends_with("scenario=normal experiment_run=none")),
        "普通实例的就绪行不得带实验身份: {lines:?}"
    );
}
