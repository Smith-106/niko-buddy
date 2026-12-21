use super::*;
use std::io::{Cursor, Seek, SeekFrom, Write};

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
                "injected backup sanitize write failure {idx}"
            )));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.failed {
            return Err(std::io::Error::other("injected flush fail"));
        }
        self.inner.flush()
    }
}

impl Seek for FailingWriter {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        if self.failed {
            return Err(std::io::Error::other("injected seek fail"));
        }
        self.inner.seek(pos)
    }
}

#[test]
fn detects_bearer_and_aiza_with_underscore_and_hyphen() {
    assert!(is_known_raw_secret_pattern(
        "Bearer abcdefghijklmnopqrstuvwxyz"
    ));
    assert!(is_known_raw_secret_pattern(
        "AIzaSyA_b-c1234567890123456789012345678"
    ));
    assert!(!is_known_raw_secret_pattern("Bearer short"));
}

#[test]
fn sanitize_json_and_local_storage_keep_malformed_brace_strings() {
    let mut val = serde_json::json!({
        "brokenObj": "{not json}",
        "brokenArr": "[not json]",
        "nested": "{\"apiKey\":\"sk-1234567890123456789012\",\"ok\":true}"
    });
    sanitize_backup_json(&mut val);
    assert_eq!(val["brokenObj"], "{not json}");
    assert_eq!(val["brokenArr"], "[not json]");
    assert!(!val["nested"].as_str().unwrap().contains("sk-1234567890"));

    let mut ls = serde_json::json!({
        "k1": "{not json}",
        "k2": "{\"token\":\"secret123\",\"keep\":\"yes\"}"
    });
    sanitize_local_storage_value(&mut ls);
    assert_eq!(ls["k1"], "{not json}");
    assert!(ls["k2"].as_str().unwrap().contains("keep"));
    assert!(!ls["k2"].as_str().unwrap().contains("secret123"));
}

#[test]
fn sanitize_jsonl_preserves_blank_lines_and_strips_secrets() {
    let raw = b"{\"a\":1}\n\n{\"apiKey\":\"sk-12345678901234567890123\",\"b\":2}\n";
    let out = sanitize_backup_jsonl_bytes(raw, "test.jsonl").expect("jsonl sanitize ok");
    let text = String::from_utf8(out).unwrap();
    assert!(text.contains("{\"a\":1}\n\n"));
    assert!(text.contains("\"b\":2"));
    assert!(!text.contains("apiKey"));
    assert!(text.ends_with('\n'));
}

#[test]
fn write_sanitized_project_entry_covers_fs_limit_and_zip_errors() {
    let base = std::env::temp_dir().join(format!("niko-bsan-w3c2-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();

    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let mut hashes = BTreeMap::new();
    let mut total = 0u64;

    // 1) 缺失文件
    let mut cur = Cursor::new(Vec::new());
    let mut zip = ZipWriter::new(DynWriteSeek(&mut cur));
    let err_missing = write_sanitized_project_entry_to_zip(
        &mut zip,
        opts,
        &base.join("missing.json"),
        "projects/p1/.novel/missing.json",
        false,
        &mut total,
        &mut hashes,
    )
    .expect_err("missing file must fail");
    assert!(err_missing.contains("打开文件失败"), "{err_missing}");

    // 2) 目录当文件
    let dir_as_file = base.join("dir.json");
    fs::create_dir_all(&dir_as_file).unwrap();
    let err_dir = write_sanitized_project_entry_to_zip(
        &mut zip,
        opts,
        &dir_as_file,
        "projects/p1/.novel/dir.json",
        false,
        &mut total,
        &mut hashes,
    )
    .expect_err("dir must fail");
    assert!(
        err_dir.contains("打开文件失败") || err_dir.contains("读取配置文件失败"),
        "{err_dir}"
    );

    // 3) 超过总大小上限
    let ok_file = base.join("cfg.json");
    fs::write(&ok_file, br#"{"ok":true}"#).unwrap();
    let mut near_cap = super::super::backup::MAX_BACKUP_TOTAL_BYTES;
    let err_cap = write_sanitized_project_entry_to_zip(
        &mut zip,
        opts,
        &ok_file,
        "projects/p1/.novel/cfg.json",
        false,
        &mut near_cap,
        &mut hashes,
    )
    .expect_err("total limit must fail");
    assert!(err_cap.contains("备份导出总大小超过安全上限"), "{err_cap}");

    // 4) FailingWriter 扫 start_file 和 write_all
    let mut saw_err = false;
    let mut succeeded = false;
    for fail_at in 0..32 {
        let mut w = FailingWriter::new(fail_at);
        let mut zw = ZipWriter::new(DynWriteSeek(&mut w));
        let mut t = 0u64;
        let mut h = BTreeMap::new();
        match write_sanitized_project_entry_to_zip(
            &mut zw,
            opts,
            &ok_file,
            "projects/p1/.novel/cfg.json",
            false,
            &mut t,
            &mut h,
        ) {
            Err(e) => {
                saw_err = true;
                assert!(
                    e.contains("创建 zip 文件条目失败") || e.contains("写入脱敏 zip 条目失败"),
                    "{e}"
                );
            }
            Ok(()) => {
                succeeded = true;
                break;
            }
        }
    }
    assert!(saw_err);
    assert!(succeeded);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn write_sanitized_global_entries_covers_dir_corrupt_missing_and_zip_errors() {
    let base = std::env::temp_dir().join(format!("niko-bsan-global-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let ls = serde_json::json!({"theme": "dark"});

    // 1) app_state_path 是目录
    let dir_state = base.join("state-dir");
    fs::create_dir_all(&dir_state).unwrap();
    {
        let mut cur = Cursor::new(Vec::new());
        let mut zw = ZipWriter::new(DynWriteSeek(&mut cur));
        let mut count = 0usize;
        let mut warnings = Vec::new();
        let mut hashes = BTreeMap::new();
        let err = write_sanitized_global_entries_with_hashes(
            &mut zw,
            opts,
            &dir_state,
            &ls,
            &mut count,
            &mut warnings,
            &mut hashes,
        )
        .expect_err("dir app-state must fail");
        assert!(err.contains("读取 app-state.json 失败"), "{err}");
    }

    // 2) valid / corrupt / missing 三态分别扫 FailingWriter
    let valid_state = base.join("valid-state.json");
    fs::write(&valid_state, br#"{"theme":"light","apiKey":"secret"}"#).unwrap();
    let corrupt_state = base.join("corrupt-state.json");
    fs::write(&corrupt_state, b"{not valid json").unwrap();
    let missing_state = base.join("missing-state.json");

    for state_path in [&valid_state, &corrupt_state, &missing_state] {
        let mut saw_err = false;
        let mut succeeded = false;
        for fail_at in 0..64 {
            let mut w = FailingWriter::new(fail_at);
            let mut zw = ZipWriter::new(DynWriteSeek(&mut w));
            let mut count = 0usize;
            let mut warnings = Vec::new();
            let mut hashes = BTreeMap::new();
            match write_sanitized_global_entries_with_hashes(
                &mut zw,
                opts,
                state_path,
                &ls,
                &mut count,
                &mut warnings,
                &mut hashes,
            ) {
                Err(e) => {
                    saw_err = true;
                    assert!(e.contains("失败"), "unexpected err: {e}");
                }
                Ok(()) => {
                    succeeded = true;
                    break;
                }
            }
        }
        assert!(saw_err, "expected zip failure for {}", state_path.display());
        assert!(succeeded, "expected success for {}", state_path.display());
    }

    let _ = fs::remove_dir_all(&base);
}
