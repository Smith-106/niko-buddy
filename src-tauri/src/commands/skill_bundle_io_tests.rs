use super::*;
use std::path::PathBuf;

struct TempDirGuard {
    path: PathBuf,
    junctions: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w30-sbio-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self {
            path,
            junctions: Vec::new(),
        }
    }

    #[cfg(any(windows, unix))]
    fn register_junction(&mut self, link: PathBuf) {
        self.junctions.push(link);
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        for link in self.junctions.drain(..).rev() {
            #[cfg(windows)]
            let _ = fs::remove_dir(&link);
            #[cfg(not(windows))]
            let _ = fs::remove_file(&link);
        }
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[cfg(any(windows, unix))]
fn create_dir_junction(target: &Path, link: &Path) -> bool {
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

fn write_zip_entries(
    dest: &Path,
    entries: &[(&str, &[u8])],
    dirs: &[&str],
    method: zip::CompressionMethod,
) {
    let file = fs::File::create(dest).expect("create zip");
    let mut writer = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default().compression_method(method);
    for dir in dirs {
        writer.add_directory(*dir, opts).expect("add dir");
    }
    for (name, bytes) in entries {
        writer.start_file(*name, opts).expect("start file");
        writer.write_all(bytes).expect("write bytes");
    }
    writer.finish().expect("finish zip");
}

fn sample_manifest(
    id: &str,
    version: &str,
    content_hash: String,
    files: Vec<BundleFileRef>,
    trust_level: &str,
    min_nb_version: &str,
) -> SkillBundleManifest {
    SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: id.to_string(),
        name: format!("Skill {id}"),
        version: version.to_string(),
        content_hash,
        source: "unit-test".to_string(),
        trust_level: trust_level.to_string(),
        min_nb_version: min_nb_version.to_string(),
        deps: Vec::new(),
        allowlist: SkillBundleAllowlist {
            readable_state: vec!["outline".to_string()],
            writable_artifacts: vec!["drafts/out.md".to_string()],
        },
        files,
    }
}

#[test]
fn read_bundle_entries_rejects_invalid_and_corrupt_archives() {
    let tmp = TempDirGuard::new("read-err");

    let missing_err = read_bundle_entries(&tmp.path.join("missing.zip")).unwrap_err();
    assert!(missing_err.contains("open"));

    let not_zip = tmp.path.join("not.zip");
    fs::write(&not_zip, b"plain text not a zip").unwrap();
    let bad_zip_err = read_bundle_entries(&not_zip).unwrap_err();
    assert!(bad_zip_err.contains("not a readable zip archive"));

    // 超过 MAX_ENTRIES (512)
    let too_many = tmp.path.join("many.zip");
    {
        let file = fs::File::create(&too_many).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for i in 0..=(MAX_ENTRIES as usize) {
            writer
                .start_file(format!("skills/demo/f{i}.md"), opts)
                .unwrap();
        }
        writer.finish().unwrap();
    }
    let count_err = read_bundle_entries(&too_many).unwrap_err();
    assert!(count_err.contains("MAX_ENTRIES"));

    // 跳过目录条目并正常读取允许扩展名
    let ok_zip = tmp.path.join("with-dir.zip");
    write_zip_entries(
        &ok_zip,
        &[("skills/demo/note.md", b"# hi")],
        &["skills/", "skills/demo/"],
        zip::CompressionMethod::Stored,
    );
    let (entries, total) = read_bundle_entries(&ok_zip).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(total, 4);
    assert!(manifest_bytes(&entries).is_none());

    // 路径穿越条目
    let trav = tmp.path.join("trav.zip");
    write_zip_entries(
        &trav,
        &[("../evil.md", b"x")],
        &[],
        zip::CompressionMethod::Stored,
    );
    assert!(read_bundle_entries(&trav).is_err());

    // 伪造复核收据（大小写不敏感）
    let receipt = tmp.path.join("receipt.zip");
    write_zip_entries(
        &receipt,
        &[("skills/demo/.NB-REVIEW-RECEIPT.JSON", b"{}")],
        &[],
        zip::CompressionMethod::Stored,
    );
    let receipt_err = read_bundle_entries(&receipt).unwrap_err();
    assert!(receipt_err.contains("forged review receipt"));

    // 可执行扩展名
    let exec = tmp.path.join("exec.zip");
    write_zip_entries(
        &exec,
        &[("skills/demo/run.ps1", b"echo hi")],
        &[],
        zip::CompressionMethod::Stored,
    );
    let exec_err = read_bundle_entries(&exec).unwrap_err();
    assert!(exec_err.contains("executable entry rejected"));

    // 白名单外非可执行扩展名
    let disallow = tmp.path.join("disallow.zip");
    write_zip_entries(
        &disallow,
        &[("skills/demo/blob.dat", b"123")],
        &[],
        zip::CompressionMethod::Stored,
    );
    let disallow_err = read_bundle_entries(&disallow).unwrap_err();
    assert!(disallow_err.contains("extension allowlist"));

    // 重复中央目录条目名（当前 zip crate 的 IndexMap 解析会折叠重复项，仅保留后者；若未来不再折叠则由 duplicate zip entry 拦截）
    let dup = tmp.path.join("dup.zip");
    write_zip_entries(
        &dup,
        &[("skills/demo/a.md", b"1"), ("skills/demo/b.md", b"2")],
        &[],
        zip::CompressionMethod::Stored,
    );
    let mut dup_raw = fs::read(&dup).unwrap();
    let needle = b"skills/demo/b.md";
    let repl = b"skills/demo/a.md";
    let mut patched = 0usize;
    let mut idx = 0usize;
    while idx + needle.len() <= dup_raw.len() {
        if &dup_raw[idx..idx + needle.len()] == needle {
            dup_raw[idx..idx + needle.len()].copy_from_slice(repl);
            patched += 1;
            idx += needle.len();
        } else {
            idx += 1;
        }
    }
    assert_eq!(patched, 2, "expected local header + central dir match");
    fs::write(&dup, &dup_raw).unwrap();
    match read_bundle_entries(&dup) {
        Err(dup_err) => assert!(dup_err.contains("duplicate zip entry"), "got: {dup_err}"),
        Ok((entries, total)) => {
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].0, "skills/demo/a.md");
            assert_eq!(entries[0].1, b"2");
            assert_eq!(total, 1);
        }
    }

    // 损坏的 deflate 压缩载荷触发 read_to_end 错误
    let corrupt = tmp.path.join("corrupt.zip");
    let payload = "alpha beta gamma delta 0123456789\n".repeat(16);
    write_zip_entries(
        &corrupt,
        &[("skills/demo/big.md", payload.as_bytes())],
        &[],
        zip::CompressionMethod::Deflated,
    );
    let mut raw = fs::read(&corrupt).unwrap();
    assert_eq!(&raw[0..4], b"PK\x03\x04");
    let comp_size = u32::from_le_bytes([raw[18], raw[19], raw[20], raw[21]]) as usize;
    let name_len = u16::from_le_bytes([raw[26], raw[27]]) as usize;
    let extra_len = u16::from_le_bytes([raw[28], raw[29]]) as usize;
    let data_start = 30 + name_len + extra_len;
    assert!(comp_size >= 4);
    for b in &mut raw[data_start..data_start + 4] {
        *b ^= 0xFF;
    }
    fs::write(&corrupt, &raw).unwrap();
    let corrupt_err = read_bundle_entries(&corrupt).unwrap_err();
    assert!(corrupt_err.contains("read entry skills/demo/big.md failed"));
}

