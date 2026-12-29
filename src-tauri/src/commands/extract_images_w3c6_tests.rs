// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial;
use std::path::PathBuf;

const NO_APP: Option<&AppHandle<tauri::test::MockRuntime>> = None;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-extimg-w3c6-{tag}-{}-{}",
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

struct ReadonlyRestore(PathBuf, std::fs::Permissions);

impl Drop for ReadonlyRestore {
    fn drop(&mut self) {
        let _ = std::fs::set_permissions(&self.0, self.1.clone());
    }
}

fn assemble_pdf(objs: &[Vec<u8>], trailer_extra: &str) -> Vec<u8> {
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = vec![0usize];
    for (idx, body) in objs.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", idx + 1).as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref_off = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n", objs.len() + 1).as_bytes());
    out.extend_from_slice(b"0000000000 65535 f \n");
    for off in &offsets[1..] {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R {trailer_extra}>>\nstartxref\n{xref_off}\n%%EOF\n",
            objs.len() + 1
        )
        .as_bytes(),
    );
    out
}

fn build_text_pdf(text: &str) -> Vec<u8> {
    let content = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET\n");
    let objs = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [ 4 0 R ] /Count 1 >>".to_vec(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>".to_vec(),
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        )
        .into_bytes(),
    ];
    assemble_pdf(&objs, "")
}

fn build_zero_page_pdf() -> Vec<u8> {
    let objs = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [] /Count 0 >>".to_vec(),
    ];
    assemble_pdf(&objs, "")
}

fn build_password_protected_pdf() -> Vec<u8> {
    let zeros = "0".repeat(64);
    let ones = "1".repeat(64);
    let content = "BT /F1 12 Tf 72 720 Td (Secret) Tj ET\n";
    let objs = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [ 4 0 R ] /Count 1 >>".to_vec(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>".to_vec(),
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        )
        .into_bytes(),
        format!(
            "<< /Filter /Standard /V 1 /R 2 /O <{ones}> /U <{zeros}> /P -4 >>"
        )
        .into_bytes(),
    ];
    assemble_pdf(
        &objs,
        "/Encrypt 6 0 R /ID [<0123456789abcdef0123456789abcdef> <0123456789abcdef0123456789abcdef>] ",
    )
}

fn build_corrupt_image_stream_pdf() -> Vec<u8> {
    let content = "BT /F1 12 Tf 72 720 Td (CorruptImg) Tj ET\nq 120 0 0 120 72 500 cm /Im0 Do Q\n";
    let objs = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [ 6 0 R ] /Count 1 >>".to_vec(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
        b"<< /Type /XObject /Subtype /Image /Width 120 /Height 120 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length 4 >>\nstream\nxxxx\nendstream".to_vec(),
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        )
        .into_bytes(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>".to_vec(),
    ];
    assemble_pdf(&objs, "")
}

#[test]
fn w3c6_extract_pdf_markdown_fallback_and_encode_save_error_helpers() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("fallback-encode");
    let pdf_path = tmp.path.join("sample.pdf");
    std::fs::write(&pdf_path, build_text_pdf("PureFallbackText")).expect("write pdf");

    // Deterministically exercise the PDFium-unavailable pure-Rust fallback branch (drop guard + warn + delegate).
    let guard = crate::commands::fs::lock_pdfium();
    let md = extract_pdf_markdown_with_pdfium(
        &pdf_path.to_string_lossy(),
        None,
        "/media",
        &ExtractOptions::default(),
        guard,
        Err("simulated pdfium missing".to_string()),
    )
    .expect("pure-Rust fallback should succeed");
    assert!(md.contains("PureFallbackText"), "unexpected md: {md}");

    // PNG encode failure (`ImageRgb32F` unsupported by PNG) returns None without advancing index.
    let mut idx = 0u32;
    let hdr = image::DynamicImage::ImageRgb32F(image::Rgb32FImage::new(4, 4));
    assert!(
        encode_and_save_markdown_image(&hdr, 1, &tmp.path, "/media", &mut idx).is_none(),
        "Rgb32F PNG encode must fail and return None"
    );
    assert_eq!(idx, 0);

    // Save failure (regular file as dest_dir) returns None.
    let blocker = tmp.path.join("blocker");
    std::fs::write(&blocker, b"not-a-dir").expect("write blocker");
    let ok_img = image::DynamicImage::ImageRgba8(image::RgbaImage::new(4, 4));
    assert!(
        encode_and_save_markdown_image(&ok_img, 1, &blocker, "/media", &mut idx).is_none(),
        "save_one_image error must return None"
    );
}

