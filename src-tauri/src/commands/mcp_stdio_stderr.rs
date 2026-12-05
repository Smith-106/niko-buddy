use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncBufRead, AsyncBufReadExt, BufReader};
use tokio::process::ChildStderr;
use tokio::sync::Mutex;

pub(crate) const MCP_STDIO_STDERR_MAX_LINES: usize = 200;
pub(crate) const MCP_STDIO_STDERR_MAX_BYTES: usize = 64 * 1024;
const MCP_STDIO_STDERR_TAIL_LINES: usize = 20;

/// MCP stdio 子进程 stderr 有界环形捕获器，按行与总字节双上限保留最近日志。
pub(crate) struct McpStderrCapture {
    buffer: Arc<Mutex<StderrRingBuffer>>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl McpStderrCapture {
    pub(crate) async fn tail(&self) -> Option<String> {
        let join_opt = self.task.lock().await.take();
        if let Some(join) = join_opt {
            let _ = tokio::time::timeout(Duration::from_millis(100), join).await;
        }
        self.buffer
            .lock()
            .await
            .render_tail(MCP_STDIO_STDERR_TAIL_LINES)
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
        let entry = fit_utf8_bytes(trimmed, self.max_bytes);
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
    R: AsyncBufRead + Unpin,
{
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
}
