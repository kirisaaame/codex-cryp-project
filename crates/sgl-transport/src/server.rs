use crate::{Handler, allowed_from, frame::LIMIT, server_config, session};
use anyhow::{Context, Result, ensure};
use sgl_protocol::Uuid;
use std::{
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    path::Path,
    sync::Arc,
    time::Duration,
};
use tokio::{
    task::JoinSet,
    time::{Instant, timeout, timeout_at},
};
use wtransport::{
    Connection, Endpoint, ServerConfig,
    endpoint::{IncomingSession, endpoint_side},
};

const MAX_SESSIONS: usize = 16;
const DRAIN_LIMIT: Duration = Duration::from_secs(1);

// Private S6 test observations only. These offsets never drive a deadline,
// change the public startup sequence or activate the isolated room path.
fn startup_point(stage: &str) {
    if std::env::var("SGL_S6_STARTUP_TRACE").as_deref() == Ok("1")
        && std::env::var_os("SGL_QUIC_ISOLATION").is_none()
        && let Ok(origin) = std::env::var("SGL_SPAWN_MS")
        && let Ok(origin) = origin.parse::<u128>()
        && let Ok(now) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        && let Some(ms) = now.as_millis().checked_sub(origin)
    {
        eprintln!("room_clock={stage} {ms}");
    }
}

// Keep both endpoints alive until the last writers finish or the common
// deadline expires. Reap cancelled tasks too, so session guards have run.
async fn drain(tasks: &mut JoinSet<()>) -> Result<()> {
    let start = Instant::now();
    let deadline = start + DRAIN_LIMIT;
    let mut result = Ok(());
    let mut cancelled = 0;
    session::observe(0, "drain_start");
    while !tasks.is_empty() {
        let joined = match timeout_at(deadline, tasks.join_next()).await {
            Ok(joined) => joined,
            Err(_) => {
                session::observe(0, "drain_limit");
                tasks.abort_all();
                break;
            }
        };
        if let Some(Err(error)) = joined {
            result = result.and(Err(error.into()));
        }
    }
    while let Some(joined) = tasks.join_next().await {
        if let Err(error) = joined {
            if error.is_cancelled() {
                cancelled += 1;
            } else {
                result = result.and(Err(error.into()));
            }
        }
    }
    println!(
        "event=drained elapsed_ms={} cancelled={cancelled}",
        start.elapsed().as_millis()
    );
    result
}

pub struct Server {
    v4: Endpoint<endpoint_side::Server>,
    v6: Option<Endpoint<endpoint_side::Server>>,
    lan: Option<(Arc<crate::lan::Gate>, Arc<str>)>,
    port: u16,
    origin: Arc<str>,
    total: Option<Duration>,
    join_limit: Duration,
}

impl Server {
    /// Listen on both loopback addresses. Port zero selects a shared ephemeral port.
    pub fn bind(port: u16, dir: &Path, idle: Duration) -> Result<Self> {
        Self::bind_observed(port, dir, idle, |_, _| Ok(()))
    }

    /// Isolated launches can stop between synchronous steps. The only port
    /// observation is the ephemeral IPv4 socket, before attempting IPv6.
    /// Returning an error drops any endpoints and skips the ready records.
    pub fn bind_observed(
        port: u16,
        dir: &Path,
        idle: Duration,
        checkpoint: impl FnMut(&'static str, Option<u16>) -> Result<()>,
    ) -> Result<Self> {
        if let Some(spec) = std::env::var_os("SGL_QUIC_ISOLATION") {
            ensure!(port == 0, "isolated UDP port must be ephemeral");
            return crate::isolation::bind(
                &spec
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("invalid isolation"))?,
                dir,
                idle,
                checkpoint,
            );
        }
        Self::bind_with(port, |addr| server_config(addr, dir, idle))
    }

    pub(super) fn bind_with(
        port: u16,
        config: impl Fn(SocketAddr) -> Result<ServerConfig>,
    ) -> Result<Self> {
        Self::bind_endpoints(port, config, |_, _| Ok(()))
    }

