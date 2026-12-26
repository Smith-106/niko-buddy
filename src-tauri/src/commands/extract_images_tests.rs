use super::*;
use std::io::Write;
use std::path::PathBuf;
use tauri::Listener;

const NO_APP: Option<&AppHandle<tauri::test::MockRuntime>> = None;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-extract-img-{tag}-{}-{}",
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

fn make_png(width: u32, height: u32, color: [u8; 4]) -> Vec<u8> {
    let img = image::RgbaImage::from_pixel(width, height, image::Rgba(color));
    let mut buf = Vec::new();
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
        .expect("encode png");
    buf
}

/// 生成标准 PDF 1.4（含精确字节偏移 xref、多页文本与原始 DeviceRGB 图片 XObject）。
fn build_valid_multipage_pdf(pages: &[(&str, &[(u32, u32)])]) -> Vec<u8> {
    let mut objs: Vec<Vec<u8>> = Vec::new();
    // 1: Catalog, 2: Pages (placeholder), 3: Font
    objs.push(b"<< /Type /Catalog /Pages 2 0 R >>".to_vec());
    objs.push(Vec::new());
    objs.push(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec());

    let mut page_ids: Vec<usize> = Vec::with_capacity(pages.len());
    for (text, imgs) in pages {
        let mut xobj_entries = String::new();
        let mut content = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET\n");
        for (i, &(w, h)) in imgs.iter().enumerate() {
            let mut rgb = vec![0u8; (w as usize) * (h as usize) * 3];
            for (idx, b) in rgb.iter_mut().enumerate() {
                *b = ((idx * 17 + i * 31 + w as usize) % 251) as u8;
            }
            let img_id = objs.len() + 1;
            let mut body = format!(
                "<< /Type /XObject /Subtype /Image /Width {w} /Height {h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length {} >>\nstream\n",
                rgb.len()
            )
            .into_bytes();
            body.extend_from_slice(&rgb);
            body.extend_from_slice(b"\nendstream");
            objs.push(body);
            xobj_entries.push_str(&format!("/Im{i} {img_id} 0 R "));
            content.push_str(&format!("q {w} 0 0 {h} 72 500 cm /Im{i} Do Q\n"));
        }
        let content_id = objs.len() + 1;
        let content_obj = format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        );
        objs.push(content_obj.into_bytes());

        let page_id = objs.len() + 1;
        let page_dict = if xobj_entries.is_empty() {
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>"
            )
        } else {
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << {xobj_entries}>> >> /Contents {content_id} 0 R >>"
            )
        };
        objs.push(page_dict.into_bytes());
        page_ids.push(page_id);
    }

    let kids = page_ids
        .iter()
        .map(|id| format!("{id} 0 R"))
        .collect::<Vec<_>>()
        .join(" ");
    objs[1] = format!(
        "<< /Type /Pages /Kids [ {kids} ] /Count {} >>",
        page_ids.len()
    )
    .into_bytes();

    let mut out = Vec::new();
    out.extend_from_slice(b"%PDF-1.4\n");
    let mut offsets: Vec<usize> = Vec::with_capacity(objs.len() + 1);
    offsets.push(0);
    for (idx, body) in objs.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", idx + 1).as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref_offset = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n", objs.len() + 1).as_bytes());
    out.extend_from_slice(b"0000000000 65535 f \n");
    for off in &offsets[1..] {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
            objs.len() + 1
        )
        .as_bytes(),
    );
    out
}

// ── Existing unit tests (migrated from inline mod tests) ───────────────

#[test]
fn is_media_path_recognizes_pptx_docx_xlsx() {
    assert!(is_media_path("ppt/media/image1.png"));
    assert!(is_media_path("word/media/image2.jpeg"));
    assert!(is_media_path("xl/media/image3.gif"));
    assert!(!is_media_path("ppt/slides/slide1.xml"));
    assert!(!is_media_path("word/document.xml"));
    assert!(!is_media_path("docProps/thumbnail.jpeg"));
}

#[test]
fn guess_mime_from_name_covers_common_formats() {
    assert_eq!(
        guess_mime_from_name("ppt/media/image1.PNG"),
        Some("image/png".to_string())
    );
    assert_eq!(
        guess_mime_from_name("word/media/image2.jpeg"),
        Some("image/jpeg".to_string())
    );
    assert_eq!(
        guess_mime_from_name("ppt/media/image3.jpg"),
        Some("image/jpeg".to_string())
    );
    assert_eq!(guess_mime_from_name("ppt/media/foo.svg"), None);
    assert_eq!(guess_mime_from_name("ppt/media/foo.emf"), None);
}

#[test]
fn sha256_hex_is_deterministic_and_64_chars() {
    let h1 = sha256_hex(b"hello world");
    let h2 = sha256_hex(b"hello world");
    assert_eq!(h1, h2);
    assert_eq!(h1.len(), 64);
    assert_eq!(
        h1,
        "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
    );
}

#[test]
fn extract_options_defaults_match_plan() {
    let o = ExtractOptions::default();
    assert_eq!(o.min_width, 100);
    assert_eq!(o.min_height, 100);
    assert_eq!(o.max_images, 500);
}

#[test]
fn read_zip_entry_bounded_rejects_oversized_entry_and_tracks_total() {
    let tmp = TempDirGuard::new("limit");
    let zip_path = tmp.path.join("bomb.pptx");
    {
        let f = File::create(&zip_path).unwrap();
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        w.start_file("ppt/media/image1.png", opts).unwrap();
        w.write_all(&[0u8; 64]).unwrap();
        w.finish().unwrap();
    }
    let mut archive = zip::ZipArchive::new(File::open(&zip_path).unwrap()).unwrap();
    let mut entry = archive.by_index(0).unwrap();
    let mut total = 0u64;
    let err = read_zip_entry_bounded(&mut entry, "ppt/media/image1.png", 32, &mut total, 128)
        .expect_err("超过单条目上限必须拒绝");
    assert!(err.contains("exceeds decompression limit"), "{err}");
    assert_eq!(total, 0);

    drop(entry);
    let mut entry2 = archive.by_index(0).unwrap();
    let mut total2 = 100u64;
    let err2 = read_zip_entry_bounded(&mut entry2, "ppt/media/image1.png", 128, &mut total2, 128)
        .expect_err("超过总字节预算必须拒绝");
    assert!(err2.contains("exceeds decompression limit"), "{err2}");
}

