// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! F-002 技能包**离线协议**：格式契约 + 导出 / 校验 / 安全导入。
//!
//! ## 为什么需要格式契约
//! NB 已有 13 类技能体系（`src/lib/novel/skill-library.ts`、`skill-favorite.ts`、
//! `skill-hub-seed.ts`、`de-ai-skill-library.ts`、`skill-route-registry.ts`），缺的不是
//! 技能而是**可交换的包格式**（subject-matter-expert 结论）。本模块定义包为 zip 容器：
//! `manifest.json` + `skills/<id>/**`，并**复用** TASK-004 的块寻址原语
//! （[`crate::canon::archive`]）与既有 `.sha256` sidecar 范式
//! （[`crate::canon::export`]）——不新增第二套清单/校验体系。
//!
//! ## 硬约束
//! - **C-013**：MUST NOT 以在线市场前缀命名，MUST NOT 提供任何上传 / 下载端点。
//!   本模块只做**本地文件**读写：一个 `bundle_path` 进，一个目录出，零网络。
//! - **C-007 / G-6**：可执行脚本通道整体否决——包内可执行扩展名**一律**拒绝导入，
//!   且不提供任何自动执行路径；扩展名 allowlist 为 `.md/.txt/.json/.yaml/.csv/.png/.svg`。
//! - **`allowlist` 强制**：技能必须声明 `readable_state[]` 与 `writable_artifacts[]`
//!   （字段缺失即整包拒绝）；技能 MUST NOT 覆盖 C-003 门控优先级
//!   （`Consistency(P0) > Anti-AI(P1) > Quality(P2)`）。
//! - **默认不可信**：导入器对 `trust_level` **盖章**为 `untrusted`，不采信包内自述。
//! - **写入权威**：导入前调用 [`may_write`]（TASK-002）；`QM/`、`canon`、
//!   `.novel/status.json` 一律 `Deny`（fail-closed），用户资产域为 `RequireGate`，
//!   由显式 `confirmed` 参数把「导入确认门」变成机械约束。
//!
//! ## 包布局
//! ```text
//! <bundle>.nbskill.zip
//!   manifest.json                     ← 清单（含 content_hash / files[] / allowlist）
//!   skills/<skill_id>/skill.md
//!   skills/<skill_id>/assets/<...>
//! <bundle>.nbskill.zip.sha256         ← manifest 文件字节的 sha256（sidecar 范式）
//! ```
//! `manifest_sha256` 之所以落在 **sidecar** 而非清单字段：清单无法自包含自身哈希
//! （自引用不可能），sidecar 是既有 `write_checksum_sidecar` 的复用处。

use std::path::{Path, PathBuf};

use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::err_ctx::ResultCtxExt;

use super::skill_bundle_declarative::export_declarative_skill_md_impl;
use super::skill_bundle_installed::{list_installed_impl_with_trusted_dirs, mark_reviewed_impl};
#[cfg(test)]
use super::skill_bundle_io::{
    add_trusted_publisher_impl, list_trusted_publishers_impl, revoke_trusted_publisher_impl,
};
use super::skill_bundle_io::{
    add_trusted_publisher_impl_with_dirs, export_impl, import_impl_with_trusted_dirs,
    list_trusted_publishers_merged, revoke_trusted_publisher_impl_with_dirs,
    verify_impl_with_trusted_dirs,
};

use super::skill_bundle_manifest::{
    SkillBundleDeclarativeExportResult, SkillBundleExportResult, SkillBundleImportResult,
    SkillBundleInstalledEntry, SkillBundleReviewResult, SkillBundleVerifyResult,
    TrustedPublisherKey,
};

fn host_trust_dir_from(app_data_dir: Option<PathBuf>) -> Result<PathBuf, String> {
    match app_data_dir {
        Some(dir) => Ok(dir.join("skill_bundle")),
        None => Err(
            "[skill_bundle] failed to resolve host app_data_dir for trusted publishers".to_string(),
        ),
    }
}

fn host_install_root_from(app_data_dir: Option<PathBuf>) -> Result<PathBuf, String> {
    match app_data_dir {
        Some(dir) => Ok(dir.join(".niko-buddy").join("user-assets")),
        None => Err(
            "[skill_bundle] failed to resolve host app_data_dir for user-assets install root"
                .to_string(),
        ),
    }
}

