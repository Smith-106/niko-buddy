// SPDX-License-Identifier: GPL-3.0-only

//! 运行时分发形态探测命令（安装版 vs 便携版）。
//!
//! 便携版构建由 `scripts/build-portable.mjs` 生成同目录 `version-info.json`
//! （含 `"portableExe"` / `"profile"` 字段），或由用户手动放置 `.portable` 标记文件。
//! 前端更新器据此拦截不支持的 NSIS 原地覆盖安装，改为引导前往 GitHub Releases 手动下载便携包。

use std::path::{Path, PathBuf};
#[cfg(not(test))]
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

const VERSION_INFO_FILENAME: &str = "version-info.json";
const PORTABLE_MARKER_FILENAME: &str = ".portable";
const PORTABLE_DATA_SUBDIR: &str = "data";
const DISTRIBUTION_MODE_PORTABLE: &str = "portable";
const DISTRIBUTION_MODE_INSTALLED: &str = "installed";

/// 便携版数据目录早期探测结果（供 `lib.rs`、`local_index_store.rs` 共享）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortableDataDirProbe {
    pub is_portable: bool,
    pub data_dir: Option<PathBuf>,
    pub read_only_fallback: bool,
}

#[cfg(not(test))]
static PORTABLE_DATA_DIR_CACHE: OnceLock<PortableDataDirProbe> = OnceLock::new();

fn is_dir_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe_path = dir.join(format!(
        ".portable-write-probe-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_path)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe_path);
            true
        }
        Err(_) => false,
    }
}

/// 在指定可执行文件目录探测便携模式并解析可写的 `<exe_dir>/data/` 目录。
///
/// 若为便携模式但介质只读，则记录警告并返回 `read_only_fallback = true`、`data_dir = None`。
pub fn probe_portable_data_dir_in_dir(exe_dir: &Path) -> PortableDataDirProbe {
    let info = detect_portable_runtime_in_dir(exe_dir);
    if !info.is_portable {
        return PortableDataDirProbe {
            is_portable: false,
            data_dir: None,
            read_only_fallback: false,
        };
    }
    let candidate = exe_dir.join(PORTABLE_DATA_SUBDIR);
    if is_dir_writable(&candidate) {
        PortableDataDirProbe {
            is_portable: true,
            data_dir: Some(candidate),
            read_only_fallback: false,
        }
    } else {
        log::warn!(
            "[app_runtime_info] portable mode detected in '{}' but '{}' is not writable; falling back to host data directory",
            exe_dir.display(),
            candidate.display()
        );
        PortableDataDirProbe {
            is_portable: true,
            data_dir: None,
            read_only_fallback: true,
        }
    }
}

/// 进程级便携数据目录探测（启动早期与插件初始化前可安全调用；测试构建默认禁用以防读取 cargo test 目录）。
pub fn resolve_portable_data_dir() -> Option<PathBuf> {
    #[cfg(test)]
    {
        None
    }
    #[cfg(not(test))]
    {
        PORTABLE_DATA_DIR_CACHE
            .get_or_init(|| {
                let Some(exe_dir) = std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(Path::to_path_buf))
                else {
                    return PortableDataDirProbe {
                        is_portable: false,
                        data_dir: None,
                        read_only_fallback: false,
                    };
                };
                probe_portable_data_dir_in_dir(&exe_dir)
            })
            .data_dir
            .clone()
    }
}

/// 桌面端运行时分发形态元数据。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppRuntimeInfo {
    pub is_portable: bool,
    pub distribution_mode: String,
    pub version_info_path: Option<String>,
}

/// 便携版目录探测结果别名。
pub type PortableRuntimeInfo = AppRuntimeInfo;

fn has_portable_manifest_keys(value: &serde_json::Value) -> bool {
    value.as_object().is_some_and(|obj| {
        obj.get("portableExe").is_some_and(|v| !v.is_null())
            || obj.get("profile").is_some_and(|v| !v.is_null())
    })
}

