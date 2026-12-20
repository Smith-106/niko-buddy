// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! T34c 项目级一键备份/恢复/导出（蓝图 T34c / TASK-P6-34c）。
//!
//! 单项目 zip 备份（`.novel/status.json`、`.novel/drafts/`、`.niko-buddy/lancedb/` 等 7 组件），
//! 提供 `canon_export_project` / `canon_restore_project` / `canon_verify_export` / `canon_auto_backup`。
//! 校验采用容器 `.sha256` sidecar + 包内 `manifest.content_sha256` 双层哈希；恢复先解压校验到
//! staging 目录再同卷 rename 原子替换，支持可选本地 AES-256 口令加密。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use zip::{AesMode, ZipWriter};

use crate::canon::commands::CanonCommandState;
use crate::commands::backup::BackupProgressPayload;
use crate::panic_guard::run_guarded;

use super::export_restore::{
    compare_container_checksum, replace_staged_components_with_rename, stage_verified_archive,
    StageArchiveParams,
};
use super::export_sandbox::assert_canon_export_output_path_safe;
#[cfg(test)]
pub use super::export_types::archive_manifest_for_project;
pub use super::export_types::{
    CanonAutoBackupRequest, CanonAutoBackupResult, CanonBackupComponentCounts, CanonExportRequest,
    CanonExportResult, CanonRestoreRequest, CanonRestoreResult, CanonVerifyRequest,
    CanonVerifyResult,
};
use super::export_types::{ManifestComponents, ProjectBackupManifest};

// M4-1：文件底层原语已剥离至 `export_fs.rs`——fs_archive 模式：新文件 + 原文件 re-export，外部 import 面零变化。
#[cfg(test)]
use super::export_fs::copy_and_hash;
pub(crate) use super::export_fs::{
    assert_no_symlink_in_ancestors, base_opts, check_symlink_or_reparse_point, enumerate_entries,
    err_ctx, hex, normalize_pass, now_stamp, sanitize_reason, sidecar_path, stream_file_sha256,
    unique_suffix, ComponentRoots, BACKUP_CANCELLED_ERR, DRAFTS_REL, LANCEDB_REL, STATUS_REL,
};

// ──────────────────────────────────────────────────────────────────────────
// 常量（zip 布局 + 项目相对路径）
// ──────────────────────────────────────────────────────────────────────────

/// manifest 条目名（zip 内）。
pub(super) const MANIFEST_ENTRY: &str = "manifest.json";

/// 自动备份落点：`{project}/backups/auto/`。
const AUTO_BACKUP_DIR: &str = "backups/auto";

/// 当前包格式版本（v2：P0-03 全量书稿 7 组件；校验/恢复兼容 1..=FORMAT_VERSION）。
pub const FORMAT_VERSION: u32 = 2;
/// manifest.kind 标识（防误导入全局备份等其他 zip）。
pub const MANIFEST_KIND: &str = "niko-buddy-project-backup";

/// 进程级操作互斥锁：export / restore / auto_backup 串行化，防止并发 swap。
static OP_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

fn op_lock() -> &'static tokio::sync::Mutex<()> {
    OP_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// 单项目备份取消标志（契约 3：由 `commands::backup::cancel_backup` 联动触发）。
static CANON_EXPORT_CANCEL: AtomicBool = AtomicBool::new(false);

/// 请求取消正在进行的单项目备份/自动备份。
pub fn request_cancel() {
    CANON_EXPORT_CANCEL.store(true, Ordering::SeqCst);
}

/// 重置单项目备份取消标志（持 `OP_LOCK` 后启动新任务前调用）。
pub fn reset_cancel() {
    CANON_EXPORT_CANCEL.store(false, Ordering::SeqCst);
}

/// 仅测试用读写锁：防止全局 `request_cancel()` 测试与并行单元测试串扰。
#[cfg(test)]
pub(crate) static CANCEL_TEST_RWLOCK: std::sync::RwLock<()> = std::sync::RwLock::new(());

/// 进度事件 65ms 节流状态（按 `(operation, stage)` 记录最近发射时间；首条、末条与阶段切换必发）。
static LAST_CANON_PROGRESS_EMIT: OnceLock<
    std::sync::Mutex<Option<(String, String, std::time::Instant)>>,
> = OnceLock::new();

/// canon 导出/恢复进度事件（复用 `backup-progress` 与 `BackupProgressPayload`；`app` 为 `None` 时跳过）。
pub(super) fn emit_canon_progress(
    app: Option<&AppHandle>,
    operation: &str,
    stage: &str,
    current: usize,
    total: usize,
    message: &str,
) {
    let Some(app) = app else {
        return;
    };
    let now = std::time::Instant::now();
    let mut guard = LAST_CANON_PROGRESS_EMIT
        .get_or_init(|| std::sync::Mutex::new(None))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let should_emit = current <= 1
        || total == 0
        || current >= total
        || guard.as_ref().is_none_or(|(op, st, ts)| {
            op != operation
                || st != stage
                || now.duration_since(*ts) >= std::time::Duration::from_millis(65)
        });
    if !should_emit {
        return;
    }
    *guard = Some((operation.to_string(), stage.to_string(), now));
    drop(guard);
    let _ = app.emit(
        "backup-progress",
        BackupProgressPayload {
            operation: operation.into(),
            stage: stage.into(),
            current,
            total,
            message: message.into(),
        },
    );
}

// IPC 类型、manifest 结构体与 `export_types.rs` 拆分；解包/回滚与沙箱守卫见 `export_restore.rs` / `export_sandbox.rs`。