async fn require_unlocked_trust_dir(app_data_dir: Option<PathBuf>) -> Result<PathBuf, String> {
    crate::app_lock::require_unlocked_async().await?;
    host_trust_dir_from(app_data_dir)
}

async fn require_unlocked_install_root(app_data_dir: Option<PathBuf>) -> Result<PathBuf, String> {
    crate::app_lock::require_unlocked_async().await?;
    host_install_root_from(app_data_dir)
}

async fn require_unlocked_dirs(
    app_data_dir: Option<PathBuf>,
) -> Result<(PathBuf, PathBuf), String> {
    crate::app_lock::require_unlocked_async().await?;
    Ok((
        host_trust_dir_from(app_data_dir.clone())?,
        host_install_root_from(app_data_dir)?,
    ))
}

#[cfg(test)]
fn require_host_trust_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    host_trust_dir_from(app.path().app_data_dir().ok())
}

#[cfg(test)]
fn require_host_install_root<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<PathBuf, String> {
    host_install_root_from(app.path().app_data_dir().ok())
}

#[cfg(test)]
async fn require_unlocked_and_host_trust_dir<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<PathBuf, String> {
    require_unlocked_trust_dir(app.path().app_data_dir().ok()).await
}

#[cfg(test)]
async fn require_unlocked_and_host_install_root<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<PathBuf, String> {
    require_unlocked_install_root(app.path().app_data_dir().ok()).await
}

#[cfg(test)]
async fn require_unlocked_and_host_dirs<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<(PathBuf, PathBuf), String> {
    require_unlocked_dirs(app.path().app_data_dir().ok()).await
}

fn normalize_lexical_segments(path: &Path) -> Result<(Option<String>, Vec<String>), String> {
    use std::path::Component;
    #[cfg(windows)]
    let mut prefix: Option<String> = None;
    let mut has_root = false;
    let mut segs: Vec<String> = Vec::new();
    for comp in path.components() {
        match comp {
            #[cfg(windows)]
            Component::Prefix(p) => {
                prefix = Some(p.as_os_str().to_string_lossy().to_ascii_lowercase());
            }
            #[cfg(not(windows))]
            Component::Prefix(_) => {}
            Component::RootDir => {
                has_root = true;
            }
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(format!(
                    "[skill_bundle] dest_root must not contain parent traversal ('..'): {}",
                    path.display()
                ));
            }
            Component::Normal(s) => {
                let raw = s.to_string_lossy();
                if raw.contains('\0') || raw.chars().any(|c| c.is_control()) {
                    return Err("[skill_bundle] dest_root contains control characters".to_string());
                }
                #[cfg(windows)]
                let normalized = raw.to_ascii_lowercase();
                #[cfg(not(windows))]
                let normalized = raw.into_owned();
                segs.push(normalized);
            }
        }
    }
    #[cfg(windows)]
    let root_key = match (prefix, has_root) {
        (Some(p), true) => Some(format!("{p}/")),
        (Some(p), false) => Some(p),
        (None, true) => Some("/".to_string()),
        (None, false) => None,
    };
    #[cfg(not(windows))]
    let root_key = has_root.then(|| "/".to_string());
    Ok((root_key, segs))
}

/// 将调用方传入的 `dest_root` 严格收口至宿主受控 `<app_data_dir>/.niko-buddy/user-assets` 根内。
pub(crate) fn resolve_host_install_dest_root(
    host_install_root: &Path,
    requested_dest_root: &str,
) -> Result<PathBuf, String> {
    let trimmed = requested_dest_root.trim();
    if trimmed.is_empty() {
        return Ok(host_install_root.to_path_buf());
    }
    let req_path = PathBuf::from(trimmed);
    let (host_prefix, host_segs) = normalize_lexical_segments(host_install_root)?;
    let (req_prefix, req_segs) = normalize_lexical_segments(&req_path)?;
    if host_prefix != req_prefix
        || req_segs.len() < host_segs.len()
        || req_segs[..host_segs.len()] != host_segs[..]
    {
        return Err(format!(
            "[skill_bundle] dest_root must stay inside host user-assets root ({}): rejected {}",
            host_install_root.display(),
            req_path.display()
        ));
    }
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(host_install_root, &req_path)
        .ctx("[skill_bundle] symlink rejected in dest_root")?;
    Ok(req_path)
}

