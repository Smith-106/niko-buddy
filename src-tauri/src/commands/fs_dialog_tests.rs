// SPDX-License-Identifier: GPL-3.0-only

use super::*;
use tauri_plugin_dialog::FilePath;

enum MockResponse {
    Single(Option<FilePath>),
    Multiple(Option<Vec<FilePath>>),
}

struct MockDialogLauncher {
    response: MockResponse,
}

impl FileDialogLauncher for MockDialogLauncher {
    #[cfg(desktop)]
    fn pick_folders(self: Box<Self>, on_done: MultiPickCallback) {
        match self.response {
            MockResponse::Multiple(v) => on_done(v),
            MockResponse::Single(_) => panic!("unexpected single response for pick_folders"),
        }
    }

    #[cfg(desktop)]
    fn pick_folder(self: Box<Self>, on_done: SinglePickCallback) {
        match self.response {
            MockResponse::Single(v) => on_done(v),
            MockResponse::Multiple(_) => panic!("unexpected multiple response for pick_folder"),
        }
    }

    fn pick_files(self: Box<Self>, on_done: MultiPickCallback) {
        match self.response {
            MockResponse::Multiple(v) => on_done(v),
            MockResponse::Single(_) => panic!("unexpected single response for pick_files"),
        }
    }

    fn pick_file(self: Box<Self>, on_done: SinglePickCallback) {
        match self.response {
            MockResponse::Single(v) => on_done(v),
            MockResponse::Multiple(_) => panic!("unexpected multiple response for pick_file"),
        }
    }

    fn save_file(self: Box<Self>, on_done: SinglePickCallback) {
        match self.response {
            MockResponse::Single(v) => on_done(v),
            MockResponse::Multiple(_) => panic!("unexpected multiple response for save_file"),
        }
    }
}

