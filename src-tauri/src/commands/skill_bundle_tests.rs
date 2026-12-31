// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! `commands::skill_bundle` 与 `commands::skill_bundle_io` 跨平台（Windows + Linux）高覆盖单元测试。

use super::*;
use crate::canon::archive;
use crate::canon::export::write_checksum_sidecar;
use crate::commands::skill_bundle_io::{
    load_trusted_publisher_keys, read_bundle_entries, unique_suffix,
};
use crate::commands::skill_bundle_manifest::{
    build_publisher_signing_message, manifest_sha256_of, BundleFileRef, SkillBundleAllowlist,
    SkillBundleManifest, MAX_BYTES, SKILL_BUNDLE_MANIFEST_FILE, SKILL_BUNDLE_SCHEMA,
    SKILL_BUNDLE_SCHEMA_VERSION, SKILL_BUNDLE_SIGNATURE_FILE, SKILL_BUNDLE_SIGNATURE_SCHEMA,
    SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE, SKILL_BUNDLE_TRUST_UNTRUSTED,
};
use crate::tauri_test_harness::{
    ensure_main_window, global_test_serial, global_test_serial_async, invoke_ipc_json,
};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde_json::json;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

struct TempDirGuard {
    path: PathBuf,
    links: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-sb-cov-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self {
            path,
            links: Vec::new(),
        }
    }

    #[cfg(any(windows, unix))]
    fn register_link(&mut self, link: PathBuf) {
        self.links.push(link);
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        for link in self.links.drain(..).rev() {
            #[cfg(windows)]
            let _ = fs::remove_dir(&link);
            #[cfg(not(windows))]
            let _ = fs::remove_file(&link);
        }
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct SandboxDirGuard {
    dirs: Vec<PathBuf>,
    _temp_dir: Option<tempfile::TempDir>,
}

impl SandboxDirGuard {
    fn for_mock_app_with_tempdir<R: tauri::Runtime>(
        app: &tauri::App<R>,
        temp_dir: tempfile::TempDir,
    ) -> Self {
        let mut dirs = Vec::new();
        let resolver = app.path();
        for cand in [
            resolver.app_data_dir().ok(),
            resolver.app_local_data_dir().ok(),
            resolver.app_config_dir().ok(),
            resolver.app_cache_dir().ok(),
            resolver.app_log_dir().ok(),
        ]
        .into_iter()
        .flatten()
        {
            if !dirs.contains(&cand) {
                dirs.push(cand);
            }
        }
        Self {
            dirs,
            _temp_dir: Some(temp_dir),
        }
    }
}

impl Drop for SandboxDirGuard {
    fn drop(&mut self) {
        for dir in &self.dirs {
            for _ in 0..3 {
                if !dir.exists() || fs::remove_dir_all(dir).is_ok() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
    }
}

#[cfg(any(windows, unix))]
fn create_dir_link(target: &Path, link: &Path) -> bool {
    if let Some(parent) = link.parent() {
        let _ = fs::create_dir_all(parent);
    }
    #[cfg(windows)]
    {
        std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
}

fn build_skill_bundle_mock_app() -> (
    SandboxDirGuard,
    tauri::App<tauri::test::MockRuntime>,
    tauri::WebviewWindow<tauri::test::MockRuntime>,
    PathBuf,
    PathBuf,
) {
    let (temp_dir, app) = crate::tauri_test_harness::build_isolated_mock_app("sb", |builder| {
        builder.invoke_handler(tauri::generate_handler![
            skill_bundle_export,
            skill_bundle_verify,
            skill_bundle_import,
            skill_bundle_list_installed,
            skill_bundle_list_trusted_publishers,
            skill_bundle_add_trusted_publisher,
            skill_bundle_revoke_trusted_publisher,
            skill_bundle_mark_reviewed,
            skill_bundle_export_declarative_skill_md,
        ])
    });
    let sandbox_guard = SandboxDirGuard::for_mock_app_with_tempdir(&app, temp_dir);
    let win = ensure_main_window(&app);
    let data_dir = app.path().app_data_dir().expect("mock app_data_dir");
    let trust_dir = data_dir.join("skill_bundle");
    let install_root = data_dir.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&trust_dir).expect("create mock trust_dir");
    fs::create_dir_all(&install_root).expect("create mock install_root");
    crate::fs_scope::grant_dir_subtree(&install_root).expect("grant mock install_root");
    (sandbox_guard, app, win, trust_dir, install_root)
}

fn write_zip_entries(dest: &Path, entries: &[(&str, &[u8])]) {
    let file = fs::File::create(dest).expect("create zip");
    let mut writer = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for (name, bytes) in entries {
        writer.start_file(*name, opts).expect("start zip entry");
        writer.write_all(bytes).expect("write zip entry");
    }
    writer.finish().expect("finish zip");
}

fn make_signed_bundle(
    dir: &Path,
    id: &str,
    version: &str,
    publisher_id: &str,
    key_id: &str,
    content_bytes: &[u8],
) -> (PathBuf, String, String, Vec<u8>) {
    let skills_root = dir.join(format!("src-{id}-{version}-{}", unique_suffix()));
    let skill_file_rel = format!("{id}/skill.md");
    let skill_file = skills_root.join(&skill_file_rel);
    fs::create_dir_all(skill_file.parent().expect("parent")).expect("mkdir skill");
    fs::write(&skill_file, content_bytes).expect("write skill.md");
    let archive_manifest = archive::build_manifest(&skills_root).expect("archive manifest");
    let bundle_rel = format!("skills/{id}/skill.md");
    let manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: id.to_string(),
        name: format!("Skill {id}"),
        version: version.to_string(),
        content_hash: archive_manifest.content_digest,
        source: "unit-test".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec!["outline".to_string()],
            writable_artifacts: vec![],
        },
        files: vec![BundleFileRef {
            path: bundle_rel.clone(),
            hash: archive::block_hash(content_bytes),
            size: content_bytes.len() as u64,
        }],
    };
    let manifest_raw = serde_json::to_vec_pretty(&manifest).expect("serialize manifest");
    let manifest_sha = manifest_sha256_of(&manifest_raw);

    let rng = ring::rand::SystemRandom::new();
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("gen ed25519");
    let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("parse pkcs8");
    let pub_b64 = BASE64_STANDARD.encode(kp.public_key().as_ref());
    let payload = build_publisher_signing_message(&manifest, &manifest_sha);
    let sig_b64 = BASE64_STANDARD.encode(kp.sign(&payload).as_ref());
    let sig_json = json!({
        "schema": SKILL_BUNDLE_SIGNATURE_SCHEMA,
        "algorithm": "ed25519",
        "publisher_id": publisher_id,
        "key_id": key_id,
        "public_key_base64": pub_b64,
        "signature_base64": sig_b64,
        "manifest_sha256": manifest_sha,
        "signed_at": "2026-12-20T00:00:00Z",
    });
    let sig_raw = serde_json::to_vec_pretty(&sig_json).expect("serialize sig");

    let bundle_path = dir.join(format!("{id}-{version}.nbskill.zip"));
    write_zip_entries(
        &bundle_path,
        &[
            (SKILL_BUNDLE_MANIFEST_FILE, &manifest_raw),
            (SKILL_BUNDLE_SIGNATURE_FILE, &sig_raw),
            (&bundle_rel, content_bytes),
        ],
    );
    write_checksum_sidecar(&bundle_path, &manifest_sha).expect("write sidecar");
    (bundle_path, pub_b64, manifest_sha, manifest_raw)
}

#[test]
fn normalize_lexical_segments_covers_curdir_root_and_relative_forms() {
    let (root_cur, segs_cur) = normalize_lexical_segments(Path::new("/a/./b/c")).expect("curdir");
    assert_eq!(root_cur.as_deref(), Some("/"));
    assert_eq!(segs_cur, vec!["a", "b", "c"]);

    let (root_rel, segs_rel) =
        normalize_lexical_segments(Path::new("rel/./dir")).expect("relative");
    assert_eq!(root_rel, None);
    assert_eq!(segs_rel, vec!["rel", "dir"]);

    #[cfg(windows)]
    {
        let (root_drv, segs_drv) =
            normalize_lexical_segments(Path::new("C:foo/bar")).expect("drive relative");
        assert_eq!(root_drv.as_deref(), Some("c:"));
        assert_eq!(segs_drv, vec!["foo", "bar"]);
    }
}

#[test]
fn all_skill_bundle_tauri_commands_work_end_to_end_via_mock_ipc() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("mock-ipc");
    let (_data_guard, _app, win, trust_dir, install_root) = build_skill_bundle_mock_app();

    // 1) skill_bundle_export (Ok + Err)
    let src_root = tmp.path.join("src");
    fs::create_dir_all(src_root.join("alpha")).expect("mkdir alpha");
    fs::create_dir_all(src_root.join("beta")).expect("mkdir beta");
    fs::write(
        src_root.join("alpha/skill.md"),
        b"---\nname: Alpha\ndescription: First skill\n---\n\n# Alpha\n",
    )
    .expect("write alpha");
    fs::write(src_root.join("beta/skill.md"), b"# Beta\n").expect("write beta");
    let exported_path = tmp.path.join("multi.nbskill.zip");

    let exp_err = invoke_ipc_json(
        &win,
        "skill_bundle_export",
        json!({
            "skillIds": [],
            "sourceRoot": src_root.to_string_lossy(),
            "destPath": exported_path.to_string_lossy(),
        }),
    )
    .expect_err("empty skill_ids must fail");
    assert!(exp_err.to_string().contains("must not be empty"));

    let exp_ok = invoke_ipc_json(
        &win,
        "skill_bundle_export",
        json!({
            "skillIds": ["beta", "alpha"],
            "sourceRoot": src_root.to_string_lossy(),
            "destPath": exported_path.to_string_lossy(),
        }),
    )
    .expect("multi-skill export ok");
    assert_eq!(exp_ok["file_count"], 2);

    // 2) skill_bundle_verify (Ok + Err)
    let verify_ok = invoke_ipc_json(
        &win,
        "skill_bundle_verify",
        json!({
            "bundlePath": exported_path.to_string_lossy(),
            "destRoot": null,
        }),
    )
    .expect("verify ok");
    assert_eq!(verify_ok["ok"], true);
    assert_eq!(verify_ok["signature_status"], "unsigned");

    let verify_err = invoke_ipc_json(
        &win,
        "skill_bundle_verify",
        json!({
            "bundlePath": tmp.path.join("missing.nbskill.zip").to_string_lossy(),
        }),
    )
    .expect_err("missing bundle verify err");
    assert!(verify_err.to_string().contains("open"));

    // 3) skill_bundle_list_trusted_publishers (empty initially)
    let initial_trust = invoke_ipc_json(
        &win,
        "skill_bundle_list_trusted_publishers",
        json!({ "destRoot": null }),
    )
    .expect("list trusted empty");
    assert_eq!(initial_trust.as_array().expect("array").len(), 0);

    // 4) add/revoke trusted publisher reject confirmed=false without native dialog
    let add_err = invoke_ipc_json(
        &win,
        "skill_bundle_add_trusted_publisher",
        json!({
            "destRoot": null,
            "publisherId": "pub-1",
            "keyId": "k1",
            "publicKeyBase64": BASE64_STANDARD.encode([1u8; 32]),
            "confirmed": false,
        }),
    )
    .expect_err("add unconfirmed must fail");
    assert!(add_err.to_string().contains("confirmed=true"));

    let revoke_err = invoke_ipc_json(
        &win,
        "skill_bundle_revoke_trusted_publisher",
        json!({
            "destRoot": null,
            "publisherId": "pub-1",
            "keyId": "k1",
            "confirmed": false,
        }),
    )
    .expect_err("revoke unconfirmed must fail");
    assert!(revoke_err.to_string().contains("confirmed=true"));

    // 5) Prepare a trusted-signed bundle and register its key in host trust_dir
    let (signed_zip, pub_b64, _sha, _raw_manifest) = make_signed_bundle(
        &tmp.path,
        "trusted-one",
        "1.0.0",
        "pub-ipc",
        "k-ipc",
        b"---\nname: Trusted One\ndescription: Signed IPC skill\n---\n\n# Trusted One\n",
    );
    add_trusted_publisher_impl_with_dirs(
        &trust_dir,
        &[trust_dir.as_path()],
        TrustedPublisherKey {
            publisher_id: "pub-ipc".to_string(),
            key_id: "k-ipc".to_string(),
            public_key_base64: pub_b64,
            revoked: false,
        },
        true,
    )
    .expect("seed trusted key");

    let trust_listed = invoke_ipc_json(&win, "skill_bundle_list_trusted_publishers", json!({}))
        .expect("list trusted after seed");
    assert_eq!(trust_listed.as_array().expect("array").len(), 1);

    // 6) skill_bundle_import (outside root err, rejected bundle err, trusted signed ok!)
    let import_outside = invoke_ipc_json(
        &win,
        "skill_bundle_import",
        json!({
            "bundlePath": signed_zip.to_string_lossy(),
            "destRoot": tmp.path.join("outside").to_string_lossy(),
            "confirmed": true,
        }),
    )
    .expect_err("outside dest_root rejected");
    assert!(import_outside.to_string().contains("must stay inside host"));

    let bad_zip = tmp.path.join("no-sidecar.nbskill.zip");
    fs::copy(&exported_path, &bad_zip).expect("copy unsigned without sidecar");
    let import_rejected = invoke_ipc_json(
        &win,
        "skill_bundle_import",
        json!({
            "bundlePath": bad_zip.to_string_lossy(),
            "destRoot": install_root.to_string_lossy(),
            "confirmed": true,
        }),
    )
    .expect_err("pre-verify rejected bundle");
    assert!(import_rejected
        .to_string()
        .contains("pre-verify rejected bundle"));

    let import_ok = invoke_ipc_json(
        &win,
        "skill_bundle_import",
        json!({
            "bundlePath": signed_zip.to_string_lossy(),
            "destRoot": install_root.to_string_lossy(),
            "confirmed": true,
        }),
    )
    .expect("trusted signed import skips native dialog and succeeds");
    assert_eq!(import_ok["ok"], true);
    assert_eq!(import_ok["signature_status"], "verified_trusted");
    let installed_dir = import_ok["installed_dir"]
        .as_str()
        .expect("installed_dir")
        .to_string();

    // 7) skill_bundle_list_installed
    let installed_list = invoke_ipc_json(
        &win,
        "skill_bundle_list_installed",
        json!({ "destRoot": install_root.to_string_lossy() }),
    )
    .expect("list installed ok");
    let arr = installed_list.as_array().expect("installed array");
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["trust_level"], "untrusted");
    assert_eq!(arr[0]["publisher_verified"], true);

    // 8) skill_bundle_export_declarative_skill_md rejected before review
    let decl_out = tmp.path.join("decl-export").join(".agents").join("skills");
    let decl_denied = invoke_ipc_json(
        &win,
        "skill_bundle_export_declarative_skill_md",
        json!({
            "installedDir": installed_dir,
            "destRoot": decl_out.to_string_lossy(),
            "skillId": null,
            "overwrite": false,
        }),
    )
    .expect_err("unreviewed export rejected");
    assert!(!decl_denied.to_string().is_empty());

    // 9) skill_bundle_mark_reviewed (unconfirmed err, outside err, reviewed=true, export ok, reviewed=false)
    let mark_unconfirmed = invoke_ipc_json(
        &win,
        "skill_bundle_mark_reviewed",
        json!({
            "installedDir": installed_dir,
            "reviewed": true,
            "confirmed": false,
            "reviewerNote": "nope",
        }),
    )
    .expect_err("mark_reviewed requires confirmed=true");
    assert!(!mark_unconfirmed.to_string().is_empty());

    let mark_outside = invoke_ipc_json(
        &win,
        "skill_bundle_mark_reviewed",
        json!({
            "installedDir": tmp.path.join("outside-pkg").to_string_lossy(),
            "reviewed": true,
            "confirmed": true,
            "reviewerNote": null,
        }),
    )
    .expect_err("mark_reviewed rejects non-host path");
    assert!(mark_outside.to_string().contains("must stay inside host"));

    let mark_ok = invoke_ipc_json(
        &win,
        "skill_bundle_mark_reviewed",
        json!({
            "installedDir": installed_dir,
            "reviewed": true,
            "confirmed": true,
            "reviewerNote": "ipc reviewed",
        }),
    )
    .expect("mark_reviewed ok");
    assert_eq!(mark_ok["trust_level"], "reviewed");

    let decl_ok = invoke_ipc_json(
        &win,
        "skill_bundle_export_declarative_skill_md",
        json!({
            "installedDir": installed_dir,
            "destRoot": decl_out.to_string_lossy(),
            "skillId": "trusted-one",
            "overwrite": true,
        }),
    )
    .expect("declarative export ok after review");
    assert_eq!(decl_ok["exported_skill_name"], "trusted-one");

    let revoke_review = invoke_ipc_json(
        &win,
        "skill_bundle_mark_reviewed",
        json!({
            "installedDir": installed_dir,
            "reviewed": false,
            "confirmed": true,
            "reviewerNote": null,
        }),
    )
    .expect("revoke review ok");
    assert_eq!(revoke_review["trust_level"], "untrusted");
}

