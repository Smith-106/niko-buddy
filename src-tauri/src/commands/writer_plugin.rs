// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Pure-declarative `niko-buddy-writer` plugin manager for Google Antigravity workspaces.
//!
//! ## Compliance & Security Invariants (C-007 + Google Antigravity ToS)
//! 1. **100% Declarative**: embedded plugin assets contain ONLY `.json` and `.md` files —
//!    ZERO executable scripts, ZERO `hooks.json`, ZERO shell wrappers.
//! 2. **Zero Config Pollution**: NEVER reads or modifies `~/.gemini/config/config.json`.
//! 3. **Zero Code-Repo Overhead (Isolated Default)**: project sync installs the shared plugin
//!    bundle into `<home>/.niko-buddy/agy-plugin/niko-buddy-writer/` (outside
//!    `~/.gemini/config/plugins/`) and links only the target novel project via a thin
//!    `<projectPath>/.agents/plugins.json` entry + bounded `AGENTS.md` marker block.
//! 4. **Optional Global Install (Disabled by Default)**: `writer_plugin_install_global`
//!    defaults to `enable = false` (`"disabled": true` in `plugin.json`) so unrelated code
//!    repositories incur zero idle prompt overhead unless explicitly enabled by the user.
//! 5. **Draft-first & Role Separation**: declarative playbooks document `[RO]` read-only
//!    roles (`canon-auditor`, `literary-critic`), whose actual write prohibition is enforced
//!    externally by the MCP `reviewer` profile (capped at `SessionScope::Project`, or `SessionScope::Read`).

use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::antigravity_acp::{clean_display_path, detect_parent_code_repo_warning};
use super::fs::{lock_file_mutations, write_atomic_physical_bytes};
use super::local_cli_config::resolve_home_dir;
use crate::agent_gate_policy::{
    assert_no_symlink_in_ancestors, metadata_is_symlink_or_reparse_point,
};
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

#[cfg(test)]
use super::writer_plugin_templates::{
    build_dual_profile_antigravity_mcp_config, render_dual_profile_antigravity_mcp_config_json,
    render_plugin_manifest, AGENT_CANON_AUDITOR, AGENT_DE_AI_STYLIST, AGENT_LITERARY_CRITIC,
    AGENT_NOVEL_ARCHITECT, AGENT_NOVEL_WRITER, DUAL_PROFILE_MCP_EXAMPLE_FILENAME,
    DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME, DUAL_PROFILE_MCP_TIMEOUT_SECONDS,
    DUAL_PROFILE_MCP_TOKEN_PLACEHOLDER, DUAL_PROFILE_MCP_WRITER_SERVER_NAME, RULES_AGENTS_MD,
    SKILL_BOOK_ARCHITECT, SKILL_CHAPTER_DRAFT, SKILL_DE_AI_POLISH, SKILL_SIX_DIM_REVIEW,
    SKILL_STORY_OPS, STATIC_PLUGIN_MARKDOWN_FILES,
};
use super::writer_plugin_templates::{
    build_plugin_bundle, compute_plugin_bundle_content_sha256, sha256_hex, AGENT_COUNT,
    DISABLE_GLOBAL_COMMAND, ENABLE_GLOBAL_COMMAND, ISOLATED_PLUGIN_ROOT_REF,
    LEGACY_AGENT_PLAYBOOK_PATHS, MARKER_END, MARKER_START, MARKER_VERSION_PREFIX,
    MARKER_VERSION_SUFFIX, PROJECT_AGENTS_MD_BLOCK, PROJECT_CLAUDE_MD_BLOCK, SKILL_COUNT,
};
pub(crate) use super::writer_plugin_templates::{WRITER_PLUGIN_NAME, WRITER_PLUGIN_VERSION};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WriterPluginStatus {
    pub plugin_name: String,
    pub plugin_version: String,
    pub declarative_only: bool,
    pub skill_count: usize,
    pub agent_count: usize,
    pub isolated_plugin_path: String,
    pub isolated_plugin_up_to_date: bool,
    pub project_path: Option<String>,
    pub project_state: String,
    pub project_version: Option<String>,
    pub project_has_claude_md: bool,
    pub global_installed: bool,
    pub global_enabled: bool,
    pub global_up_to_date: bool,
    pub global_path: Option<String>,
    pub parent_code_repo_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WriterPluginSyncResult {
    pub ok: bool,
    pub plugin_name: String,
    pub plugin_version: String,
    pub project_path: String,
    pub include_claude_md: bool,
    pub written_files: Vec<String>,
    pub unchanged_files: Vec<String>,
    pub agents_md_preserved_user_content: bool,
    pub parent_code_repo_warning: Option<String>,
    pub status: WriterPluginStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WriterPluginGlobalResult {
    pub ok: bool,
    pub plugin_name: String,
    pub plugin_version: String,
    pub install_path: String,
    pub enabled: bool,
    pub disabled: bool,
    pub written_files: Vec<String>,
    pub unchanged_files: Vec<String>,
    pub enable_command: String,
    pub disable_command: String,
}

fn isolated_plugin_dir(home: &Path) -> PathBuf {
    home.join(".niko-buddy")
        .join("agy-plugin")
        .join(WRITER_PLUGIN_NAME)
}

fn global_plugin_dir(home: &Path) -> PathBuf {
    home.join(".gemini")
        .join("config")
        .join("plugins")
        .join(WRITER_PLUGIN_NAME)
}

fn validate_existing_dir_root(raw: &str, label: &str) -> Result<PathBuf, String> {
    if raw.is_empty() || raw.trim().is_empty() {
        return Err(format!("{label} must not be empty"));
    }
    if raw.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(format!(
            "{label} must not contain NUL or control characters"
        ));
    }
    let normalized_slashes = raw.replace('\\', "/");
    if normalized_slashes.split('/').any(|seg| seg == "..") {
        return Err(format!("{label} must not contain '..' traversal segments"));
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(format!("{label} must be an absolute path: {raw}"));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!(
            "{label} must not contain parent traversal components"
        ));
    }
    // Strip any trailing separator (and trailing `.`) so `symlink_metadata` inspects
    // the directory entry itself instead of traversing a symlink/junction root.
    let normalized: PathBuf = path.components().collect();
    let meta = fs::symlink_metadata(&normalized).ctx_fmt(format_args!(
        "{label} does not exist or cannot be inspected"
    ))?;
    if metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "{label} must not be a symlink or reparse point: {}",
            clean_display_path(&normalized)
        ));
    }
    if !meta.is_dir() {
        return Err(format!(
            "{label} must be an existing directory: {}",
            clean_display_path(&normalized)
        ));
    }
    let canonical =
        fs::canonicalize(&normalized).ctx_fmt(format_args!("Failed to canonicalize {label}"))?;
    if !canonical.is_dir() {
        return Err(format!(
            "{label} is not a directory: {}",
            clean_display_path(&canonical)
        ));
    }
    Ok(canonical)
}