// ──────────────────────────────────────────────────────────────────────────
// 打包核心
// ──────────────────────────────────────────────────────────────────────────

/// 打包输出信息。
struct PackOutcome {
    file_count: u64,
    total_size: u64,
    checksum_hex: String,
    warnings: Vec<String>,
}

/// PERF-B3：泛型流式拷贝 + SHA-256（支持 `ZipWriter<BufWriter<File>>`，每 64 KiB 轮询取消标志）。
fn copy_and_hash_buffered<W: Write>(
    file: &mut fs::File,
    sink: &mut W,
    cancel: Option<&AtomicBool>,
) -> Result<(u64, String), String> {
    let mut hasher = Sha256::new();
    let mut len: u64 = 0;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        if cancel.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(BACKUP_CANCELLED_ERR.to_string());
        }
        let n = std::io::Read::read(file, &mut buf).map_err(|e| err_ctx("读取源文件失败", e))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        sink.write_all(&buf[..n])
            .map_err(|e| err_ctx("写入 zip 失败", e))?;
        len += n as u64;
        if len > crate::commands::backup::MAX_BACKUP_ENTRY_BYTES {
            return Err(format!(
                "安全拦截：导出文件超过单文件大小上限 {} 字节",
                crate::commands::backup::MAX_BACKUP_ENTRY_BYTES
            ));
        }
    }
    Ok((len, hex(&hasher.finalize())))
}

#[allow(clippy::too_many_arguments)]
fn pack_entries_and_manifest(
    app: Option<&AppHandle>,
    operation: &str,
    project_name: &str,
    roots: &ComponentRoots,
    entries: &[(String, PathBuf)],
    file: fs::File,
    passphrase: Option<&str>,
    cancel: Option<&AtomicBool>,
) -> Result<u64, String> {
    if entries.len() > crate::commands::backup::MAX_BACKUP_ENTRIES {
        return Err(format!(
            "安全拦截：备份导出条目数 {} 超过安全上限 {}",
            entries.len(),
            crate::commands::backup::MAX_BACKUP_ENTRIES
        ));
    }
    let is_cancelled = || cancel.is_some_and(|flag| flag.load(Ordering::SeqCst));
    let mut zip = ZipWriter::new(std::io::BufWriter::with_capacity(256 * 1024, file));

    // 有口令 → 所有条目 AES-256；无口令 → Deflated 明文。
    let pass_owned: Option<String> = passphrase.map(str::to_string);
    let opts = match pass_owned.as_deref() {
        Some(p) => base_opts().with_aes_encryption(AesMode::Aes256, p),
        None => base_opts(),
    };

    // 1) 数据条目（单遍流式：写 zip + per-file sha256，每 64 KiB 轮询取消）
    let mut digest = Sha256::new();
    let mut packed: u64 = 0;
    let mut total_bytes: u64 = 0;
    for (name, path) in entries {
        if is_cancelled() {
            return Err(BACKUP_CANCELLED_ERR.to_string());
        }
        let (len, file_hex) = if super::export_restore::canon_entry_sanitize_kind(name).is_some() {
            let sanitized = super::export_restore::read_and_sanitize_canon_entry(name, path)?;
            zip.start_file(name, opts)
                .map_err(|e| err_ctx(format!("创建 zip 条目 {name} 失败").as_str(), e))?;
            zip.write_all(&sanitized)
                .map_err(|e| err_ctx(format!("写入脱敏 zip 条目 {name} 失败").as_str(), e))?;
            (sanitized.len() as u64, hex(&Sha256::digest(&sanitized)))
        } else {
            let mut src = fs::File::open(path)
                .map_err(|e| err_ctx(format!("打开 {} 失败", path.display()).as_str(), e))?;
            zip.start_file(name, opts)
                .map_err(|e| err_ctx(format!("创建 zip 条目 {name} 失败").as_str(), e))?;
            copy_and_hash_buffered(&mut src, &mut zip, cancel)?
        };
        total_bytes = total_bytes.saturating_add(len);
        if total_bytes > crate::commands::backup::MAX_BACKUP_TOTAL_BYTES {
            return Err(format!(
                "安全拦截：备份导出总大小超过安全上限 {} 字节",
                crate::commands::backup::MAX_BACKUP_TOTAL_BYTES
            ));
        }
        // 内容摘要记录（pack/verify 两端共享此格式）
        digest.update(name.as_bytes());
        digest.update(b"\0");
        digest.update(len.to_le_bytes());
        digest.update(b"\0");
        digest.update(file_hex.as_bytes());
        digest.update(b"\n");
        packed += 1;
        emit_canon_progress(app, operation, "pack", packed as usize, entries.len(), name);
    }

    if is_cancelled() {
        return Err(BACKUP_CANCELLED_ERR.to_string());
    }

    // 2) manifest 最后写入（content digest 此时才齐备；zip 读端随机访问不受顺序影响）
    let manifest = ProjectBackupManifest {
        kind: MANIFEST_KIND.to_string(),
        format_version: FORMAT_VERSION,
        created_at: chrono::Utc::now().to_rfc3339(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        project_name: project_name.to_string(),
        components: ManifestComponents {
            status: roots.status.is_some(),
            drafts: roots.drafts.is_some(),
            canon_lancedb: roots.lancedb.is_some(),
            wiki: roots.wiki.is_some(),
            snapshots: roots.snapshots.is_some(),
            qm_drafts: roots.qm_drafts.is_some(),
            root_docs: !roots.root_docs.is_empty(),
        },
        file_count: packed,
        content_sha256: hex(&digest.finalize()),
    };
    let manifest_json =
        serde_json::to_string_pretty(&manifest).map_err(|e| err_ctx("序列化 manifest 失败", e))?;
    zip.start_file(MANIFEST_ENTRY, opts)
        .map_err(|e| err_ctx("写入 manifest 失败", e))?;
    zip.write_all(manifest_json.as_bytes())
        .map_err(|e| err_ctx("写入 manifest 失败", e))?;
    let raw_file = zip
        .finish()
        .map_err(|e| err_ctx("完成 zip 写入失败", e))?
        .into_inner()
        .map_err(|e| err_ctx("刷新 zip 写入缓冲失败", e.into_error()))?;
    raw_file
        .sync_all()
        .map_err(|e| err_ctx("同步备份文件到磁盘失败", e))?;
    Ok(packed)
}

fn finalize_packed_zip(
    mut staged: crate::commands::fs_atomic_batch::StagedBytes,
    output_zip: &Path,
    packed: u64,
    warnings: Vec<String>,
    cancel: Option<&AtomicBool>,
) -> Result<PackOutcome, String> {
    let checksum_hex = stream_file_sha256(&staged.path)?;
    if cancel.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return Err(BACKUP_CANCELLED_ERR.to_string());
    }
    let total_size = fs::metadata(&staged.path)
        .map(|m| m.len())
        .map_err(|e| err_ctx("读取备份文件大小失败", e))?;
    staged
        .commit(output_zip, |from, to| fs::rename(from, to))
        .map_err(|e| format!("原子提交备份文件 {} 失败: {e}", output_zip.display()))?;
    write_checksum_sidecar(output_zip, &checksum_hex)?;

    Ok(PackOutcome {
        file_count: packed,
        total_size,
        checksum_hex,
        warnings,
    })
}

