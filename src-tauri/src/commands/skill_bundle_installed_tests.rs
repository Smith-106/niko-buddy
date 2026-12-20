// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! `commands::skill_bundle_installed` 跨平台（Linux + Windows）高覆盖单元测试。

use super::*;
use crate::commands::skill_bundle_manifest::{
    BundleFileRef, SkillBundleAllowlist, SKILL_BUNDLE_SCHEMA, SKILL_BUNDLE_SCHEMA_VERSION,
};
use crate::fs_scope::with_test_scope_override;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-skill-inst-cov-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn write_valid_bundle(
    installed_dir: &Path,
    id: &str,
    version: &str,
    files: &[(&str, &[u8])],
) -> (SkillBundleManifest, String, String) {
    fs::create_dir_all(installed_dir).expect("mkdir installed_dir");
    let skills_dir = installed_dir.join(SKILL_BUNDLE_SKILLS_DIR);
    fs::create_dir_all(&skills_dir).expect("mkdir skills_dir");

    let mut file_refs = Vec::with_capacity(files.len());
    for (rel_under_skills, bytes) in files {
        let mut disk_path = skills_dir.clone();
        for seg in rel_under_skills.split('/') {
            disk_path.push(seg);
        }
        if let Some(parent) = disk_path.parent() {
            fs::create_dir_all(parent).expect("mkdir parent");
        }
        fs::write(&disk_path, bytes).expect("write skill file");
        file_refs.push(BundleFileRef {
            path: format!("{SKILL_BUNDLE_SKILLS_DIR}/{rel_under_skills}"),
            hash: archive::block_hash(bytes),
            size: bytes.len() as u64,
        });
    }

    let archive_manifest = archive::build_manifest(&skills_dir).expect("build archive manifest");
    let manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: id.to_string(),
        name: format!("Bundle {id}"),
        version: version.to_string(),
        content_hash: archive_manifest.content_digest.clone(),
        source: "unit-test".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "2.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec!["chapter_index".to_string()],
            writable_artifacts: vec![],
        },
        files: file_refs,
    };
    let raw_manifest = serde_json::to_vec_pretty(&manifest).expect("serialize manifest");
    let manifest_sha256 = manifest_sha256_of(&raw_manifest);
    fs::write(
        installed_dir.join(SKILL_BUNDLE_MANIFEST_FILE),
        &raw_manifest,
    )
    .expect("write manifest");

    (manifest, manifest_sha256, archive_manifest.content_digest)
}

fn build_valid_receipt(
    manifest: &SkillBundleManifest,
    manifest_sha256: &str,
    content_hash: &str,
    note: Option<&str>,
) -> SkillBundleReviewReceipt {
    SkillBundleReviewReceipt {
        schema: SKILL_BUNDLE_REVIEW_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_REVIEW_SCHEMA_VERSION,
        bundle_id: manifest.id.clone(),
        bundle_version: manifest.version.clone(),
        trust_level: SKILL_BUNDLE_TRUST_REVIEWED.to_string(),
        content_hash: content_hash.to_string(),
        manifest_sha256: manifest_sha256.to_string(),
        reviewed_at: "2026-12-11T00:00:00Z".to_string(),
        reviewer_note: note.map(str::to_string),
    }
}

#[test]
fn validate_clean_abs_path_handles_valid_normalization_and_rejections() {
    let tmp = TempDir::new("abs-path");

    // 剥离尾部斜杠与 `.` 段，同时修剪首尾空格
    let raw = format!("  {}/sub/./leaf///  ", tmp.path.display());
    let cleaned = validate_clean_abs_path(&raw, "dest_root").expect("valid abs path");
    assert_eq!(cleaned, tmp.path.join("sub").join("leaf"));

    // 保留盘符根或 POSIX 根
    let root_ancestor = tmp.path.ancestors().last().expect("root ancestor");
    let cleaned_root =
        validate_clean_abs_path(&root_ancestor.to_string_lossy(), "root").expect("root valid");
    assert_eq!(cleaned_root, root_ancestor);

    for (bad, expected) in [
        ("bad\0path", "NUL or control"),
        ("bad\npath", "NUL or control"),
        ("bad\tpath", "NUL or control"),
        ("", "must not be empty"),
        ("    ", "must not be empty"),
        ("/tmp/../etc", "traversal"),
        (r"C:\foo\..\bar", "traversal"),
        ("relative/path", "absolute path"),
        ("./local", "absolute path"),
    ] {
        let err = validate_clean_abs_path(bad, "dest_root").expect_err("invalid path must fail");
        assert!(err.contains(expected), "bad={bad:?} err={err}");
    }
}