fn probe_dir_writable(dir: &Path, label: &str) -> Result<(), String> {
    let probe_name = format!(
        ".nb-write-probe-{}-{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    );
    let probe_path = dir.join(probe_name);
    let file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_path)
        .ctx_fmt(format_args!(
            "{label} is not writable ({})",
            clean_display_path(dir)
        ))?;
    drop(file);
    let _ = fs::remove_file(&probe_path);
    Ok(())
}

fn read_regular_file_if_present(root: &Path, target: &Path) -> Result<Option<Vec<u8>>, String> {
    assert_no_symlink_in_ancestors(root, target)?;
    match fs::symlink_metadata(target) {
        Ok(meta) => {
            if metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "Symlink or reparse point rejected: {}",
                    clean_display_path(target)
                ));
            }
            if !meta.is_file() {
                return Err(format!(
                    "Expected regular file but found non-file: {}",
                    clean_display_path(target)
                ));
            }
            let bytes = fs::read(target).ctx_fmt(format_args!(
                "Failed to read '{}'",
                clean_display_path(target)
            ))?;
            Ok(Some(bytes))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!(
            "Failed to inspect '{}': {e}",
            clean_display_path(target)
        )),
    }
}

const MANAGED_HASHES_FILENAME: &str = ".managed-hashes.json";