/// 把项目全量 7 组件打成 v2 zip + 写 `.sha256` sidecar（支持 64 KiB 粒度轮询取消；原子写暂存文件不破坏既有目标）。
///
/// 被 export / restore 前置自动备份 / auto_backup 三方复用。
fn pack_project_with_cancel(
    app: Option<&AppHandle>,
    operation: &str,
    project_path: &Path,
    output_zip: &Path,
    passphrase: Option<&str>,
    project_name: &str,
    cancel: Option<&AtomicBool>,
) -> Result<PackOutcome, String> {
    let is_cancelled = || cancel.is_some_and(|flag| flag.load(Ordering::SeqCst));
    if is_cancelled() {
        return Err(BACKUP_CANCELLED_ERR.to_string());
    }
    if check_symlink_or_reparse_point(project_path)? {
        return Err(format!(
            "安全拦截：项目根目录 {} 为符号链接或重解析点",
            project_path.display()
        ));
    }
    if check_symlink_or_reparse_point(output_zip)?
        || check_symlink_or_reparse_point(&sidecar_path(output_zip))?
    {
        return Err(format!(
            "安全拦截：输出路径 {} 或其 sidecar 为符号链接/重解析点",
            output_zip.display()
        ));
    }

    let roots = ComponentRoots::from_project(project_path)?;

    let mut warnings = Vec::new();
    if roots.status.is_none() {
        warnings.push(format!(
            "缺少 {STATUS_REL}（尚未生成会话状态？），包内将不含 status"
        ));
    }
    if roots.drafts.is_none() {
        warnings.push(format!("缺少 {DRAFTS_REL}，包内不含草稿目录"));
    }
    if roots.lancedb.is_none() {
        warnings.push(format!("缺少 {LANCEDB_REL}，包内不含 Canon LanceDB 快照"));
    }

    let entries = enumerate_entries(&roots)?;
    // 原子暂存：写完、刷盘、算 SHA-256 并复查取消后才 rename 覆盖 output_zip；出错/取消自动清理暂存，不损毁既有备份。
    let (staged_file, staged) =
        crate::commands::fs_atomic_batch::StagedBytes::create_staged_file(output_zip, None)
            .map_err(|e| format!("无法创建备份暂存文件 {}: {e}", output_zip.display()))?;
    let packed = pack_entries_and_manifest(
        app,
        operation,
        project_name,
        &roots,
        &entries,
        staged_file,
        passphrase,
        cancel,
    )?;

    if is_cancelled() {
        return Err(BACKUP_CANCELLED_ERR.to_string());
    }

    finalize_packed_zip(staged, output_zip, packed, warnings, cancel)
}

/// 写标准 `sha256sum` 行格式：`<hex>  <filename>`（原子落盘）。
///
/// TASK-005 技能包复用同一 sidecar 范式（`<bundle>.sha256` 存 manifest sha256）。
pub(crate) fn write_checksum_sidecar(
    zip_path: &Path,
    checksum_hex: &str,
) -> Result<PathBuf, String> {
    let sp = sidecar_path(zip_path);
    let file_name = zip_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "backup.zip".to_string());
    let payload = format!("{checksum_hex}  {file_name}\n");
    crate::commands::fs::write_atomic_physical_bytes(&sp, payload.as_bytes())
        .map_err(|e| format!("写入校验和文件 {} 失败: {e}", sp.display()))?;
    Ok(sp)
}

