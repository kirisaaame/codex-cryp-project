//! Launcher-only process. fd 3 receives control; fd 4 carries private replies.
//! Neither stream is stdin/stdout/stderr or used for console interrupts.
use anyhow::{Result, ensure};
use sgl_room::{RoomConfig, RoomService};
use std::fs::File;

#[cfg(windows)]
fn pipe(fd: i32) -> Result<File> {
    use std::os::windows::io::BorrowedHandle;
    unsafe extern "C" {
        fn _get_osfhandle(fd: i32) -> isize;
    }
    // SAFETY: Node's extra stdio slots are inherited CRT descriptors. The CRT
    // retains ownership for this process. Only use a duplicate after startup.
    let raw = unsafe { _get_osfhandle(fd) };
    ensure!(raw > 0);
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileType(handle: isize) -> u32;
    }
    // SAFETY: this handle is live and owned by the CRT as checked above.
    ensure!(unsafe { GetFileType(raw) } == 3); // FILE_TYPE_PIPE
    let handle = unsafe { BorrowedHandle::borrow_raw(raw as _) };
    Ok(handle.try_clone_to_owned()?.into())
}

#[cfg(unix)]
fn pipe(fd: i32) -> Result<File> {
    use std::os::fd::FromRawFd;
    // SAFETY: F_GETFD only checks whether the supplied descriptor exists.
    ensure!(unsafe { libc::fcntl(fd, libc::F_GETFD) } >= 0);
    // SAFETY: claim only the two child-only descriptors passed by the
    // launcher, exactly once and before the runtime opens any descriptors.
    let file = unsafe { File::from_raw_fd(fd) };
    use std::os::unix::fs::FileTypeExt;
    ensure!(file.metadata()?.file_type().is_socket());
    Ok(file)
}

pub fn run() -> Result<()> {
    ensure!(std::env::args().len() == 2 && std::env::var_os("SGL_QUIC_ISOLATION").is_none());
    let test = std::env::args().nth(1).as_deref() == Some("--lan-chat-test");
    ensure!(!test || cfg!(debug_assertions));
    let input = pipe(3)?;
    let output = pipe(4)?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async move {
            let (server, control) = sgl_transport::lan::start(input, output, test).await?;
            let service = RoomService::spawn(RoomConfig {
                max_rooms: 1,
                ..RoomConfig::default()
            });
            let stop = async {
                let result = tokio::select! {
                    result = control => result,
                    signal = tokio::signal::ctrl_c() => signal.map_err(Into::into),
                };
                let report = service
                    .shutdown()
                    .await
                    .ok_or_else(|| anyhow::anyhow!("room shutdown"))?;
                ensure!(
                    report.reclaimed == sgl_room::ShutdownCounts::default()
                        && service.metrics().chat_active == 0
                );
                result
            };
            let result = server.serve(service.clone(), stop).await;
            service.shutdown().await;
            result
        })
}
