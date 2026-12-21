// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial;
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use std::io::Write;
use std::path::PathBuf;

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-sbio-w3c3-{tag}-{}-{}",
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

/// Craft a minimal valid uncompressed ZIP with exact raw entry names (preserving case collisions).
fn write_raw_zip_with_duplicate_names(path: &Path, names: &[&str]) {
    let mut out = Vec::<u8>::new();
    let mut cd = Vec::<u8>::new();
    for name in names {
        let nb = name.as_bytes();
        let offset = out.len() as u32;
        // Local file header
        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&20u16.to_le_bytes()); // version
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&0u16.to_le_bytes()); // method = stored
        out.extend_from_slice(&0u16.to_le_bytes()); // time
        out.extend_from_slice(&0u16.to_le_bytes()); // date
        out.extend_from_slice(&0u32.to_le_bytes()); // crc32 (empty)
        out.extend_from_slice(&0u32.to_le_bytes()); // comp size
        out.extend_from_slice(&0u32.to_le_bytes()); // uncomp size
        out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(nb);
        // Central directory entry
        cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes()); // extra
        cd.extend_from_slice(&0u16.to_le_bytes()); // comment
        cd.extend_from_slice(&0u16.to_le_bytes()); // disk
        cd.extend_from_slice(&0u16.to_le_bytes()); // int attr
        cd.extend_from_slice(&0u32.to_le_bytes()); // ext attr
        cd.extend_from_slice(&offset.to_le_bytes());
        cd.extend_from_slice(nb);
    }
    let cd_offset = out.len() as u32;
    let cd_size = cd.len() as u32;
    out.extend_from_slice(&cd);
    // End of central directory
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(names.len() as u16).to_le_bytes());
    out.extend_from_slice(&(names.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    fs::write(path, out).expect("write raw dup zip");
}

#[test]
fn w3c3_read_bundle_entries_catches_duplicates_zip_bomb_and_bad_extensions() {
    let dir = DirGuard::new("read-edges");

    // 1) Case-colliding raw Central Directory entries
    let dup_zip = dir.0.join("dup.zip");
    write_raw_zip_with_duplicate_names(&dup_zip, &["skills/s/A.md", "skills/s/a.md"]);
    let err_dup = read_bundle_entries(&dup_zip).expect_err("case-colliding duplicate must fail");
    assert!(err_dup.contains("duplicate zip entry"), "{err_dup}");

    // 2) Extension outside allowlist (.xyz — note .bin is executable per C-007)
    let bad_ext = dir.0.join("bad_ext.zip");
    write_zip_entries(&bad_ext, &[("skills/s/file.xyz", b"data")]);
    let err_ext = read_bundle_entries(&bad_ext).expect_err("non-allowlist ext must fail");
    assert!(err_ext.contains("outside extension allowlist"), "{err_ext}");

    // 3) Executable entry (.bin is listed in c007-executable-extensions.json)
    let bin_zip = dir.0.join("bin.zip");
    write_zip_entries(&bin_zip, &[("skills/s/payload.bin", b"data")]);
    let err_bin = read_bundle_entries(&bin_zip).expect_err(".bin must be rejected as executable");
    assert!(err_bin.contains("executable entry rejected"), "{err_bin}");

    // 4) Single-entry zip bomb ratio (>100x, >=64 KiB)
    let bomb_zip = dir.0.join("bomb.zip");
    let zeros = vec![0u8; 128 * 1024];
    write_zip_entries(&bomb_zip, &[("skills/s/big.md", &zeros)]);
    let err_bomb = read_bundle_entries(&bomb_zip).expect_err("zip bomb ratio must fail");
    assert!(
        err_bomb.contains("zip bomb compression ratio"),
        "{err_bomb}"
    );

    // 5) Bad compression method triggers read entry failure
    let bad_method = dir.0.join("bad_method.zip");
    write_zip_entries(&bad_method, &[("skills/s/a.md", b"hello")]);
    let mut raw = fs::read(&bad_method).unwrap();
    if raw.len() > 10 && &raw[0..4] == b"PK\x03\x04" {
        raw[8] = 99;
        raw[9] = 0;
    }
    if let Some(cd_pos) = raw.windows(4).position(|w| w == b"PK\x01\x02") {
        if raw.len() > cd_pos + 12 {
            raw[cd_pos + 10] = 99;
            raw[cd_pos + 11] = 0;
        }
    }
    fs::write(&bad_method, &raw).unwrap();
    let err_m = read_bundle_entries(&bad_method).expect_err("unsupported compression must fail");
    assert!(err_m.contains("failed"), "{err_m}");
}

#[test]
fn w3c3_trust_store_revoked_readd_and_merge_semantics() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("trust-rev");
    let t1 = dir.0.join("t1");
    let t2 = dir.0.join("t2");
    fs::create_dir_all(&t1).unwrap();
    fs::create_dir_all(&t2).unwrap();

    let pk1 = BASE64_STANDARD.encode([11u8; 32]);
    let pk2 = BASE64_STANDARD.encode([22u8; 32]);

    add_trusted_publisher_impl_with_dirs(
        &t1,
        &[&t1, &t2],
        TrustedPublisherKey {
            publisher_id: "pubA".into(),
            key_id: "k1".into(),
            public_key_base64: pk1.clone(),
            revoked: false,
        },
        true,
    )
    .expect("add key ok");

    // Idempotent re-add with same pubkey succeeds
    add_trusted_publisher_impl_with_dirs(
        &t1,
        &[&t1, &t2],
        TrustedPublisherKey {
            publisher_id: "pubA".into(),
            key_id: "k1".into(),
            public_key_base64: pk1.clone(),
            revoked: false,
        },
        true,
    )
    .expect("idempotent re-add ok");

    // Revoke key
    let revoked = revoke_trusted_publisher_impl_with_dirs(&[&t1, &t2], "pubA", "k1", true)
        .expect("revoke ok");
    assert!(revoked[0].revoked);

    // Re-add same revoked id OR same revoked pubkey must fail closed
    let err_readd_id = add_trusted_publisher_impl_with_dirs(
        &t1,
        &[&t1, &t2],
        TrustedPublisherKey {
            publisher_id: "pubA".into(),
            key_id: "k1".into(),
            public_key_base64: pk2,
            revoked: false,
        },
        true,
    )
    .expect_err("re-add revoked id must fail");
    assert!(
        err_readd_id.contains("cannot re-add revoked"),
        "{err_readd_id}"
    );

    let err_readd_pk = add_trusted_publisher_impl_with_dirs(
        &t1,
        &[&t1, &t2],
        TrustedPublisherKey {
            publisher_id: "pubA".into(),
            key_id: "k2".into(),
            public_key_base64: pk1.clone(),
            revoked: false,
        },
        true,
    )
    .expect_err("re-add revoked pubkey must fail");
    assert!(
        err_readd_pk.contains("cannot re-add revoked"),
        "{err_readd_pk}"
    );

    // Merge keeps revoked=true even if another dir claims revoked=false
    fs::write(
        t2.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
        serde_json::to_vec(&vec![TrustedPublisherKey {
            publisher_id: "pubA".into(),
            key_id: "k1".into(),
            public_key_base64: pk1,
            revoked: false,
        }])
        .unwrap(),
    )
    .unwrap();
    let merged = list_trusted_publishers_merged(&[&t1, &t2]).expect("merge ok");
    assert_eq!(merged.len(), 1);
    assert!(merged[0].revoked);
}