/// 严格解析 `.sha256` sidecar 首个空白前的 64 位 SHA-256 十六进制串（DEF-W2-029）：
/// - 仅当 sidecar 文件明确不存在（`ErrorKind::NotFound`）时返回 `Ok(None)`；
/// - 任意读取 I/O 错误、非 UTF-8、空文件或非 64 位十六进制内容一律返回 `Err`，防止损坏/被篡改 sidecar 静默降级绕过校验。
pub(crate) fn parse_sidecar_checksum_strict(zip_path: &Path) -> Result<Option<String>, String> {
    let sp = sidecar_path(zip_path);
    let bytes = match fs::read(&sp) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(format!(
                "读取校验和文件 {} 失败，已中止校验: {e}",
                sp.display()
            ));
        }
    };
    let text = String::from_utf8(bytes)
        .map_err(|e| format!("校验和文件 {} 非有效 UTF-8，已中止校验: {e}", sp.display()))?;
    let Some(token) = text.split_whitespace().next() else {
        return Err(format!("校验和文件 {} 为空，已中止校验", sp.display()));
    };
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!(
            "校验和文件 {} 格式非法（期望 64 位 SHA-256 十六进制串），已中止校验",
            sp.display()
        ));
    }
    Ok(Some(token.to_ascii_lowercase()))
}

/// 兼容包装（供 `skill_bundle` 等只接受 `Option<String>` 且将 `None` 视为硬拒的既有调用方使用）。
pub(crate) fn parse_sidecar_checksum(zip_path: &Path) -> Option<String> {
    parse_sidecar_checksum_strict(zip_path).ok().flatten()
}

// ──────────────────────────────────────────────────────────────────────────
// 三个业务入口（Tauri 无关，供命令与测试直接调用）
// ──────────────────────────────────────────────────────────────────────────

/// 导出项目备份包（③-3：可选进度回调，command 包装层传入 AppHandle；
/// 测试/纯逻辑调用传 `None` 不发进度事件）。
pub fn export_project_impl_with_progress(
    request: &CanonExportRequest,
    app: Option<&AppHandle>,
) -> Result<CanonExportResult, String> {
    #[cfg(test)]
    let _cancel_read = CANCEL_TEST_RWLOCK.read().unwrap_or_else(|e| e.into_inner());
    export_project_impl_with_cancel(request, app, Some(&CANON_EXPORT_CANCEL))
}

fn export_project_impl_with_cancel(
    request: &CanonExportRequest,
    app: Option<&AppHandle>,
    cancel: Option<&AtomicBool>,
) -> Result<CanonExportResult, String> {
    let project = Path::new(&request.project_path);
    if check_symlink_or_reparse_point(project)? {
        return Ok(failed_export(format!(
            "安全拦截：项目根目录 {} 为符号链接或重解析点",
            request.project_path
        )));
    }
    if !project.is_dir() {
        return Ok(failed_export(format!(
            "项目目录不存在: {}",
            request.project_path
        )));
    }
    let output = Path::new(&request.output_zip_path);
    if let Some(parent) = output.parent() {
        fs::create_dir_all(parent).map_err(|e| err_ctx("创建输出目录失败", e))?;
    }
    let pass = normalize_pass(&request.passphrase);
    let project_name = project
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "project".to_string());

    let outcome = match pack_project_with_cancel(
        app,
        "canon_export",
        project,
        output,
        pass.as_deref(),
        &project_name,
        cancel,
    ) {
        Ok(o) => o,
        Err(e) if e == BACKUP_CANCELLED_ERR => {
            return Ok(failed_export(BACKUP_CANCELLED_ERR.to_string()));
        }
        Err(e) => return Err(e),
    };

    Ok(CanonExportResult {
        success: true,
        warnings: outcome.warnings,
        file_count: outcome.file_count,
        total_size: outcome.total_size,
        checksum_sha256: Some(outcome.checksum_hex),
        sidecar_path: Some(sidecar_path(output).to_string_lossy().to_string()),
        error: None,
    })
}

fn failed_export(error: String) -> CanonExportResult {
    CanonExportResult {
        success: false,
        warnings: vec![],
        file_count: 0,
        total_size: 0,
        checksum_sha256: None,
        sidecar_path: None,
        error: Some(error),
    }
}

