// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn sanitize_strips_v1_v2_vault_and_salt_entries() {
    let mut payload = serde_json::json!({
        "v1Field": "enc::v1::abc",
        "v2Field": "enc::v2::xyz",
        "vaultField": "vault::llm-key:test",
        "safeField": "keep-me",
        "niko_buddy_install_salt_v2": "deadbeef"
    });
    sanitize_backup_json(&mut payload);
    let obj = payload.as_object().unwrap();
    assert!(!obj.contains_key("v1Field"));
    assert!(!obj.contains_key("v2Field"));
    assert!(!obj.contains_key("vaultField"));
    assert!(!obj.contains_key("niko_buddy_install_salt_v2"));
    assert_eq!(
        obj.get("safeField").and_then(|v| v.as_str()),
        Some("keep-me")
    );
}

#[test]
fn sanitize_strips_known_raw_secret_patterns_and_nested_stringified_json() {
    let mut payload = serde_json::json!({
        "arbitraryNote": "sk-proj-1234567890abcdefghijklmnop",
        "geminiRaw": "AIzaSyD1234567890abcdefghijklmnopqrstuv",
        "ghRaw": "ghp_1234567890abcdefghijklmnopqrstuvwxyz",
        "awsRaw": "AKIAIOSFODNN7EXAMPLE",
        "jwtRaw": "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.TJVA95OrM7E2cBab30RMHrHDcEfxjoYZgeFONFh7HgQ",
        "pemRaw": "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg==\n-----END PRIVATE KEY-----",
        "nestedBlob": "{\"customField\":\"sk-ant-api03-1234567890abcdef\",\"title\":\"chapter-1\"}",
        "normalText": "Chapter 1: sk-short is not a key and AIza is too short"
    });
    sanitize_backup_json(&mut payload);
    let obj = payload.as_object().unwrap();
    for stripped in [
        "arbitraryNote",
        "geminiRaw",
        "ghRaw",
        "awsRaw",
        "jwtRaw",
        "pemRaw",
    ] {
        assert!(!obj.contains_key(stripped), "{stripped} should be stripped");
    }
    let nested_str = obj.get("nestedBlob").and_then(|v| v.as_str()).unwrap();
    assert!(!nested_str.contains("sk-ant-api03"));
    assert!(nested_str.contains("chapter-1"));
    assert!(obj.contains_key("normalText"));
}

#[test]
fn aud_s06_strips_proxy_config_and_url_userinfo_on_export() {
    let mut payload = serde_json::json!({
        "proxyConfig": { "enabled": true, "url": "http://u:p@127.0.0.1:7890" },
        "proxy_config": { "enabled": true },
        "Authorization": "Bearer secret-val",
        "webdavEndpoint": "https://alice:s3cr3t@dav.example.com/wiki",
        "endpoints": ["socks5://token@proxy.internal:1080/path", "https://api.example.com/v1?email=a@b.com"],
        "contact": "author@example.com"
    });
    sanitize_backup_json(&mut payload);
    let obj = payload.as_object().unwrap();
    assert!(!obj.contains_key("proxyConfig"));
    assert!(!obj.contains_key("proxy_config"));
    assert!(!obj.contains_key("Authorization"));
    assert_eq!(
        obj.get("webdavEndpoint").and_then(|v| v.as_str()),
        Some("https://dav.example.com/wiki")
    );
    let endpoints = obj.get("endpoints").and_then(|v| v.as_array()).unwrap();
    assert_eq!(
        endpoints[0].as_str(),
        Some("socks5://proxy.internal:1080/path")
    );
    assert_eq!(
        endpoints[1].as_str(),
        Some("https://api.example.com/v1?email=a@b.com")
    );
    assert_eq!(
        obj.get("contact").and_then(|v| v.as_str()),
        Some("author@example.com")
    );
}

