// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial;
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use std::path::PathBuf;

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-sbio-w3c5-{tag}-{}-{}",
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

#[cfg(unix)]
struct ModeRestoreGuard {
    entries: Vec<(PathBuf, u32)>,
}

#[cfg(unix)]
impl ModeRestoreGuard {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    fn set_mode(&mut self, path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        let orig = fs::metadata(path)
            .expect("stat before chmod")
            .permissions()
            .mode();
        self.entries.push((path.to_path_buf(), orig));
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod path");
    }
}

#[cfg(unix)]
impl Drop for ModeRestoreGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        for (path, mode) in self.entries.drain(..).rev() {
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(mode));
        }
    }
}

fn write_zip_entries(path: &Path, entries: &[(&str, &[u8])]) {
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

fn sample_manifest(
    id: &str,
    version: &str,
    content_hash: String,
    files: Vec<BundleFileRef>,
) -> SkillBundleManifest {
    SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: id.to_string(),
        name: id.to_string(),
        version: version.to_string(),
        content_hash,
        source: "test".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "0.1.0".to_string(),
        deps: Vec::new(),
        allowlist: SkillBundleAllowlist {
            readable_state: Vec::new(),
            writable_artifacts: Vec::new(),
        },
        files,
    }
}

#[test]
fn w3c5_evaluate_signature_and_trust_load_errors_cross_platform() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("trust-sig");
    let trust_dir = dir.0.join("trust");
    fs::create_dir_all(trust_dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE)).unwrap();

    // L455: add_trusted_publisher_impl_with_dirs fails when registry path is a directory
    let key = TrustedPublisherKey {
        publisher_id: "pub-w3c5".to_string(),
        key_id: "k1".to_string(),
        public_key_base64: BASE64_STANDARD.encode([5u8; 32]),
        revoked: false,
    };
    let err_add =
        add_trusted_publisher_impl_with_dirs(&trust_dir, &[trust_dir.as_path()], key, true)
            .map(|_| ())
            .expect_err("directory registry must fail add");
    assert!(err_add.contains("not a regular file"), "{err_add}");

    // L556: evaluate_publisher_signature propagates load_trusted_publisher_keys Err
    let manifest = sample_manifest("demo", "1.0.0", "sha256:00".to_string(), Vec::new());
    let entries = vec![(SKILL_BUNDLE_SIGNATURE_FILE.to_string(), b"{}".to_vec())];
    let err_sig = evaluate_publisher_signature(&entries, &manifest, "00", &[trust_dir.as_path()])
        .map(|_| ())
        .expect_err("directory registry must fail signature eval");
    assert!(err_sig.contains("not a regular file"), "{err_sig}");
}

#[test]
fn w3c5_stage_skill_dir_and_write_bundle_cross_platform_errors() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("stage-write");

    // L637: validate_entry_name rejects leading whitespace filename on all OSes
    let src_bad = dir.0.join("src-bad");
    let skill_bad = src_bad.join("s1");
    fs::create_dir_all(&skill_bad).unwrap();
    fs::write(skill_bad.join(" bad.md"), b"leading space").unwrap();
    let staging_bad = dir.0.join("staging-bad");
    let mut files = Vec::new();
    let mut total = 0u64;
    let err_name = stage_skill_directory("s1", &src_bad, &staging_bad, &mut files, &mut total)
        .map(|_| ())
        .expect_err("leading whitespace entry must fail");
    assert!(err_name.contains("whitespace"), "{err_name}");

    // Valid source skill dir for staging blocker tests
    let src_ok = dir.0.join("src-ok");
    let skill_ok = src_ok.join("s1");
    fs::create_dir_all(&skill_ok).unwrap();
    fs::write(skill_ok.join("skill.md"), b"# hello\n").unwrap();

    // L661: staging parent path blocked by regular file -> create_dir_all fails
    let staging_parent_blk = dir.0.join("staging-pblk");
    fs::create_dir_all(staging_parent_blk.join("skills")).unwrap();
    fs::write(staging_parent_blk.join("skills").join("s1"), b"blocker").unwrap();
    let mut files = Vec::new();
    let mut total = 0u64;
    let err_pblk =
        stage_skill_directory("s1", &src_ok, &staging_parent_blk, &mut files, &mut total)
            .map(|_| ())
            .expect_err("file blocking staging parent must fail");
    assert!(err_pblk.contains("create staging dir failed"), "{err_pblk}");

    // L663: staging destination file path occupied by directory -> fs::write fails
    let staging_dst_dir = dir.0.join("staging-ddir");
    fs::create_dir_all(staging_dst_dir.join("skills").join("s1").join("skill.md")).unwrap();
    let mut files = Vec::new();
    let mut total = 0u64;
    let err_ddir = stage_skill_directory("s1", &src_ok, &staging_dst_dir, &mut files, &mut total)
        .map(|_| ())
        .expect_err("dir blocking staged file must fail");
    assert!(err_ddir.contains("stage "), "{err_ddir}");

    // L684: write_bundle_zip_and_sidecar parent is an existing regular file
    let parent_file = dir.0.join("parent-is-file");
    fs::write(&parent_file, b"not-a-dir").unwrap();
    let staged_zip_src = dir.0.join("zip-src");
    fs::create_dir_all(&staged_zip_src).unwrap();
    fs::write(staged_zip_src.join("manifest.json"), b"{}").unwrap();
    let err_parent =
        write_bundle_zip_and_sidecar(&staged_zip_src, &parent_file.join("out.nbskill.zip"), b"{}")
            .map(|_| ())
            .expect_err("file parent must fail create_dir_all");
    assert!(
        err_parent.contains("create destination dir failed")
            || err_parent.contains("failed to inspect"),
        "{err_parent}"
    );

    // L724: write_bundle_zip_and_sidecar sidecar path is an existing directory
    let sidecar_dir_dest = dir.0.join("bundle.nbskill.zip");
    fs::create_dir_all(format!("{}.sha256", sidecar_dir_dest.display())).unwrap();
    let err_sidecar = write_bundle_zip_and_sidecar(&staged_zip_src, &sidecar_dir_dest, b"{}")
        .map(|_| ())
        .expect_err("directory sidecar must fail");
    assert!(!err_sidecar.is_empty());
}