#[test]
fn w3c3_verify_import_and_write_entries_cover_error_branches() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("ver-imp");
    let root = dir.0.clone();
    let user_assets = root.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&user_assets).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    // 1) write_entries_to: staging is regular file
    let blocker = root.join("blocker");
    fs::write(&blocker, b"x").unwrap();
    assert!(write_entries_to(&[("a.md".into(), b"hi".to_vec())], &blocker).is_err());

    // 2) verify_impl & import_impl: missing skills/, undeclared entry, future min_nb_version, tampered trust_level
    let bad_ver_manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: "demo".to_string(),
        name: "Demo".to_string(),
        version: "1.0.0".to_string(),
        content_hash: "a".repeat(64),
        source: "test".to_string(),
        trust_level: "reviewed".to_string(),
        min_nb_version: "999.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![BundleFileRef {
            path: "skills/demo/SKILL.md".to_string(),
            hash: "b".repeat(64),
            size: 2,
        }],
    };
    let bad_ver_bytes = serde_json::to_vec(&bad_ver_manifest).unwrap();
    let bad_ver_zip = root.join("future_ver.nbskill.zip");
    write_zip_entries(
        &bad_ver_zip,
        &[
            (SKILL_BUNDLE_MANIFEST_FILE, &bad_ver_bytes),
            ("skills/demo/extra.md", b"undeclared"),
        ],
    );
    write_checksum_sidecar(&bad_ver_zip, &manifest_sha256_of(&bad_ver_bytes)).unwrap();

    let v = verify_impl(&bad_ver_zip).expect("verify returns structured rejection");
    assert!(!v.ok);
    assert!(v
        .rejected
        .iter()
        .any(|r| r.contains("requires Niko Buddy >=")));
    assert!(v
        .rejected
        .iter()
        .any(|r| r.contains("undeclared archive entry")));

    let err_imp_ver = import_impl(&bad_ver_zip, &user_assets, true)
        .expect_err("future min_nb_version must fail import");
    assert!(
        err_imp_ver.contains("requires Niko Buddy >="),
        "{err_imp_ver}"
    );

    // 3) Invalid min_nb_version string
    let mut bad_semver = bad_ver_manifest;
    bad_semver.min_nb_version = "not-a-version".to_string();
    let bad_semver_bytes = serde_json::to_vec(&bad_semver).unwrap();
    let bad_semver_zip = root.join("bad_semver.nbskill.zip");
    write_zip_entries(
        &bad_semver_zip,
        &[(SKILL_BUNDLE_MANIFEST_FILE, &bad_semver_bytes)],
    );
    let err_semver = import_impl(&bad_semver_zip, &user_assets, true)
        .expect_err("invalid min_nb_version must fail");
    assert!(!err_semver.is_empty());

    // 4) Export -> verify -> import with denied write_authority path (QM/)
    let src = root.join("src");
    fs::create_dir_all(src.join("s1")).unwrap();
    fs::write(src.join("s1/skill.md"), b"# S1\n").unwrap();
    let ok_zip = root.join("s1.nbskill.zip");
    export_impl(&["s1".into()], &src, &ok_zip).expect("export ok");

    let qm_dest = root.join("QM");
    fs::create_dir_all(&qm_dest).unwrap();
    let err_deny = import_impl(&ok_zip, &qm_dest, true)
        .expect_err("QM/ destination must be denied by write_authority");
    assert!(
        err_deny.contains("write denied by write_authority"),
        "{err_deny}"
    );
}

