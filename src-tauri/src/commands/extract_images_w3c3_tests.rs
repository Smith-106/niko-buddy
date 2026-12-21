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
            "nb-extimg-w3c3-{tag}-{}-{}",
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

fn write_zero_stream<W: Write>(writer: &mut W, total_bytes: u64) {
    let chunk = [0u8; 64 * 1024];
    let mut remaining = total_bytes;
    while remaining > 0 {
        let take = remaining.min(chunk.len() as u64) as usize;
        writer.write_all(&chunk[..take]).expect("write zeros");
        remaining -= take as u64;
    }
}

fn build_minimal_image_pdf(w: u32, h: u32) -> Vec<u8> {
    let mut objs: Vec<Vec<u8>> = Vec::new();
    objs.push(b"<< /Type /Catalog /Pages 2 0 R >>".to_vec());
    objs.push(b"<< /Type /Pages /Kids [ 6 0 R ] /Count 1 >>".to_vec());
    objs.push(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec());

    let rgb = vec![120u8; (w as usize) * (h as usize) * 3];
    let mut img_body = format!(
        "<< /Type /XObject /Subtype /Image /Width {w} /Height {h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length {} >>\nstream\n",
        rgb.len()
    )
    .into_bytes();
    img_body.extend_from_slice(&rgb);
    img_body.extend_from_slice(b"\nendstream");
    objs.push(img_body);

    let content =
        format!("BT /F1 12 Tf 72 720 Td (Hello) Tj ET\nq {w} 0 0 {h} 72 500 cm /Im0 Do Q\n");
    objs.push(
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        )
        .into_bytes(),
    );
    objs.push(
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>"
            .to_vec(),
    );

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
fn w3c3_office_rejects_too_many_zip_entries() {
    let tmp = TempDirGuard::new("too-many");
    let zip_path = tmp.path.join("many.docx");
    {
        let f = File::create(&zip_path).expect("create zip");
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        for i in 0..=MAX_OFFICE_ZIP_ENTRIES {
            w.start_file(format!("e{i}.txt"), opts)
                .expect("start entry");
        }
        w.finish().expect("finish zip");
    }
    let err = extract_and_save_office_images(
        NO_APP,
        &zip_path.to_string_lossy(),
        &tmp.path.join("out"),
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect_err("entry limit exceeded must fail");
    assert!(err.contains("exceeding limit"), "{err}");
}

#[test]
fn w3c3_office_rejects_oversized_deflated_rels_and_media() {
    let tmp = TempDirGuard::new("oversize");
    let deflated = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);

    // 1) Oversized slide rels XML (`MAX_RELS_XML_BYTES + 1`).
    let bad_rels_pptx = tmp.path.join("huge-rels.pptx");
    {
        let f = File::create(&bad_rels_pptx).expect("create pptx");
        let mut w = zip::ZipWriter::new(f);
        w.start_file("ppt/presentation.xml", deflated)
            .expect("pres");
        w.write_all(b"<p:presentation/>").expect("w pres");
        w.start_file("ppt/slides/_rels/slide1.xml.rels", deflated)
            .expect("rels");
        write_zero_stream(&mut w, MAX_RELS_XML_BYTES + 1);
        w.finish().expect("finish pptx");
    }
    let rels_err = extract_and_save_office_images(
        NO_APP,
        &bad_rels_pptx.to_string_lossy(),
        &tmp.path.join("out1"),
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect_err("oversized rels must fail");
    assert!(
        rels_err.contains("exceeds decompression limit"),
        "{rels_err}"
    );

    // 2) Oversized single media entry (`MAX_SINGLE_IMAGE_BYTES + 1`).
    let bad_media_docx = tmp.path.join("huge-media.docx");
    {
        let f = File::create(&bad_media_docx).expect("create docx");
        let mut w = zip::ZipWriter::new(f);
        w.start_file("word/media/huge.png", deflated)
            .expect("media");
        write_zero_stream(&mut w, MAX_SINGLE_IMAGE_BYTES + 1);
        w.finish().expect("finish docx");
    }
    let media_err = extract_and_save_office_images(
        NO_APP,
        &bad_media_docx.to_string_lossy(),
        &tmp.path.join("out2"),
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect_err("oversized media must fail");
    assert!(
        media_err.contains("exceeds decompression limit"),
        "{media_err}"
    );
}

#[test]
fn w3c3_office_save_error_when_dest_dir_is_regular_file() {
    let tmp = TempDirGuard::new("office-save-err");
    let docx_path = tmp.path.join("ok.docx");
    let png = make_png(120, 120, [10, 20, 30, 255]);
    {
        let f = File::create(&docx_path).expect("create docx");
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        w.start_file("word/media/ok.png", opts).expect("start png");
        w.write_all(&png).expect("write png");
        w.finish().expect("finish docx");
    }
    let blocker = tmp.path.join("dest-blocker");
    std::fs::write(&blocker, b"not-a-dir").expect("write blocker");

    let err = extract_and_save_office_images(
        NO_APP,
        &docx_path.to_string_lossy(),
        &blocker,
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect_err("file dest_dir must fail");
    assert!(
        err.contains("non-directory") || err.contains("Refusing"),
        "{err}"
    );
}

#[test]
fn w3c3_persist_pdf_image_handles_rgb32f_encode_error_and_save_error() {
    let tmp = TempDirGuard::new("persist-pdf");
    let mut idx = 0u32;
    let mut stats = PdfExtractStats::default();

    // PNG does not support 32-bit float RGB; logs warning and increments `filtered_encode_err`.
    let hdr_img = image::DynamicImage::ImageRgb32F(image::Rgb32FImage::new(4, 4));
    let skipped = persist_pdf_image(
        &hdr_img,
        0,
        &tmp.path.join("out"),
        &tmp.path,
        &mut idx,
        &mut stats,
    )
    .expect("encode failure skips image rather than aborting");
    assert!(skipped.is_none());
    assert_eq!(stats.filtered_encode_err, 1);
    assert_eq!(idx, 0);

    // Valid RGBA8 image with regular file as `dest_dir` surfaces `save_one_image` error.
    let blocker = tmp.path.join("blocker");
    std::fs::write(&blocker, b"x").expect("write blocker");
    let valid_img = image::DynamicImage::ImageRgba8(image::RgbaImage::new(4, 4));
    let err = persist_pdf_image(&valid_img, 1, &blocker, &tmp.path, &mut idx, &mut stats)
        .expect_err("file dest_dir must fail");
    assert!(
        err.contains("non-directory") || err.contains("Refusing"),
        "{err}"
    );
}

#[test]
fn w3c3_encrypted_and_save_error_pdf_paths() {
    let tmp = TempDirGuard::new("pdf-errors");
    let enc_pdf = tmp.path.join("encrypted.pdf");
    std::fs::write(&enc_pdf, b"%PDF-1.4\n1 0 obj << /Encrypt 2 0 R >> endobj\n")
        .expect("write encrypted pdf");
    let enc_str = enc_pdf.to_string_lossy().to_string();

    let has_pdfium = {
        let _g = crate::commands::fs::lock_pdfium();
        crate::commands::fs::pdfium().is_ok()
    };

    let md_err = extract_pdf_markdown(&enc_str, None, "/m", &ExtractOptions::default())
        .expect_err("encrypted/malformed PDF must error");
    assert!(!md_err.is_empty());

    let img_err = extract_and_save_pdf_images(
        NO_APP,
        &enc_str,
        &tmp.path.join("out"),
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect_err("encrypted/malformed PDF must error");
    assert!(!img_err.is_empty());

    if !has_pdfium {
        return;
    }

    // Valid PDF with image and `dest_dir` = existing regular file:
    // - `extract_pdf_markdown` logs save failure and continues without emitting image link.
    // - `extract_and_save_pdf_images` propagates the save error.
    let valid_pdf = tmp.path.join("one-image.pdf");
    std::fs::write(&valid_pdf, build_minimal_image_pdf(120, 120)).expect("write valid pdf");
    let valid_str = valid_pdf.to_string_lossy().to_string();
    let blocker = tmp.path.join("pdf-dest-file");
    std::fs::write(&blocker, b"not-a-dir").expect("write blocker");

    let md = extract_pdf_markdown(&valid_str, Some(&blocker), "/m", &ExtractOptions::default())
        .expect("markdown skips image save errors");
    assert!(md.contains("Hello"), "{md}");
    assert!(!md.contains("img-1.png"), "{md}");

    let save_err = extract_and_save_pdf_images(
        NO_APP,
        &valid_str,
        &blocker,
        &tmp.path,
        &ExtractOptions::default(),
    )
    .expect_err("extract_and_save_pdf_images propagates save error");
    assert!(
        save_err.contains("non-directory") || save_err.contains("Refusing"),
        "{save_err}"
    );
}