#[tokio::test]
async fn skill_bundle_confirm_gated_helpers_cover_approve_cancel_and_preverify_branches() {
    let _serial = global_test_serial_async().await;
    let tmp = TempDirGuard::new("confirm-helpers");
    crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant confirm-helpers tmp");
    let (_data_guard, app, _win, trust_dir, install_root) = build_skill_bundle_mock_app();

    // 1) add_trusted_publisher_with_confirm: confirmed=false, cancelled, approved
    let pk_b64 = BASE64_STANDARD.encode([42u8; 32]);
    let ok_confirm = || -> ConfirmFn<'static> { Box::new(|_t, _m| Box::pin(async { Ok(()) })) };
    let cancel_confirm = || -> ConfirmFn<'static> {
        Box::new(|_t, _m| {
            Box::pin(async {
                Err("[skill_bundle] user cancelled native trust-store confirmation".into())
            })
        })
    };
    let add_unconf = skill_bundle_add_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub-c".into(),
        "k1".into(),
        pk_b64.clone(),
        false,
        ok_confirm(),
    )
    .await
    .expect_err("confirmed=false rejected");
    assert!(add_unconf.contains("confirmed=true"));

    let add_cancel = skill_bundle_add_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub-c".into(),
        "k1".into(),
        pk_b64.clone(),
        true,
        cancel_confirm(),
    )
    .await
    .expect_err("cancel propagated");
    assert!(add_cancel.contains("cancelled"));

    let add_ok = skill_bundle_add_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub-c".into(),
        "k1".into(),
        pk_b64,
        true,
        ok_confirm(),
    )
    .await
    .expect("approved add succeeds");
    assert_eq!(add_ok.len(), 1);

    // 2) revoke_trusted_publisher_with_confirm: confirmed=false, cancelled, approved
    let rev_unconf = skill_bundle_revoke_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub-c".into(),
        "k1".into(),
        false,
        ok_confirm(),
    )
    .await
    .expect_err("confirmed=false rejected");
    assert!(rev_unconf.contains("confirmed=true"));

    let rev_cancel = skill_bundle_revoke_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub-c".into(),
        "k1".into(),
        true,
        cancel_confirm(),
    )
    .await
    .expect_err("cancel propagated");
    assert!(rev_cancel.contains("cancelled"));

    let rev_ok = skill_bundle_revoke_trusted_publisher_with_confirm(
        app.handle().clone(),
        "pub-c".into(),
        "k1".into(),
        true,
        ok_confirm(),
    )
    .await
    .expect("approved revoke succeeds");
    assert!(rev_ok[0].revoked);

    // 3) import_with_confirm: pre_verify.ok==false with EMPTY rejected (content_hash mismatch only)
    let mismatch_manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: "mm".to_string(),
        name: "Mismatch".to_string(),
        version: "1.0.0".to_string(),
        content_hash: "0".repeat(64),
        source: "unit-test".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![BundleFileRef {
            path: "skills/mm/skill.md".to_string(),
            hash: archive::block_hash(b"ok"),
            size: 2,
        }],
    };
    let mm_raw = serde_json::to_vec(&mismatch_manifest).expect("ser mm");
    let mm_zip = tmp.path.join("mm.nbskill.zip");
    write_zip_entries(
        &mm_zip,
        &[
            (SKILL_BUNDLE_MANIFEST_FILE, &mm_raw),
            ("skills/mm/skill.md", b"ok"),
        ],
    );
    write_checksum_sidecar(&mm_zip, &manifest_sha256_of(&mm_raw)).expect("sidecar mm");
    let mm_err = skill_bundle_import_with_confirm(
        app.handle().clone(),
        mm_zip.to_string_lossy().to_string(),
        install_root.to_string_lossy().to_string(),
        true,
        ok_confirm(),
    )
    .await
    .expect_err("content_hash mismatch rejected");
    assert!(
        mm_err.contains("signature_status=unsigned"),
        "expected empty-rejected fallback reason, got: {mm_err}"
    );

    // 4) import_with_confirm: valid unsigned bundle -> confirm cancelled vs confirm approved
    let src_dir = tmp.path.join("unsigned-src");
    fs::create_dir_all(src_dir.join("uns")).expect("mkdir uns");
    fs::write(src_dir.join("uns/skill.md"), b"# Unsigned\n").expect("write uns");
    let uns_zip = tmp.path.join("uns.nbskill.zip");
    export_impl(&["uns".to_string()], &src_dir, &uns_zip).expect("export unsigned");

    let uns_cancel = skill_bundle_import_with_confirm(
        app.handle().clone(),
        uns_zip.to_string_lossy().to_string(),
        install_root.to_string_lossy().to_string(),
        true,
        cancel_confirm(),
    )
    .await
    .expect_err("cancelled unsigned import");
    assert!(uns_cancel.contains("cancelled"));

    let uns_ok = skill_bundle_import_with_confirm(
        app.handle().clone(),
        uns_zip.to_string_lossy().to_string(),
        install_root.to_string_lossy().to_string(),
        true,
        ok_confirm(),
    )
    .await
    .expect("approved unsigned import succeeds");
    assert_eq!(uns_ok.signature_status, "unsigned");
    assert!(trust_dir.is_dir());
}