#[cfg(unix)]
#[test]
fn w3c3_unix_symlink_guards_in_skill_bundle_io() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let dir = DirGuard::new("unix-sym");
    let root = dir.0.clone();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    let real_zip = root.join("real.nbskill.zip");
    write_zip_entries(&real_zip, &[("skills/s/skill.md", b"# Hi")]);
    let sym_zip = root.join("sym.nbskill.zip");
    symlink(&real_zip, &sym_zip).unwrap();
    let err_sym = read_bundle_entries(&sym_zip).expect_err("symlink bundle must be rejected");
    assert!(err_sym.contains("symlink"), "{err_sym}");

    let real_dir = root.join("real_trust");
    fs::create_dir_all(&real_dir).unwrap();
    let sym_dir = root.join("sym_trust");
    symlink(&real_dir, &sym_dir).unwrap();
    let err_trust = list_trusted_publishers_merged(&[sym_dir.as_path()])
        .expect_err("symlink trust root must fail");
    assert!(err_trust.contains("symlink"), "{err_trust}");
}

/// Craft a minimal valid ZIP64 archive (standard EOCD uses 0xffff sentinel values so
/// `assert_no_raw_duplicate_zip_entries` defers to `zip::ZipArchive`'s ZIP64 parser).
fn write_raw_zip64_entries(path: &Path, names: &[&str]) {
    let mut out = Vec::<u8>::new();
    let mut cd = Vec::<u8>::new();
    for name in names {
        let nb = name.as_bytes();
        let offset = out.len() as u32;
        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&45u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&0u16.to_le_bytes()); // method = stored
        out.extend_from_slice(&0u16.to_le_bytes()); // time
        out.extend_from_slice(&0u16.to_le_bytes()); // date
        out.extend_from_slice(&0u32.to_le_bytes()); // crc32
        out.extend_from_slice(&0u32.to_le_bytes()); // comp size
        out.extend_from_slice(&0u32.to_le_bytes()); // uncomp size
        out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(nb);

        cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        cd.extend_from_slice(&45u16.to_le_bytes()); // version made by
        cd.extend_from_slice(&45u16.to_le_bytes()); // version needed
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes()); // extra
        cd.extend_from_slice(&0u16.to_le_bytes()); // comment
        cd.extend_from_slice(&0u16.to_le_bytes()); // disk
        cd.extend_from_slice(&0u16.to_le_bytes()); // int attr
        cd.extend_from_slice(&0u32.to_le_bytes()); // ext attr
        cd.extend_from_slice(&offset.to_le_bytes());
        cd.extend_from_slice(nb);
    }
    let cd_offset = out.len() as u64;
    let cd_size = cd.len() as u64;
    let count = names.len() as u64;
    out.extend_from_slice(&cd);

    let zip64_eocd_offset = out.len() as u64;
    // ZIP64 End of Central Directory Record (56 bytes)
    out.extend_from_slice(&[0x50, 0x4b, 0x06, 0x06]);
    out.extend_from_slice(&44u64.to_le_bytes());
    out.extend_from_slice(&45u16.to_le_bytes());
    out.extend_from_slice(&45u16.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    // ZIP64 End of Central Directory Locator (20 bytes)
    out.extend_from_slice(&[0x50, 0x4b, 0x06, 0x07]);
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&zip64_eocd_offset.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes());
    // Standard EOCD with ZIP64 sentinels
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0xffffu16.to_le_bytes());
    out.extend_from_slice(&0xffffu16.to_le_bytes());
    out.extend_from_slice(&0xffff_ffffu32.to_le_bytes());
    out.extend_from_slice(&0xffff_ffffu32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    fs::write(path, out).expect("write zip64");
}