#[test]
fn def_w2_022_write_sanitized_global_entries_fails_closed_on_read_error() {
    let base = std::env::temp_dir().join(format!("niko-def-w2-022-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&base).unwrap();
    let opts = SimpleFileOptions::default();

    // 1) Genuinely missing app-state.json writes {} with warning
    let missing = base.join("missing-app-state.json");
    let mut cursor = std::io::Cursor::new(Vec::<u8>::new());
    let mut file_count = 0usize;
    let mut warnings = Vec::new();
    {
        let mut zip = ZipWriter::new(DynWriteSeek(&mut cursor));
        write_sanitized_global_entries(
            &mut zip,
            opts,
            &missing,
            &serde_json::json!({"k": "v"}),
            &mut file_count,
            &mut warnings,
        )
        .expect("missing app-state should fall back to {}");
        zip.finish().unwrap();
    }
    assert!(warnings.iter().any(|w| w.contains("不存在")));

    // 2) Non-NotFound read error (directory at app_state_path) MUST return Err instead of writing {}
    let unreadable_dir = base.join("dir-as-app-state.json");
    std::fs::create_dir_all(&unreadable_dir).unwrap();
    let mut cursor2 = std::io::Cursor::new(Vec::<u8>::new());
    let mut file_count2 = 0usize;
    let mut warnings2 = Vec::new();
    {
        let mut zip = ZipWriter::new(DynWriteSeek(&mut cursor2));
        let err = write_sanitized_global_entries(
            &mut zip,
            opts,
            &unreadable_dir,
            &serde_json::json!({}),
            &mut file_count2,
            &mut warnings2,
        )
        .expect_err("unreadable app-state must fail closed");
        assert!(err.contains("读取 app-state.json 失败"), "got: {err}");
    }

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn d42_jsonl_sanitizer_strips_secrets_and_fails_closed_on_corrupt_line() {
    let input = concat!(
        "{\"event\":\"run\",\"apiKey\":\"sk-proj-1234567890abcdefghij\",\"endpoint\":\"https://u:p@example.com/v1\",\"ok\":1}\n",
        "{\"event\":\"clean\",\"chapter\":2}\n"
    );
    let out = sanitize_backup_jsonl_bytes(input.as_bytes(), ".novel/events.jsonl")
        .expect("valid jsonl sanitized");
    let text = String::from_utf8(out).unwrap();
    assert!(!text.contains("sk-proj-"));
    assert!(!text.contains("u:p@"));
    assert!(text.contains("https://example.com/v1"));
    assert!(text.contains("\"chapter\":2"));

    let corrupt = b"{\"ok\":1}\n{corrupt-line\n";
    let err = sanitize_backup_jsonl_bytes(corrupt, ".novel/events.jsonl")
        .expect_err("corrupt jsonl must fail closed");
    assert!(err.contains("JSON 解析失败"), "got: {err}");
}

#[test]
fn wave3_backup_sanitize_edge_branches() {
    // split_ident_words & is_sensitive_backup_key edge cases
    assert!(is_sensitive_backup_key("authTokens"));
    assert!(is_sensitive_backup_key("refresh_tokens_cache"));
    assert!(is_sensitive_backup_key("session_token"));
    assert!(!is_sensitive_backup_key("maxTokens"));
    assert!(!is_sensitive_backup_key("tokenCount"));
    assert!(is_sensitive_backup_key("my-api-key"));
    assert!(is_sensitive_backup_key("db_password"));

    // strip_url_userinfo: no userinfo in authority, @ only in path/query
    assert_eq!(strip_url_userinfo("https://example.com/@author"), None);
    assert_eq!(strip_url_userinfo("plain text"), None);
    assert_eq!(
        strip_url_userinfo("https://ok.example.com/p https://u:p@secret.example.com/x"),
        Some("https://ok.example.com/p https://secret.example.com/x".to_string())
    );

    // is_known_raw_secret_pattern: bearer & short strings
    assert!(contains_potential_raw_secret_or_userinfo(
        "Bearer abcdefghijklmnopqrstuvwxyz"
    ));
    assert!(contains_potential_raw_secret_or_userinfo(
        "prefix sk-proj-1234567890abcdefghijklmnop suffix"
    ));
    assert!(contains_potential_raw_secret_or_userinfo(
        "https://user:pass@example.com/api"
    ));
    assert!(!contains_potential_raw_secret_or_userinfo(
        "ordinary markdown chapter text"
    ));

    // sanitize_backup_json_bytes_preserving_clean: clean verbatim, strict err, non-json utf8 err, secret err, cap err
    let clean_json = br#"{"title":"ch1"}"#;
    assert_eq!(
        sanitize_backup_json_bytes_preserving_clean(clean_json, "a.json", true).unwrap(),
        clean_json
    );
    assert!(
        sanitize_backup_json_bytes_preserving_clean(b"{bad", "a.json", true)
            .unwrap_err()
            .contains("JSON 解析失败")
    );
    assert!(
        sanitize_backup_json_bytes_preserving_clean(&[0xFF, 0xFE], "a.txt", false)
            .unwrap_err()
            .contains("非有效 UTF-8")
    );
    assert!(
        sanitize_backup_json_bytes_preserving_clean(b"my apiKey=123", "a.txt", false)
            .unwrap_err()
            .contains("疑似凭据")
    );
    assert_eq!(
        sanitize_backup_json_bytes_preserving_clean(b"plain note", "a.txt", false).unwrap(),
        b"plain note"
    );
    let oversized_len = (super::super::backup::MAX_SANITIZED_PROJECT_JSON_BYTES as usize) + 1;
    let oversized = vec![b'a'; oversized_len];
    assert!(
        sanitize_backup_json_bytes_preserving_clean(&oversized, "big.json", true)
            .unwrap_err()
            .contains("超过脱敏体积上限")
    );

    // sanitize_backup_jsonl_bytes: oversized, invalid utf8, blank lines, clean verbatim, trailing newline
    assert!(sanitize_backup_jsonl_bytes(&oversized, "big.jsonl")
        .unwrap_err()
        .contains("超过脱敏体积上限"));
    assert!(sanitize_backup_jsonl_bytes(&[0xFF, 0xFE], "bad.jsonl")
        .unwrap_err()
        .contains("非有效 UTF-8"));
    let clean_jsonl = b"{\"a\":1}\n\n{\"b\":2}\n";
    assert_eq!(
        sanitize_backup_jsonl_bytes(clean_jsonl, "clean.jsonl").unwrap(),
        clean_jsonl
    );

    // sanitize_local_storage_value: nested JSON-stringified object and array
    let mut ls = serde_json::json!({
        "cfg": "{\"apiKey\":\"secret\",\"theme\":\"dark\"}",
        "arr": "[\"sk-proj-1234567890abcdefghijklmnop\",\"safe\"]",
        "plain": "hello"
    });
    sanitize_local_storage_value(&mut ls);
    assert!(!ls["cfg"].as_str().unwrap().contains("secret"));
    assert!(ls["cfg"].as_str().unwrap().contains("dark"));
    assert!(!ls["arr"].as_str().unwrap().contains("sk-proj-"));
    assert!(ls["arr"].as_str().unwrap().contains("safe"));

    // write_sanitized_project_entry_to_zip & write_sanitized_global_entries_with_hashes
    let base = std::env::temp_dir().join(format!("niko-bs-w3-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();
    let opts = SimpleFileOptions::default();

    let json_file = base.join("meta.json");
    fs::write(&json_file, r#"{"apiKey":"x","ok":true}"#).unwrap();
    let jsonl_file = base.join("events.jsonl");
    fs::write(&jsonl_file, "{\"ok\":1}\n").unwrap();
    let state_file = base.join("app-state.json");
    fs::write(&state_file, r#"{"secret":"y","mode":"edit"}"#).unwrap();
    let bad_state = base.join("bad-state.json");
    fs::write(&bad_state, b"{not json").unwrap();
    let big_state = base.join("big-state.json");
    fs::write(
        &big_state,
        vec![b' '; (super::super::backup::MAX_BACKUP_METADATA_BYTES as usize) + 1],
    )
    .unwrap();

    let mut buf = std::io::Cursor::new(Vec::<u8>::new());
    let mut hashes = BTreeMap::new();
    let mut total = 0u64;
    let mut file_count = 0usize;
    let mut warnings = Vec::new();
    {
        let mut zip = ZipWriter::new(DynWriteSeek(&mut buf));
        write_sanitized_project_entry_to_zip(
            &mut zip,
            opts,
            &json_file,
            "p/meta.json",
            false,
            &mut total,
            &mut hashes,
        )
        .unwrap();
        write_sanitized_project_entry_to_zip(
            &mut zip,
            opts,
            &jsonl_file,
            "p/events.jsonl",
            true,
            &mut total,
            &mut hashes,
        )
        .unwrap();
        assert!(write_sanitized_project_entry_to_zip(
            &mut zip,
            opts,
            &base.join("missing.json"),
            "p/missing.json",
            false,
            &mut total,
            &mut hashes,
        )
        .unwrap_err()
        .contains("打开文件失败"));
        let mut capped = super::super::backup::MAX_BACKUP_TOTAL_BYTES;
        assert!(write_sanitized_project_entry_to_zip(
            &mut zip,
            opts,
            &json_file,
            "p/over.json",
            false,
            &mut capped,
            &mut hashes,
        )
        .unwrap_err()
        .contains("总大小超过安全上限"));
        write_sanitized_global_entries_with_hashes(
            &mut zip,
            opts,
            &state_file,
            &serde_json::json!({"k":"v"}),
            &mut file_count,
            &mut warnings,
            &mut hashes,
        )
        .unwrap();
        assert_eq!(file_count, 2);
        assert!(hashes.contains_key("global/app-state.json"));
        assert!(hashes.contains_key("global/local-storage.json"));
        zip.finish().unwrap();
    }
    {
        let mut buf = Vec::new();
        let mut cur = std::io::Cursor::new(&mut buf);
        let mut zip = zip::ZipWriter::new(DynWriteSeek(&mut cur));
        let mut file_count = 0usize;
        let mut warnings = Vec::new();
        let mut hashes = BTreeMap::new();
        write_sanitized_global_entries_with_hashes(
            &mut zip,
            opts,
            &bad_state,
            &serde_json::json!({}),
            &mut file_count,
            &mut warnings,
            &mut hashes,
        )
        .unwrap();
        assert!(warnings.iter().any(|w| w.contains("解析失败")));
        zip.finish().unwrap();
    }
    {
        let mut buf = Vec::new();
        let mut cur = std::io::Cursor::new(&mut buf);
        let mut zip = zip::ZipWriter::new(DynWriteSeek(&mut cur));
        let mut file_count = 0usize;
        let mut warnings = Vec::new();
        let mut hashes = BTreeMap::new();
        assert!(write_sanitized_global_entries_with_hashes(
            &mut zip,
            opts,
            &big_state,
            &serde_json::json!({}),
            &mut file_count,
            &mut warnings,
            &mut hashes,
        )
        .unwrap_err()
        .contains("元数据大小上限"));
        zip.finish().unwrap();
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn sec_07_strips_enc_v3_and_future_enc_version_markers_in_json_and_text() {
    let mut val = serde_json::json!({
        "v3": "enc::v3::YWJjZGVmZ2hpamts",
        "v99": "enc::v99::secretpayload",
        "safe": "hello"
    });
    sanitize_backup_json(&mut val);
    assert!(val.get("v3").is_none());
    assert!(val.get("v99").is_none());
    assert_eq!(val["safe"], "hello");

    assert!(sanitize_backup_json_bytes_preserving_clean(
        b"inline enc::v3::deadbeef",
        "note.txt",
        false
    )
    .is_err());
    assert!(sanitize_backup_json_bytes_preserving_clean(
        b"inline enc::v12::deadbeef",
        "note.txt",
        false
    )
    .is_err());
}