#[test]
fn write_entries_and_misc_helpers_cover_success_and_error_paths() {
    let tmp = TempDirGuard::new("helpers");

    // unique_suffix 连续调用唯一
    let s1 = unique_suffix();
    let s2 = unique_suffix();
    assert_ne!(s1, s2);

    // remove_quietly 兼容存在与不存在目录
    let removable = tmp.path.join("to-remove");
    fs::create_dir_all(&removable).unwrap();
    fs::write(removable.join("a.txt"), b"ok").unwrap();
    remove_quietly(&removable);
    assert!(!removable.exists());
    remove_quietly(&removable);

    // write_entries_to: staging 被普通文件阻挡
    let blocker = tmp.path.join("blocker");
    fs::write(&blocker, b"file").unwrap();
    let err1 = write_entries_to(&[], &blocker).unwrap_err();
    assert!(err1.contains("create staging failed"));

    // write_entries_to: 条目父路径被普通文件阻挡
    let st1 = tmp.path.join("st1");
    fs::create_dir_all(&st1).unwrap();
    fs::write(st1.join("skills"), b"not-dir").unwrap();
    let err2 = write_entries_to(&[("skills/a.md".to_string(), b"x".to_vec())], &st1).unwrap_err();
    assert!(err2.contains("create"));

    // write_entries_to: 目标路径是已有目录
    let st2 = tmp.path.join("st2");
    fs::create_dir_all(st2.join("skills/a.md")).unwrap();
    let err3 = write_entries_to(&[("skills/a.md".to_string(), b"x".to_vec())], &st2).unwrap_err();
    assert!(err3.contains("write"));

    // write_entries_to: 正常写入并按字典序返回
    let st3 = tmp.path.join("st3");
    let entries = vec![
        ("skills/demo/z.md".to_string(), b"z".to_vec()),
        (SKILL_BUNDLE_MANIFEST_FILE.to_string(), b"{}".to_vec()),
        ("skills/demo/a.md".to_string(), b"a".to_vec()),
    ];
    assert_eq!(manifest_bytes(&entries), Some(&b"{}".to_vec()));
    let written = write_entries_to(&entries, &st3).unwrap();
    assert_eq!(
        written,
        vec!["manifest.json", "skills/demo/a.md", "skills/demo/z.md"]
    );

    // entries_on_disk 正常与不存在目录错误
    let mut listed = entries_on_disk(&st3).unwrap();
    listed.sort();
    assert_eq!(listed, written);
    let walk_err = entries_on_disk(&tmp.path.join("nonexistent")).unwrap_err();
    assert!(walk_err.contains("walk failed"));
}