#[test]
fn w3c5_verify_and_import_cross_platform_write_sig_and_parent_errors() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("verify-import");
    let root = dir.0.clone();
    let user_assets = root.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&user_assets).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    // L862 & L1112: colliding "skills/s/a.md" and "skills/s/a.md/b.md" fails write_entries_to
    let a_bytes = b"file-a".to_vec();
    let b_bytes = b"file-b".to_vec();
    let collide_manifest = sample_manifest(
        "collide",
        "1.0.0",
        "0".repeat(64),
        vec![
            BundleFileRef {
                path: "skills/s/a.md".to_string(),
                hash: archive::block_hash(&a_bytes),
                size: a_bytes.len() as u64,
            },
            BundleFileRef {
                path: "skills/s/a.md/b.md".to_string(),
                hash: archive::block_hash(&b_bytes),
                size: b_bytes.len() as u64,
            },
        ],
    );
    let collide_manifest_bytes = serde_json::to_vec(&collide_manifest).unwrap();
    let collide_zip = root.join("collide.nbskill.zip");
    write_zip_entries(
        &collide_zip,
        &[
            (SKILL_BUNDLE_MANIFEST_FILE, &collide_manifest_bytes),
            ("skills/s/a.md", &a_bytes),
            ("skills/s/a.md/b.md", &b_bytes),
        ],
    );

    let err_verify = verify_impl_with_trusted_dirs(&collide_zip, &[])
        .map(|_| ())
        .expect_err("colliding entries must fail verify write_entries_to");
    assert!(err_verify.contains("create"), "{err_verify}");

    let err_import_write = import_impl_with_trusted_dirs(&collide_zip, &user_assets, true, &[])
        .map(|_| ())
        .expect_err("colliding entries must fail import write_entries_to");
    assert!(err_import_write.contains("create"), "{err_import_write}");

    // Export a valid bundle for signature error (L1122) and install parent blocker (L1144)
    let src_root = root.join("src");
    fs::create_dir_all(src_root.join("okskill")).unwrap();
    fs::write(src_root.join("okskill").join("skill.md"), b"# Ok\n").unwrap();
    let valid_zip = root.join("ok.nbskill.zip");
    let exp = export_impl(&["okskill".to_string()], &src_root, &valid_zip).expect("export ok");

    // Re-pack valid bundle with a dummy signature.json and matching sidecar -> hits L1122
    let (entries, _) = read_bundle_entries(&valid_zip).expect("read exported");
    let mut signed_entries: Vec<(String, Vec<u8>)> = entries;
    signed_entries.push((SKILL_BUNDLE_SIGNATURE_FILE.to_string(), b"{}".to_vec()));
    let signed_zip = root.join("signed-bad-trust.nbskill.zip");
    let refs: Vec<(&str, &[u8])> = signed_entries
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_slice()))
        .collect();
    write_zip_entries(&signed_zip, &refs);
    write_checksum_sidecar(&signed_zip, &exp.manifest_sha256).expect("write sidecar");

    let bad_trust = root.join("bad-trust");
    fs::create_dir_all(bad_trust.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE)).unwrap();
    let err_imp_sig =
        import_impl_with_trusted_dirs(&signed_zip, &user_assets, true, &[bad_trust.as_path()])
            .map(|_| ())
            .expect_err("bad trust dir must fail import sig eval");
    assert!(err_imp_sig.contains("not a regular file"), "{err_imp_sig}");

    // L1144: install_dir parent blocked by regular file at user_assets/skill_bundle/<id>
    let ua_parent_blk = root.join("ua-pblk").join(".niko-buddy").join("user-assets");
    let id_file = ua_parent_blk.join("skill_bundle").join(&exp.id);
    fs::create_dir_all(id_file.parent().unwrap()).unwrap();
    fs::write(&id_file, b"blocker").unwrap();
    let err_imp_parent = import_impl_with_trusted_dirs(&valid_zip, &ua_parent_blk, true, &[])
        .map(|_| ())
        .expect_err("file blocking install parent must fail");
    assert!(
        err_imp_parent.contains("create install parent failed")
            || err_imp_parent.contains("symlink rejected")
            || err_imp_parent.contains("not a directory"),
        "{err_imp_parent}"
    );
}