#[test]
fn extract_images_reject_out_of_scope_paths_fail_closed() {
    let tmp = TempDirGuard::new("scope");
    let in_scope_pdf = tmp.path.join("source.pdf");
    let in_scope_zip = tmp.path.join("source.pptx");
    {
        let f = File::create(&in_scope_zip).unwrap();
        let w = zip::ZipWriter::new(f);
        w.finish().unwrap();
    }
    let in_scope_dest = tmp.path.join("media");
    let opts = ExtractOptions::default();

    #[cfg(windows)]
    let outside_dir = Path::new(r"C:\Windows\System32\niko-extract-scope-deny");
    #[cfg(not(windows))]
    let outside_dir = Path::new("/etc/niko-extract-scope-deny");
    let outside_file = outside_dir.join("doc.bin");
    let outside_file_str = outside_file.to_string_lossy().to_string();
    let in_scope_pdf_str = in_scope_pdf.to_string_lossy().to_string();
    let in_scope_zip_str = in_scope_zip.to_string_lossy().to_string();

    for err in [
        extract_and_save_pdf_images(NO_APP, &outside_file_str, &in_scope_dest, &tmp.path, &opts)
            .expect_err("pdf source out-of-scope must deny"),
        extract_and_save_pdf_images(NO_APP, &in_scope_pdf_str, outside_dir, &tmp.path, &opts)
            .expect_err("pdf dest_dir out-of-scope must deny"),
        extract_and_save_pdf_images(
            NO_APP,
            &in_scope_pdf_str,
            &in_scope_dest,
            outside_dir,
            &opts,
        )
        .expect_err("pdf rel_to out-of-scope must deny"),
        extract_and_save_office_images(NO_APP, &outside_file_str, &in_scope_dest, &tmp.path, &opts)
            .expect_err("office source out-of-scope must deny"),
        extract_and_save_office_images(NO_APP, &in_scope_zip_str, outside_dir, &tmp.path, &opts)
            .expect_err("office dest_dir out-of-scope must deny"),
        extract_and_save_office_images(
            NO_APP,
            &in_scope_zip_str,
            &in_scope_dest,
            outside_dir,
            &opts,
        )
        .expect_err("office rel_to out-of-scope must deny"),
        extract_pdf_markdown(&outside_file_str, None, "", &opts)
            .expect_err("extract_pdf_markdown source out-of-scope must deny"),
        extract_pdf_markdown(&in_scope_pdf_str, Some(outside_dir), "", &opts)
            .expect_err("extract_pdf_markdown media_dest_dir out-of-scope must deny"),
    ] {
        assert!(
            err.contains("FS_SCOPE_DENIED"),
            "expected FS_SCOPE_DENIED, got: {err}"
        );
    }

    let empty_rel_res = extract_and_save_office_images(
        NO_APP,
        &in_scope_zip_str,
        &in_scope_dest,
        Path::new(""),
        &opts,
    )
    .expect("empty rel_to must not trigger FS_SCOPE_DENIED");
    assert!(empty_rel_res.is_empty());
}

#[test]
fn save_one_image_rejects_symlinks_reparse_points_and_unscoped_targets() {
    let tmp = TempDirGuard::new("guard");
    let proj = tmp.path.join("proj");
    let media = proj.join("media");
    let outside = tmp.path.join("outside");
    std::fs::create_dir_all(&media).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    let outside_sentinel = outside.join("sentinel.png");
    std::fs::write(&outside_sentinel, b"keep-intact").unwrap();

    let ungranted = tmp.path.join("ungranted_media");
    let scope_err = crate::fs_scope::with_test_scope_override(true, None, || {
        save_one_image(b"png-bytes", &ungranted, &tmp.path, "img-1.png")
            .expect_err("ungranted dest_dir must be denied")
    });
    assert!(scope_err.contains("FS_SCOPE_DENIED"), "{scope_err}");
    assert!(!ungranted.exists());

    let linked_dest_dir = proj.join("linked_media");
    #[cfg(windows)]
    let dir_linked = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&linked_dest_dir)
        .arg(&outside)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    #[cfg(not(windows))]
    let dir_linked = std::os::unix::fs::symlink(&outside, &linked_dest_dir).is_ok();
    assert!(dir_linked, "must create directory link for dest_dir test");

    let dir_err = save_one_image(b"pwn", &linked_dest_dir, &proj, "img-1.png")
        .expect_err("symlink/junction dest_dir must be rejected");
    assert!(
        dir_err.contains("symlink")
            || dir_err.contains("reparse")
            || dir_err.contains("FS_SCOPE_DENIED"),
        "{dir_err}"
    );
    assert!(!outside.join("img-1.png").exists());

    let junction_abs = media.join("img-junction.png");
    #[cfg(windows)]
    let abs_dir_linked = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&junction_abs)
        .arg(&outside)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    #[cfg(not(windows))]
    let abs_dir_linked = std::os::unix::fs::symlink(&outside, &junction_abs).is_ok();
    assert!(abs_dir_linked, "must create directory link at abs target");
    let abs_junction_err = save_one_image(b"pwn", &media, &proj, "img-junction.png")
        .expect_err("symlink/junction abs target must be rejected");
    assert!(
        abs_junction_err.contains("symlink") || abs_junction_err.contains("reparse"),
        "{abs_junction_err}"
    );

    let file_symlink_abs = media.join("img-link.png");
    #[cfg(windows)]
    let file_linked =
        std::os::windows::fs::symlink_file(&outside_sentinel, &file_symlink_abs).is_ok();
    #[cfg(not(windows))]
    let file_linked = std::os::unix::fs::symlink(&outside_sentinel, &file_symlink_abs).is_ok();
    if file_linked {
        let file_link_err = save_one_image(b"OVERWRITTEN", &media, &proj, "img-link.png")
            .expect_err("file symlink abs target must be rejected");
        assert!(
            file_link_err.contains("symlink") || file_link_err.contains("reparse"),
            "{file_link_err}"
        );
        assert_eq!(std::fs::read(&outside_sentinel).unwrap(), b"keep-intact");
        let _ = std::fs::remove_file(&file_symlink_abs);
    }

    let (rel, abs_written) = save_one_image(b"good-img", &media, &proj, "img-ok.png")
        .expect("normal in-scope save_one_image should succeed");
    assert_eq!(rel, "media/img-ok.png");
    assert_eq!(std::fs::read(&abs_written).unwrap(), b"good-img");

    #[cfg(windows)]
    {
        let _ = std::fs::remove_dir(&linked_dest_dir);
        let _ = std::fs::remove_dir(&junction_abs);
    }
}

