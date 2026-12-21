use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncBufRead, AsyncBufReadExt, BufReader};
use tokio::process::ChildStderr;
use tokio::sync::Mutex;

use crate::err_ctx::ResultCtxExt;

pub(crate) const MCP_STDIO_STDERR_MAX_LINES: usize = 200;
pub(crate) const MCP_STDIO_STDERR_MAX_BYTES: usize = 64 * 1024;
const MCP_STDIO_STDERR_TAIL_LINES: usize = 20;

/// MCP stdio 子进程 stderr 有界环形捕获器，按行与总字节双上限保留最近日志。
pub(crate) struct McpStderrCapture {
    buffer: Arc<Mutex<StderrRingBuffer>>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl McpStderrCapture {
    /// 读取最近 stderr 尾部；仅当确认进程已退出（`wait_for_exit = true`）时才等待后台采集任务最多 100ms 刷清，
    /// 存活进程错误路径直接读取内存环形快照（0ms 阻塞且不摘除后台采集任务）。
    pub(crate) async fn tail_snapshot(&self, wait_for_exit: bool) -> Option<String> {
        if wait_for_exit {
            let join_opt = self.task.lock().await.take();
            if let Some(join) = join_opt {
                let _ = tokio::time::timeout(Duration::from_millis(100), join).await;
            }
        }
        self.buffer
            .lock()
            .await
            .render_tail(MCP_STDIO_STDERR_TAIL_LINES)
    }

    pub(crate) async fn tail(&self) -> Option<String> {
        self.tail_snapshot(true).await
    }
}

#[derive(Debug)]
pub(crate) struct StderrRingBuffer {
    lines: VecDeque<String>,
    total_bytes: usize,
    max_lines: usize,
    max_bytes: usize,
}

impl StderrRingBuffer {
    pub(crate) fn new(max_lines: usize, max_bytes: usize) -> Self {
        Self {
            lines: VecDeque::new(),
            total_bytes: 0,
            max_lines: max_lines.max(1),
            max_bytes,
        }
    }

    pub(crate) fn push_line(&mut self, raw: &str) {
        let trimmed = raw.trim_end_matches(['\r', '\n']);
        if self.max_bytes == 0 {
            return;
        }
        let redacted = super::antigravity_acp::redact_sensitive_text(trimmed);
        let entry = fit_utf8_bytes(&redacted, self.max_bytes);
        let entry_len = entry.len();
        while self.lines.len() >= self.max_lines
            || self.total_bytes.saturating_add(entry_len) > self.max_bytes
        {
            if let Some(evicted) = self.lines.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.len());
            } else {
                break;
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(entry_len);
        self.lines.push_back(entry);
    }

