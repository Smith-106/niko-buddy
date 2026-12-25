// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use tauri_plugin_dialog::FilePath;

enum StubReply {
    Single(Option<FilePath>),
    Multiple(Option<Vec<FilePath>>),
}

struct StubLauncher {
    reply: StubReply,
}

impl FileDialogLauncher for StubLauncher {
    #[cfg(desktop)]
    fn pick_folders(self: Box<Self>, on_done: MultiPickCallback) {
        match self.reply {
            StubReply::Multiple(v) => on_done(v),
            StubReply::Single(_) => panic!("expected multiple reply for pick_folders"),
        }
    }

    #[cfg(desktop)]
    fn pick_folder(self: Box<Self>, on_done: SinglePickCallback) {
        match self.reply {
            StubReply::Single(v) => on_done(v),
            StubReply::Multiple(_) => panic!("expected single reply for pick_folder"),
        }
    }

    fn pick_files(self: Box<Self>, on_done: MultiPickCallback) {
        match self.reply {
            StubReply::Multiple(v) => on_done(v),
            StubReply::Single(_) => panic!("expected multiple reply for pick_files"),
        }
    }

    fn pick_file(self: Box<Self>, on_done: SinglePickCallback) {
        match self.reply {
            StubReply::Single(v) => on_done(v),
            StubReply::Multiple(_) => panic!("expected single reply for pick_file"),
        }
    }

    fn save_file(self: Box<Self>, on_done: SinglePickCallback) {
        match self.reply {
            StubReply::Single(v) => on_done(v),
            StubReply::Multiple(_) => panic!("expected single reply for save_file"),
        }
    }
}

fn stub(reply: StubReply) -> Box<dyn FileDialogLauncher + Send> {
    Box::new(StubLauncher { reply })
}

