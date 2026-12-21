// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::fs;
use std::io::{Cursor, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use super::*;

fn w3c3_export_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c3-export-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct LatchFailingWriter {
    inner: Cursor<Vec<u8>>,
    fail_now: bool,
    failed: bool,
}

impl LatchFailingWriter {
    fn new(fail_now: bool) -> Self {
        Self {
            inner: Cursor::new(Vec::new()),
            fail_now,
            failed: false,
        }
    }
}

impl Write for LatchFailingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.failed || self.fail_now {
            self.failed = true;
            return Err(std::io::Error::other("injected write fail"));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.failed || self.fail_now {
            self.failed = true;
            return Err(std::io::Error::other("injected flush fail"));
        }
        self.inner.flush()
    }
}

impl Seek for LatchFailingWriter {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        if self.failed {
            return Err(std::io::Error::other("injected seek fail"));
        }
        self.inner.seek(pos)
    }
}

#[test]
fn w3c3_pack_entries_limit_and_post_loop_cancel_and_progress() {
    let proj = w3c3_export_dir("pack-limit-cancel");
    let wiki_file = proj.join("QM/doc.md");
    fs::create_dir_all(wiki_file.parent().unwrap()).unwrap();
    fs::write(&wiki_file, b"hello canon").unwrap();
    let roots = ComponentRoots::from_project(&proj).unwrap();

    // 1) Exceeding MAX_BACKUP_ENTRIES fails immediately without opening files.
    let too_many: Vec<(String, PathBuf)> = (0..=crate::commands::backup::MAX_BACKUP_ENTRIES)
        .map(|i| (format!("wiki/f{i}.md"), wiki_file.clone()))
        .collect();
    let mut fw_limit = LatchFailingWriter::new(false);
    let err_limit = pack_entries_and_manifest_into(
        None,
        "proj",
        &roots,
        &too_many,
        crate::err_ctx::DynWriteSeek(&mut fw_limit),
        None,
        None,
    )
    .expect_err("entry limit must reject");
    assert!(err_limit.contains("超过安全上限"), "{err_limit}");

    // 2) Progress callback flips cancel after the sole entry to hit post-loop cancel check.
    let cancel = AtomicBool::new(false);
    let calls = AtomicUsize::new(0);
    let cb = |_cur: usize, _tot: usize, _name: &str| {
        calls.fetch_add(1, Ordering::SeqCst);
        cancel.store(true, Ordering::SeqCst);
    };
    let entries = vec![("wiki/doc.md".to_string(), wiki_file)];
    let mut fw_cancel = LatchFailingWriter::new(false);
    let err_cancel = pack_entries_and_manifest_into(
        Some(&cb),
        "proj",
        &roots,
        &entries,
        crate::err_ctx::DynWriteSeek(&mut fw_cancel),
        None,
        Some(&cancel),
    )
    .expect_err("post-loop cancel must abort");
    assert_eq!(err_cancel, BACKUP_CANCELLED_ERR);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    // 3) Latched failing writer rejects write/flush/seek once failed.
    let mut fw_latch = LatchFailingWriter::new(true);
    assert!(pack_entries_and_manifest_into(
        None,
        "proj",
        &roots,
        &entries,
        crate::err_ctx::DynWriteSeek(&mut fw_latch),
        None,
        None,
    )
    .is_err());
    assert!(fw_latch.failed);
    assert!(fw_latch.flush().is_err());
    assert!(fw_latch.seek(SeekFrom::Start(0)).is_err());

    let _ = fs::remove_dir_all(&proj);
}

#[test]
fn w3c3_restore_aborts_when_pre_restore_backup_encounters_corrupt_status() {
    let base = w3c3_export_dir("restore-abort");
    let src_proj = base.join("src");
    let dst_proj = base.join("dst");
    fs::create_dir_all(src_proj.join(".novel")).unwrap();
    fs::write(src_proj.join(".novel/status.json"), br#"{"chapter":1}"#).unwrap();

    let zip_path = base.join("backup.zip");
    let exp = export_project_impl_with_cancel(
        &CanonExportRequest {
            project_path: src_proj.to_string_lossy().to_string(),
            output_zip_path: zip_path.to_string_lossy().to_string(),
            passphrase: None,
        },
        None::<&AppHandle>,
        None,
    )
    .unwrap();
    assert!(exp.success);

    fs::create_dir_all(dst_proj.join(".novel")).unwrap();
    fs::write(dst_proj.join(".novel/status.json"), b"{not-json").unwrap();
    let res = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: dst_proj.to_string_lossy().to_string(),
            zip_path: zip_path.to_string_lossy().to_string(),
            expected_checksum: exp.checksum_sha256,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(!res.success);

    let _ = fs::remove_dir_all(&base);
}