#[test]
fn stage_skill_directory_and_zip_writer_cover_validation_and_limits() {
    #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
    let mut tmp = TempDirGuard::new("stage");
    let src = tmp.path.join("src");
    let staging = tmp.path.join("staging");
    fs::create_dir_all(&src).unwrap();

    let mut files = Vec::new();
    let mut total = 0u64;

    let bad_id =
        stage_skill_directory("../bad", &src, &staging, &mut files, &mut total).unwrap_err();
    assert!(bad_id.contains("invalid skill id"));

    let missing =
        stage_skill_directory("absent", &src, &staging, &mut files, &mut total).unwrap_err();
    assert!(missing.contains("skill not found"));

    // 可执行文件拒绝
    let exec_dir = src.join("has-exec");
    fs::create_dir_all(&exec_dir).unwrap();
    fs::write(exec_dir.join("run.sh"), b"#!/bin/sh").unwrap();
    let exec_err =
        stage_skill_directory("has-exec", &src, &staging, &mut files, &mut total).unwrap_err();
    assert!(exec_err.contains("executable entry cannot be exported"));

    // 白名单外非可执行扩展名拒绝
    let bad_ext_dir = src.join("bad-ext");
    fs::create_dir_all(&bad_ext_dir).unwrap();
    fs::write(bad_ext_dir.join("data.dat"), b"00").unwrap();
    let ext_err =
        stage_skill_directory("bad-ext", &src, &staging, &mut files, &mut total).unwrap_err();
    assert!(ext_err.contains("extension allowlist"));

    // MAX_BYTES 溢出（不分配大内存）
    let ok_dir = src.join("demo");
    fs::create_dir_all(&ok_dir).unwrap();
    fs::write(ok_dir.join("SKILL.md"), b"# demo").unwrap();
    let mut saturated = MAX_BYTES;
    let max_err =
        stage_skill_directory("demo", &src, &staging, &mut files, &mut saturated).unwrap_err();
    assert!(max_err.contains("MAX_BYTES"));

    // staging 被普通文件阻挡
    let file_staging = tmp.path.join("file-staging");
    fs::write(&file_staging, b"nope").unwrap();
    let st_err =
        stage_skill_directory("demo", &src, &file_staging, &mut files, &mut total).unwrap_err();
    assert!(st_err.contains("create staging dir failed"));

    // Windows junction / Unix symlink：顶层拒绝 + 嵌套跳过
    #[cfg(any(windows, unix))]
    {
        let target = tmp.path.join("ext-target");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("secret.md"), b"secret").unwrap();
        let top_link = src.join("linked-skill");
        if create_dir_junction(&target, &top_link) {
            tmp.register_junction(top_link);
            let link_err =
                stage_skill_directory("linked-skill", &src, &staging, &mut files, &mut total)
                    .unwrap_err();
            assert!(link_err.contains("symlink skill directory rejected"));
        }
        let nested_link = ok_dir.join("sub-link");
        if create_dir_junction(&target, &nested_link) {
            tmp.register_junction(nested_link);
            let mut nested_files = Vec::new();
            let mut nested_total = 0u64;
            stage_skill_directory("demo", &src, &staging, &mut nested_files, &mut nested_total)
                .unwrap();
            assert_eq!(nested_files.len(), 1);
            assert_eq!(nested_files[0].path, "skills/demo/SKILL.md");
        }
    }

    // write_bundle_zip_and_sidecar 错误分支
    let zip_staging = tmp.path.join("zstage");
    fs::create_dir_all(&zip_staging).unwrap();
    fs::write(zip_staging.join("manifest.json"), b"{}").unwrap();
    let parent_file = tmp.path.join("pfile");
    fs::write(&parent_file, b"x").unwrap();
    let p_err = write_bundle_zip_and_sidecar(&zip_staging, &parent_file.join("out.zip"), b"{}")
        .unwrap_err();
    assert!(
        p_err.contains("create destination dir failed")
            || p_err.contains("failed to inspect destination bundle"),
        "unexpected error when parent path is file: {p_err}"
    );

    let dest_is_dir = tmp.path.join("dest-dir");
    fs::create_dir_all(&dest_is_dir).unwrap();
    let c_err = write_bundle_zip_and_sidecar(&zip_staging, &dest_is_dir, b"{}").unwrap_err();
    assert!(
        c_err.contains("commit") || c_err.contains("create"),
        "unexpected error when destination is directory: {c_err}"
    );
}

