use std::{
    io::{self, ErrorKind},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    time::timeout,
};

pub const MAX: usize = sgl_protocol::MAX_MESSAGE_BYTES;
pub const LIMIT: Duration = Duration::from_secs(5);
pub const INPUT: usize = 64;
pub const OUTPUT: usize = 128;

fn check(size: usize) -> io::Result<()> {
    if !(1..=MAX).contains(&size) {
        return Err(io::Error::new(ErrorKind::InvalidData, "FRAME_LENGTH"));
    }
    Ok(())
}

// Keep a single read future alive for each frame. Cancelling it ends the stream.
pub async fn read<R: AsyncRead + Unpin>(rx: &mut R) -> io::Result<Option<String>> {
    read_bounded(rx, MAX).await
}

pub(super) async fn read_bounded<R: AsyncRead + Unpin>(
    rx: &mut R,
    max: usize,
) -> io::Result<Option<String>> {
    let mut header = [0; 4];
    if rx.read(&mut header[..1]).await? == 0 {
        return Ok(None);
    }
    timeout(LIMIT, rx.read_exact(&mut header[1..])).await??;
    let size = u32::from_be_bytes(header) as usize;
    if size > max {
        return Err(io::Error::new(ErrorKind::InvalidData, "FRAME_LENGTH"));
    }
    check(size)?;
    let mut payload = vec![0; size];
    // Start immediately. A complete header with no body must also expire.
    timeout(LIMIT, rx.read_exact(&mut payload)).await??;
    String::from_utf8(payload)
        .map(Some)
        .map_err(|_| io::Error::new(ErrorKind::InvalidData, "UTF8"))
}

pub async fn write<W: AsyncWrite + Unpin>(tx: &mut W, text: &str) -> io::Result<()> {
    check(text.len())?;
    timeout(LIMIT, async {
        tx.write_all(&(text.len() as u32).to_be_bytes()).await?;
        tx.write_all(text.as_bytes()).await
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;
    #[tokio::test]
    async fn shared_frames_all_splits() {
        use tokio::io::AsyncReadExt;
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../../protocol/frame-examples.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let hex = case["hex"].as_str().unwrap();
            let bytes: Vec<u8> = (0..hex.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
                .collect();
            for split in 0..=bytes.len() {
                let mut input = bytes[..split].chain(&bytes[split..]);
                if let Some(error) = case["error"].as_str() {
                    let kind = if error == "truncated" {
                        ErrorKind::UnexpectedEof
                    } else {
                        ErrorKind::InvalidData
                    };
                    assert_eq!(read(&mut input).await.unwrap_err().kind(), kind);
                } else {
                    for text in case["texts"].as_array().unwrap() {
                        assert_eq!(read(&mut input).await.unwrap().as_deref(), text.as_str());
                    }
                    assert!(read(&mut input).await.unwrap().is_none());
                }
            }
        }
    }
    #[tokio::test(start_paused = true)]
    async fn fixed_segment_deadline() {
        for prefix in [&[0u8][..], &[0, 0, 0, 5], &[0, 0, 0, 5, 32]] {
            let (mut tx, mut rx) = duplex(32);
            tx.write_all(prefix).await.unwrap();
            let task = tokio::spawn(async move { read(&mut rx).await });
            tokio::task::yield_now().await;
            tokio::time::sleep(Duration::from_secs(4)).await;
            tx.write_all(&[32]).await.unwrap();
            tokio::time::sleep(Duration::from_millis(1100)).await;
            assert!(task.is_finished());
            assert_eq!(task.await.unwrap().unwrap_err().kind(), ErrorKind::TimedOut);
        }
        let (mut tx, _rx) = duplex(3);
        assert_eq!(
            write(&mut tx, "{}").await.unwrap_err().kind(),
            ErrorKind::TimedOut
        );
    }

    #[tokio::test]
    async fn limit_is_bytes() {
        let mut bytes = Vec::new();
        let text = "😀".repeat(MAX / 4);
        write(&mut bytes, &text).await.unwrap();
        assert_eq!(&bytes[..4], &[0, 1, 0, 0]);
        assert_eq!(read(&mut bytes.as_slice()).await.unwrap().unwrap(), text);
        assert!(write(&mut bytes, &(text + "x")).await.is_err());
        assert!(write(&mut bytes, "").await.is_err());
    }
}