fn load_managed_hashes(plugin_dir: &Path) -> std::collections::BTreeMap<String, String> {
    let path = plugin_dir.join(MANAGED_HASHES_FILENAME);
    fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_managed_hashes(plugin_dir: &Path, hashes: &std::collections::BTreeMap<String, String>) {
    let path = plugin_dir.join(MANAGED_HASHES_FILENAME);
    if let Ok(mut bytes) = serde_json::to_vec_pretty(hashes) {
        bytes.push(b'\n');
        let _ = write_atomic_physical_bytes(&path, &bytes);
    }
}

fn backup_modified_file(root: &Path, target: &Path, existing: &[u8]) -> Result<(), String> {
    let mut bak_os = target.as_os_str().to_os_string();
    bak_os.push(".bak");
    let bak_path = std::path::PathBuf::from(bak_os);
    assert_no_symlink_in_ancestors(root, &bak_path)?;
    write_atomic_physical_bytes(&bak_path, existing)
}

fn write_managed_file(
    root: &Path,
    target: &Path,
    content: &[u8],
    written_files: &mut Vec<String>,
    unchanged_files: &mut Vec<String>,
) -> Result<(), String> {
    write_managed_file_with_hash(root, target, content, None, written_files, unchanged_files)
}

fn write_managed_file_with_hash(
    root: &Path,
    target: &Path,
    content: &[u8],
    prev_managed_hash: Option<&str>,
    written_files: &mut Vec<String>,
    unchanged_files: &mut Vec<String>,
) -> Result<(), String> {
    assert_no_symlink_in_ancestors(root, target)?;
    if let Some(parent) = target.parent() {
        assert_no_symlink_in_ancestors(root, parent)?;
        fs::create_dir_all(parent).ctx_fmt(format_args!(
            "Failed to create directory '{}'",
            clean_display_path(parent)
        ))?;
    }
    assert_no_symlink_in_ancestors(root, target)?;

    let display = clean_display_path(target);
    if let Some(existing) = read_regular_file_if_present(root, target)? {
        if existing == content {
            unchanged_files.push(display);
            return Ok(());
        }
        // #138.7: 按内容 SHA-256 检测是否被用户改写；偏离上次受管哈希（或无记录）时创建 `.bak` 备份。
        let existing_hash = sha256_hex(&existing);
        let unmodified_managed = prev_managed_hash.is_some_and(|h| h == existing_hash);
        if !unmodified_managed {
            backup_modified_file(root, target, &existing)?;
        }
    }
    write_atomic_physical_bytes(target, content)?;
    written_files.push(display);
    Ok(())
}

fn write_plugin_bundle(
    home_root: &Path,
    plugin_dir: &Path,
    disabled: Option<bool>,
    written_files: &mut Vec<String>,
    unchanged_files: &mut Vec<String>,
) -> Result<(), String> {
    assert_no_symlink_in_ancestors(home_root, plugin_dir)?;
    fs::create_dir_all(plugin_dir).ctx_fmt(format_args!(
        "Failed to create plugin directory '{}'",
        clean_display_path(plugin_dir)
    ))?;
    assert_no_symlink_in_ancestors(home_root, plugin_dir)?;
    probe_dir_writable(plugin_dir, "Plugin directory")?;

    let prev_hashes = load_managed_hashes(plugin_dir);
    let mut next_hashes = std::collections::BTreeMap::new();

    for (rel_path, body) in build_plugin_bundle(disabled) {
        let mut target = plugin_dir.to_path_buf();
        for seg in rel_path.split('/') {
            target.push(seg);
        }
        write_managed_file_with_hash(
            home_root,
            &target,
            body.as_bytes(),
            prev_hashes.get(&rel_path).map(String::as_str),
            written_files,
            unchanged_files,
        )?;
        next_hashes.insert(rel_path.to_string(), sha256_hex(body.as_bytes()));
    }

    // Prune legacy pre-1.4.1 frontmatter-less `agents/*.md` files so declarative
    // playbooks stay cleanly decoupled from host custom-agent directories.
    // #138.7: 若旧 playbook 被用户自定义过，则先备份至 `.backups/<file>.bak` 再清理，绝不静默丢弃。
    for rel_path in LEGACY_AGENT_PLAYBOOK_PATHS {
        let mut legacy = plugin_dir.to_path_buf();
        for seg in rel_path.split('/') {
            legacy.push(seg);
        }
        assert_no_symlink_in_ancestors(home_root, &legacy)?;
        match fs::symlink_metadata(&legacy) {
            Ok(meta) => {
                if meta.is_file() {
                    if let Ok(existing) = fs::read(&legacy) {
                        let existing_hash = sha256_hex(&existing);
                        let unmodified_managed = prev_hashes
                            .get(rel_path)
                            .is_some_and(|h| h == &existing_hash);
                        if !existing.is_empty() && !unmodified_managed {
                            let backups_dir = plugin_dir.join(".backups");
                            let file_name = legacy
                                .file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("legacy-playbook.md");
                            let bak_target = backups_dir.join(format!("{file_name}.bak"));
                            let _ = fs::create_dir_all(&backups_dir);
                            let _ = write_atomic_physical_bytes(&bak_target, &existing);
                        }
                    }
                    fs::remove_file(&legacy).ctx_fmt(format_args!(
                        "Failed to remove legacy file '{}'",
                        clean_display_path(&legacy)
                    ))?;
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(err) => {
                return Err(format!(
                    "Failed to inspect legacy file '{}': {err}",
                    clean_display_path(&legacy)
                ));
            }
        }
    }
    let legacy_agents_dir = plugin_dir.join("agents");
    if let Ok(meta) = fs::symlink_metadata(&legacy_agents_dir) {
        if !metadata_is_symlink_or_reparse_point(&meta) && meta.is_dir() {
            if let Ok(mut entries) = fs::read_dir(&legacy_agents_dir) {
                if entries.next().is_none() {
                    let _ = fs::remove_dir(&legacy_agents_dir);
                }
            }
        }
    }
    save_managed_hashes(plugin_dir, &next_hashes);
    Ok(())
}

fn managed_content_matches_sha256(actual: &[u8], expected: &[u8]) -> bool {
    actual.len() == expected.len()
        && sha256_hex(actual) == sha256_hex(expected)
        && actual == expected
}

fn is_plugin_bundle_up_to_date(
    home_root: &Path,
    plugin_dir: &Path,
    disabled: Option<bool>,
) -> bool {
    if assert_no_symlink_in_ancestors(home_root, plugin_dir).is_err() {
        return false;
    }
    for rel_path in LEGACY_AGENT_PLAYBOOK_PATHS {
        let mut legacy = plugin_dir.to_path_buf();
        for seg in rel_path.split('/') {
            legacy.push(seg);
        }
        if !matches!(read_regular_file_if_present(home_root, &legacy), Ok(None)) {
            return false;
        }
    }
    let expected_content_sha256 = compute_plugin_bundle_content_sha256();
    for (rel_path, expected_body) in build_plugin_bundle(disabled) {
        let mut target = plugin_dir.to_path_buf();
        for seg in rel_path.split('/') {
            target.push(seg);
        }
        match read_regular_file_if_present(home_root, &target) {
            Ok(Some(actual)) => {
                if !managed_content_matches_sha256(&actual, expected_body.as_bytes()) {
                    return false;
                }
                if rel_path == "plugin.json" {
                    let parsed = serde_json::from_slice::<Value>(&actual).ok();
                    let manifest_hash = parsed
                        .as_ref()
                        .and_then(|v| v.get("contentSha256"))
                        .and_then(Value::as_str);
                    if manifest_hash != Some(expected_content_sha256.as_str()) {
                        return false;
                    }
                }
            }
            _ => return false,
        }
    }
    true
}

/// Merge `{"path": "~/.niko-buddy/agy-plugin"}` into `<projectPath>/.agents/plugins.json`.
/// Fail-closed on malformed JSON, non-object root, or non-array `"entries"`.
pub(crate) fn merge_project_plugins_json(existing: Option<&str>) -> Result<String, String> {
    match existing {
        None => {
            let doc = json!({
                "entries": [
                    { "path": ISOLATED_PLUGIN_ROOT_REF }
                ]
            });
            let mut out = serde_json::to_string_pretty(&doc).ctx_str()?;
            out.push('\n');
            Ok(out)
        }
        Some(raw) => {
            let mut doc: Value = serde_json::from_str(raw)
                .ctx("Existing .agents/plugins.json is malformed JSON (refusing to overwrite)")?;
            let root = doc.as_object_mut().ok_or_msg(
                "Existing .agents/plugins.json root must be a JSON object (refusing to overwrite)",
            )?;
            let entries_val = root
                .entry("entries".to_string())
                .or_insert_with(|| json!([]));
            let entries = entries_val.as_array_mut().ok_or_msg(
                "Existing .agents/plugins.json `entries` must be a JSON array (refusing to overwrite)",
            )?;
            let already_present = entries.iter().any(|entry| {
                entry.get("path").and_then(Value::as_str) == Some(ISOLATED_PLUGIN_ROOT_REF)
            });
            if already_present {
                return Ok(raw.to_string());
            }
            entries.push(json!({ "path": ISOLATED_PLUGIN_ROOT_REF }));
            let mut out = serde_json::to_string_pretty(&doc).ctx_str()?;
            out.push('\n');
            Ok(out)
        }
    }
}

fn project_plugins_json_has_entry(raw: &str) -> bool {
    let Ok(doc) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    doc.as_object()
        .and_then(|o| o.get("entries"))
        .and_then(Value::as_array)
        .is_some_and(|entries| {
            entries.iter().any(|entry| {
                entry.get("path").and_then(Value::as_str) == Some(ISOLATED_PLUGIN_ROOT_REF)
            })
        })
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MarkerInspect<'a> {
    Absent,
    Valid {
        start: usize,
        end_exclusive: usize,
        block: &'a str,
        version: Option<String>,
    },
    Malformed(String),
}

fn inspect_marker_block<'a>(raw: &'a str, file_label: &str) -> MarkerInspect<'a> {
    let starts: Vec<usize> = raw.match_indices(MARKER_START).map(|(i, _)| i).collect();
    let ends: Vec<usize> = raw.match_indices(MARKER_END).map(|(i, _)| i).collect();
    if starts.is_empty() && ends.is_empty() {
        return MarkerInspect::Absent;
    }
    if starts.len() > 1 || ends.len() > 1 {
        return MarkerInspect::Malformed(format!(
            "{file_label} contains duplicate `{MARKER_START}`/`{MARKER_END}` markers; fix manually before syncing"
        ));
    }
    if starts.len() != ends.len() {
        return MarkerInspect::Malformed(format!(
            "{file_label} contains mismatched `{MARKER_START}`/`{MARKER_END}` markers; fix manually before syncing"
        ));
    }
    let start = starts[0];
    let end = ends[0];
    if end < start + MARKER_START.len() {
        return MarkerInspect::Malformed(format!(
            "{file_label} contains reversed `{MARKER_END}` before `{MARKER_START}`; fix manually before syncing"
        ));
    }
    let end_exclusive = end + MARKER_END.len();
    let block = &raw[start..end_exclusive];
    let version = block.lines().find_map(|line| {
        let trimmed = line.trim();
        trimmed
            .strip_prefix(MARKER_VERSION_PREFIX)
            .and_then(|rest| rest.strip_suffix(MARKER_VERSION_SUFFIX))
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(String::from)
    });
    MarkerInspect::Valid {
        start,
        end_exclusive,
        block,
        version,
    }
}

/// Non-destructive marker-block merge preserving user text before/after markers.
/// Fail-closed on duplicate, mismatched, or reversed markers.
pub(crate) fn merge_marker_block(
    existing: Option<&str>,
    managed_block: &str,
    file_label: &str,
) -> Result<(String, bool), String> {
    let Some(raw) = existing else {
        return Ok((format!("{managed_block}\n"), false));
    };

    match inspect_marker_block(raw, file_label) {
        MarkerInspect::Malformed(err) => Err(err),
        MarkerInspect::Valid {
            start,
            end_exclusive,
            ..
        } => {
            let before = &raw[..start];
            let after = &raw[end_exclusive..];
            let preserved = !before.trim().is_empty() || !after.trim().is_empty();
            let mut merged =
                String::with_capacity(before.len() + managed_block.len() + after.len() + 1);
            merged.push_str(before);
            merged.push_str(managed_block);
            merged.push_str(after);
            if after.is_empty() && !merged.ends_with('\n') {
                merged.push('\n');
            }
            Ok((merged, preserved))
        }
        MarkerInspect::Absent => {
            if raw.trim().is_empty() {
                return Ok((format!("{managed_block}\n"), false));
            }
            let mut merged = raw.to_string();
            if !merged.ends_with('\n') {
                merged.push('\n');
            }
            merged.push('\n');
            merged.push_str(managed_block);
            merged.push('\n');
            Ok((merged, true))
        }
    }
}

/// Inspect isolated plugin status, optional project sync state, and optional global install status.
pub(crate) fn status_in(
    home: &Path,
    project_path: Option<&str>,
) -> Result<WriterPluginStatus, String> {
    let home_root = validate_existing_dir_root(&home.to_string_lossy(), "homeDir")?;
    let isolated_dir = isolated_plugin_dir(&home_root);
    let isolated_up_to_date = is_plugin_bundle_up_to_date(&home_root, &isolated_dir, None);

    let global_dir = global_plugin_dir(&home_root);
    let global_manifest_path = global_dir.join("plugin.json");
    let (global_installed, global_enabled, global_up_to_date, global_path) =
        match read_regular_file_if_present(&home_root, &global_manifest_path) {
            Ok(Some(manifest_bytes)) => {
                let parsed = serde_json::from_slice::<Value>(&manifest_bytes).ok();
                let enabled = parsed
                    .as_ref()
                    .and_then(|v| v.get("disabled"))
                    .and_then(Value::as_bool)
                    .map(|disabled| !disabled)
                    .unwrap_or_else(|| parsed.is_some());
                let up_to_date = parsed.is_some()
                    && is_plugin_bundle_up_to_date(&home_root, &global_dir, Some(!enabled));
                (
                    true,
                    enabled,
                    up_to_date,
                    Some(clean_display_path(&global_dir)),
                )
            }
            _ => (false, false, false, None),
        };

    let trimmed_project = project_path.map(str::trim).filter(|s| !s.is_empty());
    let (resolved_project_path, project_state, project_version, project_has_claude_md, parent_warn) =
        if let Some(raw_proj) = trimmed_project {
            let proj_root = validate_existing_dir_root(raw_proj, "projectPath")?;
            let warning = detect_parent_code_repo_warning(&proj_root);

            let plugins_json_path = proj_root.join(".agents").join("plugins.json");
            let has_plugins_entry =
                match read_regular_file_if_present(&proj_root, &plugins_json_path) {
                    Ok(Some(bytes)) => String::from_utf8(bytes)
                        .map(|s| project_plugins_json_has_entry(&s))
                        .unwrap_or(false),
                    _ => false,
                };

            let agents_md_path = proj_root.join("AGENTS.md");
            let (agents_marker_present, agents_block_up_to_date, project_version) =
                match read_regular_file_if_present(&proj_root, &agents_md_path) {
                    Ok(Some(bytes)) => match String::from_utf8(bytes) {
                        Ok(text) => match inspect_marker_block(&text, "AGENTS.md") {
                            MarkerInspect::Valid { block, version, .. } => (
                                true,
                                managed_content_matches_sha256(
                                    block.as_bytes(),
                                    PROJECT_AGENTS_MD_BLOCK.as_bytes(),
                                ),
                                version,
                            ),
                            MarkerInspect::Malformed(_) => (true, false, None),
                            MarkerInspect::Absent => (false, false, None),
                        },
                        Err(_) => (false, false, None),
                    },
                    _ => (false, false, None),
                };

            let claude_md_path = proj_root.join("CLAUDE.md");
            let (claude_marker_present, claude_block_up_to_date) =
                match read_regular_file_if_present(&proj_root, &claude_md_path) {
                    Ok(Some(bytes)) => match String::from_utf8(bytes) {
                        Ok(text) => match inspect_marker_block(&text, "CLAUDE.md") {
                            MarkerInspect::Valid { block, .. } => (
                                true,
                                managed_content_matches_sha256(
                                    block.as_bytes(),
                                    PROJECT_CLAUDE_MD_BLOCK.as_bytes(),
                                ),
                            ),
                            MarkerInspect::Malformed(_) => (true, false),
                            MarkerInspect::Absent => (false, false),
                        },
                        Err(_) => (false, false),
                    },
                    _ => (false, false),
                };

            let state = if has_plugins_entry && agents_marker_present {
                if isolated_up_to_date
                    && agents_block_up_to_date
                    && project_version.as_deref() == Some(WRITER_PLUGIN_VERSION)
                    && (!claude_marker_present || claude_block_up_to_date)
                {
                    "synced"
                } else {
                    "needs_update"
                }
            } else if has_plugins_entry || agents_marker_present || claude_marker_present {
                "needs_update"
            } else {
                "not_synced"
            };

            (
                Some(clean_display_path(&proj_root)),
                state.to_string(),
                project_version,
                claude_marker_present,
                warning,
            )
        } else {
            (None, "not_synced".to_string(), None, false, None)
        };

    let status = WriterPluginStatus {
        plugin_name: WRITER_PLUGIN_NAME.to_string(),
        plugin_version: WRITER_PLUGIN_VERSION.to_string(),
        declarative_only: true,
        skill_count: SKILL_COUNT,
        agent_count: AGENT_COUNT,
        isolated_plugin_path: clean_display_path(&isolated_dir),
        isolated_plugin_up_to_date: isolated_up_to_date,
        project_path: resolved_project_path,
        project_state,
        project_version,
        project_has_claude_md,
        global_installed,
        global_enabled,
        global_up_to_date,
        global_path,
        parent_code_repo_warning: parent_warn,
    };
    if let Some(drift) = detect_writer_plugin_version_drift(&status) {
        log::info!(
            "[writer_plugin] version drift detected (installed={:?}, expected={}, state={}): {}",
            drift.installed_version,
            drift.expected_version,
            drift.project_state,
            drift.reason
        );
    }
    Ok(status)
}

/// Sync the shared isolated `niko-buddy-writer` bundle (`<home>/.niko-buddy/agy-plugin/niko-buddy-writer`)
/// and write the thin non-destructive scaffold inside `<projectPath>`.
pub(crate) fn sync_project_in(
    home: &Path,
    project_path: &str,
    include_claude_md: bool,
) -> Result<WriterPluginSyncResult, String> {
    let _mutation = lock_file_mutations()?;
    let home_root = validate_existing_dir_root(&home.to_string_lossy(), "homeDir")?;
    let proj_root = validate_existing_dir_root(project_path.trim(), "projectPath")?;
    probe_dir_writable(&proj_root, "Project directory")?;

    // Pre-validate all existing project files BEFORE mutating anything on disk (fail-closed!).
    let plugins_json_path = proj_root.join(".agents").join("plugins.json");
    let existing_plugins_raw = match read_regular_file_if_present(&proj_root, &plugins_json_path)? {
        Some(bytes) => Some(String::from_utf8(bytes).map_err(|_| {
            "Existing .agents/plugins.json is not valid UTF-8 (refusing to overwrite)".to_string()
        })?),
        None => None,
    };
    let merged_plugins_json = merge_project_plugins_json(existing_plugins_raw.as_deref())?;

    let agents_md_path = proj_root.join("AGENTS.md");
    let existing_agents_raw = match read_regular_file_if_present(&proj_root, &agents_md_path)? {
        Some(bytes) => Some(String::from_utf8(bytes).map_err(|_| {
            "Existing AGENTS.md is not valid UTF-8 (refusing to overwrite)".to_string()
        })?),
        None => None,
    };
    let (merged_agents_md, agents_md_preserved_user_content) = merge_marker_block(
        existing_agents_raw.as_deref(),
        PROJECT_AGENTS_MD_BLOCK,
        "AGENTS.md",
    )?;

    let claude_md_path = proj_root.join("CLAUDE.md");
    let merged_claude_md = if include_claude_md {
        let existing_claude_raw = match read_regular_file_if_present(&proj_root, &claude_md_path)? {
            Some(bytes) => Some(String::from_utf8(bytes).map_err(|_| {
                "Existing CLAUDE.md is not valid UTF-8 (refusing to overwrite)".to_string()
            })?),
            None => None,
        };
        let (merged, _) = merge_marker_block(
            existing_claude_raw.as_deref(),
            PROJECT_CLAUDE_MD_BLOCK,
            "CLAUDE.md",
        )?;
        Some(merged)
    } else {
        None
    };

    let mut written_files = Vec::new();
    let mut unchanged_files = Vec::new();

    // 1. Write/update isolated shared plugin directory (outside ~/.gemini/config/plugins/).
    let isolated_dir = isolated_plugin_dir(&home_root);
    write_plugin_bundle(
        &home_root,
        &isolated_dir,
        None,
        &mut written_files,
        &mut unchanged_files,
    )?;

    // 2. Write thin project scaffold files atomically.
    write_managed_file(
        &proj_root,
        &plugins_json_path,
        merged_plugins_json.as_bytes(),
        &mut written_files,
        &mut unchanged_files,
    )?;
    write_managed_file(
        &proj_root,
        &agents_md_path,
        merged_agents_md.as_bytes(),
        &mut written_files,
        &mut unchanged_files,
    )?;
    if let Some(claude_content) = merged_claude_md {
        write_managed_file(
            &proj_root,
            &claude_md_path,
            claude_content.as_bytes(),
            &mut written_files,
            &mut unchanged_files,
        )?;
    }

    let status = status_in(&home_root, Some(&clean_display_path(&proj_root)))?;
    let parent_code_repo_warning = status.parent_code_repo_warning.clone();

    Ok(WriterPluginSyncResult {
        ok: true,
        plugin_name: WRITER_PLUGIN_NAME.to_string(),
        plugin_version: WRITER_PLUGIN_VERSION.to_string(),
        project_path: clean_display_path(&proj_root),
        include_claude_md,
        written_files,
        unchanged_files,
        agents_md_preserved_user_content,
        parent_code_repo_warning,
        status,
    })
}

/// Optional global install into `<home>/.gemini/config/plugins/niko-buddy-writer/`
/// (defaults to `enable = false` -> `"disabled": true`). NEVER touches `~/.gemini/config/config.json`.
pub(crate) fn install_global_in(
    home: &Path,
    enable: bool,
) -> Result<WriterPluginGlobalResult, String> {
    let _mutation = lock_file_mutations()?;
    let home_root = validate_existing_dir_root(&home.to_string_lossy(), "homeDir")?;
    let global_dir = global_plugin_dir(&home_root);
    let disabled = !enable;

    let mut written_files = Vec::new();
    let mut unchanged_files = Vec::new();

    write_plugin_bundle(
        &home_root,
        &global_dir,
        Some(disabled),
        &mut written_files,
        &mut unchanged_files,
    )?;

    Ok(WriterPluginGlobalResult {
        ok: true,
        plugin_name: WRITER_PLUGIN_NAME.to_string(),
        plugin_version: WRITER_PLUGIN_VERSION.to_string(),
        install_path: clean_display_path(&global_dir),
        enabled: enable,
        disabled,
        written_files,
        unchanged_files,
        enable_command: ENABLE_GLOBAL_COMMAND.to_string(),
        disable_command: DISABLE_GLOBAL_COMMAND.to_string(),
    })
}

/// 结构化插件版本漂移探测结果（Issue #210-8：供启动/状态健康检查复用）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WriterPluginVersionDrift {
    pub installed_version: Option<String>,
    pub expected_version: String,
    pub project_state: String,
    pub reason: String,
}