#[test]
fn export_verify_and_import_cover_error_and_success_paths() {
    let tmp = TempDirGuard::new("flow");
    crate::fs_scope::with_test_scope_override(false, None, || {
        // export_impl 错误分支
        let not_a_dir = tmp.path.join("single.txt");
        fs::write(&not_a_dir, b"x").unwrap();
        let err_dir =
            export_impl(&["demo".to_string()], &not_a_dir, &tmp.path.join("out.zip")).unwrap_err();
        assert!(err_dir.contains("not a directory"));

        let src = tmp.path.join("skills-src");
        fs::create_dir_all(src.join("demo")).unwrap();
        fs::write(src.join("demo/SKILL.md"), b"# Demo Skill\n").unwrap();
        let err_empty = export_impl(
            &["  ".to_string(), "".to_string()],
            &src,
            &tmp.path.join("out.zip"),
        )
        .unwrap_err();
        assert!(err_empty.contains("must not be empty"));

        // 去重与空白裁剪导出
        let exported_zip = tmp.path.join("exported.zip");
        let exp = export_impl(
            &[" demo ".to_string(), "demo".to_string()],
            &src,
            &exported_zip,
        )
        .unwrap();
        assert_eq!(exp.id, "demo");
        assert_eq!(exp.file_count, 1);

        // verify_impl: 缺少 manifest
        let no_manifest = tmp.path.join("no-manifest.zip");
        write_zip_entries(
            &no_manifest,
            &[("skills/demo/a.md", b"hi")],
            &[],
            zip::CompressionMethod::Stored,
        );
        assert!(verify_impl(&no_manifest).unwrap_err().contains("missing"));
        assert!(import_impl(&no_manifest, &tmp.path.join("inst"), true)
            .unwrap_err()
            .contains("missing"));

        // verify_impl / import_impl: 非法 JSON manifest
        let bad_json = tmp.path.join("bad-json.zip");
        write_zip_entries(
            &bad_json,
            &[(SKILL_BUNDLE_MANIFEST_FILE, b"{broken")],
            &[],
            zip::CompressionMethod::Stored,
        );
        assert!(verify_impl(&bad_json)
            .unwrap_err()
            .contains("manifest parse failed"));
        assert!(import_impl(&bad_json, &tmp.path.join("inst"), true)
            .unwrap_err()
            .contains("manifest parse failed"));

        // verify_impl: 综合 rejected（无效 schema + 过高版本 + 未声明条目 + 缺少 skills/ + 缺少文件 + 缺少 sidecar）
        let mut invalid_m = sample_manifest(
            "demo",
            "1.0.0",
            "a".repeat(64),
            vec![BundleFileRef {
                path: "skills/demo/missing.md".to_string(),
                hash: "b".repeat(64),
                size: 5,
            }],
            SKILL_BUNDLE_TRUST_UNTRUSTED,
            "99.99.99",
        );
        invalid_m.schema = "bad/0".to_string();
        let invalid_bytes = serde_json::to_vec(&invalid_m).unwrap();
        let combo_zip = tmp.path.join("combo.zip");
        write_zip_entries(
            &combo_zip,
            &[
                (SKILL_BUNDLE_MANIFEST_FILE, &invalid_bytes),
                ("extra.md", b"undeclared"),
            ],
            &[],
            zip::CompressionMethod::Stored,
        );
        let combo_res = verify_impl(&combo_zip).unwrap();
        assert!(!combo_res.ok);
        assert!(combo_res
            .rejected
            .iter()
            .any(|r| r.contains("unsupported schema")));
        assert!(combo_res.rejected.iter().any(|r| r.contains("99.99.99")));
        assert!(combo_res.rejected.iter().any(|r| r.contains("undeclared")));
        assert!(combo_res
            .rejected
            .iter()
            .any(|r| r.contains("skills/ missing")));
        assert!(combo_res
            .rejected
            .iter()
            .any(|r| r.contains("sidecar missing")));
        assert!(combo_res.mismatched.iter().any(|m| m.contains("(missing)")));

        // 构造真实 skills_root 以算出 verify_impl 期望的 content_hash
        let content_bytes = b"# Real Skill Content\n";
        let hash_stage = tmp.path.join("hash-stage");
        fs::create_dir_all(hash_stage.join("demo")).unwrap();
        fs::write(hash_stage.join("demo/SKILL.md"), content_bytes).unwrap();
        let real_digest = archive::build_manifest(&hash_stage).unwrap().content_digest;
        let file_hash = archive::block_hash(content_bytes);

        // verify_impl: content_hash 错配 + 文件 size 错配 + sidecar 错配
        let mismatch_m = sample_manifest(
            "demo",
            "1.0.0",
            "0".repeat(64),
            vec![BundleFileRef {
                path: "skills/demo/SKILL.md".to_string(),
                hash: file_hash.clone(),
                size: content_bytes.len() as u64 + 9,
            }],
            SKILL_BUNDLE_TRUST_UNTRUSTED,
            "0.0.1",
        );
        let mismatch_bytes = serde_json::to_vec(&mismatch_m).unwrap();
        let mismatch_zip = tmp.path.join("mismatch.zip");
        write_zip_entries(
            &mismatch_zip,
            &[
                (SKILL_BUNDLE_MANIFEST_FILE, &mismatch_bytes),
                ("skills/demo/SKILL.md", content_bytes),
            ],
            &[],
            zip::CompressionMethod::Stored,
        );
        write_checksum_sidecar(&mismatch_zip, &"f".repeat(64)).unwrap();
        let mm_res = verify_impl(&mismatch_zip).unwrap();
        assert!(!mm_res.ok);
        assert!(mm_res.mismatched.iter().any(|m| m.contains("content_hash")));
        assert!(mm_res
            .mismatched
            .iter()
            .any(|m| m == "skills/demo/SKILL.md"));
        assert!(mm_res
            .rejected
            .iter()
            .any(|r| r.contains("sidecar mismatch")));

        // authorize_import_destination: QM 拒绝 + RequireGate 未确认拒绝 + 确认放行
        let dest_root = tmp.path.join("user-assets");
        fs::create_dir_all(&dest_root).unwrap();
        let qm_err = authorize_import_destination(&dest_root, &dest_root.join("QM/chapters"), true)
            .unwrap_err();
        assert!(qm_err.contains("write denied"));
        let valid_install = dest_root.join("skill_bundle/demo/1.0.0");
        let gate_err = authorize_import_destination(&dest_root, &valid_install, false).unwrap_err();
        assert!(gate_err.contains("user confirmation required"));
        authorize_import_destination(&dest_root, &valid_install, true).unwrap();

        // verify_staged_bundle_and_sidecar 全分支
        let st = tmp.path.join("staged-check");
        fs::create_dir_all(&st).unwrap();
        let dummy_bundle = tmp.path.join("dummy.zip");
        fs::write(&dummy_bundle, b"x").unwrap();
        let base_m = sample_manifest(
            "demo",
            "1.0.0",
            real_digest.clone(),
            vec![BundleFileRef {
                path: "skills/demo/SKILL.md".to_string(),
                hash: file_hash.clone(),
                size: content_bytes.len() as u64,
            }],
            "trusted",
            "0.0.1",
        );
        let base_raw = serde_json::to_vec(&base_m).unwrap();
        assert!(
            verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &base_m, &base_raw)
                .unwrap_err()
                .contains("skills/ missing")
        );
        fs::create_dir_all(st.join("skills/demo")).unwrap();
        fs::write(st.join("skills/demo/SKILL.md"), b"tampered").unwrap();
        assert!(
            verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &base_m, &base_raw)
                .unwrap_err()
                .contains("content_hash mismatch")
        );
        fs::write(st.join("skills/demo/SKILL.md"), content_bytes).unwrap();
        let mut missing_file_m = base_m.clone();
        missing_file_m.files.push(BundleFileRef {
            path: "skills/demo/ghost.md".to_string(),
            hash: file_hash.clone(),
            size: 1,
        });
        assert!(
            verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &missing_file_m, &base_raw)
                .unwrap_err()
                .contains("manifest file missing on disk")
        );
        let mut wrong_size_m = base_m.clone();
        wrong_size_m.files[0].size += 1;
        assert!(
            verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &wrong_size_m, &base_raw)
                .unwrap_err()
                .contains("per-file hash mismatch")
        );
        assert!(
            verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &base_m, &base_raw)
                .unwrap_err()
                .contains("sidecar missing")
        );
        write_checksum_sidecar(&dummy_bundle, &"0".repeat(64)).unwrap();
        assert!(
            verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &base_m, &base_raw)
                .unwrap_err()
                .contains("sidecar mismatch")
        );
        let good_sha = manifest_sha256_of(&base_raw);
        write_checksum_sidecar(&dummy_bundle, &good_sha).unwrap();
        assert_eq!(
            verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &base_m, &base_raw).unwrap(),
            good_sha
        );

        // import_impl: 版本过高 / 未声明条目 / staging 失败回滚 / 声明 trusted 降级盖章 / 重复安装拒绝
        let mut high_ver = base_m.clone();
        high_ver.min_nb_version = "99.0.0".to_string();
        let hv_bytes = serde_json::to_vec(&high_ver).unwrap();
        let hv_zip = tmp.path.join("hv.zip");
        write_zip_entries(
            &hv_zip,
            &[
                (SKILL_BUNDLE_MANIFEST_FILE, &hv_bytes),
                ("skills/demo/SKILL.md", content_bytes),
            ],
            &[],
            zip::CompressionMethod::Stored,
        );
        assert!(import_impl(&hv_zip, &dest_root, true)
            .unwrap_err()
            .contains("99.0.0"));

        let undecl_zip = tmp.path.join("undecl.zip");
        write_zip_entries(
            &undecl_zip,
            &[
                (SKILL_BUNDLE_MANIFEST_FILE, &base_raw),
                ("skills/demo/SKILL.md", content_bytes),
                ("skills/demo/extra.md", b"x"),
            ],
            &[],
            zip::CompressionMethod::Stored,
        );
        assert!(import_impl(&undecl_zip, &dest_root, true)
            .unwrap_err()
            .contains("undeclared archive entry"));

        let valid_zip = tmp.path.join("valid.zip");
        write_zip_entries(
            &valid_zip,
            &[
                (SKILL_BUNDLE_MANIFEST_FILE, &base_raw),
                ("skills/demo/SKILL.md", content_bytes),
            ],
            &[],
            zip::CompressionMethod::Stored,
        );
        // 无 sidecar 触发 staging 失败并清理 .staging-*
        assert!(import_impl(&valid_zip, &dest_root, true)
            .unwrap_err()
            .contains("sidecar missing"));
        let mut leftover_staging = false;
        for entry in fs::read_dir(&dest_root).unwrap().flatten() {
            if entry.file_name().to_string_lossy().starts_with(".staging-") {
                leftover_staging = true;
                break;
            }
        }
        assert!(!leftover_staging);

        // 补齐 sidecar 后校验通过 & 成功导入并盖章为 untrusted
        write_checksum_sidecar(&valid_zip, &good_sha).unwrap();
        let ok_verify = verify_impl(&valid_zip).unwrap();
        assert!(ok_verify.ok);
        assert_eq!(ok_verify.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);

        let imported = import_impl(&valid_zip, &dest_root, true).unwrap();
        assert!(imported.ok);
        assert_eq!(imported.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);
        assert!(imported
            .warnings
            .iter()
            .any(|w| w.contains("bundle claimed trust_level=trusted")));

        // 重复导入被拒
        let dup_install = import_impl(&valid_zip, &dest_root, true).unwrap_err();
        assert!(dup_install.contains("already installed"));
    });
}

