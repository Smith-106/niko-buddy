// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io::Write;
use std::path::PathBuf;

const NO_APP: Option<&AppHandle<tauri::test::MockRuntime>> = None;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-extimg-w3c5-{tag}-{}-{}",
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

fn corrupt_lfh_magic_for_entry(raw: &mut [u8], entry_name: &str) -> bool {
    let name_bytes = entry_name.as_bytes();
    let limit = raw.len().saturating_sub(30 + name_bytes.len());
    for i in 0..=limit {
        if raw[i..i + 4] == [0x50, 0x4b, 0x03, 0x04]
            && raw[i + 30..i + 30 + name_bytes.len()] == *name_bytes
        {
            raw[i..i + 4].copy_from_slice(&[0x00, 0x00, 0x00, 0x00]);
            return true;
        }
    }
    false
}

#[test]
fn w3c5_office_corrupt_lfh_skips_rels_and_media_entries() {
    let tmp = TempDirGuard::new("lfh");
    let rels_name = "ppt/slides/_rels/slide1.xml.rels";
    let media_name = "ppt/media/image1.png";

    let mut raw_zip = Vec::new();
    {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(&mut raw_zip));
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        w.start_file("ppt/presentation.xml", opts)
            .expect("start pres");
        w.write_all(b"<p:presentation/>").expect("write pres");
        w.start_file(rels_name, opts).expect("start rels");
        w.write_all(b"<Relationships/>").expect("write rels");
        w.start_file(media_name, opts).expect("start media");
        w.write_all(b"fake-png-bytes").expect("write media");
        w.finish().expect("finish zip");
    }
    assert!(
        corrupt_lfh_magic_for_entry(&mut raw_zip, rels_name),
        "rels LFH should be patched"
    );
    assert!(
        corrupt_lfh_magic_for_entry(&mut raw_zip, media_name),
        "media LFH should be patched"
    );

    let pptx_path = tmp.path.join("corrupt-lfh.pptx");
    std::fs::write(&pptx_path, &raw_zip).expect("write pptx");

    let out_dir = tmp.path.join("out");
    let saved = extract_and_save_office_images(
        NO_APP,
        &pptx_path.to_string_lossy(),
        &out_dir,
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect("corrupt LFH entries are skipped cleanly");
    assert!(saved.is_empty(), "expected no saved images: {saved:?}");
}

#[test]
fn w3c5_save_one_image_enforces_scope_and_rejects_child_under_file() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("save-err");
    let out_dir = tmp.path.join("out");

    // Cross-platform scope denial.
    crate::fs_scope::with_test_scope_override(true, None, || {
        let err = save_one_image(b"png", &out_dir, &tmp.path, "img-1.png")
            .expect_err("strict scope must deny save_one_image");
        assert!(err.contains("FS_SCOPE_DENIED"), "{err}");
    });
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

    // Non-directory parent triggers ENOTDIR (L483 on Unix) or create_dir_all error cross-platform.
    let blocker = tmp.path.join("blocker.txt");
    std::fs::write(&blocker, b"not-a-dir").expect("write blocker");
    let child_dir = blocker.join("sub");
    let err_parent = save_one_image(b"png", &child_dir, &tmp.path, "img-1.png")
        .expect_err("dest_dir under regular file must fail");
    assert!(
        err_parent.contains("inspect")
            || err_parent.contains("create_dir_all")
            || err_parent.contains("Not a directory")
            || err_parent.contains("not a directory")
            || err_parent.contains("failed to inspect")
            || err_parent.contains("FS_SCOPE_DENIED"),
        "unexpected err: {err_parent}"
    );

    let err_file_dest = save_one_image(b"png", &blocker, &tmp.path, "img-1.png")
        .expect_err("regular file dest_dir must fail");
    assert!(err_file_dest.contains("non-directory"), "{err_file_dest}");
}

fn w3c8_make_png(width: u32, height: u32) -> Vec<u8> {
    let img = image::RgbaImage::from_pixel(width, height, image::Rgba([40, 80, 120, 255]));
    let mut buf = Vec::new();
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
        .expect("encode png");
    buf
}

fn w3c8_minimal_text_pdf(text: &str) -> Vec<u8> {
    let content = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET\n");
    let objs = [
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
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_off}\n%%EOF\n",
            objs.len() + 1
        )
        .as_bytes(),
    );
    out
}

