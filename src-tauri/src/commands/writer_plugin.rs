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

#[cfg(test)]
use super::writer_plugin_templates::{
    build_dual_profile_antigravity_mcp_config, render_dual_profile_antigravity_mcp_config_json,
    render_plugin_manifest, AGENT_CANON_AUDITOR, AGENT_DE_AI_STYLIST, AGENT_LITERARY_CRITIC,
    AGENT_NOVEL_ARCHITECT, AGENT_NOVEL_WRITER, DUAL_PROFILE_MCP_EXAMPLE_FILENAME,
    DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME, DUAL_PROFILE_MCP_TIMEOUT_SECONDS,
    DUAL_PROFILE_MCP_TOKEN_PLACEHOLDER, DUAL_PROFILE_MCP_WRITER_SERVER_NAME, RULES_AGENTS_MD,
    SKILL_BOOK_ARCHITECT, SKILL_CHAPTER_DRAFT, SKILL_DE_AI_POLISH, SKILL_SIX_DIM_REVIEW,
    SKILL_STORY_OPS,
};
use super::writer_plugin_templates::{
    build_plugin_bundle, AGENT_COUNT, DISABLE_GLOBAL_COMMAND, ENABLE_GLOBAL_COMMAND,
    ISOLATED_PLUGIN_ROOT_REF, LEGACY_AGENT_PLAYBOOK_PATHS, MARKER_END, MARKER_START,
    MARKER_VERSION_PREFIX, MARKER_VERSION_SUFFIX, PROJECT_AGENTS_MD_BLOCK, PROJECT_CLAUDE_MD_BLOCK,
    SKILL_COUNT,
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
    let meta = fs::symlink_metadata(&normalized)
        .map_err(|e| format!("{label} does not exist or cannot be inspected: {e}"))?;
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
    let canonical = fs::canonicalize(&normalized)
        .map_err(|e| format!("Failed to canonicalize {label}: {e}"))?;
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
        .map_err(|e| format!("{label} is not writable ({}): {e}", clean_display_path(dir)))?;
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
            let bytes = fs::read(target)
                .map_err(|e| format!("Failed to read '{}': {e}", clean_display_path(target)))?;
            Ok(Some(bytes))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!(
            "Failed to inspect '{}': {e}",
            clean_display_path(target)
        )),
    }
}

