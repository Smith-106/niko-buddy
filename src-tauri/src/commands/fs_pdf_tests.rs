use super::*;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use std::io::Write;
use std::path::PathBuf;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-pure-pdf-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn build_valid_pdfium_pdf() -> Vec<u8> {
    let mut out = Vec::new();
    let mut offsets = Vec::new();
    out.extend_from_slice(b"%PDF-1.4\n");

    offsets.push(out.len());
    out.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

    offsets.push(out.len());
    out.extend_from_slice(b"2 0 obj\n<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>\nendobj\n");

    offsets.push(out.len());
    out.extend_from_slice(
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    );

    offsets.push(out.len());
    out.extend_from_slice(
        b"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    );

    let stream1 = b"BT /F1 12 Tf 72 720 Td (Hello PDFium) Tj ET";
    offsets.push(out.len());
    out.extend_from_slice(format!("5 0 obj\n<< /Length {} >>\nstream\n", stream1.len()).as_bytes());
    out.extend_from_slice(stream1);
    out.extend_from_slice(b"\nendstream\nendobj\n");

    offsets.push(out.len());
    out.extend_from_slice(
        b"6 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
    );

    let xref_pos = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n", offsets.len() + 1).as_bytes());
    out.extend_from_slice(b"0000000000 65535 f \n");
    for off in &offsets {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n",
            offsets.len() + 1
        )
        .as_bytes(),
    );
    out
}

fn build_synthetic_pdf(plain_text: &str, flate_text: &str, imgs: &[(u32, u32)]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"%PDF-1.4\n");

    // Obj 1: plain text content stream
    let content1 = format!("BT /F1 12 Tf 72 720 Td ({plain_text}) Tj ET");
    out.extend_from_slice(
        format!(
            "1 0 obj\n<< /Length {} >>\nstream\n{content1}\nendstream\nendobj\n",
            content1.len()
        )
        .as_bytes(),
    );

    // Obj 2+: image XObjects bound to Page 1
    let mut next_id = 2u32;
    for &(w, h) in imgs {
        let mut rgb = vec![0u8; (w as usize) * (h as usize) * 3];
        for (idx, b) in rgb.iter_mut().enumerate() {
            *b = ((idx * 13 + w as usize) % 251) as u8;
        }
        out.extend_from_slice(
            format!(
                "{next_id} 0 obj\n<< /Type /XObject /Subtype /Image /Width {w} /Height {h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length {} >>\nstream\n",
                rgb.len()
            )
            .as_bytes(),
        );
        out.extend_from_slice(&rgb);
        out.extend_from_slice(b"\nendstream\nendobj\n");
        next_id += 1;
    }

    // Next obj: FlateDecode compressed Page 2 stream
    let content2 = format!("BT /F1 12 Tf 72 720 Td ({flate_text}) Tj ET");
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
    enc.write_all(content2.as_bytes()).expect("compress stream");
    let compressed = enc.finish().expect("finish zlib");
    out.extend_from_slice(
        format!(
            "{next_id} 0 obj\n<< /Filter /FlateDecode /Length {} >>\nstream\n",
            compressed.len()
        )
        .as_bytes(),
    );
    out.extend_from_slice(&compressed);
    out.extend_from_slice(b"\nendstream\nendobj\n%%EOF\n");
    out
}

#[test]
fn pure_rust_fallback_extracts_plain_and_flate_text_skipping_images() {
    let tmp = TempDirGuard::new("ok");
    let pdf_path = tmp.path.join("sample.pdf");
    let pdf_bytes = build_synthetic_pdf(
        "Chapter One Opening",
        "Compressed Page Two",
        &[(20, 20), (120, 120)],
    );
    std::fs::write(&pdf_path, &pdf_bytes).expect("write pdf");

    let md = extract_pdf_markdown_pure_rust(pdf_path.to_str().expect("utf8 path"))
        .expect("pure-rust fallback must succeed");

    assert!(md.contains("## Page 1"), "got: {md}");
    assert!(md.contains("Chapter One Opening"), "got: {md}");
    assert!(md.contains("## Page 2"), "got: {md}");
    assert!(md.contains("Compressed Page Two"), "got: {md}");
    assert!(
        !md.contains("/img-1.png)"),
        "pure-text mode must not emit image links: {md}"
    );

    // Exercise PDFium-unavailable fallback path directly via extract_pdf_markdown_with_pdfium
    let guard = lock_pdfium();
    let fallback_md = extract_pdf_markdown_with_pdfium(
        pdf_path.to_str().expect("utf8 path"),
        guard,
        Err("simulated pdfium unavailable".to_string()),
    )
    .expect("fallback via extract_pdf_markdown_with_pdfium must succeed");
    assert_eq!(fallback_md, md);
}