#[test]
fn w3c8_should_emit_progress_all_branches() {
    let mut last_emit: Option<std::time::Instant> = None;
    // None + edge (current == 1)
    assert!(should_emit_progress(&mut last_emit, 1, 5));
    assert!(last_emit.is_some());
    // Throttled non-edge
    assert!(!should_emit_progress(&mut last_emit, 2, 5));
    // Edges: current <= 1, total == 0, current >= total
    assert!(should_emit_progress(&mut last_emit, 0, 5));
    assert!(should_emit_progress(&mut last_emit, 2, 0));
    assert!(should_emit_progress(&mut last_emit, 5, 5));
    // Due after elapsed interval
    let past = std::time::Instant::now()
        .checked_sub(PROGRESS_EMIT_MIN_INTERVAL + std::time::Duration::from_millis(10));
    match past {
        Some(t) => last_emit = Some(t),
        None => {
            std::thread::sleep(PROGRESS_EMIT_MIN_INTERVAL + std::time::Duration::from_millis(10))
        }
    }
    assert!(should_emit_progress(&mut last_emit, 2, 5));
}

#[test]
fn w3c8_pdf_fallback_and_encode_save_helpers() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("w3c8-pdf-fb");
    let pdf_path = tmp.path.join("fb.pdf");
    std::fs::write(&pdf_path, w3c8_minimal_text_pdf("W3C8Fallback")).expect("write pdf");

    // L158-170: direct pure-Rust fallback on Err("sim".into()).
    let guard = crate::commands::fs::lock_pdfium();
    let md = extract_pdf_markdown_with_pdfium(
        &pdf_path.to_string_lossy(),
        None,
        "/media",
        &ExtractOptions::default(),
        guard,
        Err("sim".into()),
    )
    .expect("pure-Rust fallback should succeed");
    assert!(md.contains("W3C8Fallback"), "{md}");

    // L122-138: encode_and_save_markdown_image handles PNG encode failure and save failure.
    let mut idx = 0u32;
    let hdr = image::DynamicImage::ImageRgb32F(image::Rgb32FImage::new(4, 4));
    assert!(encode_and_save_markdown_image(&hdr, 1, &tmp.path, "/media", &mut idx).is_none());
    assert_eq!(idx, 0);

    let blocker = tmp.path.join("blocker");
    std::fs::write(&blocker, b"file").expect("write blocker");
    let ok_img = image::DynamicImage::ImageRgba8(image::RgbaImage::new(4, 4));
    crate::fs_scope::with_test_scope_override(false, None, || {
        assert!(encode_and_save_markdown_image(&ok_img, 1, &blocker, "/media", &mut idx).is_none());
    });
}