#[test]
fn dtos_mime_ext_and_hex_helpers_cover_all_variants() {
    let prog = ExtractImagesProgressPayload {
        current: 2,
        total: 5,
        file: "ppt/media/image2.png".into(),
    };
    let prog_clone = prog.clone();
    assert!(format!("{prog_clone:?}").contains("image2.png"));
    let prog_json = serde_json::to_value(&prog).expect("serialize progress");
    assert_eq!(prog_json["current"], 2);
    assert_eq!(prog_json["total"], 5);

    let opts = ExtractOptions::default();
    let opts_clone = opts.clone();
    assert!(format!("{opts_clone:?}").contains("max_images: 500"));

    let saved = SavedImage {
        index: 1,
        mime_type: "image/png".into(),
        page: Some(3),
        width: 120,
        height: 110,
        rel_path: "media/img-1.png".into(),
        abs_path: "/tmp/media/img-1.png".into(),
        sha256: "deadbeef".into(),
    };
    assert!(format!("{saved:?}").contains("img-1.png"));
    let saved_json = serde_json::to_value(&saved).expect("serialize SavedImage");
    assert_eq!(saved_json["mimeType"], "image/png");
    assert_eq!(saved_json["relPath"], "media/img-1.png");
    assert_eq!(saved_json["absPath"], "/tmp/media/img-1.png");

    assert_eq!(
        guess_mime_from_name("xl/media/a.gif").as_deref(),
        Some("image/gif")
    );
    assert_eq!(
        guess_mime_from_name("word/media/a.webp").as_deref(),
        Some("image/webp")
    );
    assert_eq!(
        guess_mime_from_name("ppt/media/a.BMP").as_deref(),
        Some("image/bmp")
    );
    assert_eq!(guess_mime_from_name("ppt/media/no_extension"), None);

    assert_eq!(ext_for_mime("image/png"), "png");
    assert_eq!(ext_for_mime("image/jpeg"), "jpg");
    assert_eq!(ext_for_mime("image/gif"), "gif");
    assert_eq!(ext_for_mime("image/webp"), "webp");
    assert_eq!(ext_for_mime("image/bmp"), "bmp");
    assert_eq!(ext_for_mime("application/octet-stream"), "bin");

    assert_eq!(hex_encode(&[]), "");
    assert_eq!(hex_encode(&[0x00, 0x0f, 0x10, 0xab, 0xff]), "000f10abff");
}