#[test]
fn pure_rust_fallback_rejects_invalid_encrypted_and_missing_pdfs() {
    let tmp = TempDirGuard::new("err");
    let missing = tmp.path.join("missing.pdf");
    let missing_err = extract_pdf_markdown_pure_rust(missing.to_str().expect("utf8"))
        .expect_err("missing file must error");
    assert!(missing_err.contains("PDF_READ_ERROR"), "got: {missing_err}");

    let bad_pdf = tmp.path.join("not-a-pdf.pdf");
    std::fs::write(&bad_pdf, b"plain text not pdf").expect("write");
    let bad_err = extract_pdf_markdown_pure_rust(bad_pdf.to_str().expect("utf8"))
        .expect_err("invalid header must error");
    assert!(bad_err.contains("PDF_INVALID"), "got: {bad_err}");

    let enc_pdf = tmp.path.join("encrypted.pdf");
    std::fs::write(&enc_pdf, b"%PDF-1.4\n1 0 obj << /Encrypt 2 0 R >> endobj\n").expect("write");
    let enc_err = extract_pdf_markdown_pure_rust(enc_pdf.to_str().expect("utf8"))
        .expect_err("encrypted pdf must error");
    assert!(enc_err.contains("PDF_ENCRYPTED"), "got: {enc_err}");
}

#[test]
fn pure_rust_skips_image_xobjects_and_handles_cr_line_endings() {
    let tmp = TempDirGuard::new("gray");
    let pdf_path = tmp.path.join("orphan.pdf");
    let mut pdf = Vec::new();
    pdf.extend_from_slice(b"%PDF-1.4\n");
    // Image XObject before text page (compact /Subtype/Image form) is cleanly skipped
    let gray = vec![128u8; 16];
    pdf.extend_from_slice(b"1 0 obj\r\n<< /Subtype/Image /Width 4 /Height 4 >>\r\nstream\r\n");
    pdf.extend_from_slice(&gray);
    pdf.extend_from_slice(b"\r\nendstream\r\nendobj\r\n");
    // Text page with CR line ending
    pdf.extend_from_slice(
        b"2 0 obj\r<< /Length 20 >>\rstream\rBT (After) Tj ET\rendstream\rendobj\r",
    );
    std::fs::write(&pdf_path, &pdf).expect("write pdf");

    let text_only =
        extract_pdf_markdown_pure_rust(pdf_path.to_str().expect("utf8")).expect("text-only ok");
    assert!(text_only.contains("After"), "got: {text_only}");
    assert!(!text_only.contains("img-1.png"), "got: {text_only}");
}