#[test]
fn w3c8_office_limits_non_utf8_rels_and_media_filters() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("w3c8-office");

    crate::fs_scope::with_test_scope_override(false, None, || {
        // L849-854: > 4096 zip entries rejected.
        let many_path = tmp.path.join("many.pptx");
        {
            let f = File::create(&many_path).expect("create many.pptx");
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            for i in 0..=MAX_OFFICE_ZIP_ENTRIES {
                w.start_file(format!("e{i}.txt"), opts)
                    .expect("start entry");
            }
            w.finish().expect("finish many.pptx");
        }
        let err_many = extract_and_save_office_images(
            NO_APP,
            &many_path.to_string_lossy(),
            &tmp.path.join("out-many"),
            &tmp.path,
            &ExtractOptions::default(),
        )
        .expect_err("over 4096 entries must fail");
        assert!(err_many.contains("exceeding limit"), "{err_many}");

        // L405-407 & L912-933: non-UTF-8 .rels skipped, .svg/corrupt/tiny skipped, valid image saved.
        let mix_path = tmp.path.join("mix.pptx");
        let tiny_png = w3c8_make_png(16, 16);
        let ok_png = w3c8_make_png(120, 120);
        {
            let f = File::create(&mix_path).expect("create mix.pptx");
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            w.start_file("ppt/presentation.xml", opts).expect("pres");
            w.write_all(b"<p:presentation/>").expect("w pres");
            w.start_file("ppt/slides/_rels/slide1.xml.rels", opts)
                .expect("rels");
            w.write_all(&[0xff, 0xfe, 0x80]).expect("w non-utf8 rels");
            w.start_file("ppt/media/icon.svg", opts).expect("svg");
            w.write_all(b"<svg/>").expect("w svg");
            w.start_file("ppt/media/corrupt.png", opts)
                .expect("corrupt");
            w.write_all(b"not-a-valid-png").expect("w corrupt");
            w.start_file("ppt/media/tiny.png", opts).expect("tiny");
            w.write_all(&tiny_png).expect("w tiny");
            w.start_file("ppt/media/ok.png", opts).expect("ok");
            w.write_all(&ok_png).expect("w ok");
            w.finish().expect("finish mix.pptx");
        }
        let saved = extract_and_save_office_images(
            NO_APP,
            &mix_path.to_string_lossy(),
            &tmp.path.join("out-mix"),
            &tmp.path,
            &ExtractOptions::default(),
        )
        .expect("mixed pptx extraction should succeed");
        assert_eq!(saved.len(), 1, "{saved:?}");
        assert_eq!(saved[0].width, 120);
        assert_eq!(saved[0].height, 120);
        assert_eq!(saved[0].page, None);

        // L520-525: abs target path is a directory.
        let out_abs_dir = tmp.path.join("out-abs-dir");
        std::fs::create_dir_all(out_abs_dir.join("img-1.png")).expect("mkdir abs dir");
        let err_abs_dir = save_one_image(b"png", &out_abs_dir, &tmp.path, "img-1.png")
            .expect_err("directory at abs path must fail");
        assert!(err_abs_dir.contains("non-regular file"), "{err_abs_dir}");
    });
}

#[cfg(unix)]
#[test]
fn w3c8_unix_save_one_image_symlink_and_readonly_dir() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeRestoreGuard(Vec<(PathBuf, u32)>);
    impl ModeRestoreGuard {
        fn new() -> Self {
            Self(Vec::new())
        }
        fn set_mode(&mut self, path: &Path, mode: u32) {
            let orig = std::fs::metadata(path)
                .expect("stat before chmod")
                .permissions()
                .mode();
            self.0.push((path.to_path_buf(), orig));
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
                .expect("chmod path");
        }
    }
    impl Drop for ModeRestoreGuard {
        fn drop(&mut self) {
            for (path, mode) in self.0.drain(..).rev() {
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode));
            }
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("w3c8-unix-save");
    let mut modes = ModeRestoreGuard::new();
    let outside = tmp.path.join("outside");
    std::fs::create_dir_all(&outside).expect("mkdir outside");
    let victim = outside.join("victim.png");
    std::fs::write(&victim, b"keep").expect("write victim");

    crate::fs_scope::with_test_scope_override(false, None, || {
        // L488-502: symlink dest_dir rejected.
        let sym_dest = tmp.path.join("sym-dest");
        symlink(&outside, &sym_dest).expect("symlink dest_dir");
        let err_sym_dir = save_one_image(b"png", &sym_dest, &tmp.path, "img-1.png")
            .expect_err("symlink dest_dir must be rejected");
        assert!(!err_sym_dir.is_empty());

        // L516-526: symlink abs target rejected without touching victim.
        let ok_dest = tmp.path.join("ok-dest");
        std::fs::create_dir_all(&ok_dest).expect("mkdir ok_dest");
        symlink(&victim, ok_dest.join("img-1.png")).expect("symlink abs");
        let err_sym_abs = save_one_image(b"overwrite", &ok_dest, &tmp.path, "img-1.png")
            .expect_err("symlink abs must be rejected");
        assert!(!err_sym_abs.is_empty());
        assert_eq!(std::fs::read(&victim).expect("read victim"), b"keep");

        // L534: write fails in chmod 0o555 dest_dir (non-root only).
        let ro_dest = tmp.path.join("ro-dest");
        std::fs::create_dir_all(&ro_dest).expect("mkdir ro_dest");
        modes.set_mode(&ro_dest, 0o555);
        let probe = ro_dest.join(".probe");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            return;
        }
        let err_ro = save_one_image(b"png", &ro_dest, &tmp.path, "img-1.png")
            .expect_err("0o555 dest_dir must fail write");
        assert!(err_ro.contains("write"), "{err_ro}");
    });
}