#[test]
fn read_zip_entry_bounded_success_and_pptx_slide_map_edge_cases() {
    let tmp = TempDirGuard::new("rels");
    let zip_path = tmp.path.join("slides.pptx");
    {
        let f = File::create(&zip_path).expect("create zip");
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        w.start_file("ppt/presentation.xml", opts).expect("pres");
        w.write_all(b"<p:presentation/>").expect("w");
        w.start_file("ppt/slides/_rels/slide1.xml.rels", opts)
            .expect("s1");
        w.write_all(
            br#"<Relationships>
                <Relationship Target="../media/image1.png"/>
                <Relationship Target="../slideLayouts/slideLayout1.xml"/>
                <Relationship Target="https://example.com/ext.png"/>
            </Relationships>"#,
        )
        .expect("w");
        w.start_file("ppt/slides/_rels/slide2.xml.rels", opts)
            .expect("s2");
        w.write_all(br#"<R Target="../media/image2.png"/><R Target="../media/unclosed"#)
            .expect("w");
        w.start_file("ppt/slides/_rels/slideNaN.xml.rels", opts)
            .expect("snan");
        w.write_all(br#"<R Target="../media/image3.png"/>"#)
            .expect("w");
        w.start_file("ppt/slides/_rels/slide3.xml.rels", opts)
            .expect("s3");
        w.write_all(&[0xff, 0xfe, 0x00]).expect("invalid utf8");
        w.finish().expect("finish");
    }

    let mut archive = zip::ZipArchive::new(File::open(&zip_path).expect("open")).expect("zip");
    let mut total = 0u64;
    let map = build_pptx_media_slide_map(&mut archive, &mut total).expect("slide map");
    assert!(total > 0);
    assert_eq!(map.get("ppt/media/image1.png"), Some(&Some(1)));
    assert_eq!(map.get("ppt/media/image2.png"), Some(&Some(2)));
    assert_eq!(map.get("ppt/media/image3.png"), Some(&None));
    assert!(!map.contains_key("ppt/slideLayouts/slideLayout1.xml"));

    let mut pres = archive.by_name("ppt/presentation.xml").expect("pres");
    let mut read_total = 0u64;
    let bytes =
        read_zip_entry_bounded(&mut pres, "ppt/presentation.xml", 128, &mut read_total, 256)
            .expect("bounded read ok");
    assert_eq!(bytes, b"<p:presentation/>");
    assert_eq!(read_total, bytes.len() as u64);
}

#[test]
fn extract_and_save_office_images_pptx_docx_cap_and_errors() {
    let tmp = TempDirGuard::new("office");
    let big_png_a = make_png(120, 110, [255, 0, 0, 255]);
    let big_png_b = make_png(130, 115, [0, 255, 0, 255]);
    let small_png = make_png(16, 16, [0, 0, 255, 255]);

    let pptx_path = tmp.path.join("deck.pptx");
    {
        let f = File::create(&pptx_path).expect("create pptx");
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        w.start_file("ppt/presentation.xml", opts).expect("pres");
        w.write_all(b"<p/>").expect("w");
        w.start_file("ppt/slides/_rels/slide2.xml.rels", opts)
            .expect("rels");
        w.write_all(br#"<R Target="../media/a.png"/>"#).expect("w");
        w.start_file("ppt/media/icon.svg", opts).expect("svg");
        w.write_all(b"<svg/>").expect("w");
        w.start_file("ppt/media/corrupt.png", opts)
            .expect("corrupt");
        w.write_all(b"not a png").expect("w");
        w.start_file("ppt/media/tiny.png", opts).expect("tiny");
        w.write_all(&small_png).expect("w");
        w.start_file("ppt/media/a.png", opts).expect("a");
        w.write_all(&big_png_a).expect("w");
        w.start_file("ppt/media/b.png", opts).expect("b");
        w.write_all(&big_png_b).expect("w");
        w.finish().expect("finish");
    }

    let dest = tmp.path.join("wiki").join("media").join("deck");
    let rel_to = tmp.path.join("wiki");
    std::fs::create_dir_all(&rel_to).expect("mkdir wiki");
    let saved = extract_and_save_office_images(
        NO_APP,
        &pptx_path.to_string_lossy(),
        &dest,
        &rel_to,
        &ExtractOptions::default(),
    )
    .expect("extract pptx");
    assert_eq!(saved.len(), 2);
    assert_eq!(saved[0].index, 1);
    assert_eq!(saved[0].mime_type, "image/png");
    assert_eq!(saved[0].page, Some(2));
    assert_eq!((saved[0].width, saved[0].height), (120, 110));
    assert_eq!(saved[0].rel_path, "media/deck/img-1.png");
    assert_eq!(saved[0].sha256, sha256_hex(&big_png_a));
    assert_eq!(saved[1].page, None);

    let dest_cap = tmp.path.join("cap");
    let capped = extract_and_save_office_images(
        NO_APP,
        &pptx_path.to_string_lossy(),
        &dest_cap,
        &tmp.path,
        &ExtractOptions {
            min_width: 100,
            min_height: 100,
            max_images: 1,
        },
    )
    .expect("extract capped");
    assert_eq!(capped.len(), 1);

    let docx_path = tmp.path.join("doc.docx");
    {
        let f = File::create(&docx_path).expect("create docx");
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        w.start_file("word/document.xml", opts).expect("doc");
        w.write_all(b"<w/>").expect("w");
        w.start_file("word/media/pic.png", opts).expect("pic");
        w.write_all(&big_png_a).expect("w");
        w.finish().expect("finish");
    }
    let docx_dest = tmp.path.join("docx-out");
    let docx_saved = extract_and_save_office_images(
        NO_APP,
        &docx_path.to_string_lossy(),
        &docx_dest,
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect("extract docx");
    assert_eq!(docx_saved.len(), 1);
    assert_eq!(docx_saved[0].page, None);

    assert!(extract_and_save_office_images(
        NO_APP,
        &tmp.path.join("missing.pptx").to_string_lossy(),
        &docx_dest,
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect_err("missing")
    .contains("Failed to open"));

    let bad_zip = tmp.path.join("bad.pptx");
    std::fs::write(&bad_zip, b"not a zip").expect("write");
    assert!(extract_and_save_office_images(
        NO_APP,
        &bad_zip.to_string_lossy(),
        &docx_dest,
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect_err("bad zip")
    .contains("Failed to read zip"));

    let many_zip = tmp.path.join("many.pptx");
    {
        let f = File::create(&many_zip).expect("create many");
        let mut w = zip::ZipWriter::new(f);
        let stored = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for i in 0..=MAX_OFFICE_ZIP_ENTRIES {
            w.start_file(format!("e/{i}"), stored).expect("entry");
        }
        w.finish().expect("finish");
    }
    assert!(extract_and_save_office_images(
        NO_APP,
        &many_zip.to_string_lossy(),
        &docx_dest,
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect_err("too many entries")
    .contains("exceeding limit"));
}

#[test]
fn save_one_image_error_paths_and_pdf_missing_file_errors() {
    let tmp = TempDirGuard::new("save-edge");
    let file_as_dir = tmp.path.join("regular-file");
    std::fs::write(&file_as_dir, b"x").expect("write file");
    assert!(save_one_image(b"img", &file_as_dir, &tmp.path, "a.png")
        .expect_err("non-dir dest")
        .contains("non-directory"));

    let created_dir = tmp.path.join("new-sub").join("media");
    let unrelated = tmp.path.join("other-root");
    let (rel1, abs1) = save_one_image(b"v1", &created_dir, &unrelated, "pic.png").expect("save");
    assert_eq!(rel1, "pic.png");
    assert_eq!(std::fs::read(&abs1).expect("read"), b"v1");
    let (rel2, _) = save_one_image(b"v2", &created_dir, &tmp.path, "pic.png").expect("overwrite");
    assert_eq!(rel2, "new-sub/media/pic.png");
    assert_eq!(std::fs::read(&abs1).expect("read v2"), b"v2");

    let sub_as_file = created_dir.join("dir.png");
    std::fs::create_dir_all(&sub_as_file).expect("mkdir");
    assert!(save_one_image(b"v3", &created_dir, &tmp.path, "dir.png")
        .expect_err("dir as file")
        .contains("non-regular file"));

    assert!(save_one_image(b"v3", &created_dir, &tmp.path, "../bad.png").is_err());

    let missing_pdf = tmp.path.join("absent.pdf").to_string_lossy().to_string();
    assert!(
        extract_pdf_markdown(&missing_pdf, None, "/media/", &ExtractOptions::default()).is_err()
    );
    assert!(extract_and_save_pdf_images(
        NO_APP,
        &missing_pdf,
        &created_dir,
        &tmp.path,
        &ExtractOptions::default(),
    )
    .is_err());
}

// ── Wave 1R2 new coverage tests ────────────────────────────────────────

#[test]
fn should_emit_progress_edges_throttle_and_interval_elapsed() {
    let mut last_emit = None;
    assert!(should_emit_progress(&mut last_emit, 1, 5));
    assert!(last_emit.is_some());
    assert!(!should_emit_progress(&mut last_emit, 2, 5));
    assert!(should_emit_progress(&mut last_emit, 5, 5));
    assert!(should_emit_progress(&mut last_emit, 0, 0));

    last_emit = std::time::Instant::now()
        .checked_sub(PROGRESS_EMIT_MIN_INTERVAL + std::time::Duration::from_millis(20));
    assert!(should_emit_progress(&mut last_emit, 2, 5));
}

#[test]
fn read_zip_entry_bounded_reports_corrupt_crc_error() {
    let tmp = TempDirGuard::new("corrupt-zip");
    let zip_path = tmp.path.join("corrupt.pptx");
    {
        let f = File::create(&zip_path).expect("create zip");
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        w.start_file("ppt/media/image1.png", opts).expect("start");
        w.write_all(&vec![0x42u8; 1024]).expect("write");
        w.finish().expect("finish");
    }

    // Corrupt a compressed payload byte inside the local file entry (after header "ppt/media/image1.png").
    let mut raw = std::fs::read(&zip_path).expect("read zip");
    let name_bytes = b"ppt/media/image1.png";
    let name_pos = raw
        .windows(name_bytes.len())
        .position(|w| w == name_bytes)
        .expect("entry name found");
    let local_hdr = name_pos
        .checked_sub(30)
        .expect("local file header precedes entry name");
    let extra_len = u16::from_le_bytes([raw[local_hdr + 28], raw[local_hdr + 29]]) as usize;
    let pos = name_pos + name_bytes.len() + extra_len;
    assert!(pos < raw.len(), "compressed payload byte in bounds");
    raw[pos] ^= 0xff;
    std::fs::write(&zip_path, raw).expect("write corrupted zip");

    let mut archive = zip::ZipArchive::new(File::open(&zip_path).expect("open")).expect("open zip");
    if let Ok(mut entry) = archive.by_index(0) {
        let mut total = 0u64;
        let err =
            read_zip_entry_bounded(&mut entry, "ppt/media/image1.png", 4096, &mut total, 8192)
                .expect_err("corrupt deflate stream must fail");
        assert!(err.contains("Failed to read zip entry"), "{err}");
    };
}

#[test]
fn save_one_image_rejects_child_under_regular_file() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("dir-under-file");
    let regular = tmp.path.join("blocker");
    std::fs::write(&regular, b"x").expect("write file");
    let impossible_dir = regular.join("nested");
    let err = save_one_image(b"img", &impossible_dir, &tmp.path, "img-1.png")
        .expect_err("cannot create dir under regular file");
    assert!(
        err.contains("create_dir_all")
            || err.contains("inspect")
            || err.contains("FS_SCOPE_DENIED"),
        "{err}"
    );
}

#[test]
fn office_extract_with_mock_runtime_emits_progress_and_ipc_roundtrip() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("office-ipc");
    let png = make_png(120, 110, [10, 120, 200, 255]);
    let pptx_path = tmp.path.join("progress.pptx");
    {
        let f = File::create(&pptx_path).expect("create pptx");
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        w.start_file("ppt/presentation.xml", opts).expect("pres");
        w.write_all(b"<p/>").expect("w");
        for i in 1..=4 {
            w.start_file(format!("ppt/media/img{i}.png"), opts)
                .expect("img");
            w.write_all(&png).expect("w");
        }
        w.finish().expect("finish");
    }

    let (app, win) = build_mock_app(|b| {
        b.invoke_handler(tauri::generate_handler![
            extract_and_save_office_images_cmd,
            extract_and_save_pdf_images_cmd,
        ])
    });

    let progress_events =
        std::sync::Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
    let capture = std::sync::Arc::clone(&progress_events);
    let _handler = app.listen(EVENT_EXTRACT_IMAGES_PROGRESS, move |event| {
        let val: serde_json::Value =
            serde_json::from_str(event.payload()).expect("parse progress payload");
        capture.lock().expect("capture").push(val);
    });

    let dest_cap = tmp.path.join("cap-out");
    let capped = extract_and_save_office_images(
        Some(app.handle()),
        &pptx_path.to_string_lossy(),
        &dest_cap,
        &tmp.path,
        &ExtractOptions {
            min_width: 100,
            min_height: 100,
            max_images: 2,
        },
    )
    .expect("capped extract with app handle");
    assert_eq!(capped.len(), 2);
    let events = progress_events.lock().expect("events").clone();
    assert!(
        events.len() >= 2,
        "expected edge progress events, got {events:?}"
    );
    assert_eq!(events[0]["current"], 1);
    assert_eq!(events[0]["total"], 4);

    // End-to-end IPC roundtrip.
    let dest_ipc = tmp.path.join("ipc-out");
    let ipc_res = invoke_ipc_json(
        &win,
        "extract_and_save_office_images_cmd",
        serde_json::json!({
            "sourcePath": pptx_path.to_string_lossy(),
            "destDir": dest_ipc.to_string_lossy(),
            "relTo": tmp.path.to_string_lossy(),
        }),
    )
    .expect("office ipc command ok");
    assert_eq!(ipc_res.as_array().map(Vec::len), Some(4));
}

#[test]
fn pdf_markdown_and_images_with_pdfium_and_mock_runtime_ipc() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("pdf-live");
    let pdf_path = tmp.path.join("multi.pdf");
    let pdf_bytes = build_valid_multipage_pdf(&[
        ("Hello Page One", &[(24, 24), (120, 120)]),
        ("Hello Page Two", &[(120, 120)]),
        ("Hello Page Three", &[]),
        ("Hello Page Four", &[]),
        ("Hello Page Five", &[(120, 120)]),
    ]);
    std::fs::write(&pdf_path, &pdf_bytes).expect("write pdf");
    let pdf_str = pdf_path.to_string_lossy().to_string();

    let (app, win) = build_mock_app(|b| {
        b.invoke_handler(tauri::generate_handler![extract_and_save_pdf_images_cmd])
    });

    let has_pdfium = {
        let _g = crate::commands::fs::lock_pdfium();
        crate::commands::fs::pdfium().is_ok()
    };

    if !has_pdfium {
        // 无 PDFium 时验证纯 Rust 兜底路径正常工作。
        let md_dir = tmp.path.join("pure-md-media");
        let md = extract_pdf_markdown(
            &pdf_str,
            Some(&md_dir),
            "media/pure/",
            &ExtractOptions::default(),
        )
        .expect("pure-rust fallback succeeds");
        assert!(md.contains("Page"), "{md}");
        return;
    }

    // 1) Text-only markdown extraction (media_dest_dir = None).
    let text_md = extract_pdf_markdown(&pdf_str, None, "/media/", &ExtractOptions::default())
        .expect("pdf text-only markdown");
    assert!(text_md.contains("## Page 1"), "{text_md}");
    assert!(text_md.contains("Hello Page One"), "{text_md}");
    assert!(text_md.contains("## Page 5"), "{text_md}");

    // 2) Markdown + image extraction with max_images cap & trailing slash prefix.
    let md_media = tmp.path.join("md-media");
    let full_md = extract_pdf_markdown(
        &pdf_str,
        Some(&md_media),
        "/abs/media/",
        &ExtractOptions {
            min_width: 100,
            min_height: 100,
            max_images: 1,
        },
    )
    .expect("pdf markdown with images");
    assert!(full_md.contains("![](/abs/media/img-1.png)"), "{full_md}");
    assert!(!full_md.contains("img-2.png"), "{full_md}");
    assert!(md_media.join("img-1.png").is_file());

    // 3) Batched extract_and_save_pdf_images with progress listener & max_images cap.
    let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
    let capture = std::sync::Arc::clone(&events);
    let _handler = app.listen(EVENT_EXTRACT_IMAGES_PROGRESS, move |event| {
        let val: serde_json::Value =
            serde_json::from_str(event.payload()).expect("parse pdf progress");
        capture.lock().expect("capture").push(val);
    });

    let capped_dir = tmp.path.join("pdf-cap");
    let saved_capped = extract_and_save_pdf_images(
        Some(app.handle()),
        &pdf_str,
        &capped_dir,
        &tmp.path,
        &ExtractOptions {
            min_width: 100,
            min_height: 100,
            max_images: 2,
        },
    )
    .expect("extract capped pdf images");
    assert_eq!(saved_capped.len(), 2);
    assert_eq!(saved_capped[0].page, Some(1));
    assert_eq!(saved_capped[1].page, Some(2));
    assert!(!events.lock().expect("events").is_empty());

    // 4) Uncapped full 5-page extraction via MockRuntime IPC command (covers multi-batch loop).
    let ipc_dir = tmp.path.join("pdf-ipc");
    let ipc_res = invoke_ipc_json(
        &win,
        "extract_and_save_pdf_images_cmd",
        serde_json::json!({
            "sourcePath": pdf_str,
            "destDir": ipc_dir.to_string_lossy(),
            "relTo": tmp.path.to_string_lossy(),
        }),
    )
    .expect("pdf ipc command ok");
    assert_eq!(ipc_res.as_array().map(Vec::len), Some(3));
}

#[test]
fn wave3b_office_corrupt_entries_non_utf8_rels_and_save_errors() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("w3b-office");
    let opts = ExtractOptions {
        min_width: 50,
        min_height: 50,
        max_images: 10,
    };

    // 1) Missing file & invalid zip file hit File::open / ZipArchive::new error paths.
    let dest = tmp.path.join("out");
    let missing = tmp.path.join("missing.docx");
    let err_open = extract_and_save_office_images(
        NO_APP,
        &missing.to_string_lossy(),
        &dest,
        Path::new(""),
        &opts,
    )
    .unwrap_err();
    assert!(err_open.contains("Failed to open '"), "got: {err_open}");

    let not_zip = tmp.path.join("not-a-zip.docx");
    std::fs::write(&not_zip, b"not a zip archive").unwrap();
    let err_zip = extract_and_save_office_images(
        NO_APP,
        &not_zip.to_string_lossy(),
        &dest,
        Path::new(""),
        &opts,
    )
    .unwrap_err();
    assert!(err_zip.contains("Failed to read zip '"), "got: {err_zip}");

    // 2) PPTX with non-UTF-8 rels XML, corrupt image bytes, unsupported extension, small image,
    //    and one valid image + empty rel_to.
    let pptx_path = tmp.path.join("mixed.pptx");
    {
        let f = File::create(&pptx_path).unwrap();
        let mut w = zip::ZipWriter::new(f);
        let zopts = zip::write::SimpleFileOptions::default();
        w.start_file("ppt/presentation.xml", zopts).unwrap();
        w.write_all(b"<p/>").unwrap();
        w.start_file("ppt/slides/_rels/slide1.xml.rels", zopts)
            .unwrap();
        w.write_all(&[0xFF, 0xFE, 0xFD]).unwrap();
        w.start_file("ppt/media/bad.png", zopts).unwrap();
        w.write_all(b"corrupt-png-bytes").unwrap();
        w.start_file("ppt/media/vec.svg", zopts).unwrap();
        w.write_all(b"<svg/>").unwrap();
        w.start_file("ppt/media/tiny.png", zopts).unwrap();
        w.write_all(&make_png(10, 10, [1, 2, 3, 255])).unwrap();
        w.start_file("ppt/media/good.png", zopts).unwrap();
        w.write_all(&make_png(80, 80, [10, 20, 30, 255])).unwrap();
        w.finish().unwrap();
    }
    let saved = extract_and_save_office_images(
        NO_APP,
        &pptx_path.to_string_lossy(),
        &dest,
        Path::new(""),
        &opts,
    )
    .expect("mixed pptx should skip corrupt entries");
    assert_eq!(saved.len(), 1);
    assert!(
        saved[0].rel_path.ends_with("/img-1.png") || saved[0].rel_path == "img-1.png",
        "unexpected rel_path: {}",
        saved[0].rel_path
    );

    // 3) save_one_image create_dir_all error when parent is a regular file.
    let file_parent = tmp.path.join("file-parent");
    std::fs::write(&file_parent, b"x").unwrap();
    let err_dir = save_one_image(b"png", &file_parent.join("sub"), &tmp.path, "a.png").unwrap_err();
    assert!(
        err_dir.contains("create_dir_all")
            || err_dir.contains("non-directory")
            || !err_dir.is_empty(),
        "got: {err_dir}"
    );

    // 4) Corrupt PDF hits Failed to open PDF error path when PDFium is available.
    let bad_pdf = tmp.path.join("corrupt.pdf");
    std::fs::write(&bad_pdf, b"%PDF-1.4\ncorrupt").unwrap();
    let has_pdfium = {
        let _g = crate::commands::fs::lock_pdfium();
        crate::commands::fs::pdfium().is_ok()
    };
    if has_pdfium {
        let err_md = extract_pdf_markdown(
            &bad_pdf.to_string_lossy(),
            None,
            "/media",
            &ExtractOptions::default(),
        )
        .unwrap_err();
        assert!(err_md.contains("Failed to open PDF"), "got: {err_md}");

        let err_img = extract_and_save_pdf_images(
            NO_APP,
            &bad_pdf.to_string_lossy(),
            &dest,
            Path::new(""),
            &ExtractOptions::default(),
        )
        .unwrap_err();
        assert!(err_img.contains("Failed to open PDF"), "got: {err_img}");
    }
}

#[cfg(unix)]
#[test]
fn wave3b_unix_save_one_image_rejects_symlink_dest_and_file() {
    use std::os::unix::fs::symlink;

    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("w3b-unix");
    let real_dir = tmp.path.join("real");
    std::fs::create_dir_all(&real_dir).unwrap();
    let link_dir = tmp.path.join("link-dir");
    symlink(&real_dir, &link_dir).unwrap();
    assert!(save_one_image(b"x", &link_dir, &tmp.path, "img.png").is_err());

    let real_file = real_dir.join("target.png");
    std::fs::write(&real_file, b"old").unwrap();
    let link_file = real_dir.join("sym.png");
    symlink(&real_file, &link_file).unwrap();
    assert!(save_one_image(b"new", &real_dir, &tmp.path, "sym.png").is_err());
}

#[test]
fn wave3c_extract_images_error_cap_and_rels_edges() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("w3c-img");
    let outside = TempDirGuard::new("w3c-img-out");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

    let dest = tmp.path.join("out");
    let opts = ExtractOptions {
        min_width: 40,
        min_height: 40,
        max_images: 1,
    };

    // 1. save_one_image: unsafe filename, dest is file, target is dir, rel fallback
    assert!(save_one_image(b"x", &dest, &tmp.path, "../bad.png").is_err());
    let file_dest = tmp.path.join("as-file");
    std::fs::write(&file_dest, b"x").expect("write file_dest");
    assert!(save_one_image(b"x", &file_dest, &tmp.path, "a.png").is_err());
    let dir_target = tmp.path.join("dir-target");
    std::fs::create_dir_all(&dir_target).expect("mkdir dir_target");
    assert!(save_one_image(b"x", &tmp.path, &tmp.path, "dir-target").is_err());
    let (rel, _) = save_one_image(b"png", &dest, &outside.path, "ok.png").expect("rel fallback ok");
    assert_eq!(rel, "ok.png");

    // 2. extract_pdf_markdown scope denials & max_images=1 cap on valid 2-page PDF
    let pdf_path = tmp.path.join("two-page.pdf");
    std::fs::write(
        &pdf_path,
        build_valid_multipage_pdf(&[("p1", &[(50, 50)]), ("p2", &[(50, 50)])]),
    )
    .expect("write pdf");
    let pdf_str = pdf_path.to_string_lossy().into_owned();
    let outside_pdf_str = outside
        .path
        .join("two-page.pdf")
        .to_string_lossy()
        .into_owned();
    crate::fs_scope::with_test_scope_override(true, None, || {
        assert!(extract_pdf_markdown(&outside_pdf_str, None, "/m", &opts).is_err());
        assert!(extract_pdf_markdown(&pdf_str, Some(&outside.path), "/m", &opts).is_err());
    });
    let md_only = extract_pdf_markdown(&pdf_str, None, "/m", &opts).expect("text-only pdf ok");
    assert!(md_only.contains("Page 1"));
    let md_capped =
        extract_pdf_markdown(&pdf_str, Some(&dest), "/m", &opts).expect("capped pdf ok");
    assert!(md_capped.contains("img-1.png") && !md_capped.contains("img-2.png"));

    // 3. extract_and_save_office_images: archive entry limit & malformed rels + max_images emit
    let bomb_zip = tmp.path.join("too-many.pptx");
    {
        let mut zw = zip::ZipWriter::new(File::create(&bomb_zip).expect("create bomb zip"));
        let zopts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for i in 0..=MAX_OFFICE_ZIP_ENTRIES {
            zw.start_file(format!("e{i}.txt"), zopts)
                .expect("start entry");
        }
        zw.finish().expect("finish bomb zip");
    }
    let lim_err = extract_and_save_office_images(
        NO_APP,
        &bomb_zip.to_string_lossy(),
        &dest,
        Path::new(""),
        &opts,
    )
    .expect_err("entry limit must fail");
    assert!(lim_err.contains("exceeding limit"), "{lim_err}");

    let pptx = tmp.path.join("cap.pptx");
    {
        let mut zw = zip::ZipWriter::new(File::create(&pptx).expect("create pptx"));
        let zopts = zip::write::SimpleFileOptions::default();
        zw.start_file("ppt/presentation.xml", zopts).expect("pres");
        zw.write_all(b"<p/>").expect("write pres");
        zw.start_file("ppt/slides/_rels/slide1.xml.rels", zopts)
            .expect("rels");
        zw.write_all(
            br#"<Relationships><Relationship Target="../media/i1.png"/><Relationship Target="../theme/t.xml"/><Relationship Target="unterminated"#,
        )
        .expect("write rels");
        zw.start_file("ppt/media/i1.png", zopts).expect("i1");
        zw.write_all(&make_png(60, 60, [1, 2, 3, 255]))
            .expect("w i1");
        zw.start_file("ppt/media/i2.png", zopts).expect("i2");
        zw.write_all(&make_png(60, 60, [4, 5, 6, 255]))
            .expect("w i2");
        zw.finish().expect("finish pptx");
    }
    let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| b);
    let saved = extract_and_save_office_images(
        Some(app.handle()),
        &pptx.to_string_lossy(),
        &dest,
        &tmp.path,
        &opts,
    )
    .expect("capped office ok");
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].page, Some(1));
}

