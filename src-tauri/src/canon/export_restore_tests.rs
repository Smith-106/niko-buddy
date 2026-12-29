use super::*;
use sha2::{Digest, Sha256};
use std::io::Write;
use zip::ZipWriter;

fn temp_restore_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("niko-def-w2-001-{tag}-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn write_zip_entries(zip_path: &Path, entries: &[(&str, &[u8])]) -> String {
    let mut zw = ZipWriter::new(fs::File::create(zip_path).unwrap());
    let opts = super::super::export_fs::base_opts();
    for (name, data) in entries {
        if name.ends_with('/') {
            zw.add_directory(*name, opts).unwrap();
        } else {
            zw.start_file(*name, opts).unwrap();
            zw.write_all(data).unwrap();
        }
    }
    zw.finish().unwrap();
    stream_file_sha256(zip_path).unwrap()
}

fn compute_digest(entries: &[(&str, &[u8])]) -> String {
    let mut sorted: Vec<(&str, &[u8])> = entries.to_vec();
    sorted.sort_by_key(|(n, _)| *n);
    let mut digest = Sha256::new();
    for (name, data) in sorted {
        let fhex = super::super::export_fs::hex(&Sha256::digest(data));
        digest.update(name.as_bytes());
        digest.update(b"\0");
        digest.update((data.len() as u64).to_le_bytes());
        digest.update(b"\0");
        digest.update(fhex.as_bytes());
        digest.update(b"\n");
    }
    super::super::export_fs::hex(&digest.finalize())
}

fn manifest_json_bytes(kind: &str, version: u32, content_sha: &str, file_count: u64) -> Vec<u8> {
    serde_json::json!({
        "kind": kind,
        "format_version": version,
        "created_at": "2026-12-20T00:00:00Z",
        "app_version": "2.49.0",
        "project_name": "restore-unit",
        "components": {
            "status": true,
            "drafts": false,
            "canon_lancedb": false,
            "wiki": false,
            "snapshots": false,
            "qm_drafts": false,
            "root_docs": false
        },
        "file_count": file_count,
        "content_sha256": content_sha
    })
    .to_string()
    .into_bytes()
}