#[test]
fn w3c6_pdf_password_zero_page_and_corrupt_image_stream() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("pdf-edge");

    let enc_pdf = tmp.path.join("rc4.pdf");
    std::fs::write(&enc_pdf, build_password_protected_pdf()).expect("write rc4 pdf");
    let err_enc = extract_pdf_markdown(
        &enc_pdf.to_string_lossy(),
        None,
        "/m",
        &ExtractOptions::default(),
    )
    .expect_err("encrypted PDF must fail");
    assert!(
        err_enc.contains("password-protected")
            || err_enc.contains("PDF_ENCRYPTED")
            || err_enc.contains("Failed to open PDF"),
        "unexpected err: {err_enc}"
    );

    let has_pdfium = {
        let _g = crate::commands::fs::lock_pdfium();
        crate::commands::fs::pdfium().is_ok()
    };
    if !has_pdfium {
        return;
    }

    let empty_pdf = tmp.path.join("empty.pdf");
    std::fs::write(&empty_pdf, build_zero_page_pdf()).expect("write empty pdf");
    let saved_empty = extract_and_save_pdf_images(
        NO_APP,
        &empty_pdf.to_string_lossy(),
        &tmp.path.join("out-empty"),
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect("zero-page PDF should succeed with empty images");
    assert!(saved_empty.is_empty());

    let corrupt_img_pdf = tmp.path.join("corrupt-img.pdf");
    std::fs::write(&corrupt_img_pdf, build_corrupt_image_stream_pdf())
        .expect("write corrupt image pdf");
    let md = extract_pdf_markdown(
        &corrupt_img_pdf.to_string_lossy(),
        Some(&tmp.path.join("md-out")),
        "/m",
        &ExtractOptions::default(),
    )
    .expect("corrupt image stream should not abort markdown extraction");
    assert!(md.contains("CorruptImg"), "unexpected md: {md}");

    let _ = extract_and_save_pdf_images(
        NO_APP,
        &corrupt_img_pdf.to_string_lossy(),
        &tmp.path.join("img-out"),
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect("corrupt image stream should not abort image extraction");
}

#[test]
fn w3c6_save_one_image_enotdir_inspect_and_readonly_file_write_error() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("save-inspect-ro");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

    // ENOTDIR inside symlink_metadata(&clean_dest_dir) passes assert_no_symlink_or_reparse_in_scope
    // (prev_was_non_dir && NotADirectory => Ok) and triggers L483 (`inspect '...'`).
    let blocker = tmp.path.join("blocker.file");
    std::fs::write(&blocker, b"not-a-dir").expect("write blocker");
    let err_enotdir = save_one_image(b"png", &blocker.join("sub"), &tmp.path, "img-1.png")
        .expect_err("file/sub must fail inspect or create_dir_all");
    assert!(
        err_enotdir.contains("inspect")
            || err_enotdir.contains("create_dir_all")
            || err_enotdir.contains("Not a directory")
            || err_enotdir.contains("not a directory"),
        "unexpected err: {err_enotdir}"
    );

    // Existing read-only file passes symlink_metadata check and fails std::fs::write (L508) cross-platform (non-root).
    let out_dir = tmp.path.join("ro-file-dir");
    std::fs::create_dir_all(&out_dir).expect("mkdir out_dir");
    let ro_file = out_dir.join("img-1.png");
    std::fs::write(&ro_file, b"orig").expect("write ro_file");
    let orig_perms = std::fs::metadata(&ro_file).expect("meta").permissions();
    let mut perms = orig_perms.clone();
    perms.set_readonly(true);
    std::fs::set_permissions(&ro_file, perms).expect("set readonly");
    let _restore = ReadonlyRestore(ro_file.clone(), orig_perms);

    if std::fs::OpenOptions::new()
        .write(true)
        .open(&ro_file)
        .is_err()
    {
        let err_write = save_one_image(b"new", &out_dir, &tmp.path, "img-1.png")
            .expect_err("read-only target file must fail write");
        assert!(err_write.contains("write"), "unexpected err: {err_write}");
        assert_eq!(std::fs::read(&ro_file).unwrap(), b"orig");
    }
}