fn make_temp_dir(label: &str) -> PathBuf {
    let raw = std::env::temp_dir().join(format!(
        "nb-fs-dialog-w3c3-{label}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&raw).expect("create temp dir");
    let canon = std::fs::canonicalize(&raw).unwrap_or(raw);
    crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon)
}

fn assert_send_static<T: Send + 'static>(_: &T) {}

#[test]
fn prepare_fs_pick_open_and_save_forward_defaults_and_options() {
    let mut seen_open = Vec::new();
    let (_, is_dir_default, is_multi_default) = prepare_fs_pick_open(None, &mut |opts, is_dir| {
        seen_open.push((opts.title.clone(), opts.default_path.clone(), is_dir));
        stub(StubReply::Single(None))
    });
    assert!(!is_dir_default);
    assert!(!is_multi_default);
    assert_eq!(seen_open, vec![(None, None, false)]);

    let open_opts = FsPickOpenOptions {
        title: Some("Pick Folders".to_string()),
        default_path: Some("/tmp".to_string()),
        filters: Some(vec![FsPickFilter {
            name: "MD".to_string(),
            extensions: vec!["md".to_string()],
        }]),
        directory: Some(true),
        multiple: Some(true),
    };
    let (_, is_dir, is_multi) = prepare_fs_pick_open(Some(open_opts), &mut |opts, is_dir| {
        assert_eq!(opts.title.as_deref(), Some("Pick Folders"));
        assert_eq!(opts.default_path.as_deref(), Some("/tmp"));
        assert_eq!(opts.filters.as_ref().map(Vec::len), Some(1));
        assert!(is_dir);
        stub(StubReply::Multiple(None))
    });
    assert!(is_dir);
    assert!(is_multi);

    let mut seen_save = Vec::new();
    let _ = prepare_fs_pick_save(None, &mut |opts| {
        seen_save.push((opts.title.clone(), opts.default_path.clone()));
        stub(StubReply::Single(None))
    });
    let _ = prepare_fs_pick_save(
        Some(FsPickSaveOptions {
            title: Some("Export".to_string()),
            default_path: Some("book.epub".to_string()),
            filters: None,
        }),
        &mut |opts| {
            seen_save.push((opts.title.clone(), opts.default_path.clone()));
            stub(StubReply::Single(None))
        },
    );
    assert_eq!(
        seen_save,
        vec![
            (None, None),
            (Some("Export".to_string()), Some("book.epub".to_string()))
        ]
    );
}

#[tokio::test]
async fn prepare_then_run_fs_pick_open_and_save_grant_exact_scope() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = make_temp_dir("prep-run");
    let file_a = dir.join("a.md");
    let file_b = dir.join("b.md");
    let save_out = dir.join("out.md");
    std::fs::write(&file_a, "a").expect("write a");
    std::fs::write(&file_b, "b").expect("write b");

    // Single file open via prepare + run.
    let (launcher, is_dir, is_multi) = prepare_fs_pick_open(None, &mut |_, _| {
        stub(StubReply::Single(Some(FilePath::Path(file_a.clone()))))
    });
    let res = run_fs_pick_open(launcher, is_dir, is_multi)
        .await
        .expect("single open ok");
    assert!(matches!(res, Some(FsPickOpenResult::Single(_))));

    // Multi file open via prepare + run.
    let (launcher, is_dir, is_multi) = prepare_fs_pick_open(
        Some(FsPickOpenOptions {
            multiple: Some(true),
            ..Default::default()
        }),
        &mut |_, _| {
            stub(StubReply::Multiple(Some(vec![
                FilePath::Path(file_a.clone()),
                FilePath::Path(file_b.clone()),
            ])))
        },
    );
    let multi = run_fs_pick_open(launcher, is_dir, is_multi)
        .await
        .expect("multi open ok");
    assert!(matches!(multi, Some(FsPickOpenResult::Multiple(v)) if v.len() == 2));

    // Save file via prepare + run grants exact file.
    let save_launcher = prepare_fs_pick_save(None, &mut |_| {
        stub(StubReply::Single(Some(FilePath::Path(save_out.clone()))))
    });
    let saved = run_fs_pick_save(save_launcher).await.expect("save ok");
    assert!(saved.is_some());

    // Cancellation returns Ok(None).
    let cancel_launcher = prepare_fs_pick_save(None, &mut |_| stub(StubReply::Single(None)));
    assert_eq!(run_fs_pick_save(cancel_launcher).await.unwrap(), None);

    // Single & multi folder open + cancel paths on desktop.
    #[cfg(desktop)]
    {
        let (l_dir_one, is_dir, is_multi) = prepare_fs_pick_open(
            Some(FsPickOpenOptions {
                directory: Some(true),
                multiple: Some(false),
                ..Default::default()
            }),
            &mut |_, _| stub(StubReply::Single(Some(FilePath::Path(dir.clone())))),
        );
        assert!(matches!(
            run_fs_pick_open(l_dir_one, is_dir, is_multi).await.unwrap(),
            Some(FsPickOpenResult::Single(_))
        ));

        let (l_dir_cancel, is_dir, is_multi) = prepare_fs_pick_open(
            Some(FsPickOpenOptions {
                directory: Some(true),
                multiple: Some(false),
                ..Default::default()
            }),
            &mut |_, _| stub(StubReply::Single(None)),
        );
        assert_eq!(
            run_fs_pick_open(l_dir_cancel, is_dir, is_multi)
                .await
                .unwrap(),
            None
        );

        let (l_dirs_multi, is_dir, is_multi) = prepare_fs_pick_open(
            Some(FsPickOpenOptions {
                directory: Some(true),
                multiple: Some(true),
                ..Default::default()
            }),
            &mut |_, _| stub(StubReply::Multiple(Some(vec![FilePath::Path(dir.clone())]))),
        );
        assert!(matches!(
            run_fs_pick_open(l_dirs_multi, is_dir, is_multi)
                .await
                .unwrap(),
            Some(FsPickOpenResult::Multiple(v)) if v.len() == 1
        ));

        let (l_dirs_cancel, is_dir, is_multi) = prepare_fs_pick_open(
            Some(FsPickOpenOptions {
                directory: Some(true),
                multiple: Some(true),
                ..Default::default()
            }),
            &mut |_, _| stub(StubReply::Multiple(None)),
        );
        assert_eq!(
            run_fs_pick_open(l_dirs_cancel, is_dir, is_multi)
                .await
                .unwrap(),
            None
        );
    }

    // File single & multi cancellations return Ok(None).
    let (l_file_cancel, is_dir, is_multi) =
        prepare_fs_pick_open(None, &mut |_, _| stub(StubReply::Single(None)));
    assert_eq!(
        run_fs_pick_open(l_file_cancel, is_dir, is_multi)
            .await
            .unwrap(),
        None
    );
    let (l_files_cancel, is_dir, is_multi) = prepare_fs_pick_open(
        Some(FsPickOpenOptions {
            multiple: Some(true),
            ..Default::default()
        }),
        &mut |_, _| stub(StubReply::Multiple(None)),
    );
    assert_eq!(
        run_fs_pick_open(l_files_cancel, is_dir, is_multi)
            .await
            .unwrap(),
        None
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn pick_callbacks_dyn_return_send_static_futures() {
    let (tx_s, rx_s) = tokio::sync::oneshot::channel();
    let _ = tx_s.send(Some(FilePath::Path(PathBuf::from("sample.md"))));
    let f_single = await_single_pick(rx_s);
    assert_send_static(&f_single);
    assert_eq!(f_single.await.unwrap(), Some(PathBuf::from("sample.md")));

    let (tx_m, rx_m) = tokio::sync::oneshot::channel();
    let _ = tx_m.send(Some(vec![FilePath::Path(PathBuf::from("a.md"))]));
    let f_multi = await_multiple_pick(rx_m);
    assert_send_static(&f_multi);
    assert_eq!(f_multi.await.unwrap(), Some(vec![PathBuf::from("a.md")]));

    let (tx_drop, rx_drop) = tokio::sync::oneshot::channel();
    drop(tx_drop);
    let f_drop = await_single_pick(rx_drop);
    assert_send_static(&f_drop);
    assert!(f_drop.await.is_err());

    let (tx_empty, rx_empty) = tokio::sync::oneshot::channel();
    let _ = tx_empty.send(Some(vec![]));
    let f_empty = await_multiple_pick(rx_empty);
    assert_send_static(&f_empty);
    assert_eq!(f_empty.await.unwrap(), None);

    let (tx_mdrop, rx_mdrop) = tokio::sync::oneshot::channel();
    drop(tx_mdrop);
    assert!(await_multiple_pick(rx_mdrop).await.is_err());

    let (tx_mnone, rx_mnone) = tokio::sync::oneshot::channel();
    let _ = tx_mnone.send(None);
    assert_eq!(await_multiple_pick(rx_mnone).await.unwrap(), None);
}

#[test]
fn open_and_save_dialog_launchers_build_with_mock_runtime() {
    let (app, _win) =
        crate::tauri_test_harness::build_mock_app(|b| b.plugin(tauri_plugin_dialog::init()));
    let dir = make_temp_dir("launcher-mock");

    let (_open_default, is_dir, is_multi) = open_dialog_launcher(app.handle(), None);
    assert!(!is_dir);
    assert!(!is_multi);

    let (_open_custom, is_dir2, is_multi2) = open_dialog_launcher(
        app.handle(),
        Some(FsPickOpenOptions {
            title: Some("Open".to_string()),
            default_path: Some(dir.to_string_lossy().into_owned()),
            filters: Some(vec![FsPickFilter {
                name: "Markdown".to_string(),
                extensions: vec!["md".to_string()],
            }]),
            directory: Some(true),
            multiple: Some(true),
        }),
    );
    assert!(is_dir2);
    assert!(is_multi2);

    let _save = save_dialog_launcher(
        app.handle(),
        Some(FsPickSaveOptions {
            title: Some("Save".to_string()),
            default_path: Some(dir.join("out.md").to_string_lossy().into_owned()),
            filters: None,
        }),
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn classify_default_path_covers_nonexistent_trailing_and_unix_dotdot() {
    let dir = make_temp_dir("classify");
    let file = dir.join("doc.md");
    std::fs::write(&file, "x").expect("write");

    assert_eq!(
        classify_default_path("   ", false),
        DefaultPathParts::default()
    );
    assert_eq!(
        classify_default_path(&dir.to_string_lossy(), false),
        DefaultPathParts {
            directory: Some(dir.clone()),
            file_name: None,
        }
    );
    let missing_file = dir.join("new.md");
    assert_eq!(
        classify_default_path(&missing_file.to_string_lossy(), false),
        DefaultPathParts {
            directory: Some(dir.clone()),
            file_name: Some("new.md".to_string()),
        }
    );
    assert_eq!(
        classify_default_path(&missing_file.to_string_lossy(), true),
        DefaultPathParts {
            directory: Some(dir.clone()),
            file_name: None,
        }
    );
    let trailing_slash = format!("{}/", missing_file.to_string_lossy());
    assert_eq!(
        classify_default_path(&trailing_slash, false),
        DefaultPathParts {
            directory: Some(dir.clone()),
            file_name: None,
        }
    );
    assert_eq!(
        classify_default_path("new-book.md", false),
        DefaultPathParts {
            directory: None,
            file_name: Some("new-book.md".to_string()),
        }
    );

    #[cfg(unix)]
    {
        let dotdot = format!("{}/..", file.display());
        let parts = classify_default_path(&dotdot, false);
        assert_eq!(parts.directory, Some(file));
        assert_eq!(parts.file_name, None);
    }

    let _ = std::fs::remove_dir_all(&dir);
}
