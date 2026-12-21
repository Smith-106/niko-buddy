// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w3b2c-fsw-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct FailingSerialize;

impl Serialize for FailingSerialize {
    fn serialize<S: serde::Serializer>(&self, _serializer: S) -> Result<S::Ok, S::Error> {
        Err(serde::ser::Error::custom("forced encode failure"))
    }
}

#[test]
fn w3b2c_source_watch_serde_defaults_and_rule_edges() {
    // Deserializing empty JSON triggers all #[serde(default = "...")] callbacks (lines 136-162)
    let cfg: SourceWatchConfig = serde_json::from_str("{}").expect("deserialize empty config");
    assert_eq!(cfg, SourceWatchConfig::default());
    assert!(cfg.enabled);
    assert!(!cfg.include_extensions.is_empty());

    // normalize_rel_path skips CurDir (line 198) and rejects ParentDir
    assert_eq!(
        normalize_rel_path(Path::new("./QM/./ch.md")).as_deref(),
        Some("QM/ch.md")
    );
    assert!(normalize_rel_path(Path::new("../escape.md")).is_none());

    // Empty / slash-only exclude_dirs entries are skipped (line 328)
    let mut custom = SourceWatchConfig::fallback_defaults();
    custom.exclude_dirs.push("///".to_string());
    custom.exclude_dirs.push("   ".to_string());
    custom.exclude_dirs.push("foo/bar".to_string());
    let rules = SourceWatchRules::new(&custom);

    // Exclude glob match (line 250)
    assert!(!should_watch_rel("QM/draft-chapter.md", &rules));
    assert!(!should_watch_rel("QM/notes.draft.md", &rules));

    // should_descend_dir: outside root (line 274), ParentDir (line 277), nested suffix (line 380)
    let tmp = TempDirGuard::new("descend");
    let other = TempDirGuard::new("other");
    assert!(!should_descend_dir(&tmp.path, &other.path, &rules));
    assert!(!should_descend_dir(&tmp.path, &tmp.path.join(".."), &rules));
    assert!(!should_descend_dir(
        &tmp.path,
        &tmp.path.join("QM/foo/bar"),
        &rules
    ));
    assert!(should_descend_dir(
        &tmp.path,
        &tmp.path.join("QM/chapters"),
        &rules
    ));

    // wildcard_match trailing '*' consumption loop (line 440)
    assert!(wildcard_match("abc**", "abc"));
    assert!(!wildcard_match("abc", "abcd"));
}

#[test]
fn w3b2c_supplemental_dirs_write_json_errors_and_path_key_edges() {
    let tmp = TempDirGuard::new("io");
    let absent = tmp.path.join("does-not-exist");
    assert!(supplemental_watch_dirs(&absent).is_empty());

    // Regular dir under QM is skipped; external symlink/junction is returned (lines 484-487)
    fs::create_dir_all(tmp.path.join("QM")).unwrap();
    assert!(supplemental_watch_dirs(&tmp.path).is_empty());
    let outside = TempDirGuard::new("ext-wiki");
    let wiki_link = tmp.path.join("wiki");
    #[cfg(windows)]
    let linked = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&wiki_link)
        .arg(&outside.path)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&outside.path, &wiki_link).is_ok();
    if linked {
        let supp = supplemental_watch_dirs(&tmp.path);
        assert!(supp.iter().any(|p| p == &wiki_link));
        #[cfg(windows)]
        let _ = fs::remove_dir(&wiki_link);
        #[cfg(not(windows))]
        let _ = fs::remove_file(&wiki_link);
    }

    // write_json: serialization failure (line 510) and parent-is-file error (lines 507-508)
    let target = tmp.path.join("fail.json");
    let enc_err = write_json(target, &FailingSerialize).unwrap_err();
    assert!(enc_err.contains("JSON encode failed"), "{enc_err}");

    let blocker = tmp.path.join("blocker");
    fs::write(&blocker, b"x").unwrap();
    let dir_err = write_json(
        blocker.join("child.json"),
        &serde_json::json!({ "ok": true }),
    )
    .unwrap_err();
    assert!(dir_err.contains("Failed to create"), "{dir_err}");

    // path_key: empty path (line 527) and relative non-existent path (line 531)
    let _ = path_key(Path::new(""));
    let rel = format!("no_such_fsw_{}.md", uuid::Uuid::new_v4().simple());
    let rel_key = path_key(Path::new(&rel));
    assert!(rel_key.ends_with(&rel.to_lowercase()) || rel_key.ends_with(&rel));
}