fn write_managed_file(
    root: &Path,
    target: &Path,
    content: &[u8],
    written_files: &mut Vec<String>,
    unchanged_files: &mut Vec<String>,
) -> Result<(), String> {
    assert_no_symlink_in_ancestors(root, target)?;
    if let Some(parent) = target.parent() {
        assert_no_symlink_in_ancestors(root, parent)?;
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "Failed to create directory '{}': {e}",
                clean_display_path(parent)
            )
        })?;
    }
    assert_no_symlink_in_ancestors(root, target)?;

    let display = clean_display_path(target);
    if let Some(existing) = read_regular_file_if_present(root, target)? {
        if existing == content {
            unchanged_files.push(display);
            return Ok(());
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
    fs::create_dir_all(plugin_dir).map_err(|e| {
        format!(
            "Failed to create plugin directory '{}': {e}",
            clean_display_path(plugin_dir)
        )
    })?;
    assert_no_symlink_in_ancestors(home_root, plugin_dir)?;
    probe_dir_writable(plugin_dir, "Plugin directory")?;

    for (rel_path, body) in build_plugin_bundle(disabled) {
        let mut target = plugin_dir.to_path_buf();
        for seg in rel_path.split('/') {
            target.push(seg);
        }
        write_managed_file(
            home_root,
            &target,
            body.as_bytes(),
            written_files,
            unchanged_files,
        )?;
    }

    // Prune legacy pre-1.4.1 frontmatter-less `agents/*.md` files so declarative
    // playbooks stay cleanly decoupled from host custom-agent directories.
    for rel_path in LEGACY_AGENT_PLAYBOOK_PATHS {
        let mut legacy = plugin_dir.to_path_buf();
        for seg in rel_path.split('/') {
            legacy.push(seg);
        }
        assert_no_symlink_in_ancestors(home_root, &legacy)?;
        match fs::symlink_metadata(&legacy) {
            Ok(meta) => {
                if metadata_is_symlink_or_reparse_point(&meta) {
                    return Err(format!(
                        "Refusing to remove symlinked legacy file '{}'",
                        clean_display_path(&legacy)
                    ));
                }
                if meta.is_file() {
                    fs::remove_file(&legacy).map_err(|e| {
                        format!(
                            "Failed to remove legacy file '{}': {e}",
                            clean_display_path(&legacy)
                        )
                    })?;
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
    Ok(())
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
    for (rel_path, expected_body) in build_plugin_bundle(disabled) {
        let mut target = plugin_dir.to_path_buf();
        for seg in rel_path.split('/') {
            target.push(seg);
        }
        match read_regular_file_if_present(home_root, &target) {
            Ok(Some(actual)) if actual == expected_body.as_bytes() => {}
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
            let mut out = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
            out.push('\n');
            Ok(out)
        }
        Some(raw) => {
            let mut doc: Value = serde_json::from_str(raw).map_err(|e| {
                format!(
                    "Existing .agents/plugins.json is malformed JSON (refusing to overwrite): {e}"
                )
            })?;
            let root = doc.as_object_mut().ok_or_else(|| {
                "Existing .agents/plugins.json root must be a JSON object (refusing to overwrite)"
                    .to_string()
            })?;
            let entries_val = root
                .entry("entries".to_string())
                .or_insert_with(|| json!([]));
            let entries = entries_val.as_array_mut().ok_or_else(|| {
                "Existing .agents/plugins.json `entries` must be a JSON array (refusing to overwrite)"
                    .to_string()
            })?;
            let already_present = entries.iter().any(|entry| {
                entry.get("path").and_then(Value::as_str) == Some(ISOLATED_PLUGIN_ROOT_REF)
            });
            if already_present {
                return Ok(raw.to_string());
            }
            entries.push(json!({ "path": ISOLATED_PLUGIN_ROOT_REF }));
            let mut out = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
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
                            MarkerInspect::Valid { block, version, .. } => {
                                (true, block == PROJECT_AGENTS_MD_BLOCK, version)
                            }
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
                            MarkerInspect::Valid { block, .. } => {
                                (true, block == PROJECT_CLAUDE_MD_BLOCK)
                            }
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

    Ok(WriterPluginStatus {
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
    })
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

fn require_home_dir() -> Result<PathBuf, String> {
    resolve_home_dir().ok_or_else(|| "Unable to resolve user home directory".to_string())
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
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("writer_plugin_status", || {
                let home = require_home_dir()?;
                status_in(&home, project_path.as_deref())
            })
        })
        .await
        .map_err(|e| format!("writer_plugin_status task join error: {e}"))?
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
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("writer_plugin_sync_project", || {
                let home = require_home_dir()?;
                sync_project_in(&home, &project_path, include_claude)
            })
        })
        .await
        .map_err(|e| format!("writer_plugin_sync_project task join error: {e}"))?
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
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("writer_plugin_install_global", || {
                let home = require_home_dir()?;
                install_global_in(&home, enabled)
            })
        })
        .await
        .map_err(|e| format!("writer_plugin_install_global task join error: {e}"))?
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "nb-writer-plugin-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn embedded_bundle_is_strictly_declarative_and_within_budget() {
        let bundle = build_plugin_bundle(None);
        assert_eq!(
            bundle.len(),
            14,
            "plugin bundle must contain exactly 14 declarative files"
        );
        assert!(
            RULES_AGENTS_MD.len() <= 1800,
            "rules/AGENTS.md must be <= 1800 bytes, got {}",
            RULES_AGENTS_MD.len()
        );
        assert!(
            PROJECT_AGENTS_MD_BLOCK.len() <= 600,
            "project AGENTS.md block must be <= 600 bytes, got {}",
            PROJECT_AGENTS_MD_BLOCK.len()
        );

        let mut skill_count = 0usize;
        let mut agent_count = 0usize;
        let mut total_frontmatter_words = 0usize;

        for (block_name, block_content) in [
            ("PROJECT_AGENTS_MD_BLOCK", PROJECT_AGENTS_MD_BLOCK),
            ("PROJECT_CLAUDE_MD_BLOCK", PROJECT_CLAUDE_MD_BLOCK),
        ] {
            for forbidden in [
                "agy -p",
                "--dangerously-skip-permissions",
                "--override_user_agent_name",
                "--yolo",
                "draft.accept",
            ] {
                assert!(
                    !block_content.contains(forbidden),
                    "{block_name} contains forbidden string `{forbidden}`"
                );
            }
        }

        for (rel_path, content) in &bundle {
            // C-007: strictly ONLY .json and .md, ZERO hooks.json, ZERO scripts!
            assert!(
                rel_path.ends_with(".json") || rel_path.ends_with(".md"),
                "non-declarative file extension rejected: {rel_path}"
            );
            assert!(
                !rel_path.contains("hooks"),
                "hooks artifacts are strictly forbidden: {rel_path}"
            );
            assert!(
                !rel_path.starts_with("agents/"),
                "declarative role playbooks must live under playbooks/ rather than host custom-agent agents/ directory: {rel_path}"
            );
            // Zero forbidden ToS flags or non-existent acceptance tool names anywhere in embedded content.
            for forbidden in [
                "agy -p",
                "--dangerously-skip-permissions",
                "--override_user_agent_name",
                "--yolo",
                "draft.accept",
            ] {
                assert!(
                    !content.contains(forbidden),
                    "{rel_path} contains forbidden string `{forbidden}`"
                );
            }

            if rel_path.starts_with("skills/") && rel_path.ends_with("/SKILL.md") {
                skill_count += 1;
                let dir_id = rel_path
                    .strip_prefix("skills/")
                    .and_then(|s| s.strip_suffix("/SKILL.md"))
                    .expect("skill id");
                let mut lines = content.lines();
                assert_eq!(
                    lines.next(),
                    Some("---"),
                    "{rel_path} must start with YAML frontmatter"
                );
                let mut keys = Vec::new();
                let mut parsed_name = None;
                let mut fm_text = String::new();
                for line in lines {
                    if line == "---" {
                        break;
                    }
                    fm_text.push_str(line);
                    fm_text.push(' ');
                    let (k, v) = line
                        .split_once(':')
                        .unwrap_or_else(|| panic!("{rel_path} malformed frontmatter line: {line}"));
                    let key = k.trim();
                    keys.push(key.to_string());
                    if key == "name" {
                        parsed_name = Some(v.trim().to_string());
                    }
                }
                assert_eq!(
                    keys,
                    vec!["name".to_string(), "description".to_string()],
                    "{rel_path} frontmatter must strictly contain ONLY `name` and `description`"
                );
                assert_eq!(parsed_name.as_deref(), Some(dir_id));
                total_frontmatter_words += fm_text.split_whitespace().count();
            } else if rel_path.starts_with("playbooks/") && rel_path.ends_with(".md") {
                agent_count += 1;
            }
        }

        assert_eq!(skill_count, SKILL_COUNT);
        assert_eq!(agent_count, AGENT_COUNT);
        // Conservative token estimate (~1.5 tokens/word) must stay strictly < 450 idle tokens.
        let estimated_tokens = (total_frontmatter_words * 3).div_ceil(2);
        assert!(
            estimated_tokens < 450,
            "idle frontmatter tokens too high: ~{estimated_tokens} ({total_frontmatter_words} words)"
        );

        // Isolated manifest omits `disabled`; global manifest sets `"disabled": !enable`.
        let isolated_manifest: Value =
            serde_json::from_str(&render_plugin_manifest(None)).expect("manifest json");
        assert_eq!(isolated_manifest["name"], WRITER_PLUGIN_NAME);
        assert_eq!(isolated_manifest["version"], WRITER_PLUGIN_VERSION);
        assert!(isolated_manifest.get("disabled").is_none());

        let global_disabled: Value =
            serde_json::from_str(&render_plugin_manifest(Some(true))).expect("manifest json");
        assert_eq!(global_disabled["disabled"], json!(true));
        let global_enabled: Value =
            serde_json::from_str(&render_plugin_manifest(Some(false))).expect("manifest json");
        assert_eq!(global_enabled["disabled"], json!(false));

        // rules/AGENTS.md must explicitly mention [RO] enforcement comes from MCP reviewer profile + Read scope.
        assert!(RULES_AGENTS_MD.contains("reviewer"));
        assert!(RULES_AGENTS_MD.contains("SessionScope::Read"));
        assert!(RULES_AGENTS_MD.contains("Consistency(P0) > Anti-AI(P1) > Quality(P2)"));

        // Phase 2/3/v1.6.0 canonical + 7-domain steward tools, Swarm sharding, and interactive ChapterSnapshot ingest prep must be taught.
        assert_eq!(WRITER_PLUGIN_VERSION, "1.6.0");
        for needle in [
            "workflow.next",
            "prepareId",
            "page",
            "draft.patch",
            "expectedSha256",
            "HARD_FUSE_LIMIT=5",
            "draft.record_review",
            "foreshadowing.list",
            "character.read",
            "outline.read",
            "style.exemplars",
            "chapter.search",
            "draft.diff",
            "audit.longform_health",
            "skills.list",
            "skills.get",
            "canon.facts_known_by",
            "canon.episodes",
            "mcp_config.dual-profile.example.json",
            "director.upsert_world",
            "director.commit_phase",
            "rules.upsert_book_rules",
            "compass.update",
            "foreshadowing.upsert",
            "subplot.upsert",
            "planning.list_scene_beats",
            "world.inspect",
            "character.list_auras",
            "review.analyze_impact",
            "ui.navigate",
        ] {
            assert!(
                RULES_AGENTS_MD.contains(needle),
                "rules/AGENTS.md missing canonical token `{needle}`"
            );
        }
        for planning_write in [
            "director.upsert_world",
            "director.commit_phase",
            "rules.upsert_book_rules",
            "compass.update",
            "foreshadowing.upsert",
            "subplot.upsert",
        ] {
            assert!(
                SKILL_BOOK_ARCHITECT.contains(planning_write),
                "nb-book-architect missing `{planning_write}`"
            );
            assert!(
                AGENT_NOVEL_ARCHITECT.contains(planning_write),
                "novel-architect missing `{planning_write}`"
            );
        }
        // [RO] agent playbooks must NEVER mention prose/plan/accept write tools, while teaching draft.record_review.
        for ro_agent in [
            ("canon-auditor", AGENT_CANON_AUDITOR),
            ("literary-critic", AGENT_LITERARY_CRITIC),
        ] {
            for write_tool in [
                "chapter.write",
                "chapter.write_direct",
                "draft.write",
                "draft.patch",
                "draft.accept",
                "outline.write",
                "character.upsert",
                "director.upsert_world",
                "director.commit_phase",
                "rules.upsert_book_rules",
                "compass.update",
                "foreshadowing.upsert",
                "subplot.upsert",
                "settings.set",
                "memory.write",
                "undo_last",
                "planning.upsert_scene_beat",
                "planning.upsert_storyline",
                "planning.upsert_chronicle",
                "planning.upsert_character_state",
                "world.upsert_section",
                "world.set_genre",
                "character.upsert_aura",
                "character.set_aura_binding",
                "review.update_anti_ai_rule",
                "ops.export_book",
                "ui.navigate",
            ] {
                assert!(
                    !ro_agent.1.contains(write_tool),
                    "[RO] agent `{}` must NEVER mention write tool `{write_tool}`",
                    ro_agent.0
                );
            }
            for ro_read_tool in [
                "canon.facts_known_by",
                "canon.episodes",
                "skills.list",
                "skills.get",
                "niko-buddy-reviewer",
                "draft.record_review",
            ] {
                assert!(
                    ro_agent.1.contains(ro_read_tool),
                    "[RO] agent `{}` must teach `{ro_read_tool}`",
                    ro_agent.0
                );
            }
        }
        assert!(SKILL_DE_AI_POLISH.contains("draft.diff"));
        assert!(SKILL_SIX_DIM_REVIEW.contains("draft.diff"));
        assert!(AGENT_NOVEL_WRITER.contains("draft.diff"));
        assert!(AGENT_DE_AI_STYLIST.contains("draft.diff"));
        assert!(AGENT_LITERARY_CRITIC.contains("draft.diff"));
        assert!(
            !AGENT_NOVEL_ARCHITECT.contains("draft.diff"),
            "novel-architect playbook must NEVER recommend hidden tool draft.diff"
        );
        assert!(SKILL_STORY_OPS.contains("audit.longform_health"));
        assert!(SKILL_BOOK_ARCHITECT.contains("audit.longform_health"));
        assert!(AGENT_NOVEL_ARCHITECT.contains("audit.longform_health"));
        assert!(SKILL_STORY_OPS.contains("ChapterSnapshot"));
        assert!(SKILL_STORY_OPS.contains("commitPreparedChapterIngest"));
        assert!(SKILL_CHAPTER_DRAFT.contains("review.analyze_impact"));
        assert!(SKILL_CHAPTER_DRAFT.contains("planning.list_scene_beats"));
        assert!(SKILL_CHAPTER_DRAFT.contains("character.list_auras"));
        assert!(SKILL_CHAPTER_DRAFT.contains("ui.navigate"));
        assert!(SKILL_BOOK_ARCHITECT.contains("planning.upsert_scene_beat"));
        assert!(SKILL_BOOK_ARCHITECT.contains("world.upsert_section"));
        assert!(SKILL_BOOK_ARCHITECT.contains("character.set_aura_binding"));
        assert!(SKILL_DE_AI_POLISH.contains("review.list_anti_ai_rules"));
        assert!(SKILL_DE_AI_POLISH.contains("review.update_anti_ai_rule"));
        assert!(SKILL_STORY_OPS.contains("ops.export_readiness"));
        assert!(SKILL_STORY_OPS.contains("ops.export_book"));
        assert!(SKILL_STORY_OPS.contains("ui.navigate"));
        assert!(AGENT_NOVEL_WRITER.contains("review.analyze_impact"));
        assert!(AGENT_NOVEL_WRITER.contains("ui.navigate"));
        assert!(AGENT_CANON_AUDITOR.contains("review.analyze_impact"));
        assert!(AGENT_CANON_AUDITOR.contains("review.memory_lint"));
        assert!(AGENT_LITERARY_CRITIC.contains("creative.inspect_style_engine"));
        assert!(SKILL_BOOK_ARCHITECT.contains("reference.inspect_pack"));
        assert!(SKILL_CHAPTER_DRAFT.contains("reference.search_pack"));
        assert!(SKILL_STORY_OPS.contains("reference.inspect_pack"));
        assert!(PROJECT_AGENTS_MD_BLOCK.contains("version=1.6.0"));
        assert!(PROJECT_CLAUDE_MD_BLOCK.contains("version=1.6.0"));
        assert!(RULES_AGENTS_MD.contains("Swarm Sharding"));
        assert!(RULES_AGENTS_MD.contains("mcp(niko-buddy-reviewer/*)"));
        assert!(SKILL_CHAPTER_DRAFT.contains("Parallel Swarm Sharding"));
        assert!(SKILL_SIX_DIM_REVIEW.contains("Parallel Review Fan-Out"));
        for ro_playbook in [AGENT_CANON_AUDITOR, AGENT_LITERARY_CRITIC] {
            assert!(!ro_playbook.contains("25 read-only tools"));
            assert!(!ro_playbook.contains("27 read-only tools"));
            assert!(!ro_playbook.contains("56 read-only tools"));
            assert!(ro_playbook.contains("58 read-only tools"));
        }
        for handoff_doc in [
            RULES_AGENTS_MD,
            SKILL_CHAPTER_DRAFT,
            SKILL_DE_AI_POLISH,
            AGENT_NOVEL_WRITER,
            AGENT_DE_AI_STYLIST,
            PROJECT_AGENTS_MD_BLOCK,
        ] {
            assert!(handoff_doc.contains("niko-buddy-reviewer"));
            assert!(handoff_doc.contains("reviewer"));
        }

        // Declarative dual-profile MCP template must exist in bundle and strictly use placeholder token.
        let (_, dual_tpl) = bundle
            .iter()
            .find(|(rel, _)| rel == DUAL_PROFILE_MCP_EXAMPLE_FILENAME)
            .expect("bundle must contain mcp_config.dual-profile.example.json");
        let dual_json: Value = serde_json::from_str(dual_tpl).expect("valid dual-profile json");
        let writer_entry = &dual_json["mcpServers"][DUAL_PROFILE_MCP_WRITER_SERVER_NAME];
        let reviewer_entry = &dual_json["mcpServers"][DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME];
        assert_eq!(
            writer_entry["serverUrl"],
            json!("http://127.0.0.1:45871/mcp?profile=writer-sub")
        );
        assert_eq!(
            reviewer_entry["serverUrl"],
            json!("http://127.0.0.1:45871/mcp?profile=reviewer")
        );
        assert_eq!(
            writer_entry["headers"]["Authorization"],
            json!("Bearer <YOUR_BEARER_TOKEN>")
        );
        assert_eq!(
            reviewer_entry["headers"]["Authorization"],
            json!("Bearer <YOUR_BEARER_TOKEN>")
        );
        assert_eq!(writer_entry["timeoutSeconds"], json!(600));
        assert_eq!(reviewer_entry["timeoutSeconds"], json!(600));
    }

    #[test]
    fn sync_project_is_idempotent_preserves_user_content_and_keeps_global_untouched() {
        let home = TempDirGuard::new("home");
        let project = TempDirGuard::new("novel");

        // Pre-seed user `.agents/plugins.json` and `AGENTS.md` with custom entries & notes.
        fs::create_dir_all(project.0.join(".agents")).unwrap();
        fs::write(
            project.0.join(".agents").join("plugins.json"),
            r#"{"entries":[{"path":"~/my-custom-plugin"}],"extraFlag":true}"#,
        )
        .unwrap();
        fs::write(
            project.0.join("AGENTS.md"),
            "# My Novel World Notes\nKeep magic system grounded.\n",
        )
        .unwrap();

        let before = status_in(&home.0, Some(&project.0.to_string_lossy())).expect("status");
        assert_eq!(before.project_state, "not_synced");
        assert!(!before.isolated_plugin_up_to_date);
        assert!(!before.global_installed);
        assert!(!before.project_has_claude_md);

        // First sync (include_claude_md = false): writes 14 isolated + 2 project = 16 files.
        let sync1 = sync_project_in(&home.0, &project.0.to_string_lossy(), false).expect("sync1");
        assert!(sync1.ok);
        assert_eq!(sync1.written_files.len(), 16);
        assert!(sync1.unchanged_files.is_empty());
        assert!(sync1.agents_md_preserved_user_content);
        assert_eq!(sync1.status.project_state, "synced");
        assert_eq!(
            sync1.status.project_version.as_deref(),
            Some(WRITER_PLUGIN_VERSION)
        );
        assert!(sync1.status.isolated_plugin_up_to_date);
        assert!(!sync1.status.project_has_claude_md);
        assert!(!project.0.join("CLAUDE.md").exists());

        // Global plugins dir and `~/.gemini/config/config.json` must NEVER be created/touched!
        assert!(!home.0.join(".gemini").exists());

        // Verify user entries in `.agents/plugins.json` were preserved.
        let plugins_doc: Value = serde_json::from_str(
            &fs::read_to_string(project.0.join(".agents").join("plugins.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(plugins_doc["extraFlag"], json!(true));
        let entries = plugins_doc["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["path"], json!("~/my-custom-plugin"));
        assert_eq!(entries[1]["path"], json!(ISOLATED_PLUGIN_ROOT_REF));

        // Verify user content in `AGENTS.md` was preserved before marker block.
        let agents_text = fs::read_to_string(project.0.join("AGENTS.md")).unwrap();
        assert!(agents_text.contains("# My Novel World Notes"));
        assert!(agents_text.contains("Keep magic system grounded."));
        assert!(agents_text.contains(MARKER_START));
        assert!(agents_text.contains(MARKER_END));

        // Second sync is 100% idempotent: 0 written, 16 unchanged!
        let sync2 = sync_project_in(&home.0, &project.0.to_string_lossy(), false).expect("sync2");
        assert!(sync2.written_files.is_empty());
        assert_eq!(sync2.unchanged_files.len(), 16);
        assert!(sync2.agents_md_preserved_user_content);
        assert_eq!(sync2.status.project_state, "synced");

        // Sync with `include_claude_md = true` writes only `CLAUDE.md` with `@AGENTS.md`.
        let sync3 = sync_project_in(&home.0, &project.0.to_string_lossy(), true).expect("sync3");
        assert_eq!(sync3.written_files.len(), 1);
        assert_eq!(sync3.unchanged_files.len(), 16);
        assert!(sync3.status.project_has_claude_md);
        let claude_text = fs::read_to_string(project.0.join("CLAUDE.md")).unwrap();
        assert!(claude_text.contains("@AGENTS.md"));
        assert!(claude_text.contains(MARKER_START));
        assert!(claude_text.contains(MARKER_END));

        // Outdated version marker (v1.1.0 -> v1.2.0) in AGENTS.md triggers `needs_update` and upgrades cleanly.
        let current_marker = format!("version={WRITER_PLUGIN_VERSION}");
        assert!(agents_text.contains(&current_marker));
        let stale_agents = agents_text.replace(&current_marker, "version=1.1.0");
        fs::write(project.0.join("AGENTS.md"), stale_agents).unwrap();
        let stale_status = status_in(&home.0, Some(&project.0.to_string_lossy())).expect("stale");
        assert_eq!(stale_status.project_state, "needs_update");
        assert_eq!(stale_status.project_version.as_deref(), Some("1.1.0"));

        let upgraded =
            sync_project_in(&home.0, &project.0.to_string_lossy(), false).expect("upgrade");
        assert_eq!(upgraded.status.project_state, "synced");
        assert_eq!(
            upgraded.status.project_version.as_deref(),
            Some(WRITER_PLUGIN_VERSION)
        );
    }

    #[test]
    fn sync_project_fails_closed_on_malformed_json_or_markers_and_bad_paths() {
        let home = TempDirGuard::new("home-fail");
        let project = TempDirGuard::new("novel-fail");

        // 1) Malformed `.agents/plugins.json` fails closed without writing anything.
        fs::create_dir_all(project.0.join(".agents")).unwrap();
        fs::write(project.0.join(".agents").join("plugins.json"), "{bad json").unwrap();
        assert!(sync_project_in(&home.0, &project.0.to_string_lossy(), false).is_err());
        assert!(
            !home.0.join(".niko-buddy").exists(),
            "fail-closed pre-check must prevent partial isolated writes"
        );

        // Non-array `entries` also fails closed.
        fs::write(
            project.0.join(".agents").join("plugins.json"),
            r#"{"entries":"not-an-array"}"#,
        )
        .unwrap();
        assert!(sync_project_in(&home.0, &project.0.to_string_lossy(), false).is_err());
        fs::remove_file(project.0.join(".agents").join("plugins.json")).unwrap();

        // 2) Mismatched / duplicate / reversed markers in `AGENTS.md` fail closed.
        for bad_agents in [
            format!("hello\n{MARKER_START}\nmissing end"),
            format!("hello\n{MARKER_END}\nmissing start"),
            format!("{MARKER_END}\n{MARKER_START}"),
            format!("{MARKER_START}\na\n{MARKER_END}\n{MARKER_START}\nb\n{MARKER_END}"),
        ] {
            fs::write(project.0.join("AGENTS.md"), &bad_agents).unwrap();
            assert!(
                sync_project_in(&home.0, &project.0.to_string_lossy(), false).is_err(),
                "malformed markers must fail closed: {bad_agents}"
            );
        }

        // 3) Bad paths (empty, relative, traversal, control bytes, non-existent) fail closed.
        for bad_path in [
            "",
            "   ",
            "relative/novel",
            "C:\\a\\..\\b",
            "C:\\bad\0path",
            "C:\\bad\npath",
            &project.0.join("does-not-exist").to_string_lossy(),
        ] {
            assert!(
                sync_project_in(&home.0, bad_path, false).is_err(),
                "bad path must fail closed: {bad_path:?}"
            );
        }
    }

    #[test]
    fn install_global_defaults_disabled_toggles_cleanly_and_never_touches_config_json() {
        let home = TempDirGuard::new("home-global");

        // Default install (`enable = false`) writes 14 files with `"disabled": true`.
        let res1 = install_global_in(&home.0, false).expect("install global disabled");
        assert!(res1.ok);
        assert!(!res1.enabled);
        assert!(res1.disabled);
        assert_eq!(res1.written_files.len(), 14);
        assert!(res1.unchanged_files.is_empty());
        assert!(!res1.enable_command.is_empty());
        assert!(!res1.disable_command.is_empty());
        assert!(
            !home
                .0
                .join(".gemini")
                .join("config")
                .join("config.json")
                .exists(),
            "MUST NEVER create or touch ~/.gemini/config/config.json"
        );

        let st1 = status_in(&home.0, None).expect("status after disabled global");
        assert!(st1.global_installed);
        assert!(!st1.global_enabled);
        assert!(st1.global_up_to_date);
        assert_eq!(st1.global_path.as_deref(), Some(res1.install_path.as_str()));

        // Toggle to `enable = true`: updates ONLY `plugin.json`, leaves 13 static declarative files unchanged!
        let res2 = install_global_in(&home.0, true).expect("install global enabled");
        assert!(res2.enabled);
        assert!(!res2.disabled);
        assert_eq!(res2.written_files.len(), 1);
        assert_eq!(res2.unchanged_files.len(), 13);

        let st2 = status_in(&home.0, None).expect("status after enabled global");
        assert!(st2.global_installed);
        assert!(st2.global_enabled);
        assert!(st2.global_up_to_date);
    }

    #[test]
    fn return_structs_serialize_exact_locked_camel_case_contracts() {
        let home = TempDirGuard::new("home-contract");
        let project = TempDirGuard::new("novel-contract");

        let sync = sync_project_in(&home.0, &project.0.to_string_lossy(), true).expect("sync");
        let sync_json = serde_json::to_value(&sync).expect("serialize sync");
        for key in [
            "ok",
            "pluginName",
            "pluginVersion",
            "projectPath",
            "includeClaudeMd",
            "writtenFiles",
            "unchangedFiles",
            "agentsMdPreservedUserContent",
            "parentCodeRepoWarning",
            "status",
        ] {
            assert!(
                sync_json.get(key).is_some(),
                "WriterPluginSyncResult missing key `{key}`: {sync_json}"
            );
        }

        let status_json = &sync_json["status"];
        for key in [
            "pluginName",
            "pluginVersion",
            "declarativeOnly",
            "skillCount",
            "agentCount",
            "isolatedPluginPath",
            "isolatedPluginUpToDate",
            "projectPath",
            "projectState",
            "projectVersion",
            "projectHasClaudeMd",
            "globalInstalled",
            "globalEnabled",
            "globalUpToDate",
            "globalPath",
            "parentCodeRepoWarning",
        ] {
            assert!(
                status_json.get(key).is_some(),
                "WriterPluginStatus missing key `{key}`: {status_json}"
            );
        }

        let global = install_global_in(&home.0, false).expect("global");
        let global_json = serde_json::to_value(&global).expect("serialize global");
        for key in [
            "ok",
            "pluginName",
            "pluginVersion",
            "installPath",
            "enabled",
            "disabled",
            "writtenFiles",
            "unchangedFiles",
            "enableCommand",
            "disableCommand",
        ] {
            assert!(
                global_json.get(key).is_some(),
                "WriterPluginGlobalResult missing key `{key}`: {global_json}"
            );
        }
    }

    #[test]
    fn sync_project_rejects_symlink_or_junction_root_and_subdir_escape() {
        let home = TempDirGuard::new("home-sym");
        let real_project = TempDirGuard::new("real-proj");
        let outside = TempDirGuard::new("outside");
        let link_parent = TempDirGuard::new("link-parent");

        #[cfg(windows)]
        let make_dir_link = |target: &Path, link: &Path| -> bool {
            std::os::windows::fs::symlink_dir(target, link).is_ok()
                || std::process::Command::new("cmd")
                    .args([
                        "/c",
                        "mklink",
                        "/J",
                        &link.to_string_lossy(),
                        &target.to_string_lossy(),
                    ])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success())
        };

        #[cfg(unix)]
        let make_dir_link = |target: &Path, link: &Path| -> bool {
            std::os::unix::fs::symlink(target, link).is_ok()
        };

        // 1) Project root itself is a symlink/junction (with or without trailing separator) -> rejected!
        let linked_root = link_parent.0.join("linked-novel");
        assert!(make_dir_link(&real_project.0, &linked_root));
        let linked_str = linked_root.to_string_lossy().to_string();
        for candidate in [
            linked_str.clone(),
            format!("{linked_str}/"),
            format!("{linked_str}\\"),
            format!("  {linked_str}/  "),
        ] {
            assert!(
                sync_project_in(&home.0, &candidate, false).is_err(),
                "symlink/junction project root must be rejected (even with trailing separator): {candidate:?}"
            );
            assert!(
                status_in(&home.0, Some(&candidate)).is_err(),
                "status_in must reject symlink/junction project root: {candidate:?}"
            );
        }
        let _ = fs::remove_dir(&linked_root);

        // Trimmed real project path with trailing separator succeeds consistently in sync_project_in & status_in.
        let padded_real = format!("  {}/  ", real_project.0.to_string_lossy());
        let synced = sync_project_in(&home.0, &padded_real, false)
            .expect("trimmed real directory with trailing separator must sync cleanly");
        assert_eq!(synced.status.project_state, "synced");

        // 2) `.agents` inside project is a symlink/junction pointing outside -> rejected!
        let linked_agents = real_project.0.join(".agents");
        let _ = fs::remove_dir_all(&linked_agents);
        assert!(make_dir_link(&outside.0, &linked_agents));
        assert!(
            sync_project_in(&home.0, &real_project.0.to_string_lossy(), false).is_err(),
            "symlink/junction `.agents` subdir must be rejected"
        );
        assert!(
            !outside.0.join("plugins.json").exists(),
            "escape write must never land outside project"
        );
        let _ = fs::remove_dir(&linked_agents);
    }

    #[test]
    fn dual_profile_antigravity_mcp_config_helper_strips_duplicate_profile_and_uses_placeholder() {
        // 1) Default placeholder token + strips existing profile query
        let cfg = build_dual_profile_antigravity_mcp_config(
            "http://127.0.0.1:49999/mcp?profile=full-legacy",
            None,
        );
        let servers = cfg["mcpServers"].as_object().expect("mcpServers object");
        assert_eq!(servers.len(), 2);
        assert_eq!(
            servers[DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["serverUrl"],
            json!("http://127.0.0.1:49999/mcp?profile=writer-sub")
        );
        assert_eq!(
            servers[DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["serverUrl"],
            json!("http://127.0.0.1:49999/mcp?profile=reviewer")
        );
        assert_eq!(
            servers[DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["headers"]["Authorization"],
            json!(format!("Bearer {DUAL_PROFILE_MCP_TOKEN_PLACEHOLDER}"))
        );
        assert_eq!(
            servers[DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["headers"]["Authorization"],
            json!(format!("Bearer {DUAL_PROFILE_MCP_TOKEN_PLACEHOLDER}"))
        );
        assert_eq!(
            servers[DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["timeoutSeconds"],
            json!(DUAL_PROFILE_MCP_TIMEOUT_SECONDS)
        );
        assert_eq!(
            servers[DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["timeoutSeconds"],
            json!(DUAL_PROFILE_MCP_TIMEOUT_SECONDS)
        );

        // 2) Preserves unrelated query params and strips duplicate/case-insensitive profile params
        let preserved = build_dual_profile_antigravity_mcp_config(
            "http://127.0.0.1:45871/mcp?foo=bar&profile=architect&Profile=reviewer&baz=1",
            Some("  tok-abc-123  "),
        );
        assert_eq!(
            preserved["mcpServers"][DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["serverUrl"],
            json!("http://127.0.0.1:45871/mcp?foo=bar&baz=1&profile=writer-sub")
        );
        assert_eq!(
            preserved["mcpServers"][DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["serverUrl"],
            json!("http://127.0.0.1:45871/mcp?foo=bar&baz=1&profile=reviewer")
        );
        assert_eq!(
            preserved["mcpServers"][DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["headers"]
                ["Authorization"],
            json!("Bearer tok-abc-123")
        );
        assert_eq!(
            preserved["mcpServers"][DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["headers"]
                ["Authorization"],
            json!("Bearer tok-abc-123")
        );

        // 3) Blank endpoint falls back to default loopback endpoint; blank token falls back to placeholder
        let fallback_json = render_dual_profile_antigravity_mcp_config_json("   ", Some("   "));
        assert!(fallback_json.ends_with('\n'));
        let parsed: Value = serde_json::from_str(&fallback_json).expect("valid rendered json");
        assert_eq!(
            parsed["mcpServers"][DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["serverUrl"],
            json!("http://127.0.0.1:45871/mcp?profile=writer-sub")
        );
        assert_eq!(
            parsed["mcpServers"][DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["serverUrl"],
            json!("http://127.0.0.1:45871/mcp?profile=reviewer")
        );
        assert_eq!(
            parsed["mcpServers"][DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["headers"]["Authorization"],
            json!("Bearer <YOUR_BEARER_TOKEN>")
        );
    }

    #[test]
    fn sync_prunes_legacy_agents_directory_and_reports_stale_before_sync() {
        let home = TempDirGuard::new("nb_writer_legacy_home");
        let project = TempDirGuard::new("nb_writer_legacy_proj");

        // Pre-seed legacy v1.4.0 layout with `agents/novel-writer.md` inside isolated plugin dir.
        let legacy_agents_dir = isolated_plugin_dir(&home.0).join("agents");
        fs::create_dir_all(&legacy_agents_dir).expect("create legacy agents dir");
        let legacy_file = legacy_agents_dir.join("novel-writer.md");
        fs::write(&legacy_file, "legacy agent").expect("write legacy agent");

        // Pre-seed up-to-date playbooks and manifests so only legacy file triggers staleness.
        let mut w = Vec::new();
        let mut u = Vec::new();
        for (rel_path, body) in build_plugin_bundle(None) {
            let mut target = isolated_plugin_dir(&home.0);
            for seg in rel_path.split('/') {
                target.push(seg);
            }
            write_managed_file(&home.0, &target, body.as_bytes(), &mut w, &mut u)
                .expect("write bundle file");
        }
        assert!(
            !is_plugin_bundle_up_to_date(&home.0, &isolated_plugin_dir(&home.0), None),
            "legacy agents/*.md must mark bundle stale for 1.4.1 upgrade"
        );

        let res = sync_project_in(&home.0, &project.0.to_string_lossy(), false)
            .expect("sync over legacy bundle");
        assert!(res.ok);
        assert!(
            !legacy_file.exists(),
            "legacy agents/novel-writer.md must be pruned"
        );
        assert!(
            !legacy_agents_dir.exists(),
            "empty legacy agents/ directory must be removed"
        );
        assert!(
            isolated_plugin_dir(&home.0)
                .join("playbooks")
                .join("novel-writer.md")
                .is_file(),
            "playbooks/novel-writer.md must exist"
        );
        assert!(is_plugin_bundle_up_to_date(
            &home.0,
            &isolated_plugin_dir(&home.0),
            None
        ));
    }
}

#[cfg(test)]
mod w30_coverage_tests {
    use super::*;

    struct TempDirGuard {
        path: PathBuf,
        junctions: Vec<PathBuf>,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w30-wplugin-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self {
                path,
                junctions: Vec::new(),
            }
        }

        #[cfg(any(windows, unix))]
        fn register_junction(&mut self, link: PathBuf) {
            self.junctions.push(link);
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            for link in self.junctions.drain(..).rev() {
                #[cfg(windows)]
                let _ = fs::remove_dir(&link);
                #[cfg(not(windows))]
                let _ = fs::remove_file(&link);
            }
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn dto_roundtrips_marker_and_plugins_json_helpers() {
        let status = WriterPluginStatus {
            plugin_name: WRITER_PLUGIN_NAME.to_string(),
            plugin_version: WRITER_PLUGIN_VERSION.to_string(),
            declarative_only: true,
            skill_count: SKILL_COUNT,
            agent_count: AGENT_COUNT,
            isolated_plugin_path: "/home/.niko-buddy/agy-plugin/niko-buddy-writer".to_string(),
            isolated_plugin_up_to_date: true,
            project_path: Some("/proj".to_string()),
            project_state: "synced".to_string(),
            project_version: Some(WRITER_PLUGIN_VERSION.to_string()),
            project_has_claude_md: true,
            global_installed: false,
            global_enabled: false,
            global_up_to_date: false,
            global_path: None,
            parent_code_repo_warning: None,
        };
        let status_rt: WriterPluginStatus =
            serde_json::from_str(&serde_json::to_string(&status).unwrap()).unwrap();
        assert_eq!(status_rt, status.clone());
        assert!(format!("{status:?}").contains("declarative_only"));

        let sync_res = WriterPluginSyncResult {
            ok: true,
            plugin_name: WRITER_PLUGIN_NAME.to_string(),
            plugin_version: WRITER_PLUGIN_VERSION.to_string(),
            project_path: "/proj".to_string(),
            include_claude_md: true,
            written_files: vec!["AGENTS.md".to_string()],
            unchanged_files: vec![],
            agents_md_preserved_user_content: false,
            parent_code_repo_warning: None,
            status,
        };
        let sync_rt: WriterPluginSyncResult =
            serde_json::from_str(&serde_json::to_string(&sync_res).unwrap()).unwrap();
        assert_eq!(sync_rt, sync_res.clone());
        assert!(format!("{sync_res:?}").contains("include_claude_md"));

        let global_res = WriterPluginGlobalResult {
            ok: true,
            plugin_name: WRITER_PLUGIN_NAME.to_string(),
            plugin_version: WRITER_PLUGIN_VERSION.to_string(),
            install_path: "/home/.gemini/config/plugins/niko-buddy-writer".to_string(),
            enabled: false,
            disabled: true,
            written_files: vec![],
            unchanged_files: vec![],
            enable_command: ENABLE_GLOBAL_COMMAND.to_string(),
            disable_command: DISABLE_GLOBAL_COMMAND.to_string(),
        };
        let global_rt: WriterPluginGlobalResult =
            serde_json::from_str(&serde_json::to_string(&global_res).unwrap()).unwrap();
        assert_eq!(global_rt, global_res.clone());
        assert!(format!("{global_res:?}").contains("disable_command"));

        // merge_project_plugins_json & project_plugins_json_has_entry
        let fresh = merge_project_plugins_json(None).unwrap();
        assert!(project_plugins_json_has_entry(&fresh));
        assert_eq!(merge_project_plugins_json(Some(&fresh)).unwrap(), fresh);
        let from_empty_obj = merge_project_plugins_json(Some("{}")).unwrap();
        assert!(project_plugins_json_has_entry(&from_empty_obj));
        assert!(merge_project_plugins_json(Some("[]"))
            .unwrap_err()
            .contains("must be a JSON object"));
        assert!(!project_plugins_json_has_entry("{bad"));
        assert!(!project_plugins_json_has_entry("[]"));
        assert!(!project_plugins_json_has_entry("{}"));
        assert!(!project_plugins_json_has_entry(r#"{"entries":1}"#));
        assert!(!project_plugins_json_has_entry(
            r#"{"entries":[{"path":"other"}]}"#
        ));

        // inspect_marker_block 无版本行 / 空版本号 + Debug/Clone/Eq
        let no_ver_raw = format!("{MARKER_START}\nbody\n{MARKER_END}");
        let inspected_no_ver = inspect_marker_block(&no_ver_raw, "AGENTS.md");
        assert_eq!(inspected_no_ver.clone(), inspected_no_ver);
        assert!(format!("{inspected_no_ver:?}").contains("Valid"));
        match inspected_no_ver {
            MarkerInspect::Valid { version, .. } => assert!(version.is_none()),
            other => panic!("expected Valid, got {other:?}"),
        }
        let empty_ver_raw = format!(
            "{MARKER_START}\n{MARKER_VERSION_PREFIX}   {MARKER_VERSION_SUFFIX}\n{MARKER_END}"
        );
        match inspect_marker_block(&empty_ver_raw, "AGENTS.md") {
            MarkerInspect::Valid { version, .. } => assert!(version.is_none()),
            other => panic!("expected Valid, got {other:?}"),
        }

        // merge_marker_block 空白 / 无尾换行追加 / 块无尾换行补 \n / 前后保留
        let (ws_out, ws_pres) =
            merge_marker_block(Some("   \n\t "), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").unwrap();
        assert!(!ws_pres);
        assert!(ws_out.ends_with('\n'));

        let (append_out, append_pres) =
            merge_marker_block(Some("user note"), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").unwrap();
        assert!(append_pres);
        assert!(append_out.starts_with("user note\n\n"));

        let (no_nl_out, no_nl_pres) =
            merge_marker_block(Some(&no_ver_raw), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").unwrap();
        assert!(!no_nl_pres);
        assert!(no_nl_out.ends_with('\n'));

        let wrapped = format!("before\n{no_ver_raw}\nafter\n");
        let (wrap_out, wrap_pres) =
            merge_marker_block(Some(&wrapped), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").unwrap();
        assert!(wrap_pres);
        assert!(wrap_out.starts_with("before\n") && wrap_out.ends_with("\nafter\n"));
    }

    #[test]
    fn fs_guards_bundle_status_and_sync_error_branches() {
        #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
        let mut tmp = TempDirGuard::new("fs-status");
        let home = tmp.path.join("home");
        let proj = tmp.path.join("proj");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&proj).unwrap();

        // validate_existing_dir_root: 普通文件报错
        let reg = tmp.path.join("regular.txt");
        fs::write(&reg, b"x").unwrap();
        assert!(validate_existing_dir_root(&reg.to_string_lossy(), "root")
            .unwrap_err()
            .contains("must be an existing directory"));

        // probe_dir_writable: 不存在目录报错
        assert!(probe_dir_writable(&tmp.path.join("absent-dir"), "dir")
            .unwrap_err()
            .contains("is not writable"));

        // read_regular_file_if_present: 目录报错
        let sub_dir = proj.join("as-dir");
        fs::create_dir_all(&sub_dir).unwrap();
        assert!(read_regular_file_if_present(&proj, &sub_dir)
            .unwrap_err()
            .contains("Expected regular file"));

        // write_managed_file: 父路径被普通文件阻挡
        let parent_file = proj.join("parent-file");
        fs::write(&parent_file, b"f").unwrap();
        let mut w = Vec::new();
        let mut u = Vec::new();
        assert!(
            write_managed_file(&proj, &parent_file.join("child.md"), b"x", &mut w, &mut u)
                .unwrap_err()
                .contains("Failed to create directory")
        );

        // write_plugin_bundle: plugin_dir 被普通文件阻挡
        let blocked_plugin = home.join("blocked-plugin");
        fs::write(&blocked_plugin, b"f").unwrap();
        assert!(
            write_plugin_bundle(&home, &blocked_plugin, None, &mut w, &mut u)
                .unwrap_err()
                .contains("Failed to create plugin directory")
        );

        // write_plugin_bundle: 保留 agents/ 下非 legacy 自定义文件
        let iso = isolated_plugin_dir(&home);
        let custom_agent = iso.join("agents").join("my-custom.md");
        fs::create_dir_all(custom_agent.parent().unwrap()).unwrap();
        fs::write(&custom_agent, b"keep me").unwrap();
        write_plugin_bundle(&home, &iso, None, &mut w, &mut u).unwrap();
        assert!(custom_agent.is_file());
        assert!(is_plugin_bundle_up_to_date(&home, &iso, None));

        // 篡改包内文件后 is_plugin_bundle_up_to_date -> false
        fs::write(iso.join("plugin.json"), b"{}").unwrap();
        assert!(!is_plugin_bundle_up_to_date(&home, &iso, None));

        // Windows junction / Unix symlink 祖先 -> is_plugin_bundle_up_to_date -> false
        #[cfg(any(windows, unix))]
        {
            let ext = tmp.path.join("ext-home");
            fs::create_dir_all(&ext).unwrap();
            let link = home.join("linked-anc");
            #[cfg(windows)]
            let linked = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &ext.to_string_lossy(),
                ])
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            #[cfg(unix)]
            let linked = std::os::unix::fs::symlink(&ext, &link).is_ok();
            if linked {
                tmp.register_junction(link.clone());
                assert!(!is_plugin_bundle_up_to_date(&home, &link.join("sub"), None));
            }
        }

        // status_in: 空白 project_path + 全局 plugin.json 非法 JSON & 无 disabled 字段
        let gdir = global_plugin_dir(&home);
        fs::create_dir_all(&gdir).unwrap();
        fs::write(gdir.join("plugin.json"), b"{broken").unwrap();
        let st_bad_g = status_in(&home, Some("   ")).unwrap();
        assert!(st_bad_g.project_path.is_none());
        assert!(
            st_bad_g.global_installed && !st_bad_g.global_enabled && !st_bad_g.global_up_to_date
        );

        fs::write(gdir.join("plugin.json"), b"{}").unwrap();
        let st_empty_g = status_in(&home, None).unwrap();
        assert!(
            st_empty_g.global_installed
                && st_empty_g.global_enabled
                && !st_empty_g.global_up_to_date
        );

        // status_in: 仅 .agents/plugins.json -> needs_update; 无效 UTF-8 -> not_synced
        let p_str = proj.to_string_lossy().to_string();
        fs::create_dir_all(proj.join(".agents")).unwrap();
        fs::write(proj.join(".agents/plugins.json"), [0xFFu8, 0xFE]).unwrap();
        fs::write(proj.join("AGENTS.md"), [0xFFu8, 0xFE]).unwrap();
        fs::write(proj.join("CLAUDE.md"), [0xFFu8, 0xFE]).unwrap();
        let st_utf8 = status_in(&home, Some(&p_str)).unwrap();
        assert_eq!(st_utf8.project_state, "not_synced");

        // sync_project_in: 三个文件的无效 UTF-8 预检拒绝
        assert!(sync_project_in(&home, &p_str, false)
            .unwrap_err()
            .contains(".agents/plugins.json is not valid UTF-8"));
        fs::write(
            proj.join(".agents/plugins.json"),
            merge_project_plugins_json(None).unwrap(),
        )
        .unwrap();
        assert!(sync_project_in(&home, &p_str, false)
            .unwrap_err()
            .contains("AGENTS.md is not valid UTF-8"));
        fs::remove_file(proj.join("AGENTS.md")).unwrap();
        // 仅有 plugins.json -> needs_update
        assert_eq!(
            status_in(&home, Some(&p_str)).unwrap().project_state,
            "needs_update"
        );
        assert!(sync_project_in(&home, &p_str, true)
            .unwrap_err()
            .contains("CLAUDE.md is not valid UTF-8"));

        // status_in & sync_project_in: malformed / absent / stale CLAUDE.md 与 malformed AGENTS.md
        fs::remove_file(proj.join(".agents/plugins.json")).unwrap();
        fs::write(proj.join("CLAUDE.md"), "plain text without marker").unwrap();
        assert_eq!(
            status_in(&home, Some(&p_str)).unwrap().project_state,
            "not_synced"
        );
        fs::write(proj.join("CLAUDE.md"), format!("{MARKER_START}\nunclosed")).unwrap();
        let st_bad_claude = status_in(&home, Some(&p_str)).unwrap();
        assert_eq!(st_bad_claude.project_state, "needs_update");
        assert!(st_bad_claude.project_has_claude_md);
        assert!(sync_project_in(&home, &p_str, true)
            .unwrap_err()
            .contains("mismatched"));

        fs::write(
            proj.join("CLAUDE.md"),
            format!("{MARKER_START}\nstale\n{MARKER_END}"),
        )
        .unwrap();
        fs::write(proj.join("AGENTS.md"), format!("{MARKER_START}\nbroken")).unwrap();
        fs::write(
            proj.join(".agents/plugins.json"),
            merge_project_plugins_json(None).unwrap(),
        )
        .unwrap();
        let st_bad_agents = status_in(&home, Some(&p_str)).unwrap();
        assert_eq!(st_bad_agents.project_state, "needs_update");
        assert!(st_bad_agents.project_version.is_none());
    }

    #[test]
    fn readonly_commands_and_scope_denied_sync_never_touch_real_home() {
        let tmp = TempDirGuard::new("cmd-ro");
        assert!(require_home_dir().is_ok());

        crate::fs_scope::with_test_scope_override(false, None, || {
            let st_none = tauri::async_runtime::block_on(writer_plugin_status(None)).unwrap();
            assert_eq!(st_none.plugin_name, WRITER_PLUGIN_NAME);
            assert!(st_none.project_path.is_none());

            let st_proj = tauri::async_runtime::block_on(writer_plugin_status(Some(
                tmp.path.to_string_lossy().to_string(),
            )))
            .unwrap();
            assert!(st_proj.project_path.is_some());
        });

        // 严格作用域下拒绝写入，在接触真实 home 前即返回错误
        crate::fs_scope::with_test_scope_override(true, None, || {
            let err = tauri::async_runtime::block_on(writer_plugin_sync_project(
                tmp.path.to_string_lossy().to_string(),
                Some(false),
            ))
            .unwrap_err();
            assert!(err.contains("FS_SCOPE_DENIED"));
        });
    }

    #[tokio::test]
    async fn async_commands_reject_when_app_is_locked() {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        assert!(writer_plugin_status(None).await.is_err());
        assert!(
            writer_plugin_sync_project("/tmp/proj".to_string(), Some(false))
                .await
                .is_err()
        );
        assert!(writer_plugin_install_global(Some(false)).await.is_err());
    }
}