#[cfg(unix)]
#[test]
fn w3c5_unix_skill_bundle_io_symlinks_and_permission_errors() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let dir = DirGuard::new("unix-io");
    let root = dir.0.clone();
    let user_assets = root.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&user_assets).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    // L59: assert_no_raw_duplicate_zip_entries on a directory hits read_exact EISDIR
    let as_dir = root.join("zip-is-dir");
    fs::create_dir_all(&as_dir).unwrap();
    if fs::File::open(&as_dir).is_ok() {
        let err_eocd = assert_no_raw_duplicate_zip_entries(&as_dir)
            .map(|_| ())
            .expect_err("directory zip must fail EOCD read");
        assert!(
            err_eocd.contains("read zip EOCD failed") || err_eocd.contains("stat"),
            "{err_eocd}"
        );
    }

    // L454 & L517: symlink trusted-publishers.json rejected before loading
    let trust_sym_dir = root.join("trust-sym");
    fs::create_dir_all(&trust_sym_dir).unwrap();
    let real_reg = root.join("real-reg.json");
    fs::write(&real_reg, b"[]").unwrap();
    symlink(
        &real_reg,
        trust_sym_dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
    )
    .unwrap();
    let key = TrustedPublisherKey {
        publisher_id: "pub-s".to_string(),
        key_id: "k1".to_string(),
        public_key_base64: BASE64_STANDARD.encode([3u8; 32]),
        revoked: false,
    };
    let err_add_sym =
        add_trusted_publisher_impl_with_dirs(&trust_sym_dir, &[trust_sym_dir.as_path()], key, true)
            .map(|_| ())
            .expect_err("symlink registry must fail add");
    assert!(err_add_sym.contains("symlink"), "{err_add_sym}");

    let err_rev_sym =
        revoke_trusted_publisher_impl_with_dirs(&[trust_sym_dir.as_path()], "pub-s", "k1", true)
            .map(|_| ())
            .expect_err("symlink registry must fail revoke");
    assert!(err_rev_sym.contains("symlink"), "{err_rev_sym}");

    // L679 & L681: symlink destination bundle and symlink sidecar rejected
    let staged_src = root.join("staged-src");
    fs::create_dir_all(&staged_src).unwrap();
    fs::write(staged_src.join("manifest.json"), b"{}").unwrap();
    let sym_dest = root.join("sym-bundle.nbskill.zip");
    symlink(root.join("target.zip"), &sym_dest).unwrap();
    let err_sym_dest = write_bundle_zip_and_sidecar(&staged_src, &sym_dest, b"{}")
        .map(|_| ())
        .expect_err("symlink dest must fail");
    assert!(err_sym_dest.contains("symlink"), "{err_sym_dest}");

    let normal_dest = root.join("normal-bundle.nbskill.zip");
    symlink(
        root.join("target.sha256"),
        format!("{}.sha256", normal_dest.display()),
    )
    .unwrap();
    let err_sym_side = write_bundle_zip_and_sidecar(&staged_src, &normal_dest, b"{}")
        .map(|_| ())
        .expect_err("symlink sidecar must fail");
    assert!(err_sym_side.contains("symlink"), "{err_sym_side}");

    // Non-root chmod tests with reverse-order ModeRestoreGuard
    let mut modes = ModeRestoreGuard::new();

    // L621: unreadable subdir inside skill_dir
    let src_walk = root.join("src-walk");
    let locked_sub = src_walk.join("s1").join("sub");
    fs::create_dir_all(&locked_sub).unwrap();
    modes.set_mode(&locked_sub, 0o000);
    if fs::read_dir(&locked_sub).is_err() {
        let mut files = Vec::new();
        let mut total = 0u64;
        let err_walk = stage_skill_directory(
            "s1",
            &src_walk,
            &root.join("st-walk"),
            &mut files,
            &mut total,
        )
        .map(|_| ())
        .expect_err("unreadable subdir must fail walk");
        assert!(err_walk.contains("walk failed"), "{err_walk}");
    }

    // L650: unreadable file inside skill_dir
    let src_unr = root.join("src-unr");
    fs::create_dir_all(src_unr.join("s1")).unwrap();
    let unr_file = src_unr.join("s1").join("skill.md");
    fs::write(&unr_file, b"# secret\n").unwrap();
    modes.set_mode(&unr_file, 0o000);
    if fs::read(&unr_file).is_err() {
        let mut files = Vec::new();
        let mut total = 0u64;
        let err_read =
            stage_skill_directory("s1", &src_unr, &root.join("st-unr"), &mut files, &mut total)
                .map(|_| ())
                .expect_err("unreadable skill file must fail");
        assert!(err_read.contains("read skill.md failed"), "{err_read}");
    }

    // L689: read-only destination dir blocks StagedBytes::create_staged_file
    let ro_dest_dir = root.join("ro-dest");
    fs::create_dir_all(&ro_dest_dir).unwrap();
    modes.set_mode(&ro_dest_dir, 0o555);
    if fs::write(ro_dest_dir.join("probe"), b"x").is_err() {
        let err_ro_tmp =
            write_bundle_zip_and_sidecar(&staged_src, &ro_dest_dir.join("out.nbskill.zip"), b"{}")
                .map(|_| ())
                .expect_err("read-only dest dir must fail temp creation");
        assert!(err_ro_tmp.contains("create temp"), "{err_ro_tmp}");
    }

    // L704: unreadable staged file in write_bundle_zip_and_sidecar
    let staged_unr = root.join("staged-unr");
    fs::create_dir_all(&staged_unr).unwrap();
    let staged_f = staged_unr.join("manifest.json");
    fs::write(&staged_f, b"{}").unwrap();
    modes.set_mode(&staged_f, 0o000);
    if fs::read(&staged_f).is_err() {
        let err_st_read =
            write_bundle_zip_and_sidecar(&staged_unr, &root.join("st-unr.nbskill.zip"), b"{}")
                .map(|_| ())
                .expect_err("unreadable staged file must fail");
        assert!(err_st_read.contains("read staged"), "{err_st_read}");
    }

    // L479 & L532: read-only trust_root blocks atomic write during add/revoke
    let ro_trust_add = root.join("ro-trust-add");
    fs::create_dir_all(&ro_trust_add).unwrap();
    modes.set_mode(&ro_trust_add, 0o555);
    if fs::write(ro_trust_add.join("probe"), b"x").is_err() {
        let key2 = TrustedPublisherKey {
            publisher_id: "pub-ro".to_string(),
            key_id: "k1".to_string(),
            public_key_base64: BASE64_STANDARD.encode([4u8; 32]),
            revoked: false,
        };
        let err_add_ro = add_trusted_publisher_impl_with_dirs(
            &ro_trust_add,
            &[ro_trust_add.as_path()],
            key2,
            true,
        )
        .map(|_| ())
        .expect_err("read-only trust dir must fail add write");
        assert!(
            err_add_ro.contains("write trusted publishers failed"),
            "{err_add_ro}"
        );
    }

    let ro_trust_rev = root.join("ro-trust-rev");
    fs::create_dir_all(&ro_trust_rev).unwrap();
    let seeded_key = vec![TrustedPublisherKey {
        publisher_id: "pub-rev".to_string(),
        key_id: "k1".to_string(),
        public_key_base64: BASE64_STANDARD.encode([6u8; 32]),
        revoked: false,
    }];
    fs::write(
        ro_trust_rev.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
        serde_json::to_vec(&seeded_key).unwrap(),
    )
    .unwrap();
    modes.set_mode(&ro_trust_rev, 0o555);
    if fs::write(ro_trust_rev.join("probe"), b"x").is_err() {
        let err_rev_ro = revoke_trusted_publisher_impl_with_dirs(
            &[ro_trust_rev.as_path()],
            "pub-rev",
            "k1",
            true,
        )
        .map(|_| ())
        .expect_err("read-only trust dir must fail revoke write");
        assert!(
            err_rev_ro.contains("write trusted publishers failed"),
            "{err_rev_ro}"
        );
    }

    // L1005 & L1022: verify_staged_bundle_and_sidecar unreadable skill file and non-skills file
    let st_v = root.join("st-verify");
    let st_v_skill = st_v.join(SKILL_BUNDLE_SKILLS_DIR).join("s1");
    fs::create_dir_all(&st_v_skill).unwrap();
    let st_v_file = st_v_skill.join("skill.md");
    fs::write(&st_v_file, b"# ok\n").unwrap();
    let ok_digest = archive::build_manifest(&st_v.join(SKILL_BUNDLE_SKILLS_DIR))
        .expect("build manifest")
        .content_digest;
    let m_ok = sample_manifest("s1", "1.0.0", ok_digest.clone(), Vec::new());
    modes.set_mode(&st_v_file, 0o000);
    if fs::read(&st_v_file).is_err() {
        let err_l1005 = verify_staged_bundle_and_sidecar(&root.join("b.zip"), &st_v, &m_ok, b"{}")
            .map(|_| ())
            .expect_err("unreadable skills file must fail build_manifest");
        assert!(!err_l1005.is_empty());
    }

    let st_v2 = root.join("st-verify2");
    let st_v2_skill = st_v2.join(SKILL_BUNDLE_SKILLS_DIR).join("s1");
    fs::create_dir_all(&st_v2_skill).unwrap();
    fs::write(st_v2_skill.join("skill.md"), b"# ok\n").unwrap();
    let extra_file = st_v2.join("extra.md");
    fs::write(&extra_file, b"extra").unwrap();
    let ok_digest2 = archive::build_manifest(&st_v2.join(SKILL_BUNDLE_SKILLS_DIR))
        .expect("build manifest2")
        .content_digest;
    let m_extra = sample_manifest(
        "s1",
        "1.0.0",
        ok_digest2,
        vec![BundleFileRef {
            path: "extra.md".to_string(),
            hash: archive::block_hash(b"extra"),
            size: 5,
        }],
    );
    modes.set_mode(&extra_file, 0o000);
    if fs::read(&extra_file).is_err() {
        let err_l1022 =
            verify_staged_bundle_and_sidecar(&root.join("b.zip"), &st_v2, &m_extra, b"{}")
                .map(|_| ())
                .expect_err("unreadable extra file must fail per-file read");
        assert!(err_l1022.contains("read extra.md failed"), "{err_l1022}");
    }

    // L1147-1148: read-only install parent dir blocks atomic rename promote
    let src_imp = root.join("src-imp");
    fs::create_dir_all(src_imp.join("promoteskill")).unwrap();
    fs::write(src_imp.join("promoteskill").join("skill.md"), b"# ok\n").unwrap();
    let exp_zip = root.join("promote.nbskill.zip");
    let exp = export_impl(&["promoteskill".to_string()], &src_imp, &exp_zip).expect("export");
    let ro_ua = root.join("ro-ua").join(".niko-buddy").join("user-assets");
    let ro_id_dir = ro_ua.join("skill_bundle").join(&exp.id);
    fs::create_dir_all(&ro_id_dir).unwrap();
    modes.set_mode(&ro_id_dir, 0o555);
    if fs::write(ro_id_dir.join("probe"), b"x").is_err() {
        let err_promote = import_impl_with_trusted_dirs(&exp_zip, &ro_ua, true, &[])
            .map(|_| ())
            .expect_err("read-only id dir must fail atomic promote");
        assert!(err_promote.contains("atomic promote"), "{err_promote}");
    }
}

