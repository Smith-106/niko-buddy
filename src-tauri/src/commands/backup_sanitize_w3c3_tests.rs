// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io::{Cursor, Seek, SeekFrom, Write};

/// Latched failing `Write + Seek` double for `zip-9.1.2`.
/// Once `failed` flips true, `write`, `flush`, and `seek` ALL return `Err`,
/// avoiding `zip/src/write.rs:916` `debug_assert!` panics on `ZipWriter::drop`.
struct FailingWriter {
    inner: Cursor<Vec<u8>>,
    writes: usize,
    fail_at: usize,
    failed: bool,
}

impl FailingWriter {
    fn new(fail_at: usize) -> Self {
        Self {
            inner: Cursor::new(Vec::new()),
            writes: 0,
            fail_at,
            failed: false,
        }
    }
}

impl Write for FailingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let idx = self.writes;
        self.writes += 1;
        if self.failed || idx >= self.fail_at {
            self.failed = true;
            return Err(std::io::Error::other(format!(
                "injected backup_sanitize w3c3 write fail {idx}"
            )));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.failed {
            return Err(std::io::Error::other(
                "injected backup_sanitize w3c3 flush fail",
            ));
        }
        self.inner.flush()
    }
}

impl Seek for FailingWriter {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        if self.failed {
            return Err(std::io::Error::other(
                "injected backup_sanitize w3c3 seek fail",
            ));
        }
        self.inner.seek(pos)
    }
}

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-bsan-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for DirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

use std::path::PathBuf;

#[test]
fn w3c3_write_sanitized_project_entry_jsonl_dyn_and_errors() {
    let dir = DirGuard::new("proj-jsonl");
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);

    let jsonl_path = dir.0.join("events.jsonl");
    fs::write(
        &jsonl_path,
        "{\"apiKey\":\"sk-1234567890123456789012\",\"ok\":1}\n\n{\"clean\":true}",
    )
    .unwrap();

    let mut saw_err = false;
    let mut saw_ok = false;
    for fail_at in 0..32 {
        let mut w = FailingWriter::new(fail_at);
        let mut zw = ZipWriter::new(DynWriteSeek(&mut w));
        let mut total = 0u64;
        let mut hashes = BTreeMap::new();
        match write_sanitized_project_entry_to_zip(
            &mut zw,
            opts,
            &jsonl_path,
            "projects/p1/.novel/events.jsonl",
            true,
            &mut total,
            &mut hashes,
        ) {
            Err(e) => {
                saw_err = true;
                assert!(
                    e.contains("创建 zip 文件条目失败") || e.contains("写入脱敏 zip 条目失败"),
                    "{e}"
                );
            }
            Ok(()) => {
                saw_ok = true;
                assert!(hashes.contains_key("projects/p1/.novel/events.jsonl"));
                assert!(total > 0);
                break;
            }
        }
    }
    assert!(saw_err && saw_ok);

    // Invalid JSONL fails closed
    let bad_jsonl = dir.0.join("bad.jsonl");
    fs::write(&bad_jsonl, b"{\"ok\":1}\nnot-json\n").unwrap();
    let mut cur = Cursor::new(Vec::new());
    let mut zw = ZipWriter::new(DynWriteSeek(&mut cur));
    let err = write_sanitized_project_entry_to_zip(
        &mut zw,
        opts,
        &bad_jsonl,
        "projects/p1/.novel/bad.jsonl",
        true,
        &mut 0u64,
        &mut BTreeMap::new(),
    )
    .expect_err("bad jsonl must fail closed");
    assert!(err.contains("JSON 解析失败"), "{err}");
    let _ = zw.finish();
}

#[test]
fn w3c3_write_sanitized_global_entries_dyn_records_exact_sha256() {
    let dir = DirGuard::new("global-dyn");
    let state_path = dir.0.join("app-state.json");
    fs::write(
        &state_path,
        br#"{"theme":"dark","password":"secret","endpoint":"https://u:p@example.com/v1"}"#,
    )
    .unwrap();
    let ls = serde_json::json!({
        "ok": true,
        "token": "drop-me",
        "nested": "{\"api_key\":\"sk-ant-12345678901234567890\",\"keep\":1}"
    });
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);

    let mut cur = Cursor::new(Vec::new());
    let mut count = 0usize;
    let mut warnings = Vec::new();
    let mut hashes = BTreeMap::new();
    {
        let mut zw = ZipWriter::new(DynWriteSeek(&mut cur));
        write_sanitized_global_entries_with_hashes(
            &mut zw,
            opts,
            &state_path,
            &ls,
            &mut count,
            &mut warnings,
            &mut hashes,
        )
        .expect("dyn global sanitize ok");
        zw.finish().unwrap();
    }
    assert_eq!(count, 2);
    assert!(warnings.is_empty());

    cur.set_position(0);
    let mut ar = zip::ZipArchive::new(cur).unwrap();
    let mut state_raw = Vec::new();
    ar.by_name("global/app-state.json")
        .unwrap()
        .read_to_end(&mut state_raw)
        .unwrap();
    let state_text = String::from_utf8(state_raw.clone()).unwrap();
    assert!(!state_text.contains("password"));
    assert!(!state_text.contains("u:p@"));
    assert_eq!(
        hashes.get("global/app-state.json").map(String::as_str),
        Some(format!("{:x}", Sha256::digest(&state_raw)).as_str())
    );

    let mut ls_raw = Vec::new();
    ar.by_name("global/local-storage.json")
        .unwrap()
        .read_to_end(&mut ls_raw)
        .unwrap();
    let ls_text = String::from_utf8(ls_raw.clone()).unwrap();
    assert!(!ls_text.contains("drop-me"));
    assert!(!ls_text.contains("sk-ant-"));
    assert_eq!(
        hashes.get("global/local-storage.json").map(String::as_str),
        Some(format!("{:x}", Sha256::digest(&ls_raw)).as_str())
    );
}