/// 只校验不落盘：容器校验和 + manifest + 内容摘要全链路检查（临时目录解压）。
pub fn verify_export_impl(request: &CanonVerifyRequest) -> Result<CanonVerifyResult, String> {
    let zip_path = Path::new(&request.zip_path);
    let pass = normalize_pass(&request.passphrase);
    let mut warnings = Vec::new();

    let (container_match, computed) = if zip_path.is_file() {
        compare_container_checksum(zip_path, request.expected_checksum.as_deref())?
    } else {
        return Ok(CanonVerifyResult {
            success: false,
            container_checksum_matches: None,
            computed_checksum: None,
            manifest_found: false,
            file_count: 0,
            content_digest_verified: false,
            warnings,
            error: Some(format!("备份文件不存在: {}", request.zip_path)),
            format_version: 0,
            component_counts: CanonBackupComponentCounts::default(),
            created_at: None,
            project_name: None,
        });
    };
    if container_match == Some(false) {
        return Ok(CanonVerifyResult {
            success: false,
            container_checksum_matches: Some(false),
            computed_checksum: Some(computed),
            manifest_found: false,
            file_count: 0,
            content_digest_verified: false,
            warnings,
            error: Some("SHA-256 校验和不匹配：备份文件可能已被篡改或损坏".to_string()),
            format_version: 0,
            component_counts: CanonBackupComponentCounts::default(),
            created_at: None,
            project_name: None,
        });
    }

    let staging = std::env::temp_dir().join(format!("t34c-verify-{}", unique_suffix()));
    let mut staged_container_verified = container_match;
    let staged = stage_verified_archive(
        &StageArchiveParams {
            app: None,
            operation: "canon_verify",
            zip_path,
            staging_root: &staging,
            expected_checksum: request.expected_checksum.as_deref(),
            passphrase: pass.as_deref(),
            allow_unverified_container: true,
        },
        &mut warnings,
        &mut staged_container_verified,
    );
    let _ = fs::remove_dir_all(&staging);

    match staged {
        Ok(s) => Ok(CanonVerifyResult {
            success: true,
            container_checksum_matches: s.container_checksum_verified,
            computed_checksum: Some(computed),
            manifest_found: true,
            file_count: s.manifest.file_count,
            content_digest_verified: true,
            warnings,
            error: None,
            format_version: s.manifest.format_version,
            component_counts: s.component_counts,
            created_at: Some(s.manifest.created_at),
            project_name: Some(s.manifest.project_name),
        }),
        Err(e) => Ok(CanonVerifyResult {
            success: false,
            container_checksum_matches: staged_container_verified,
            computed_checksum: Some(computed),
            manifest_found: false,
            file_count: 0,
            content_digest_verified: false,
            warnings,
            error: Some(e),
            format_version: 0,
            component_counts: CanonBackupComponentCounts::default(),
            created_at: None,
            project_name: None,
        }),
    }
}

fn validate_restore_roots(
    project: &Path,
    backups_root: &Path,
    staging: &Path,
    auto_dir: &Path,
    warnings: Vec<String>,
) -> Option<CanonRestoreResult> {
    match check_symlink_or_reparse_point(project) {
        Ok(false) => {}
        Ok(true) => {
            return Some(failed_restore(
                format!(
                    "安全拦截：项目根目录 {} 为符号链接或重解析点，已中止恢复",
                    project.display()
                ),
                None,
                None,
                warnings,
                0,
            ));
        }
        Err(e) => {
            return Some(failed_restore(
                format!("检查项目根目录 {} 失败，已中止恢复: {e}", project.display()),
                None,
                None,
                warnings,
                0,
            ));
        }
    }
    for (label, path) in [
        ("backups 根目录", backups_root),
        ("staging 目录", staging),
        ("自动备份目录", auto_dir),
    ] {
        let is_link = match check_symlink_or_reparse_point(path) {
            Ok(flag) => flag,
            Err(e) => {
                return Some(failed_restore(
                    format!("检查{label} ({}) 失败，已中止恢复: {e}", path.display()),
                    None,
                    None,
                    warnings,
                    0,
                ));
            }
        };
        if is_link || assert_no_symlink_in_ancestors(project, path).is_err() {
            return Some(failed_restore(
                format!(
                    "安全拦截：{label} ({}) 或其祖先链含符号链接或重解析点，已中止恢复",
                    path.display()
                ),
                None,
                None,
                warnings,
                0,
            ));
        }
    }
    None
}

enum PreRestoreBackup {
    Done(Option<String>),
    Abort(CanonRestoreResult),
}

#[allow(clippy::too_many_arguments)]
fn auto_backup_before_restore(
    app: Option<&AppHandle>,
    project: &Path,
    staging: &Path,
    auto_dir: &Path,
    stamp: &str,
    checksum_verified: Option<bool>,
    manifest_version: u32,
    warnings: &mut Vec<String>,
) -> Result<PreRestoreBackup, String> {
    if !ComponentRoots::from_project(project)?.has_any() {
        warnings.push("当前项目无可备份状态，跳过恢复前自动备份".to_string());
        return Ok(PreRestoreBackup::Done(None));
    }
    if let Err(e) = assert_no_symlink_in_ancestors(project, auto_dir) {
        let _ = fs::remove_dir_all(staging);
        return Ok(PreRestoreBackup::Abort(failed_restore(
            format!(
                "安全拦截：自动备份目录 ({}) 或其祖先链含符号链接或重解析点，已中止恢复 ({e})",
                auto_dir.display()
            ),
            checksum_verified,
            None,
            std::mem::take(warnings),
            manifest_version,
        )));
    }
    fs::create_dir_all(auto_dir).map_err(|e| err_ctx("创建自动备份目录失败", e))?;
    let auto_zip = auto_dir.join(format!("pre-restore-{stamp}.zip"));
    let current_name = project
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "project".to_string());
    match pack_project_with_cancel(
        app,
        "canon_restore",
        project,
        &auto_zip,
        None,
        &current_name,
        None,
    ) {
        Ok(outcome) => {
            warnings.extend(
                outcome
                    .warnings
                    .into_iter()
                    .map(|w| format!("[自动备份] {w}")),
            );
            Ok(PreRestoreBackup::Done(Some(
                auto_zip.to_string_lossy().to_string(),
            )))
        }
        Err(e) => {
            // 数据安全原则：有现存状态但备份失败 → 不允许破坏性替换
            let _ = fs::remove_dir_all(staging);
            Ok(PreRestoreBackup::Abort(failed_restore(
                format!("替换前自动备份失败，已中止恢复以保护现有数据: {e}"),
                checksum_verified,
                None,
                std::mem::take(warnings),
                manifest_version,
            )))
        }
    }
}

