// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::extract_images::ExtractOptions;
use std::ffi::OsString;

struct EnvVarRestore {
    key: &'static str,
    prev: Option<OsString>,
}

impl EnvVarRestore {
    fn set(key: &'static str, val: &str) -> Self {
        let prev = std::env::var_os(key);
        std::env::set_var(key, val);
        Self { key, prev }
    }
}

impl Drop for EnvVarRestore {
    fn drop(&mut self) {
        match self.prev.take() {
            Some(v) => std::env::set_var(self.key, v),
            None => std::env::remove_var(self.key),
        }
    }
}

#[test]
fn w3c5_pdfium_candidate_paths_reads_env_override() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let sentinel = "/nonexistent-w3c5-pdfium/libpdfium.so";
    let _restore = EnvVarRestore::set("PDFIUM_DYNAMIC_LIB_PATH", sentinel);
    let paths = pdfium_candidate_paths();
    assert!(
        paths.iter().any(|p| p == sentinel),
        "expected env override in candidates: {paths:?}"
    );
}

#[test]
fn w3c5_bind_pdfium_with_fallback_covers_all_outcomes() {
    // 1. Candidate succeeds on second attempt.
    let candidates = vec!["bad.so".to_string(), "good.so".to_string()];
    let mut seen = Vec::new();
    let ok_cand = bind_pdfium_with_fallback(
        &candidates,
        &mut |p| {
            seen.push(p.to_string());
            if p == "good.so" {
                Ok("from-cand")
            } else {
                Err("missing".into())
            }
        },
        &mut || Ok("from-sys"),
    )
    .expect("second candidate succeeds");
    assert_eq!(ok_cand, "from-cand");
    assert_eq!(seen, candidates);

    // 2. All candidates fail -> system succeeds.
    let ok_sys = bind_pdfium_with_fallback(&candidates, &mut |_| Err("nope".into()), &mut || {
        Ok("from-sys")
    })
    .expect("system fallback succeeds");
    assert_eq!(ok_sys, "from-sys");

    // 3. Empty candidates + system fails -> "(no candidates)".
    let err_empty =
        bind_pdfium_with_fallback::<&str>(&[], &mut |_| Err("unused".into()), &mut || {
            Err("sys-err".into())
        })
        .expect_err("empty candidates + sys failure must err");
    assert!(err_empty.contains("(no candidates)"), "{err_empty}");
    assert!(err_empty.contains("sys-err"), "{err_empty}");

    // 4. Non-empty candidates + system fails -> comma-joined candidates.
    let err_non_empty =
        bind_pdfium_with_fallback::<&str>(&candidates, &mut |_| Err("nope".into()), &mut || {
            Err("sys-err-2".into())
        })
        .expect_err("all failures must err");
    assert!(err_non_empty.contains("bad.so, good.so"), "{err_non_empty}");
    assert!(err_non_empty.contains("sys-err-2"), "{err_non_empty}");
}

#[test]
fn w3c5_render_pure_pdf_skips_short_rgb_buffer_and_stream_limit_rejects_oversize() {
    // L346: RgbImage::from_raw returns None when buffer length < width * height * 3.
    let pages = vec![PurePdfPage {
        text: "Hello".to_string(),
        images: vec![(10, 10, vec![0u8; 5])],
    }];
    let temp_media =
        std::env::temp_dir().join(format!("nb-fspdf-w3c5-{}", uuid::Uuid::new_v4().simple()));
    let md = render_pure_pdf_pages_markdown(
        pages,
        Some(&temp_media),
        "media",
        &ExtractOptions {
            min_width: 1,
            min_height: 1,
            max_images: 4,
        },
    );
    assert!(md.contains("Hello"), "{md}");
    assert!(
        !md.contains("img-1.png"),
        "short buffer must be skipped: {md}"
    );

    // L505: uncompressed stream exceeding limit returns None.
    let obj = b"<< /Length 10 >>\nstream\n0123456789\nendstream";
    assert_eq!(
        extract_pdf_stream_bytes_with_limit(obj, 10),
        Some(b"0123456789".to_vec())
    );
    assert_eq!(extract_pdf_stream_bytes_with_limit(obj, 9), None);

    // FlateDecode stream exceeding limit also returns None.
    let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    std::io::Write::write_all(&mut enc, b"0123456789").expect("compress");
    let compressed = enc.finish().expect("finish zlib");
    let mut flate_obj = Vec::new();
    flate_obj.extend_from_slice(b"<< /Filter /FlateDecode >>\nstream\n");
    flate_obj.extend_from_slice(&compressed);
    flate_obj.extend_from_slice(b"\nendstream");
    assert_eq!(extract_pdf_stream_bytes_with_limit(&flate_obj, 5), None);
}

#[test]
fn w3c6_stream_bare_cr_and_empty_text_segment() {
    // L518-520: bare '\r' delimiter after `stream` keyword
    let cr_obj = b"<< /Length 4 >>\nstream\rabcd\rendstream";
    assert_eq!(
        extract_pdf_stream_bytes_with_limit(cr_obj, 64),
        Some(b"abcd".to_vec())
    );

    // L627: empty literal string `()` hits !segment.is_empty() false branch
    assert_eq!(extract_pdf_content_stream_text(b"BT () Tj ET"), "");
}