#[test]
fn skill_bundle_io_covers_raw_cd_edge_cases_and_zip_bomb_limits() {
    let tmp = TempDirGuard::new("io-cd-bomb");

    // 1) File < 22 bytes
    let tiny = tmp.path.join("tiny.zip");
    fs::write(&tiny, b"short").expect("write tiny");
    assert!(read_bundle_entries(&tiny).is_err());

    // 2) File >= 22 bytes without EOCD signature
    let no_eocd = tmp.path.join("no-eocd.zip");
    fs::write(&no_eocd, [0x11u8; 32]).expect("write no_eocd");
    assert!(read_bundle_entries(&no_eocd).is_err());

    // 3) Synthetic ZIP64 EOCD sentinel (entry_count = 0xffff)
    let mut zip64_eocd = vec![0u8; 22];
    zip64_eocd[0..4].copy_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    zip64_eocd[10..12].copy_from_slice(&0xffffu16.to_le_bytes());
    let zip64_path = tmp.path.join("zip64.zip");
    fs::write(&zip64_path, &zip64_eocd).expect("write zip64");
    assert!(read_bundle_entries(&zip64_path).is_err());

    // 4) Synthetic EOCD with cd_offset + cd_size > file_len
    let mut bad_bounds = vec![0u8; 22];
    bad_bounds[0..4].copy_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    bad_bounds[10..12].copy_from_slice(&1u16.to_le_bytes());
    bad_bounds[12..16].copy_from_slice(&100u32.to_le_bytes());
    bad_bounds[16..20].copy_from_slice(&10u32.to_le_bytes());
    let bad_bounds_path = tmp.path.join("bad-bounds.zip");
    fs::write(&bad_bounds_path, &bad_bounds).expect("write bad_bounds");
    assert!(read_bundle_entries(&bad_bounds_path).is_err());

    // 5) Synthetic EOCD with bad CD signature (hits break on line 87)
    let mut bad_cd_sig = vec![0xAAu8; 64];
    let eocd_off = 42usize;
    bad_cd_sig[eocd_off..eocd_off + 4].copy_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    bad_cd_sig[eocd_off + 10..eocd_off + 12].copy_from_slice(&1u16.to_le_bytes());
    bad_cd_sig[eocd_off + 12..eocd_off + 16].copy_from_slice(&42u32.to_le_bytes());
    bad_cd_sig[eocd_off + 16..eocd_off + 20].copy_from_slice(&0u32.to_le_bytes());
    let bad_cd_sig_path = tmp.path.join("bad-cd-sig.zip");
    fs::write(&bad_cd_sig_path, &bad_cd_sig).expect("write bad_cd_sig");
    assert!(read_bundle_entries(&bad_cd_sig_path).is_err());

    // 6) Synthetic EOCD with valid CD sig but name_len overflowing cd.len() (hits break on line 93)
    let mut trunc_name = vec![0u8; 46 + 22];
    trunc_name[0..4].copy_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
    trunc_name[28..30].copy_from_slice(&50u16.to_le_bytes());
    trunc_name[46..50].copy_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    trunc_name[56..58].copy_from_slice(&1u16.to_le_bytes());
    trunc_name[58..62].copy_from_slice(&46u32.to_le_bytes());
    trunc_name[62..66].copy_from_slice(&0u32.to_le_bytes());
    let trunc_name_path = tmp.path.join("trunc-name.zip");
    fs::write(&trunc_name_path, &trunc_name).expect("write trunc_name");
    assert!(read_bundle_entries(&trunc_name_path).is_err());

    // 7) Total archive zip bomb ratio exceeded (17 x 63 KiB zeros; each entry < 64 KiB)
    let total_bomb = tmp.path.join("total-bomb.nbskill.zip");
    {
        let f = fs::File::create(&total_bomb).expect("create total bomb");
        let mut zw = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let chunk = vec![0u8; 63 * 1024];
        for i in 0..17 {
            zw.start_file(format!("skills/demo/p{i}.md"), opts)
                .expect("start bomb entry");
            zw.write_all(&chunk).expect("write bomb chunk");
        }
        zw.finish().expect("finish total bomb");
    }
    let total_bomb_err = read_bundle_entries(&total_bomb).expect_err("total ratio exceeded");
    assert!(
        total_bomb_err.contains("total zip bomb compression ratio exceeded"),
        "got: {total_bomb_err}"
    );

    // 8) MAX_BYTES exceeded via streamed zero entry
    let max_bytes_zip = tmp.path.join("max-bytes.nbskill.zip");
    {
        let f = fs::File::create(&max_bytes_zip).expect("create max bytes zip");
        let mut zw = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        zw.start_file("skills/demo/huge.md", opts)
            .expect("start huge entry");
        let chunk = [0u8; 64 * 1024];
        let mut remaining = MAX_BYTES + 1;
        while remaining > 0 {
            let n = remaining.min(chunk.len() as u64) as usize;
            zw.write_all(&chunk[..n]).expect("write huge chunk");
            remaining -= n as u64;
        }
        zw.finish().expect("finish huge zip");
    }
    let max_err = read_bundle_entries(&max_bytes_zip).expect_err("MAX_BYTES exceeded");
    assert!(max_err.contains("MAX_BYTES"), "got: {max_err}");
}