/// 恢复：校验 → 自动备份现状 → staging → 两阶段原子替换（失败逆序回滚）。
/// 恢复项目备份包（③-3：可选进度回调，command 包装层传入 AppHandle；
/// 测试/纯逻辑调用传 `None` 不发进度事件）。
pub fn restore_project_impl_with_progress(
    request: &CanonRestoreRequest,
    app: Option<&AppHandle>,
) -> Result<CanonRestoreResult, String> {
    let project = Path::new(&request.project_path);
    let zip_path = Path::new(&request.zip_path);
    let pass = normalize_pass(&request.passphrase);
    let mut warnings = Vec::new();

    // ── 1. 校验 + 解压 staging ──
    let stamp = unique_suffix();
    let backups_root = project.join("backups");
    let staging = backups_root.join(format!(".t34c-staging-{stamp}"));
    let auto_dir = project.join(AUTO_BACKUP_DIR);

    // BLOCKING-R2-02：在解压 staging、自动备份或换位前校验 project、backups_root、staging、auto_dir 及其祖先链。
    if let Some(early) = validate_restore_roots(
        project,
        &backups_root,
        &staging,
        &auto_dir,
        warnings.clone(),
    ) {
        return Ok(early);
    }

    let mut container_verified: Option<bool> = None;
    let staged = match stage_verified_archive(
        &StageArchiveParams {
            app,
            operation: "canon_restore",
            zip_path,
            staging_root: &staging,
            expected_checksum: request.expected_checksum.as_deref(),
            passphrase: pass.as_deref(),
            allow_unverified_container: request.allow_unverified_container,
        },
        &mut warnings,
        &mut container_verified,
    ) {
        Ok(s) => s,
        Err(e) => {
            let _ = fs::remove_dir_all(&staging);
            return Ok(failed_restore(e, container_verified, None, warnings, 0));
        }
    };
    let manifest_version = staged.manifest.format_version;
    if let Err(e) = super::export_restore::sanitize_staged_canon_files(&staging) {
        let _ = fs::remove_dir_all(&staging);
        return Ok(failed_restore(
            e,
            staged.container_checksum_verified,
            None,
            warnings,
            manifest_version,
        ));
    }

    // ── 2. 替换前自动备份（supersede 保护，覆盖全部 7 组件）──
    let auto_backup_path = match auto_backup_before_restore(
        app,
        project,
        &staging,
        &auto_dir,
        &stamp,
        staged.container_checksum_verified,
        manifest_version,
        &mut warnings,
    )? {
        PreRestoreBackup::Done(path) => path,
        PreRestoreBackup::Abort(abort) => return Ok(abort),
    };

    // ── 3. 两阶段原子替换（任一步失败 → 逆序回滚并如实回报每个 restored_* 状态）──
    let components = staged.manifest.components.clone();
    let staged_files = staged.staged_files;
    let replace_outcome = replace_staged_components_with_rename(
        &components,
        &staging,
        project,
        &backups_root,
        &stamp,
        &mut warnings,
        |from: &Path, to: &Path| fs::rename(from, to),
    );

    // ── 4. 清理 staging ──
    let _ = fs::remove_dir_all(&staging);

    let success = replace_outcome.error.is_none();
    Ok(CanonRestoreResult {
        success,
        restored_status: replace_outcome.restored_status,
        restored_drafts: replace_outcome.restored_drafts,
        restored_canon_lancedb: replace_outcome.restored_canon_lancedb,
        restored_files: if success { staged_files } else { 0 },
        checksum_verified: staged.container_checksum_verified,
        auto_backup_path,
        warnings,
        error: replace_outcome.error,
        format_version: manifest_version,
        restored_wiki: replace_outcome.restored_wiki,
        restored_snapshots: replace_outcome.restored_snapshots,
        restored_qm_drafts: replace_outcome.restored_qm_drafts,
        restored_root_docs: replace_outcome.restored_root_docs,
    })
}

fn failed_restore(
    error: String,
    checksum_verified: Option<bool>,
    auto_backup_path: Option<String>,
    warnings: Vec<String>,
    format_version: u32,
) -> CanonRestoreResult {
    CanonRestoreResult {
        success: false,
        restored_status: false,
        restored_drafts: false,
        restored_canon_lancedb: false,
        restored_files: 0,
        checksum_verified,
        auto_backup_path,
        warnings,
        error: Some(error),
        format_version,
        restored_wiki: false,
        restored_snapshots: false,
        restored_qm_drafts: false,
        restored_root_docs: false,
    }
}

/// supersede / schema 迁移前的自动备份入口。
/// 自动备份（③-3：可选进度回调，command 包装层传入 AppHandle；
/// 测试/纯逻辑调用传 `None` 不发进度事件）。
pub fn auto_backup_impl_with_progress(
    request: &CanonAutoBackupRequest,
    app: Option<&AppHandle>,
) -> Result<CanonAutoBackupResult, String> {
    #[cfg(test)]
    let _cancel_read = CANCEL_TEST_RWLOCK.read().unwrap_or_else(|e| e.into_inner());
    auto_backup_impl_with_cancel(request, app, Some(&CANON_EXPORT_CANCEL))
}