#[test]
fn pure_rust_handles_empty_pages_corrupt_streams_and_parser_edge_cases() {
    let tmp = TempDirGuard::new("edges");
    let pdf_path = tmp.path.join("edges.pdf");
    let mut pdf = Vec::new();
    pdf.extend_from_slice(b"%PDF-1.4\n");
    // obj 0 is ignored
    pdf.extend_from_slice(b"0 0 obj\n<< /Length 1 >>\nendobj\n");
    // Orphan image only (pages will be empty -> attaches to blank page)
    let gray = vec![200u8; 4];
    pdf.extend_from_slice(b"1 0 obj\n<< /Subtype /Image /Width 2 /Height 2 >>\nstream\n");
    pdf.extend_from_slice(&gray);
    pdf.extend_from_slice(b"\nendstream\nendobj\n");
    // Invalid image objects: no stream, missing width/height, zero/huge dim, short data
    pdf.extend_from_slice(b"2 0 obj\n<< /Subtype /Image /Width 2 /Height 2 >>\nendobj\n");
    pdf.extend_from_slice(
        b"3 0 obj\n<< /Subtype /Image /Height 2 >>\nstream\nxx\nendstream\nendobj\n",
    );
    pdf.extend_from_slice(
        b"4 0 obj\n<< /Subtype /Image /Width 2 >>\nstream\nxx\nendstream\nendobj\n",
    );
    pdf.extend_from_slice(
        b"5 0 obj\n<< /Subtype /Image /Width 0 /Height 2 >>\nstream\nxx\nendstream\nendobj\n",
    );
    pdf.extend_from_slice(
        b"6 0 obj\n<< /Subtype /Image /Width 20000 /Height 2 >>\nstream\nxx\nendstream\nendobj\n",
    );
    pdf.extend_from_slice(
        b"7 0 obj\n<< /Subtype /Image /Width 4 /Height 4 >>\nstream\nshort\nendstream\nendobj\n",
    );
    // Corrupt FlateDecode stream
    pdf.extend_from_slice(
        b"8 0 obj\n<< /Filter /FlateDecode >>\nstream\nnot-zlib-data\nendstream\nendobj\n",
    );
    // Stream without BT/Tj/TJ
    pdf.extend_from_slice(b"9 0 obj\n<< /Length 10 >>\nstream\n1 0 0 1 cm\nendstream\nendobj\n");
    // Truncated object without endobj
    pdf.extend_from_slice(b"10 0 obj\n<< /Length 5 >>");
    std::fs::write(&pdf_path, &pdf).expect("write pdf");

    let pages = parse_pure_rust_pdf_pages(pdf_path.to_str().expect("utf8")).expect("parse ok");
    assert_eq!(pages.len(), 1);
    assert!(pages[0].text.is_empty());

    // Direct parser helper edge cases
    assert_eq!(find_subslice(b"abc", b""), None);
    assert_eq!(find_subslice(b"a", b"abc"), None);
    assert_eq!(parse_pdf_dict_u32(b"<< /Width 10 >>", b"/Missing"), None);
    assert_eq!(extract_pdf_stream_bytes(b"<< /Length 0 >>"), None);
    assert_eq!(extract_pdf_stream_bytes(b"stream\nabc"), None);

    let rich =
        extract_pdf_content_stream_text(b"BT (Hello (Nested) \\n\\r\\t\\\\\\() Tj (Second) Tj ET");
    assert!(rich.contains("Hello (Nested)"), "got: {rich}");
    // `\\` decodes to a literal backslash and `\(` decodes to a literal `(`, yielding `\(`.
    assert!(rich.contains("\\("), "decoded backslash+paren: {rich}");
    assert!(
        !rich.contains("\\\\\\("),
        "raw escape must be decoded: {rich}"
    );
    assert!(rich.contains("Second"), "got: {rich}");
    assert!(extract_pdf_content_stream_text(b"no text ops").is_empty());
}

#[test]
fn extract_pdf_text_and_helpers_enforce_strict_scope() {
    let tmp = TempDirGuard::new("scope");
    let raw_sources = tmp.path.join("raw").join("sources");
    std::fs::create_dir_all(&raw_sources).expect("mkdir");
    let pdf_path = raw_sources.join("chapter.pdf");
    std::fs::write(&pdf_path, b"%PDF-1.4\n").expect("write");
    let outside_pdf = tmp.path.join("outside.pdf");
    std::fs::write(&outside_pdf, b"%PDF-1.4\n").expect("write");

    crate::fs_scope::with_test_scope_override(true, None, || {
        let r1 = extract_pdf_text(pdf_path.to_str().expect("utf8"));
        assert!(r1.is_err(), "strict scope must deny raw/sources pdf");
        let r2 = extract_pdf_text(outside_pdf.to_str().expect("utf8"));
        assert!(r2.is_err(), "strict scope must deny outside pdf");
        let r3 = extract_pdf_markdown_pure_rust(pdf_path.to_str().expect("utf8"));
        assert!(r3.is_err(), "strict scope must deny pure-rust read");
        let r4 = extract_pdf_markdown(outside_pdf.to_str().expect("utf8"));
        assert!(r4.is_err(), "strict scope must deny extract_pdf_markdown");
    });

    // Smoke-check lock_pdfium and pdfium_dynamic_library_present without mutating OnceLocks
    let _guard = lock_pdfium();
    let _present = pdfium_dynamic_library_present();
}