#[cfg(unix)]
#[test]
fn w3c7_save_one_image_symlink_guards_and_enotdir_with_scope_off() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("w3c7-unix-sym");
    let outside = tmp.path.join("outside");
    std::fs::create_dir_all(&outside).expect("mkdir outside");
    let victim = outside.join("victim.png");
    std::fs::write(&victim, b"keep").expect("write victim");

    crate::fs_scope::with_test_scope_override(false, None, || {
        // L491: symlinked dest_dir rejected by assert_no_symlink_or_reparse_in_scope.
        let sym_dest = tmp.path.join("sym-dest");
        symlink(&outside, &sym_dest).expect("symlink dest_dir");
        let err_dir = save_one_image(b"png", &sym_dest, &tmp.path, "img-1.png")
            .expect_err("symlink dest_dir must be refused");
        assert!(!err_dir.is_empty());

        // L516: regular dest_dir containing symlinked target file rejected before write.
        let ok_dest = tmp.path.join("ok-dest");
        std::fs::create_dir_all(&ok_dest).expect("mkdir ok_dest");
        symlink(&victim, ok_dest.join("img-1.png")).expect("symlink target file");
        let err_file = save_one_image(b"overwrite", &ok_dest, &tmp.path, "img-1.png")
            .expect_err("symlink target file must be refused");
        assert!(!err_file.is_empty());
        assert_eq!(std::fs::read(&victim).expect("read victim"), b"keep");

        // L509: ENOTDIR at symlink_metadata(&clean_dest_dir) returns `inspect '...'`
        // (or FS_SCOPE_DENIED fail-closed on Unix).
        let blocker = tmp.path.join("blocker.file");
        std::fs::write(&blocker, b"not-a-dir").expect("write blocker");
        let err_enotdir = save_one_image(b"png", &blocker.join("sub"), &tmp.path, "img-1.png")
            .expect_err("file/sub must fail inspect");
        assert!(
            err_enotdir.contains("inspect") || err_enotdir.contains("FS_SCOPE_DENIED"),
            "unexpected err: {err_enotdir}"
        );
    });
}

#[test]
fn w3c7_office_unsupported_compression_method_triggers_by_index_warn_skip() {
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;

    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("w3c7-zip-method");

    let mut cursor = Cursor::new(Vec::<u8>::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        writer
            .start_file("ppt/presentation.xml", opts)
            .expect("start presentation.xml");
        writer
            .write_all(b"<p:presentation/>")
            .expect("write presentation.xml");
        writer
            .start_file("ppt/media/img1.png", opts)
            .expect("start img1.png");
        writer.write_all(b"\x89PNGfake").expect("write img1.png");
        writer.finish().expect("finish zip");
    }
    let mut raw = cursor.into_inner();
    let target_name = b"ppt/media/img1.png";
    let mut patched_lfh = 0usize;
    let mut patched_cdh = 0usize;
    let mut i = 0usize;
    while i + 30 <= raw.len() {
        if &raw[i..i + 4] == b"PK\x03\x04" {
            let name_len = u16::from_le_bytes([raw[i + 26], raw[i + 27]]) as usize;
            let name_start = i + 30;
            if name_start + name_len <= raw.len()
                && &raw[name_start..name_start + name_len] == target_name
            {
                raw[i + 8..i + 10].copy_from_slice(&99u16.to_le_bytes());
                patched_lfh += 1;
            }
        } else if i + 46 <= raw.len() && &raw[i..i + 4] == b"PK\x01\x02" {
            let name_len = u16::from_le_bytes([raw[i + 28], raw[i + 29]]) as usize;
            let name_start = i + 46;
            if name_start + name_len <= raw.len()
                && &raw[name_start..name_start + name_len] == target_name
            {
                raw[i + 10..i + 12].copy_from_slice(&99u16.to_le_bytes());
                patched_cdh += 1;
            }
        }
        i += 1;
    }
    assert_eq!(patched_lfh, 1, "expected 1 patched LFH");
    assert_eq!(patched_cdh, 1, "expected 1 patched CDH");

    let pptx_path = tmp.path.join("bad-method.pptx");
    std::fs::write(&pptx_path, &raw).expect("write pptx");
    let out_dir = tmp.path.join("out");

    // zip opens method 99 lazily and rejects it on read inside read_zip_entry_bounded (L353).
    crate::fs_scope::with_test_scope_override(false, None, || {
        let err = extract_and_save_office_images(
            NO_APP,
            &pptx_path.to_string_lossy(),
            &out_dir,
            &tmp.path,
            &ExtractOptions::default(),
        )
        .expect_err("unsupported compression entry must fail read_zip_entry_bounded");
        assert!(
            err.contains("compression method not supported: 99"),
            "unexpected err: {err}"
        );
    });
}