fn auto_backup_impl_with_cancel(
    request: &CanonAutoBackupRequest,
    app: Option<&AppHandle>,
    cancel: Option<&AtomicBool>,
) -> Result<CanonAutoBackupResult, String> {
    let project = Path::new(&request.project_path);
    if check_symlink_or_reparse_point(project)? {
        return Ok(CanonAutoBackupResult {
            success: false,
            backup_path: None,
            checksum_sha256: None,
            warnings: vec![],
            error: Some(format!(
                "安全拦截：项目根目录 {} 为符号链接或重解析点",
                request.project_path
            )),
        });
    }
    if !project.is_dir() {
        return Ok(CanonAutoBackupResult {
            success: false,
            backup_path: None,
            checksum_sha256: None,
            warnings: vec![],
            error: Some(format!("项目目录不存在: {}", request.project_path)),
        });
    }
    let roots = ComponentRoots::from_project(project)?;
    if !roots.has_any() {
        return Ok(CanonAutoBackupResult {
            success: false,
            backup_path: None,
            checksum_sha256: None,
            warnings: vec![],
            error: Some(
                "项目下没有任何可备份的状态（status/drafts/canon/QM/snapshots/qm-drafts/root-docs 均不存在）"
                    .to_string(),
            ),
        });
    }

    let auto_dir = project.join(AUTO_BACKUP_DIR);
    if let Err(e) = assert_no_symlink_in_ancestors(project, &auto_dir) {
        return Ok(CanonAutoBackupResult {
            success: false,
            backup_path: None,
            checksum_sha256: None,
            warnings: vec![],
            error: Some(format!(
                "安全拦截：自动备份目录 ({}) 或其祖先链含符号链接或重解析点 ({e})",
                auto_dir.display()
            )),
        });
    }
    fs::create_dir_all(&auto_dir).map_err(|e| err_ctx("创建自动备份目录失败", e))?;
    let output = auto_dir.join(format!(
        "{}-{}.zip",
        now_stamp(),
        sanitize_reason(&request.reason)
    ));
    let project_name = project
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "project".to_string());

    let outcome = match pack_project_with_cancel(
        app,
        "canon_auto_backup",
        project,
        &output,
        None,
        &project_name,
        cancel,
    ) {
        Ok(o) => o,
        Err(e) if e == BACKUP_CANCELLED_ERR => {
            return Ok(CanonAutoBackupResult {
                success: false,
                backup_path: None,
                checksum_sha256: None,
                warnings: vec![],
                error: Some(BACKUP_CANCELLED_ERR.to_string()),
            });
        }
        Err(e) => return Err(e),
    };
    Ok(CanonAutoBackupResult {
        success: true,
        backup_path: Some(output.to_string_lossy().to_string()),
        checksum_sha256: Some(outcome.checksum_hex),
        warnings: outcome.warnings,
        error: None,
    })
}

// ──────────────────────────────────────────────────────────────────────────
// 带 CanonCommandState 锁序与缓存失效协调的可测试包装（M2-04 + BLOCKING-2）
// 全局锁序：T1 (OP_LOCK) → T2 (write_lock) → T4 (FILE_MUTATION_LOCK) → T5 (agent_gate / revisions)
// ──────────────────────────────────────────────────────────────────────────

pub(crate) async fn canon_export_with_state(
    app: Option<&AppHandle>,
    state: Option<&CanonCommandState>,
    request: CanonExportRequest,
) -> Result<CanonExportResult, String> {
    crate::fs_scope::assert_path(
        Path::new(&request.project_path),
        crate::fs_scope::Access::Read,
    )?;
    assert_canon_export_output_path_safe(
        Path::new(&request.project_path),
        Path::new(&request.output_zip_path),
    )?;
    crate::fs_scope::assert_path(
        Path::new(&request.output_zip_path),
        crate::fs_scope::Access::Write,
    )?;
    let _op_guard = op_lock().lock().await;
    reset_cancel();
    let write_lock = state.map(|s| s.write_lock(&request.project_path));
    let _write_guard = match write_lock.as_ref() {
        Some(lock) => Some(lock.lock().await),
        None => None,
    };
    let app_owned = app.cloned();
    tauri::async_runtime::spawn_blocking(move || {
        run_guarded("canon_export_project", || {
            // 严格遵守锁序 T1 (OP_LOCK) -> T2 (write_lock) -> T4 (FILE_MUTATION_LOCK) -> T5 (agent_gate)
            let _mutation = crate::commands::fs::lock_file_mutations()?;
            // BLOCKING-R2-01：放行项目外安全目录与项目内受控导出沙箱 `<project>/backups/exports/*.zip`，
            // 硬拒绝 `backups/bad.zip`、`backups/auto/...`、`backups/.t34c-...` 与全部项目内数据区。
            assert_canon_export_output_path_safe(
                Path::new(&request.project_path),
                Path::new(&request.output_zip_path),
            )?;
            // F-001：canon 写入路径也过门；导出产物落盘前记录审计。
            let gate = crate::agent_gate::gate_authorize(
                "writeFile",
                &request.output_zip_path,
                crate::agent_gate::GateActor::Agent,
            );
            if !gate.may_proceed() {
                return Err(crate::agent_gate::gate_error(&gate));
            }
            export_project_impl_with_progress(&request, app_owned.as_ref())
        })
    })
    .await
    .map_err(|e| format!("export task join error: {e}"))?
}