#[test]
fn def_w2_024_verify_and_import_reject_malformed_min_nb_version() {
    let tmp = TempDirGuard::new("def-w2-024");
    let dest_root = tmp.path.join("assets");
    fs::create_dir_all(&dest_root).unwrap();

    let src_dir = tmp.path.join("src");
    fs::create_dir_all(src_dir.join("skills/demo")).unwrap();
    let content_bytes = b"# demo\n";
    fs::write(src_dir.join("skills/demo/SKILL.md"), content_bytes).unwrap();
    let actual = archive::build_manifest(&src_dir.join("skills")).unwrap();

    crate::fs_scope::with_test_scope_override(false, None, || {
        for malformed in [
            "v9.0.0",
            ">=9.0.0",
            " 9.0.0",
            "99999999999999999999999999.0.0",
        ] {
            let manifest = sample_manifest(
                "demo-bad-ver",
                "1.0.0",
                actual.content_digest.clone(),
                vec![BundleFileRef {
                    path: "skills/demo/SKILL.md".into(),
                    hash: manifest_sha256_of(content_bytes),
                    size: content_bytes.len() as u64,
                }],
                SKILL_BUNDLE_TRUST_UNTRUSTED,
                malformed,
            );
            let manifest_raw = serde_json::to_vec(&manifest).unwrap();
            let bundle = tmp
                .path
                .join(format!("bad-{}.nbskill.zip", unique_suffix()));
            write_zip_entries(
                &bundle,
                &[
                    (SKILL_BUNDLE_MANIFEST_FILE, &manifest_raw),
                    ("skills/demo/SKILL.md", content_bytes),
                ],
                &[],
                zip::CompressionMethod::Stored,
            );
            write_checksum_sidecar(&bundle, &manifest_sha256_of(&manifest_raw)).unwrap();

            let verify = verify_impl(&bundle).expect("verify returns structured result");
            assert!(
                !verify.ok,
                "malformed min_nb_version '{malformed}' must not verify as ok"
            );
            assert!(
                verify.rejected.iter().any(|r| r.contains("semver")),
                "expected semver rejection for '{malformed}', got: {:?}",
                verify.rejected
            );
            let import_err = import_impl(&bundle, &dest_root, true)
                .expect_err("malformed min_nb_version must be rejected on import");
            assert!(
                import_err.contains("semver"),
                "expected semver error for '{malformed}', got: {import_err}"
            );
        }
    });
}