    pub(super) fn bind_endpoints(
        port: u16,
        config: impl Fn(SocketAddr) -> Result<ServerConfig>,
        mut checkpoint: impl FnMut(&'static str, Option<u16>) -> Result<()>,
    ) -> Result<Self> {
        let bind = |addr, config| Endpoint::server(config).with_context(|| format!("bind {addr}"));
        let addr = (Ipv4Addr::LOCALHOST, port).into();
        checkpoint("v4_config_start", None)?;
        let v4_config = config(addr)?;
        checkpoint("v4_bind_start", None)?;
        let v4 = bind(addr, v4_config)?;
        let port = v4.local_addr()?.port();
        checkpoint("v4_bound", Some(port))?;

        let addr = (Ipv6Addr::LOCALHOST, port).into();
        checkpoint("v6_config_start", None)?;
        let v6_config = config(addr)?;
        checkpoint("v6_bind_start", None)?;
        let v6 = bind(addr, v6_config)?;
        checkpoint("v6_bound", None)?;
        Ok(Self {
            v4,
            v6: Some(v6),
            lan: None,
            port,
            origin: crate::ORIGIN.into(),
            total: None,
            join_limit: Duration::from_secs(10),
        })
    }

    pub(crate) fn lan(
        config: ServerConfig,
        gate: Arc<crate::lan::Gate>,
        host: &str,
        page: u16,
    ) -> Result<Self> {
        let v4 = Endpoint::server(config)?;
        let port = v4.local_addr()?.port();
        Ok(Self {
            v4,
            v6: None,
            port,
            lan: Some((gate, format!("{host}:{port}").into())),
            origin: format!("https://{host}:{page}").into(),
            total: None,
            join_limit: Duration::from_secs(10),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Replace the single default Origin with the launcher's bound HTTPS port.
    pub fn with_page_port(mut self, port: u16) -> Result<Self> {
        ensure!(
            self.lan.is_none() && port > 0 && port != 443,
            "expected an explicit HTTPS port"
        );
        self.origin = format!("https://localhost:{port}").into();
        Ok(self)
    }

    /// Only the short-lived S1–S3 probes use hard session deadlines.
    pub fn with_probe_limits(mut self, total: Duration, after_hello: Option<Duration>) -> Self {
        self.total = Some(total);
        if let Some(limit) = after_hello {
            self.join_limit = limit;
        }
        self
    }

    pub async fn serve(
        self,
        handler: impl Handler,
        stop: impl Future<Output = Result<()>>,
    ) -> Result<()> {
        let lan = self.lan.as_ref().map(|(gate, _)| gate.clone());
        if lan.is_none() {
            startup_point("prepare_start");
        }
        sgl_protocol::prepare();
        let instance = if let Some(gate) = &lan {
            ensure!(handler.experiment().is_none());
            gate.instance
        } else {
            startup_point("prepared");
            let instance = Uuid::new_v4();
            println!("event=instance server_instance_id={instance}");
            instance
        };
        // The room has sealed its joined writers when stop completes. A
        // rejected join has no room binding, so wake those sessions here.
        let (drain, stopping) = tokio::sync::watch::channel(false);
        let stop = async move {
            let result = stop.await;
            session::observe(0, "stop_ready");
            drain.send_replace(true);
            result
        };
        let handler = session::Sessions {
            handler: Arc::new(handler),
            stopping,
            lan,
        };
        let join_limit = self.join_limit;
        let handler = Arc::new(handler);
        self.serve_paths(
            true,
            move |connection, number, chat| {
                session::run(
                    connection,
                    instance,
                    number,
                    handler.clone(),
                    join_limit,
                    chat,
                )
            },
            stop,
        )
        .await
    }

    /// Low-level entry for the S1/S2 numbered echo probe. Games use serve().
    pub async fn serve_connections<F, Fut>(
        self,
        exchange: F,
        stop: impl Future<Output = Result<()>>,
    ) -> Result<()>
    where
        F: Fn(Connection, u64) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<()>> + Send + 'static,
    {
        ensure!(self.lan.is_none());
        self.serve_paths(false, move |conn, n, _| exchange(conn, n), stop)
            .await
    }

    async fn serve_paths<F, Fut>(
        self,
        allow_chat: bool,
        exchange: F,
        stop: impl Future<Output = Result<()>>,
    ) -> Result<()>
    where
        F: Fn(Connection, u64, bool) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<()>> + Send + 'static,
    {
        let Self {
            v4,
            v6,
            port,
            origin,
            total,
            lan,
            ..
        } = self;
        let exchange = Arc::new(exchange);
        println!("event=policy tls=1.3 suite=TLS_AES_256_GCM_SHA384 group=X25519 early_data=0");
        if lan.is_none() {
            startup_point("ready_before");
            println!("event=ready url=https://localhost:{port}/game");
            startup_point("ready_after");
        }
        let mut tasks = JoinSet::new();
        let mut next = 0_u64;

        tokio::pin!(stop);
        let result = loop {
            let incoming = tokio::select! {
                biased;
                result = &mut stop => break result,
                Some(result) = tasks.join_next() => {
                    if let Err(err) = result { break Err(err.into()); }
                    continue;
                }
                incoming = async {
                    let Some(v6) = &v6 else { return v4.accept().await };
                    tokio::select! {
                        incoming = v4.accept() => incoming,
                        incoming = v6.accept() => incoming,
                    }
                } => incoming,
            };
            if tasks.len() >= MAX_SESSIONS {
                incoming.refuse();
                continue;
            }
            next += 1;
            let session = next;
            let exchange = exchange.clone();
            let origin = origin.clone();
            let authority = lan.as_ref().map(|(_, a)| a.clone());
            tasks.spawn(async move {
                let future = accept(
                    incoming,
                    session,
                    port,
                    &origin,
                    allow_chat,
                    authority.as_deref(),
                    &*exchange,
                );
                let result = match total {
                    Some(limit) => timeout(limit, future).await,
                    None => Ok(future.await),
                };
                match result {
                    Ok(Ok(())) => (),
                    Ok(Err(_)) => println!("session={session} event=error"),
                    Err(_) => println!("session={session} event=timeout"),
                }
                println!("session={session} event=closed");
            });
        };
        let result = result.and(drain(&mut tasks).await);
        let idle_start = Instant::now();
        v4.close(0u32.into(), b"shutdown");
        if let Some(v6) = &v6 {
            v6.close(0u32.into(), b"shutdown");
        }
        let idle = timeout(Duration::from_secs(2), async {
            if let Some(v6) = &v6 {
                tokio::join!(v4.wait_idle(), v6.wait_idle());
            } else {
                v4.wait_idle().await;
            }
        })
        .await;
        println!(
            "event=endpoint_idle elapsed_ms={} timeout={}",
            idle_start.elapsed().as_millis(),
            idle.is_err()
        );
        result?;
        idle?;
        println!("event=stopped");
        Ok(())
    }
}

async fn accept<F, Fut>(
    incoming: IncomingSession,
    session: u64,
    port: u16,
    origin: &str,
    allow_chat: bool,
    authority: Option<&str>,
    exchange: &F,
) -> Result<()>
where
    F: Fn(Connection, u64, bool) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    if authority.is_none() {
        println!(
            "session={session} event=incoming port={port} peer={}",
            incoming.remote_address()
        );
    }
    // IncomingSession awaits Quinn's completed handshake; never enter 0-RTT.
    let deadline = Instant::now() + LIMIT;
    let request = timeout_at(deadline, incoming).await??;
    let chat = request.path() == crate::CHAT_PATH;
    let permitted = match authority {
        Some(expected) => {
            chat && request.authority() == expected && request.origin() == Some(origin)
        }
        None => allowed_from(
            origin,
            port,
            request.authority(),
            request.path(),
            request.origin(),
        ),
    };
    if (chat && !allow_chat) || !permitted {
        let field = if request.origin() != Some(origin) {
            "origin"
        } else if request.path() != crate::PATH {
            "path"
        } else {
            "authority"
        };
        println!("session={session} event=rejected field={field}");
        timeout_at(deadline, request.forbidden()).await?;
        return Ok(());
    }
    let connection = timeout_at(deadline, request.accept()).await??;
    ensure!(
        connection.handshake_data().alpn() == Some(b"h3"),
        "unexpected ALPN"
    );
    if authority.is_none() {
        println!(
            "session={session} event=accepted alpn=h3 peer={}",
            connection.remote_address()
        );
    }

    // HTTP/3 control streams are not WebTransport application streams.
    let exchange = exchange(connection.clone(), session, chat);
    let violation = tokio::select! {
        biased;
        Ok(_) = connection.accept_uni() => Some("uni"),
        Ok(_) = connection.receive_datagram() => Some("datagram"),
        result = exchange => match result {
            Ok(()) => None,
            Err(err) => {
                connection.close(1u32.into(), b"stream ended");
                return Err(err);
            }
        },
    };
    if let Some(kind) = violation {
        println!("session={session} event=rejected field={kind}");
        connection.close(1u32.into(), b"unexpected application traffic");
    } else {
        connection.close(0u32.into(), b"session complete");
    }
    if authority.is_some() {
        return Ok(());
    }
    let stats = connection.quic_connection().stats();
    println!(
        "session={session} event=udp port={port} peer={} rx={} tx={} rx_bytes={} tx_bytes={}",
        connection.remote_address(),
        stats.udp_rx.datagrams,
        stats.udp_tx.datagrams,
        stats.udp_rx.bytes,
        stats.udp_tx.bytes
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn drain_returns_early_and_never_renews_the_deadline() -> Result<()> {
        let mut tasks = JoinSet::new();
        let start = Instant::now();
        drain(&mut tasks).await?;
        assert_eq!(start.elapsed(), Duration::ZERO);
        tasks.spawn(tokio::time::sleep(Duration::from_millis(25)));
        drain(&mut tasks).await?;
        assert!(start.elapsed() < DRAIN_LIMIT);

        let start = Instant::now();
        for ms in [200, 600, 950, 1500, 2000] {
            tasks.spawn(tokio::time::sleep(Duration::from_millis(ms)));
        }
        drain(&mut tasks).await?;
        assert!(tasks.is_empty());
        assert_eq!(start.elapsed(), DRAIN_LIMIT);
        Ok(())
    }

    #[tokio::test(start_paused = true)]
    async fn panic_during_drain_is_reported_after_other_tasks_are_reaped() {
        let mut tasks = JoinSet::new();
        tasks.spawn(async { panic!("failed session") });
        tasks.spawn(std::future::pending());
        let error = drain(&mut tasks).await.unwrap_err();
        assert!(
            error
                .downcast_ref::<tokio::task::JoinError>()
                .unwrap()
                .is_panic()
        );
        assert!(tasks.is_empty());
    }
}