/// 将 `installed_dir`（用于人工复核/声明式导出）严格收口为宿主 `<app_data_dir>/.niko-buddy/user-assets` 的真子目录。
pub(crate) fn resolve_host_installed_subdir(
    host_install_root: &Path,
    requested_installed_dir: &str,
) -> Result<PathBuf, String> {
    let trimmed = requested_installed_dir.trim();
    if trimmed.is_empty() {
        return Err("[skill_bundle] installed_dir must not be empty".to_string());
    }
    let resolved = resolve_host_install_dest_root(host_install_root, trimmed)?;
    let (_, host_segs) = normalize_lexical_segments(host_install_root)?;
    let (_, req_segs) = normalize_lexical_segments(&resolved)?;
    if req_segs.len() <= host_segs.len() {
        return Err(format!(
            "[skill_bundle] installed_dir must be a package subdirectory inside host user-assets root ({}): rejected {}",
            host_install_root.display(),
            resolved.display()
        ));
    }
    Ok(resolved)
}

// ── 导出 ───────────────────────────────────────────────────────────────────

/// 导出技能包。
///
/// `source_root` 下的每个 `<skill_id>/` 目录即一个技能（`skill.md` + 可选 assets）。
/// 返回值只含指纹与计数；**不提供任何上传 / 下载端点**（C-013）。
///
/// > 签名偏差说明：任务卡原写 `skill_bundle_export(skill_ids, dest_path)`（2 参），
/// > 但 Rust 侧**不存在**用户技能存储（`rg -ln 'userSkill|user-skill|user_skill'
/// > src-tauri/src/` 命中 0 文件）——技能是前端/TS 概念。故显式传入 `source_root`，
/// > 由调用方（TS 层）决定技能从何而来，避免在 Rust 侧虚构第二份技能真源。
#[tauri::command]
pub async fn skill_bundle_export(
    skill_ids: Vec<String>,
    source_root: String,
    dest_path: String,
) -> Result<SkillBundleExportResult, String> {
    crate::panic_guard::run_guarded_async("skill_bundle_export", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("skill_bundle_export", move || {
            export_impl(&skill_ids, Path::new(&source_root), Path::new(&dest_path))
        })
        .await
    })
    .await
}

// ── 校验 ───────────────────────────────────────────────────────────────────

/// 校验技能包：结构（schema / allowlist / 扩展名）+ 指纹（content_hash / 逐文件）
/// + sidecar（manifest sha256）。
///
/// **不落任何持久产物**（staging 用后即删）。结构性失败经 `rejected` 上报而非 `Err`，
/// 便于 UI 逐条展示拒绝原因。
async fn skill_bundle_verify_inner(
    app_data_dir: Option<PathBuf>,
    bundle_path: String,
) -> Result<SkillBundleVerifyResult, String> {
    let host_trust_dir = require_unlocked_trust_dir(app_data_dir).await?;
    crate::panic_guard::run_guarded_blocking("skill_bundle_verify", move || {
        verify_impl_with_trusted_dirs(Path::new(&bundle_path), &[host_trust_dir.as_path()])
    })
    .await
}

#[tauri::command]
pub async fn skill_bundle_verify<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    bundle_path: String,
    _dest_root: Option<String>,
) -> Result<SkillBundleVerifyResult, String> {
    crate::panic_guard::run_guarded_async(
        "skill_bundle_verify",
        skill_bundle_verify_inner(app.path().app_data_dir().ok(), bundle_path),
    )
    .await
}

// ── 导入 ───────────────────────────────────────────────────────────────────