#[test]
fn d9_2_signed_bundle_ignores_bundle_dir_trust_spoof_and_passes_installed_listing() {
    use base64::Engine as _;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let tmp = TempDirGuard::new("d9-2-signed-bundle");
    let download_dir = tmp.path.join("downloads");
    let dest_root = tmp.path.join("user-assets");
    let src_dir = tmp.path.join("src");
    fs::create_dir_all(&download_dir).unwrap();
    fs::create_dir_all(&dest_root).unwrap();
    fs::create_dir_all(src_dir.join("skills/signed-demo")).unwrap();

    let content_bytes = b"# Signed Demo Skill\n";
    fs::write(src_dir.join("skills/signed-demo/SKILL.md"), content_bytes).unwrap();
    let actual = archive::build_manifest(&src_dir.join("skills")).unwrap();
    let manifest = sample_manifest(
        "signed-demo",
        "1.0.0",
        actual.content_digest.clone(),
        vec![BundleFileRef {
            path: "skills/signed-demo/SKILL.md".into(),
            hash: manifest_sha256_of(content_bytes),
            size: content_bytes.len() as u64,
        }],
        SKILL_BUNDLE_TRUST_UNTRUSTED,
        "1.0.0",
    );
    let manifest_raw = serde_json::to_vec_pretty(&manifest).unwrap();
    let manifest_sha = manifest_sha256_of(&manifest_raw);

    let rng = ring::rand::SystemRandom::new();
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
    let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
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
        "publisher_id": "pub-demo",
        "key_id": "k1",
        "public_key_base64": pub_b64,
        "signature_base64": sig_b64,
        "manifest_sha256": manifest_sha,
        "signed_at": "2026-12-18T00:00:00Z",
    });
    let sig_raw = serde_json::to_vec_pretty(&sig_json).unwrap();

    let bundle = download_dir.join("signed-demo.nbskill.zip");
    write_zip_entries(
        &bundle,
        &[
            (SKILL_BUNDLE_MANIFEST_FILE, &manifest_raw),
            (SKILL_BUNDLE_SIGNATURE_FILE, &sig_raw),
            ("skills/signed-demo/SKILL.md", content_bytes),
        ],
        &[],
        zip::CompressionMethod::Stored,
    );
    write_checksum_sidecar(&bundle, &manifest_sha).unwrap();

    // Attacker drops a forged trusted-publishers.json next to the downloaded zip.
    let forged_trust = serde_json::json!([{
        "publisher_id": "pub-demo",
        "key_id": "k1",
        "public_key_base64": pub_b64,
    }]);
    fs::write(
        download_dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
        serde_json::to_vec_pretty(&forged_trust).unwrap(),
    )
    .unwrap();

    crate::fs_scope::with_test_scope_override(false, None, || {
        // 1. Verify must NOT trust the forged registry in download_dir.
        let verified = verify_impl(&bundle).unwrap();
        assert!(verified.ok);
        assert!(!verified.publisher_verified);
        assert_eq!(verified.signature_status, "verified_untrusted_key");

        // 2. Import without dest_root trust store must NOT trust download_dir registry.
        let imported_untrusted = import_impl(&bundle, &dest_root, true).unwrap();
        assert!(imported_untrusted.ok);
        assert!(!imported_untrusted.publisher_verified);
        assert_eq!(
            imported_untrusted.signature_status,
            "verified_untrusted_key"
        );
        assert_eq!(imported_untrusted.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);

        // 3. Installed listing must accept signature.json cleanly (integrity_ok = true).
        let listed =
            super::super::skill_bundle_installed::list_installed_impl(dest_root.to_str().unwrap())
                .unwrap();
        assert_eq!(listed.len(), 1);
        assert!(
            listed[0].integrity_ok,
            "signed installed bundle must pass integrity check: {:?}",
            listed[0]
        );

        // 4. Host-controlled dest_root trust store DOES mark publisher_verified = true.
        let dest_root_trusted = tmp.path.join("trusted-host").join("user-assets");
        fs::create_dir_all(&dest_root_trusted).unwrap();
        fs::write(
            dest_root_trusted.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
            serde_json::to_vec_pretty(&forged_trust).unwrap(),
        )
        .unwrap();
        let imported_trusted = import_impl(&bundle, &dest_root_trusted, true).unwrap();
        assert!(imported_trusted.ok);
        assert!(imported_trusted.publisher_verified);
        assert_eq!(imported_trusted.signature_status, "verified_trusted");
        assert_eq!(imported_trusted.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);

        // 5. When host-only extra_trusted_dirs is provided (production Tauri path),
        //    a rogue dest_root/trusted-publishers.json MUST be completely ignored.
        let host_only_trust = tmp.path.join("host-only-empty-trust");
        fs::create_dir_all(&host_only_trust).unwrap();
        let rogue_dest = tmp.path.join("rogue-dest").join("user-assets");
        fs::create_dir_all(&rogue_dest).unwrap();
        fs::write(
            rogue_dest.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
            serde_json::to_vec_pretty(&forged_trust).unwrap(),
        )
        .unwrap();
        let imported_isolated =
            import_impl_with_trusted_dirs(&bundle, &rogue_dest, true, &[host_only_trust.as_path()])
                .unwrap();
        assert!(!imported_isolated.publisher_verified);
        assert_eq!(imported_isolated.signature_status, "verified_untrusted_key");
        let listed_isolated =
            super::super::skill_bundle_installed::list_installed_impl_with_trusted_dirs(
                rogue_dest.to_str().unwrap(),
                &[host_only_trust.as_path()],
            )
            .unwrap();
        assert_eq!(listed_isolated.len(), 1);
        assert!(!listed_isolated[0].publisher_verified);
        assert_eq!(
            listed_isolated[0].signature_status,
            "verified_untrusted_key"
        );
    });
}

