use std::collections::VecDeque;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use tokio::io::{AsyncBufRead, AsyncRead, ReadBuf};
use tokio::sync::Mutex;

use super::*;

struct ScriptedReader {
    chunks: VecDeque<io::Result<Vec<u8>>>,
    current: Vec<u8>,
    pos: usize,
}

impl ScriptedReader {
    fn from_chunks(chunks: Vec<io::Result<Vec<u8>>>) -> Self {
        Self {
            chunks: chunks.into_iter().collect(),
            current: Vec::new(),
            pos: 0,
        }
    }

    fn from_ok(chunks: &[&[u8]]) -> Self {
        Self::from_chunks(chunks.iter().map(|c| Ok(c.to_vec())).collect())
    }
}

impl AsyncRead for ScriptedReader {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let avail = match Pin::new(&mut *this).poll_fill_buf(cx) {
            Poll::Ready(Ok(slice)) => slice,
            Poll::Ready(Err(err)) => return Poll::Ready(Err(err)),
            Poll::Pending => return Poll::Pending,
        };
        let to_copy = avail.len().min(buf.remaining());
        buf.put_slice(&avail[..to_copy]);
        this.pos = this.pos.saturating_add(to_copy);
        Poll::Ready(Ok(()))
    }
}

impl AsyncBufRead for ScriptedReader {
    fn poll_fill_buf(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<&[u8]>> {
        let this = self.get_mut();
        if this.pos >= this.current.len() {
            match this.chunks.pop_front() {
                Some(Ok(bytes)) => {
                    this.current = bytes;
                    this.pos = 0;
                }
                Some(Err(err)) => return Poll::Ready(Err(err)),
                None => {
                    this.current.clear();
                    this.pos = 0;
                }
            }
        }
        Poll::Ready(Ok(&this.current[this.pos..]))
    }

    fn consume(self: Pin<&mut Self>, amt: usize) {
        let this = self.get_mut();
        this.pos = (this.pos + amt).min(this.current.len());
    }
}

#[tokio::test]
async fn capture_tail_snapshot_waits_for_exit_task_and_handles_empty_modes() {
    let buffer = Arc::new(Mutex::new(StderrRingBuffer::new(4, 128)));
    let task_buf = Arc::clone(&buffer);
    let task = tokio::spawn(async move {
        task_buf.lock().await.push_line("from-exit-task\r\n");
    });
    let capture = McpStderrCapture {
        buffer,
        task: Mutex::new(Some(task)),
    };
    assert_eq!(capture.tail().await.as_deref(), Some("from-exit-task"));
    assert_eq!(
        capture.tail_snapshot(false).await.as_deref(),
        Some("from-exit-task")
    );
    assert_eq!(
        capture.tail_snapshot(true).await.as_deref(),
        Some("from-exit-task")
    );
}

#[test]
fn ring_buffer_zero_limits_and_format_error_without_stderr() {
    let mut zero_bytes = StderrRingBuffer::new(0, 0);
    zero_bytes.push_line("ignored");
    assert!(zero_bytes.render_tail(5).is_none());

    let mut non_empty = StderrRingBuffer::new(4, 64);
    assert!(non_empty.render_tail(0).is_none());
    assert!(non_empty.render_tail(4).is_none());
    non_empty.push_line("hello");
    assert!(non_empty.render_tail(0).is_none());
    assert_eq!(non_empty.render_tail(1).as_deref(), Some("hello"));

    assert_eq!(format_mcp_error_with_stderr("base", None), "base");
    assert_eq!(format_mcp_error_with_stderr("base", Some("   \t ")), "base");
}

#[tokio::test]
async fn drain_stderr_lines_truncates_cross_chunk_overflow_and_resets_on_newline() {
    let reader = ScriptedReader::from_ok(&[b"1234567", b"890", b"tail\nnext"]);
    let buffer = Arc::new(Mutex::new(StderrRingBuffer::new(10, 128)));
    drain_stderr_lines(reader, Arc::clone(&buffer), 5).await;
    let rendered = buffer.lock().await.render_tail(10).expect("drained lines");
    assert_eq!(rendered, "12345\nnext");
}

#[tokio::test]
async fn read_line_bounded_handles_discarding_overflow_paths() {
    let mut partial = b"stale".to_vec();
    let mut discarding = true;
    let mut err_reader =
        ScriptedReader::from_chunks(vec![Err(io::Error::new(io::ErrorKind::BrokenPipe, "pipe"))]);
    let err = read_line_bounded(&mut err_reader, &mut partial, &mut discarding, 8)
        .await
        .expect_err("io error during overflow drain");
    assert!(err.contains("MCP 读取失败："), "{err}");
    assert!(partial.is_empty());

    let mut eof_reader = ScriptedReader::from_ok(&[]);
    let err = read_line_bounded(&mut eof_reader, &mut partial, &mut discarding, 8)
        .await
        .expect_err("eof during overflow drain");
    assert!(err.contains("超过上限（8 字节）"), "{err}");
    assert!(!discarding);

    discarding = true;
    let mut multi_reader = ScriptedReader::from_ok(&[b"still-too-long", b"-end\nok\n"]);
    let err = read_line_bounded(&mut multi_reader, &mut partial, &mut discarding, 8)
        .await
        .expect_err("newline terminates overflow drain");
    assert!(err.contains("超过上限（8 字节）"), "{err}");
    assert!(!discarding);
    let next = read_line_bounded(&mut multi_reader, &mut partial, &mut discarding, 8)
        .await
        .expect("next line after drain");
    assert_eq!(next.as_deref(), Some("ok"));
}

#[tokio::test]
async fn read_line_bounded_handles_partial_newline_and_eof_branches() {
    let mut reader = ScriptedReader::from_ok(&[]);
    let mut discarding = false;

    let mut partial = b"abc\r\nrest".to_vec();
    let ok = read_line_bounded(&mut reader, &mut partial, &mut discarding, 5)
        .await
        .expect("valid partial line");
    assert_eq!(ok.as_deref(), Some("abc"));
    assert_eq!(partial, b"rest");

    let mut partial_over = b"123456\n".to_vec();
    let err = read_line_bounded(&mut reader, &mut partial_over, &mut discarding, 5)
        .await
        .expect_err("partial line exceeds limit");
    assert!(err.contains("超过上限（5 字节）"), "{err}");

    let mut partial_utf8 = vec![0xff, b'\n'];
    let err = read_line_bounded(&mut reader, &mut partial_utf8, &mut discarding, 5)
        .await
        .expect_err("partial invalid utf8");
    assert!(err.contains("输出不是有效 UTF-8："), "{err}");

    let mut io_err_reader = ScriptedReader::from_chunks(vec![Err(io::Error::other("boom"))]);
    let mut empty = Vec::new();
    let err = read_line_bounded(&mut io_err_reader, &mut empty, &mut discarding, 5)
        .await
        .expect_err("io error on normal fill");
    assert!(err.contains("MCP 读取失败：boom"), "{err}");

    let mut eof_empty = Vec::new();
    assert_eq!(
        read_line_bounded(&mut reader, &mut eof_empty, &mut discarding, 5)
            .await
            .expect("eof empty"),
        None
    );

    let mut eof_over = b"123456".to_vec();
    let err = read_line_bounded(&mut reader, &mut eof_over, &mut discarding, 5)
        .await
        .expect_err("eof partial overflow");
    assert!(err.contains("超过上限（5 字节）"), "{err}");

    let mut eof_utf8 = vec![0xfe, b'\r'];
    let err = read_line_bounded(&mut reader, &mut eof_utf8, &mut discarding, 5)
        .await
        .expect_err("eof partial invalid utf8");
    assert!(err.contains("输出不是有效 UTF-8："), "{err}");

    let mut eof_ok = b"tail\r".to_vec();
    assert_eq!(
        read_line_bounded(&mut reader, &mut eof_ok, &mut discarding, 5)
            .await
            .expect("eof partial ok"),
        Some("tail".to_string())
    );
}

#[tokio::test]
async fn read_line_bounded_handles_split_crlf_trailing_cr_and_invalid_utf8_chunks() {
    let mut discarding = false;

    let mut partial = Vec::new();
    let mut split_crlf = ScriptedReader::from_ok(&[b"12345\r", b"\n"]);
    let line = read_line_bounded(&mut split_crlf, &mut partial, &mut discarding, 5)
        .await
        .expect("trailing cr at max_bytes + 1 followed by lf succeeds");
    assert_eq!(line.as_deref(), Some("12345"));
    assert!(partial.is_empty());

    let mut over_reader = ScriptedReader::from_ok(&[b"123456\n"]);
    let err = read_line_bounded(&mut over_reader, &mut partial, &mut discarding, 5)
        .await
        .expect_err("line with newline exceeding limit");
    assert!(err.contains("超过上限（5 字节）"), "{err}");

    let mut utf8_reader = ScriptedReader::from_ok(&[&[0xff, 0xfe, b'\n']]);
    let err = read_line_bounded(&mut utf8_reader, &mut partial, &mut discarding, 5)
        .await
        .expect_err("chunk invalid utf8");
    assert!(err.contains("输出不是有效 UTF-8："), "{err}");

    let mut overflow_no_nl = ScriptedReader::from_ok(&[b"1234567", b"\n"]);
    let err = read_line_bounded(&mut overflow_no_nl, &mut partial, &mut discarding, 5)
        .await
        .expect_err("projected overflow enters discarding mode and errors on newline");
    assert!(err.contains("超过上限（5 字节）"), "{err}");
    assert!(!discarding);
}