#[test]
fn skill_bundle_io_covers_trust_store_crud_and_signature_error_statuses() {
    #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
    let mut tmp = TempDirGuard::new("io-trust-crud");
    let dir_a = tmp.path.join("trust-a");
    let dir_b = tmp.path.join("trust-b");
    let dir_c = tmp.path.join("trust-c");
    fs::create_dir_all(&dir_a).expect("mkdir trust-a");
    fs::create_dir_all(&dir_b).expect("mkdir trust-b");
    fs::create_dir_all(&dir_c).expect("mkdir trust-c");

    // 1) registry path is a directory (not regular file)
    let dir_as_reg = tmp.path.join("reg-is-dir");
    fs::create_dir_all(dir_as_reg.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE))
        .expect("mkdir fake reg");
    let not_file_err =
        load_trusted_publisher_keys(&[dir_as_reg.as_path()]).expect_err("dir reg rejected");
    assert!(not_file_err.contains("not a regular file"));

    // 2) symlink / junction registry & trust root rejections
    #[cfg(any(windows, unix))]
    {
        let target = tmp.path.join("link-target");
        fs::create_dir_all(&target).expect("mkdir target");

        let linked_root = tmp.path.join("linked-root");
        if create_dir_link(&target, &linked_root) {
            tmp.register_link(linked_root.clone());
            assert!(list_trusted_publishers_merged(&[linked_root.as_path()]).is_err());
            assert!(add_trusted_publisher_impl_with_dirs(
                &linked_root,
                &[dir_a.as_path()],
                TrustedPublisherKey {
                    publisher_id: "p".into(),
                    key_id: "k".into(),
                    public_key_base64: BASE64_STANDARD.encode([1u8; 32]),
                    revoked: false,
                },
                true,
            )
            .is_err());
            assert!(add_trusted_publisher_impl_with_dirs(
                &dir_a,
                &[linked_root.as_path()],
                TrustedPublisherKey {
                    publisher_id: "p".into(),
                    key_id: "k".into(),
                    public_key_base64: BASE64_STANDARD.encode([1u8; 32]),
                    revoked: false,
                },
                true,
            )
            .is_err());
            assert!(revoke_trusted_publisher_impl_with_dirs(
                &[linked_root.as_path()],
                "p",
                "k",
                true,
            )
            .is_err());
        }

        let reg_link_dir = tmp.path.join("reg-link-dir");
        fs::create_dir_all(&reg_link_dir).expect("mkdir reg_link_dir");
        let reg_link = reg_link_dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE);
        if create_dir_link(&target, &reg_link) {
            tmp.register_link(reg_link);
            let sym_reg_err =
                load_trusted_publisher_keys(&[reg_link_dir.as_path()]).expect_err("symlink reg");
            assert!(sym_reg_err.contains("symlink trusted-publishers registry rejected"));
        }
    }

    // 3) non-NotFound symlink_metadata error on Unix (parent is a regular file -> ENOTDIR)
    #[cfg(unix)]
    {
        let file_blocker = tmp.path.join("file-blocker");
        fs::write(&file_blocker, b"x").expect("write blocker");
        let load_err =
            load_trusted_publisher_keys(&[file_blocker.as_path()]).expect_err("ENOTDIR load error");
        assert!(load_err.contains("failed to inspect trusted-publishers registry"));
        let root_err = list_trusted_publishers_merged(&[file_blocker.join("sub").as_path()])
            .expect_err("ENOTDIR trust root error");
        assert!(root_err.contains("failed to inspect trust root"));
    }

    // 4) add_trusted_publisher_impl_with_dirs validation errors
    let pk1 = BASE64_STANDARD.encode([11u8; 32]);
    let pk2 = BASE64_STANDARD.encode([22u8; 32]);
    assert!(add_trusted_publisher_impl_with_dirs(
        &dir_a,
        &[dir_a.as_path()],
        TrustedPublisherKey {
            publisher_id: "bad\nid".into(),
            key_id: "k1".into(),
            public_key_base64: pk1.clone(),
            revoked: false,
        },
        true,
    )
    .is_err());
    assert!(add_trusted_publisher_impl_with_dirs(
        &dir_a,
        &[dir_a.as_path()],
        TrustedPublisherKey {
            publisher_id: "p1".into(),
            key_id: "k1".into(),
            public_key_base64: "!!!not-base64!!!".into(),
            revoked: false,
        },
        true,
    )
    .unwrap_err()
    .contains("invalid base64"));
    assert!(add_trusted_publisher_impl_with_dirs(
        &dir_a,
        &[dir_a.as_path()],
        TrustedPublisherKey {
            publisher_id: "p1".into(),
            key_id: "k1".into(),
            public_key_base64: BASE64_STANDARD.encode([1u8; 16]),
            revoked: false,
        },
        true,
    )
    .unwrap_err()
    .contains("expected 32 bytes"));

    // 5) trust_root NOT inside all_trust_dirs + idempotent re-add + overwrite rejection + sorting
    let added = add_trusted_publisher_impl_with_dirs(
        &dir_a,
        &[dir_b.as_path()],
        TrustedPublisherKey {
            publisher_id: "pub-z".into(),
            key_id: "k2".into(),
            public_key_base64: pk1.clone(),
            revoked: false,
        },
        true,
    )
    .expect("add with trust_root outside all_trust_dirs");
    assert_eq!(added.len(), 1);

    let readded = add_trusted_publisher_impl_with_dirs(
        &dir_a,
        &[dir_a.as_path()],
        TrustedPublisherKey {
            publisher_id: "pub-z".into(),
            key_id: "k2".into(),
            public_key_base64: pk1.clone(),
            revoked: false,
        },
        true,
    )
    .expect("idempotent re-add identical key");
    assert_eq!(readded.len(), 1);

    let overwrite_err = add_trusted_publisher_impl_with_dirs(
        &dir_a,
        &[dir_a.as_path()],
        TrustedPublisherKey {
            publisher_id: "pub-z".into(),
            key_id: "k2".into(),
            public_key_base64: pk2.clone(),
            revoked: false,
        },
        true,
    )
    .expect_err("overwrite active key with different pubkey rejected");
    assert!(overwrite_err.contains("refusing to overwrite"));

    // Add second key with same publisher_id different key_id and another publisher_id to hit sort comparator
    add_trusted_publisher_impl_with_dirs(
        &dir_a,
        &[dir_a.as_path()],
        TrustedPublisherKey {
            publisher_id: "pub-z".into(),
            key_id: "k1".into(),
            public_key_base64: pk2.clone(),
            revoked: false,
        },
        true,
    )
    .expect("add pub-z:k1");
    add_trusted_publisher_impl_with_dirs(
        &dir_b,
        &[dir_b.as_path()],
        TrustedPublisherKey {
            publisher_id: "pub-a".into(),
            key_id: "k9".into(),
            public_key_base64: BASE64_STANDARD.encode([33u8; 32]),
            revoked: false,
        },
        true,
    )
    .expect("add pub-a:k9");

    // Duplicate across dir_a (active) and dir_c (revoked) verifies merge OR semantics
    fs::write(
        dir_c.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
        serde_json::to_vec(&vec![TrustedPublisherKey {
            publisher_id: "pub-z".into(),
            key_id: "k2".into(),
            public_key_base64: pk1,
            revoked: true,
        }])
        .expect("ser dir_c"),
    )
    .expect("write dir_c");
    let merged =
        list_trusted_publishers_merged(&[dir_a.as_path(), dir_b.as_path(), dir_c.as_path()])
            .expect("merged list");
    assert_eq!(merged.len(), 3);
    assert_eq!(merged[0].publisher_id, "pub-a");
    assert_eq!(merged[1].key_id, "k1");
    assert_eq!(merged[2].key_id, "k2");
    assert!(merged[2].revoked);

    // 6) revoke_trusted_publisher_impl_with_dirs error branches
    assert!(revoke_trusted_publisher_impl_with_dirs(&[dir_a.as_path()], "p", "k", false).is_err());
    assert!(revoke_trusted_publisher_impl_with_dirs(&[dir_a.as_path()], " ", "k", true).is_err());
    assert!(
        revoke_trusted_publisher_impl_with_dirs(&[dir_a.as_path()], "missing", "k", true)
            .unwrap_err()
            .contains("not found")
    );

    // 7) verify_impl_with_trusted_dirs: malformed semver NOT duplicated + revoked + invalid sig
    let bad_combo = SkillBundleManifest {
        schema: "wrong/0".to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: "combo".to_string(),
        name: "Combo".to_string(),
        version: "1.0.0".to_string(),
        content_hash: "0".repeat(64),
        source: "unit-test".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "bad-ver".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![],
    };
    let combo_raw = serde_json::to_vec(&bad_combo).expect("ser combo");
    let combo_zip = tmp.path.join("combo-semver.nbskill.zip");
    write_zip_entries(&combo_zip, &[(SKILL_BUNDLE_MANIFEST_FILE, &combo_raw)]);
    let combo_res = verify_impl_with_trusted_dirs(&combo_zip, &[]).expect("verify combo");
    assert!(combo_res.rejected.iter().any(|r| r.contains("semver")));

    // Revoked signature status
    let (rev_zip, rev_pub_b64, _sha, _raw) = make_signed_bundle(
        &tmp.path,
        "rev-sig",
        "1.0.0",
        "pub-rev",
        "k-rev",
        b"# Revoked Skill\n",
    );
    let rev_store = tmp.path.join("rev-store");
    fs::create_dir_all(&rev_store).expect("mkdir rev-store");
    fs::write(
        rev_store.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
        serde_json::to_vec(&vec![TrustedPublisherKey {
            publisher_id: "pub-rev".into(),
            key_id: "k-rev".into(),
            public_key_base64: rev_pub_b64,
            revoked: true,
        }])
        .expect("ser rev store"),
    )
    .expect("write rev store");
    let rev_res =
        verify_impl_with_trusted_dirs(&rev_zip, &[rev_store.as_path()]).expect("verify revoked");
    assert!(!rev_res.ok);
    assert_eq!(rev_res.signature_status, "revoked");

    // Invalid (corrupt) signature.json status
    let valid_m = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: "invsig".to_string(),
        name: "InvSig".to_string(),
        version: "1.0.0".to_string(),
        content_hash: "0".repeat(64),
        source: "unit-test".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![],
    };
    let inv_raw = serde_json::to_vec(&valid_m).expect("ser inv");
    let inv_zip = tmp.path.join("inv-sig.nbskill.zip");
    write_zip_entries(
        &inv_zip,
        &[
            (SKILL_BUNDLE_MANIFEST_FILE, &inv_raw),
            (SKILL_BUNDLE_SIGNATURE_FILE, b"{corrupt"),
        ],
    );
    write_checksum_sidecar(&inv_zip, &manifest_sha256_of(&inv_raw)).expect("sidecar inv");
    let inv_res = verify_impl_with_trusted_dirs(&inv_zip, &[]).expect("verify inv");
    assert!(!inv_res.ok);
    assert_eq!(inv_res.signature_status, "invalid");
}