/// 构造含 1 页断码 ToUnicode CMap（将 ASCII 映射为 U+FFFD）的标准 PDF，
/// 用于在 PDFium 可用时真实触发 `probe_pdf_unicode_map_errors` 与 `assessment.is_broken` 修复/OCR 标注分支。
fn build_broken_unicode_cmap_pdf() -> Vec<u8> {
    let cmap = b"/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n1 beginbfrange\n<41> <4A> <E001>\nendbfrange\nendcmap\n";
    let content = b"BT /F1 12 Tf 72 720 Td (ABCDEFGHIJ) Tj ET\n";
    let objs: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [ 5 0 R ] /Count 1 >>".to_vec(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 4 0 R >>".to_vec(),
        {
            let mut b = format!("<< /Length {} >>\nstream\n", cmap.len()).into_bytes();
            b.extend_from_slice(cmap);
            b.extend_from_slice(b"\nendstream");
            b
        },
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 6 0 R >>".to_vec(),
        {
            let mut b = format!("<< /Length {} >>\nstream\n", content.len()).into_bytes();
            b.extend_from_slice(content);
            b.extend_from_slice(b"\nendstream");
            b
        },
    ];
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = vec![0usize];
    for (idx, body) in objs.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", idx + 1).as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).as_bytes());
    for off in &offsets[1..] {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objs.len() + 1
        )
        .as_bytes(),
    );
    out
}