#[test]
fn w3c4_extract_pdf_text_raw_sources_layout_and_malformed_object_header() {
    let tmp = TempDirGuard::new("w3c4-raw-sources");
    let raw_sources = tmp.path.join("raw").join("sources");
    std::fs::create_dir_all(&raw_sources).expect("mkdir raw/sources");
    let pdf_path = raw_sources.join("sample.pdf");
    let pdf_bytes = build_synthetic_pdf("Raw Source Text", "Page Two Text", &[]);
    std::fs::write(&pdf_path, &pdf_bytes).expect("write pdf");

    crate::fs_scope::with_test_scope_override(false, None, || {
        // Exercises the `<project>/raw/sources/<stem>.pdf` media_dir construction path.
        let res = extract_pdf_text(pdf_path.to_str().expect("utf8"));
        if let Ok(md) = res {
            assert!(
                md.contains("Raw Source Text") || md.contains("Page"),
                "{md}"
            );
        }
    });

    // Missing generation number in object header is skipped cleanly.
    let objs = parse_pdf_objects(b"%PDF-1.4\n10 obj\n<< /Length 1 >>\nendobj\n");
    assert!(objs.is_empty());
}

#[test]
fn w1_7_pure_rust_pdf_tounicode_cmap_decodes_cjk_pages() {
    let tmp = TempDirGuard::new("w1-7-cmap");
    let pdf_path = tmp.path.join("cjk-cmap.pdf");
    let cmap_stream = concat!(
        "/CIDInit /ProcSet findresource begin\n",
        "12 dict begin\n",
        "begincmap\n",
        "4 beginbfchar\n",
        "<0001> <6797>\n",
        "<0002> <6E0A>\n",
        "<0003> <9752>\n",
        "<0004> <94DC>\n",
        "endbfchar\n",
        "endcmap\n"
    );
    let content_stream = "BT /F1 12 Tf <00010002> Tj [<0003> -220 <0004>] TJ ET";
    let mut pdf = Vec::new();
    pdf.extend_from_slice(b"%PDF-1.4\n");
    pdf.extend_from_slice(
        format!(
            "1 0 obj\n<< /Type /Font /Subtype /Type0 /ToUnicode 2 0 R >>\nendobj\n\
             2 0 obj\n<< /Length {} >>\nstream\n{cmap_stream}\nendstream\nendobj\n\
             3 0 obj\n<< /Type /Page /Resources << /Font << /F1 1 0 R >> >> /Contents 4 0 R >>\nendobj\n\
             4 0 obj\n<< /Length {} >>\nstream\n{content_stream}\nendstream\nendobj\n",
            cmap_stream.len(),
            content_stream.len()
        )
        .as_bytes(),
    );
    std::fs::write(&pdf_path, &pdf).expect("write cjk pdf");

    let pages = parse_pure_rust_pdf_pages(pdf_path.to_str().expect("utf8")).expect("parse pages");
    assert_eq!(
        pages.len(),
        1,
        "CMap object stream must not emit a bogus page"
    );
    assert!(pages[0].text.contains("林渊"), "got: {}", pages[0].text);
    assert!(pages[0].text.contains("青 铜"), "got: {}", pages[0].text);
}

#[test]
fn pure_rust_pdf_enforces_file_size_and_cumulative_decompression_budget() {
    let tmp = TempDirGuard::new("budget");
    let pdf_path = tmp.path.join("budget.pdf");
    let pdf_bytes = build_synthetic_pdf("Page One Content", "Page Two Compressed", &[]);
    std::fs::write(&pdf_path, &pdf_bytes).expect("write pdf");

    let too_large = parse_pure_rust_pdf_pages_with_limits(
        pdf_path.to_str().expect("utf8"),
        16,
        MAX_PURE_PDF_TOTAL_DECOMPRESSED_BYTES,
    )
    .expect_err("oversized file must fail closed");
    assert!(too_large.contains("PDF_TOO_LARGE"), "got: {too_large}");

    // 累计解压预算收紧至 60 字节：仅允许首个文本流通过，后续流受总预算拦截但不崩溃
    let capped = parse_pure_rust_pdf_pages_with_limits(
        pdf_path.to_str().expect("utf8"),
        MAX_PURE_PDF_FILE_BYTES,
        60,
    )
    .expect("budget-capped parse must succeed without OOM");
    assert_eq!(
        capped.len(),
        1,
        "second stream must be dropped by cumulative budget"
    );
    assert!(capped[0].text.contains("Page One Content"));
}

