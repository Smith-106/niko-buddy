// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

fn w3c5_chapters() -> Vec<NovelChapter> {
    vec![NovelChapter {
        title: "Chapter 1".to_string(),
        body: "Paragraph one.".to_string(),
    }]
}

#[test]
fn w3c5_export_novel_epub_unlocked_empty_path_skips_scope_check() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial};

    let _serial = global_test_serial();
    let (app, _win) =
        build_mock_app(|b| b.invoke_handler(tauri::generate_handler![export_novel_epub]));
    let handle = app.handle().clone();

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");
    rt.block_on(async move {
        let err = export_novel_epub(handle, w3c5_chapters(), "   ".to_string(), None)
            .await
            .expect_err("whitespace export path must fail inside builder");
        assert!(err.contains("导出路径不能为空"), "unexpected err: {err}");
    });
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
fn w3c5_unix_epub_rejects_symlink_target_symlink_parent_and_readonly_dir() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let base = std::env::temp_dir().join(format!(
        "nb-epub-w3c5-unix-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&base).expect("create base");

    // 1. Symlinked export target must be rejected.
    let real_file = base.join("real.epub");
    std::fs::write(&real_file, b"orig").expect("write real");
    let link_file = base.join("link.epub");
    symlink(&real_file, &link_file).expect("symlink file");
    assert!(
        build_and_write_epub(&w3c5_chapters(), &link_file.to_string_lossy()).is_err(),
        "symlink target must be rejected"
    );

    // 2. Symlinked parent directory must be rejected.
    let real_dir = base.join("real_dir");
    std::fs::create_dir_all(&real_dir).expect("create real_dir");
    let link_dir = base.join("link_dir");
    symlink(&real_dir, &link_dir).expect("symlink dir");
    let under_link = link_dir.join("out.epub");
    assert!(
        build_and_write_epub(&w3c5_chapters(), &under_link.to_string_lossy()).is_err(),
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
        let ro_target = ro_dir.join("out.epub");
        let err = build_and_write_epub(&w3c5_chapters(), &ro_target.to_string_lossy())
            .expect_err("read-only dir must reject epub write");
        assert!(
            err.contains("EPUB 导出失败")
                || err.contains("Permission denied")
                || err.contains("FS_SCOPE_DENIED"),
            "unexpected err: {err}"
        );
    }

    drop(_restore);
    let _ = std::fs::remove_dir_all(&base);
}