/// 在指定可执行文件目录中探测便携版标记。
///
/// 判定规则：
/// 1. 存在 `version-info.json` 且其合法 JSON 对象含非空 `"portableExe"` 或 `"profile"` 字段；
/// 2. 或存在 `.portable` 标记文件。
///
/// 任意 IO 或 JSON 解析失败均记录警告并安全降级，绝不 panic。
pub fn detect_portable_runtime_in_dir(exe_dir: &Path) -> PortableRuntimeInfo {
    let version_info_path = exe_dir.join(VERSION_INFO_FILENAME);
    if version_info_path.is_file() {
        match std::fs::read_to_string(&version_info_path) {
            Ok(raw) => match serde_json::from_str::<serde_json::Value>(&raw) {
                Ok(parsed) => {
                    if has_portable_manifest_keys(&parsed) {
                        return AppRuntimeInfo {
                            is_portable: true,
                            distribution_mode: DISTRIBUTION_MODE_PORTABLE.to_string(),
                            version_info_path: Some(
                                version_info_path.to_string_lossy().into_owned(),
                            ),
                        };
                    }
                }
                Err(err) => {
                    log::warn!(
                        "[app_runtime_info] failed to parse {}: {err}",
                        version_info_path.display()
                    );
                }
            },
            Err(err) => {
                log::warn!(
                    "[app_runtime_info] failed to read {}: {err}",
                    version_info_path.display()
                );
            }
        }
    }

    let portable_marker = exe_dir.join(PORTABLE_MARKER_FILENAME);
    if portable_marker.is_file() {
        return AppRuntimeInfo {
            is_portable: true,
            distribution_mode: DISTRIBUTION_MODE_PORTABLE.to_string(),
            version_info_path: None,
        };
    }

    AppRuntimeInfo {
        is_portable: false,
        distribution_mode: DISTRIBUTION_MODE_INSTALLED.to_string(),
        version_info_path: None,
    }
}

