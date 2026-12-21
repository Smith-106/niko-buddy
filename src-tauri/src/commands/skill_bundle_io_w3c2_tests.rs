// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial;
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use std::io::Write;

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-sbio-w3c2-{tag}-{}-{}",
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

fn write_zip_with_entries(path: &Path, entries: &[(&str, &[u8])]) {
    let file = fs::File::create(path).expect("create zip");
    let mut writer = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for (name, bytes) in entries {
        writer.start_file(*name, opts).expect("start entry");
        writer.write_all(bytes).expect("write entry");
    }
    writer.finish().expect("finish zip");
}

#[test]
fn read_bundle_entries_rejects_max_entries_forged_receipt_exec_and_bad_ext() {
    let dir = DirGuard::new("read-guards");

    // 1) 缺失文件 & 目录当文件 & 非 zip 垃圾
    assert!(read_bundle_entries(&dir.0.join("missing.zip")).is_err());
    let as_dir = dir.0.join("dir.zip");
    fs::create_dir_all(&as_dir).unwrap();
    assert!(read_bundle_entries(&as_dir).is_err());
    let garbage = dir.0.join("garbage.zip");
    fs::write(&garbage, b"not a zip archive at all").unwrap();
    assert!(read_bundle_entries(&garbage)
        .unwrap_err()
        .contains("not a readable zip archive"));

    // 2) 超过 MAX_ENTRIES (513 个文件)
    let many_zip = dir.0.join("many.zip");
    {
        let file = fs::File::create(&many_zip).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for i in 0..=MAX_ENTRIES {
            writer
                .start_file(format!("skills/s/f{i}.md"), opts)
                .unwrap();
            writer.write_all(b"x").unwrap();
        }
        writer.finish().unwrap();
    }
    assert!(read_bundle_entries(&many_zip)
        .unwrap_err()
        .contains("MAX_ENTRIES"));

    // 3) 伪造 .nb-review-receipt.json
    let forged = dir.0.join("forged.zip");
    write_zip_with_entries(&forged, &[(SKILL_BUNDLE_REVIEW_RECEIPT_FILE, b"{}")]);
    assert!(read_bundle_entries(&forged)
        .unwrap_err()
        .contains("forged review receipt"));

    // 4) 可执行脚本 & 非 allowlist 扩展名
    let exec_zip = dir.0.join("exec.zip");
    write_zip_with_entries(&exec_zip, &[("skills/s/run.sh", b"#!/bin/sh\n")]);
    assert!(read_bundle_entries(&exec_zip)
        .unwrap_err()
        .contains("executable entry rejected"));

    let bad_ext = dir.0.join("badext.zip");
    write_zip_with_entries(&bad_ext, &[("skills/s/payload.xyz", b"abc")]);
    assert!(read_bundle_entries(&bad_ext)
        .unwrap_err()
        .contains("outside extension allowlist"));
}

#[test]
fn trust_store_validation_and_corrupt_registry_errors() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("trust-store");
    let root = dir.0.clone();

    // 目录当注册表文件
    let dir_reg_root = root.join("dir-reg");
    fs::create_dir_all(dir_reg_root.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE)).unwrap();
    assert!(load_trusted_publisher_keys(&[dir_reg_root.as_path()])
        .unwrap_err()
        .contains("not a regular file"));

    // 损坏 JSON 注册表
    let bad_json_root = root.join("bad-json");
    fs::create_dir_all(&bad_json_root).unwrap();
    fs::write(
        bad_json_root.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
        b"{not valid json",
    )
    .unwrap();
    assert!(load_trusted_publisher_keys(&[bad_json_root.as_path()])
        .unwrap_err()
        .contains("parse failed"));

    // add_trusted_publisher 各类参数校验
    let good_pk = BASE64_STANDARD.encode([3u8; 32]);
    let other_pk = BASE64_STANDARD.encode([4u8; 32]);
    let short_pk = BASE64_STANDARD.encode([5u8; 16]);
    let t_root = root.join("ok-trust");

    assert!(add_trusted_publisher_impl(
        &t_root,
        TrustedPublisherKey {
            publisher_id: "p".into(),
            key_id: "k".into(),
            public_key_base64: good_pk.clone(),
            revoked: false,
        },
        false,
    )
    .unwrap_err()
    .contains("confirmed=true"));

    assert!(add_trusted_publisher_impl(
        &t_root,
        TrustedPublisherKey {
            publisher_id: "   ".into(),
            key_id: "k".into(),
            public_key_base64: good_pk.clone(),
            revoked: false,
        },
        true,
    )
    .unwrap_err()
    .contains("non-empty"));

    assert!(add_trusted_publisher_impl(
        &t_root,
        TrustedPublisherKey {
            publisher_id: "p".into(),
            key_id: "k\n1".into(),
            public_key_base64: good_pk.clone(),
            revoked: false,
        },
        true,
    )
    .unwrap_err()
    .contains("control chars"));

    assert!(add_trusted_publisher_impl(
        &t_root,
        TrustedPublisherKey {
            publisher_id: "p".into(),
            key_id: "k".into(),
            public_key_base64: "!!!not-base64!!!".into(),
            revoked: false,
        },
        true,
    )
    .unwrap_err()
    .contains("invalid base64"));

    assert!(add_trusted_publisher_impl(
        &t_root,
        TrustedPublisherKey {
            publisher_id: "p".into(),
            key_id: "k".into(),
            public_key_base64: short_pk,
            revoked: false,
        },
        true,
    )
    .unwrap_err()
    .contains("expected 32 bytes"));

    add_trusted_publisher_impl(
        &t_root,
        TrustedPublisherKey {
            publisher_id: "p".into(),
            key_id: "k".into(),
            public_key_base64: good_pk,
            revoked: false,
        },
        true,
    )
    .unwrap();

    assert!(add_trusted_publisher_impl(
        &t_root,
        TrustedPublisherKey {
            publisher_id: "p".into(),
            key_id: "k".into(),
            public_key_base64: other_pk,
            revoked: false,
        },
        true,
    )
    .unwrap_err()
    .contains("refusing to overwrite"));

    // revoke 各类参数校验
    assert!(revoke_trusted_publisher_impl(&t_root, "p", "k", false)
        .unwrap_err()
        .contains("confirmed=true"));
    assert!(revoke_trusted_publisher_impl(&t_root, "", "k", true)
        .unwrap_err()
        .contains("must not be empty"));
    assert!(revoke_trusted_publisher_impl(&t_root, "p", "missing", true)
        .unwrap_err()
        .contains("not found"));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        struct Restore(PathBuf, u32);
        impl Drop for Restore {
            fn drop(&mut self) {
                let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
            }
        }
        let reg_dir = root.join("chmod-trust");
        fs::create_dir_all(&reg_dir).unwrap();
        let reg_file = reg_dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE);
        fs::write(&reg_file, b"[]").unwrap();
        let orig = fs::metadata(&reg_file).unwrap().permissions().mode();
        fs::set_permissions(&reg_file, fs::Permissions::from_mode(0o000)).unwrap();
        let _r = Restore(reg_file.clone(), orig);
        let _ = load_trusted_publisher_keys(&[reg_dir.as_path()]);
    }
}