#[test]
fn w3c6_skill_bundle_io_invalid_utf8_name_and_import_guards() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("w3c6-io");
    let root = dir.0.clone();
    let ua = root.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&ua).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    // 1) Raw stored ZIP with EFS (UTF-8 flag 0x0800) and invalid UTF-8 entry name [0xFF, 0xFE] (L152)
    let bad_name: &[u8] = &[0xFF, 0xFE];
    let mut raw = Vec::<u8>::new();
    // Local file header (30 bytes + 2-byte name)
    raw.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
    raw.extend_from_slice(&20u16.to_le_bytes()); // version needed
    raw.extend_from_slice(&0x0800u16.to_le_bytes()); // general purpose bit 11 (UTF-8)
    raw.extend_from_slice(&0u16.to_le_bytes()); // compression: stored
    raw.extend_from_slice(&0u16.to_le_bytes()); // mod time
    raw.extend_from_slice(&0u16.to_le_bytes()); // mod date
    raw.extend_from_slice(&0u32.to_le_bytes()); // crc32
    raw.extend_from_slice(&0u32.to_le_bytes()); // comp size
    raw.extend_from_slice(&0u32.to_le_bytes()); // uncomp size
    raw.extend_from_slice(&(bad_name.len() as u16).to_le_bytes()); // name len
    raw.extend_from_slice(&0u16.to_le_bytes()); // extra len
    raw.extend_from_slice(bad_name);
    let cd_offset = raw.len() as u32;
    // Central directory header (46 bytes + 2-byte name)
    raw.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
    raw.extend_from_slice(&20u16.to_le_bytes()); // version made by
    raw.extend_from_slice(&20u16.to_le_bytes()); // version needed
    raw.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
    raw.extend_from_slice(&0u16.to_le_bytes()); // stored
    raw.extend_from_slice(&0u16.to_le_bytes()); // mod time
    raw.extend_from_slice(&0u16.to_le_bytes()); // mod date
    raw.extend_from_slice(&0u32.to_le_bytes()); // crc32
    raw.extend_from_slice(&0u32.to_le_bytes()); // comp size
    raw.extend_from_slice(&0u32.to_le_bytes()); // uncomp size
    raw.extend_from_slice(&(bad_name.len() as u16).to_le_bytes()); // name len
    raw.extend_from_slice(&0u16.to_le_bytes()); // extra len
    raw.extend_from_slice(&0u16.to_le_bytes()); // comment len
    raw.extend_from_slice(&0u16.to_le_bytes()); // disk start
    raw.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
    raw.extend_from_slice(&0u32.to_le_bytes()); // external attrs
    raw.extend_from_slice(&0u32.to_le_bytes()); // local header offset
    raw.extend_from_slice(bad_name);
    let cd_size = (raw.len() as u32) - cd_offset;
    // End of central directory (22 bytes)
    raw.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    raw.extend_from_slice(&0u16.to_le_bytes()); // disk num
    raw.extend_from_slice(&0u16.to_le_bytes()); // cd start disk
    raw.extend_from_slice(&1u16.to_le_bytes()); // entries on disk
    raw.extend_from_slice(&1u16.to_le_bytes()); // total entries
    raw.extend_from_slice(&cd_size.to_le_bytes());
    raw.extend_from_slice(&cd_offset.to_le_bytes());
    raw.extend_from_slice(&0u16.to_le_bytes()); // comment len
    let utf8_zip = root.join("bad-utf8.nbskill.zip");
    fs::write(&utf8_zip, &raw).unwrap();
    assert!(read_bundle_entries(&utf8_zip).is_err());

    // 2) import_impl_with_trusted_dirs rejects undeclared archive entry (L1086)
    let src_root = root.join("src");
    fs::create_dir_all(src_root.join("s1")).unwrap();
    fs::write(src_root.join("s1/skill.md"), b"# Ok\n").unwrap();
    let ok_zip = root.join("ok.nbskill.zip");
    let exp = export_impl(&["s1".to_string()], &src_root, &ok_zip).expect("export ok");
    let (mut entries, _) = read_bundle_entries(&ok_zip).expect("read ok");
    entries.push(("skills/s1/undeclared.md".to_string(), b"extra".to_vec()));
    let undecl_zip = root.join("undecl.nbskill.zip");
    let refs: Vec<(&str, &[u8])> = entries
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_slice()))
        .collect();
    write_zip_entries(&undecl_zip, &refs);
    write_checksum_sidecar(&undecl_zip, &exp.manifest_sha256).expect("write sidecar");
    let err_undecl = import_impl_with_trusted_dirs(&undecl_zip, &ua, true, &[])
        .expect_err("undeclared entry must be rejected");
    assert!(err_undecl.contains("undeclared"), "{err_undecl}");

    // 3) import_impl_with_trusted_dirs rejects min_nb_version higher than current (L1072)
    let body = b"# future\n";
    let st_fut = root.join("st-fut");
    fs::create_dir_all(st_fut.join("s1")).unwrap();
    fs::write(st_fut.join("s1/skill.md"), body).unwrap();
    let fut_digest = archive::build_manifest(&st_fut).unwrap().content_digest;
    let mut fut_manifest = sample_manifest(
        "fut",
        "1.0.0",
        fut_digest,
        vec![BundleFileRef {
            path: "skills/s1/skill.md".to_string(),
            hash: archive::block_hash(body),
            size: body.len() as u64,
        }],
    );
    fut_manifest.min_nb_version = "99.0.0".to_string();
    let fut_bytes = serde_json::to_vec(&fut_manifest).unwrap();
    let fut_zip = root.join("fut.nbskill.zip");
    write_zip_entries(
        &fut_zip,
        &[
            (SKILL_BUNDLE_MANIFEST_FILE, &fut_bytes),
            ("skills/s1/skill.md", body),
        ],
    );
    let err_ver = import_impl_with_trusted_dirs(&fut_zip, &ua, true, &[])
        .expect_err("future min_nb_version must fail");
    assert!(err_ver.contains("requires Niko Buddy"), "{err_ver}");

    // 4) import_impl_with_trusted_dirs rejects duplicate install (L1103)
    import_impl_with_trusted_dirs(&ok_zip, &ua, true, &[]).expect("first import ok");
    let err_dup = import_impl_with_trusted_dirs(&ok_zip, &ua, true, &[])
        .expect_err("second import must fail as already installed");
    assert!(err_dup.contains("already installed"), "{err_dup}");
}