#[test]
fn resolve_host_install_helpers_reject_traversal_in_host_root() {
    let bad_root = Path::new("/tmp/../niko-host/user-assets");
    assert!(resolve_host_install_dest_root(bad_root, "/tmp/niko-host/user-assets/pkg").is_err());
    assert!(resolve_host_installed_subdir(bad_root, "/tmp/niko-host/user-assets/pkg").is_err());
    let good_root = Path::new("/tmp/niko-host/user-assets");
    assert!(resolve_host_installed_subdir(good_root, "/tmp/niko-host/user-assets/pkg/..").is_err());
}

#[test]
fn resolve_host_install_helpers_cover_empty_curdir_exact_root_and_subdir() {
    let dir = TempDirGuard::new("batchc-host-helpers");
    let host_root = dir.path.join("user-assets");
    fs::create_dir_all(host_root.join("pkg-a")).expect("mkdir pkg-a");

    // Empty trimmed dest_root defaults to host root; empty installed_dir is rejected.
    assert_eq!(
        resolve_host_install_dest_root(&host_root, "   ").expect("empty dest_root ok"),
        host_root
    );
    assert!(resolve_host_installed_subdir(&host_root, "   ").is_err());

    // Exact host root is rejected by resolve_host_installed_subdir.
    let root_str = host_root.to_string_lossy();
    assert!(resolve_host_installed_subdir(&host_root, &root_str).is_err());

    // CurDir segment (`./`) is accepted and normalized lexically.
    let subdir_with_dot = host_root.join(".").join("pkg-a");
    let subdir_str = subdir_with_dot.to_string_lossy();
    let resolved = resolve_host_installed_subdir(&host_root, &subdir_str).expect("valid subdir");
    assert_eq!(resolved, subdir_with_dot);
}

