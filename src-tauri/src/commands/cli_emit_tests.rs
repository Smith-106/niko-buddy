// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

/// 等待下一行 stdout；缓冲区非空时若静默超过 `EMIT_FLUSH_INTERVAL`（24ms）即定时刷出，
/// 缓冲区为空时直接等待 `lines.next_line()`，零定时器开销。
async fn next_line_with_flush<R, F>(
    lines: &mut tokio::io::Lines<R>,
    batcher: &mut EmitBatcher,
    mut on_flush: F,
) -> std::io::Result<Option<String>>
where
    R: tokio::io::AsyncBufRead + Unpin,
    F: FnMut(String),
{
    if batcher.next_flush_deadline().is_none() {
        return lines.next_line().await;
    }
    let read_fut = lines.next_line();
    tokio::pin!(read_fut);
    loop {
        if let Some(deadline) = batcher.next_flush_deadline() {
            tokio::select! {
                biased;
                res = &mut read_fut => return res,
                _ = tokio::time::sleep_until(deadline) => {
                    let flushed = batcher.take();
                    if !flushed.is_empty() {
                        on_flush(flushed);
                    }
                }
            }
        } else {
            return read_fut.await;
        }
    }
}

#[test]
fn empty_never_flushes() {
    let batcher = EmitBatcher::new();
    assert!(!batcher.should_flush());
    assert!(batcher.next_flush_deadline().is_none());
}

#[test]
fn non_empty_exposes_flush_deadline_until_taken() {
    let mut batcher = EmitBatcher::new();
    batcher.push("tool_use");
    assert!(batcher.next_flush_deadline().is_some());
    let _ = batcher.take();
    assert!(batcher.next_flush_deadline().is_none());
}

#[test]
fn size_threshold_flushes() {
    let mut batcher = EmitBatcher::new();
    batcher.push(&"x".repeat(EMIT_MAX_BATCH_BYTES));
    assert!(batcher.should_flush());
    let payload = batcher.take();
    assert!(payload.ends_with('\n'));
    assert!(!batcher.should_flush());
}

#[test]
fn take_resets_window() {
    let mut batcher = EmitBatcher::new();
    batcher.push("a");
    let first = batcher.take();
    batcher.push("b");
    let second = batcher.take();
    assert_eq!(first, "a\n");
    assert_eq!(second, "b\n");
}

#[tokio::test]
async fn silent_pause_flushes_buffered_line_within_interval() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let (mut tx, rx) = tokio::io::duplex(256);
    let mut lines = BufReader::new(rx).lines();
    let mut batcher = EmitBatcher::new();
    batcher.push("{\"type\":\"tool_use\"}");

    let writer = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        tx.write_all(b"second-line\n").await.unwrap();
    });

    let mut flushed = Vec::new();
    let next = next_line_with_flush(&mut lines, &mut batcher, |chunk| flushed.push(chunk))
        .await
        .unwrap();
    writer.await.unwrap();

    assert_eq!(flushed, vec!["{\"type\":\"tool_use\"}\n".to_string()]);
    assert_eq!(next.as_deref(), Some("second-line"));
}

#[tokio::test]
async fn bounded_line_rejects_oversized_newline_less_stream_without_oom() {
    use tokio::io::{AsyncWriteExt, BufReader};

    let (mut tx, rx) = tokio::io::duplex(512);
    let mut reader = BufReader::new(rx);
    let mut batcher = EmitBatcher::new();
    let writer = tokio::spawn(async move {
        let _ = tx.write_all(&vec![b'A'; 256]).await;
    });

    let outcome = next_bounded_line_with_flush(&mut reader, 64, &mut batcher, |_| {})
        .await
        .unwrap();
    writer.await.unwrap();
    assert!(matches!(outcome, BoundedNextLine::Oversized));
}

#[tokio::test]
async fn bounded_line_covers_eof_crlf_trailing_cr_oversized_newline_and_timer_flush() {
    use tokio::io::{AsyncWriteExt, BufReader};

    let mut def_batcher = EmitBatcher::default();
    assert!(!def_batcher.should_flush());

    // 1) Normal \r\n, trailing \r at EOF without \n, then clean EOF.
    let mut reader = BufReader::new(&b"alpha\r\nbeta\r"[..]);
    assert_eq!(
        next_bounded_line_with_flush(&mut reader, 64, &mut def_batcher, |_| {})
            .await
            .unwrap(),
        BoundedNextLine::Line("alpha".to_string())
    );
    assert_eq!(
        next_bounded_line_with_flush(&mut reader, 64, &mut def_batcher, |_| {})
            .await
            .unwrap(),
        BoundedNextLine::Line("beta".to_string())
    );
    assert_eq!(
        next_bounded_line_with_flush(&mut reader, 64, &mut def_batcher, |_| {})
            .await
            .unwrap(),
        BoundedNextLine::Eof
    );

    // 2) Oversized line terminated by '\n' returns Oversized and leaves next line intact.
    let mut over_reader = BufReader::new(&b"0123456789abcdef\nok\n"[..]);
    assert_eq!(
        next_bounded_line_with_flush(&mut over_reader, 8, &mut def_batcher, |_| {})
            .await
            .unwrap(),
        BoundedNextLine::Oversized
    );
    assert_eq!(
        next_bounded_line_with_flush(&mut over_reader, 8, &mut def_batcher, |_| {})
            .await
            .unwrap(),
        BoundedNextLine::Line("ok".to_string())
    );

    // 3) Silent pause flushes buffered batch via timer inside next_bounded_line_with_flush.
    let (mut tx, rx) = tokio::io::duplex(256);
    let mut duplex_reader = BufReader::new(rx);
    let mut batcher = EmitBatcher::new();
    batcher.push("queued-1");
    let writer = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        tx.write_all(b"after-pause\n").await.unwrap();
    });
    let mut flushed = Vec::new();
    let next = next_bounded_line_with_flush(&mut duplex_reader, 64, &mut batcher, |chunk| {
        flushed.push(chunk);
    })
    .await
    .unwrap();
    writer.await.unwrap();
    assert_eq!(flushed, vec!["queued-1\n".to_string()]);
    assert_eq!(next, BoundedNextLine::Line("after-pause".to_string()));

    // 4) Immediate line arrival while batcher is non-empty returns directly via select! read arm.
    let mut imm_reader = BufReader::new(&b"fast-line\n"[..]);
    let mut imm_batcher = EmitBatcher::new();
    imm_batcher.push("already-buffered");
    let mut imm_flushed = Vec::new();
    let imm_next = next_bounded_line_with_flush(&mut imm_reader, 64, &mut imm_batcher, |chunk| {
        imm_flushed.push(chunk);
    })
    .await
    .unwrap();
    assert_eq!(imm_next, BoundedNextLine::Line("fast-line".to_string()));
    assert!(imm_flushed.is_empty());
}