#[test]
fn assert_no_symlink_in_path_ancestors_and_path_helpers() {
    let tmp = TempDir::new("ancestors");
    let existing_dir = tmp.path.join("a").join("b");
    fs::create_dir_all(&existing_dir).expect("mkdir");

    // 1) 已存在目录与尚未创建的深层子目录均放行
    assert_no_symlink_in_path_ancestors(&existing_dir).expect("existing dir ok");
    assert_no_symlink_in_path_ancestors(&existing_dir.join("not-created").join("leaf"))
        .expect("future leaf under clean dir ok");

    // 2) 指向普通文件或其子路径必须拒绝
    let file_path = tmp.path.join("regular.txt");
    fs::write(&file_path, b"hello").expect("write file");
    let err_file =
        assert_no_symlink_in_path_ancestors(&file_path).expect_err("regular file rejected");
    assert!(err_file.contains("is not a directory"), "{err_file}");
    assert!(assert_no_symlink_in_path_ancestors(&file_path.join("child")).is_err());

    // 3) paths_overlap + canonical_lower_segments + display_posix
    let dir_a = tmp.path.join("Alpha");
    let dir_a_child = dir_a.join("Sub");
    let dir_a_future = dir_a_child.join("NotCreatedYet");
    let dir_b = tmp.path.join("Alpha-2");
    fs::create_dir_all(&dir_a_child).expect("mkdir dir_a_child");
    fs::create_dir_all(&dir_b).expect("mkdir dir_b");

    assert!(paths_overlap(&dir_a, &dir_a));
    assert!(paths_overlap(&dir_a, &dir_a_child));
    assert!(paths_overlap(&dir_a_child, &dir_a));
    assert!(paths_overlap(&dir_a, &dir_a_future));
    assert!(paths_overlap(&dir_a_future, &dir_a));
    assert!(paths_overlap(
        &tmp.path.join("MixedCase").join("Leaf"),
        &tmp.path.join("mixedcase").join("leaf")
    ));
    assert!(!paths_overlap(&dir_a, &dir_b));
    assert!(!paths_overlap(Path::new(""), &dir_a));
    assert!(!paths_overlap(Path::new(""), Path::new("")));
    assert!(paths_overlap(Path::new("."), Path::new(".")));

    assert_eq!(display_posix(Path::new(r"a\b\c.md")), "a/b/c.md");
    assert_eq!(display_posix(Path::new("/a/b/c.md")), "/a/b/c.md");
}

#[test]
fn extract_skill_ids_from_manifest_sorts_dedups_and_ignores_non_skill_entries() {
    let manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: "pack".to_string(),
        name: "Pack".to_string(),
        version: "1.0.0".to_string(),
        content_hash: "a".repeat(64),
        source: "test".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "2.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![
            BundleFileRef {
                path: "skills/zeta/SKILL.md".to_string(),
                hash: "1".repeat(64),
                size: 1,
            },
            BundleFileRef {
                path: "skills/alpha/SKILL.md".to_string(),
                hash: "2".repeat(64),
                size: 1,
            },
            BundleFileRef {
                path: "skills/alpha/notes.txt".to_string(),
                hash: "3".repeat(64),
                size: 1,
            },
            BundleFileRef {
                path: "skills/beta/sub/doc.md".to_string(),
                hash: "4".repeat(64),
                size: 1,
            },
            BundleFileRef {
                path: "other/ignored.md".to_string(),
                hash: "5".repeat(64),
                size: 1,
            },
            BundleFileRef {
                path: "skills/".to_string(),
                hash: "6".repeat(64),
                size: 1,
            },
        ],
    };

    assert_eq!(
        extract_skill_ids_from_manifest(&manifest),
        vec!["alpha", "beta", "zeta"]
    );
}

#[test]
fn collect_non_symlink_bundle_files_and_verify_installed_bundle_dir_paths() {
    let tmp = TempDir::new("verify-bundle");

    // 1) collect_non_symlink_bundle_files 错误：不存在路径 / 普通文件
    let missing = tmp.path.join("missing-dir");
    assert!(collect_non_symlink_bundle_files(&missing)
        .expect_err("missing dir")
        .contains("not accessible"));

    let plain_file = tmp.path.join("not-a-dir.txt");
    fs::write(&plain_file, b"x").expect("write");
    assert!(collect_non_symlink_bundle_files(&plain_file)
        .expect_err("file is not dir")
        .contains("is not a directory"));

    // 2) 合法安装目录校验通过（含/不含 .nb-review-receipt.json 均放行）
    let good_dir = tmp.path.join("good-bundle");
    let (manifest, manifest_sha, content_hash) = write_valid_bundle(
        &good_dir,
        "demo-pack",
        "1.0.0",
        &[
            ("beta/SKILL.md", b"# Beta\n"),
            ("alpha/SKILL.md", b"# Alpha\n"),
            ("alpha/data.csv", b"k,v\n1,2\n"),
        ],
    );
    let collected = collect_non_symlink_bundle_files(&good_dir).expect("collect ok");
    assert_eq!(
        collected,
        vec![
            "manifest.json",
            "skills/alpha/SKILL.md",
            "skills/alpha/data.csv",
            "skills/beta/SKILL.md",
        ]
    );

    let verified = verify_installed_bundle_dir(&good_dir).expect("verify good bundle");
    assert_eq!(verified.manifest_sha256, manifest_sha);
    assert_eq!(verified.content_hash, content_hash);
    assert_eq!(verified.skill_ids, vec!["alpha", "beta"]);

    // 顶层收据文件不得触发 undeclared file 拒绝
    let receipt = build_valid_receipt(&manifest, &manifest_sha, &content_hash, Some("checked"));
    fs::write(
        good_dir.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE),
        serde_json::to_vec_pretty(&receipt).expect("json"),
    )
    .expect("write receipt");
    assert!(verify_installed_bundle_dir(&good_dir).is_ok());

    let expect_verify_err = |dir: &Path, msg: &str| match verify_installed_bundle_dir(dir) {
        Ok(_) => panic!("expected verify_installed_bundle_dir Err: {msg}"),
        Err(e) => e,
    };

    // 3) manifest.json 缺失 / 为目录 / JSON 损坏 / schema 非法
    let no_manifest = tmp.path.join("no-manifest");
    fs::create_dir_all(&no_manifest).expect("mkdir");
    assert!(expect_verify_err(&no_manifest, "missing manifest").contains("missing or unreadable"));

    let dir_manifest = tmp.path.join("dir-manifest");
    fs::create_dir_all(dir_manifest.join(SKILL_BUNDLE_MANIFEST_FILE)).expect("mkdir");
    assert!(expect_verify_err(&dir_manifest, "manifest is dir")
        .contains("must be a regular non-symlink file"));

    let bad_json = tmp.path.join("bad-json");
    fs::create_dir_all(&bad_json).expect("mkdir");
    fs::write(bad_json.join(SKILL_BUNDLE_MANIFEST_FILE), b"{broken").expect("write");
    assert!(expect_verify_err(&bad_json, "corrupt manifest json").contains("manifest parse failed"));

    let bad_schema = tmp.path.join("bad-schema");
    write_valid_bundle(&bad_schema, "bad-s", "1.0.0", &[("s/SKILL.md", b"# S\n")]);
    let mut invalid_manifest = manifest.clone();
    invalid_manifest.schema = "nbskill/999".to_string();
    fs::write(
        bad_schema.join(SKILL_BUNDLE_MANIFEST_FILE),
        serde_json::to_vec(&invalid_manifest).expect("json"),
    )
    .expect("overwrite");
    assert!(expect_verify_err(&bad_schema, "invalid schema").contains("unsupported schema"));

    // 4) skills/ 缺失或为普通文件
    let no_skills = tmp.path.join("no-skills");
    write_valid_bundle(&no_skills, "no-sk", "1.0.0", &[("s/SKILL.md", b"# S\n")]);
    fs::remove_dir_all(no_skills.join(SKILL_BUNDLE_SKILLS_DIR)).expect("rm skills");
    assert!(expect_verify_err(&no_skills, "missing skills dir").contains("skills/ missing"));

    let file_skills = tmp.path.join("file-skills");
    write_valid_bundle(&file_skills, "f-sk", "1.0.0", &[("s/SKILL.md", b"# S\n")]);
    fs::remove_dir_all(file_skills.join(SKILL_BUNDLE_SKILLS_DIR)).expect("rm skills");
    fs::write(file_skills.join(SKILL_BUNDLE_SKILLS_DIR), b"not-a-dir").expect("write");
    assert!(expect_verify_err(&file_skills, "skills is file")
        .contains("must be a regular non-symlink directory"));
}