/// 返回当前桌面应用运行时分发形态信息（经 `panic_guard::run_guarded` 保护）。
#[tauri::command]
pub fn get_app_runtime_info() -> Result<AppRuntimeInfo, String> {
    crate::panic_guard::run_guarded("get_app_runtime_info", || {
        let exe_path = std::env::current_exe().ctx("Failed to resolve current executable path")?;
        let exe_dir = exe_path
            .parent()
            .ok_or_msg("Failed to resolve executable parent directory")?;
        Ok(detect_portable_runtime_in_dir(exe_dir))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct TempTestDir {
        path: PathBuf,
    }

    impl TempTestDir {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "niko-buddy-app-runtime-info-{label}-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self { path: dir }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn detects_portable_via_version_info_with_portable_exe() {
        let temp = TempTestDir::new("portable-exe");
        let manifest_path = temp.path().join("version-info.json");
        std::fs::write(
            &manifest_path,
            r#"{"productName":"Niko Buddy","version":"2.51.0","portableExe":"D:\\portable\\niko-buddy.exe"}"#,
        )
        .expect("write version-info.json");

        let info = detect_portable_runtime_in_dir(temp.path());
        assert!(info.is_portable);
        assert_eq!(info.distribution_mode, "portable");
        assert_eq!(
            info.version_info_path.as_deref(),
            Some(manifest_path.to_string_lossy().as_ref())
        );
    }

    #[test]
    fn detects_portable_via_version_info_with_profile_only() {
        let temp = TempTestDir::new("profile-only");
        let manifest_path = temp.path().join("version-info.json");
        std::fs::write(&manifest_path, r#"{"profile":"release"}"#)
            .expect("write version-info.json");

        let info = detect_portable_runtime_in_dir(temp.path());
        assert!(info.is_portable);
        assert_eq!(info.distribution_mode, "portable");
        assert_eq!(
            info.version_info_path.as_deref(),
            Some(manifest_path.to_string_lossy().as_ref())
        );
    }

    #[test]
    fn detects_portable_via_dot_portable_marker_file() {
        let temp = TempTestDir::new("marker");
        std::fs::write(temp.path().join(".portable"), "").expect("write .portable marker");

        let info = detect_portable_runtime_in_dir(temp.path());
        assert!(info.is_portable);
        assert_eq!(info.distribution_mode, "portable");
        assert_eq!(info.version_info_path, None);
    }

    #[test]
    fn detects_installed_when_no_portable_markers_present() {
        let temp = TempTestDir::new("installed");

        let info = detect_portable_runtime_in_dir(temp.path());
        assert!(!info.is_portable);
        assert_eq!(info.distribution_mode, "installed");
        assert_eq!(info.version_info_path, None);
    }

    #[test]
    fn degrades_safely_to_installed_on_corrupted_version_info_json() {
        let temp = TempTestDir::new("corrupted-json");
        std::fs::write(temp.path().join("version-info.json"), "{ invalid json")
            .expect("write corrupted json");

        let info = detect_portable_runtime_in_dir(temp.path());
        assert!(!info.is_portable);
        assert_eq!(info.distribution_mode, "installed");
        assert_eq!(info.version_info_path, None);
    }

    #[test]
    fn degrades_safely_when_version_info_lacks_portable_keys_or_has_null_values() {
        let temp = TempTestDir::new("unrelated-json");
        let manifest_path = temp.path().join("version-info.json");

        std::fs::write(
            &manifest_path,
            r#"{"productName":"Niko Buddy","version":"2.51.0"}"#,
        )
        .expect("write unrelated object");
        let info = detect_portable_runtime_in_dir(temp.path());
        assert!(!info.is_portable);
        assert_eq!(info.distribution_mode, "installed");
        assert_eq!(info.version_info_path, None);

        std::fs::write(&manifest_path, r#"{"portableExe":null,"profile":null}"#)
            .expect("write null keys");
        let null_info = detect_portable_runtime_in_dir(temp.path());
        assert!(!null_info.is_portable);
        assert_eq!(null_info.distribution_mode, "installed");

        std::fs::write(&manifest_path, r#"["not-an-object"]"#).expect("write json array");
        let array_info = detect_portable_runtime_in_dir(temp.path());
        assert!(!array_info.is_portable);
        assert_eq!(array_info.distribution_mode, "installed");
    }

    #[test]
    fn falls_back_to_dot_portable_when_version_info_is_corrupted() {
        let temp = TempTestDir::new("corrupted-plus-marker");
        std::fs::write(temp.path().join("version-info.json"), "{ invalid")
            .expect("write corrupted json");
        std::fs::write(temp.path().join(".portable"), "1").expect("write .portable marker");

        let info = detect_portable_runtime_in_dir(temp.path());
        assert!(info.is_portable);
        assert_eq!(info.distribution_mode, "portable");
        assert_eq!(info.version_info_path, None);
    }

    #[test]
    fn get_app_runtime_info_command_succeeds_and_serializes_expected_fields() {
        let info = get_app_runtime_info().expect("get_app_runtime_info should succeed");
        assert!(
            info.distribution_mode == "portable" || info.distribution_mode == "installed",
            "unexpected distribution_mode: {}",
            info.distribution_mode
        );
        assert_eq!(info.is_portable, info.distribution_mode == "portable");

        let serialized = serde_json::to_value(&info).expect("serialize AppRuntimeInfo");
        let obj = serialized.as_object().expect("serialized JSON object");
        assert!(obj.contains_key("is_portable"));
        assert!(obj.contains_key("distribution_mode"));
        assert!(obj.contains_key("version_info_path"));
    }

    #[test]
    fn probes_portable_data_dir_when_marker_present() {
        let temp = TempTestDir::new("portable-data-dir");
        let installed = probe_portable_data_dir_in_dir(temp.path());
        assert!(!installed.is_portable);
        assert!(installed.data_dir.is_none());
        assert!(!installed.read_only_fallback);

        std::fs::write(temp.path().join(".portable"), "1").expect("write .portable");
        let portable = probe_portable_data_dir_in_dir(temp.path());
        assert!(portable.is_portable);
        assert_eq!(portable.data_dir, Some(temp.path().join("data")));
        assert!(!portable.read_only_fallback);
        assert!(temp.path().join("data").is_dir());
    }
}
