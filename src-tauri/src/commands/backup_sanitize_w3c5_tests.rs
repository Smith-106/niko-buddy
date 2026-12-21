// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial;
#[cfg(unix)]
use std::io::Cursor;
#[cfg(unix)]
use std::path::PathBuf;

#[cfg(unix)]
struct DirGuard(PathBuf);

#[cfg(unix)]
impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-bsan-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

#[cfg(unix)]
impl Drop for DirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c5_split_ident_words_and_short_jwt_and_embedded_json_payloads() {
    let _serial = global_test_serial();

    // L31 & L44: consecutive/leading/trailing non-alphanumeric chars in split_ident_words
    assert_eq!(
        split_ident_words("_auth__token_"),
        vec!["auth".to_string(), "token".to_string()]
    );
    assert!(is_sensitive_backup_key("_api__token_"));
    assert!(!is_sensitive_backup_key("max__tokens_"));

    // L144-145: 3-segment JWT where a segment is shorter than 8 chars is rejected as non-JWT
    assert!(!is_known_raw_secret_pattern("eyJabcde.eyJabcde.short"));
    assert!(is_known_raw_secret_pattern(
        "eyJabcdefgh.eyJabcdefgh.12345678"
    ));

    // L393: sanitize_backup_json handles embedded JSON-stringified object and invalid brace string
    let mut val = serde_json::json!({
        "embeddedObj": r#"{"apiKey":"sk-12345678901234567890","keep":1}"#,
        "embeddedArr": r#"["enc::v1::secret","ok"]"#,
        "badJson": "{not-valid-json"
    });
    sanitize_backup_json(&mut val);
    let obj_str = val["embeddedObj"].as_str().unwrap();
    assert!(!obj_str.contains("apiKey"), "{obj_str}");
    assert!(obj_str.contains("\"keep\":1"), "{obj_str}");
    let arr_str = val["embeddedArr"].as_str().unwrap();
    assert!(!arr_str.contains("enc::v1::"), "{arr_str}");
    assert!(arr_str.contains("ok"), "{arr_str}");
    assert_eq!(val["badJson"], "{not-valid-json");

    // L418: sanitize_local_storage_value strips embedded JSON-stringified payloads
    let mut ls = serde_json::json!({
        "profile": r#"{"password":"hunter2password","theme":"dark"}"#,
        "list": r#"["vault::llm-key:test","safe"]"#,
        "raw": "[not-json"
    });
    sanitize_local_storage_value(&mut ls);
    let prof = ls["profile"].as_str().unwrap();
    assert!(!prof.contains("password"), "{prof}");
    assert!(prof.contains("dark"), "{prof}");
    let list = ls["list"].as_str().unwrap();
    assert!(!list.contains("vault::"), "{list}");
    assert!(list.contains("safe"), "{list}");
}

#[cfg(unix)]
#[test]
fn w3c5_unix_read_dir_as_file_hits_read_errors_in_sanitize_writers() {
    let dir = DirGuard::new("unix-read-dir");
    let as_dir = dir.0.join("dir-as-file");
    fs::create_dir_all(&as_dir).unwrap();
    if fs::File::open(&as_dir).is_ok() {
        let mut buf = Cursor::new(Vec::<u8>::new());
        let opts = SimpleFileOptions::default();
        let mut total = 0u64;
        let mut hashes = BTreeMap::new();
        {
            let mut zw = ZipWriter::new(DynWriteSeek(&mut buf));
            // L334: write_sanitized_project_entry_to_zip fails read_to_end with EISDIR
            let err_proj = write_sanitized_project_entry_to_zip(
                &mut zw,
                opts,
                &as_dir,
                "projects/p1/.niko-buddy/cfg.json",
                false,
                &mut total,
                &mut hashes,
            )
            .map(|_| ())
            .expect_err("directory must fail read_to_end");
            assert!(err_proj.contains("读取配置文件失败"), "{err_proj}");

            // L470: write_sanitized_global_entries_with_hashes fails read_to_end with EISDIR
            let mut fc = 0usize;
            let mut warns = Vec::new();
            let err_glob = write_sanitized_global_entries_with_hashes(
                &mut zw,
                opts,
                &as_dir,
                &serde_json::json!({}),
                &mut fc,
                &mut warns,
                &mut hashes,
            )
            .map(|_| ())
            .expect_err("directory app-state must fail read_to_end");
            assert!(err_glob.contains("读取 app-state.json 失败"), "{err_glob}");
            drop(zw);
        }
    }
}