#[test]
fn verify_declared_bundle_files_rejects_forbidden_undeclared_missing_tampered_and_digest_mismatch()
{
    let tmp = TempDir::new("declared-files");
    let expect_verify_err = |dir: &Path, msg: &str| match verify_installed_bundle_dir(dir) {
        Ok(_) => panic!("expected verify_installed_bundle_dir Err: {msg}"),
        Err(e) => e,
    };

    // 1) 磁盘出现禁止的可执行/hooks 条目
    let exec_dir = tmp.path.join("exec-entry");
    write_valid_bundle(&exec_dir, "p1", "1.0.0", &[("a/SKILL.md", b"# A\n")]);
    fs::write(exec_dir.join("skills").join("a").join("hooks.json"), b"{}").expect("write");
    assert!(expect_verify_err(&exec_dir, "hooks.json forbidden")
        .contains("forbidden executable or hooks entry"));

    let script_dir = tmp.path.join("script-entry");
    write_valid_bundle(&script_dir, "p1", "1.0.0", &[("a/SKILL.md", b"# A\n")]);
    fs::write(script_dir.join("skills").join("a").join("run.sh"), b"echo").expect("write");
    assert!(expect_verify_err(&script_dir, "run.sh forbidden")
        .contains("forbidden executable or hooks entry"));

    // 2) 磁盘出现未声明的合法扩展名文件
    let extra_dir = tmp.path.join("extra-entry");
    write_valid_bundle(&extra_dir, "p2", "1.0.0", &[("a/SKILL.md", b"# A\n")]);
    fs::write(
        extra_dir.join("skills").join("a").join("extra.md"),
        b"extra",
    )
    .expect("write");
    assert!(expect_verify_err(&extra_dir, "undeclared file").contains("undeclared file rejected"));

    // 3) 直接调用 verify_declared_bundle_files 覆盖非法条目名与 manifest 声明 forbidden entry
    let direct_dir = tmp.path.join("direct-call");
    let (mut m_direct, _, _) =
        write_valid_bundle(&direct_dir, "p3", "1.0.0", &[("a/SKILL.md", b"# A\n")]);
    let skills_dir = direct_dir.join(SKILL_BUNDLE_SKILLS_DIR);
    let err_name = verify_declared_bundle_files(
        &direct_dir,
        &skills_dir,
        &m_direct,
        &["../escape.md".to_string()],
    )
    .expect_err("invalid disk entry name");
    assert!(err_name.contains("path traversal"), "{err_name}");

    m_direct.files[0].path = "skills/a/hooks.json".to_string();
    let err_forb_manifest = verify_declared_bundle_files(
        &direct_dir,
        &skills_dir,
        &m_direct,
        &["manifest.json".to_string()],
    )
    .expect_err("forbidden manifest entry");
    assert!(
        err_forb_manifest.contains("forbidden executable or hooks entry declared in manifest"),
        "{err_forb_manifest}"
    );

    // 4) 清单声明的文件在磁盘缺失
    let missing_file_dir = tmp.path.join("missing-file");
    write_valid_bundle(
        &missing_file_dir,
        "p4",
        "1.0.0",
        &[("a/SKILL.md", b"# A\n")],
    );
    fs::remove_file(missing_file_dir.join("skills").join("a").join("SKILL.md")).expect("rm");
    assert!(
        expect_verify_err(&missing_file_dir, "missing declared file")
            .contains("declared file missing on disk")
    );

    // 5) 清单声明的文件路径被替换成目录
    let dir_as_file = tmp.path.join("dir-as-file");
    write_valid_bundle(&dir_as_file, "p5", "1.0.0", &[("a/SKILL.md", b"# A\n")]);
    let skill_md = dir_as_file.join("skills").join("a").join("SKILL.md");
    fs::remove_file(&skill_md).expect("rm");
    fs::create_dir(&skill_md).expect("mkdir");
    assert!(
        expect_verify_err(&dir_as_file, "declared file is directory")
            .contains("must be a regular non-symlink file")
    );

    // 6) 单文件内容篡改（同长度不同哈希）
    let tamper_dir = tmp.path.join("tamper-hash");
    write_valid_bundle(&tamper_dir, "p6", "1.0.0", &[("a/SKILL.md", b"# A\n")]);
    fs::write(
        tamper_dir.join("skills").join("a").join("SKILL.md"),
        b"# B\n",
    )
    .expect("tamper");
    assert!(
        expect_verify_err(&tamper_dir, "hash mismatch").contains("per-file hash or size mismatch")
    );

    // 7) 单文件大小字段不一致（哈希正确但 size 错误）
    let size_dir = tmp.path.join("tamper-size");
    let (mut m_size, _, _) =
        write_valid_bundle(&size_dir, "p7", "1.0.0", &[("a/SKILL.md", b"# A\n")]);
    m_size.files[0].size += 1;
    fs::write(
        size_dir.join(SKILL_BUNDLE_MANIFEST_FILE),
        serde_json::to_vec(&m_size).expect("json"),
    )
    .expect("write");
    assert!(
        expect_verify_err(&size_dir, "size mismatch").contains("per-file hash or size mismatch")
    );

    // 8) 逐文件哈希一致但整体 content_hash 不匹配
    let digest_dir = tmp.path.join("digest-mismatch");
    let (mut m_digest, _, _) =
        write_valid_bundle(&digest_dir, "p8", "1.0.0", &[("a/SKILL.md", b"# A\n")]);
    m_digest.content_hash = "0".repeat(64);
    fs::write(
        digest_dir.join(SKILL_BUNDLE_MANIFEST_FILE),
        serde_json::to_vec(&m_digest).expect("json"),
    )
    .expect("write");
    assert!(
        expect_verify_err(&digest_dir, "content_hash mismatch").contains("content_hash mismatch")
    );
}