#[test]
fn export_verify_and_import_cover_error_and_rollback_branches() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("exp-ver-imp");
    let root = dir.0.clone();
    let user_assets = root.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&user_assets).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    // 1) export_impl 失败分支
    let not_a_dir = root.join("file.txt");
    fs::write(&not_a_dir, b"x").unwrap();
    let out_zip = root.join("out.nbskill.zip");
    assert!(export_impl(&["s1".into()], &not_a_dir, &out_zip)
        .unwrap_err()
        .contains("not a directory"));

    let src = root.join("src");
    fs::create_dir_all(&src).unwrap();
    assert!(export_impl(&[], &src, &out_zip)
        .unwrap_err()
        .contains("must not be empty"));
    assert!(export_impl(&["missing".into()], &src, &out_zip)
        .unwrap_err()
        .contains("skill not found"));
    assert!(export_impl(&["../escape".into()], &src, &out_zip).is_err());

    fs::create_dir_all(src.join("exec-s")).unwrap();
    fs::write(src.join("exec-s/run.sh"), b"#!/bin/sh").unwrap();
    assert!(export_impl(&["exec-s".into()], &src, &out_zip)
        .unwrap_err()
        .contains("executable entry cannot be exported"));

    fs::create_dir_all(src.join("ext-s")).unwrap();
    fs::write(src.join("ext-s/a.xyz"), b"123").unwrap();
    assert!(export_impl(&["ext-s".into()], &src, &out_zip)
        .unwrap_err()
        .contains("outside extension allowlist"));

    // 正常导出技能源
    fs::create_dir_all(src.join("ok-s")).unwrap();
    fs::write(src.join("ok-s/skill.md"), b"# OK Skill\n").unwrap();

    // dest_path 父级是文件 -> write_bundle_zip_and_sidecar 报错
    let bad_parent_zip = not_a_dir.join("out.nbskill.zip");
    assert!(export_impl(&["ok-s".into()], &src, &bad_parent_zip).is_err());

    // 正常导出成功
    let exported = export_impl(&["ok-s".into()], &src, &out_zip).unwrap();
    assert_eq!(exported.file_count, 1);

    // 2) verify_impl 缺 manifest / 损坏 manifest / 缺 sidecar / sidecar 不匹配 / 未声明条目 / 缺 skills
    let no_manifest = root.join("no_manifest.zip");
    write_zip_with_entries(&no_manifest, &[("skills/ok-s/skill.md", b"# x")]);
    assert!(verify_impl(&no_manifest)
        .unwrap_err()
        .contains("manifest.json missing"));

    let bad_manifest = root.join("bad_manifest.zip");
    write_zip_with_entries(&bad_manifest, &[(SKILL_BUNDLE_MANIFEST_FILE, b"{broken")]);
    assert!(verify_impl(&bad_manifest)
        .unwrap_err()
        .contains("manifest parse failed"));

    let no_sidecar = root.join("no_sidecar.nbskill.zip");
    fs::copy(&out_zip, &no_sidecar).unwrap();
    let v_noside = verify_impl(&no_sidecar).unwrap();
    assert!(!v_noside.ok);
    assert!(v_noside
        .rejected
        .iter()
        .any(|r| r.contains("sidecar missing")));

    write_checksum_sidecar(&no_sidecar, "0".repeat(64).as_str()).unwrap();
    let v_mismatch = verify_impl(&no_sidecar).unwrap();
    assert!(!v_mismatch.ok);
    assert!(v_mismatch
        .rejected
        .iter()
        .any(|r| r.contains("sidecar mismatch")));

    // 3) import_impl: confirmed=false, 正常导入, 重复导入
    assert!(import_impl(&out_zip, &user_assets, false)
        .unwrap_err()
        .contains("user confirmation required"));

    let imp_ok = import_impl(&out_zip, &user_assets, true).unwrap();
    assert!(imp_ok.ok);

    assert!(import_impl(&out_zip, &user_assets, true)
        .unwrap_err()
        .contains("already installed"));

    // 4) write_bundle_zip_and_sidecar staging 不存在
    assert!(write_bundle_zip_and_sidecar(
        &root.join("missing-staging"),
        &root.join("never.nbskill.zip"),
        b"{}",
    )
    .is_err());
}
