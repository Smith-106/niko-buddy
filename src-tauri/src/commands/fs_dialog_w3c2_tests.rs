// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use tauri::test::{mock_builder, mock_context, noop_assets};

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-fs-dialog-w3c2-{label}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[test]
fn build_file_dialog_works_without_main_window_and_covers_default_path_variants() {
    let dir = make_temp_dir("no-win");
    let existing_file = dir.join("existing.md");
    std::fs::write(&existing_file, "draft").expect("write file");
    let missing_file = dir.join("new-draft.md");

    // Deliberately build mock app WITHOUT creating a "main" window so the None branch is exercised.
    let app = mock_builder()
        .plugin(tauri_plugin_dialog::init())
        .build(mock_context(noop_assets()))
        .expect("build mock app without window");

    let filters = [
        FsPickFilter {
            name: "Markdown".to_string(),
            extensions: vec!["md".to_string(), "mdx".to_string()],
        },
        FsPickFilter {
            name: "All".to_string(),
            extensions: vec!["*".to_string()],
        },
    ];

    // None default_path, no title, multiple filters.
    let _b_none = build_file_dialog(app.handle(), None, None, Some(&filters), false);
    // Relative file name only -> directory: None, file_name: Some(...)
    let _b_name_only =
        build_file_dialog(app.handle(), Some("Export"), Some("book.epub"), None, false);
    // Existing dir in dir mode -> directory: Some(dir), file_name: None
    let dir_str = dir.to_string_lossy().into_owned();
    let _b_dir = build_file_dialog(
        app.handle(),
        Some("Pick Folder"),
        Some(&dir_str),
        None,
        true,
    );
    // Existing file in file mode -> directory: Some(parent), file_name: Some(name)
    let file_str = existing_file.to_string_lossy().into_owned();
    let _b_file = build_file_dialog(app.handle(), Some("Open"), Some(&file_str), None, false);
    // Missing file under existing dir in dir mode -> directory: Some(parent), file_name: None
    let missing_str = missing_file.to_string_lossy().into_owned();
    let _b_missing_dir =
        build_file_dialog(app.handle(), Some("Save"), Some(&missing_str), None, true);
    // Whitespace default path -> DefaultPathParts::default()
    let _b_blank = build_file_dialog(app.handle(), Some("   "), Some("   "), Some(&[]), false);

    // Direct apply_default_path coverage with mock dialog builder (never invokes OS UI).
    use tauri_plugin_dialog::DialogExt;
    let b1 = apply_default_path(app.dialog().file(), None, false);
    let _ = apply_default_path(b1, Some("standalone.txt"), false);
    let _ = apply_default_path(app.dialog().file(), Some(&file_str), false);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn classify_default_path_covers_blank_trailing_backslash_and_dir_mode() {
    let dir = make_temp_dir("classify-extra");
    assert_eq!(
        classify_default_path("", false),
        DefaultPathParts::default()
    );
    assert_eq!(
        classify_default_path("   \t  ", true),
        DefaultPathParts::default()
    );

    let trailing_bs = format!(r"{}\sub\", dir.display());
    let parts_bs = classify_default_path(&trailing_bs, false);
    assert_eq!(parts_bs.file_name, None);

    let missing_under_dir = dir.join("future-name");
    let parts_dir_mode = classify_default_path(&missing_under_dir.to_string_lossy(), true);
    assert_eq!(parts_dir_mode.file_name, None);
    assert!(parts_dir_mode.directory.is_some());

    let parts_rel_file = classify_default_path("notes.md", false);
    assert_eq!(parts_rel_file.directory, None);
    assert_eq!(parts_rel_file.file_name.as_deref(), Some("notes.md"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn dialog_option_and_result_serde_roundtrip() {
    let open_json = r#"{
        "title": "Select chapter",
        "defaultPath": "/tmp/ch1.md",
        "filters": [{ "name": "MD", "extensions": ["md"] }],
        "directory": false,
        "multiple": true
    }"#;
    let open_opts: FsPickOpenOptions = serde_json::from_str(open_json).expect("deserialize open");
    assert_eq!(open_opts.title.as_deref(), Some("Select chapter"));
    assert_eq!(open_opts.multiple, Some(true));
    assert_eq!(open_opts.filters.as_ref().map(Vec::len), Some(1));

    let save_json = r#"{ "title": "Save", "defaultPath": "/tmp/out.pdf" }"#;
    let save_opts: FsPickSaveOptions = serde_json::from_str(save_json).expect("deserialize save");
    assert_eq!(save_opts.default_path.as_deref(), Some("/tmp/out.pdf"));
    assert!(save_opts.filters.is_none());

    assert_eq!(
        serde_json::to_value(FsPickOpenResult::Single("/a.md".into())).unwrap(),
        serde_json::json!("/a.md")
    );
    assert_eq!(
        serde_json::to_value(FsPickOpenResult::Multiple(vec!["/a.md".into()])).unwrap(),
        serde_json::json!(["/a.md"])
    );
}

#[cfg(unix)]
#[test]
fn grant_picked_paths_reject_symlinks_on_unix() {
    use std::os::unix::fs::symlink;
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = make_temp_dir("symlink");
    let real_file = dir.join("real.txt");
    let link_file = dir.join("link.txt");
    std::fs::write(&real_file, "ok").expect("write");
    symlink(&real_file, &link_file).expect("symlink");

    assert!(grant_picked_open_path(&link_file, false).is_err());
    assert!(grant_picked_save_path(&link_file).is_err());
    assert!(grant_picked_open_paths(vec![link_file], false).is_err());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn w3c10_dialog_types_derives_and_default_path_coverage() {
    let filter = FsPickFilter {
        name: "Markdown".into(),
        extensions: vec!["md".into()],
    };
    let filter_clone = filter.clone();
    assert!(format!("{filter_clone:?}").contains("Markdown"));

    let open_opts = FsPickOpenOptions {
        title: Some("Open".into()),
        default_path: Some("/tmp/ch1.md".into()),
        filters: Some(vec![filter]),
        directory: Some(false),
        multiple: Some(false),
    };
    let open_clone = open_opts.clone();
    assert!(format!("{open_clone:?}").contains("Open"));

    let save_default = FsPickSaveOptions::default();
    let save_clone = save_default.clone();
    assert!(format!("{save_clone:?}").contains("FsPickSaveOptions"));

    let r1 = FsPickOpenResult::Single("/a.md".into());
    let r1_clone = r1.clone();
    assert_eq!(r1, r1_clone);
    assert!(format!("{r1:?}").contains("/a.md"));

    let r2 = FsPickOpenResult::Multiple(vec!["/a.md".into(), "/b.md".into()]);
    let r2_clone = r2.clone();
    assert_eq!(r2, r2_clone);
    assert_ne!(r1, r2);
    assert!(format!("{r2:?}").contains("/b.md"));

    let parts = DefaultPathParts {
        directory: Some(PathBuf::from("/tmp")),
        file_name: Some("out.md".into()),
    };
    let parts_clone = parts.clone();
    assert_eq!(parts, parts_clone);
    assert!(format!("{parts:?}").contains("out.md"));
}