#[test]
fn d92_corrupt_trusted_publishers_registry_fails_closed_and_revoke_marks_all_duplicates() {
    let tmp = TempDirGuard::new("d92-trust-fail-closed");
    let reg_path = tmp.path.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE);

    // 1) Corrupt JSON on disk MUST fail closed instead of silently returning empty Vec
    fs::write(&reg_path, b"{not-valid-json").unwrap();
    let err = load_trusted_publisher_keys(&[tmp.path.as_path()])
        .expect_err("corrupt trusted-publishers.json must fail closed");
    assert!(err.contains("parse failed"), "got: {err}");

    // 2) revoke_trusted_publisher_impl must mark ALL matching duplicate entries revoked
    let dup_entries = vec![
        TrustedPublisherKey {
            publisher_id: "pub-dup".into(),
            key_id: "k1".into(),
            public_key_base64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".into(),
            revoked: false,
        },
        TrustedPublisherKey {
            publisher_id: " pub-dup ".into(),
            key_id: " k1 ".into(),
            public_key_base64: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=".into(),
            revoked: false,
        },
    ];
    fs::write(&reg_path, serde_json::to_vec_pretty(&dup_entries).unwrap()).unwrap();
    let updated = revoke_trusted_publisher_impl(&tmp.path, "pub-dup", "k1", true)
        .expect("revoke duplicate entries");
    assert_eq!(updated.len(), 1);
    assert!(
        updated.iter().all(|k| k.revoked),
        "merged view for pub-dup:k1 must be revoked: {:?}",
        updated
    );
    let raw_on_disk: Vec<TrustedPublisherKey> =
        serde_json::from_slice(&fs::read(&reg_path).unwrap()).unwrap();
    assert_eq!(raw_on_disk.len(), 2);
    assert!(
        raw_on_disk.iter().all(|k| k.revoked),
        "every on-disk duplicate entry for pub-dup:k1 must be marked revoked: {:?}",
        raw_on_disk
    );
}

