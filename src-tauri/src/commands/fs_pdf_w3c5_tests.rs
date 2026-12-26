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

struct W3c8TempDir {
    path: std::path::PathBuf,
}

impl W3c8TempDir {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fspdf-w3c8-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for W3c8TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c8_render_save_error_scope_and_pdf_parser_edges() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = W3c8TempDir::new("edges");

    // L280-305 & L331-334: strict scope denies raw/sources PDF and pure-rust read/write paths.
    let raw_pdf = tmp.path.join("raw").join("sources").join("book.pdf");
    std::fs::create_dir_all(raw_pdf.parent().expect("parent")).expect("mkdir raw/sources");
    std::fs::write(&raw_pdf, b"%PDF-1.4\n").expect("write raw_pdf");
    crate::fs_scope::with_test_scope_override(true, None, || {
        assert!(extract_pdf_text(&raw_pdf.to_string_lossy()).is_err());
        assert!(extract_pdf_markdown_pure_rust(
            &raw_pdf.to_string_lossy(),
            None,
            "",
            &ExtractOptions::default(),
        )
        .is_err());
    });

    // L393-397: passing a regular file as dest_dir fails save_one_image cleanly.
    let dest_file = tmp.path.join("not_a_dir");
    std::fs::write(&dest_file, b"blocker").expect("write dest_file");
    crate::fs_scope::with_test_scope_override(false, None, || {
        let pages = vec![PurePdfPage {
            text: "Body".to_string(),
            images: vec![(2, 2, vec![120u8; 2 * 2 * 3])],
        }];
        let md = render_pure_pdf_pages_markdown(
            pages,
            Some(&dest_file),
            "media",
            &ExtractOptions {
                min_width: 1,
                min_height: 1,
                max_images: 4,
            },
        );
        assert!(md.contains("Body"), "{md}");
        assert!(!md.contains("img-1.png"), "{md}");
    });

    // L419-463: non-PDF header, /Encrypt, orphan image before text page, and image-only PDF.
    let not_pdf = tmp.path.join("plain.pdf");
    std::fs::write(&not_pdf, b"hello").expect("write not_pdf");
    let err_non_pdf = match parse_pure_rust_pdf_pages(&not_pdf.to_string_lossy()) {
        Ok(_) => panic!("non-PDF must fail"),
        Err(err) => err,
    };
    assert!(err_non_pdf.contains("PDF_INVALID"), "{err_non_pdf}");

    let enc_pdf = tmp.path.join("enc.pdf");
    std::fs::write(&enc_pdf, b"%PDF-1.4\n1 0 obj << /Encrypt 2 0 R >> endobj\n")
        .expect("write enc_pdf");
    let err_enc_pdf = match parse_pure_rust_pdf_pages(&enc_pdf.to_string_lossy()) {
        Ok(_) => panic!("encrypted PDF must fail"),
        Err(err) => err,
    };
    assert!(err_enc_pdf.contains("PDF_ENCRYPTED"), "{err_enc_pdf}");

    let orphan_pdf = tmp.path.join("orphan.pdf");
    let mut raw = Vec::new();
    raw.extend_from_slice(b"%PDF-1.4\n");
    raw.extend_from_slice(
        b"1 0 obj\n<< /Subtype /Image /Width 2 /Height 2 >>\nstream\n\x10\x20\x30\x40\nendstream\nendobj\n",
    );
    raw.extend_from_slice(b"2 0 obj\n<< /Length 16 >>\nstream\nBT (Hi) Tj ET\nendstream\nendobj\n");
    std::fs::write(&orphan_pdf, &raw).expect("write orphan_pdf");
    let parsed_orphan =
        parse_pure_rust_pdf_pages(&orphan_pdf.to_string_lossy()).expect("parse orphan ok");
    assert_eq!(parsed_orphan.len(), 1);
    assert_eq!(parsed_orphan[0].images.len(), 1);
    assert_eq!(parsed_orphan[0].images[0].2.len(), 12);