#[tokio::test]
async fn w3c_skill_bundle_commands_reject_when_app_locked() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let (_cleanup, app, _win, _trust_dir, install_root) = build_skill_bundle_mock_app();
    let h = app.handle().clone();
    let root_s = install_root.to_string_lossy().to_string();
    let sub_s = install_root.join("pkg").to_string_lossy().to_string();
    let b_s = install_root.join("b.zip").to_string_lossy().to_string();
    let ok_confirm = || -> ConfirmFn<'static> { Box::new(|_t, _m| Box::pin(async { Ok(()) })) };

    let results: [(&str, Option<String>); 12] = [
        (
            "export",
            skill_bundle_export(vec![], root_s.clone(), b_s.clone())
                .await
                .err(),
        ),
        (
            "verify",
            skill_bundle_verify(h.clone(), b_s.clone(), None)
                .await
                .err(),
        ),
        (
            "import",
            skill_bundle_import(h.clone(), b_s.clone(), root_s.clone(), true)
                .await
                .err(),
        ),
        (
            "import_with_confirm",
            skill_bundle_import_with_confirm(
                h.clone(),
                b_s.clone(),
                root_s.clone(),
                true,
                ok_confirm(),
            )
            .await
            .err(),
        ),
        (
            "list_installed",
            skill_bundle_list_installed(h.clone(), root_s.clone())
                .await
                .err(),
        ),
        (
            "list_trusted_publishers",
            skill_bundle_list_trusted_publishers(h.clone(), None)
                .await
                .err(),
        ),
        (
            "add_trusted_publisher",
            skill_bundle_add_trusted_publisher(
                h.clone(),
                None,
                "pub".into(),
                "k1".into(),
                "AAAA".into(),
                true,
            )
            .await
            .err(),
        ),
        (
            "add_trusted_publisher_with_confirm",
            skill_bundle_add_trusted_publisher_with_confirm(
                h.clone(),
                "pub".into(),
                "k1".into(),
                "AAAA".into(),
                true,
                ok_confirm(),
            )
            .await
            .err(),
        ),
        (
            "revoke_trusted_publisher",
            skill_bundle_revoke_trusted_publisher(h.clone(), None, "pub".into(), "k1".into(), true)
                .await
                .err(),
        ),
        (
            "revoke_trusted_publisher_with_confirm",
            skill_bundle_revoke_trusted_publisher_with_confirm(
                h.clone(),
                "pub".into(),
                "k1".into(),
                true,
                ok_confirm(),
            )
            .await
            .err(),
        ),
        (
            "mark_reviewed",
            skill_bundle_mark_reviewed(h.clone(), sub_s.clone(), true, true, None)
                .await
                .err(),
        ),
        (
            "export_declarative_skill_md",
            skill_bundle_export_declarative_skill_md(h, sub_s, root_s, None, None)
                .await
                .err(),
        ),
    ];

    for (name, err_opt) in results {
        let err = err_opt.unwrap_or_default();
        assert!(
            err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
            "{name} expected APP_LOCK_LOCKED_ERR, got: {err}"
        );
    }
}