#[test]
fn read_verified_review_receipt_and_fallback_manifest_metadata_cover_all_branches() {
    let tmp = TempDir::new("receipt-and-fallback");
    let dir = tmp.path.join("bundle");
    let (manifest, manifest_sha, content_hash) =
        write_valid_bundle(&dir, "demo", "1.2.3", &[("s1/SKILL.md", b"# S1\n")]);

    // 1) 缺失收据 → Ok(None)
    assert!(read_verified_review_receipt(
        &dir,
        &manifest.id,
        &manifest.version,
        &content_hash,
        &manifest_sha,
    )
    .expect("missing receipt is Ok(None)")
    .is_none());

    // 2) 合法收据 → Ok(Some(receipt))
    let receipt_path = dir.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE);
    let valid_receipt = build_valid_receipt(&manifest, &manifest_sha, &content_hash, Some("ok"));
    fs::write(
        &receipt_path,
        serde_json::to_vec_pretty(&valid_receipt).expect("json"),
    )
    .expect("write");
    let loaded = read_verified_review_receipt(
        &dir,
        &manifest.id,
        &manifest.version,
        &content_hash,
        &manifest_sha,
    )
    .expect("valid receipt")
    .expect("some receipt");
    assert_eq!(loaded, valid_receipt);

    // 3) 绑定不匹配（id / version / content_hash / manifest_sha256）
    assert!(read_verified_review_receipt(
        &dir,
        "other-id",
        &manifest.version,
        &content_hash,
        &manifest_sha,
    )
    .is_err());
    assert!(read_verified_review_receipt(
        &dir,
        &manifest.id,
        "9.9.9",
        &content_hash,
        &manifest_sha,
    )
    .is_err());

    // 4) 损坏 JSON
    fs::write(&receipt_path, b"not-json").expect("write");
    assert!(read_verified_review_receipt(
        &dir,
        &manifest.id,
        &manifest.version,
        &content_hash,
        &manifest_sha,
    )
    .expect_err("corrupt json")
    .contains("JSON parse failed"));

    // 5) 超出 MAX_REVIEW_RECEIPT_BYTES (64 KiB)
    let oversized = vec![b' '; (MAX_REVIEW_RECEIPT_BYTES as usize) + 1];
    fs::write(&receipt_path, oversized).expect("write oversized");
    assert!(read_verified_review_receipt(
        &dir,
        &manifest.id,
        &manifest.version,
        &content_hash,
        &manifest_sha,
    )
    .expect_err("oversized receipt")
    .contains("exceeds max size"));

    // 6) 收据路径是目录而非普通文件
    fs::remove_file(&receipt_path).expect("rm");
    fs::create_dir(&receipt_path).expect("mkdir receipt");
    assert!(read_verified_review_receipt(
        &dir,
        &manifest.id,
        &manifest.version,
        &content_hash,
        &manifest_sha,
    )
    .expect_err("directory receipt")
    .contains("must be a regular file"));

    // 7) read_fallback_manifest_metadata 四种分支
    let (id, name, ver, ch, sha, count, skills) =
        read_fallback_manifest_metadata(&dir, "fallback-id", "0.0.0");
    assert_eq!(id, "demo");
    assert_eq!(name, "Bundle demo");
    assert_eq!(ver, "1.2.3");
    assert_eq!(ch, content_hash);
    assert_eq!(sha, manifest_sha);
    assert_eq!(count, 1);
    assert_eq!(skills, vec!["s1"]);

    let corrupt_dir = tmp.path.join("fallback-corrupt");
    fs::create_dir_all(&corrupt_dir).expect("mkdir");
    fs::write(corrupt_dir.join(SKILL_BUNDLE_MANIFEST_FILE), b"{bad").expect("write");
    let (id2, name2, ver2, ch2, sha2, count2, skills2) =
        read_fallback_manifest_metadata(&corrupt_dir, "fb-id", "2.0.0");
    assert_eq!(id2, "fb-id");
    assert_eq!(name2, "fb-id");
    assert_eq!(ver2, "2.0.0");
    assert!(ch2.is_empty());
    assert_eq!(sha2, manifest_sha256_of(b"{bad"));
    assert_eq!(count2, 0);
    assert!(skills2.is_empty());

    let empty_dir = tmp.path.join("fallback-empty");
    fs::create_dir_all(&empty_dir).expect("mkdir");
    let (id3, _, ver3, ch3, sha3, count3, skills3) =
        read_fallback_manifest_metadata(&empty_dir, "missing-id", "0.1.0");
    assert_eq!(id3, "missing-id");
    assert_eq!(ver3, "0.1.0");
    assert!(ch3.is_empty() && sha3.is_empty() && count3 == 0 && skills3.is_empty());

    let dir_manifest = tmp.path.join("fallback-dir-manifest");
    fs::create_dir_all(dir_manifest.join(SKILL_BUNDLE_MANIFEST_FILE)).expect("mkdir");
    let (id4, _, _, _, sha4, _, _) =
        read_fallback_manifest_metadata(&dir_manifest, "dir-id", "0.2.0");
    assert_eq!(id4, "dir-id");
    assert!(sha4.is_empty());
}