/// 安全导入技能包。
///
/// 流程：条目守卫 → 清单结构校验 → **写入权威判定** → staging 解压 →
/// 内容指纹 + 逐文件哈希比对 → 版本门 → `trust_level` 盖章 → 原子 promote。
/// 任一步失败即**整体回滚**（staging 删除，不落任何产物）。
///
/// `confirmed` = 用户在导入对话框的逐项确认；`RequireGate` 判定在它为 `false` 时
/// 直接失败，使「确认门」不是 UI 装饰而是机械约束。
pub(crate) type ConfirmFuture<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>>;
pub(crate) type ConfirmFn<'a> =
    Box<dyn FnOnce(&'static str, String) -> ConfirmFuture<'a> + Send + 'a>;

pub(crate) fn format_untrusted_bundle_label(
    manifest: Option<&super::skill_bundle_manifest::SkillBundleManifest>,
    bundle_path: &str,
) -> String {
    match manifest {
        Some(m) => format!("{}@{}", m.id, m.version),
        None => bundle_path.to_string(),
    }
}

pub(crate) fn check_native_confirm_approved(approved: bool) -> Result<(), String> {
    if approved {
        Ok(())
    } else {
        Err("[skill_bundle] user cancelled native trust-store confirmation".to_string())
    }
}

#[cfg(test)]
pub(crate) fn confirm_trust_store_mutation_with(
    title: &str,
    message: &str,
    prompt: &mut dyn FnMut(&str, &str) -> Result<bool, String>,
) -> Result<(), String> {
    check_native_confirm_approved(prompt(title, message)?)
}

fn build_warning_confirm_dialog<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    title: &str,
    message: String,
) -> tauri_plugin_dialog::MessageDialogBuilder<R> {
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancel)
}

fn native_confirm_fn<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> ConfirmFn<'static> {
    let dialog_app = app.clone();
    Box::new(move |title, msg| {
        let a = dialog_app.clone();
        Box::pin(async move {
            let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
            build_warning_confirm_dialog(&a, title, msg).show(move |approved| {
                let _ = tx.send(approved);
            });
            check_native_confirm_approved(rx.await.unwrap_or(false))
        })
    })
}

async fn skill_bundle_import_inner(
    app_data_dir: Option<PathBuf>,
    bundle_path: String,
    dest_root: String,
    confirmed: bool,
    confirm: ConfirmFn<'_>,
) -> Result<SkillBundleImportResult, String> {
    let (host_trust_dir, host_install_root) = require_unlocked_dirs(app_data_dir).await?;
    let safe_dest_root = resolve_host_install_dest_root(&host_install_root, &dest_root)?;
    let pre_bundle = bundle_path.clone();
    let pre_trust = host_trust_dir.clone();
    let pre_verify =
        crate::panic_guard::run_guarded_blocking("skill_bundle_import_preverify", move || {
            verify_impl_with_trusted_dirs(Path::new(&pre_bundle), &[pre_trust.as_path()])
        })
        .await?;
    if !pre_verify.ok {
        let reason = if pre_verify.rejected.is_empty() {
            format!("signature_status={}", pre_verify.signature_status)
        } else {
            pre_verify.rejected.join("; ")
        };
        return Err(format!(
            "[skill_bundle] pre-verify rejected bundle: {reason}"
        ));
    }
    if pre_verify.signature_status != "verified_trusted" {
        let bundle_label =
            format_untrusted_bundle_label(pre_verify.manifest.as_ref(), &bundle_path);
        confirm(
            "确认导入未受信任签名的技能包",
            format!(
                "该技能包未通过本地受信任发布者 Ed25519 验签（状态：{}）：\n\n技能包: {}\n来源路径: {}\n\n仅在您明确信任此离线包内容时点击确定。",
                pre_verify.signature_status, bundle_label, bundle_path
            ),
        )
        .await?;
    }
    crate::panic_guard::run_guarded_blocking("skill_bundle_import", move || {
        import_impl_with_trusted_dirs(
            Path::new(&bundle_path),
            &safe_dest_root,
            confirmed,
            &[host_trust_dir.as_path()],
        )
    })
    .await
}

#[cfg(test)]
pub(crate) async fn skill_bundle_import_with_confirm<R>(
    app: tauri::AppHandle<R>,
    bundle_path: String,
    dest_root: String,
    confirmed: bool,
    confirm: ConfirmFn<'_>,
) -> Result<SkillBundleImportResult, String>
where
    R: tauri::Runtime,
{
    crate::panic_guard::run_guarded_async(
        "skill_bundle_import",
        skill_bundle_import_inner(
            app.path().app_data_dir().ok(),
            bundle_path,
            dest_root,
            confirmed,
            confirm,
        ),
    )
    .await
}

