// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-batch-export-w3c2-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c2_validate_raw_export_input_and_parse_args_errors() {
    assert!(validate_raw_export_input("bad\nname.zip").is_err());
    assert!(validate_raw_export_input("dir/").is_err());
    assert!(validate_raw_export_input("a/../b.zip").is_err());
    assert!(validate_raw_export_input("foo:stream.zip").is_err());
    assert!(validate_raw_export_input("CON.zip").is_err());
    assert!(validate_raw_export_input("ok/export.zip").is_ok());

    assert!(parse_export_run_args(&json!({"outputZipPath": 123})).is_err());
    assert!(parse_export_run_args(&json!({"passphrase": true})).is_err());
    assert_eq!(
        parse_export_run_args(&json!({"passphrase": ""})).unwrap(),
        (None, None)
    );
    assert_eq!(
        parse_export_run_args(&json!({"outputZipPath": "out.zip", "passphrase": "pw"})).unwrap(),
        (Some("out.zip"), Some("pw".to_string()))
    );
}

#[test]
fn w3c2_controlled_export_path_chain_outside_and_freshness_errors() {
    let tmp = TempDirGuard::new("ctrl");
    let root = crate::mcp_server::writes::canonical_project(tmp.path()).unwrap();
    let exports_dir = root.join("backups").join("exports");

    // Missing subdir chain is appended cleanly
    let resolved_chain = verify_controlled_subdir_chain(
        &root,
        &[
            std::ffi::OsStr::new("backups"),
            std::ffi::OsStr::new("exports"),
            std::ffi::OsStr::new("2026"),
        ],
    )
    .unwrap();
    assert!(resolved_chain.ends_with("2026"));

    // Non-directory parent in chain -> invalid_params
    let file_parent = root.join("file_parent");
    std::fs::write(&file_parent, b"x").unwrap();
    assert!(verify_controlled_subdir_chain(&root, &[std::ffi::OsStr::new("file_parent")]).is_err());

    // Absolute path outside project -> permission error
    let outside = std::env::temp_dir().join("outside-w3c2.zip");
    assert!(resolve_absolute_export_path(
        &root,
        &exports_dir,
        &outside.to_string_lossy(),
        &outside
    )
    .is_err());

    // Absolute path inside project but outside backups/exports -> permission error
    let wrong_sub = root.join("notes").join("out.zip");
    assert!(resolve_absolute_export_path(
        &root,
        &exports_dir,
        &wrong_sub.to_string_lossy(),
        &wrong_sub
    )
    .is_err());

    // Freshness checks: non-zip, empty stem, existing zip, existing sidecar
    std::fs::create_dir_all(&exports_dir).unwrap();
    assert!(verify_export_target_filename_and_freshness(&exports_dir.join("out.txt")).is_err());
    assert!(verify_export_target_filename_and_freshness(&exports_dir.join(".zip")).is_err());

    let existing_zip = exports_dir.join("dup.zip");
    std::fs::write(&existing_zip, b"zip").unwrap();
    assert!(verify_export_target_filename_and_freshness(&existing_zip).is_err());

    let with_sidecar = exports_dir.join("side.zip");
    std::fs::write(crate::canon::export::sidecar_path(&with_sidecar), b"sha").unwrap();
    assert!(verify_export_target_filename_and_freshness(&with_sidecar).is_err());

    #[cfg(unix)]
    {
        let target_dir = tmp.path().join("outside-dir");
        std::fs::create_dir_all(&target_dir).unwrap();
        let sym = root.join("backups").join("sym-exports");
        std::fs::create_dir_all(root.join("backups")).unwrap();
        std::os::unix::fs::symlink(&target_dir, &sym).unwrap();
        assert!(verify_controlled_subdir_chain(
            &root,
            &[
                std::ffi::OsStr::new("backups"),
                std::ffi::OsStr::new("sym-exports"),
            ]
        )
        .is_err());
        let sym_out = sym.join("escape.zip");
        assert!(resolve_absolute_export_path(
            &root,
            &exports_dir,
            &sym_out.to_string_lossy(),
            &sym_out
        )
        .is_err());
    }
}