fn parse_semver_core(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let core = trimmed.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// 严格语义版本比较：当 `installed < expected` 时返回 `true`。
pub fn is_semver_older(installed: &str, expected: &str) -> bool {
    match (parse_semver_core(installed), parse_semver_core(expected)) {
        (Some(a), Some(b)) => a < b,
        _ => false,
    }
}

/// 探测当前项目/全局工作区写作插件是否存在版本漂移（`< WRITER_PLUGIN_VERSION` 或托管块过期，Issue #210-8）。
pub fn detect_writer_plugin_version_drift(
    status: &WriterPluginStatus,
) -> Option<WriterPluginVersionDrift> {
    if status.project_state == "not_synced" {
        return None;
    }
    if let Some(installed) = status.project_version.as_deref() {
        if is_semver_older(installed, &status.plugin_version) {
            return Some(WriterPluginVersionDrift {
                installed_version: Some(installed.to_string()),
                expected_version: status.plugin_version.clone(),
                project_state: status.project_state.clone(),
                reason: format!(
                    "Workspace writer plugin version {installed} is older than bundled {}",
                    status.plugin_version
                ),
            });
        }
    }
    if status.project_state == "needs_update" || !status.isolated_plugin_up_to_date {
        return Some(WriterPluginVersionDrift {
            installed_version: status.project_version.clone(),
            expected_version: status.plugin_version.clone(),
            project_state: status.project_state.clone(),
            reason: format!(
                "Workspace writer plugin scaffold requires update to {}",
                status.plugin_version
            ),
        });
    }
    None
}

fn require_home_dir() -> Result<PathBuf, String> {
    resolve_home_dir().ok_or_msg("Unable to resolve user home directory")
}

#[tauri::command]
pub async fn writer_plugin_status(
    project_path: Option<String>,
) -> Result<WriterPluginStatus, String> {
    crate::panic_guard::run_guarded_async("writer_plugin_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        if let Some(p) = project_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            crate::fs_scope::assert_path(Path::new(p), crate::fs_scope::Access::Read)?;
        }
        crate::panic_guard::run_guarded_blocking("writer_plugin_status", move || {
            let home = require_home_dir()?;
            status_in(&home, project_path.as_deref())
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn writer_plugin_sync_project(
    project_path: String,
    include_claude_md: Option<bool>,
) -> Result<WriterPluginSyncResult, String> {
    crate::panic_guard::run_guarded_async("writer_plugin_sync_project", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Write)?;
        let include_claude = include_claude_md.unwrap_or(false);
        crate::panic_guard::run_guarded_blocking("writer_plugin_sync_project", move || {
            let home = require_home_dir()?;
            sync_project_in(&home, &project_path, include_claude)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn writer_plugin_install_global(
    enable: Option<bool>,
) -> Result<WriterPluginGlobalResult, String> {
    crate::panic_guard::run_guarded_async("writer_plugin_install_global", async move {
        crate::app_lock::require_unlocked_async().await?;
        let enabled = enable.unwrap_or(false);
        crate::panic_guard::run_guarded_blocking("writer_plugin_install_global", move || {
            let home = require_home_dir()?;
            install_global_in(&home, enabled)
        })
        .await
    })
    .await
}

#[cfg(test)]
#[path = "writer_plugin_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "writer_plugin_w30_coverage_tests.rs"]
mod w30_coverage_tests;

#[cfg(test)]
#[path = "writer_plugin_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "writer_plugin_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "writer_plugin_w3c5_tests.rs"]
mod w3c5_tests;