#[tauri::command]
pub async fn skill_bundle_import<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    bundle_path: String,
    dest_root: String,
    confirmed: bool,
) -> Result<SkillBundleImportResult, String> {
    let confirm = native_confirm_fn(&app);
    crate::panic_guard::run_guarded_async(
        "skill_bundle_import",
        skill_bundle_import_inner(
            app.path().app_data_dir().ok(),
            bundle_path,
            dest_root,
            confirmed,
            confirm,
        ),
    )
    .await
}

async fn skill_bundle_list_installed_inner(
    app_data_dir: Option<PathBuf>,
    dest_root: String,
) -> Result<Vec<SkillBundleInstalledEntry>, String> {
    let (host_trust_dir, host_install_root) = require_unlocked_dirs(app_data_dir).await?;
    let safe_dest_root = resolve_host_install_dest_root(&host_install_root, &dest_root)?;
    let safe_dest_str = safe_dest_root.to_string_lossy().into_owned();
    crate::panic_guard::run_guarded_blocking("skill_bundle_list_installed", move || {
        list_installed_impl_with_trusted_dirs(&safe_dest_str, &[host_trust_dir.as_path()])
    })
    .await
}

/// 只读枚举 `<dest_root>/skill_bundle/<id>/<version>` 下的全部已安装技能包。
///
/// 信任判定完全忽略 `manifest.json.trust_level`：仅当目录完整性校验通过且独立收据
/// `.nb-review-receipt.json` 与重算后的 `content_hash` + `manifest_sha256` 严格匹配时才报 `reviewed`，
/// 否则一律返回 `untrusted`。
#[tauri::command]
pub async fn skill_bundle_list_installed<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    dest_root: String,
) -> Result<Vec<SkillBundleInstalledEntry>, String> {
    crate::panic_guard::run_guarded_async(
        "skill_bundle_list_installed",
        skill_bundle_list_installed_inner(app.path().app_data_dir().ok(), dest_root),
    )
    .await
}

async fn skill_bundle_list_trusted_publishers_inner(
    app_data_dir: Option<PathBuf>,
) -> Result<Vec<TrustedPublisherKey>, String> {
    let host_trust_dir = require_unlocked_trust_dir(app_data_dir).await?;
    crate::panic_guard::run_guarded_blocking("skill_bundle_list_trusted_publishers", move || {
        list_trusted_publishers_merged(&[host_trust_dir.as_path()])
    })
    .await
}

/// 列出宿主受控目录中的受信任发布者 Ed25519 公钥列表。
#[tauri::command]
pub async fn skill_bundle_list_trusted_publishers<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    _dest_root: Option<String>,
) -> Result<Vec<TrustedPublisherKey>, String> {
    crate::panic_guard::run_guarded_async(
        "skill_bundle_list_trusted_publishers",
        skill_bundle_list_trusted_publishers_inner(app.path().app_data_dir().ok()),
    )
    .await
}

async fn skill_bundle_add_trusted_publisher_inner(
    app_data_dir: Option<PathBuf>,
    publisher_id: String,
    key_id: String,
    public_key_base64: String,
    confirmed: bool,
    confirm: ConfirmFn<'_>,
) -> Result<Vec<TrustedPublisherKey>, String> {
    crate::app_lock::require_unlocked_async().await?;
    if !confirmed {
        return Err(
            "[skill_bundle] human confirmation (confirmed=true) is required to trust a publisher key"
                .to_string(),
        );
    }
    let trust_root = host_trust_dir_from(app_data_dir)?;
    confirm(
        "确认登记受信任技能包发布者公钥",
        format!(
            "即将把发布者公钥写入本地受控信任库：\n\n发布者 ID: {}\n密钥 ID: {}\n信任库目录: {}\n\n仅在您核验过该发布者身份后点击确定。",
            publisher_id.trim(),
            key_id.trim(),
            trust_root.display()
        ),
    )
    .await?;
    crate::panic_guard::run_guarded_blocking("skill_bundle_add_trusted_publisher", move || {
        add_trusted_publisher_impl_with_dirs(
            &trust_root,
            &[trust_root.as_path()],
            TrustedPublisherKey {
                publisher_id,
                key_id,
                public_key_base64,
                revoked: false,
            },
            confirmed,
        )
    })
    .await
}

