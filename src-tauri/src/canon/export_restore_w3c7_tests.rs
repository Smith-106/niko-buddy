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
        assert!(err_read.contains("读取"), "{err_read}");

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
        assert!(err_write.contains("写入脱敏暂存文件"), "{err_write}");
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