#[test]
fn d92_import_destination_requires_user_assets_and_zip_bomb_ratio_rejected() {
    let tmp = TempDirGuard::new("d92-dest-and-zipbomb");

    // 1) Non-user-assets paths (including .novel/drafts) MUST be denied by authorize_import_destination
    let novel_drafts = tmp.path.join(".novel").join("drafts");
    let novel_install = novel_drafts.join("skill_bundle").join("demo").join("1.0.0");
    let err = authorize_import_destination(&novel_drafts, &novel_install, true)
        .expect_err(".novel/drafts must be denied for skill import");
    assert!(err.contains("write denied"), "got: {err}");

    let ua_with_novel = tmp.path.join(".novel").join("user-assets");
    let ua_novel_install = ua_with_novel
        .join("skill_bundle")
        .join("demo")
        .join("1.0.0");
    let err2 = authorize_import_destination(&ua_with_novel, &ua_novel_install, true)
        .expect_err(".novel/user-assets must be denied");
    assert!(err2.contains("write denied"), "got: {err2}");

    // 2) Highly compressible 256 KiB payload (> 100x ratio) MUST be rejected as zip bomb
    let bomb_zip = tmp.path.join("bomb.nbskill.zip");
    {
        let f = fs::File::create(&bomb_zip).unwrap();
        let mut zw = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        zw.start_file("skills/demo/skill.md", opts).unwrap();
        zw.write_all(&vec![b'A'; 256 * 1024]).unwrap();
        zw.finish().unwrap();
    }
    let bomb_err = read_bundle_entries(&bomb_zip)
        .expect_err("256 KiB highly-compressible entry (>100x) must be rejected as zip bomb");
    assert!(
        bomb_err.contains("compression ratio exceeded"),
        "got: {bomb_err}"
    );
}
