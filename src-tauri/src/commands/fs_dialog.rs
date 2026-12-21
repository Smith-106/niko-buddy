// Copyright (c) 2024 Niko-hub contributors. MIT License.
// SPDX-License-Identifier: MIT

//! 系统原生文件/目录选择对话框及 `FsScope` 精确授权辅助逻辑（从 `commands/fs.rs` 拆分）。

use std::path::{Path, PathBuf};

use crate::err_ctx::OptionCtxExt;

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsPickFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsPickOpenOptions {
    pub title: Option<String>,
    pub default_path: Option<String>,
    pub filters: Option<Vec<FsPickFilter>>,
    pub directory: Option<bool>,
    pub multiple: Option<bool>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsPickSaveOptions {
    pub title: Option<String>,
    pub default_path: Option<String>,
    pub filters: Option<Vec<FsPickFilter>>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(untagged)]
pub enum FsPickOpenResult {
    Single(String),
    Multiple(Vec<String>),
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct DefaultPathParts {
    pub(super) directory: Option<PathBuf>,
    pub(super) file_name: Option<String>,
}

pub(super) fn classify_default_path(raw: &str, is_dir_mode: bool) -> DefaultPathParts {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return DefaultPathParts::default();
    }
    let p = PathBuf::from(trimmed);
    if p.exists() && p.is_dir() {
        return DefaultPathParts {
            directory: Some(p),
            file_name: None,
        };
    }

    let parent = p
        .parent()
        .filter(|par| !par.as_os_str().is_empty() && par.exists());
    let file_name = if is_dir_mode || trimmed.ends_with('/') || trimmed.ends_with('\\') {
        None
    } else {
        p.file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty())
            .map(|name| name.to_string())
            .or_else(|| {
                if parent.is_none() {
                    Some(trimmed.to_string())
                } else {
                    None
                }
            })
    };

    DefaultPathParts {
        directory: parent.map(|dir| dir.to_path_buf()),
        file_name,
    }
}

fn apply_default_path<R: tauri::Runtime>(
    mut builder: tauri_plugin_dialog::FileDialogBuilder<R>,
    raw: Option<&str>,
    is_dir_mode: bool,
) -> tauri_plugin_dialog::FileDialogBuilder<R> {
    let Some(raw_str) = raw else {
        return builder;
    };
    let parts = classify_default_path(raw_str, is_dir_mode);
    if let Some(dir) = parts.directory {
        builder = builder.set_directory(dir);
    }
    if let Some(name) = parts.file_name {
        builder = builder.set_file_name(name);
    }
    builder
}

fn build_file_dialog<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    title: Option<&str>,
    default_path: Option<&str>,
    filters: Option<&[FsPickFilter]>,
    is_dir_mode: bool,
) -> tauri_plugin_dialog::FileDialogBuilder<R> {
    #[cfg(desktop)]
    use tauri::Manager;
    use tauri_plugin_dialog::DialogExt;

    let mut builder = app.dialog().file();
    #[cfg(desktop)]
    if let Some(window) = app.get_webview_window("main") {
        builder = builder.set_parent(&window);
    }
    if let Some(title) = title.map(str::trim).filter(|t| !t.is_empty()) {
        builder = builder.set_title(title);
    }
    builder = apply_default_path(builder, default_path, is_dir_mode);
    if let Some(filters) = filters {
        for filter in filters {
            let exts: Vec<&str> = filter.extensions.iter().map(|s| s.as_str()).collect();
            builder = builder.add_filter(&filter.name, &exts);
        }
    }
    builder
}

fn format_dialog_path(path: &Path) -> String {
    crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(path)
        .to_string_lossy()
        .into_owned()
}

fn dialog_file_path_to_pathbuf(fp: tauri_plugin_dialog::FilePath) -> Result<PathBuf, String> {
    let raw = fp
        .into_path()
        .map_err(|e| format!("FS_SCOPE_DENIED: invalid dialog path ({e})"))?;
    Ok(crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&raw))
}

pub(super) fn grant_picked_open_path(path: &Path, is_dir: bool) -> Result<String, String> {
    if is_dir {
        crate::fs_scope::grant_dir_subtree(path)?;
    } else {
        crate::fs_scope::grant_open_file(path)?;
    }
    Ok(format_dialog_path(path))
}