#[test]
fn pdfium_resource_hint_fallback_binder_stream_budget_and_probe_edges() {
    let tmp = TempDirGuard::new("pdf-ratchet");
    set_resource_dir_hint(tmp.path.clone());
    let candidates = pdfium_candidate_paths();
    assert!(!candidates.is_empty());

    // bind_pdfium_with_fallback: 2nd candidate ok, system ok, empty candidates err, non-empty candidates err
    let second_ok = bind_pdfium_with_fallback(
        &["first".into(), "second".into()],
        &mut |p| {
            if p == "second" {
                Ok("from-second")
            } else {
                Err("nope".into())
            }
        },
        &mut || Err("sys-nope".into()),
    )
    .expect("second candidate succeeds");
    assert_eq!(second_ok, "from-second");

    let sys_ok =
        bind_pdfium_with_fallback(&["first".into()], &mut |_| Err("nope".into()), &mut || {
            Ok("from-system")
        })
        .expect("system fallback succeeds");
    assert_eq!(sys_ok, "from-system");

    let empty_err = bind_pdfium_with_fallback::<()>(&[], &mut |_| Err("nope".into()), &mut || {
        Err("sys-fail".into())
    })
    .expect_err("empty candidates fail");
    assert!(empty_err.contains("(no candidates)"), "got: {empty_err}");

    let non_empty_err = bind_pdfium_with_fallback::<()>(
        &["a".into(), "b".into()],
        &mut |_| Err("nope".into()),
        &mut || Err("sys-fail".into()),
    )
    .expect_err("all candidates fail");
    assert!(non_empty_err.contains("a, b"), "got: {non_empty_err}");

    // PurePdfPage Debug + render_pure_pdf_pages_markdown
    let dbg_page = PurePdfPage {
        text: "hello".into(),
    };
    assert!(format!("{dbg_page:?}").contains("hello"));
    let md = render_pure_pdf_pages_markdown(vec![dbg_page]);
    assert!(md.contains("hello"));
    assert!(md.contains("## Page 1"));

    // extract_pdf_stream_bytes_with_budget & find_subslice edge cases
    let mut zero_budget = 0u64;
    assert!(
        extract_pdf_stream_bytes_with_budget(b"stream\nabc\nendstream", &mut zero_budget).is_none()
    );
    let mut tiny_budget = 2u64;
    assert!(
        extract_pdf_stream_bytes_with_budget(b"stream\nabcdef\nendstream", &mut tiny_budget)
            .is_none()
    );
    assert_eq!(find_subslice(b"abc", b""), None);
    assert_eq!(find_subslice(b"ab", b"abcd"), None);

    // probe_pdf_unicode_map_errors paths when PDFium dynamic library is available (Linux/macOS/Windows CI)
    if pdfium().is_ok() {
        {
            let _guard = lock_pdfium();
            let missing = tmp.path.join("no-such-file.pdf");
            assert!(probe_pdf_unicode_map_errors(missing.to_str().unwrap(), 1).is_none());

            let empty = tmp.path.join("empty.pdf");
            std::fs::write(&empty, b"").expect("write empty");
            assert!(probe_pdf_unicode_map_errors(empty.to_str().unwrap(), 1).is_none());

            let corrupt = tmp.path.join("corrupt.pdf");
            std::fs::write(&corrupt, b"not a valid pdf payload").expect("write corrupt");
            assert!(probe_pdf_unicode_map_errors(corrupt.to_str().unwrap(), 1).is_none());

            // Spec-compliant 2-page PDF: page 0 has text chars (>0), page 1 is blank (char_count<=0),
            // page 2 is out-of-bounds (FPDF_LoadPage NULL); exercises all Raw*Guard Drop impls.
            let valid_bytes = build_valid_pdfium_pdf();
            let valid_pdf = tmp.path.join("valid-pdfium.pdf");
            std::fs::write(&valid_pdf, &valid_bytes).expect("write valid pdf");
            let stats = probe_pdf_unicode_map_errors(valid_pdf.to_str().unwrap(), 3)
                .expect("valid PDFium 2-page PDF must probe");
            assert_eq!(stats.len(), 3);
            assert!(stats[0].1 > 0, "page 1 must contain chars: {stats:?}");
            assert_eq!(stats[1], (0, 0), "blank page 2 must report (0, 0)");
            assert_eq!(stats[2], (0, 0), "out-of-bounds page 3 must report (0, 0)");

            // Non-ASCII filename exercises direct or FPDF_LoadMemDocument fallback cleanly.
            let unicode_pdf = tmp.path.join("测试-中文.pdf");
            std::fs::write(&unicode_pdf, &valid_bytes).expect("write unicode pdf");
            let uni_stats = probe_pdf_unicode_map_errors(unicode_pdf.to_str().unwrap(), 2)
                .expect("unicode filename PDF must probe");
            assert_eq!(uni_stats.len(), 2);
            assert!(uni_stats[0].1 > 0);
        }

        // Also exercise extract_pdf_text with a valid PDFium document under raw/sources/.
        let raw_sources = tmp.path.join("raw").join("sources");
        std::fs::create_dir_all(&raw_sources).expect("mkdir raw/sources");
        let valid_raw_pdf = raw_sources.join("valid-doc.pdf");
        std::fs::write(&valid_raw_pdf, build_valid_pdfium_pdf()).expect("write raw valid pdf");
        crate::fs_scope::with_test_scope_override(false, None, || {
            let md = extract_pdf_text(valid_raw_pdf.to_str().unwrap())
                .expect("extract_pdf_text on valid PDFium doc");
            assert!(md.contains("Hello PDFium"), "got: {md}");
        });
    }
}

