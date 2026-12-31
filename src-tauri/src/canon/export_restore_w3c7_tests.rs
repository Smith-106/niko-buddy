// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::io::Write;
use std::path::PathBuf;

use zip::ZipWriter;

use super::*;

struct TempRestoreDir(PathBuf);

impl TempRestoreDir {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!(
            "nb-w3c7-restore-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}

impl Drop for TempRestoreDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c7_read_and_validate_manifest_rejects_invalid_utf8_entry_name() {
    let dir = TempRestoreDir::new("bad-utf8-zip");
    let zip_path = dir.0.join("bad-name.zip");

    // Non-ASCII entry name causes zip writer to set UTF-8 flag bit (0x0800);
    // patching those bytes to 0xFF makes the filename invalid UTF-8 (L182).
    {
        let f = fs::File::create(&zip_path).unwrap();
        let mut zw = ZipWriter::new(f);
        let opts = super::super::export_fs::base_opts();
        zw.start_file("é.txt", opts).unwrap();
        zw.write_all(b"hi").unwrap();
        zw.finish().unwrap();
    }
    let mut raw = fs::read(&zip_path).unwrap();
    let needle = "é".as_bytes();
    let mut replaced = 0usize;
    let mut i = 0usize;
    while i + needle.len() <= raw.len() {
        if &raw[i..i + needle.len()] == needle {
            raw[i] = 0xFF;
            raw[i + 1] = 0xFF;
            replaced += 1;
            i += needle.len();
        } else {
            i += 1;
        }
    }
    assert!(
        replaced >= 2,
        "expected LFH and CD filename hits, got {replaced}"
    );
    fs::write(&zip_path, &raw).unwrap();

    let file = fs::File::open(&zip_path).unwrap();
    if let Ok(mut archive) = ZipArchive::new(file) {
        let mut total = 0u64;
        let err = read_and_validate_manifest(&mut archive, None, &mut total);
        assert!(err.is_err());
    }
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::TempRestoreDir;
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    #[test]
    fn w3c7_unix_sanitize_entry_eisdir_and_readonly_write_error() {
        // 1) L66: opening a directory succeeds on Linux, read_to_end returns EISDIR.
        let dir = TempRestoreDir::new("unix-eisdir");
        let err_read = read_and_sanitize_canon_entry("status/status.json", &dir.0)
            .expect_err("directory read must fail");
        assert!(
            err_read.contains("CANON_RESTORE_IO_ERROR")
                && (err_read.contains("failed to read") || err_read.contains("读取")),
            "{err_read}"
        );

        // 2) L94: read-only status/status.json inside writable staging dir fails fs::write.
        let staging = TempRestoreDir::new("unix-ro-write");
        let status_file = staging.0.join("status/status.json");
        fs::create_dir_all(status_file.parent().unwrap()).unwrap();
        fs::write(&status_file, b"{}").unwrap();
        let orig_mode = fs::metadata(&status_file).unwrap().permissions().mode();
        let guard = RestoreMode(status_file.clone(), orig_mode);
        fs::set_permissions(&status_file, fs::Permissions::from_mode(0o444)).unwrap();

        // Skip cleanly when running as root where chmod does not prevent writes.
        if fs::OpenOptions::new()
            .write(true)
            .open(&status_file)
            .is_ok()
        {
            drop(guard);
            return;
        }

        let err_write = sanitize_staged_canon_files(&staging.0)
            .expect_err("readonly staged status.json must fail write");
        assert!(
            err_write.contains("CANON_RESTORE_IO_ERROR")
                && (err_write.contains("failed to write sanitized staged file")
                    || err_write.contains("写入脱敏暂存文件")),
            "{err_write}"
        );
        drop(guard);
    }

    #[test]
    fn w3c8_unix_parent_nox_metadata_and_symlink_ancestor_errors() {
        let base = TempRestoreDir::new("w3c8-unix-nox");
        let p_nox = base.0.join("parent-nox");
        fs::create_dir_all(&p_nox).unwrap();
        let zip_in_nox = p_nox.join("b.zip");
        fs::write(&zip_in_nox, b"not-a-zip").unwrap();
        let drafts_in_nox = p_nox.join("drafts");
        fs::create_dir_all(&drafts_in_nox).unwrap();
        let status_in_nox = p_nox.join("status.json");
        fs::write(&status_in_nox, b"{}").unwrap();

        let proj = base.0.join("proj");
        let backups = base.0.join("backups");
        fs::create_dir_all(&proj).unwrap();

        let orig = fs::metadata(&p_nox).unwrap().permissions().mode();
        let guard = RestoreMode(p_nox.clone(), orig);
        fs::set_permissions(&p_nox, fs::Permissions::from_mode(0o600)).unwrap();

        if fs::metadata(&zip_in_nox).is_err() {
            // L278-283: stage_verified_archive non-NotFound metadata error.
            let mut warnings = Vec::new();
            let mut verified = None;
            assert!(stage_verified_archive(
                &StageArchiveParams {
                    on_progress: None,
                    zip_path: &zip_in_nox,
                    staging_root: &base.0.join("st"),
                    expected_checksum: None,
                    passphrase: None,
                    allow_unverified_container: true,
                },
                &mut warnings,
                &mut verified,
            )
            .is_err());

            // L420-424: inspect_wiki_candidate non-NotFound metadata error.
            assert!(resolve_wiki_restore_target(&p_nox).is_err());

            // L453-459: ensure_not_symlink_dir check_symlink_or_reparse_point error on backups_root.
            assert!(build_replace_plan(
                &ManifestComponents {
                    status: true,
                    ..Default::default()
                },
                &base.0.join("staging"),
                &proj,
                &p_nox.join("backups"),
                "w3c8",
            )
            .is_err());

            // L617-626: validate_and_materialize_replace_plan non-NotFound staged dir error.
            let dir_plan = vec![(
                RestoreComponentKind::Drafts,
                drafts_in_nox.clone(),
                proj.join(DRAFTS_REL),
                backups.join("old-drafts"),
            )];
            assert!(validate_and_materialize_replace_plan(&proj, &backups, &dir_plan).is_err());

            // L651-660: validate_and_materialize_replace_plan non-NotFound staged file error.
            let file_plan = vec![(
                RestoreComponentKind::Status,
                status_in_nox.clone(),
                proj.join(STATUS_REL),
                backups.join("old-status"),
            )];
            assert!(validate_and_materialize_replace_plan(&proj, &backups, &file_plan).is_err());

            // L687-690: probe_live_target non-NotFound metadata error inside execute_phase1_swaps.
            let live_plan = vec![(
                RestoreComponentKind::Status,
                base.0.join("staged-status.json"),
                status_in_nox.clone(),
                backups.join("old-status-2"),
            )];
            let mut w = Vec::new();
            let (_swapped, p1_err, _rb) =
                execute_phase1_swaps(live_plan, &mut w, &mut |from, to| fs::rename(from, to));
            assert!(p1_err.is_some());
        }
        drop(guard);

        // L479-487: backups_root under symlinked ancestor fails assert_no_symlink_in_ancestors.
        let ext = base.0.join("ext");
        fs::create_dir_all(&ext).unwrap();
        let sym_mid = proj.join("mid");
        std::os::unix::fs::symlink(&ext, &sym_mid).unwrap();
        assert!(build_replace_plan(
            &ManifestComponents {
                status: true,
                ..Default::default()
            },
            &base.0.join("staging"),
            &proj,
            &sym_mid.join("backups"),
            "w3c8-sym",
        )
        .is_err());
    }
}

#[test]
fn w3c8_read_sanitize_stage_and_replace_plan_errors() {
    let base = TempRestoreDir::new("w3c8-restore-errs");

    // 1) L59 / L62: read_and_sanitize_canon_entry missing non-JSON and JSON files.
    assert!(read_and_sanitize_canon_entry("wiki/missing.md", &base.0.join("missing.md")).is_err());
    assert!(
        read_and_sanitize_canon_entry("status/status.json", &base.0.join("missing.json")).is_err()
    );

    // 2) L92: corrupted status/status.json fails sanitize_staged_canon_files.
    let staging = base.0.join("staging-corrupt");
    let status_path = staging.join("status/status.json");
    fs::create_dir_all(status_path.parent().unwrap()).unwrap();
    fs::write(&status_path, b"{corrupt json").unwrap();
    assert!(sanitize_staged_canon_files(&staging).is_err());

    // 3) L269-312: stage_verified_archive error paths.
    let mut warnings = Vec::new();
    let mut verified = None;

    // 3a) missing zip -> NotFound (L275).
    assert!(stage_verified_archive(
        &StageArchiveParams {
            on_progress: None,
            zip_path: &base.0.join("nope.zip"),
            staging_root: &base.0.join("st1"),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: true,
        },
        &mut warnings,
        &mut verified,
    )
    .is_err());

    // 3b) directory instead of file -> L269-273.
    let dir_as_zip = base.0.join("dir.zip");
    fs::create_dir_all(&dir_as_zip).unwrap();
    assert!(stage_verified_archive(
        &StageArchiveParams {
            on_progress: None,
            zip_path: &dir_as_zip,
            staging_root: &base.0.join("st2"),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: true,
        },
        &mut warnings,
        &mut verified,
    )
    .is_err());

    // 3c) corrupt sidecar -> compare_container_checksum Err (L288).
    let fake_zip = base.0.join("fake.zip");
    fs::write(&fake_zip, b"not-a-zip").unwrap();
    let sidecar = super::super::export_fs::sidecar_path(&fake_zip);
    fs::write(&sidecar, b"invalid-checksum").unwrap();
    assert!(stage_verified_archive(
        &StageArchiveParams {
            on_progress: None,
            zip_path: &fake_zip,
            staging_root: &base.0.join("st3"),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        &mut warnings,
        &mut verified,
    )
    .is_err());
    let _ = fs::remove_file(&sidecar);

    // 3d) matching checksum on non-zip bytes -> ZipArchive::new Err (L309).
    let fake_hex = stream_file_sha256(&fake_zip).unwrap();
    assert!(stage_verified_archive(
        &StageArchiveParams {
            on_progress: None,
            zip_path: &fake_zip,
            staging_root: &base.0.join("st4"),
            expected_checksum: Some(&fake_hex),
            passphrase: None,
            allow_unverified_container: false,
        },
        &mut warnings,
        &mut verified,
    )
    .is_err());

    // 3e) valid zip with matching checksum but missing manifest.json -> L312.
    let no_man_zip = base.0.join("no-manifest.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&no_man_zip).unwrap());
        zw.start_file("wiki/a.md", super::super::export_fs::base_opts())
            .unwrap();
        zw.write_all(b"hi").unwrap();
        zw.finish().unwrap();
    }
    let no_man_hex = stream_file_sha256(&no_man_zip).unwrap();
    assert!(stage_verified_archive(
        &StageArchiveParams {
            on_progress: None,
            zip_path: &no_man_zip,
            staging_root: &base.0.join("st5"),
            expected_checksum: Some(&no_man_hex),
            passphrase: None,
            allow_unverified_container: false,
        },
        &mut warnings,
        &mut verified,
    )
    .is_err());

    // 4) L522-528, L562-570, L631-670: build_replace_plan & validate_and_materialize_replace_plan.
    let proj = base.0.join("proj");
    let st_ok = base.0.join("st-ok");
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(&st_ok).unwrap();
    fs::write(proj.join(QM_REL), b"file-not-dir").unwrap();
    let backups_dir = base.0.join("backups-ok");
    assert!(build_replace_plan(
        &ManifestComponents {
            wiki: true,
            ..Default::default()
        },
        &st_ok,
        &proj,
        &backups_dir,
        "w3c8-qm",
    )
    .is_err());

    assert!(build_replace_plan(
        &ManifestComponents {
            root_docs: true,
            ..Default::default()
        },
        &st_ok,
        &proj,
        &backups_dir,
        "w3c8-rd",
    )
    .is_err());

    let staged_dir_as_file = base.0.join("staged-dir-file");
    fs::create_dir_all(&staged_dir_as_file).unwrap();
    let file_plan_dir = vec![(
        RestoreComponentKind::Status,
        staged_dir_as_file,
        proj.join(STATUS_REL),
        backups_dir.join("old-status"),
    )];
    assert!(validate_and_materialize_replace_plan(&proj, &backups_dir, &file_plan_dir).is_err());

    let missing_file_plan = vec![(
        RestoreComponentKind::Status,
        base.0.join("absent-status.json"),
        proj.join(STATUS_REL),
        backups_dir.join("old-status"),
    )];
    assert!(
        validate_and_materialize_replace_plan(&proj, &backups_dir, &missing_file_plan).is_err()
    );

    let backups_file = base.0.join("backups-is-file");
    fs::write(&backups_file, b"blocker").unwrap();
    let ok_staged_file = base.0.join("ok-status.json");
    fs::write(&ok_staged_file, b"{}").unwrap();
    let valid_plan = vec![(
        RestoreComponentKind::Status,
        ok_staged_file,
        proj.join(STATUS_REL),
        backups_file.join("old-status"),
    )];
    assert!(validate_and_materialize_replace_plan(&proj, &backups_file, &valid_plan).is_err());
}

#[test]
fn w3c9_extract_blocked_parent_and_non_empty_aside_cleanup_warn() {
    let base = TempRestoreDir::new("w3c9-restore");

    // L41 & L119: sanitize kind for status/events.jsonl and count root-docs/soul.md.
    assert_eq!(
        canon_entry_sanitize_kind("status/events.jsonl"),
        Some(CanonSanitizeKind::Jsonl)
    );
    let counts =
        count_entries_by_component(&[("root-docs/soul.md".to_string(), base.0.join("soul.md"))]);
    assert_eq!(counts.root_docs, 1);

    // L238-240: file blocking parent directory during extract_entries_to_staging.
    let zip_path = base.0.join("wiki-parent.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&zip_path).unwrap());
        zw.start_file("wiki/note.md", super::super::export_fs::base_opts())
            .unwrap();
        zw.write_all(b"hello").unwrap();
        zw.finish().unwrap();
    }
    let st_blocked = base.0.join("st-blocked");
    fs::create_dir_all(&st_blocked).unwrap();
    fs::write(st_blocked.join("wiki"), b"blocker").unwrap();
    let mut archive = ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
    let mut warnings = Vec::new();
    let mut total = 0u64;
    let params = StageArchiveParams {
        on_progress: None,
        zip_path: &zip_path,
        staging_root: &st_blocked,
        expected_checksum: None,
        passphrase: None,
        allow_unverified_container: true,
    };
    let err_extract = extract_entries_to_staging(
        &mut archive,
        &["wiki/note.md".to_string()],
        &params,
        &mut warnings,
        &mut total,
    )
    .expect_err("file blocking parent dir must fail extract");
    assert!(err_extract.contains("创建目录"), "{err_extract}");

    // L706-710: file blocking current parent dir in execute_phase1_swaps_with_probe.
    let cur_parent_file = base.0.join("cur-parent-file");
    fs::write(&cur_parent_file, b"blocker").unwrap();
    let plan_parent = vec![(
        RestoreComponentKind::Status,
        base.0.join("staged-s"),
        cur_parent_file.join("status.json"),
        base.0.join("aside-s"),
    )];
    let (swapped_p, err_p, rb_p) = execute_phase1_swaps_with_probe(
        plan_parent,
        &mut warnings,
        &mut |_, _| Ok(()),
        &mut |_| Ok(false),
    );
    assert!(swapped_p.is_empty());
    assert!(rb_p.is_empty());
    assert!(matches!(err_p, Some(ref m) if m.contains("创建目标父目录")));

    // L732-741: rollback rename failure in execute_phase1_swaps_with_probe.
    let cur_dir = base.0.join("cur-dir");
    fs::create_dir_all(&cur_dir).unwrap();
    let cur = cur_dir.join("status.json");
    let staged = base.0.join("staged-rb");
    let aside = base.0.join("aside-rb");
    let mut rb_warnings = Vec::new();
    let (swapped_rb, err_rb, rb_fails) = execute_phase1_swaps_with_probe(
        vec![(
            RestoreComponentKind::Status,
            staged,
            cur.clone(),
            aside.clone(),
        )],
        &mut rb_warnings,
        &mut |from, to| {
            if from == cur && to == aside {
                Ok(())
            } else {
                Err(std::io::Error::other("w3c9 rename fail"))
            }
        },
        &mut |_| Ok(true),
    );
    assert!(swapped_rb.is_empty());
    assert!(err_rb.is_some());
    assert_eq!(rb_fails.len(), 1);
    assert_eq!(rb_warnings.len(), 1);

    // L796: finalize_phase2a_cleanup with non-empty dir at Status aside path emits warning.
    let aside_non_empty = base.0.join("aside-non-empty");
    fs::create_dir_all(&aside_non_empty).unwrap();
    fs::write(aside_non_empty.join("keep.txt"), b"x").unwrap();
    let mut clean_warnings = Vec::new();
    let outcome = finalize_phase2a_cleanup(
        &[SwappedComponent {
            kind: RestoreComponentKind::Status,
            staged: base.0.join("st-clean"),
            current: base.0.join("cur-clean"),
            aside: aside_non_empty,
            existed_before: true,
        }],
        &mut clean_warnings,
    );
    assert!(outcome.restored_status);
    assert_eq!(clean_warnings.len(), 1);
    assert!(clean_warnings[0].contains("清理旧副本"));
}

#[test]
fn w3c10_restore_progress_guards_cleanup_and_rollback() {
    use std::cell::Cell;

    let base = TempRestoreDir::new("w3c10-restore");

    // 1) on_progress callback invoked during extract_entries_to_staging (L253-255).
    let prog_zip = base.0.join("prog.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&prog_zip).unwrap());
        zw.start_file("wiki/a.md", super::super::export_fs::base_opts())
            .unwrap();
        zw.write_all(b"hello").unwrap();
        zw.finish().unwrap();
    }
    let cb_hits = Cell::new(0usize);
    let cb = |cur: usize, tot: usize, name: &str| {
        assert_eq!(cur, 1);
        assert_eq!(tot, 1);
        assert_eq!(name, "wiki/a.md");
        cb_hits.set(cb_hits.get() + 1);
    };
    let mut prog_arch = ZipArchive::new(fs::File::open(&prog_zip).unwrap()).unwrap();
    let mut warnings = Vec::new();
    let mut total = 0u64;
    let st_prog = base.0.join("st-prog");
    let prog_params = StageArchiveParams {
        on_progress: Some(&cb),
        zip_path: &prog_zip,
        staging_root: &st_prog,
        expected_checksum: None,
        passphrase: None,
        allow_unverified_container: true,
    };
    let staged_n = extract_entries_to_staging(
        &mut prog_arch,
        &["wiki/a.md".to_string()],
        &prog_params,
        &mut warnings,
        &mut total,
    )
    .unwrap();
    assert_eq!(staged_n, 1);
    assert_eq!(cb_hits.get(), 1);

    // 2) >1 MiB manifest.json triggers read_entry_bytes Err (L194).
    let big_man_zip = base.0.join("big-manifest.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&big_man_zip).unwrap());
        zw.start_file(MANIFEST_ENTRY, super::super::export_fs::base_opts())
            .unwrap();
        zw.write_all(&vec![b'a'; 1024 * 1024 + 16]).unwrap();
        zw.finish().unwrap();
    }
    let mut big_arch = ZipArchive::new(fs::File::open(&big_man_zip).unwrap()).unwrap();
    let mut big_total = 0u64;
    let big_err = read_and_validate_manifest(&mut big_arch, None, &mut big_total)
        .expect_err("oversized manifest must fail");
    assert!(big_err.contains("单条目上限"), "{big_err}");

    // 3) Entry name "drafts/../evil.txt" triggers safe_staging_target Err (L230).
    let mut slip_arch = ZipArchive::new(fs::File::open(&prog_zip).unwrap()).unwrap();
    let mut slip_total = 0u64;
    let slip_params = StageArchiveParams {
        on_progress: None,
        zip_path: &prog_zip,
        staging_root: &base.0.join("st-slip"),
        expected_checksum: None,
        passphrase: None,
        allow_unverified_container: true,
    };
    let slip_err = extract_entries_to_staging(
        &mut slip_arch,
        &["drafts/../evil.txt".to_string()],
        &slip_params,
        &mut warnings,
        &mut slip_total,
    )
    .expect_err("zip-slip entry must fail");
    assert!(slip_err.contains("安全拦截"), "{slip_err}");

    // 4) finalize_phase2a_cleanup silently ignores missing aside path (L791).
    let mut nf_warnings = Vec::new();
    let nf_outcome = finalize_phase2a_cleanup(
        &[SwappedComponent {
            kind: RestoreComponentKind::Status,
            staged: base.0.join("st-nf"),
            current: base.0.join("cur-nf"),
            aside: base.0.join("absent-aside"),
            existed_before: true,
        }],
        &mut nf_warnings,
    );
    assert!(nf_outcome.restored_status);
    assert!(nf_warnings.is_empty());

    // 5) 2-component replace where 2nd rename fails triggers rollback_phase2b_swaps (L938).
    let proj = base.0.join("proj-rb");
    let staging_rb = base.0.join("st-rb");
    let backups_rb = proj.join("backups");
    fs::create_dir_all(proj.join(".novel")).unwrap();
    fs::write(proj.join(STATUS_REL), b"old-status").unwrap();
    fs::create_dir_all(staging_rb.join("status")).unwrap();
    fs::write(staging_rb.join("status/status.json"), b"new-status").unwrap();
    fs::create_dir_all(staging_rb.join("drafts")).unwrap();
    let mut rb_warnings = Vec::new();
    let staged_drafts = staging_rb.join("drafts");
    let rb_outcome = replace_staged_components_with_rename(
        &ManifestComponents {
            status: true,
            drafts: true,
            ..Default::default()
        },
        &staging_rb,
        &proj,
        &backups_rb,
        "w3c10",
        &mut rb_warnings,
        &mut |from, to| {
            if from == staged_drafts {
                Err(std::io::Error::other("w3c10 drafts rename fail"))
            } else {
                fs::rename(from, to)
            }
        },
    );
    let rb_err = rb_outcome.error.expect("second component failure must err");
    assert!(rb_err.contains("已逆序回滚"), "{rb_err}");
    assert!(!rb_outcome.restored_status);
    assert!(!rb_outcome.restored_drafts);
    assert_eq!(fs::read(proj.join(STATUS_REL)).unwrap(), b"old-status");

    // 6) 2-entry zip with read_and_validate_manifest_with_limit(..., 1) (L171-176).
    let two_zip = base.0.join("two.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&two_zip).unwrap());
        zw.start_file(MANIFEST_ENTRY, super::super::export_fs::base_opts())
            .unwrap();
        zw.write_all(b"{}").unwrap();
        zw.start_file("wiki/a.md", super::super::export_fs::base_opts())
            .unwrap();
        zw.write_all(b"x").unwrap();
        zw.finish().unwrap();
    }
    let mut two_arch = ZipArchive::new(fs::File::open(&two_zip).unwrap()).unwrap();
    let mut two_total = 0u64;
    let lim_err = read_and_validate_manifest_with_limit(&mut two_arch, None, &mut two_total, 1)
        .expect_err("2-entry zip must trip limit=1");
    assert!(lim_err.contains("条目总数"), "{lim_err}");
}