fn mock(response: MockResponse) -> Box<dyn FileDialogLauncher + Send> {
    Box::new(MockDialogLauncher { response })
}

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-fs-dialog-{label}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[test]
fn classify_default_path_covers_parent_dot_and_trailing_separators() {
    let dir = make_temp_dir("classify");
    let file = dir.join("anchor.txt");
    std::fs::write(&file, "x").unwrap();

    // Nonexistent parent + `..` -> file_name() is None and parent is None => Some(trimmed)
    let raw_missing = "nonexistent-nb-dir-a/nonexistent-nb-dir-b/..";
    let parts_missing = classify_default_path(raw_missing, false);
    assert_eq!(parts_missing.directory, None);
    assert_eq!(parts_missing.file_name.as_deref(), Some(raw_missing));

    // Trailing slash prevents file_name extraction.
    let raw_trailing = format!("{}/sub/", dir.display());
    let parts_trailing = classify_default_path(&raw_trailing, false);
    assert_eq!(parts_trailing.file_name, None);

    // File path with trailing `..` has an existing parent (the file itself) while file_name() is None.
    let file_dotdot = format!("{}/..", file.display());
    let parts_file_dotdot = classify_default_path(&file_dotdot, false);
    #[cfg(unix)]
    assert_eq!(parts_file_dotdot.directory, Some(file.clone()));
    #[cfg(windows)]
    assert_eq!(
        parts_file_dotdot.directory,
        Some(PathBuf::from(&file_dotdot))
    );
    assert_eq!(parts_file_dotdot.file_name, None);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn build_file_dialog_applies_title_default_path_and_filters_on_mock_runtime() {
    let dir = make_temp_dir("builder");
    let (app, _win) =
        crate::tauri_test_harness::build_mock_app(|b| b.plugin(tauri_plugin_dialog::init()));
    let filters = [FsPickFilter {
        name: "Markdown".into(),
        extensions: vec!["md".into(), "txt".into()],
    }];
    let default_file = dir.join("draft.md").to_string_lossy().into_owned();
    let _b1 = build_file_dialog(
        app.handle(),
        Some("  Open Draft  "),
        Some(&default_file),
        Some(&filters),
        false,
    );
    let _b2 = build_file_dialog(app.handle(), Some("   "), None, None, true);
    let _b3 = build_file_dialog(
        app.handle(),
        None,
        Some(&dir.to_string_lossy()),
        Some(&[]),
        true,
    );
    let (_open_launcher_some, open_is_dir, open_is_multi) = open_dialog_launcher(
        app.handle(),
        Some(FsPickOpenOptions {
            title: Some("Open Project".into()),
            default_path: Some(default_file.clone()),
            filters: Some(filters.to_vec()),
            directory: Some(true),
            multiple: Some(true),
        }),
    );
    assert!(open_is_dir);
    assert!(open_is_multi);
    let (_open_launcher_none, def_is_dir, def_is_multi) = open_dialog_launcher(app.handle(), None);
    assert!(!def_is_dir);
    assert!(!def_is_multi);
    let _save_launcher_some = save_dialog_launcher(
        app.handle(),
        Some(FsPickSaveOptions {
            title: Some("Save Draft".into()),
            default_path: Some(default_file),
            filters: Some(filters.to_vec()),
        }),
    );
    let _save_launcher_none = save_dialog_launcher(app.handle(), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn dialog_file_path_to_pathbuf_accepts_path_and_rejects_url() {
    let dir = make_temp_dir("fp");
    let path = dir.join("sample.txt");
    let ok = dialog_file_path_to_pathbuf(FilePath::Path(path.clone())).expect("valid path");
    assert_eq!(
        ok,
        crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&path)
    );

    let invalid = FilePath::Url("https://example.com/not-a-local-path".parse().unwrap());
    let err = dialog_file_path_to_pathbuf(invalid).unwrap_err();
    assert!(err.contains("FS_SCOPE_DENIED"), "{err}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn pick_callbacks_handle_none_empty_dropped_and_invalid_url() {
    let (_tx_drop, rx_drop) = tokio::sync::oneshot::channel();
    drop(_tx_drop);
    let dropped = await_single_pick(rx_drop).await.unwrap_err();
    assert!(dropped.contains("cancelled"), "{dropped}");

    let (_tx_drop_m, rx_drop_m) = tokio::sync::oneshot::channel();
    drop(_tx_drop_m);
    let dropped_multi = await_multiple_pick(rx_drop_m).await.unwrap_err();
    assert!(dropped_multi.contains("cancelled"), "{dropped_multi}");

    let (tx_none, rx_none) = tokio::sync::oneshot::channel();
    let _ = tx_none.send(None);
    assert_eq!(await_single_pick(rx_none).await.unwrap(), None);

    let (tx_m_none, rx_m_none) = tokio::sync::oneshot::channel();
    let _ = tx_m_none.send(None);
    assert_eq!(await_multiple_pick(rx_m_none).await.unwrap(), None);

    let (tx_empty, rx_empty) = tokio::sync::oneshot::channel();
    let _ = tx_empty.send(Some(vec![]));
    assert_eq!(await_multiple_pick(rx_empty).await.unwrap(), None);

    let (tx_bad, rx_bad) = tokio::sync::oneshot::channel();
    let _ = tx_bad.send(Some(vec![FilePath::Url(
        "https://example.com/bad".parse().unwrap(),
    )]));
    let bad = await_multiple_pick(rx_bad).await.unwrap_err();
    assert!(bad.contains("FS_SCOPE_DENIED"), "{bad}");
}

#[tokio::test]
async fn run_fs_pick_open_and_save_cover_all_modes_and_cancellation() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = make_temp_dir("modes");
    let file_a = dir.join("a.txt");
    let file_b = dir.join("b.txt");
    let save_target = dir.join("out.json");
    std::fs::write(&file_a, "a").unwrap();
    std::fs::write(&file_b, "b").unwrap();

    // Single file open
    let single = run_fs_pick_open(
        mock(MockResponse::Single(Some(FilePath::Path(file_a.clone())))),
        false,
        false,
    )
    .await
    .unwrap();
    assert!(matches!(single, Some(FsPickOpenResult::Single(_))));

    // Single file cancelled
    assert_eq!(
        run_fs_pick_open(mock(MockResponse::Single(None)), false, false)
            .await
            .unwrap(),
        None
    );

    // Multi file open
    let multi = run_fs_pick_open(
        mock(MockResponse::Multiple(Some(vec![
            FilePath::Path(file_a.clone()),
            FilePath::Path(file_b.clone()),
        ]))),
        false,
        true,
    )
    .await
    .unwrap();
    assert!(matches!(multi, Some(FsPickOpenResult::Multiple(v)) if v.len() == 2));

    // Multi file cancelled
    assert_eq!(
        run_fs_pick_open(mock(MockResponse::Multiple(Some(vec![]))), false, true)
            .await
            .unwrap(),
        None
    );

    // Single dir open + cancelled
    #[cfg(desktop)]
    {
        let single_dir = run_fs_pick_open(
            mock(MockResponse::Single(Some(FilePath::Path(dir.clone())))),
            true,
            false,
        )
        .await
        .unwrap();
        assert!(matches!(single_dir, Some(FsPickOpenResult::Single(_))));

        assert_eq!(
            run_fs_pick_open(mock(MockResponse::Single(None)), true, false)
                .await
                .unwrap(),
            None
        );

        let multi_dir = run_fs_pick_open(
            mock(MockResponse::Multiple(Some(vec![FilePath::Path(
                dir.clone(),
            )]))),
            true,
            true,
        )
        .await
        .unwrap();
        assert!(matches!(multi_dir, Some(FsPickOpenResult::Multiple(v)) if v.len() == 1));

        assert_eq!(
            run_fs_pick_open(mock(MockResponse::Multiple(None)), true, true)
                .await
                .unwrap(),
            None
        );
    }

    // Save file + cancelled + wrong kind error
    let saved = run_fs_pick_save(mock(MockResponse::Single(Some(FilePath::Path(
        save_target,
    )))))
    .await
    .unwrap();
    assert!(saved.is_some());
    assert_eq!(
        run_fs_pick_save(mock(MockResponse::Single(None)))
            .await
            .unwrap(),
        None
    );
    let err_dir_as_file = run_fs_pick_save(mock(MockResponse::Single(Some(FilePath::Path(
        dir.clone(),
    )))))
    .await
    .unwrap_err();
    assert!(!err_dir_as_file.is_empty());

    // Error propagation inside grant_picked_open_paths
    let err_grant = grant_picked_open_paths(vec![dir.clone()], false).unwrap_err();
    assert!(!err_grant.is_empty());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn run_fs_pick_open_and_save_propagate_url_and_wrong_kind_errors() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = make_temp_dir("err-prop");
    let file = dir.join("item.txt");
    std::fs::write(&file, "x").expect("write");
    let bad_url = || FilePath::Url("https://example.com/nope".parse().expect("valid url"));

    #[cfg(desktop)]
    {
        // Multi dir: bad URL & file-as-dir
        assert!(run_fs_pick_open(
            mock(MockResponse::Multiple(Some(vec![bad_url()]))),
            true,
            true
        )
        .await
        .is_err());
        assert!(run_fs_pick_open(
            mock(MockResponse::Multiple(Some(vec![FilePath::Path(
                file.clone(),
            )]))),
            true,
            true,
        )
        .await
        .is_err());

        // Single dir: bad URL & file-as-dir
        assert!(
            run_fs_pick_open(mock(MockResponse::Single(Some(bad_url()))), true, false)
                .await
                .is_err()
        );
        assert!(run_fs_pick_open(
            mock(MockResponse::Single(Some(FilePath::Path(file.clone())))),
            true,
            false,
        )
        .await
        .is_err());
    }

    // Multi file: bad URL & dir-as-file
    assert!(run_fs_pick_open(
        mock(MockResponse::Multiple(Some(vec![bad_url()]))),
        false,
        true
    )
    .await
    .is_err());
    assert!(run_fs_pick_open(
        mock(MockResponse::Multiple(Some(vec![FilePath::Path(
            dir.clone(),
        )]))),
        false,
        true,
    )
    .await
    .is_err());

    // Single file: bad URL & dir-as-file
    assert!(
        run_fs_pick_open(mock(MockResponse::Single(Some(bad_url()))), false, false)
            .await
            .is_err()
    );
    assert!(run_fs_pick_open(
        mock(MockResponse::Single(Some(FilePath::Path(dir.clone())))),
        false,
        false,
    )
    .await
    .is_err());

    // Save: bad URL
    assert!(
        run_fs_pick_save(mock(MockResponse::Single(Some(bad_url()))))
            .await
            .is_err()
    );

    let _ = std::fs::remove_dir_all(&dir);
}