fn build_raw_cd_zip(
    entries: &[(&[u8], u16)],
    entry_count_override: Option<u16>,
    extra_cd: &[u8],
) -> Vec<u8> {
    let mut cd = Vec::new();
    for (name, declared_name_len) in entries {
        cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        cd.extend_from_slice(&20u16.to_le_bytes()); // version made by
        cd.extend_from_slice(&20u16.to_le_bytes()); // version needed
        cd.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
        cd.extend_from_slice(&0u16.to_le_bytes()); // compression
        cd.extend_from_slice(&0u16.to_le_bytes()); // mod time
        cd.extend_from_slice(&0u16.to_le_bytes()); // mod date
        cd.extend_from_slice(&0u32.to_le_bytes()); // crc32
        cd.extend_from_slice(&0u32.to_le_bytes()); // comp size
        cd.extend_from_slice(&0u32.to_le_bytes()); // uncomp size
        cd.extend_from_slice(&declared_name_len.to_le_bytes()); // name len
        cd.extend_from_slice(&0u16.to_le_bytes()); // extra len
        cd.extend_from_slice(&0u16.to_le_bytes()); // comment len
        cd.extend_from_slice(&0u16.to_le_bytes()); // disk start
        cd.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        cd.extend_from_slice(&0u32.to_le_bytes()); // external attrs
        cd.extend_from_slice(&0u32.to_le_bytes()); // local header offset
        cd.extend_from_slice(name);
    }
    cd.extend_from_slice(extra_cd);
    let cd_size = cd.len() as u32;
    let count = entry_count_override.unwrap_or(entries.len() as u16);
    let mut raw = cd;
    raw.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    raw.extend_from_slice(&0u16.to_le_bytes());
    raw.extend_from_slice(&0u16.to_le_bytes());
    raw.extend_from_slice(&count.to_le_bytes());
    raw.extend_from_slice(&count.to_le_bytes());
    raw.extend_from_slice(&cd_size.to_le_bytes());
    raw.extend_from_slice(&0u32.to_le_bytes()); // cd_offset
    raw.extend_from_slice(&0u16.to_le_bytes()); // comment len
    raw
}

