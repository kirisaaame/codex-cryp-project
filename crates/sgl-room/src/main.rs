//! 房间服务启动入口。
//!
//! 仅使用本地配置：端口、证书目录。客户端不能选择场景或固定开局。

use anyhow::{Context, Result, bail};
use sgl_room::{RoomConfig, RoomService};
use sgl_transport::Server;
use std::path::PathBuf;
use std::time::Duration;

#[tokio::main]
async fn main() -> Result<()> {
    let mut port = 4433_u16;
    let mut certs = PathBuf::from("local-data/certs/quic");
    let mut args = std::env::args().skip(1);
    while let Some(flag) = args.next() {
        let value = args
            .next()
            .with_context(|| format!("{flag} 需要一个取值"))?;
        match flag.as_str() {
            "--port" => port = value.parse().context("--port")?,
            "--certs" => certs = value.into(),
            other => bail!("未知参数 {other}"),
        }
    }

    let service = RoomService::spawn(RoomConfig::default());
    let server = Server::bind(port, &certs, Duration::from_secs(30))?;
    println!("event=room_listen port={}", server.port());
    let stop = async {
        tokio::signal::ctrl_c().await?;
        Ok(())
    };
    let result = server.serve(service.clone(), stop).await;
    service.shutdown().await;
    result
}