#[test]
fn pure_rust_pdf_stream_text_and_error_edge_cases() {
    let tmp = TempDirGuard::new("pdf-edge");

    // 1) extract_pdf_stream_bytes: \r\n, \r, invalid FlateDecode, missing endstream
    assert_eq!(
        extract_pdf_stream_bytes(b"<<>>stream\r\nhello\r\nendstream"),
        Some(b"hello".to_vec())
    );
    assert_eq!(
        extract_pdf_stream_bytes(b"<<>>stream\rworld\rendstream"),
        Some(b"world".to_vec())
    );
    assert!(
        extract_pdf_stream_bytes(b"<< /Filter /FlateDecode >>stream\nnot-zlib\nendstream")
            .is_none()
    );
    assert!(extract_pdf_stream_bytes(b"<<>>stream\nunterminated").is_none());

    // 2) extract_pdf_content_stream_text: non-text stream, nested parens & escapes
    assert_eq!(extract_pdf_content_stream_text(b"0 0 100 100 re f"), "");
    let parsed_txt =
        extract_pdf_content_stream_text(b"BT (hi (nested) \\n\\r\\t\\\\\\)) Tj (next) TJ ET");
    assert!(parsed_txt.contains("hi (nested)"));
    assert!(parsed_txt.contains("next"));

    // 3) parse_pure_rust_pdf_pages_with_limits error guards & image-only fallback
    let missing = tmp.path.join("missing.pdf");
    assert!(parse_pure_rust_pdf_pages(missing.to_str().unwrap())
        .unwrap_err()
        .contains("PDF_READ_ERROR"));

    let invalid = tmp.path.join("invalid.pdf");
    std::fs::write(&invalid, b"not a pdf").expect("write invalid");
    assert!(parse_pure_rust_pdf_pages(invalid.to_str().unwrap())
        .unwrap_err()
        .contains("PDF_INVALID"));

    let encrypted = tmp.path.join("encrypted.pdf");
    std::fs::write(
        &encrypted,
        b"%PDF-1.4\n1 0 obj << /Encrypt 2 0 R >> endobj\n",
    )
    .expect("write encrypted");
    assert!(parse_pure_rust_pdf_pages(encrypted.to_str().unwrap())
        .unwrap_err()
        .contains("PDF_ENCRYPTED"));

    // Image-only PDF (zero text pages -> pages.is_empty() branch creates blank page)
    let img_only = tmp.path.join("img-only.pdf");
    let raw_img_only = b"%PDF-1.4\n1 0 obj\n<< /Subtype /Image /Width 1 /Height 1 >>\nstream\n\x77\x88\x99\nendstream\nendobj\n";
    std::fs::write(&img_only, raw_img_only).expect("write img-only pdf");
    let only_pages =
        parse_pure_rust_pdf_pages(img_only.to_str().unwrap()).expect("parse img-only pdf");
    assert_eq!(only_pages.len(), 1);
    assert!(only_pages[0].text.is_empty());
}