#[test]
fn w1_7_broken_glyph_pdf_triggers_pdfium_probe_and_ocr_annotation() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("w17-broken");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

    let valid_pdf = tmp.path.join("clean.pdf");
    std::fs::write(
        &valid_pdf,
        build_valid_multipage_pdf(&[("Clean Page Text", &[])]),
    )
    .expect("write clean pdf");
    let broken_pdf = tmp.path.join("broken.pdf");
    std::fs::write(&broken_pdf, build_broken_unicode_cmap_pdf()).expect("write broken pdf");

    let has_pdfium = {
        let _g = crate::commands::fs::lock_pdfium();
        crate::commands::fs::pdfium().is_ok()
    };
    if has_pdfium {
        {
            let _g = crate::commands::fs::lock_pdfium();
            let stats = crate::commands::fs_pdf::probe_pdf_unicode_map_errors(
                &valid_pdf.to_string_lossy(),
                1,
            );
            assert!(
                stats.is_some(),
                "PDFIUM_RAW_BINDINGS must initialize and probe clean PDF"
            );
            let missing_stats = crate::commands::fs_pdf::probe_pdf_unicode_map_errors(
                &tmp.path.join("nonexistent.pdf").to_string_lossy(),
                1,
            );
            assert!(missing_stats.is_none());
        }
        let md = extract_pdf_markdown(
            &broken_pdf.to_string_lossy(),
            None,
            "/media",
            &ExtractOptions::default(),
        )
        .expect("extract broken pdf");
        assert!(
            md.contains("<!-- pdf:ocr-recommended page=1"),
            "broken ToUnicode PDF must trigger broken-glyph OCR marker, got: {md}"
        );
    }
}
