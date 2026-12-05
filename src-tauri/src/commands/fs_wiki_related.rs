// Copyright (c) 2024 Niko-hub contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Wiki 来源关联页面扫描逻辑（从 `commands/fs.rs` 拆分）。

use std::fs;
use std::path::Path;

use crate::panic_guard::run_guarded;

use super::fs::{
    assert_safe_fs_path, virtualize_project_storage_path, KNOWLEDGE_DIR, LEGACY_KNOWLEDGE_DIR,
};

const MAX_RELATED_SCAN_DEPTH: usize = 32;
const MAX_RELATED_SCAN_FILES: usize = 20_000;

/// Core logic for `find_related_wiki_pages`, callable from both Tauri commands and Axum handlers.
/// Find wiki pages that reference a given source file name.
/// Scans all .md files under wiki/ for the source filename in frontmatter or content.
pub fn do_find_related_wiki_pages(
    project_path: &str,
    source_name: &str,
) -> Result<Vec<String>, String> {
    run_guarded("find_related_wiki_pages", || {
        let proj_path = Path::new(project_path);
        crate::fs_scope::assert_path(proj_path, crate::fs_scope::Access::Read)?;
        assert_safe_fs_path(proj_path)?;
        let wiki_dir = proj_path.join(KNOWLEDGE_DIR);
        let wiki_dir = if wiki_dir.is_dir() {
            wiki_dir
        } else {
            proj_path.join(LEGACY_KNOWLEDGE_DIR)
        };
        crate::fs_scope::assert_path(&wiki_dir, crate::fs_scope::Access::Read)?;
        assert_safe_fs_path(&wiki_dir)?;
        if !wiki_dir.is_dir() {
            return Ok(vec![]);
        }

        let mut related = Vec::new();
        collect_related_pages(&wiki_dir, source_name, &mut related)?;
        Ok(related)
    })
}

pub(super) fn collect_related_pages(
    dir: &Path,
    source_name: &str,
    results: &mut Vec<String>,
) -> Result<(), String> {
    let mut remaining = MAX_RELATED_SCAN_FILES;
    collect_related_pages_bounded(dir, source_name, results, 0, &mut remaining)
}

fn frontmatter_mentions_source(content: &str, file_name_lower: &str) -> bool {
    let Some(rest) = content.strip_prefix("---\n") else {
        return false;
    };
    let Some(fm_end_rel) = rest.find("\n---") else {
        return false;
    };
    let frontmatter = &rest[..fm_end_rel].to_lowercase();
    let mut in_sources_block = false;
    for line in frontmatter.split('\n') {
        if line.starts_with("sources:") {
            // Inline-form `sources: [...]` lives entirely on this one line; check it.
            if line.contains(file_name_lower) {
                return true;
            }
            in_sources_block = true;
            continue;
        }
        if in_sources_block {
            // Continuation lines of a YAML list are indented; an un-indented line means
            // we've left the sources block for another top-level field.
            if line.is_empty() || line.starts_with(' ') || line.starts_with('\t') {
                if line.contains(file_name_lower) {
                    return true;
                }
            } else {
                in_sources_block = false;
            }
        }
    }
    false
}

fn collect_related_pages_bounded(
    dir: &Path,
    source_name: &str,
    results: &mut Vec<String>,
    depth: usize,
    remaining: &mut usize,
) -> Result<(), String> {
    if depth >= MAX_RELATED_SCAN_DEPTH || *remaining == 0 {
        return Ok(());
    }
    let entries = fs::read_dir(dir).map_err(|e| e.to_string())?;

    // Get just the filename without path — use Path for cross-platform separator handling
    let source_path = Path::new(source_name);
    let file_name = source_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(source_name);
    let file_name_lower = file_name.to_lowercase();

    // Derive stem (filename without extension) for source summary matching
    let file_stem = file_name
        .rsplit('.')
        .skip(1)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(".");
    let file_stem_lower = if file_stem.is_empty() {
        file_name_lower.clone()
    } else {
        file_stem.to_lowercase()
    };

    for entry in entries.flatten() {
        if *remaining == 0 {
            break;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() || crate::agent_gate_policy::is_symlink_or_reparse_point(&path) {
            continue;
        }
        if ft.is_dir() {
            collect_related_pages_bounded(&path, source_name, results, depth + 1, remaining)?;
        } else if ft.is_file() && path.extension().map(|e| e == "md").unwrap_or(false) {
            *remaining -= 1;
            let fname = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            // Skip index.md, log.md, overview.md — updated separately
            if fname == "index.md" || fname == "log.md" || fname == "overview.md" {
                continue;
            }

            if let Ok(content) = fs::read_to_string(&path) {
                let content_lower = content.to_lowercase();

                // Match 1: frontmatter sources field contains the exact filename
                // e.g., sources: ["2603.25723v1.pdf"]
                let sources_match = content_lower.contains(&format!("\"{}\"", file_name_lower))
                    || content_lower.contains(&format!("'{}'", file_name_lower));

                // Match 2: source summary page (wiki/sources/{stem}.md)
                let is_in_sources_dir = path.components().any(|c| c.as_os_str() == "sources");
                let is_source_summary =
                    is_in_sources_dir && fname.to_lowercase().starts_with(&file_stem_lower);

                // Match 3: the page's *sources block* mentions the filename.
                let frontmatter_match = frontmatter_mentions_source(&content, &file_name_lower);

                if sources_match || is_source_summary || frontmatter_match {
                    // Normalize to forward slashes — matches build_tree /
                    // copy_directory so TS-side comparisons work on Windows.
                    results.push(virtualize_project_storage_path(&path));
                }
            }
        }
    }
    Ok(())
}
