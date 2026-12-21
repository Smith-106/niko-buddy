// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};
use std::path::PathBuf;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-w3b-docx-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct UnlockOnDrop;

impl Drop for UnlockOnDrop {
    fn drop(&mut self) {
        crate::app_lock::__set_unlocked_for_test(true);
    }
}

#[test]
fn export_novel_docx_command_roundtrip_and_guards_with_mock_runtime() {
    let _serial = global_test_serial();
    let _unlock = UnlockOnDrop;
    let tmp = TempDirGuard::new("mock-rt");
    let (app, win) =
        build_mock_app(|b| b.invoke_handler(tauri::generate_handler![export_novel_docx]));

    let out_path = tmp.0.join("nested").join("novel.docx");
    let chapters = vec![
        NovelChapter {
            title: "Chapter 1".to_string(),
            body: "First paragraph.".to_string(),
        },
        NovelChapter {
            title: "Chapter 2".to_string(),
            body: "Second paragraph.".to_string(),
        },
        NovelChapter {
            title: "Chapter 3".to_string(),
            body: "Third paragraph.".to_string(),
        },
    ];

    // 1) Locked state must reject before touching disk.
    {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("current-thread runtime");
        let app_handle = app.handle().clone();
        let locked_path = out_path.to_string_lossy().to_string();
        let locked_chapters = chapters.clone();
        rt.block_on(async move {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            let err = export_novel_docx(app_handle, locked_chapters, locked_path)
                .await
                .expect_err("export_novel_docx must reject while locked");
            assert!(err.contains("[app_lock]"), "{err}");
        });
    }

    // 2) Unlocked empty path returns error without invoking fs_scope.
    crate::app_lock::__set_unlocked_for_test(true);
    let err_empty = invoke_ipc_json(
        &win,
        "export_novel_docx",
        serde_json::json!({
            "chapters": chapters,
            "exportPath": "   ",
        }),
    )
    .expect_err("blank export_path must fail");
    assert!(err_empty.to_string().contains("export_path"), "{err_empty}");

    // 3) Strict fs_scope rejects unregistered export target (same thread as thread-local override).
    {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("current-thread runtime");
        let app_handle = app.handle().clone();
        let scoped_path = out_path.to_string_lossy().to_string();
        let scoped_chapters = chapters.clone();
        crate::fs_scope::with_test_scope_override(true, None, || {
            let err_scope = rt
                .block_on(export_novel_docx(app_handle, scoped_chapters, scoped_path))
                .expect_err("unscoped export target must fail");
            assert!(err_scope.contains("FS_SCOPE_DENIED"), "{err_scope}");
        });
    }

    // 4) Authorized unlocked roundtrip succeeds and emits progress events.
    let res = crate::fs_scope::with_test_scope_override(false, None, || {
        invoke_ipc_json(
            &win,
            "export_novel_docx",
            serde_json::json!({
                "chapters": chapters,
                "exportPath": out_path.to_string_lossy(),
            }),
        )
    })
    .expect("export_novel_docx IPC should succeed");
    assert_eq!(res["success"], serde_json::json!(true));
    assert_eq!(res["chapterCount"], serde_json::json!(3));
    assert!(out_path.is_file());
}

#[test]
fn build_and_write_docx_handles_parent_file_and_dir_target_errors() {
    let tmp = TempDirGuard::new("write-errs");
    let blocker = tmp.0.join("parent-file");
    std::fs::write(&blocker, b"x").unwrap();

    let chapters = vec![NovelChapter {
        title: "Ch".to_string(),
        body: "Body".to_string(),
    }];
    let parent_err =
        build_and_write_docx(&chapters, &blocker.join("out.docx").to_string_lossy(), None)
            .expect_err("parent being a regular file must fail");
    assert!(
        parent_err.contains("failed to create docx parent directory")
            || parent_err.contains("symlink")
            || parent_err.contains("inspect"),
        "{parent_err}"
    );

    let dir_target = tmp.0.join("target-dir.docx");
    std::fs::create_dir_all(&dir_target).unwrap();
    let dir_err = build_and_write_docx(&chapters, &dir_target.to_string_lossy(), None)
        .expect_err("dir target must fail");
    assert!(dir_err.contains("failed to create docx file"), "{dir_err}");
}