pub(super) fn grant_picked_open_paths(
    paths: Vec<PathBuf>,
    is_dir: bool,
) -> Result<Vec<String>, String> {
    let mut granted = Vec::with_capacity(paths.len());
    for p in paths {
        granted.push(grant_picked_open_path(&p, is_dir)?);
    }
    Ok(granted)
}

pub(super) fn grant_picked_save_path(path: &Path) -> Result<String, String> {
    crate::fs_scope::grant_save_file(path)?;
    Ok(format_dialog_path(path))
}

fn pick_single_via_callback(
    launch: &mut dyn FnMut(tokio::sync::oneshot::Sender<Option<tauri_plugin_dialog::FilePath>>),
) -> impl std::future::Future<Output = Result<Option<PathBuf>, String>> + Send + 'static {
    let (tx, rx) = tokio::sync::oneshot::channel();
    launch(tx);
    async move {
        let Some(fp) = rx
            .await
            .ok()
            .ok_or_msg("Dialog cancelled or failed to respond")?
        else {
            return Ok(None);
        };
        dialog_file_path_to_pathbuf(fp).map(Some)
    }
}

fn pick_multiple_via_callback(
    launch: &mut dyn FnMut(
        tokio::sync::oneshot::Sender<Option<Vec<tauri_plugin_dialog::FilePath>>>,
    ),
) -> impl std::future::Future<Output = Result<Option<Vec<PathBuf>>, String>> + Send + 'static {
    let (tx, rx) = tokio::sync::oneshot::channel();
    launch(tx);
    async move {
        let Some(fps) = rx
            .await
            .ok()
            .ok_or_msg("Dialog cancelled or failed to respond")?
        else {
            return Ok(None);
        };
        if fps.is_empty() {
            return Ok(None);
        }
        fps.into_iter()
            .map(dialog_file_path_to_pathbuf)
            .collect::<Result<Vec<_>, _>>()
            .map(Some)
    }
}

type SinglePickCallback = Box<dyn FnOnce(Option<tauri_plugin_dialog::FilePath>) + Send>;
type MultiPickCallback = Box<dyn FnOnce(Option<Vec<tauri_plugin_dialog::FilePath>>) + Send>;

trait FileDialogLauncher {
    #[cfg(desktop)]
    fn pick_folders(self: Box<Self>, on_done: MultiPickCallback);
    #[cfg(desktop)]
    fn pick_folder(self: Box<Self>, on_done: SinglePickCallback);
    fn pick_files(self: Box<Self>, on_done: MultiPickCallback);
    fn pick_file(self: Box<Self>, on_done: SinglePickCallback);
    fn save_file(self: Box<Self>, on_done: SinglePickCallback);
}

impl<R: tauri::Runtime> FileDialogLauncher for tauri_plugin_dialog::FileDialogBuilder<R> {
    #[cfg(desktop)]
    fn pick_folders(self: Box<Self>, on_done: MultiPickCallback) {
        tauri_plugin_dialog::FileDialogBuilder::pick_folders(*self, on_done);
    }

    #[cfg(desktop)]
    fn pick_folder(self: Box<Self>, on_done: SinglePickCallback) {
        tauri_plugin_dialog::FileDialogBuilder::pick_folder(*self, on_done);
    }

    fn pick_files(self: Box<Self>, on_done: MultiPickCallback) {
        tauri_plugin_dialog::FileDialogBuilder::pick_files(*self, on_done);
    }

    fn pick_file(self: Box<Self>, on_done: SinglePickCallback) {
        tauri_plugin_dialog::FileDialogBuilder::pick_file(*self, on_done);
    }

    fn save_file(self: Box<Self>, on_done: SinglePickCallback) {
        tauri_plugin_dialog::FileDialogBuilder::save_file(*self, on_done);
    }
}