#[test]
fn authorize_review_receipt_path_and_sanitize_reviewer_note_boundaries() {
    let tmp = TempDir::new("auth-note");

    // 仅允许 user-assets 且不含 .novel 的路径
    let ok_path = tmp
        .path
        .join("user-assets")
        .join("skill_bundle")
        .join("demo")
        .join("1.0.0")
        .join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE);
    authorize_review_receipt_path(&ok_path).expect("user-assets path allowed");

    for denied in [
        tmp.path
            .join("user-assets")
            .join(".novel")
            .join("skill_bundle")
            .join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE),
        tmp.path.join("QM").join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE),
        tmp.path
            .join("canon")
            .join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE),
        tmp.path
            .join("arbitrary")
            .join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE),
    ] {
        let err = authorize_review_receipt_path(&denied).expect_err("denied path");
        assert!(err.contains("write denied"), "path={denied:?} err={err}");
    }

    // sanitize_reviewer_note 边界
    assert_eq!(sanitize_reviewer_note(None).expect("none"), None);
    assert_eq!(sanitize_reviewer_note(Some("")).expect("empty"), None);
    assert_eq!(sanitize_reviewer_note(Some("   ")).expect("spaces"), None);
    assert_eq!(
        sanitize_reviewer_note(Some("  human approved  ")).expect("trimmed"),
        Some("human approved".to_string())
    );
    let exact_unicode = "审".repeat(MAX_REVIEWER_NOTE_CHARS);
    assert_eq!(
        sanitize_reviewer_note(Some(&exact_unicode)).expect("exact unicode max"),
        Some(exact_unicode)
    );
    let too_long = "a".repeat(MAX_REVIEWER_NOTE_CHARS + 1);
    assert!(sanitize_reviewer_note(Some(&too_long))
        .expect_err("too long")
        .contains("exceeds max length"));
    for ctrl in ["line\nbreak", "has\0nul", "has\ttab"] {
        assert!(sanitize_reviewer_note(Some(ctrl))
            .expect_err("control char")
            .contains("control characters"));
    }
}