#[tokio::test]
async fn w3c_skill_bundle_command_validation_and_confirm_gates() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let (_cleanup, app, _win, _trust_dir, install_root) = build_skill_bundle_mock_app();
    let h = app.handle().clone();
    let tmp = TempDirGuard::new("w3c-cmd-val");
    let bad_zip = tmp.path.join("corrupt.nbskill.zip");
    fs::write(&bad_zip, b"not-a-zip-archive").expect("write bad zip");
    let root_s = install_root.to_string_lossy().to_string();
    let cancel_confirm = || -> ConfirmFn<'static> {
        Box::new(|_t, _m| {
            Box::pin(async {
                Err("[skill_bundle] user cancelled native trust-store confirmation".into())
            })
        })
    };

    // Corrupt zip fails pre-verify before confirm callback is ever invoked.
    let called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let called_cl = called.clone();
    let import_err = skill_bundle_import_with_confirm(
        h.clone(),
        bad_zip.to_string_lossy().to_string(),
        root_s.clone(),
        true,
        Box::new(move |_t, _m| {
            called_cl.store(true, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }),
    )
    .await
    .expect_err("corrupt zip rejected");
    assert!(!called.load(std::sync::atomic::Ordering::SeqCst));
    assert!(import_err.contains("skill_bundle"), "{import_err}");

    // confirmed=false short-circuits add/revoke before confirm callback.
    let add_err = skill_bundle_add_trusted_publisher_with_confirm(
        h.clone(),
        "pub".into(),
        "k1".into(),
        "AAAA".into(),
        false,
        cancel_confirm(),
    )
    .await
    .expect_err("add requires confirmed=true");
    assert!(add_err.contains("confirmed=true"), "{add_err}");

    let rev_err = skill_bundle_revoke_trusted_publisher_with_confirm(
        h.clone(),
        "pub".into(),
        "k1".into(),
        false,
        cancel_confirm(),
    )
    .await
    .expect_err("revoke requires confirmed=true");
    assert!(rev_err.contains("confirmed=true"), "{rev_err}");

    // Exact host root rejected by mark_reviewed and export_declarative_skill_md.
    assert!(
        skill_bundle_mark_reviewed(h.clone(), root_s.clone(), true, true, None)
            .await
            .is_err()
    );
    assert!(
        skill_bundle_export_declarative_skill_md(h, root_s.clone(), root_s, None, None)
            .await
            .is_err()
    );
}