async fn run_fs_pick_open(
    launcher: Box<dyn FileDialogLauncher + Send>,
    is_dir: bool,
    is_multiple: bool,
) -> Result<Option<FsPickOpenResult>, String> {
    if is_dir {
        #[cfg(desktop)]
        {
            if is_multiple {
                let mut launcher = Some(launcher);
                let fut = pick_multiple_via_callback(&mut |tx| {
                    if let Some(l) = launcher.take() {
                        l.pick_folders(Box::new(move |res| {
                            let _ = tx.send(res);
                        }));
                    }
                });
                let Some(paths) = fut.await? else {
                    return Ok(None);
                };
                let granted = grant_picked_open_paths(paths, true)?;
                return Ok(Some(FsPickOpenResult::Multiple(granted)));
            }
            let mut launcher = Some(launcher);
            let fut = pick_single_via_callback(&mut |tx| {
                if let Some(l) = launcher.take() {
                    l.pick_folder(Box::new(move |res| {
                        let _ = tx.send(res);
                    }));
                }
            });
            let Some(path) = fut.await? else {
                return Ok(None);
            };
            let granted = grant_picked_open_path(&path, true)?;
            return Ok(Some(FsPickOpenResult::Single(granted)));
        }
        #[cfg(not(desktop))]
        {
            let _ = (launcher, is_multiple);
            return Err("Directory picker is only supported on desktop".to_string());
        }
    }

    if is_multiple {
        let mut launcher = Some(launcher);
        let fut = pick_multiple_via_callback(&mut |tx| {
            if let Some(l) = launcher.take() {
                l.pick_files(Box::new(move |res| {
                    let _ = tx.send(res);
                }));
            }
        });
        let Some(paths) = fut.await? else {
            return Ok(None);
        };
        let granted = grant_picked_open_paths(paths, false)?;
        return Ok(Some(FsPickOpenResult::Multiple(granted)));
    }

    let mut launcher = Some(launcher);
    let fut = pick_single_via_callback(&mut |tx| {
        if let Some(l) = launcher.take() {
            l.pick_file(Box::new(move |res| {
                let _ = tx.send(res);
            }));
        }
    });
    let Some(path) = fut.await? else {
        return Ok(None);
    };
    let granted = grant_picked_open_path(&path, false)?;
    Ok(Some(FsPickOpenResult::Single(granted)))
}

async fn run_fs_pick_save(
    launcher: Box<dyn FileDialogLauncher + Send>,
) -> Result<Option<String>, String> {
    let mut launcher = Some(launcher);
    let fut = pick_single_via_callback(&mut |tx| {
        if let Some(l) = launcher.take() {
            l.save_file(Box::new(move |res| {
                let _ = tx.send(res);
            }));
        }
    });
    let Some(path) = fut.await? else {
        return Ok(None);
    };
    let granted = grant_picked_save_path(&path)?;
    Ok(Some(granted))
}

fn prepare_fs_pick_open(
    options: Option<FsPickOpenOptions>,
    make_launcher: &mut dyn FnMut(&FsPickOpenOptions, bool) -> Box<dyn FileDialogLauncher + Send>,
) -> (Box<dyn FileDialogLauncher + Send>, bool, bool) {
    let opts = options.unwrap_or_default();
    let is_dir = opts.directory.unwrap_or(false);
    let is_multiple = opts.multiple.unwrap_or(false);
    let launcher = make_launcher(&opts, is_dir);
    (launcher, is_dir, is_multiple)
}

fn prepare_fs_pick_save(
    options: Option<FsPickSaveOptions>,
    make_launcher: &mut dyn FnMut(&FsPickSaveOptions) -> Box<dyn FileDialogLauncher + Send>,
) -> Box<dyn FileDialogLauncher + Send> {
    let opts = options.unwrap_or_default();
    make_launcher(&opts)
}

pub(super) async fn do_fs_pick_open<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    options: Option<FsPickOpenOptions>,
) -> Result<Option<FsPickOpenResult>, String> {
    let (launcher, is_dir, is_multiple) = prepare_fs_pick_open(options, &mut |opts, is_dir| {
        Box::new(build_file_dialog(
            &app,
            opts.title.as_deref(),
            opts.default_path.as_deref(),
            opts.filters.as_deref(),
            is_dir,
        ))
    });
    run_fs_pick_open(launcher, is_dir, is_multiple).await
}

pub(super) async fn do_fs_pick_save<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    options: Option<FsPickSaveOptions>,
) -> Result<Option<String>, String> {
    let launcher = prepare_fs_pick_save(options, &mut |opts| {
        Box::new(build_file_dialog(
            &app,
            opts.title.as_deref(),
            opts.default_path.as_deref(),
            opts.filters.as_deref(),
            false,
        ))
    });
    run_fs_pick_save(launcher).await
}

#[cfg(test)]
#[path = "fs_dialog_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "fs_dialog_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "fs_dialog_w3c3_tests.rs"]
mod w3c3_tests;