#[test]
fn w3c7_raw_zip_eocd_and_cd_corruption_matrix() {
    let dir = DirGuard::new("w3c7-eocd");
    let root = &dir.0;

    // 1) file_len < 22 -> Ok (L51)
    let tiny = root.join("tiny.zip");
    fs::write(&tiny, b"short").unwrap();
    assert!(assert_no_raw_duplicate_zip_entries(&tiny).is_ok());

    // 2) No EOCD signature -> Ok (L64)
    let no_eocd = root.join("no-eocd.zip");
    fs::write(&no_eocd, [0u8; 32]).unwrap();
    assert!(assert_no_raw_duplicate_zip_entries(&no_eocd).is_ok());

    // 3) ZIP64 sentinel without locator -> Ok (deferred to ZipArchive::new)
    let zip64 = root.join("zip64.zip");
    fs::write(&zip64, build_raw_cd_zip(&[], Some(0xffff), &[])).unwrap();
    assert!(assert_no_raw_duplicate_zip_entries(&zip64).is_ok());

    // 3b) #138.P2d: Real ZIP64 EOCD + Locator with duplicate case-colliding entries -> Err
    let mut z64_dup = Vec::new();
    for name in [b"Skills/dup.md".as_slice(), b"skills/dup.md".as_slice()] {
        let mut h = vec![0u8; 46];
        h[0..4].copy_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        h[28..30].copy_from_slice(&(name.len() as u16).to_le_bytes());
        z64_dup.extend_from_slice(&h);
        z64_dup.extend_from_slice(name);
    }
    let cd_size = z64_dup.len() as u64;
    let z64_eocd_offset = z64_dup.len() as u64;
    let mut z64_eocd = vec![0u8; 56];
    z64_eocd[0..4].copy_from_slice(&[0x50, 0x4b, 0x06, 0x06]);
    z64_eocd[4..12].copy_from_slice(&44u64.to_le_bytes());
    z64_eocd[24..32].copy_from_slice(&2u64.to_le_bytes());
    z64_eocd[32..40].copy_from_slice(&2u64.to_le_bytes());
    z64_eocd[40..48].copy_from_slice(&cd_size.to_le_bytes());
    z64_eocd[48..56].copy_from_slice(&0u64.to_le_bytes());
    z64_dup.extend_from_slice(&z64_eocd);
    let mut z64_loc = vec![0u8; 20];
    z64_loc[0..4].copy_from_slice(&[0x50, 0x4b, 0x06, 0x07]);
    z64_loc[8..16].copy_from_slice(&z64_eocd_offset.to_le_bytes());
    z64_loc[16..20].copy_from_slice(&1u32.to_le_bytes());
    z64_dup.extend_from_slice(&z64_loc);
    let mut eocd = vec![0u8; 22];
    eocd[0..4].copy_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    eocd[10..12].copy_from_slice(&0xffffu16.to_le_bytes());
    eocd[12..16].copy_from_slice(&0xffff_ffffu32.to_le_bytes());
    eocd[16..20].copy_from_slice(&0xffff_ffffu32.to_le_bytes());
    z64_dup.extend_from_slice(&eocd);
    let zip64_dup_path = root.join("zip64-dup.zip");
    fs::write(&zip64_dup_path, &z64_dup).unwrap();
    let err_z64 = assert_no_raw_duplicate_zip_entries(&zip64_dup_path)
        .expect_err("real ZIP64 archive with duplicate entries must fail");
    assert!(err_z64.contains("duplicate"), "{err_z64}");

    // 4) entry_count > MAX_ENTRIES -> Err (L83)
    if (MAX_ENTRIES as usize) < 0xffff {
        let too_many = root.join("too-many.zip");
        let over = (MAX_ENTRIES as u16).saturating_add(1);
        fs::write(&too_many, build_raw_cd_zip(&[], Some(over), &[])).unwrap();
        let err = match assert_no_raw_duplicate_zip_entries(&too_many) {
            Ok(()) => panic!("entry_count > MAX_ENTRIES must fail"),
            Err(e) => e,
        };
        assert!(err.contains("MAX_ENTRIES"), "{err}");
    }

    // 5) cd_offset + cd_size > file_len -> Ok (L88)
    let mut bad_cd = vec![0u8; 22];
    bad_cd[0..4].copy_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    bad_cd[12..16].copy_from_slice(&100u32.to_le_bytes());
    bad_cd[16..20].copy_from_slice(&100u32.to_le_bytes());
    let bad_cd_path = root.join("bad-cd.zip");
    fs::write(&bad_cd_path, &bad_cd).unwrap();
    assert!(assert_no_raw_duplicate_zip_entries(&bad_cd_path).is_ok());

    // 6) Truncated CD header (bad signature / short) -> break Ok (L99)
    let trunc_hdr = root.join("trunc-hdr.zip");
    fs::write(&trunc_hdr, build_raw_cd_zip(&[], Some(1), &[0u8; 10])).unwrap();
    assert!(assert_no_raw_duplicate_zip_entries(&trunc_hdr).is_ok());

    // 7) Truncated entry name -> break Ok (L105)
    let trunc_name = root.join("trunc-name.zip");
    fs::write(&trunc_name, build_raw_cd_zip(&[(b"ab", 50)], Some(1), &[])).unwrap();
    assert!(assert_no_raw_duplicate_zip_entries(&trunc_name).is_ok());

    // 8) Directory entries skipped even when duplicated (L108)
    let dup_dir = root.join("dup-dir.zip");
    fs::write(
        &dup_dir,
        build_raw_cd_zip(&[(b"skills/a/", 9), (b"skills/a/", 9)], None, &[]),
    )
    .unwrap();
    assert!(assert_no_raw_duplicate_zip_entries(&dup_dir).is_ok());

    // 9) Case-colliding duplicate file entries rejected (L109)
    let dup_file = root.join("dup-file.zip");
    fs::write(
        &dup_file,
        build_raw_cd_zip(&[(b"Skills/a.md", 11), (b"skills/a.md", 11)], None, &[]),
    )
    .unwrap();
    let err_dup = match assert_no_raw_duplicate_zip_entries(&dup_file) {
        Ok(()) => panic!("case-colliding entry must fail"),
        Err(e) => e,
    };
    assert!(err_dup.contains("duplicate zip entry"), "{err_dup}");
}

#[cfg(unix)]
#[test]
fn w3c7_unix_io_symlink_bundle_enotdir_and_unreadable_registry() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let dir = DirGuard::new("w3c7-unix");
    let root = &dir.0;

    // 1) read_bundle_entries rejects symlink bundle archive (L122)
    let real_zip = root.join("real.nbskill.zip");
    fs::write(&real_zip, b"not-a-zip").unwrap();
    let sym_zip = root.join("sym.nbskill.zip");
    symlink(&real_zip, &sym_zip).unwrap();
    let err_sym = match read_bundle_entries(&sym_zip) {
        Ok(_) => panic!("symlink bundle must be rejected"),
        Err(e) => e,
    };
    assert!(err_sym.contains("symlink"), "{err_sym}");

    // 2) reject_symlink_or_reparse_fail_closed surfaces ENOTDIR when parent is regular file (L323)
    let err_enotdir = match reject_symlink_or_reparse_fail_closed(&real_zip.join("child"), "test") {
        Ok(()) => panic!("file parent must fail closed"),
        Err(e) => e,
    };
    assert!(err_enotdir.contains("failed to inspect"), "{err_enotdir}");

    // 3) load_trusted_publisher_keys surfaces ENOTDIR when dir is regular file (L259)
    let err_reg_dir = match load_trusted_publisher_keys(&[real_zip.as_path()]) {
        Ok(_) => panic!("file trust dir must fail closed"),
        Err(e) => e,
    };
    assert!(
        err_reg_dir.contains("failed to inspect trusted-publishers registry"),
        "{err_reg_dir}"
    );

    // 4) load_trusted_publisher_keys fails reading chmod 0o000 registry (L280), skipping if root
    let trust_dir = root.join("trust-ro");
    fs::create_dir_all(&trust_dir).unwrap();
    let reg = trust_dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE);
    fs::write(&reg, b"[]").unwrap();
    let mut modes = ModeRestoreGuard::new();
    modes.set_mode(&reg, 0o000);
    if fs::read(&reg).is_err() {
        let err_read = match load_trusted_publisher_keys(&[trust_dir.as_path()]) {
            Ok(_) => panic!("unreadable registry must fail closed"),
            Err(e) => e,
        };
        assert!(
            err_read.contains("failed to read trusted-publishers registry"),
            "{err_read}"
        );
    }
}

