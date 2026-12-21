// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

#[cfg(unix)]
use super::*;

#[cfg(unix)]
fn sample_chapters() -> Vec<NovelChapter> {
    vec![NovelChapter {
        title: "Chapter 1".to_string(),
        body: "Paragraph one.".to_string(),
    }]
}

#[cfg(unix)]
struct DirModeRestore {
    dir: std::path::PathBuf,
    mode: u32,
}

#[cfg(unix)]
impl Drop for DirModeRestore {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(self.mode));
    }
}

#[cfg(unix)]
#[test]
fn w3c5_unix_docx_rejects_symlink_target_symlink_parent_and_readonly_dir() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let base = std::env::temp_dir().join(format!(
        "nb-docx-w3c5-unix-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&base).expect("create base");

    // 1. Symlinked export target must be rejected.
    let real_file = base.join("real.docx");
    std::fs::write(&real_file, b"orig").expect("write real");
    let link_file = base.join("link.docx");
    symlink(&real_file, &link_file).expect("symlink file");
    assert!(
        build_and_write_docx(&sample_chapters(), &link_file.to_string_lossy(), None).is_err(),
        "symlink target must be rejected"
    );

    // 2. Symlinked parent directory must be rejected.
    let real_dir = base.join("real_dir");
    std::fs::create_dir_all(&real_dir).expect("create real_dir");
    let link_dir = base.join("link_dir");
    symlink(&real_dir, &link_dir).expect("symlink dir");
    let under_link = link_dir.join("out.docx");
    assert!(
        build_and_write_docx(&sample_chapters(), &under_link.to_string_lossy(), None).is_err(),
        "symlink parent dir must be rejected"
    );

    // 3. Read-only parent directory fails cleanly (skip if running as root).
    let ro_dir = base.join("ro_dir");
    std::fs::create_dir_all(&ro_dir).expect("create ro_dir");
    std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    let _restore = DirModeRestore {
        dir: ro_dir.clone(),
        mode: 0o755,
    };
    let probe = ro_dir.join(".write-probe");
    if std::fs::write(&probe, b"x").is_ok() {
        let _ = std::fs::remove_file(&probe);
    } else {
        let ro_target = ro_dir.join("out.docx");
        let err = build_and_write_docx(&sample_chapters(), &ro_target.to_string_lossy(), None)
            .expect_err("read-only dir must reject docx write");
        assert!(
            err.contains("failed to create docx file")
                || err.contains("Permission denied")
                || err.contains("FS_SCOPE_DENIED"),
            "unexpected err: {err}"
        );
    }

    drop(_restore);
    let _ = std::fs::remove_dir_all(&base);
}