#[cfg(test)]
pub(crate) async fn skill_bundle_add_trusted_publisher_with_confirm<R>(
    app: tauri::AppHandle<R>,
    publisher_id: String,
    key_id: String,
    public_key_base64: String,
    confirmed: bool,
    confirm: ConfirmFn<'_>,
) -> Result<Vec<TrustedPublisherKey>, String>
where
    R: tauri::Runtime,
{
    crate::panic_guard::run_guarded_async(
        "skill_bundle_add_trusted_publisher",
        skill_bundle_add_trusted_publisher_inner(
            app.path().app_data_dir().ok(),
            publisher_id,
            key_id,
            public_key_base64,
            confirmed,
            confirm,
        ),
    )
    .await
}

/// 向宿主受控信任库登记或更新受信任发布者 Ed25519 公钥（`confirmed=true` + 原生警告弹窗双重门禁）。
#[tauri::command]
pub async fn skill_bundle_add_trusted_publisher<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    _dest_root: Option<String>,
    publisher_id: String,
    key_id: String,
    public_key_base64: String,
    confirmed: bool,
) -> Result<Vec<TrustedPublisherKey>, String> {
    let confirm = native_confirm_fn(&app);
    crate::panic_guard::run_guarded_async(
        "skill_bundle_add_trusted_publisher",
        skill_bundle_add_trusted_publisher_inner(
            app.path().app_data_dir().ok(),
            publisher_id,
            key_id,
            public_key_base64,
            confirmed,
            confirm,
        ),
    )
    .await
}

async fn skill_bundle_revoke_trusted_publisher_inner(
    app_data_dir: Option<PathBuf>,
    publisher_id: String,
    key_id: String,
    confirmed: bool,
    confirm: ConfirmFn<'_>,
) -> Result<Vec<TrustedPublisherKey>, String> {
    crate::app_lock::require_unlocked_async().await?;
    if !confirmed {
        return Err(
            "[skill_bundle] human confirmation (confirmed=true) is required to revoke a publisher key"
                .to_string(),
        );
    }
    let trust_root = host_trust_dir_from(app_data_dir)?;
    confirm(
        "确认吊销技能包发布者公钥",
        format!(
            "即将永久吊销以下发布者公钥（吊销后不可重新启用同一 key_id）：\n\n发布者 ID: {}\n密钥 ID: {}\n信任库目录: {}",
            publisher_id.trim(),
            key_id.trim(),
            trust_root.display()
        ),
    )
    .await?;
    crate::panic_guard::run_guarded_blocking("skill_bundle_revoke_trusted_publisher", move || {
        revoke_trusted_publisher_impl_with_dirs(
            &[trust_root.as_path()],
            &publisher_id,
            &key_id,
            confirmed,
        )
    })
    .await
}

#[cfg(test)]
pub(crate) async fn skill_bundle_revoke_trusted_publisher_with_confirm<R>(
    app: tauri::AppHandle<R>,
    publisher_id: String,
    key_id: String,
    confirmed: bool,
    confirm: ConfirmFn<'_>,
) -> Result<Vec<TrustedPublisherKey>, String>
where
    R: tauri::Runtime,
{
    crate::panic_guard::run_guarded_async(
        "skill_bundle_revoke_trusted_publisher",
        skill_bundle_revoke_trusted_publisher_inner(
            app.path().app_data_dir().ok(),
            publisher_id,
            key_id,
            confirmed,
            confirm,
        ),
    )
    .await
}

/// 离线吊销宿主受控信任库中的指定发布者 Ed25519 公钥（`confirmed=true` + 原生警告弹窗双重门禁）。
#[tauri::command]
pub async fn skill_bundle_revoke_trusted_publisher<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    _dest_root: Option<String>,
    publisher_id: String,
    key_id: String,
    confirmed: bool,
) -> Result<Vec<TrustedPublisherKey>, String> {
    let confirm = native_confirm_fn(&app);
    crate::panic_guard::run_guarded_async(
        "skill_bundle_revoke_trusted_publisher",
        skill_bundle_revoke_trusted_publisher_inner(
            app.path().app_data_dir().ok(),
            publisher_id,
            key_id,
            confirmed,
            confirm,
        ),
    )
    .await
}