#[test]
fn w3c7_pdf_corrupt_dct_image_stream() {
    let _serial = global_test_serial();
    let has_pdfium = {
        let _g = crate::commands::fs::lock_pdfium();
        crate::commands::fs::pdfium().is_ok()
    };
    if !has_pdfium {
        return;
    }

    let tmp = TempDirGuard::new("w3c7-dct");
    let content = "BT /F1 12 Tf 72 720 Td (CorruptDct) Tj ET\nq 120 0 0 120 72 500 cm /Im0 Do Q\n";
    let dct_bytes = b"not-a-jpeg";
    let objs = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [ 6 0 R ] /Count 1 >>".to_vec(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
        format!(
            "<< /Type /XObject /Subtype /Image /Width 120 /Height 120 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n{}\nendstream",
            dct_bytes.len(),
            std::str::from_utf8(dct_bytes).expect("ascii"),
        )
        .into_bytes(),
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        )
        .into_bytes(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>".to_vec(),
    ];
    let pdf_path = tmp.path.join("corrupt-dct.pdf");
    std::fs::write(&pdf_path, assemble_pdf(&objs, "")).expect("write corrupt dct pdf");

    crate::fs_scope::with_test_scope_override(false, None, || {
        let md = extract_pdf_markdown(
            &pdf_path.to_string_lossy(),
            Some(&tmp.path.join("md-out")),
            "/m",
            &ExtractOptions::default(),
        )
        .expect("corrupt DCTDecode image should not abort markdown extraction");
        assert!(md.contains("CorruptDct"), "unexpected md: {md}");

        let _ = extract_and_save_pdf_images(
            NO_APP,
            &pdf_path.to_string_lossy(),
            &tmp.path.join("img-out"),
            &tmp.path,
            &ExtractOptions::default(),
        )
        .expect("corrupt DCTDecode image should not abort image extraction");
    });
}

#[test]
fn w3c9_office_corrupt_lfh_triggers_by_index_warn_skip() {
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;

    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("w3c9-corrupt-lfh");

    let mut cursor = Cursor::new(Vec::<u8>::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        writer
            .start_file("ppt/presentation.xml", opts)
            .expect("start presentation.xml");
        writer
            .write_all(b"<p:presentation/>")
            .expect("write presentation.xml");
        writer
            .start_file("ppt/media/img1.png", opts)
            .expect("start img1.png");
        writer.write_all(b"\x89PNGfake").expect("write img1.png");
        writer.finish().expect("finish zip");
    }
    let mut raw = cursor.into_inner();
    let target_name = b"ppt/media/img1.png";
    let mut patched = 0usize;
    let mut i = 0usize;
    while i + 30 <= raw.len() {
        if &raw[i..i + 4] == b"PK\x03\x04" {
            let name_len = u16::from_le_bytes([raw[i + 26], raw[i + 27]]) as usize;
            let name_start = i + 30;
            if name_start + name_len <= raw.len()
                && &raw[name_start..name_start + name_len] == target_name
            {
                // Corrupt LFH signature while leaving CDH intact so ZipArchive::new & by_index_raw pass
                // and archive.by_index(idx) fails with Err (L888-889).
                raw[i..i + 4].copy_from_slice(b"XX\x00\x00");
                patched += 1;
            }
        }
        i += 1;
    }
    assert_eq!(patched, 1, "expected 1 patched LFH signature");

    let pptx_path = tmp.path.join("corrupt-lfh.pptx");
    std::fs::write(&pptx_path, &raw).expect("write pptx");
    let out_dir = tmp.path.join("out");

    crate::fs_scope::with_test_scope_override(false, None, || {
        let saved = extract_and_save_office_images(
            NO_APP,
            &pptx_path.to_string_lossy(),
            &out_dir,
            &tmp.path,
            &ExtractOptions::default(),
        )
        .expect("corrupt LFH entry should warn and skip cleanly");
        assert!(saved.is_empty());
    });
}

fn build_dangling_page_ref_pdf() -> Vec<u8> {
    let objs = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [ 99 0 R ] /Count 1 >>".to_vec(),
    ];
    assemble_pdf(&objs, "")
}

#[test]
fn w3c10_pdf_dangling_page_ref_warns_and_skips() {
    let _serial = global_test_serial();
    let has_pdfium = {
        let _g = crate::commands::fs::lock_pdfium();
        crate::commands::fs::pdfium().is_ok()
    };
    if !has_pdfium {
        return;
    }

    let tmp = TempDirGuard::new("w3c10-dangling-page");
    let pdf_path = tmp.path.join("dangling.pdf");
    std::fs::write(&pdf_path, build_dangling_page_ref_pdf()).expect("write dangling pdf");
    crate::fs_scope::with_test_scope_override(false, None, || {
        // doc.pages().get(0) fails for dangling kid 99 0 R (hits L615-617, L619, L623).
        let saved = extract_and_save_pdf_images(
            NO_APP,
            &pdf_path.to_string_lossy(),
            &tmp.path.join("out"),
            &tmp.path,
            &ExtractOptions::default(),
        )
        .expect("dangling page ref should warn and skip cleanly");
        assert!(saved.is_empty());
    });
}