#[test]
fn list_installed_impl_and_mark_reviewed_impl_full_lifecycle() {
    let tmp = TempDir::new("lifecycle");
    let asset_root = tmp.path.join("user-assets");
    fs::create_dir_all(&asset_root).expect("mkdir user-assets");
    let asset_root_str = asset_root.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        // 1) skill_bundle/ 尚不存在 → 返回空列表
        assert!(list_installed_impl(&asset_root_str)
            .expect("empty before install")
            .is_empty());

        // 2) skill_bundle 为普通文件 → 报错
        let bundles_root = asset_root.join("skill_bundle");
        fs::write(&bundles_root, b"not-dir").expect("write file");
        assert!(list_installed_impl(&asset_root_str)
            .expect_err("skill_bundle is file")
            .contains("is not a directory"));
        fs::remove_file(&bundles_root).expect("rm file");

        // 3) 构造多包多状态场景（含顶层与次级杂散文件忽略、排序、已复核/未复核/坏收据/篡改包）
        fs::create_dir_all(&bundles_root).expect("mkdir bundles_root");
        fs::write(bundles_root.join("stray-top.txt"), b"ignore").expect("write");

        let b_zeta = bundles_root.join("zeta").join("1.0.0");
        write_valid_bundle(&b_zeta, "zeta", "1.0.0", &[("z1/SKILL.md", b"# Z1\n")]);
        fs::write(bundles_root.join("zeta").join("stray-mid.txt"), b"ignore").expect("write");

        let b_alpha_2 = bundles_root.join("alpha").join("2.0.0");
        write_valid_bundle(&b_alpha_2, "alpha", "2.0.0", &[("a2/SKILL.md", b"# A2\n")]);

        let b_alpha_1 = bundles_root.join("alpha").join("1.0.0");
        write_valid_bundle(&b_alpha_1, "alpha", "1.0.0", &[("a1/SKILL.md", b"# A1\n")]);
        // 写入损坏收据 → list_installed 回落 untrusted 但 integrity_ok=true
        fs::write(b_alpha_1.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE), b"{bad").expect("write");

        let b_broken = bundles_root.join("gamma").join("0.1.0");
        write_valid_bundle(&b_broken, "gamma", "0.1.0", &[("g1/SKILL.md", b"# G1\n")]);
        fs::write(
            b_broken.join("skills").join("g1").join("SKILL.md"),
            b"tampered!",
        )
        .expect("tamper");

        // 4) mark_reviewed_impl 拒绝路径：confirmed=false / 不存在目录 / 非目录 / 越界写权威 / 收据路径是目录
        let zeta_str = b_zeta.to_string_lossy().to_string();
        assert!(mark_reviewed_impl(&zeta_str, true, false, Some("ok"))
            .expect_err("unconfirmed")
            .contains("human confirmation"));
        assert!(mark_reviewed_impl(
            &bundles_root.join("missing").to_string_lossy(),
            true,
            true,
            None,
        )
        .expect_err("missing dir")
        .contains("does not exist"));

        let file_as_bundle = asset_root.join("file-bundle");
        fs::write(&file_as_bundle, b"x").expect("write");
        assert!(mark_reviewed_impl(&file_as_bundle.to_string_lossy(), true, true, None).is_err());

        let outside_asset = tmp.path.join("not-user-assets").join("demo").join("1.0.0");
        write_valid_bundle(&outside_asset, "demo", "1.0.0", &[("d/SKILL.md", b"# D\n")]);
        assert!(
            mark_reviewed_impl(&outside_asset.to_string_lossy(), true, true, None)
                .expect_err("outside user-assets denied")
                .contains("write denied")
        );

        let receipt_as_dir = b_alpha_2.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE);
        fs::create_dir(&receipt_as_dir).expect("mkdir receipt dir");
        assert!(
            mark_reviewed_impl(&b_alpha_2.to_string_lossy(), true, true, None)
                .expect_err("receipt path is dir")
                .contains("not a regular file")
        );
        fs::remove_dir(&receipt_as_dir).expect("rm receipt dir");

        // 5) mark_reviewed_impl 正常签发收据（带 note）
        let reviewed = mark_reviewed_impl(&zeta_str, true, true, Some("  Audited OK  "))
            .expect("mark reviewed");
        assert!(reviewed.ok);
        assert_eq!(reviewed.bundle_id, "zeta");
        assert_eq!(reviewed.bundle_version, "1.0.0");
        assert_eq!(reviewed.trust_level, SKILL_BUNDLE_TRUST_REVIEWED);
        assert!(reviewed.reviewed_at.is_some());

        // 6) list_installed_impl 核验排序与全部状态
        let listed = list_installed_impl(&asset_root_str).expect("list installed");
        let keys: Vec<(&str, &str)> = listed
            .iter()
            .map(|e| (e.id.as_str(), e.version.as_str()))
            .collect();
        assert_eq!(
            keys,
            vec![
                ("alpha", "1.0.0"),
                ("alpha", "2.0.0"),
                ("gamma", "0.1.0"),
                ("zeta", "1.0.0"),
            ]
        );
        // alpha 1.0.0: 完整但收据损坏 → untrusted
        assert!(listed[0].integrity_ok);
        assert_eq!(listed[0].trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);
        // alpha 2.0.0: 完整无收据 → untrusted
        assert!(listed[1].integrity_ok);
        assert_eq!(listed[1].trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);
        // gamma 0.1.0: 篡改 → integrity_ok=false, untrusted, fallback metadata
        assert!(!listed[2].integrity_ok);
        assert_eq!(listed[2].trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);
        assert_eq!(listed[2].name, "Bundle gamma");
        // zeta 1.0.0: 完整 + 合法收据 → reviewed + note
        assert!(listed[3].integrity_ok);
        assert_eq!(listed[3].trust_level, SKILL_BUNDLE_TRUST_REVIEWED);
        assert!(listed[3].reviewed_at.is_some());
        assert_eq!(listed[3].reviewer_note.as_deref(), Some("Audited OK"));

        // 7) 撤销收据（首次删除 + 二次幂等 NotFound）
        let revoked = mark_reviewed_impl(&zeta_str, false, true, None).expect("revoke");
        assert!(revoked.ok);
        assert_eq!(revoked.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);
        assert!(revoked.reviewed_at.is_none());
        assert!(!b_zeta.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE).exists());

        let revoked_again =
            mark_reviewed_impl(&zeta_str, false, true, None).expect("idempotent revoke");
        assert_eq!(revoked_again.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);

        // 8) revoke_review_receipt 错误分支：缺失 manifest / manifest 是目录 / 损坏 JSON / 非法 schema
        let no_m = bundles_root.join("rev-no-m").join("1.0.0");
        fs::create_dir_all(&no_m).expect("mkdir");
        assert!(
            mark_reviewed_impl(&no_m.to_string_lossy(), false, true, None)
                .expect_err("revoke missing manifest")
                .contains("missing or unreadable")
        );

        let dir_m = bundles_root.join("rev-dir-m").join("1.0.0");
        fs::create_dir_all(dir_m.join(SKILL_BUNDLE_MANIFEST_FILE)).expect("mkdir");
        assert!(
            mark_reviewed_impl(&dir_m.to_string_lossy(), false, true, None)
                .expect_err("revoke dir manifest")
                .contains("must be a regular non-symlink file")
        );

        let bad_m = bundles_root.join("rev-bad-m").join("1.0.0");
        fs::create_dir_all(&bad_m).expect("mkdir");
        fs::write(bad_m.join(SKILL_BUNDLE_MANIFEST_FILE), b"{bad").expect("write");
        assert!(
            mark_reviewed_impl(&bad_m.to_string_lossy(), false, true, None)
                .expect_err("revoke corrupt manifest")
                .contains("manifest parse failed")
        );
    });

    // 9) strict fs_scope 下拒绝未授权 temp 路径
    with_test_scope_override(true, None, || {
        assert!(list_installed_impl(&asset_root_str)
            .expect_err("strict scope list denied")
            .contains("FS_SCOPE_DENIED"));
        assert!(mark_reviewed_impl(&asset_root_str, true, true, None)
            .expect_err("strict scope mark_reviewed denied")
            .contains("FS_SCOPE_DENIED"));
    });
}