async fn skill_bundle_mark_reviewed_inner(
    app_data_dir: Option<PathBuf>,
    installed_dir: String,
    reviewed: bool,
    confirmed: bool,
    reviewer_note: Option<String>,
) -> Result<SkillBundleReviewResult, String> {
    let host_install_root = require_unlocked_install_root(app_data_dir).await?;
    let scoped_installed_dir = resolve_host_installed_subdir(&host_install_root, &installed_dir)?;
    let scoped_installed_str = scoped_installed_dir.to_string_lossy().to_string();
    crate::panic_guard::run_guarded_blocking("skill_bundle_mark_reviewed", move || {
        mark_reviewed_impl(
            &scoped_installed_str,
            reviewed,
            confirmed,
            reviewer_note.as_deref(),
        )
    })
    .await
}

/// 标记或撤销已安装技能包的人工复核状态。
///
/// 强门控约束：
/// - `confirmed` 必须为 `true`（fail-closed）；
/// - 目标收据路径 `<installed_dir>/.nb-review-receipt.json` 必须落在 `WriteTarget::UserAssetBody`
///   且经 `may_write(WriteSource::SkillImport, &receipt_path)` 放行并写入 `write_authority` 审计行；
/// - `reviewed == true` 时先做全量包完整性校验再原子写入密码学绑定收据；
/// - `reviewed == false` 时删除收据并恢复 `untrusted`。
#[tauri::command]
pub async fn skill_bundle_mark_reviewed<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    installed_dir: String,
    reviewed: bool,
    confirmed: bool,
    reviewer_note: Option<String>,
) -> Result<SkillBundleReviewResult, String> {
    crate::panic_guard::run_guarded_async(
        "skill_bundle_mark_reviewed",
        skill_bundle_mark_reviewed_inner(
            app.path().app_data_dir().ok(),
            installed_dir,
            reviewed,
            confirmed,
            reviewer_note,
        ),
    )
    .await
}

async fn skill_bundle_export_declarative_skill_md_inner(
    app_data_dir: Option<PathBuf>,
    installed_dir: String,
    dest_root: String,
    skill_id: Option<String>,
    overwrite: Option<bool>,
) -> Result<SkillBundleDeclarativeExportResult, String> {
    let host_install_root = require_unlocked_install_root(app_data_dir).await?;
    let scoped_installed_dir = resolve_host_installed_subdir(&host_install_root, &installed_dir)?;
    let scoped_installed_str = scoped_installed_dir.to_string_lossy().to_string();
    crate::panic_guard::run_guarded_blocking(
        "skill_bundle_export_declarative_skill_md",
        move || {
            export_declarative_skill_md_impl(
                &scoped_installed_str,
                &dest_root,
                skill_id.as_deref(),
                overwrite.unwrap_or(false),
            )
        },
    )
    .await
}

/// 将已人工复核的 `nbskill/1` 安装包单向导出为纯声明式 `SKILL.md` + `references/*.md`（C-007 零脚本）。
///
/// 安全不变量：
/// - 忽略 `manifest.json.trust_level`，强制要求存在且通过密码学校验的 `.nb-review-receipt.json`；
/// - 双重 `write_authority` 守卫：拒绝全部项目真源与 `user-assets/`（仅放行 `WriteTarget::Other` 外部/Agent 目录），并拒绝 `.gemini/config/config.json` 与 `installed_dir` 父子重叠；
/// - 剥离源 Markdown 全部 YAML frontmatter 并重新渲染单行 `{name, description}`，跳过非 `.md` 良性文件，遇可执行文件或 `hooks.json` 整体 fail-closed；
/// - 同目录 staging + 原子 rename（`overwrite=true` 走 backup/swap/rollback），零残留、全程拒绝符号链接。
#[tauri::command]
pub async fn skill_bundle_export_declarative_skill_md<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    installed_dir: String,
    dest_root: String,
    skill_id: Option<String>,
    overwrite: Option<bool>,
) -> Result<SkillBundleDeclarativeExportResult, String> {
    crate::panic_guard::run_guarded_async(
        "skill_bundle_export_declarative_skill_md",
        skill_bundle_export_declarative_skill_md_inner(
            app.path().app_data_dir().ok(),
            installed_dir,
            dest_root,
            skill_id,
            overwrite,
        ),
    )
    .await
}

// ── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "skill_bundle_tests.rs"]
mod skill_bundle_tests;

#[cfg(test)]
#[path = "skill_bundle_legacy_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "skill_bundle_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "skill_bundle_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "skill_bundle_w3c5_tests.rs"]
mod w3c5_tests;