pub(crate) async fn canon_restore_with_state(
    app: Option<&AppHandle>,
    state: Option<&CanonCommandState>,
    request: CanonRestoreRequest,
) -> Result<CanonRestoreResult, String> {
    crate::fs_scope::assert_path(
        Path::new(&request.project_path),
        crate::fs_scope::Access::Write,
    )?;
    crate::fs_scope::assert_path(Path::new(&request.zip_path), crate::fs_scope::Access::Read)?;
    let _op_guard = op_lock().lock().await;
    let project_path = request.project_path.clone();
    let write_lock = state.map(|s| s.write_lock(&project_path));
    let _write_guard = match write_lock.as_ref() {
        Some(lock) => Some(lock.lock().await),
        None => None,
    };
    crate::commands::vectorstore_backend::default_vector_store_backend()
        .invalidate_project(project_path.clone())
        .await;
    let app_owned = app.cloned();
    let result = match tauri::async_runtime::spawn_blocking(move || {
        run_guarded("canon_restore_project", || {
            // BLOCKING-2 严格锁序 T1 → T2 → T4 → T5（T4 绝不跨 .await）：
            let _mutation = crate::commands::fs::lock_file_mutations()?;
            let gate = crate::agent_gate::gate_authorize(
                "canonRestore",
                &request.project_path,
                crate::agent_gate::GateActor::User,
            );
            if !gate.may_proceed() {
                return Err(crate::agent_gate::gate_error(&gate));
            }
            restore_project_impl_with_progress(&request, app_owned.as_ref())
        })
    })
    .await
    {
        Ok(res) => res,
        Err(e) => Err(format!("export task join error: {e}")),
    };
    // M2-04：凡恢复触碰过 canon-lancedb 或返回失败（含 Err / success=false），
    // 均在释放 write_lock 前无条件失效缓存，防止残留旧 revision 与旧 store 句柄。
    let should_invalidate = match &result {
        Ok(res) => res.restored_canon_lancedb || !res.success,
        Err(_) => true,
    };
    if should_invalidate {
        if let Some(st) = state {
            st.invalidate_project(&project_path);
        } else {
            crate::canon::store::invalidate_canon_store_cache(&project_path);
        }
    }
    result
}

pub(crate) async fn canon_auto_backup_with_state(
    app: Option<&AppHandle>,
    state: Option<&CanonCommandState>,
    request: CanonAutoBackupRequest,
) -> Result<CanonAutoBackupResult, String> {
    crate::fs_scope::assert_path(
        Path::new(&request.project_path),
        crate::fs_scope::Access::Write,
    )?;
    let _op_guard = op_lock().lock().await;
    reset_cancel();
    let write_lock = state.map(|s| s.write_lock(&request.project_path));
    let _write_guard = match write_lock.as_ref() {
        Some(lock) => Some(lock.lock().await),
        None => None,
    };
    let app_owned = app.cloned();
    tauri::async_runtime::spawn_blocking(move || {
        run_guarded("canon_auto_backup", || {
            let _mutation = crate::commands::fs::lock_file_mutations()?;
            auto_backup_impl_with_progress(&request, app_owned.as_ref())
        })
    })
    .await
    .map_err(|e| format!("export task join error: {e}"))?
}

// ──────────────────────────────────────────────────────────────────────────
// `#[tauri::command]` 包装（JS 侧 invoke("canon_export_project", { request })）
// ──────────────────────────────────────────────────────────────────────────

/// 导出项目备份包（zip + SHA-256 sidecar；可选本地 AES-256 口令）。
#[tauri::command]
pub async fn canon_export_project(
    app: tauri::AppHandle,
    request: CanonExportRequest,
) -> Result<CanonExportResult, String> {
    crate::panic_guard::run_guarded_async("canon_export_project", async move {
        crate::app_lock::require_unlocked_async().await?;
        let state = app.try_state::<CanonCommandState>();
        canon_export_with_state(Some(&app), state.as_ref().map(|s| s.inner()), request).await
    })
    .await
}

/// 从备份包恢复项目（校验通过后原子替换；替换前自动备份现状）。
#[tauri::command]
pub async fn canon_restore_project(
    app: tauri::AppHandle,
    request: CanonRestoreRequest,
) -> Result<CanonRestoreResult, String> {
    crate::panic_guard::run_guarded_async("canon_restore_project", async move {
        crate::app_lock::require_unlocked_async().await?;
        let state = app.try_state::<CanonCommandState>();
        canon_restore_with_state(Some(&app), state.as_ref().map(|s| s.inner()), request).await
    })
    .await
}

/// 只校验备份包完整性（容器 SHA-256 + 内容摘要），不做任何写操作。
#[tauri::command]
pub async fn canon_verify_export(request: CanonVerifyRequest) -> Result<CanonVerifyResult, String> {
    crate::panic_guard::run_guarded_async("canon_verify_export", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&request.zip_path), crate::fs_scope::Access::Read)?;
        tauri::async_runtime::spawn_blocking(move || {
            run_guarded("canon_verify_export", || verify_export_impl(&request))
        })
        .await
        .map_err(|e| format!("export task join error: {e}"))?
    })
    .await
}

/// supersede / schema 迁移前的自动备份（TS 编排层显式调用）。
#[tauri::command]
pub async fn canon_auto_backup(
    app: tauri::AppHandle,
    request: CanonAutoBackupRequest,
) -> Result<CanonAutoBackupResult, String> {
    crate::panic_guard::run_guarded_async("canon_auto_backup", async move {
        crate::app_lock::require_unlocked_async().await?;
        let state = app.try_state::<CanonCommandState>();
        canon_auto_backup_with_state(Some(&app), state.as_ref().map(|s| s.inner()), request).await
    })
    .await
}

// ──────────────────────────────────────────────────────────────────────────
// 测试（导出→校验→恢复全链路 + 篡改/口令/ZipSlip/自动备份）
// ──────────────────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "export_tests.rs"]
mod tests;