#[cfg(unix)]
#[test]
fn unix_symlink_rejections_cover_ancestors_bundle_tree_receipt_and_listing() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new("unix-symlinks");
    let real_dir = tmp.path.join("real-target");
    fs::create_dir_all(&real_dir).expect("mkdir");

    // 1) assert_no_symlink_in_path_ancestors 拒绝符号链接本体及子路径
    let link_dir = tmp.path.join("link-dir");
    symlink(&real_dir, &link_dir).expect("symlink dir");
    assert!(assert_no_symlink_in_path_ancestors(&link_dir)
        .expect_err("symlink dir rejected")
        .contains("symlink or reparse point rejected"));
    assert!(
        assert_no_symlink_in_path_ancestors(&link_dir.join("future"))
            .expect_err("child under symlink dir rejected")
            .contains("symlink or reparse point rejected")
    );

    // 2) collect_non_symlink_bundle_files 拒绝符号链接根与包内符号链接文件
    assert!(collect_non_symlink_bundle_files(&link_dir)
        .expect_err("symlink root rejected")
        .contains("symlink installed bundle directory rejected"));

    let b_inner_sym = tmp.path.join("inner-sym");
    write_valid_bundle(&b_inner_sym, "sym1", "1.0.0", &[("a/SKILL.md", b"# A\n")]);
    let outside_file = tmp.path.join("outside.md");
    fs::write(&outside_file, b"secret").expect("write");
    symlink(
        &outside_file,
        b_inner_sym.join("skills").join("a").join("link.md"),
    )
    .expect("symlink inner file");
    assert!(collect_non_symlink_bundle_files(&b_inner_sym)
        .expect_err("inner symlink rejected")
        .contains("symlink or reparse point rejected inside installed bundle"));

    // 3) read_verified_review_receipt 拒绝符号链接收据
    let b_sym_rec = tmp
        .path
        .join("user-assets")
        .join("skill_bundle")
        .join("symrec")
        .join("1.0.0");
    let (m, m_sha, ch) =
        write_valid_bundle(&b_sym_rec, "symrec", "1.0.0", &[("a/SKILL.md", b"# A\n")]);
    let real_receipt = tmp.path.join("real-receipt.json");
    fs::write(
        &real_receipt,
        serde_json::to_vec(&build_valid_receipt(&m, &m_sha, &ch, None)).expect("json"),
    )
    .expect("write");
    symlink(
        &real_receipt,
        b_sym_rec.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE),
    )
    .expect("symlink receipt");
    assert!(
        read_verified_review_receipt(&b_sym_rec, &m.id, &m.version, &ch, &m_sha)
            .expect_err("symlink receipt rejected")
            .contains("symlink review receipt rejected")
    );

    with_test_scope_override(false, None, || {
        // 4) mark_reviewed_impl 拒绝已存在的符号链接收据路径
        assert!(
            mark_reviewed_impl(&b_sym_rec.to_string_lossy(), true, true, None)
                .expect_err("mark_reviewed symlink receipt rejected")
                .contains("symlink review receipt path rejected")
        );

        // 5) list_installed_impl 拒绝 skill_bundle 符号链接根
        let sym_root_base = tmp.path.join("sym-list-base");
        fs::create_dir_all(&sym_root_base).expect("mkdir");
        symlink(&real_dir, sym_root_base.join("skill_bundle")).expect("symlink skill_bundle");
        assert!(list_installed_impl(&sym_root_base.to_string_lossy())
            .expect_err("symlink skill_bundle root")
            .contains("symlink rejected"));
    });
}

