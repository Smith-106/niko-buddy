// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::io::Write;

use sha2::{Digest, Sha256};
use zip::ZipWriter;

use super::*;

fn w3c2_restore_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c2-export-restore-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn w3c2_read_sanitize_and_stage_archive_error_paths() {
    let base = w3c2_restore_dir("errs");
    let staging = base.join("staging");

    // Non-sanitized file missing -> read error.
    assert!(read_and_sanitize_canon_entry("wiki/doc.md", &base.join("missing.md")).is_err());

    // Sanitized JSONL path hits canon_entry_sanitize_kind .jsonl branch.
    let jsonl_path = base.join("events.jsonl");
    fs::write(&jsonl_path, b"{\"ok\":true}\n").unwrap();
    assert_eq!(
        canon_entry_sanitize_kind("status/events.jsonl"),
        Some(CanonSanitizeKind::Jsonl)
    );
    assert_eq!(
        canon_entry_sanitize_kind("drafts/log.jsonl"),
        Some(CanonSanitizeKind::Jsonl)
    );
    assert_eq!(
        canon_entry_sanitize_kind("snapshots/s.jsonl"),
        Some(CanonSanitizeKind::Jsonl)
    );
    let out = read_and_sanitize_canon_entry("status/events.jsonl", &jsonl_path).unwrap();
    assert!(String::from_utf8_lossy(&out).contains("ok"));

    // Corrupt JSON in staged status/ causes sanitize_staged_canon_files to return Err.
    let bad_status = staging.join("status/status.json");
    fs::create_dir_all(bad_status.parent().unwrap()).unwrap();
    fs::write(&bad_status, b"{corrupt").unwrap();
    assert!(sanitize_staged_canon_files(&staging).is_err());

    // compare_container_checksum fails on missing zip.
    assert!(compare_container_checksum(&base.join("nope.zip"), None).is_err());

    // Zip with corrupt manifest JSON fails stage_verified_archive.
    let zip_path = base.join("bad-manifest.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&zip_path).unwrap());
        let opts = super::super::export_fs::base_opts();
        zw.start_file("manifest.json", opts).unwrap();
        zw.write_all(b"{not-json").unwrap();
        zw.finish().unwrap();
    }
    let hex = stream_file_sha256(&zip_path).unwrap();
    let mut warnings = Vec::new();
    let mut verified = None;
    let err = stage_verified_archive(
        &StageArchiveParams {
            app: None::<&AppHandle>,
            operation: "canon_verify",
            zip_path: &zip_path,
            staging_root: &base.join("st2"),
            expected_checksum: Some(&hex),
            passphrase: None,
            allow_unverified_container: false,
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .expect("corrupt manifest must fail");
    assert!(err.contains("manifest.json"), "{err}");

    // Zip with content digest mismatch fails stage_verified_archive.
    let zip_mismatch = base.join("digest-mismatch.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&zip_mismatch).unwrap());
        let opts = super::super::export_fs::base_opts();
        zw.start_file("status/status.json", opts).unwrap();
        zw.write_all(br#"{"ok":1}"#).unwrap();
        let bad_manifest = serde_json::json!({
            "kind": MANIFEST_KIND,
            "format_version": FORMAT_VERSION,
            "created_at": "2026-12-20T00:00:00Z",
            "app_version": "2.49.0",
            "project_name": "p",
            "components": {
                "status": true,
                "drafts": false,
                "canon_lancedb": false,
                "wiki": false,
                "snapshots": false,
                "qm_drafts": false,
                "root_docs": false
            },
            "file_count": 1,
            "content_sha256": super::super::export_fs::hex(&Sha256::digest(b"wrong"))
        });
        zw.start_file("manifest.json", opts).unwrap();
        zw.write_all(bad_manifest.to_string().as_bytes()).unwrap();
        zw.finish().unwrap();
    }
    let hex2 = stream_file_sha256(&zip_mismatch).unwrap();
    let err2 = stage_verified_archive(
        &StageArchiveParams {
            app: None::<&AppHandle>,
            operation: "canon_verify",
            zip_path: &zip_mismatch,
            staging_root: &base.join("st3"),
            expected_checksum: Some(&hex2),
            passphrase: None,
            allow_unverified_container: false,
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .expect("digest mismatch must fail");
    assert!(err2.contains("内容摘要校验失败"), "{err2}");

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn w3c2_count_entries_covers_root_docs_and_finalize_warns_on_dir_as_file_aside() {
    let entries = vec![
        ("root-docs/soul.md".to_string(), PathBuf::from("soul.md")),
        (
            "status/status.json".to_string(),
            PathBuf::from("status.json"),
        ),
        ("drafts/d.json".to_string(), PathBuf::from("d.json")),
        ("qm-drafts/q.md".to_string(), PathBuf::from("q.md")),
        ("canon-lancedb/a".to_string(), PathBuf::from("a")),
        ("wiki/w.md".to_string(), PathBuf::from("w.md")),
        ("snapshots/s.json".to_string(), PathBuf::from("s.json")),
    ];
    let counts = count_entries_by_component(&entries);
    assert_eq!(counts.root_docs, 1);
    assert_eq!(counts.status, 1);
    assert_eq!(counts.drafts, 1);
    assert_eq!(counts.qm_drafts, 1);
    assert_eq!(counts.canon_lancedb, 1);
    assert_eq!(counts.wiki, 1);
    assert_eq!(counts.snapshots, 1);

    // finalize_phase2a_cleanup: non-NotFound cleanup error emits warning instead of aborting.
    let base = w3c2_restore_dir("cleanup-warn");
    let aside_dir = base.join("aside-is-dir");
    fs::create_dir_all(&aside_dir).unwrap();
    let swapped = vec![SwappedComponent {
        kind: RestoreComponentKind::Status,
        staged: base.join("staged"),
        current: base.join("cur"),
        aside: aside_dir,
        existed_before: true,
    }];
    let mut warnings = Vec::new();
    let outcome = finalize_phase2a_cleanup(&swapped, &mut warnings);
    assert!(outcome.error.is_none());
    assert!(outcome.restored_status);
    assert_eq!(warnings.len(), 1);
    assert!(warnings[0].contains("清理旧副本"));
    let _ = fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn w3c2_unix_symlink_ancestor_aborts_build_and_validate_replace_plan() {
    let base = w3c2_restore_dir("sym-anc");
    let ext = base.join("ext");
    let proj = base.join("proj");
    let staging = base.join("staging");
    fs::create_dir_all(&ext).unwrap();
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(staging.join("status")).unwrap();
    fs::write(staging.join("status/status.json"), b"{}").unwrap();

    // Symlinked intermediate dir inside project so backups_root itself is non-existent child.
    let link_parent = proj.join("sym-parent");
    std::os::unix::fs::symlink(&ext, &link_parent).unwrap();
    let backups_under_link = link_parent.join("backups");
    let res = build_replace_plan(
        &ManifestComponents {
            status: true,
            ..Default::default()
        },
        &staging,
        &proj,
        &backups_under_link,
        "s1",
    );
    assert!(
        res.is_err(),
        "symlink ancestor must abort build_replace_plan"
    );

    // validate_and_materialize_replace_plan rejects symlinked aside ancestor.
    let plan = vec![(
        RestoreComponentKind::Status,
        staging.join("status/status.json"),
        proj.join(".novel/status.json"),
        link_parent.join("aside-status.json"),
    )];
    let vres = validate_and_materialize_replace_plan(&proj, &proj.join("backups"), &plan);
    let err = vres.unwrap_err().error.unwrap();
    assert!(err.contains("备份回退路径"), "{err}");

    let _ = fs::remove_dir_all(&base);
}
