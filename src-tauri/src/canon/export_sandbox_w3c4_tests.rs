// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::fs;
use std::path::PathBuf;

use super::*;

fn w3c4_sandbox_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c4-sandbox-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn w3c4_check_controlled_export_sandbox_rel_rejects_bad_segments() {
    assert!(check_controlled_export_sandbox_rel(&["backups".into(), "exports".into()]).is_err());
    assert!(check_controlled_export_sandbox_rel(&[
        "backups".into(),
        "auto".into(),
        "a.zip".into()
    ])
    .is_err());
    for bad in [
        "..",
        ".t34c-staging",
        "auto",
        ".novel",
        "qm",
        "wiki",
        ".niko-buddy",
        "canon",
        "backups",
        ".qm-drafts",
    ] {
        let rel = vec![
            "backups".into(),
            "exports".into(),
            bad.into(),
            "a.zip".into(),
        ];
        let err = check_controlled_export_sandbox_rel(&rel).unwrap_err();
        assert!(err.contains("禁止段"), "bad={bad}, err={err}");
    }
    let reserved = vec![
        "backups".into(),
        "exports".into(),
        "CON".into(),
        "a.zip".into(),
    ];
    let err = check_controlled_export_sandbox_rel(&reserved).unwrap_err();
    assert!(err.contains("保留设备名"), "{err}");

    let ok = vec!["backups".into(), "exports".into(), "run.zip".into()];
    assert!(check_controlled_export_sandbox_rel(&ok).is_ok());
}

#[test]
fn w3c4_assert_controlled_backup_export_sandbox_covers_guards_and_happy_path() {
    let base = w3c4_sandbox_dir("guards");
    let proj = base.join("proj");
    let other = base.join("other");
    fs::create_dir_all(proj.join("backups/exports")).unwrap();
    fs::create_dir_all(&other).unwrap();

    // Empty / control / trailing slash / backslash.
    for bad in [
        "",
        "   ",
        "backups/exports/a\n.zip",
        "backups/exports/dir/",
        "backups/exports/dir\\",
    ] {
        assert!(
            assert_controlled_backup_export_sandbox(&proj, Path::new(bad)).is_err(),
            "expected err for {bad:?}"
        );
    }
    // NTFS ADS colon.
    assert!(assert_controlled_backup_export_sandbox(
        &proj,
        Path::new("backups/exports/a:stream.zip")
    )
    .unwrap_err()
    .contains("冒号"));

    // Parent dir (both native and backslash form).
    assert!(assert_controlled_backup_export_sandbox(
        &proj,
        Path::new("backups/exports/../bad.zip")
    )
    .unwrap_err()
    .contains(".."));
    assert!(assert_controlled_backup_export_sandbox(
        &proj,
        Path::new("backups\\exports\\..\\bad.zip")
    )
    .unwrap_err()
    .contains(".."));

    // Relative path happy case -> joins project_root and validates canonicalized path.
    assert!(
        assert_controlled_backup_export_sandbox(&proj, Path::new("backups/exports/ok.zip")).is_ok()
    );

    // Trailing dot/space in filename and reserved device filename.
    assert!(
        assert_controlled_backup_export_sandbox(&proj, Path::new("backups/exports/ok.zip."))
            .unwrap_err()
            .contains("非法")
    );
    assert!(
        assert_controlled_backup_export_sandbox(&proj, Path::new("backups/exports/ok.zip "))
            .unwrap_err()
            .contains("非法")
    );
    assert!(
        assert_controlled_backup_export_sandbox(&proj, Path::new("backups/exports/CON.zip"))
            .unwrap_err()
            .contains("保留设备名")
    );

    // Bad extension / empty stem.
    assert!(
        assert_controlled_backup_export_sandbox(&proj, Path::new("backups/exports/.zip"))
            .unwrap_err()
            .contains(".zip")
    );
    assert!(
        assert_controlled_backup_export_sandbox(&proj, Path::new("backups/exports/run.txt"))
            .unwrap_err()
            .contains(".zip")
    );

    // Absolute path outside project_root.
    assert!(
        assert_controlled_backup_export_sandbox(&proj, &other.join("backups/exports/out.zip"))
            .unwrap_err()
            .contains("受控导出沙箱")
    );

    // Segment ending in trailing dot / space (non-leaf).
    assert!(
        assert_controlled_backup_export_sandbox(&proj, Path::new("backups/exports./run.zip"))
            .unwrap_err()
            .contains("点或空格")
    );

    // Non-existent project_root hits NotFound => None arm.
    let missing_root = base.join("does-not-exist-root");
    assert!(assert_controlled_backup_export_sandbox(
        &missing_root,
        Path::new("backups/exports/ok.zip")
    )
    .is_ok());

    // Public wrapper assert_canon_export_output_path_safe.
    assert!(assert_canon_export_output_path_safe(&proj, &other.join("outside.zip")).is_ok());
    assert!(
        assert_canon_export_output_path_safe(&proj, Path::new("backups/exports/ok.zip")).is_ok()
    );
    assert!(
        assert_canon_export_output_path_safe(&proj, Path::new("backups/auto/bad.zip")).is_err()
    );

    let _ = fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn w3c4_unix_sandbox_non_utf8_enotdir_and_symlinks() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;

    let base = w3c4_sandbox_dir("unix");
    let proj = base.join("proj");
    let ext = base.join("ext");
    fs::create_dir_all(proj.join("backups")).unwrap();
    fs::create_dir_all(&ext).unwrap();

    // Non-UTF8 file name hits file_name().and_then(to_str) None arm.
    let bad_utf8 = Path::new(OsStr::from_bytes(b"backups/exports/\xff.zip"));
    assert!(assert_controlled_backup_export_sandbox(&proj, bad_utf8)
        .unwrap_err()
        .contains("缺少有效文件名"));

    // ENOTDIR on project_root hits non-NotFound canonicalize error arm.
    let reg_file = base.join("not-a-dir");
    fs::write(&reg_file, b"x").unwrap();
    let enotdir_root = reg_file.join("child");
    let err_enotdir =
        assert_controlled_backup_export_sandbox(&enotdir_root, Path::new("backups/exports/a.zip"))
            .unwrap_err();
    assert!(
        (err_enotdir.contains("无法规范化项目根目录")
            || err_enotdir.contains("failed to inspect path"))
            && (err_enotdir.contains("不是目录")
                || err_enotdir.to_ascii_lowercase().contains("not a directory")),
        "{err_enotdir}"
    );

    // Symlinked ancestor directory inside project_root is rejected.
    let sym_exports = proj.join("backups/exports");
    std::os::unix::fs::symlink(&ext, &sym_exports).unwrap();
    assert!(
        assert_controlled_backup_export_sandbox(&proj, Path::new("backups/exports/a.zip")).is_err()
    );

    // Real exports dir with symlinked sidecar path is rejected.
    fs::remove_file(&sym_exports).unwrap();
    fs::create_dir_all(&sym_exports).unwrap();
    let sidecar_target = ext.join("real.sha256");
    fs::write(&sidecar_target, b"x").unwrap();
    std::os::unix::fs::symlink(&sidecar_target, sym_exports.join("a.zip.sha256")).unwrap();
    assert!(
        assert_controlled_backup_export_sandbox(&proj, Path::new("backups/exports/a.zip")).is_err()
    );

    let _ = fs::remove_dir_all(&base);
}