#[test]
fn w3c4_read_bundle_entries_zip64_limits_dups_corrupt_header_and_invalid_utf8() {
    let dir = DirGuard::new("w3c4-read");

    // 1) ZIP64 with MAX_ENTRIES + 1 entries reaches ZipArchive count guard (L129)
    let many_names: Vec<String> = (0..=(MAX_ENTRIES as usize))
        .map(|i| format!("skills/s/f{i}.md"))
        .collect();
    let many_refs: Vec<&str> = many_names.iter().map(String::as_str).collect();
    let over_zip = dir.0.join("over.zip");
    write_raw_zip64_entries(&over_zip, &many_refs);
    let err_over = read_bundle_entries(&over_zip).expect_err("over MAX_ENTRIES must fail");
    assert!(err_over.contains("exceeds MAX_ENTRIES"), "{err_over}");

    // 2) ZIP64 with case-colliding entries reaches in-loop seen_names guard (L172)
    let dup64 = dir.0.join("dup64.zip");
    write_raw_zip64_entries(&dup64, &["skills/s/A.md", "skills/s/a.md"]);
    let err_dup = read_bundle_entries(&dup64).expect_err("zip64 dup must fail");
    assert!(err_dup.contains("duplicate zip entry"), "{err_dup}");

    // 3) Corrupt local file header signature (CD/EOCD intact) triggers by_index failure (L144)
    let bad_lfh = dir.0.join("bad_lfh.zip");
    write_zip_entries(&bad_lfh, &[("skills/s/a.md", b"hello")]);
    let mut raw = fs::read(&bad_lfh).unwrap();
    raw[..4].copy_from_slice(b"XXXX");
    fs::write(&bad_lfh, &raw).unwrap();
    let err_lfh = read_bundle_entries(&bad_lfh).expect_err("corrupt local header must fail");
    assert!(err_lfh.contains("read entry #0 failed"), "{err_lfh}");

    // 4) Invalid UTF-8 entry name with UTF-8 flag bit 11 set triggers invalid entry name (L152)
    let bad_utf8 = dir.0.join("bad_utf8.zip");
    let nb = b"skills/s/\xff\xfe.md";
    let mut out = Vec::<u8>::new();
    let mut cd = Vec::<u8>::new();
    out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
    out.extend_from_slice(&20u16.to_le_bytes());
    out.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(nb);

    cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
    cd.extend_from_slice(&20u16.to_le_bytes());
    cd.extend_from_slice(&20u16.to_le_bytes());
    cd.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
    cd.extend_from_slice(&0u16.to_le_bytes());
    cd.extend_from_slice(&0u16.to_le_bytes());
    cd.extend_from_slice(&0u16.to_le_bytes());
    cd.extend_from_slice(&0u32.to_le_bytes());
    cd.extend_from_slice(&0u32.to_le_bytes());
    cd.extend_from_slice(&0u32.to_le_bytes());
    cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
    cd.extend_from_slice(&0u16.to_le_bytes());
    cd.extend_from_slice(&0u16.to_le_bytes());
    cd.extend_from_slice(&0u16.to_le_bytes());
    cd.extend_from_slice(&0u16.to_le_bytes());
    cd.extend_from_slice(&0u32.to_le_bytes());
    cd.extend_from_slice(&0u32.to_le_bytes());
    cd.extend_from_slice(nb);

    let cd_offset = out.len() as u32;
    let cd_size = cd.len() as u32;
    out.extend_from_slice(&cd);
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    fs::write(&bad_utf8, &out).unwrap();
    let err_utf8 = read_bundle_entries(&bad_utf8).expect_err("invalid utf8 entry name must fail");
    assert!(
        err_utf8.contains("invalid entry name")
            || err_utf8.contains("not a readable zip archive")
            || err_utf8.contains("trailing dot or whitespace"),
        "{err_utf8}"
    );
}