#[test]
fn def_w2_001_phase1_swap_probe_error_aborts_before_touching_live_files() {
    let base = temp_restore_dir("first-err");
    let project = base.join("proj");
    let staging = base.join("staging");
    let backups = base.join("backups");
    fs::create_dir_all(project.join(".novel")).unwrap();
    fs::create_dir_all(staging.join("status")).unwrap();
    fs::create_dir_all(&backups).unwrap();
    let current = project.join(".novel/status.json");
    let staged = staging.join("status/status.json");
    let aside = backups.join("old-status.json");
    fs::write(&current, "LIVE-UNTOUCHED").unwrap();
    fs::write(&staged, "STAGED-NEW").unwrap();

    let plan = vec![(
        RestoreComponentKind::Status,
        staged.clone(),
        current.clone(),
        aside,
    )];
    let mut warnings = Vec::new();
    let mut rename_calls = 0usize;
    let (swapped, phase1_err, rollback_failures) = execute_phase1_swaps_with_probe(
        plan,
        &mut warnings,
        &mut |from, to| {
            rename_calls += 1;
            fs::rename(from, to)
        },
        &mut |_| Err("simulated EACCES probing live status.json".to_string()),
    );
    assert!(phase1_err.is_some());
    assert!(swapped.is_empty());
    assert!(rollback_failures.is_empty());
    assert_eq!(rename_calls, 0, "probe error must abort before any rename");
    assert_eq!(fs::read_to_string(&current).unwrap(), "LIVE-UNTOUCHED");
    assert_eq!(fs::read_to_string(&staged).unwrap(), "STAGED-NEW");
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn def_w2_001_phase1_second_component_probe_error_rolls_back_first_only() {
    let base = temp_restore_dir("second-err");
    let project = base.join("proj");
    let staging = base.join("staging");
    let backups = base.join("backups");
    fs::create_dir_all(project.join(".novel/drafts")).unwrap();
    fs::create_dir_all(staging.join("status")).unwrap();
    fs::create_dir_all(staging.join("drafts")).unwrap();
    fs::create_dir_all(&backups).unwrap();

    let status_cur = project.join(".novel/status.json");
    let status_stg = staging.join("status/status.json");
    let status_aside = backups.join("old-status.json");
    fs::write(&status_cur, "LIVE-STATUS").unwrap();
    fs::write(&status_stg, "NEW-STATUS").unwrap();

    let drafts_cur = project.join(".novel/drafts");
    let drafts_stg = staging.join("drafts");
    let drafts_aside = backups.join("old-drafts");
    fs::write(drafts_cur.join("d1.md"), "LIVE-DRAFT").unwrap();
    fs::write(drafts_stg.join("d1.md"), "NEW-DRAFT").unwrap();

    let plan = vec![
        (
            RestoreComponentKind::Status,
            status_stg,
            status_cur.clone(),
            status_aside,
        ),
        (
            RestoreComponentKind::Drafts,
            drafts_stg,
            drafts_cur.clone(),
            drafts_aside,
        ),
    ];
    let mut warnings = Vec::new();
    let (swapped, phase1_err, rollback_failures) = execute_phase1_swaps_with_probe(
        plan,
        &mut warnings,
        &mut |from, to| fs::rename(from, to),
        &mut |p| {
            if p == drafts_cur.as_path() {
                Err("simulated EBUSY on drafts".to_string())
            } else {
                probe_live_target(p)
            }
        },
    );
    assert!(phase1_err.is_some());
    assert_eq!(swapped.len(), 1);
    let outcome = rollback_phase2b_swaps(
        swapped,
        phase1_err,
        rollback_failures,
        &mut warnings,
        &mut |from, to| fs::rename(from, to),
    );
    assert!(outcome.error.is_some());
    assert!(!outcome.restored_status);
    assert_eq!(fs::read_to_string(&status_cur).unwrap(), "LIVE-STATUS");
    assert_eq!(
        fs::read_to_string(drafts_cur.join("d1.md")).unwrap(),
        "LIVE-DRAFT"
    );
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn def_w2_001_resolve_wiki_restore_target_fails_closed_on_non_dir_qm() {
    let base = temp_restore_dir("wiki-target");
    assert_eq!(resolve_wiki_restore_target(&base).unwrap(), base.join("QM"));
    fs::create_dir_all(base.join("wiki")).unwrap();
    assert_eq!(
        resolve_wiki_restore_target(&base).unwrap(),
        base.join("wiki")
    );
    // 传统 wiki 为普通文件时必须 fail-closed
    fs::remove_dir_all(base.join("wiki")).unwrap();
    fs::write(base.join("wiki"), "not a dir").unwrap();
    assert!(resolve_wiki_restore_target(&base).is_err());
    // QM 为普通文件时必须 fail-closed
    fs::write(base.join("QM"), "not a dir").unwrap();
    assert!(resolve_wiki_restore_target(&base).is_err());
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn canon_sanitize_kind_and_read_sanitize_and_counts_cover_all_components() {
    assert_eq!(
        canon_entry_sanitize_kind("status/status.json"),
        Some(CanonSanitizeKind::StrictJson)
    );
    assert_eq!(
        canon_entry_sanitize_kind("status/events.jsonl"),
        Some(CanonSanitizeKind::Jsonl)
    );
    assert_eq!(
        canon_entry_sanitize_kind("drafts/ch1.json"),
        Some(CanonSanitizeKind::LenientJson)
    );
    assert_eq!(
        canon_entry_sanitize_kind("drafts/log.jsonl"),
        Some(CanonSanitizeKind::Jsonl)
    );
    assert_eq!(
        canon_entry_sanitize_kind("snapshots/meta.json"),
        Some(CanonSanitizeKind::LenientJson)
    );
    assert_eq!(
        canon_entry_sanitize_kind("snapshots/log.jsonl"),
        Some(CanonSanitizeKind::Jsonl)
    );
    assert_eq!(canon_entry_sanitize_kind("wiki/ch1.md"), None);

    let base = temp_restore_dir("sanitize-and-count");
    let staging = base.join("staging");
    fs::create_dir_all(staging.join("status")).unwrap();
    fs::create_dir_all(staging.join("drafts")).unwrap();
    fs::create_dir_all(staging.join("snapshots")).unwrap();
    fs::create_dir_all(staging.join("wiki")).unwrap();

    let status_file = staging.join("status/status.json");
    let draft_json = staging.join("drafts/d.json");
    let snap_jsonl = staging.join("snapshots/s.jsonl");
    let wiki_md = staging.join("wiki/ch1.md");
    fs::write(&status_file, r#"{"ok":true}"#).unwrap();
    fs::write(&draft_json, r#"{"draft":1}"#).unwrap();
    fs::write(&snap_jsonl, "{\"a\":1}\n{\"b\":2}\n").unwrap();
    fs::write(&wiki_md, "plain markdown").unwrap();

    assert_eq!(
        read_and_sanitize_canon_entry("wiki/ch1.md", &wiki_md).unwrap(),
        b"plain markdown"
    );
    assert!(read_and_sanitize_canon_entry("wiki/missing.md", &base.join("missing.md")).is_err());
    assert!(read_and_sanitize_canon_entry("status/missing.json", &base.join("m.json")).is_err());
    assert_eq!(
        read_and_sanitize_canon_entry("status/status.json", &status_file).unwrap(),
        br#"{"ok":true}"#
    );
    assert_eq!(
        read_and_sanitize_canon_entry("drafts/d.json", &draft_json).unwrap(),
        br#"{"draft":1}"#
    );
    assert!(read_and_sanitize_canon_entry("snapshots/s.jsonl", &snap_jsonl).is_ok());

    sanitize_staged_canon_files(&staging).expect("sanitize staged files");

    let entries = vec![
        ("status/status.json".into(), status_file),
        ("drafts/d.json".into(), draft_json),
        ("qm-drafts/q.md".into(), base.join("q.md")),
        ("canon-lancedb/t.lance".into(), base.join("t")),
        ("wiki/ch1.md".into(), wiki_md),
        ("snapshots/s.jsonl".into(), snap_jsonl),
        ("root-docs/soul.md".into(), base.join("soul.md")),
    ];
    let counts = count_entries_by_component(&entries);
    assert_eq!(counts.status, 1);
    assert_eq!(counts.drafts, 1);
    assert_eq!(counts.qm_drafts, 1);
    assert_eq!(counts.canon_lancedb, 1);
    assert_eq!(counts.wiki, 1);
    assert_eq!(counts.snapshots, 1);
    assert_eq!(counts.root_docs, 1);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn stage_verified_archive_validates_container_manifest_unknown_entries_and_digest() {
    let base = temp_restore_dir("stage-archive");
    let staging = base.join("staging");

    // 1) zip_path 是目录
    let dir_as_zip = base.join("a-dir");
    fs::create_dir_all(&dir_as_zip).unwrap();
    let mut warnings = Vec::new();
    let mut verified = None;
    let params = StageArchiveParams {
        on_progress: None,
        zip_path: &dir_as_zip,
        staging_root: &staging,
        expected_checksum: None,
        passphrase: None,
        allow_unverified_container: false,
    };
    let params_copy = params;
    assert!(!params_copy.allow_unverified_container);
    assert!(
        stage_verified_archive(&params, &mut warnings, &mut verified)
            .err()
            .unwrap()
            .contains("不是普通文件")
    );

    // 2) zip_path 不存在
    let missing_zip = base.join("missing.zip");
    let err = stage_verified_archive(
        &StageArchiveParams {
            zip_path: &missing_zip,
            ..params
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .unwrap();
    assert!(err.contains("不存在"), "{err}");

    // 3) 缺少 manifest / 非法 kind / version 0 / version > FORMAT_VERSION
    let status_data = br#"{"v":1}"#;
    let valid_digest = compute_digest(&[("status/status.json", status_data)]);

    let no_manifest = base.join("no-manifest.zip");
    let no_manifest_sha = write_zip_entries(&no_manifest, &[("status/status.json", status_data)]);
    let err = stage_verified_archive(
        &StageArchiveParams {
            zip_path: &no_manifest,
            expected_checksum: Some(&no_manifest_sha),
            ..params
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .unwrap();
    assert!(err.contains("缺少 manifest.json"), "{err}");

    // 无 sidecar 且 allow_unverified_container = false -> 硬拒
    let err = stage_verified_archive(
        &StageArchiveParams {
            zip_path: &no_manifest,
            expected_checksum: None,
            allow_unverified_container: false,
            ..params
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .unwrap();
    assert!(err.contains("缺少 .sha256"), "{err}");

    // bad kind
    let bad_kind_zip = base.join("bad-kind.zip");
    let bad_kind_manifest = manifest_json_bytes("wrong-kind", FORMAT_VERSION, &valid_digest, 1);
    let sha = write_zip_entries(&bad_kind_zip, &[(MANIFEST_ENTRY, &bad_kind_manifest)]);
    let err = stage_verified_archive(
        &StageArchiveParams {
            zip_path: &bad_kind_zip,
            expected_checksum: Some(&sha),
            ..params
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .unwrap();
    assert!(err.contains("备份类型不符"), "{err}");

    // version = 0
    let v0_zip = base.join("v0.zip");
    let v0_manifest = manifest_json_bytes(MANIFEST_KIND, 0, &valid_digest, 1);
    let sha = write_zip_entries(&v0_zip, &[(MANIFEST_ENTRY, &v0_manifest)]);
    let err = stage_verified_archive(
        &StageArchiveParams {
            zip_path: &v0_zip,
            expected_checksum: Some(&sha),
            ..params
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .unwrap();
    assert!(err.contains("无效（0）"), "{err}");

    // version > FORMAT_VERSION
    let vfuture_zip = base.join("vfuture.zip");
    let vf_manifest = manifest_json_bytes(MANIFEST_KIND, FORMAT_VERSION + 1, &valid_digest, 1);
    let sha = write_zip_entries(&vfuture_zip, &[(MANIFEST_ENTRY, &vf_manifest)]);
    let err = stage_verified_archive(
        &StageArchiveParams {
            zip_path: &vfuture_zip,
            expected_checksum: Some(&sha),
            ..params
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .unwrap();
    assert!(err.contains("高于当前支持版本"), "{err}");

    // bad manifest json & bad zip file & digest mismatch
    let bad_json_zip = base.join("bad-json.zip");
    let sha = write_zip_entries(&bad_json_zip, &[(MANIFEST_ENTRY, b"{not json")]);
    assert!(stage_verified_archive(
        &StageArchiveParams {
            zip_path: &bad_json_zip,
            expected_checksum: Some(&sha),
            ..params
        },
        &mut warnings,
        &mut verified,
    )
    .is_err());

    let corrupt_zip = base.join("corrupt.zip");
    fs::write(&corrupt_zip, b"not a zip").unwrap();
    let corrupt_sha = stream_file_sha256(&corrupt_zip).unwrap();
    assert!(stage_verified_archive(
        &StageArchiveParams {
            zip_path: &corrupt_zip,
            expected_checksum: Some(&corrupt_sha),
            ..params
        },
        &mut warnings,
        &mut verified,
    )
    .is_err());

    // 含目录条目与未知前缀条目，并且 content_sha256 不匹配
    let mismatch_zip = base.join("mismatch.zip");
    let wrong_digest = "0".repeat(64);
    let mm_manifest = manifest_json_bytes(MANIFEST_KIND, FORMAT_VERSION, &wrong_digest, 1);
    let _sha = write_zip_entries(
        &mismatch_zip,
        &[
            ("status/", b""),
            ("status/status.json", status_data),
            ("unknown_dir/extra.txt", b"ignored"),
            (MANIFEST_ENTRY, &mm_manifest),
        ],
    );
    warnings.clear();
    let staging2 = base.join("staging-unverified");
    let err = stage_verified_archive(
        &StageArchiveParams {
            zip_path: &mismatch_zip,
            staging_root: &staging2,
            expected_checksum: None,
            allow_unverified_container: true,
            ..params
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .unwrap();
    assert!(err.contains("内容摘要校验失败"), "{err}");
    assert!(warnings.iter().any(|w| w.contains("跳过未知条目")));
    assert!(warnings.iter().any(|w| w.contains("未校验容器")));

    // 期望校验和不匹配 -> 容器层直接中止
    let wrong_sha = "f".repeat(64);
    let err = stage_verified_archive(
        &StageArchiveParams {
            zip_path: &mismatch_zip,
            expected_checksum: Some(&wrong_sha),
            ..params
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .unwrap();
    assert!(err.contains("SHA-256 校验和不匹配"), "{err}");
    assert_eq!(verified, Some(false));

    // 合法包 + 大写含空白 expected_checksum -> 校验通过并统计组件
    let ok_zip = base.join("ok.zip");
    let ok_manifest = manifest_json_bytes(MANIFEST_KIND, FORMAT_VERSION, &valid_digest, 1);
    let ok_sha = write_zip_entries(
        &ok_zip,
        &[
            ("status/status.json", status_data),
            (MANIFEST_ENTRY, &ok_manifest),
        ],
    );
    let padded_upper = format!("  {}  ", ok_sha.to_ascii_uppercase());
    let staging3 = base.join("staging-ok");
    warnings.clear();
    let staged_ok = stage_verified_archive(
        &StageArchiveParams {
            zip_path: &ok_zip,
            staging_root: &staging3,
            expected_checksum: Some(&padded_upper),
            allow_unverified_container: false,
            ..params
        },
        &mut warnings,
        &mut verified,
    )
    .expect("valid archive with trimmed uppercase checksum");
    assert_eq!(staged_ok.staged_files, 1);
    assert_eq!(staged_ok.component_counts.status, 1);
    assert_eq!(staged_ok.container_checksum_verified, Some(true));

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn replace_plan_validation_phase1_phase2a_and_rollback_cover_all_branches() {
    let base = temp_restore_dir("replace-all");
    let project = base.join("proj");
    let staging = base.join("staging");
    let backups = project.join(".backups");
    fs::create_dir_all(&project).unwrap();
    fs::create_dir_all(&staging).unwrap();
    fs::create_dir_all(&backups).unwrap();

    // 空 plan -> 默认 Ok
    let mut warnings = Vec::new();
    let empty_outcome = replace_staged_components_with_rename(
        &ManifestComponents::default(),
        &staging,
        &project,
        &backups,
        "s0",
        &mut warnings,
        &mut |a, b| fs::rename(a, b),
    );
    assert!(empty_outcome.error.is_none());

    // root_docs=true 但暂存无白名单文件
    let rd_components = ManifestComponents {
        root_docs: true,
        ..Default::default()
    };
    let rd_err = replace_staged_components_with_rename(
        &rd_components,
        &staging,
        &project,
        &backups,
        "s1",
        &mut warnings,
        &mut |a, b| fs::rename(a, b),
    );
    assert!(rd_err.error.unwrap().contains("root-docs"));

    // status 声明 true 但 staged 是目录 / 缺失
    let status_components = ManifestComponents {
        status: true,
        ..Default::default()
    };
    let missing_status = replace_staged_components_with_rename(
        &status_components,
        &staging,
        &project,
        &backups,
        "s2",
        &mut warnings,
        &mut |a, b| fs::rename(a, b),
    );
    assert!(missing_status.error.unwrap().contains("缺少组件"));

    fs::create_dir_all(staging.join("status/status.json")).unwrap();
    let dir_status = replace_staged_components_with_rename(
        &status_components,
        &staging,
        &project,
        &backups,
        "s3",
        &mut warnings,
        &mut |a, b| fs::rename(a, b),
    );
    assert!(dir_status.error.unwrap().contains("不是普通文件"));
    fs::remove_dir_all(staging.join("status/status.json")).unwrap();

    // backups_root 被普通文件占据 -> create_dir_all 失败
    let blocked_backups = project.join("blocked-backups");
    fs::write(&blocked_backups, b"file").unwrap();
    fs::write(staging.join("status/status.json"), b"{}").unwrap();
    let blocked_out = replace_staged_components_with_rename(
        &status_components,
        &staging,
        &project,
        &blocked_backups,
        "s4",
        &mut warnings,
        &mut |a, b| fs::rename(a, b),
    );
    assert!(blocked_out
        .error
        .unwrap()
        .contains("创建备份暂存根目录失败"));

    // label 覆盖全部 7 种枚举
    assert_eq!(RestoreComponentKind::Status.label(), "status.json");
    assert_eq!(RestoreComponentKind::Drafts.label(), "drafts");
    assert_eq!(RestoreComponentKind::CanonLanceDb.label(), "canon-lancedb");
    assert_eq!(RestoreComponentKind::Wiki.label(), "wiki");
    assert_eq!(RestoreComponentKind::Snapshots.label(), "snapshots");
    assert_eq!(RestoreComponentKind::QmDrafts.label(), "qm-drafts");
    assert_eq!(RestoreComponentKind::RootDoc("soul.md").label(), "soul.md");

    // 全部 7 组件成功替换（空目录组件会自动物化）+ finalize_phase2a_cleanup 覆盖所有 flag
    let all_components = ManifestComponents {
        status: true,
        drafts: true,
        canon_lancedb: true,
        wiki: true,
        snapshots: true,
        qm_drafts: true,
        root_docs: true,
    };
    fs::create_dir_all(staging.join("root-docs")).unwrap();
    fs::write(staging.join("root-docs/soul.md"), "SOUL").unwrap();
    fs::create_dir_all(project.join("QM")).unwrap();
    let all_ok = replace_staged_components_with_rename(
        &all_components,
        &staging,
        &project,
        &backups,
        "s-all",
        &mut warnings,
        &mut |a, b| fs::rename(a, b),
    );
    assert!(all_ok.error.is_none(), "{:?}", all_ok.error);
    assert!(all_ok.restored_status);
    assert!(all_ok.restored_drafts);
    assert!(all_ok.restored_canon_lancedb);
    assert!(all_ok.restored_wiki);
    assert!(all_ok.restored_snapshots);
    assert!(all_ok.restored_qm_drafts);
    assert!(all_ok.restored_root_docs);

    // rollback_phase2b_swaps：existed_before=false + 移出失败 + 还原旧副本失败 + phase1_err=None
    let sc_new = SwappedComponent {
        kind: RestoreComponentKind::Drafts,
        staged: base.join("stg-d"),
        current: base.join("cur-d"),
        aside: base.join("aside-d"),
        existed_before: false,
    };
    let sc_old = SwappedComponent {
        kind: RestoreComponentKind::Wiki,
        staged: base.join("stg-w"),
        current: base.join("cur-w"),
        aside: base.join("aside-w"),
        existed_before: true,
    };
    let sc_snap = SwappedComponent {
        kind: RestoreComponentKind::Snapshots,
        staged: base.join("stg-s"),
        current: base.join("cur-s"),
        aside: base.join("aside-s"),
        existed_before: true,
    };
    let mut rb_warns = Vec::new();
    let mut call_idx = 0usize;
    let rb_out = rollback_phase2b_swaps(
        vec![sc_new, sc_old, sc_snap],
        None,
        Vec::new(),
        &mut rb_warns,
        &mut |_, _| {
            call_idx += 1;
            match call_idx {
                1 => Err(std::io::Error::other("move out failed")),
                2 => Ok(()),
                3 => Err(std::io::Error::other("restore aside failed")),
                _ => Ok(()),
            }
        },
    );
    assert!(rb_out.restored_snapshots);
    assert!(rb_out.restored_wiki);
    assert!(!rb_out.restored_drafts);
    assert!(rb_out.error.unwrap().contains("部分组件回滚失败"));

    // finalize_phase2a_cleanup: 清理失败（aside 为目录但 kind 是 Status 文件）产生 warning
    let bad_aside = base.join("aside-is-dir");
    fs::create_dir_all(&bad_aside).unwrap();
    let mut cl_warns = Vec::new();
    let _ = finalize_phase2a_cleanup(
        &[SwappedComponent {
            kind: RestoreComponentKind::Status,
            staged: base.join("unused-stg"),
            current: base.join("unused-cur"),
            aside: bad_aside,
            existed_before: true,
        }],
        &mut cl_warns,
    );
    assert!(!cl_warns.is_empty());

    // execute_phase1_swaps_with_probe: 创建父目录失败 + 移开旧目标失败 + 就位新目标失败且旧副本恢复失败
    let file_parent = base.join("file-parent");
    fs::write(&file_parent, b"x").unwrap();
    let mut p1_warns = Vec::new();
    let (_, p1_err, _) = execute_phase1_swaps_with_probe(
        vec![(
            RestoreComponentKind::Status,
            base.join("s"),
            file_parent.join("status.json"),
            base.join("a"),
        )],
        &mut p1_warns,
        &mut |_, _| Ok(()),
        &mut |_| Ok(false),
    );
    assert!(p1_err.is_some());

    let mut rename_step = 0usize;
    let (_, p1_err2, rb_fails2) = execute_phase1_swaps_with_probe(
        vec![(
            RestoreComponentKind::Status,
            base.join("s"),
            base.join("c"),
            base.join("a"),
        )],
        &mut p1_warns,
        &mut |_, _| {
            rename_step += 1;
            if rename_step == 1 {
                Ok(())
            } else {
                Err(std::io::Error::other("rename fail"))
            }
        },
        &mut |_| Ok(true),
    );
    assert!(p1_err2.is_some());
    assert_eq!(rb_fails2.len(), 1);

    let (_, p1_err3, _) = execute_phase1_swaps_with_probe(
        vec![(
            RestoreComponentKind::Status,
            base.join("s"),
            base.join("c"),
            base.join("a"),
        )],
        &mut p1_warns,
        &mut |_, _| Err(std::io::Error::other("move old fail")),
        &mut |_| Ok(true),
    );
    assert!(p1_err3.unwrap().contains("移开现有"));

    // rollback_phase2b_swaps: 空 swapped -> 直接返回 primary_err
    let mut empty_rb_warns = Vec::new();
    let empty_rb = rollback_phase2b_swaps(
        Vec::new(),
        Some("primary".to_string()),
        Vec::new(),
        &mut empty_rb_warns,
        &mut |_, _| Ok(()),
    );
    assert_eq!(empty_rb.error.as_deref(), Some("primary"));

    // rollback_phase2b_swaps: 全 7 类组件干净逆序回滚
    let mk = |kind: RestoreComponentKind, tag: &str| SwappedComponent {
        kind,
        staged: base.join(format!("rb-s-{tag}")),
        current: base.join(format!("rb-c-{tag}")),
        aside: base.join(format!("rb-a-{tag}")),
        existed_before: true,
    };
    let clean_rb = rollback_phase2b_swaps(
        vec![
            mk(RestoreComponentKind::Status, "st"),
            mk(RestoreComponentKind::Drafts, "dr"),
            mk(RestoreComponentKind::CanonLanceDb, "db"),
            mk(RestoreComponentKind::Wiki, "wk"),
            mk(RestoreComponentKind::Snapshots, "sn"),
            mk(RestoreComponentKind::QmDrafts, "qm"),
            mk(RestoreComponentKind::RootDoc("soul.md"), "rd"),
        ],
        Some("step failed".to_string()),
        Vec::new(),
        &mut empty_rb_warns,
        &mut |_, _| Ok(()),
    );
    assert!(!clean_rb.restored_status);
    assert!(!clean_rb.restored_drafts);
    assert!(!clean_rb.restored_canon_lancedb);
    assert!(!clean_rb.restored_wiki);
    assert!(!clean_rb.restored_snapshots);
    assert!(!clean_rb.restored_qm_drafts);
    assert!(!clean_rb.restored_root_docs);
    assert!(clean_rb.error.unwrap().contains("已逆序回滚先前的组件变更"));

    let _ = fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn unix_symlinks_fail_closed_in_restore_plan_and_probe() {
    use std::os::unix::fs::symlink;

    let base = temp_restore_dir("unix-symlink");
    let real_dir = base.join("real");
    fs::create_dir_all(&real_dir).unwrap();
    let link_proj = base.join("link-proj");
    symlink(&real_dir, &link_proj).unwrap();

    // probe_live_target rejects symlink
    assert!(probe_live_target(&link_proj)
        .unwrap_err()
        .contains("符号链接"));

    // resolve_wiki_restore_target rejects symlinked QM and legacy wiki
    let proj_qm = base.join("proj-qm");
    fs::create_dir_all(&proj_qm).unwrap();
    symlink(&real_dir, proj_qm.join("QM")).unwrap();
    assert!(resolve_wiki_restore_target(&proj_qm).is_err());

    let proj_wiki = base.join("proj-wiki");
    fs::create_dir_all(&proj_wiki).unwrap();
    symlink(&real_dir, proj_wiki.join("wiki")).unwrap();
    assert!(resolve_wiki_restore_target(&proj_wiki).is_err());

    // build_replace_plan rejects symlinked project & symlinked backups_root
    let staging = base.join("staging");
    fs::create_dir_all(&staging).unwrap();
    let backups_link = base.join("backups-link");
    symlink(&real_dir, &backups_link).unwrap();
    let out1 = build_replace_plan(
        &ManifestComponents::default(),
        &staging,
        &link_proj,
        &real_dir,
        "s",
    );
    assert!(out1.is_err());
    let out2 = build_replace_plan(
        &ManifestComponents::default(),
        &staging,
        &real_dir,
        &backups_link,
        "s",
    );
    assert!(out2.is_err());

    // validate_and_materialize_replace_plan rejects symlinked current/aside
    let plan = vec![(
        RestoreComponentKind::Status,
        staging.join("status.json"),
        link_proj,
        real_dir.join("aside"),
    )];
    assert!(validate_and_materialize_replace_plan(&real_dir, &real_dir, &plan).is_err());

    // ENOTDIR: project 为普通文件时，resolve_wiki_restore_target 必须 fail-closed
    let file_proj = base.join("proj-is-file");
    fs::write(&file_proj, b"not-a-dir").unwrap();
    assert!(resolve_wiki_restore_target(&file_proj).is_err());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn export_restore_edge_errors_sanitize_clone_extract_and_cleanup() {
    let base = temp_restore_dir("edge-errors");

    // 1) status/*.jsonl sanitize kind
    assert_eq!(
        canon_entry_sanitize_kind("status/events.jsonl"),
        Some(CanonSanitizeKind::Jsonl)
    );
    // 2) missing file read error
    assert!(
        read_and_sanitize_canon_entry("status/status.json", &base.join("missing.json")).is_err()
    );
    assert!(read_and_sanitize_canon_entry("wiki/note.md", &base.join("missing.md")).is_err());

    // 3) StageArchiveParams Clone + Copy
    let dummy_zip = base.join("dummy.zip");
    let dummy_staging = base.join("staging");
    let params = StageArchiveParams {
        on_progress: None,
        zip_path: &dummy_zip,
        staging_root: &dummy_staging,
        expected_checksum: None,
        passphrase: None,
        allow_unverified_container: true,
    };
    let cloned = params;
    let mut warnings = Vec::new();
    let mut verified = None;

    // 4) Non-zip corrupt file
    fs::write(&dummy_zip, b"not a zip archive").unwrap();
    match stage_verified_archive(&cloned, &mut warnings, &mut verified) {
        Ok(_) => panic!("corrupt zip"),
        Err(err) => assert!(err.contains("读取备份文件失败"), "{err}"),
    }

    // 5) Non-NotFound metadata error (NUL byte)
    let nul_zip = PathBuf::from("bad\0backup.zip");
    let nul_params = StageArchiveParams {
        zip_path: &nul_zip,
        ..cloned
    };
    assert!(stage_verified_archive(&nul_params, &mut warnings, &mut verified).is_err());

    // 6) extract_entries_to_staging fails when staging_root is a regular file
    let ok_zip = base.join("ok.zip");
    let data_entries = [("status/status.json", br#"{"ok":true}"#.as_slice())];
    let digest = compute_digest(&data_entries);
    let mf = manifest_json_bytes(MANIFEST_KIND, FORMAT_VERSION, &digest, 1);
    let sha = write_zip_entries(
        &ok_zip,
        &[("manifest.json", mf.as_slice()), data_entries[0]],
    );
    let file_as_staging = base.join("staging-file");
    fs::write(&file_as_staging, b"blocker").unwrap();
    let bad_staging_params = StageArchiveParams {
        zip_path: &ok_zip,
        staging_root: &file_as_staging,
        expected_checksum: Some(&sha),
        ..cloned
    };
    match stage_verified_archive(&bad_staging_params, &mut warnings, &mut verified) {
        Ok(_) => panic!("file as staging root"),
        Err(err) => assert!(err.contains("创建暂存目录失败"), "{err}"),
    }

    // 7) sanitize_staged_canon_files fails closed on corrupt status JSON
    let corrupt_staging = base.join("corrupt-staging");
    fs::create_dir_all(corrupt_staging.join("status")).unwrap();
    fs::write(corrupt_staging.join("status/status.json"), b"{bad-json").unwrap();
    assert!(sanitize_staged_canon_files(&corrupt_staging).is_err());

    // 8) validate_and_materialize_replace_plan: backups_root as file & empty dir staged parent as file
    let proj = base.join("proj");
    fs::create_dir_all(&proj).unwrap();
    let backups_file = proj.join("backups-file");
    fs::write(&backups_file, b"not-a-dir").unwrap();
    let err_br = validate_and_materialize_replace_plan(&proj, &backups_file, &[])
        .expect_err("backups_root is file");
    assert!(err_br
        .error
        .as_deref()
        .is_some_and(|m| m.contains("创建备份暂存根目录失败")));

    let file_parent = proj.join("file-parent");
    fs::write(&file_parent, b"not-a-dir").unwrap();
    let empty_dir_plan = vec![(
        RestoreComponentKind::Drafts,
        file_parent.join("drafts"),
        proj.join(".novel/drafts"),
        proj.join("backups/aside-drafts"),
    )];
    let err_mat =
        validate_and_materialize_replace_plan(&proj, &proj.join("backups"), &empty_dir_plan)
            .expect_err("staged parent is file");
    assert!(err_mat
        .error
        .as_deref()
        .is_some_and(|m| m.contains("创建暂存目录") || m.contains("检查暂存目录")));

    // 9) probe_live_target non-NotFound OS error
    assert!(probe_live_target(Path::new("bad\0target")).is_err());

    // 10) execute_phase1_swaps_with_probe fails when current parent is a regular file
    let parent_blocker = proj.join("blocker");
    fs::write(&parent_blocker, b"x").unwrap();
    let mut w = Vec::new();
    let (swapped, p1_err, _rb) = execute_phase1_swaps_with_probe(
        vec![(
            RestoreComponentKind::Status,
            base.join("s.json"),
            parent_blocker.join("status.json"),
            base.join("aside.json"),
        )],
        &mut w,
        &mut |_, _| Ok(()),
        &mut |_| Ok(false),
    );
    assert!(swapped.is_empty());
    assert!(p1_err
        .as_deref()
        .is_some_and(|m| m.contains("创建目标父目录")));

    // 11) finalize_phase2a_cleanup warns on non-NotFound remove_file failure (dir at aside path)
    let dir_as_aside = base.join("dir-as-aside");
    fs::create_dir_all(&dir_as_aside).unwrap();
    let mut cleanup_warnings = Vec::new();
    let outcome = finalize_phase2a_cleanup(
        &[SwappedComponent {
            kind: RestoreComponentKind::Status,
            staged: base.join("s"),
            current: base.join("c"),
            aside: dir_as_aside,
            existed_before: true,
        }],
        &mut cleanup_warnings,
    );
    assert!(outcome.restored_status);
    assert!(cleanup_warnings
        .iter()
        .any(|m| m.contains("清理旧副本") && m.contains("失败")));

    // 12) ensure_not_symlink_dir non-NotFound error
    assert!(ensure_not_symlink_dir(Path::new("bad\0dir"), "测试目录", "symlink").is_err());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn w3c_export_restore_clone_and_error_paths() {
    let base = temp_restore_dir("w3c-restore");
    let dummy_zip = base.join("dummy.zip");
    let dummy_staging = base.join("staging");
    let params = StageArchiveParams {
        on_progress: None,
        zip_path: &dummy_zip,
        staging_root: &dummy_staging,
        expected_checksum: None,
        passphrase: None,
        allow_unverified_container: true,
    };
    // Explicitly invoke Clone::clone via a generic bound (not bitwise Copy) to cover the Clone impl.
    fn invoke_clone<T: Clone>(v: &T) -> T {
        v.clone()
    }
    let cloned = invoke_clone(&params);
    assert!(cloned.allow_unverified_container);

    // Non-NotFound OS errors in wiki candidate & replace plan validation.
    let proj = base.join("proj");
    fs::create_dir_all(&proj).unwrap();
    assert!(inspect_wiki_candidate(Path::new("bad\0wiki")).is_err());

    fs::write(proj.join("QM"), b"not-a-dir").unwrap();
    let wiki_comp = ManifestComponents {
        wiki: true,
        ..Default::default()
    };
    let plan_err = match build_replace_plan(
        &wiki_comp,
        &dummy_staging,
        &proj,
        &proj.join("backups"),
        "s1",
    ) {
        Ok(_) => panic!("non-dir QM must abort build_replace_plan"),
        Err(out) => out,
    };
    assert!(plan_err.error.is_some());

    let bad_dir_plan = vec![(
        RestoreComponentKind::Drafts,
        PathBuf::from("bad\0drafts"),
        proj.join(".novel/drafts"),
        proj.join("backups/aside-drafts"),
    )];
    assert!(
        validate_and_materialize_replace_plan(&proj, &proj.join("backups"), &bad_dir_plan).is_err()
    );

    let bad_file_plan = vec![(
        RestoreComponentKind::Status,
        PathBuf::from("bad\0status.json"),
        proj.join(".novel/status.json"),
        proj.join("backups/aside-status.json"),
    )];
    assert!(
        validate_and_materialize_replace_plan(&proj, &proj.join("backups"), &bad_file_plan)
            .is_err()
    );

    // execute_phase1_swaps_with_probe: rename new fails AND rollback rename fails.
    let mut call_idx = 0usize;
    let mut warnings = Vec::new();
    let (swapped, p1_err, rb_fails) = execute_phase1_swaps_with_probe(
        vec![(
            RestoreComponentKind::Status,
            base.join("s.json"),
            proj.join("live.json"),
            base.join("aside.json"),
        )],
        &mut warnings,
        &mut |_, _| {
            call_idx += 1;
            if call_idx == 1 {
                Ok(())
            } else {
                Err(std::io::Error::other("injected rename failure"))
            }
        },
        &mut |_| Ok(true),
    );
    assert!(swapped.is_empty());
    assert!(p1_err.is_some());
    assert_eq!(rb_fails.len(), 1);
    assert!(rb_fails[0].contains("恢复 status.json 原副本失败"));

    #[cfg(windows)]
    {
        let ext = base.join("ext-dir");
        fs::create_dir_all(&ext).unwrap();
        let sym_proj = base.join("sym-proj");
        let sym_qm = base.join("qm-holder");
        fs::create_dir_all(&sym_qm).unwrap();
        let qm_link = sym_qm.join("QM");
        let st1 = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&sym_proj)
            .arg(&ext)
            .status()
            .expect("mklink proj");
        let st2 = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&qm_link)
            .arg(&ext)
            .status()
            .expect("mklink qm");
        assert!(st1.success() && st2.success());
        assert!(inspect_wiki_candidate(&qm_link).is_err());
        assert!(probe_live_target(&qm_link).is_err());
        assert!(build_replace_plan(
            &ManifestComponents::default(),
            &dummy_staging,
            &sym_proj,
            &base.join("b"),
            "s"
        )
        .is_err());
        let _ = fs::remove_dir(&sym_proj);
        let _ = fs::remove_dir(&qm_link);
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn issue_105_restore_external_lancedb_cross_volume_same_parent_rename_and_rollback() {
    let base = temp_restore_dir("issue105-ext-lance");
    let project = base.join("proj");
    let local_base = base.join("local-app-data");
    let staging = project.join("backups/.t34c-staging-s1");
    let backups = project.join("backups");
    fs::create_dir_all(project.join(".niko-buddy")).unwrap();
    fs::create_dir_all(staging.join("canon-lancedb/entities.lance")).unwrap();
    fs::create_dir_all(&backups).unwrap();
    fs::write(
        project.join(".niko-buddy/project.json"),
        r#"{"id":"aaaa1111-bbbb-2222-cccc-333344445555","createdAt":1798139927134}"#,
    )
    .unwrap();
    fs::write(
        staging.join("canon-lancedb/entities.lance/data.bin"),
        b"restored-lance-v2",
    )
    .unwrap();

    let _guard = crate::local_index_store::set_local_index_root_override_for_project(
        &project,
        local_base.clone(),
    );
    let local_lancedb = crate::local_index_store::resolve_lancedb_dir(&project);
    let local_parent = local_lancedb.parent().unwrap().to_path_buf();
    fs::create_dir_all(local_lancedb.join("entities.lance")).unwrap();
    fs::write(
        local_lancedb.join("entities.lance/data.bin"),
        b"live-lance-v1",
    )
    .unwrap();

    // 1) Simulate cross-volume EXDEV guard: any rename across different parent roots fails
    let mut warnings = Vec::new();
    let components = ManifestComponents {
        canon_lancedb: true,
        ..Default::default()
    };
    let ok_outcome = replace_staged_components_with_rename(
        &components,
        &staging,
        &project,
        &backups,
        "s1",
        &mut warnings,
        &mut |from, to| {
            if from.starts_with(&local_base) != to.starts_with(&local_base) {
                return Err(std::io::Error::other("simulated EXDEV cross-volume rename"));
            }
            fs::rename(from, to)
        },
    );
    assert!(ok_outcome.error.is_none(), "{:?}", ok_outcome.error);
    assert!(ok_outcome.restored_canon_lancedb);
    assert_eq!(
        fs::read(local_lancedb.join("entities.lance/data.bin")).unwrap(),
        b"restored-lance-v2"
    );
    assert!(!project.join(LANCEDB_REL).exists());
    // No leaked .t34c-* staging/aside directories inside local_parent
    for entry in fs::read_dir(&local_parent).unwrap().flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        assert!(!name.starts_with(".t34c-"), "leaked temp entry: {name}");
    }

    // 2) Rollback path: CanonLanceDb succeeds, subsequent Wiki rename fails -> symmetric same-volume rollback
    let staging2 = project.join("backups/.t34c-staging-s2");
    fs::create_dir_all(staging2.join("canon-lancedb/entities.lance")).unwrap();
    fs::create_dir_all(staging2.join("wiki")).unwrap();
    fs::write(
        staging2.join("canon-lancedb/entities.lance/data.bin"),
        b"restored-lance-v3",
    )
    .unwrap();
    fs::write(staging2.join("wiki/ch1.md"), b"new-wiki").unwrap();
    fs::create_dir_all(project.join("QM")).unwrap();
    fs::write(project.join("QM/ch1.md"), b"live-wiki").unwrap();

    let comp2 = ManifestComponents {
        canon_lancedb: true,
        wiki: true,
        ..Default::default()
    };
    let mut rb_warnings = Vec::new();
    let rb_outcome = replace_staged_components_with_rename(
        &comp2,
        &staging2,
        &project,
        &backups,
        "s2",
        &mut rb_warnings,
        &mut |from, to| {
            if from.starts_with(&local_base) != to.starts_with(&local_base) {
                return Err(std::io::Error::other("simulated EXDEV cross-volume rename"));
            }
            if to == project.join("QM") {
                return Err(std::io::Error::other("injected wiki swap failure"));
            }
            fs::rename(from, to)
        },
    );
    assert!(rb_outcome.error.is_some());
    assert!(!rb_outcome.restored_canon_lancedb);
    assert_eq!(
        fs::read(local_lancedb.join("entities.lance/data.bin")).unwrap(),
        b"restored-lance-v2"
    );
    for entry in fs::read_dir(&local_parent).unwrap().flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        assert!(
            !name.starts_with(".t34c-"),
            "leaked temp entry after rollback: {name}"
        );
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn issue_182_roundtrip_pack_and_restore_preserves_novel_and_niko_buddy_configs_and_legacy_compat() {
    use super::super::export::{
        export_project_impl_with_progress, restore_project_impl_with_progress, verify_export_impl,
    };
    use super::super::export_types::{CanonExportRequest, CanonRestoreRequest, CanonVerifyRequest};

    let base = temp_restore_dir("issue182-cfg-rt");
    let project = base.join("proj");
    let out_dir = base.join("out");
    fs::create_dir_all(project.join(".novel")).unwrap();
    fs::create_dir_all(project.join(".niko-buddy")).unwrap();
    fs::create_dir_all(&out_dir).unwrap();

    fs::write(project.join(".novel/status.json"), r#"{"chapter":5}"#).unwrap();
    fs::write(
        project.join(".novel/book-rules.json"),
        r#"{"forbidden":["现代梗"],"pacing":"tight"}"#,
    )
    .unwrap();
    fs::write(
        project.join(".novel/story-compass.json"),
        r#"{"theme":"revenge"}"#,
    )
    .unwrap();
    fs::write(
        project.join(".niko-buddy/novel-config.json"),
        r#"{"genre":"xianxia","targetWords":4000}"#,
    )
    .unwrap();
    fs::write(
        project.join(".niko-buddy/writing-style.json"),
        r#"{"voice":"crisp"}"#,
    )
    .unwrap();
    fs::write(project.join(".niko-buddy/owner.json"), r#"{"pid":42}"#).unwrap();

    let zip_path = out_dir.join("book.nbpack");
    let exported = export_project_impl_with_progress(
        &CanonExportRequest {
            project_path: project.to_string_lossy().to_string(),
            output_zip_path: zip_path.to_string_lossy().to_string(),
            passphrase: None,
        },
        None,
    )
    .expect("export ok");
    assert!(exported.success, "{:?}", exported.error);

    let verified = verify_export_impl(&CanonVerifyRequest {
        zip_path: zip_path.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .expect("verify ok");
    assert!(verified.success, "{:?}", verified.error);
    assert!(verified.content_digest_verified);

    {
        let archive = ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let names: Vec<String> = archive
            .file_names()
            .map(|r| r.unwrap().into_owned())
            .collect();
        assert!(names.iter().any(|n| n == "novel-configs/book-rules.json"));
        assert!(names
            .iter()
            .any(|n| n == "novel-configs/story-compass.json"));
        assert!(names
            .iter()
            .any(|n| n == "niko-buddy-configs/novel-config.json"));
        assert!(names
            .iter()
            .any(|n| n == "niko-buddy-configs/writing-style.json"));
        assert!(!names.iter().any(|n| n == "niko-buddy-configs/owner.json"));
    }

    // 篡改与删除现役配置，恢复后必须完整还原且不覆盖排除项 owner.json
    fs::write(
        project.join(".novel/book-rules.json"),
        r#"{"corrupt":true}"#,
    )
    .unwrap();
    fs::remove_file(project.join(".niko-buddy/novel-config.json")).unwrap();
    fs::write(project.join(".niko-buddy/owner.json"), r#"{"pid":999}"#).unwrap();

    let restored = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: project.to_string_lossy().to_string(),
            zip_path: zip_path.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .expect("restore ok");
    assert!(restored.success, "{:?}", restored.error);
    assert_eq!(
        fs::read_to_string(project.join(".novel/book-rules.json")).unwrap(),
        r#"{"forbidden":["现代梗"],"pacing":"tight"}"#
    );
    assert_eq!(
        fs::read_to_string(project.join(".niko-buddy/novel-config.json")).unwrap(),
        r#"{"genre":"xianxia","targetWords":4000}"#
    );
    assert_eq!(
        fs::read_to_string(project.join(".niko-buddy/owner.json")).unwrap(),
        r#"{"pid":999}"#
    );

    // 旧版归档不含 novel-configs/ 与 niko-buddy-configs/：必须兼容恢复且不清空现役配置
    let legacy_zip = out_dir.join("legacy-v2.nbpack");
    let legacy_status = br#"{"chapter":2}"#;
    let legacy_digest = compute_digest(&[("status/status.json", legacy_status)]);
    let legacy_manifest = manifest_json_bytes(MANIFEST_KIND, FORMAT_VERSION, &legacy_digest, 1);
    let legacy_sha = write_zip_entries(
        &legacy_zip,
        &[
            ("status/status.json", legacy_status),
            (MANIFEST_ENTRY, &legacy_manifest),
        ],
    );
    let legacy_res = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: project.to_string_lossy().to_string(),
            zip_path: legacy_zip.to_string_lossy().to_string(),
            expected_checksum: Some(legacy_sha),
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .expect("legacy restore ok");
    assert!(legacy_res.success, "{:?}", legacy_res.error);
    assert_eq!(
        fs::read_to_string(project.join(".novel/status.json")).unwrap(),
        r#"{"chapter":2}"#
    );
    assert_eq!(
        fs::read_to_string(project.join(".novel/book-rules.json")).unwrap(),
        r#"{"forbidden":["现代梗"],"pacing":"tight"}"#
    );
    assert_eq!(
        fs::read_to_string(project.join(".niko-buddy/novel-config.json")).unwrap(),
        r#"{"genre":"xianxia","targetWords":4000}"#
    );

    let _ = fs::remove_dir_all(&base);
}