#[test]
fn evaluate_installed_signature_and_trusted_dirs_cover_all_statuses() {
    use base64::Engine as _;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let tmp = TempDir::new("sig-statuses");
    let asset_root = tmp.path.join("user-assets");
    let bundles_root = asset_root.join("skill_bundle");
    let bundle_dir = bundles_root.join("signed-demo").join("1.0.0");
    let (manifest, manifest_sha, _) = write_valid_bundle(
        &bundle_dir,
        "signed-demo",
        "1.0.0",
        &[("s/SKILL.md", b"# S\n")],
    );

    let empty_trust = tmp.path.join("empty-trust");
    fs::create_dir_all(&empty_trust).expect("mkdir empty trust");

    // 1) 无 signature.json -> unsigned
    let unsigned =
        evaluate_installed_signature(&bundle_dir, &manifest, &manifest_sha, &[&empty_trust]);
    assert!(!unsigned.publisher_verified);
    assert_eq!(unsigned.publisher_id, None);
    assert_eq!(unsigned.signature_status, "unsigned");

    // 2) signature.json 为目录 -> invalid
    let sig_path = bundle_dir.join(SKILL_BUNDLE_SIGNATURE_FILE);
    fs::create_dir(&sig_path).expect("mkdir sig dir");
    let dir_sig =
        evaluate_installed_signature(&bundle_dir, &manifest, &manifest_sha, &[&empty_trust]);
    assert!(!dir_sig.publisher_verified);
    assert_eq!(dir_sig.signature_status, "invalid");
    fs::remove_dir(&sig_path).expect("rm sig dir");

    // 3) 生成真实 Ed25519 密钥与有效签名
    let rng = ring::rand::SystemRandom::new();
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("keygen");
    let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("parse key");
    let pub_b64 = base64::engine::general_purpose::STANDARD.encode(key_pair.public_key().as_ref());
    let payload = super::super::skill_bundle_manifest::build_publisher_signing_message(
        &manifest,
        &manifest_sha,
    );
    let sig_b64 =
        base64::engine::general_purpose::STANDARD.encode(key_pair.sign(&payload).as_ref());
    let sig_json = serde_json::json!({
        "schema": super::super::skill_bundle_manifest::SKILL_BUNDLE_SIGNATURE_SCHEMA,
        "algorithm": "ed25519",
        "publisher_id": "pub-inst",
        "key_id": "k1",
        "public_key_base64": pub_b64,
        "signature_base64": sig_b64,
        "manifest_sha256": manifest_sha,
        "signed_at": "2026-12-20T00:00:00Z",
    });
    fs::write(
        &sig_path,
        serde_json::to_vec_pretty(&sig_json).expect("json"),
    )
    .expect("write sig");

    // 4) 空信任列表 -> verified_untrusted_key
    let untrusted =
        evaluate_installed_signature(&bundle_dir, &manifest, &manifest_sha, &[&empty_trust]);
    assert!(!untrusted.publisher_verified);
    assert_eq!(untrusted.publisher_id.as_deref(), Some("pub-inst"));
    assert_eq!(untrusted.signature_status, "verified_untrusted_key");

    // 5) 信任表损坏 -> invalid
    let bad_trust = tmp.path.join("bad-trust");
    fs::create_dir_all(&bad_trust).expect("mkdir bad trust");
    fs::write(
        bad_trust.join(super::super::skill_bundle_manifest::SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
        b"{not-json",
    )
    .expect("write bad trust");
    let bad_store =
        evaluate_installed_signature(&bundle_dir, &manifest, &manifest_sha, &[&bad_trust]);
    assert!(!bad_store.publisher_verified);
    assert_eq!(bad_store.signature_status, "invalid");

    // 6) 信任表标记 revoked -> revoked
    let revoked_trust = tmp.path.join("revoked-trust");
    fs::create_dir_all(&revoked_trust).expect("mkdir revoked trust");
    let revoked_json = serde_json::json!([{
        "publisher_id": "pub-inst",
        "key_id": "k1",
        "public_key_base64": pub_b64,
        "revoked": true,
    }]);
    fs::write(
        revoked_trust
            .join(super::super::skill_bundle_manifest::SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
        serde_json::to_vec_pretty(&revoked_json).expect("json"),
    )
    .expect("write revoked trust");
    let revoked =
        evaluate_installed_signature(&bundle_dir, &manifest, &manifest_sha, &[&revoked_trust]);
    assert!(!revoked.publisher_verified);
    assert_eq!(revoked.signature_status, "revoked");

    // 7) 有效受信任键经 extra_trusted_dirs 传入 list_installed_impl_with_trusted_dirs -> verified_trusted
    let good_trust = tmp.path.join("good-trust");
    fs::create_dir_all(&good_trust).expect("mkdir good trust");
    let good_json = serde_json::json!([{
        "publisher_id": "pub-inst",
        "key_id": "k1",
        "public_key_base64": pub_b64,
    }]);
    fs::write(
        good_trust.join(super::super::skill_bundle_manifest::SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
        serde_json::to_vec_pretty(&good_json).expect("json"),
    )
    .expect("write good trust");

    with_test_scope_override(false, None, || {
        let entries = list_installed_impl_with_trusted_dirs(
            &asset_root.to_string_lossy(),
            &[good_trust.as_path()],
        )
        .expect("list with extra trusted dir");
        assert_eq!(entries.len(), 1);
        assert!(entries[0].integrity_ok);
        assert!(entries[0].publisher_verified);
        assert_eq!(entries[0].publisher_id.as_deref(), Some("pub-inst"));
        assert_eq!(entries[0].signature_status, "verified_trusted");
    });

    // 8) signature.json 内容损坏 -> invalid
    fs::write(&sig_path, b"{corrupt-sig").expect("write corrupt sig");
    let corrupt =
        evaluate_installed_signature(&bundle_dir, &manifest, &manifest_sha, &[&good_trust]);
    assert!(!corrupt.publisher_verified);
    assert_eq!(corrupt.signature_status, "invalid");
}

#[cfg(unix)]
#[test]
fn unix_enotdir_and_symlink_signature_rejections() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new("unix-enotdir");
    let plain_file = tmp.path.join("plain-file");
    fs::write(&plain_file, b"not-a-dir").expect("write plain file");

    // 1) read_verified_review_receipt 在 regular_file/child 上触发 ENOTDIR
    let err_receipt = read_verified_review_receipt(&plain_file, "id", "1.0.0", "h", "s")
        .expect_err("ENOTDIR must fail closed");
    assert!(
        err_receipt.contains("failed to inspect review receipt"),
        "{err_receipt}"
    );

    // 2) evaluate_installed_signature 拒绝符号链接 signature.json
    let bundle_dir = tmp.path.join("sym-sig-bundle");
    let (manifest, manifest_sha, _) =
        write_valid_bundle(&bundle_dir, "sym-sig", "1.0.0", &[("s/SKILL.md", b"# S\n")]);
    let target_sig = tmp.path.join("target-sig.json");
    fs::write(&target_sig, b"{}").expect("write target sig");
    symlink(&target_sig, bundle_dir.join(SKILL_BUNDLE_SIGNATURE_FILE)).expect("symlink sig");
    let sig_outcome =
        evaluate_installed_signature(&bundle_dir, &manifest, &manifest_sha, &[tmp.path.as_path()]);
    assert!(!sig_outcome.publisher_verified);
    assert_eq!(sig_outcome.signature_status, "invalid");

    // 3) list_installed_impl 在普通文件父路径下拒绝
    with_test_scope_override(false, None, || {
        assert!(list_installed_impl(&plain_file.to_string_lossy()).is_err());
    });
}