    // L531-580: corrupt FlateDecode, grayscale expansion, oversized dimensions, and short stream.
    assert!(
        extract_pdf_stream_bytes(b"<< /Filter /FlateDecode >>\nstream\nnot-zlib\nendstream")
            .is_none()
    );
    let (w, h, rgb) = extract_pdf_image_object(
        b"<< /Subtype /Image /Width 2 /Height 2 >>\nstream\n\x01\x02\x03\x04\nendstream",
    )
    .expect("grayscale image expands to RGB");
    assert_eq!((w, h), (2, 2));
    assert_eq!(rgb, vec![1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4]);
    assert!(extract_pdf_image_object(
        b"<< /Subtype /Image /Width 16385 /Height 2 >>\nstream\nxx\nendstream"
    )
    .is_none());
    assert!(extract_pdf_image_object(
        b"<< /Subtype /Image /Width 2 /Height 16385 >>\nstream\nxx\nendstream"
    )
    .is_none());
    assert!(extract_pdf_image_object(
        b"<< /Subtype /Image /Width 2 /Height 2 >>\nstream\n123\nendstream"
    )
    .is_none());

    // L598-616: nested parentheses and backslash escapes.
    let decoded = extract_pdf_content_stream_text(b"BT (Outer (Inner) \\n\\r\\t\\\\\\(\\)) Tj ET");
    assert!(decoded.contains("Outer (Inner) "), "{decoded:?}");
    assert!(decoded.contains("\n\r\t\\()"), "{decoded:?}");
}

fn build_minimal_valid_pdf_with_text(text: &str) -> Vec<u8> {
    let stream = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET");
    let objs = vec![
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_string(),
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n".to_string(),
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n".to_string(),
        format!(
            "4 0 obj\n<< /Length {} >>\nstream\n{stream}\nendstream\nendobj\n",
            stream.len()
        ),
        "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".to_string(),
    ];
    let mut pdf = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::with_capacity(objs.len());
    for obj in &objs {
        offsets.push(pdf.len());
        pdf.extend_from_slice(obj.as_bytes());
    }
    let xref_offset = pdf.len();
    pdf.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).as_bytes());
    for off in offsets {
        pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    pdf.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
            objs.len() + 1
        )
        .as_bytes(),
    );
    pdf
}

#[test]
fn w4_pdf_limits_resource_hint_and_unicode_probe() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = W3c8TempDir::new("w4-limits");

    // 1. RESOURCE_DIR_HINT exercises platform resource candidate path builder.
    set_resource_dir_hint(tmp.path.clone());
    let candidates = pdfium_candidate_paths();
    assert!(!candidates.is_empty());

    // 2. parse_pure_rust_pdf_pages_with_limits file-size & stream-budget guards + missing file.
    let missing = tmp.path.join("does-not-exist.pdf");
    assert!(parse_pure_rust_pdf_pages(&missing.to_string_lossy())
        .unwrap_err()
        .contains("PDF_READ_ERROR"));

    let sample_pdf = tmp.path.join("sample.pdf");
    std::fs::write(&sample_pdf, build_minimal_valid_pdf_with_text("Hello"))
        .expect("write sample pdf");
    let too_large =
        parse_pure_rust_pdf_pages_with_limits(&sample_pdf.to_string_lossy(), 8, 1024).unwrap_err();
    assert!(too_large.contains("PDF_TOO_LARGE"), "{too_large}");
    let _budget =
        parse_pure_rust_pdf_pages_with_limits(&sample_pdf.to_string_lossy(), 1024 * 1024, 4);

    // 3. probe_pdf_unicode_map_errors exercises valid page, out-of-range page, corrupt fallback, and missing file.
    let corrupt_pdf = tmp.path.join("corrupt.pdf");
    std::fs::write(&corrupt_pdf, b"%PDF-1.4\nnot-valid-body").expect("write corrupt pdf");
    if pdfium().is_ok() {
        let _guard = lock_pdfium();
        assert!(probe_pdf_unicode_map_errors(&missing.to_string_lossy(), 1).is_none());
        assert!(probe_pdf_unicode_map_errors(&corrupt_pdf.to_string_lossy(), 1).is_none());
        if let Some(stats) = probe_pdf_unicode_map_errors(&sample_pdf.to_string_lossy(), 2) {
            assert_eq!(stats.len(), 2);
            assert!(stats[0].1 >= 5, "expected >=5 chars on page 0: {stats:?}");
            assert_eq!(stats[1], (0, 0), "out-of-range page 1 should return (0,0)");
        }
    }

    // 4. bind_pdfium_option error path for nonexistent explicit path.
    assert!(bind_pdfium_option(Some("/nonexistent-w4-pdfium/libpdfium.so")).is_err());
}
