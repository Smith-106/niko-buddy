// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial};
use std::io::Write;
use std::path::PathBuf;

struct TempDirGuard {
    path: PathBuf,
    links: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-extimg-w3c2-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self {
            path,
            links: Vec::new(),
        }
    }

    #[cfg(unix)]
    fn register_link(&mut self, link: PathBuf) {
        self.links.push(link);
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        for link in self.links.drain(..).rev() {
            let _ = std::fs::remove_file(&link);
        }
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn make_png(width: u32, height: u32, color: [u8; 4]) -> Vec<u8> {
    let img = image::RgbaImage::from_pixel(width, height, image::Rgba(color));
    let mut buf = Vec::new();
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
        .expect("encode png");
    buf
}

#[test]
fn w3c2_progress_throttle_and_format_helpers() {
    let mut last_emit: Option<std::time::Instant> = None;
    assert!(should_emit_progress(&mut last_emit, 0, 10));
    assert!(should_emit_progress(&mut last_emit, 1, 10));
    // Middle call immediately after previous emit is throttled.
    assert!(!should_emit_progress(&mut last_emit, 5, 10));
    // Edge calls always emit.
    assert!(should_emit_progress(&mut last_emit, 10, 10));
    assert!(should_emit_progress(&mut last_emit, 3, 0));

    assert!(is_media_path("ppt/media/img1.png"));
    assert!(is_media_path("word/media/img2.jpg"));
    assert!(is_media_path("XL/MEDIA/img3.webp"));
    assert!(!is_media_path("ppt/slides/slide1.xml"));

    assert_eq!(guess_mime_from_name("a.gif").as_deref(), Some("image/gif"));
    assert_eq!(
        guess_mime_from_name("a.webp").as_deref(),
        Some("image/webp")
    );
    assert_eq!(guess_mime_from_name("a.bmp").as_deref(), Some("image/bmp"));
    assert_eq!(guess_mime_from_name("no_ext"), None);

    assert_eq!(ext_for_mime("image/png"), "png");
    assert_eq!(ext_for_mime("image/jpeg"), "jpg");
    assert_eq!(ext_for_mime("image/gif"), "gif");
    assert_eq!(ext_for_mime("image/webp"), "webp");
    assert_eq!(ext_for_mime("image/bmp"), "bmp");
    assert_eq!(ext_for_mime("application/octet-stream"), "bin");
}

#[test]
fn w3c2_save_one_image_errors_and_rel_fallback() {
    let tmp = TempDirGuard::new("save");
    let blocker = tmp.path.join("blocker");
    std::fs::write(&blocker, b"file").expect("write blocker");

    // `dest_dir` is a regular file.
    assert!(save_one_image(b"x", &blocker, &tmp.path, "img.png").is_err());

    // Invalid file name segment.
    let dest = tmp.path.join("media");
    assert!(save_one_image(b"x", &dest, &tmp.path, "../evil.png").is_err());

    // Existing directory at target file path.
    std::fs::create_dir_all(dest.join("dir.png")).expect("mkdir dir.png");
    assert!(save_one_image(b"x", &dest, &tmp.path, "dir.png").is_err());

    // Unrelated `dest_dir_relative_to` falls back to bare file name.
    let other_base = tmp.path.join("unrelated");
    let (rel, abs_path) =
        save_one_image(b"png-bytes", &dest, &other_base, "ok.png").expect("save ok");
    assert_eq!(rel, "ok.png");
    assert!(Path::new(&abs_path).is_file());

    #[cfg(unix)]
    {
        let mut tmp_unix = TempDirGuard::new("unix-save");
        let reg = tmp_unix.path.join("reg");
        std::fs::write(&reg, b"x").expect("write reg");

        // Regular file as parent triggers ENOTDIR inside `save_one_image` (`inspect '{}'`).
        let err = save_one_image(b"x", &reg.join("child"), &tmp_unix.path, "a.png")
            .expect_err("ENOTDIR expected");
        assert!(
            err.contains("inspect") || err.contains("FS_SCOPE_DENIED") || err.contains("symlink")
        );

        let dest_u = tmp_unix.path.join("media");
        std::fs::create_dir_all(&dest_u).expect("mkdir dest_u");
        let sym_file = dest_u.join("sym.png");
        std::os::unix::fs::symlink(&reg, &sym_file).expect("symlink file");
        tmp_unix.register_link(sym_file);
        assert!(save_one_image(b"x", &dest_u, &tmp_unix.path, "sym.png").is_err());
    }
}

#[test]
fn w3c2_office_pptx_slide_map_filtering_corrupt_and_progress_emit() {
    let _serial = global_test_serial();
    let (app, _win) = build_mock_app(|b| b);
    let tmp = TempDirGuard::new("pptx");
    let pptx_path = tmp.path.join("deck.pptx");
    let big1 = make_png(120, 120, [10, 20, 30, 255]);
    let big2 = make_png(120, 120, [40, 50, 60, 255]);
    let tiny = make_png(16, 16, [70, 80, 90, 255]);

    {
        let f = File::create(&pptx_path).expect("create pptx");
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();

        w.start_file("ppt/presentation.xml", opts).expect("pres");
        w.write_all(b"<p:presentation/>").expect("w pres");

        // Slide 1 rels includes a valid target and a truncated `Target="` attribute.
        w.start_file("ppt/slides/_rels/slide1.xml.rels", opts)
            .expect("rels1");
        w.write_all(
            br#"<Relationships><Relationship Target="../media/big1.png"/><Relationship Target="../not-media/x.xml"/><Relationship Target="unterminated"#,
        )
        .expect("w rels1");

        // Slide 2 rels is invalid UTF-8 and must be skipped gracefully.
        w.start_file("ppt/slides/_rels/slide2.xml.rels", opts)
            .expect("rels2");
        w.write_all(&[0xff, 0xfe, 0x80]).expect("w rels2");

        // Vector icon skipped by `guess_mime_from_name`.
        w.start_file("ppt/media/icon.svg", opts).expect("svg");
        w.write_all(b"<svg/>").expect("w svg");

        // Corrupt PNG skipped by image decode error.
        w.start_file("ppt/media/corrupt.png", opts)
            .expect("corrupt");
        w.write_all(b"not-a-valid-png").expect("w corrupt");

        // Tiny PNG filtered out by `min_width`/`min_height`.
        w.start_file("ppt/media/tiny.png", opts).expect("tiny");
        w.write_all(&tiny).expect("w tiny");

        // Two valid large images; `max_images: 1` stops after the first saved image.
        w.start_file("ppt/media/big1.png", opts).expect("big1");
        w.write_all(&big1).expect("w big1");
        w.start_file("ppt/media/big2.png", opts).expect("big2");
        w.write_all(&big2).expect("w big2");
        w.finish().expect("finish zip");
    }

    let dest = tmp.path.join("out");
    let opts = ExtractOptions {
        min_width: 100,
        min_height: 100,
        max_images: 1,
    };
    let saved = extract_and_save_office_images(
        Some(app.handle()),
        &pptx_path.to_string_lossy(),
        &dest,
        &tmp.path,
        &opts,
    )
    .expect("extract pptx");
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].page, Some(1));
    assert_eq!(saved[0].width, 120);
    assert_eq!(saved[0].height, 120);
    assert!(Path::new(&saved[0].abs_path).is_file());

    // Corrupt zip and missing zip fail cleanly.
    let bad_zip = tmp.path.join("corrupt.pptx");
    std::fs::write(&bad_zip, b"not-a-zip").expect("write bad zip");
    assert!(extract_and_save_office_images(
        Some(app.handle()),
        &bad_zip.to_string_lossy(),
        &dest,
        &tmp.path,
        &opts,
    )
    .is_err());
    assert!(extract_and_save_office_images(
        Some(app.handle()),
        &tmp.path.join("missing.pptx").to_string_lossy(),
        &dest,
        &tmp.path,
        &opts,
    )
    .is_err());
}