#[test]
fn w3c10_pdf_batch_and_extract_seam_branches() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("w3c10-seam");
    let pdf_path = tmp.path.join("dummy.pdf");
    std::fs::write(&pdf_path, b"%PDF-1.4\n").expect("write dummy pdf");
    let pdf_str = pdf_path.to_string_lossy().to_string();
    let out_dir = tmp.path.join("out");
    let opts = ExtractOptions::default();

    // L582: injected PDFium Err propagates directly from extract_pdf_batch_raw_images_with_pdfium.
    let mut tp = None;
    let mut st = PdfExtractStats::default();
    let err_pdfium = match extract_pdf_batch_raw_images_with_pdfium(
        &pdf_str,
        (0, 4, 10),
        &opts,
        &mut tp,
        &mut st,
        Err("sim".into()),
    ) {
        Ok(_) => panic!("injected pdfium error must fail"),
        Err(e) => e,
    };
    assert_eq!(err_pdfium, "sim");

    crate::fs_scope::with_test_scope_override(false, None, || {
        // L776: persist_pdf_image returns Ok(None) for ImageRgb32F (PNG unsupported).
        let hdr = image::DynamicImage::ImageRgb32F(image::Rgb32FImage::new(4, 4));
        let mut hdr_vec = Some(hdr);
        let saved_hdr = extract_and_save_pdf_images_with(
            NO_APP,
            &pdf_str,
            &out_dir,
            &tmp.path,
            &opts,
            &mut |_, _, _, total_pages, _| {
                *total_pages = Some(1);
                let imgs = hdr_vec.take().into_iter().collect();
                Ok((
                    vec![RawPdfPageImages {
                        page_idx: 0,
                        images: imgs,
                    }],
                    1,
                ))
            },
        )
        .expect("ImageRgb32F encode skip should succeed");
        assert!(saved_hdr.is_empty());

        // L767: empty batch_pages breaks out cleanly.
        let saved_empty = extract_and_save_pdf_images_with(
            NO_APP,
            &pdf_str,
            &out_dir,
            &tmp.path,
            &opts,
            &mut |_, _, _, total_pages, _| {
                *total_pages = Some(1);
                Ok((Vec::new(), 0))
            },
        )
        .expect("empty batch should exit loop cleanly");
        assert!(saved_empty.is_empty());

        // L753: second iteration observes total_pages = Some(0) and batch_start >= 0.
        let mut calls = 0usize;
        let saved_zero = extract_and_save_pdf_images_with(
            NO_APP,
            &pdf_str,
            &out_dir,
            &tmp.path,
            &opts,
            &mut |_, _, _, total_pages, _| {
                calls += 1;
                *total_pages = Some(0);
                Ok((
                    vec![RawPdfPageImages {
                        page_idx: 0,
                        images: Vec::new(),
                    }],
                    0,
                ))
            },
        )
        .expect("total_pages=0 should stop on next loop guard");
        assert!(saved_zero.is_empty());
        assert_eq!(calls, 1);

        // L764: Err from batch fetcher propagates upward.
        let err_batch = extract_and_save_pdf_images_with(
            NO_APP,
            &pdf_str,
            &out_dir,
            &tmp.path,
            &opts,
            &mut |_, _, _, _, _| Err("sim batch err".into()),
        )
        .expect_err("batch error must propagate");
        assert_eq!(err_batch, "sim batch err");
    });
}

#[tokio::test]
async fn e4_2_extract_images_commands_reject_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| b);

    let pdf_err = extract_and_save_pdf_images_cmd(
        app.handle().clone(),
        "src.pdf".into(),
        "dst".into(),
        "rel".into(),
    )
    .await
    .expect_err("extract_and_save_pdf_images_cmd must reject when locked");
    assert!(
        pdf_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "got: {pdf_err}"
    );

    let office_err = extract_and_save_office_images_cmd(
        app.handle().clone(),
        "src.pptx".into(),
        "dst".into(),
        "rel".into(),
    )
    .await
    .expect_err("extract_and_save_office_images_cmd must reject when locked");
    assert!(
        office_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "got: {office_err}"
    );
}
