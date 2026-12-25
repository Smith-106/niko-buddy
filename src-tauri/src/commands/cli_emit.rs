//! P1-10：CLI stdout 行聚合刷。
//!
//! 三路 CLI（antigravity/claude/codex）曾每 stdout 行即一次 `emit`，
//! 高速流式时 IPC 事件数量级爆炸。`EmitBatcher` 在后端按 24ms/8KB 窗口
//! 把多行并为一次 emit（`\n` 连接）；前端三 transport 的 data 监听
//! 按行拆分后再走各自的 parse，语义与逐行 emit 完全一致。
//! `emit_done` 不变；控制标记行（如 claude 的 stdout-buffer-overflow）
//! 仍走即时 emit，不经过 batcher。

use std::time::{Duration, Instant};

/// 聚合窗口：与前端 32ms 批刷同量级，取其中位。
pub const EMIT_FLUSH_INTERVAL: Duration = Duration::from_millis(24);
/// 单次 emit 上限：超限即刷，避免超大单包。
pub const EMIT_MAX_BATCH_BYTES: usize = 8192;

pub struct EmitBatcher {
    buf: String,
    last_flush: Instant,
}

impl EmitBatcher {
    pub fn new() -> Self {
        Self {
            buf: String::new(),
            last_flush: Instant::now(),
        }
    }

    /// 缓入一行（不含换行符，存时补 `\n`）。
    pub fn push(&mut self, line: &str) {
        self.buf.push_str(line);
        self.buf.push('\n');
    }

    /// 是否达到刷出阈值（空缓冲永不刷）。
    pub fn should_flush(&self) -> bool {
        !self.buf.is_empty()
            && (self.buf.len() >= EMIT_MAX_BATCH_BYTES
                || self.last_flush.elapsed() >= EMIT_FLUSH_INTERVAL)
    }

    /// 返回当前非空缓冲区的下一次刷出截止时间；缓冲为空时返回 `None`（无定时器开销）。
    pub fn next_flush_deadline(&self) -> Option<tokio::time::Instant> {
        if self.buf.is_empty() {
            None
        } else {
            Some(tokio::time::Instant::from_std(
                self.last_flush + EMIT_FLUSH_INTERVAL,
            ))
        }
    }

    /// 取走缓冲（含末尾 `\n`，前端按行拆分时尾空行被 parse 判空跳过）。
    /// 取后重置窗口计时。
    pub fn take(&mut self) -> String {
        self.last_flush = Instant::now();
        std::mem::take(&mut self.buf)
    }
}

impl Default for EmitBatcher {
    fn default() -> Self {
        Self::new()
    }
}

/// `next_bounded_line_with_flush` 返回值：区分正常行、单行超限与 EOF。
#[derive(Debug, PartialEq, Eq)]
pub enum BoundedNextLine {
    Line(String),
    Oversized,
    Eof,
}

async fn read_bounded_line_dyn(
    reader: &mut (dyn tokio::io::AsyncBufRead + Unpin + Send),
    max_line_bytes: usize,
) -> std::io::Result<BoundedNextLine> {
    use tokio::io::AsyncBufReadExt;
    let mut buf = Vec::new();
    let mut saw_any = false;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if !saw_any {
                return Ok(BoundedNextLine::Eof);
            }
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            return Ok(BoundedNextLine::Line(
                String::from_utf8_lossy(&buf).into_owned(),
            ));
        }
        saw_any = true;
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len().saturating_add(pos) > max_line_bytes {
                reader.consume(pos + 1);
                return Ok(BoundedNextLine::Oversized);
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            return Ok(BoundedNextLine::Line(
                String::from_utf8_lossy(&buf).into_owned(),
            ));
        }
        if buf.len().saturating_add(available.len()) > max_line_bytes {
            let len = available.len();
            reader.consume(len);
            return Ok(BoundedNextLine::Oversized);
        }
        buf.extend_from_slice(available);
        let len = available.len();
        reader.consume(len);
    }
}

async fn next_bounded_line_with_flush_dyn(
    reader: &mut (dyn tokio::io::AsyncBufRead + Unpin + Send),
    max_line_bytes: usize,
    batcher: &mut EmitBatcher,
    on_flush: &mut (dyn FnMut(String) + Send),
) -> std::io::Result<BoundedNextLine> {
    if batcher.next_flush_deadline().is_none() {
        return read_bounded_line_dyn(reader, max_line_bytes).await;
    }
    let read_fut = read_bounded_line_dyn(reader, max_line_bytes);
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

/// 带单行字节上限的 stdout 行读取器（防止无换行符巨包 OOM），同时支持 24ms 静默定时刷出。
pub async fn next_bounded_line_with_flush<R, F>(
    reader: &mut R,
    max_line_bytes: usize,
    batcher: &mut EmitBatcher,
    mut on_flush: F,
) -> std::io::Result<BoundedNextLine>
where
    R: tokio::io::AsyncBufRead + Unpin + Send,
    F: FnMut(String) + Send,
{
    next_bounded_line_with_flush_dyn(reader, max_line_bytes, batcher, &mut on_flush).await
}

#[cfg(test)]
mod tests {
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
        let imm_next =
            next_bounded_line_with_flush(&mut imm_reader, 64, &mut imm_batcher, |chunk| {
                imm_flushed.push(chunk);
            })
            .await
            .unwrap();
        assert_eq!(imm_next, BoundedNextLine::Line("fast-line".to_string()));
        assert!(imm_flushed.is_empty());
    }
}
