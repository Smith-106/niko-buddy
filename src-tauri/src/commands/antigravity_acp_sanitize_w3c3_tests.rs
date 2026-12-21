// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::collections::VecDeque;
use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};
use tokio::io::{AsyncBufRead, AsyncRead, ReadBuf};

struct ChunkedReader {
    chunks: VecDeque<Vec<u8>>,
    pos: usize,
}

impl ChunkedReader {
    fn new(chunks: Vec<&[u8]>) -> Self {
        Self {
            chunks: chunks.into_iter().map(|c| c.to_vec()).collect(),
            pos: 0,
        }
    }
}

impl AsyncRead for ChunkedReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let Some(front) = self.chunks.front() else {
            return Poll::Ready(Ok(()));
        };
        let remaining = &front[self.pos..];
        let take = remaining.len().min(buf.remaining());
        buf.put_slice(&remaining[..take]);
        let front_len = front.len();
        self.pos += take;
        if self.pos >= front_len {
            self.chunks.pop_front();
            self.pos = 0;
        }
        Poll::Ready(Ok(()))
    }
}

impl AsyncBufRead for ChunkedReader {
    fn poll_fill_buf(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<&[u8]>> {
        let me = self.get_mut();
        while me.chunks.front().is_some_and(|front| me.pos >= front.len()) {
            me.chunks.pop_front();
            me.pos = 0;
        }
        match me.chunks.front() {
            Some(front) => Poll::Ready(Ok(&front[me.pos..])),
            None => Poll::Ready(Ok(&[])),
        }
    }

    fn consume(self: Pin<&mut Self>, amt: usize) {
        let me = self.get_mut();
        me.pos += amt;
        while me.chunks.front().is_some_and(|front| me.pos >= front.len()) {
            me.chunks.pop_front();
            me.pos = 0;
        }
    }
}

#[tokio::test]
async fn w3c3_read_bounded_stdout_line_partial_eof_split_crlf_and_oversized() {
    let mut r = ChunkedReader::new(vec![b"hello\r", b"\nworld", b"\xff"]);
    assert_eq!(
        read_bounded_stdout_line(&mut r, 16).await.unwrap(),
        BoundedLineOutcome::Line("hello".to_string())
    );
    match read_bounded_stdout_line(&mut r, 16).await.unwrap() {
        BoundedLineOutcome::Line(s) => {
            assert!(s.starts_with("world"), "got: {s}");
        }
        other => panic!("expected Line at partial EOF, got: {other:?}"),
    }
    assert_eq!(
        read_bounded_stdout_line(&mut r, 16).await.unwrap(),
        BoundedLineOutcome::Eof
    );

    // Oversized line drains cleanly to `\n` so the following line stays framed.
    let mut r_ovf = ChunkedReader::new(vec![b"123456", b"7890ab", b"cdef\n", b"next\n"]);
    match read_bounded_stdout_line(&mut r_ovf, 8).await.unwrap() {
        BoundedLineOutcome::Oversized { bytes, preview } => {
            assert_eq!(bytes, 16);
            assert!(preview.starts_with("12345678"), "got: {preview}");
        }
        other => panic!("expected Oversized, got: {other:?}"),
    }
    assert_eq!(
        read_bounded_stdout_line(&mut r_ovf, 8).await.unwrap(),
        BoundedLineOutcome::Line("next".to_string())
    );
}

#[tokio::test]
async fn w3c3_read_bounded_line_partial_eof_split_crlf_and_truncation() {
    let mut r = ChunkedReader::new(vec![b"alpha\r", b"\nbeta"]);
    assert_eq!(
        read_bounded_line(&mut r, 16).await.unwrap(),
        Some("alpha".to_string())
    );
    assert_eq!(
        read_bounded_line(&mut r, 16).await.unwrap(),
        Some("beta".to_string())
    );
    assert_eq!(read_bounded_line(&mut r, 16).await.unwrap(), None);

    let mut r_trunc = ChunkedReader::new(vec![b"012345", b"6789\nok\n"]);
    assert_eq!(
        read_bounded_line(&mut r_trunc, 4).await.unwrap(),
        Some("0123 ...[truncated]".to_string())
    );
    assert_eq!(
        read_bounded_line(&mut r_trunc, 4).await.unwrap(),
        Some("ok".to_string())
    );
}