    pub(crate) fn render_tail(&self, max_tail_lines: usize) -> Option<String> {
        if self.lines.is_empty() || max_tail_lines == 0 {
            return None;
        }
        let skip = self.lines.len().saturating_sub(max_tail_lines);
        let tail: Vec<&str> = self.lines.iter().skip(skip).map(String::as_str).collect();
        Some(tail.join("\n"))
    }
}

fn fit_utf8_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

pub(crate) async fn drain_stderr_lines<R>(
    mut reader: R,
    buffer: Arc<Mutex<StderrRingBuffer>>,
    line_limit: usize,
) where
    R: AsyncBufRead + Unpin + Send,
{
    drain_stderr_lines_dyn(&mut reader, buffer, line_limit).await;
}

async fn drain_stderr_lines_dyn(
    reader: &mut (dyn AsyncBufRead + Unpin + Send),
    buffer: Arc<Mutex<StderrRingBuffer>>,
    line_limit: usize,
) {
    let mut current = Vec::new();
    let mut overflowing = false;
    while let Ok(available) = reader.fill_buf().await {
        if available.is_empty() {
            if !current.is_empty() {
                let text = String::from_utf8_lossy(&current);
                buffer.lock().await.push_line(&text);
            }
            break;
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            if !overflowing {
                let remain = line_limit.saturating_sub(current.len());
                let take = nl_pos.min(remain);
                current.extend_from_slice(&available[..take]);
            }
            reader.consume(nl_pos + 1);
            let text = String::from_utf8_lossy(&current);
            buffer.lock().await.push_line(&text);
            current.clear();
            overflowing = false;
            continue;
        }
        if !overflowing {
            let remain = line_limit.saturating_sub(current.len());
            if available.len() > remain {
                current.extend_from_slice(&available[..remain]);
                overflowing = true;
            } else {
                current.extend_from_slice(available);
            }
        }
        let len = available.len();
        reader.consume(len);
    }
}

pub(crate) fn spawn_stderr_capture(stderr: ChildStderr) -> McpStderrCapture {
    let buffer = Arc::new(Mutex::new(StderrRingBuffer::new(
        MCP_STDIO_STDERR_MAX_LINES,
        MCP_STDIO_STDERR_MAX_BYTES,
    )));
    let task_buffer = Arc::clone(&buffer);
    let task = tokio::spawn(async move {
        drain_stderr_lines(
            BufReader::new(stderr),
            task_buffer,
            MCP_STDIO_STDERR_MAX_BYTES,
        )
        .await;
    });
    McpStderrCapture {
        buffer,
        task: Mutex::new(Some(task)),
    }
}

pub(crate) fn format_mcp_error_with_stderr(base: &str, stderr_tail: Option<&str>) -> String {
    match stderr_tail.map(str::trim).filter(|s| !s.is_empty()) {
        Some(tail) => format!("{base}\n[stderr 尾部]\n{tail}"),
        None => base.to_string(),
    }
}

fn trim_line_endings(buf: &mut Vec<u8>) {
    while matches!(buf.last(), Some(b'\n' | b'\r')) {
        buf.pop();
    }
}

/// 有界按行读取（取消安全、跨 chunk 溢出不发生帧错位）：
/// - 单行上限 `max_bytes`，超限时清空 `partial`、置 `discarding_overflow = true` 并排空至下一个 `\n`（或 EOF）后报错；
/// - 若排空期间被外层 `tokio::time::timeout` 取消，下次调用检测到 `discarding_overflow == true` 会先继续排空至 `\n`；
/// - 正常半行遇 `tokio::time::timeout` 取消时保留 `partial` 中已读字节，下次读取无缝续拼；
/// - EOF 且无残余半行返回 `Ok(None)`。
pub(crate) async fn read_line_bounded<R>(
    reader: &mut R,
    partial: &mut Vec<u8>,
    discarding_overflow: &mut bool,
    max_bytes: usize,
) -> Result<Option<String>, String>
where
    R: AsyncBufRead + Unpin + Send,
{
    read_line_bounded_dyn(reader, partial, discarding_overflow, max_bytes).await
}

async fn read_line_bounded_dyn(
    reader: &mut (dyn AsyncBufRead + Unpin + Send),
    partial: &mut Vec<u8>,
    discarding_overflow: &mut bool,
    max_bytes: usize,
) -> Result<Option<String>, String> {
    loop {
        if *discarding_overflow {
            partial.clear();
            let available = reader.fill_buf().await.ctx_sep("MCP 读取失败", "：")?;
            if available.is_empty() {
                *discarding_overflow = false;
                return Err(format!(
                    "MCP 读取失败：单行输出超过上限（{max_bytes} 字节）"
                ));
            }
            if let Some(newline_idx) = available.iter().position(|&b| b == b'\n') {
                reader.consume(newline_idx + 1);
                *discarding_overflow = false;
                return Err(format!(
                    "MCP 读取失败：单行输出超过上限（{max_bytes} 字节）"
                ));
            }
            let avail_len = available.len();
            reader.consume(avail_len);
            continue;
        }

        if let Some(pos) = partial.iter().position(|&b| b == b'\n') {
            let mut line_bytes: Vec<u8> = partial.drain(..=pos).collect();
            trim_line_endings(&mut line_bytes);
            if line_bytes.len() > max_bytes {
                return Err(format!(
                    "MCP 读取失败：单行输出超过上限（{max_bytes} 字节）"
                ));
            }
            let text =
                String::from_utf8(line_bytes).ctx_sep("MCP 读取失败：输出不是有效 UTF-8", "：")?;
            return Ok(Some(text));
        }

        let available = reader.fill_buf().await.ctx_sep("MCP 读取失败", "：")?;

        if available.is_empty() {
            if partial.is_empty() {
                return Ok(None);
            }
            let mut line_bytes = std::mem::take(partial);
            trim_line_endings(&mut line_bytes);
            if line_bytes.len() > max_bytes {
                return Err(format!(
                    "MCP 读取失败：单行输出超过上限（{max_bytes} 字节）"
                ));
            }
            let text =
                String::from_utf8(line_bytes).ctx_sep("MCP 读取失败：输出不是有效 UTF-8", "：")?;
            return Ok(Some(text));
        }

        if let Some(newline_idx) = available.iter().position(|&b| b == b'\n') {
            let take_len = newline_idx + 1;
            let mut slice = &available[..newline_idx];
            let mut drop_partial_cr = false;
            if let Some(without_cr) = slice.strip_suffix(b"\r") {
                slice = without_cr;
            } else if slice.is_empty() && partial.last() == Some(&b'\r') {
                drop_partial_cr = true;
            }
            let effective_len = partial
                .len()
                .saturating_sub(usize::from(drop_partial_cr))
                .saturating_add(slice.len());
            if effective_len > max_bytes {
                reader.consume(take_len);
                partial.clear();
                return Err(format!(
                    "MCP 读取失败：单行输出超过上限（{max_bytes} 字节）"
                ));
            }
            if drop_partial_cr {
                partial.pop();
            }
            partial.extend_from_slice(slice);
            reader.consume(take_len);
            let mut line_bytes = std::mem::take(partial);
            trim_line_endings(&mut line_bytes);
            let text =
                String::from_utf8(line_bytes).ctx_sep("MCP 读取失败：输出不是有效 UTF-8", "：")?;
            return Ok(Some(text));
        }

        let avail_len = available.len();
        let projected = partial.len().saturating_add(avail_len);
        let trailing_cr_only =
            projected == max_bytes.saturating_add(1) && available.last() == Some(&b'\r');
        if projected > max_bytes && !trailing_cr_only {
            reader.consume(avail_len);
            partial.clear();
            *discarding_overflow = true;
            continue;
        }
        partial.extend_from_slice(available);
        reader.consume(avail_len);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stderr_ring_buffer_truncates_by_lines_and_bytes() {
        let mut line_buf = StderrRingBuffer::new(200, 64 * 1024);
        for i in 0..250 {
            line_buf.push_line(&format!("line-{i}\n"));
        }
        assert_eq!(line_buf.lines.len(), 200);
        assert_eq!(line_buf.lines.front().map(String::as_str), Some("line-50"));
        assert_eq!(line_buf.lines.back().map(String::as_str), Some("line-249"));

        let mut byte_buf = StderrRingBuffer::new(200, 64);
        for i in 0..10 {
            byte_buf.push_line(&format!("msg-{i:02}-0123456789"));
        }
        assert!(byte_buf.total_bytes <= 64);
        assert_eq!(
            byte_buf.lines.back().map(String::as_str),
            Some("msg-09-0123456789")
        );

        // 超长单行应按 UTF-8 边界安全截断且总字节不超过上限
        byte_buf.push_line(&"字".repeat(40));
        assert!(byte_buf.total_bytes <= 64);
        assert_eq!(byte_buf.lines.len(), 1);
    }

    #[tokio::test]
    async fn stderr_drain_captures_split_chunks_and_formats_error_tail() {
        use tokio::io::AsyncWriteExt;

        let (mut writer, reader) = tokio::io::duplex(256);
        let buf = Arc::new(Mutex::new(StderrRingBuffer::new(
            MCP_STDIO_STDERR_MAX_LINES,
            MCP_STDIO_STDERR_MAX_BYTES,
        )));
        let task_buf = Arc::clone(&buf);
        let task = tokio::spawn(async move {
            drain_stderr_lines(BufReader::new(reader), task_buf, MCP_STDIO_STDERR_MAX_BYTES).await;
        });

        writer.write_all(b"warn: step 1\npartial-").await.unwrap();
        writer.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(10)).await;
        writer.write_all(b"line\nfatal: boom").await.unwrap();
        drop(writer);

        task.await.unwrap();
        let tail = buf
            .lock()
            .await
            .render_tail(MCP_STDIO_STDERR_TAIL_LINES)
            .expect("stderr tail must be captured");
        assert!(tail.contains("warn: step 1"));
        assert!(tail.contains("partial-line"));
        assert!(tail.contains("fatal: boom"));

        let err = format_mcp_error_with_stderr("MCP 读取失败：进程已结束", Some(&tail));
        assert!(err.contains("MCP 读取失败：进程已结束"));
        assert!(err.contains("fatal: boom"));
    }

    #[test]
    fn aud_o05_stderr_ring_buffer_redacts_secrets_and_bearer_tokens() {
        let mut buf = StderrRingBuffer::new(16, 4096);
        buf.push_line("error: Authorization: Bearer secret-mcp-tok-12345 sk-ant-abcdef1234567890");
        let tail = buf.render_tail(5).expect("captured tail");
        assert!(!tail.contains("secret-mcp-tok-12345"), "{tail}");
        assert!(!tail.contains("sk-ant-abcdef1234567890"), "{tail}");
    }
}

#[cfg(test)]
#[path = "mcp_stdio_stderr_w3b_tests.rs"]
mod w3b_tests;
