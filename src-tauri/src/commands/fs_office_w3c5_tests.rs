// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io::{Cursor, Write};
use std::path::PathBuf;
use zip::write::SimpleFileOptions;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fs-office-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c5_legacy_doc_cfb_stream_exceeds_limit_and_unsupported_zip_method() {
    let tmp = TempDir::new("limits");

    // L233: CFB stream payload exceeding max_input returns explicit rejection error.
    let doc_path = tmp.path.join("oversized.doc");
    {
        let file = fs::File::create(&doc_path).expect("create doc");
        let mut comp = cfb::CompoundFile::create(file).expect("create cfb");
        let mut stream = comp
            .create_stream("WordDocument")
            .expect("create WordDocument");
        stream.write_all(&[b'A'; 64]).expect("write stream");
    }
    let err = read_legacy_doc_payload_with_limit(&doc_path.to_string_lossy(), 16)
        .expect_err("CFB stream > limit must fail");
    assert!(err.contains("stream payload exceeds limit"), "{err}");

    // L96: Corrupt Local File Header magic so ZipArchive::new parses CDH while by_index fails immediately.
    let mut raw = Vec::new();
    {
        let mut writer = zip::ZipWriter::new(Cursor::new(&mut raw));
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        writer.start_file("a.txt", opts).expect("start entry");
        writer.write_all(b"hello").expect("write entry");
        writer.finish().expect("finish zip");
    }
    if let Some(lfh) = raw.windows(4).position(|w| w == [0x50, 0x4b, 0x03, 0x04]) {
        raw[lfh..lfh + 4].copy_from_slice(&[0x00, 0x00, 0x00, 0x00]);
    }
    let mut cur = Cursor::new(raw.as_slice());
    let mut arc = zip::ZipArchive::new(DynReadSeek(&mut cur)).expect("zip header parses");
    let err_zip = validate_zip_archive_limits_with_cap(&mut arc, "bad.docx", "DOCX", 1024)
        .expect_err("corrupt local header must fail by_index");
    assert!(
        err_zip.contains("Failed to decompress") || err_zip.contains("Failed to inspect"),
        "{err_zip}"
    );
}

#[cfg(unix)]
struct ModeGuard {
    path: PathBuf,
    mode: u32,
}

#[cfg(unix)]
impl Drop for ModeGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
    }
}

#[cfg(unix)]
#[test]
fn w3c5_unix_office_unreadable_and_directory_targets_fail_cleanly() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDir::new("unix");

    // 1. Directory passed as pptx/epub/doc fails cleanly (EISDIR / read error).
    let dir_target = tmp.path.join("is_a_dir.pptx");
    fs::create_dir_all(&dir_target).expect("mkdir dir_target");
    assert!(extract_office_text(&dir_target.to_string_lossy(), "pptx").is_err());
    assert!(extract_epub_text(&dir_target.to_string_lossy()).is_err());
    assert!(extract_legacy_doc_text(&dir_target.to_string_lossy()).is_err());

    // 2. Unreadable chmod 000 files hit L195 / L214 / L499 (skip if running as root).
    let secret = tmp.path.join("secret.pptx");
    fs::write(&secret, b"PK\x03\x04").expect("write secret");
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    let _guard = ModeGuard {
        path: secret.clone(),
        mode: 0o644,
    };
    if fs::File::open(&secret).is_ok() {
        return;
    }
    let secret_str = secret.to_string_lossy();
    let e_pptx = extract_office_text(&secret_str, "pptx").expect_err("unreadable pptx must err");
    assert!(
        e_pptx.contains("Failed to open") || e_pptx.contains("Permission denied"),
        "{e_pptx}"
    );
    let e_epub = extract_epub_text(&secret_str).expect_err("unreadable epub must err");
    assert!(
        e_epub.contains("Failed to open") || e_epub.contains("Permission denied"),
        "{e_epub}"
    );
    let e_doc = extract_legacy_doc_text(&secret_str).expect_err("unreadable doc must err");
    assert!(
        e_doc.contains("Failed to read") || e_doc.contains("Permission denied"),
        "{e_doc}"
    );
}