#[test]
fn w3c4_write_entries_parent_blocker_and_merged_trust_load_error() {
    let dir = DirGuard::new("w3c4-write-trust");

    // 1) write_entries_to: parent directory creation fails when regular file occupies parent (L227)
    let staging = dir.0.join("staging");
    let err_parent = write_entries_to(
        &[
            ("a.md".into(), b"file".to_vec()),
            ("a.md/child.md".into(), b"blocked".to_vec()),
        ],
        &staging,
    )
    .expect_err("file blocking parent dir must fail");
    assert!(err_parent.contains("create"), "{err_parent}");

    // 2) list_trusted_publishers_merged propagates load_trusted_publisher_keys Err (L367)
    let trust = dir.0.join("trust");
    fs::create_dir_all(trust.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE)).unwrap();
    let err_reg = list_trusted_publishers_merged(&[trust.as_path()])
        .expect_err("directory registry must fail");
    assert!(err_reg.contains("not a regular file"), "{err_reg}");
}

#[cfg(unix)]
#[test]
fn w3c4_unix_enotdir_and_unreadable_trust_registry_in_skill_bundle_io() {
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestore {
        path: PathBuf,
        mode: u32,
    }
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
        }
    }

    let dir = DirGuard::new("w3c4-unix-io");
    let reg_file = dir.0.join("regular_file");
    fs::write(&reg_file, b"x").unwrap();

    // L259: symlink_metadata on file/trusted-publishers.json returns ENOTDIR (even as root)
    let err_meta = load_trusted_publisher_keys(&[reg_file.as_path()])
        .expect_err("ENOTDIR on trust registry must fail");
    assert!(
        err_meta.contains("failed to inspect trusted-publishers registry"),
        "{err_meta}"
    );

    // L323-324: reject_symlink_or_reparse_fail_closed hits ENOTDIR on file/child (even as root)
    let err_insp = reject_symlink_or_reparse_fail_closed(&reg_file.join("child"), "bundle archive")
        .expect_err("ENOTDIR during inspect must fail");
    assert!(
        err_insp.contains("failed to inspect bundle archive"),
        "{err_insp}"
    );

    // L280: unreadable trusted-publishers.json (non-root only)
    let trust_dir = dir.0.join("trust_ro");
    fs::create_dir_all(&trust_dir).unwrap();
    let registry_path = trust_dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE);
    fs::write(&registry_path, b"[]").unwrap();
    let orig_mode = fs::metadata(&registry_path).unwrap().permissions().mode();
    fs::set_permissions(&registry_path, fs::Permissions::from_mode(0o000)).unwrap();
    let _restore = ModeRestore {
        path: registry_path.clone(),
        mode: orig_mode,
    };
    if fs::read(&registry_path).is_err() {
        let err_read = load_trusted_publisher_keys(&[trust_dir.as_path()])
            .expect_err("unreadable registry must fail");
        assert!(
            err_read.contains("failed to read trusted-publishers registry"),
            "{err_read}"
        );
    }
}