#[test]
fn w3c8_zip_bomb_total_trust_root_stage_commit_versions_and_sigs() {
    use crate::commands::skill_bundle_manifest::{
        build_publisher_signing_message, manifest_sha256_of, SkillBundlePublisherSignature,
        SKILL_BUNDLE_SIGNATURE_SCHEMA,
    };
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let _serial = global_test_serial();
    let dir = DirGuard::new("w3c8-io");
    let root = dir.0.clone();
    let user_assets = root.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&user_assets).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    // 1) 18x 60KiB all-zero Deflated ZIP entries -> each < 64KiB (bypasses per-entry ratio),
    //    total = 1080KiB >= 1MiB -> triggers total zip bomb compression ratio (L200-209).
    let zero_chunk = vec![0u8; 60 * 1024];
    let entry_names: Vec<String> = (0..18)
        .map(|i| format!("skills/bomb/z{i:02}.txt"))
        .collect();
    let bomb_entries: Vec<(&str, &[u8])> = entry_names
        .iter()
        .map(|name| (name.as_str(), zero_chunk.as_slice()))
        .collect();
    let total_bomb_zip = root.join("total-bomb.nbskill.zip");
    write_zip_entries(&total_bomb_zip, &bomb_entries);
    let err_bomb = read_bundle_entries(&total_bomb_zip)
        .expect_err("18x60KiB all-zero deflated zip must trigger total bomb ratio");
    assert!(
        err_bomb.contains("archive total zip bomb compression ratio exceeded"),
        "{err_bomb}"
    );

    // 2) !scan_dirs.contains(&trust_root) (L429-431)
    let trust_root = root.join("trust-primary");
    let other_trust = root.join("trust-other");
    fs::create_dir_all(&other_trust).unwrap();
    let kp = Ed25519KeyPair::from_seed_unchecked(&[11u8; 32]).expect("ed25519 seed");
    let pk_b64 = BASE64_STANDARD.encode(kp.public_key().as_ref());
    let key = TrustedPublisherKey {
        publisher_id: "pub-w3c8".to_string(),
        key_id: "k-w3c8".to_string(),
        public_key_base64: pk_b64.clone(),
        revoked: false,
    };
    let merged = add_trusted_publisher_impl_with_dirs(
        &trust_root,
        &[other_trust.as_path()],
        key.clone(),
        true,
    )
    .expect("add with separate trust_root and all_trust_dirs should succeed");
    assert!(merged
        .iter()
        .any(|k| k.publisher_id == "pub-w3c8" && k.key_id == "k-w3c8"));

    // 3) trust_root is a regular file (L452 on Windows; ENOTDIR at L432 on Unix)
    let trust_file = root.join("trust-is-file");
    fs::write(&trust_file, b"not-a-dir").unwrap();
    let err_trust_file = add_trusted_publisher_impl_with_dirs(
        &trust_file,
        &[trust_file.as_path()],
        TrustedPublisherKey {
            publisher_id: "pub-file".to_string(),
            key_id: "k-file".to_string(),
            public_key_base64: BASE64_STANDARD.encode([12u8; 32]),
            revoked: false,
        },
        true,
    )
    .expect_err("regular file trust_root must fail");
    assert!(
        err_trust_file.contains("create trust root failed")
            || err_trust_file.contains("failed to inspect trusted-publishers registry"),
        "{err_trust_file}"
    );

    // 4) stage_skill_directory MAX_BYTES-1 boundary (L653-656)
    let src_edge = root.join("src-edge");
    fs::create_dir_all(src_edge.join("edge")).unwrap();
    fs::write(src_edge.join("edge/skill.md"), b"1").unwrap();
    let mut files_ok = Vec::new();
    let mut total_ok = MAX_BYTES - 1;
    stage_skill_directory(
        "edge",
        &src_edge,
        &root.join("st-edge-ok"),
        &mut files_ok,
        &mut total_ok,
    )
    .expect("exact MAX_BYTES boundary must succeed");
    assert_eq!(total_ok, MAX_BYTES);

    fs::write(src_edge.join("edge/skill.md"), b"12").unwrap();
    let mut files_over = Vec::new();
    let mut total_over = MAX_BYTES - 1;
    let err_edge = stage_skill_directory(
        "edge",
        &src_edge,
        &root.join("st-edge-over"),
        &mut files_over,
        &mut total_over,
    )
    .expect_err("MAX_BYTES+1 must fail");
    assert!(err_edge.contains("exceeds MAX_BYTES"), "{err_edge}");

    // 5) dest_path pre-created as directory triggers rename commit error / EISDIR (L717-721)
    let staged_src = root.join("staged-commit-dir");
    fs::create_dir_all(&staged_src).unwrap();
    fs::write(staged_src.join("manifest.json"), b"{}").unwrap();
    let dest_dir = root.join("dest-is-dir.nbskill.zip");
    fs::create_dir_all(&dest_dir).unwrap();
    let err_commit_dir = write_bundle_zip_and_sidecar(&staged_src, &dest_dir, b"{}")
        .expect_err("directory destination must fail commit rename");
    assert!(err_commit_dir.contains("commit"), "{err_commit_dir}");

    // 6) min_nb_version "99.0.0" (L834-840) and malformed version string (L841-846)
    let skill_body = b"# Version Test\n";
    let ver_skills = root.join("ver-skills");
    fs::create_dir_all(ver_skills.join("vs")).unwrap();
    fs::write(ver_skills.join("vs/skill.md"), skill_body).unwrap();
    let ver_digest = archive::build_manifest(&ver_skills)
        .expect("build manifest")
        .content_digest;
    let make_ver_zip = |name: &str, min_ver: &str| {
        let mut m = sample_manifest(
            "verdemo",
            "1.0.0",
            ver_digest.clone(),
            vec![BundleFileRef {
                path: "skills/vs/skill.md".to_string(),
                hash: archive::block_hash(skill_body),
                size: skill_body.len() as u64,
            }],
        );
        m.min_nb_version = min_ver.to_string();
        let raw_m = serde_json::to_vec(&m).unwrap();
        let m_sha = manifest_sha256_of(&raw_m);
        let zpath = root.join(name);
        write_zip_entries(
            &zpath,
            &[
                (SKILL_BUNDLE_MANIFEST_FILE, &raw_m),
                ("skills/vs/skill.md", skill_body),
            ],
        );
        write_checksum_sidecar(&zpath, &m_sha).expect("write sidecar");
        zpath
    };

    let fut_zip = make_ver_zip("ver-future.nbskill.zip", "99.0.0");
    let fut_res = verify_impl_with_trusted_dirs(&fut_zip, &[]).expect("verify returns result");
    assert!(!fut_res.ok);
    assert!(fut_res
        .rejected
        .iter()
        .any(|r| r.contains("requires Niko Buddy >= 99.0.0")));

    let bad_ver_zip = make_ver_zip("ver-bad.nbskill.zip", "not-a-semver");
    let bad_ver_res =
        verify_impl_with_trusted_dirs(&bad_ver_zip, &[]).expect("verify returns result");
    assert!(!bad_ver_res.ok);
    assert!(!bad_ver_res.rejected.is_empty());

    // 7) revoked & invalid signature (L913-917) and verified_untrusted_key (L1132-1137)
    let mut signed_manifest = sample_manifest(
        "sigdemo",
        "1.0.0",
        ver_digest,
        vec![BundleFileRef {
            path: "skills/vs/skill.md".to_string(),
            hash: archive::block_hash(skill_body),
            size: skill_body.len() as u64,
        }],
    );
    signed_manifest.trust_level = "reviewed".to_string();
    let signed_manifest_raw = serde_json::to_vec(&signed_manifest).unwrap();
    let signed_manifest_sha = manifest_sha256_of(&signed_manifest_raw);
    let sig_msg = build_publisher_signing_message(&signed_manifest, &signed_manifest_sha);
    let sig_bytes = kp.sign(&sig_msg);
    let sig_env = SkillBundlePublisherSignature {
        schema: SKILL_BUNDLE_SIGNATURE_SCHEMA.to_string(),
        algorithm: "ed25519".to_string(),
        publisher_id: "pub-w3c8".to_string(),
        key_id: "k-w3c8".to_string(),
        public_key_base64: pk_b64.clone(),
        signature_base64: BASE64_STANDARD.encode(sig_bytes.as_ref()),
        manifest_sha256: signed_manifest_sha.clone(),
        signed_at: "2026-12-21T00:00:00Z".to_string(),
    };
    let sig_raw = serde_json::to_vec(&sig_env).unwrap();

    let signed_zip = root.join("signed-w3c8.nbskill.zip");
    write_zip_entries(
        &signed_zip,
        &[
            (SKILL_BUNDLE_MANIFEST_FILE, &signed_manifest_raw),
            (SKILL_BUNDLE_SIGNATURE_FILE, &sig_raw),
            ("skills/vs/skill.md", skill_body),
        ],
    );
    write_checksum_sidecar(&signed_zip, &signed_manifest_sha).expect("write signed sidecar");

    // 7a) revoked key in trust dir -> signature_status == "revoked" (L913-914)
    let revoked_trust = root.join("trust-revoked");
    fs::create_dir_all(&revoked_trust).unwrap();
    let revoked_keys = vec![TrustedPublisherKey {
        publisher_id: "pub-w3c8".to_string(),
        key_id: "k-w3c8".to_string(),
        public_key_base64: pk_b64,
        revoked: true,
    }];
    fs::write(
        revoked_trust.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
        serde_json::to_vec(&revoked_keys).unwrap(),
    )
    .unwrap();
    let rev_res = verify_impl_with_trusted_dirs(&signed_zip, &[revoked_trust.as_path()])
        .expect("verify revoked returns result");
    assert!(!rev_res.ok);
    assert_eq!(rev_res.signature_status, "revoked");

    // 7b) invalid signature.json -> signature_status == "invalid" (L915-916)
    let bad_sig_zip = root.join("bad-sig-w3c8.nbskill.zip");
    write_zip_entries(
        &bad_sig_zip,
        &[
            (SKILL_BUNDLE_MANIFEST_FILE, &signed_manifest_raw),
            (SKILL_BUNDLE_SIGNATURE_FILE, b"{invalid-sig"),
            ("skills/vs/skill.md", skill_body),
        ],
    );
    write_checksum_sidecar(&bad_sig_zip, &signed_manifest_sha).expect("write bad sig sidecar");
    let inv_res = verify_impl_with_trusted_dirs(&bad_sig_zip, &[])
        .expect("verify invalid sig returns result");
    assert!(!inv_res.ok);
    assert_eq!(inv_res.signature_status, "invalid");

    // 7c) import validly signed bundle with empty trust dir -> verified_untrusted_key warning (L1132-1137)
    let empty_trust = root.join("trust-empty");
    fs::create_dir_all(&empty_trust).unwrap();
    let imp_res =
        import_impl_with_trusted_dirs(&signed_zip, &user_assets, true, &[empty_trust.as_path()])
            .expect("import with untrusted valid signature should succeed");
    assert_eq!(imp_res.signature_status, "verified_untrusted_key");
    assert!(!imp_res.publisher_verified);
    assert_eq!(imp_res.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);
    assert!(imp_res
        .warnings
        .iter()
        .any(|w| w.contains("not in local trusted-publishers.json")));
    assert!(imp_res
        .warnings
        .iter()
        .any(|w| w.contains("claimed trust_level=reviewed")));
}
