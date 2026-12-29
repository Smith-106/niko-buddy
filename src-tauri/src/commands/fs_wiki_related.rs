// SPDX-License-Identifier: GPL-3.0-only

//! Wiki 来源关联页面扫描逻辑（从 `commands/fs.rs` 拆分）。

use std::fs;
use std::path::{Path, PathBuf};

use crate::panic_guard::run_guarded;

use super::fs::{
    assert_safe_fs_path, virtualize_project_storage_path, KNOWLEDGE_DIR, LEGACY_KNOWLEDGE_DIR,
};

const MAX_RELATED_SCAN_DEPTH: usize = 32;
const MAX_RELATED_SCAN_FILES: usize = 20_000;

/// Structured scan report preserving truncation and read-error observability.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RelatedWikiPagesReport {
    pub pages: Vec<String>,
    pub truncated: bool,
    pub skipped_errors: usize,
}

fn inspect_optional_dir(dir: &Path, label: &str) -> Result<Option<PathBuf>, String> {
    match fs::metadata(dir) {
        Ok(meta) if meta.is_dir() => Ok(Some(dir.to_path_buf())),
        Ok(_) => Err(format!(
            "{label} path '{}' is not a directory",
            dir.display()
        )),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!(
            "Failed to inspect {label} directory '{}': {err}",
            dir.display()
        )),
    }
}

fn resolve_knowledge_dir(proj_path: &Path) -> Result<Option<PathBuf>, String> {
    let primary = proj_path.join(KNOWLEDGE_DIR);
    if let Some(dir) = inspect_optional_dir(&primary, "knowledge")? {
        return Ok(Some(dir));
    }
    let legacy = proj_path.join(LEGACY_KNOWLEDGE_DIR);
    inspect_optional_dir(&legacy, "legacy knowledge")
}

/// Detailed scan returning matched pages alongside explicit `truncated` and `skipped_errors` counters.
pub fn do_find_related_wiki_pages_detailed(
    project_path: &str,
    source_name: &str,
) -> Result<RelatedWikiPagesReport, String> {
    let proj_path = Path::new(project_path);
    crate::fs_scope::assert_path(proj_path, crate::fs_scope::Access::Read)?;
    assert_safe_fs_path(proj_path)?;
    let Some(wiki_dir) = resolve_knowledge_dir(proj_path)? else {
        return Ok(RelatedWikiPagesReport::default());
    };
    crate::fs_scope::assert_path(&wiki_dir, crate::fs_scope::Access::Read)?;
    assert_safe_fs_path(&wiki_dir)?;

    let mut report = RelatedWikiPagesReport::default();
    let mut remaining = MAX_RELATED_SCAN_FILES;
    collect_related_pages_with_limits(
        &wiki_dir,
        source_name,
        0,
        MAX_RELATED_SCAN_DEPTH,
        &mut remaining,
        &mut report,
    )?;
    Ok(report)
}

/// Core logic for `find_related_wiki_pages`, callable from both Tauri commands and Axum handlers.
/// Find wiki pages that reference a given source file name.
/// Scans all .md files under wiki/ for the source filename in frontmatter or content.
pub fn do_find_related_wiki_pages(
    project_path: &str,
    source_name: &str,
) -> Result<Vec<String>, String> {
    run_guarded("find_related_wiki_pages", || {
        let report = do_find_related_wiki_pages_detailed(project_path, source_name)?;
        if report.skipped_errors > 0 && report.pages.is_empty() {
            return Err(format!(
                "Failed to scan related wiki pages cleanly: {} file/directory read error(s) encountered with no matched pages",
                report.skipped_errors
            ));
        }
        Ok(report.pages)
    })
}

#[cfg(test)]
pub(super) fn collect_related_pages(
    dir: &Path,
    source_name: &str,
    results: &mut Vec<String>,
) -> Result<(), String> {
    let mut report = RelatedWikiPagesReport::default();
    let mut remaining = MAX_RELATED_SCAN_FILES;
    collect_related_pages_with_limits(
        dir,
        source_name,
        0,
        MAX_RELATED_SCAN_DEPTH,
        &mut remaining,
        &mut report,
    )?;
    results.extend(report.pages);
    Ok(())
}

fn frontmatter_mentions_source_lower(content_lower: &str, file_name_lower: &str) -> bool {
    // #202.14: 归一化 Windows CRLF (`\r\n` -> `\n`)，避免漏检 CRLF frontmatter。
    let normalized = if content_lower.contains('\r') {
        std::borrow::Cow::Owned(content_lower.replace("\r\n", "\n").replace('\r', "\n"))
    } else {
        std::borrow::Cow::Borrowed(content_lower)
    };
    let Some(rest) = normalized.strip_prefix("---\n") else {
        return false;
    };
    let Some(fm_end_rel) = rest.find("\n---") else {
        return false;
    };
    let frontmatter = &rest[..fm_end_rel];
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

/// #202.14: `sources/` 摘要页匹配必须要求精确 stem 相等或紧跟分隔符边界（`-`/`_`/`.`/` `），
/// 防止短名（如 `1`）通过裸 `starts_with` 误命中 `10.md`、`11.md` 等兄弟文件。
fn is_source_summary_filename_match(fname: &str, file_stem_lower: &str) -> bool {
    if file_stem_lower.is_empty() {
        return false;
    }
    let lower = fname.to_lowercase();
    let page_stem = lower.strip_suffix(".md").unwrap_or(&lower);
    if page_stem == file_stem_lower {
        return true;
    }
    let Some(rest) = page_stem.strip_prefix(file_stem_lower) else {
        return false;
    };
    matches!(
        rest.as_bytes().first().copied(),
        Some(b'-' | b'_' | b'.' | b' ')
    )
}

struct SourceMatchKeys {
    file_name_lower: String,
    file_stem_lower: String,
    quoted_double: String,
    quoted_single: String,
}

fn parse_source_match_keys(source_name: &str) -> SourceMatchKeys {
    let source_path = Path::new(source_name);
    let file_name = source_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(source_name);
    let file_name_lower = file_name.to_lowercase();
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
    let quoted_double = format!("\"{}\"", file_name_lower);
    let quoted_single = format!("'{}'", file_name_lower);
    SourceMatchKeys {
        file_name_lower,
        file_stem_lower,
        quoted_double,
        quoted_single,
    }
}

fn evaluate_related_markdown_file(
    path: &Path,
    fname: &str,
    keys: &SourceMatchKeys,
    report: &mut RelatedWikiPagesReport,
) {
    match fs::read_to_string(path) {
        Ok(content) => {
            let is_in_sources_dir = path.components().any(|c| c.as_os_str() == "sources");
            let is_source_summary =
                is_in_sources_dir && is_source_summary_filename_match(fname, &keys.file_stem_lower);
            let matched = if is_source_summary {
                true
            } else {
                let content_lower = content.to_lowercase();
                content_lower.contains(&keys.quoted_double)
                    || content_lower.contains(&keys.quoted_single)
                    || frontmatter_mentions_source_lower(&content_lower, &keys.file_name_lower)
            };

            if matched {
                // Normalize to forward slashes — matches build_tree /
                // copy_directory so TS-side comparisons work on Windows.
                report.pages.push(virtualize_project_storage_path(path));
            }
        }
        Err(e) => {
            report.skipped_errors += 1;
            log::warn!(
                "[fs_wiki_related] failed to read markdown page '{}': {e}",
                path.display()
            );
        }
    }
}

fn collect_related_pages_with_limits(
    dir: &Path,
    source_name: &str,
    depth: usize,
    max_depth: usize,
    remaining: &mut usize,
    report: &mut RelatedWikiPagesReport,
) -> Result<(), String> {
    let keys = parse_source_match_keys(source_name);
    collect_related_pages_inner(dir, &keys, depth, max_depth, remaining, report)
}

enum RelatedEntryKind {
    Symlink,
    Dir,
    File,
}

struct RelatedDirEntry {
    path: PathBuf,
    kind: std::io::Result<RelatedEntryKind>,
}

type DirReaderFn<'a> = &'a dyn Fn(&Path) -> std::io::Result<Vec<std::io::Result<RelatedDirEntry>>>;

fn fs_list_dir_entries(dir: &Path) -> std::io::Result<Vec<std::io::Result<RelatedDirEntry>>> {
    let mut out = Vec::new();
    for entry_res in fs::read_dir(dir)? {
        match entry_res {
            Ok(entry) => {
                let path = entry.path();
                // Rust 标准库在 Windows 上按 IsReparseTagNameSurrogate 实现 FileType::is_symlink()，
                // 涵盖符号链接与目录联接 Junction，无需对每个条目再补一次 symlink_metadata 系统调用。
                let kind = match entry.file_type() {
                    Ok(ft) if ft.is_symlink() => Ok(RelatedEntryKind::Symlink),
                    Ok(ft) if ft.is_dir() => Ok(RelatedEntryKind::Dir),
                    Ok(ft) if ft.is_file() => Ok(RelatedEntryKind::File),
                    Ok(_) => continue,
                    Err(e) => Err(e),
                };
                out.push(Ok(RelatedDirEntry { path, kind }));
            }
            Err(e) => out.push(Err(e)),
        }
    }
    Ok(out)
}

fn collect_related_pages_inner(
    dir: &Path,
    keys: &SourceMatchKeys,
    depth: usize,
    max_depth: usize,
    remaining: &mut usize,
    report: &mut RelatedWikiPagesReport,
) -> Result<(), String> {
    collect_related_pages_with_reader(
        dir,
        keys,
        depth,
        max_depth,
        remaining,
        report,
        &fs_list_dir_entries,
    )
}

fn collect_related_pages_with_reader(
    dir: &Path,
    keys: &SourceMatchKeys,
    depth: usize,
    max_depth: usize,
    remaining: &mut usize,
    report: &mut RelatedWikiPagesReport,
    read_dir: DirReaderFn<'_>,
) -> Result<(), String> {
    if depth >= max_depth {
        if !report.truncated {
            log::warn!(
                "[fs_wiki_related] scan truncated at depth limit ({max_depth}) while entering '{}'",
                dir.display()
            );
        }
        report.truncated = true;
        return Ok(());
    }
    if *remaining == 0 {
        if !report.truncated {
            log::warn!(
                "[fs_wiki_related] scan truncated at file budget limit while entering '{}'",
                dir.display()
            );
        }
        report.truncated = true;
        return Ok(());
    }

    let entries = match read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if depth == 0 => {
            return Err(format!(
                "Failed to read knowledge directory '{}': {e}",
                dir.display()
            ));
        }
        Err(e) => {
            report.skipped_errors += 1;
            log::warn!(
                "[fs_wiki_related] skipping unreadable subdirectory '{}': {e}",
                dir.display()
            );
            return Ok(());
        }
    };

    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(e) => {
                report.skipped_errors += 1;
                log::warn!(
                    "[fs_wiki_related] skipping unreadable directory entry under '{}': {e}",
                    dir.display()
                );
                continue;
            }
        };
        if *remaining == 0 {
            if !report.truncated {
                log::warn!(
                    "[fs_wiki_related] scan truncated at file budget limit inside '{}'",
                    dir.display()
                );
            }
            report.truncated = true;
            break;
        }
        let path = entry.path;
        let kind = match entry.kind {
            Ok(k) => k,
            Err(e) => {
                report.skipped_errors += 1;
                log::warn!(
                    "[fs_wiki_related] skipping entry with unreadable file_type '{}': {e}",
                    path.display()
                );
                continue;
            }
        };
        match kind {
            RelatedEntryKind::Symlink => continue,
            RelatedEntryKind::Dir => {
                collect_related_pages_with_reader(
                    &path,
                    keys,
                    depth + 1,
                    max_depth,
                    remaining,
                    report,
                    read_dir,
                )?;
            }
            RelatedEntryKind::File => {
                if path.extension().map(|e| e == "md").unwrap_or(false) {
                    *remaining -= 1;
                    let fname = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
                    // Skip index.md, log.md, overview.md — updated separately
                    if fname == "index.md" || fname == "log.md" || fname == "overview.md" {
                        continue;
                    }
                    evaluate_related_markdown_file(&path, fname, keys, report);
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn def_w2_063_resolve_knowledge_dir_rejects_non_dir_and_allows_missing() {
        let base =
            std::env::temp_dir().join(format!("niko-def-w2-063-dir-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();

        assert_eq!(
            resolve_knowledge_dir(&base).expect("missing dirs return None"),
            None
        );

        // Non-directory at primary KNOWLEDGE_DIR must fail closed instead of falling back.
        fs::write(base.join(KNOWLEDGE_DIR), b"not a dir").unwrap();
        let err = resolve_knowledge_dir(&base).expect_err("non-dir knowledge path must fail");
        assert!(err.contains("not a directory"), "{err}");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn def_w2_063_detailed_scan_tracks_depth_and_file_truncation() {
        let root =
            std::env::temp_dir().join(format!("niko-def-w2-063-trunc-{}", uuid::Uuid::new_v4()));
        let nested = root.join("nested");
        fs::create_dir_all(&nested).unwrap();
        fs::write(root.join("a.md"), "sources: [\"ref.pdf\"]").unwrap();
        fs::write(root.join("b.md"), "sources: [\"ref.pdf\"]").unwrap();
        fs::write(nested.join("deep.md"), "sources: [\"ref.pdf\"]").unwrap();

        let mut depth_report = RelatedWikiPagesReport::default();
        let mut remaining = 100;
        collect_related_pages_with_limits(
            &root,
            "ref.pdf",
            0,
            1,
            &mut remaining,
            &mut depth_report,
        )
        .expect("depth-bounded scan ok");
        assert!(
            depth_report.truncated,
            "depth limit must set truncated=true"
        );
        assert_eq!(depth_report.skipped_errors, 0);

        let mut file_report = RelatedWikiPagesReport::default();
        let mut small_budget = 1;
        collect_related_pages_with_limits(
            &root,
            "ref.pdf",
            0,
            10,
            &mut small_budget,
            &mut file_report,
        )
        .expect("file-bounded scan ok");
        assert!(file_report.truncated, "file limit must set truncated=true");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn def_w2_063_detailed_scan_counts_read_errors_and_fails_unreadable_root() {
        let root =
            std::env::temp_dir().join(format!("niko-def-w2-063-err-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        // Invalid UTF-8 deterministically triggers fs::read_to_string error across OSes.
        fs::write(root.join("broken.md"), [0xffu8, 0xfe, 0xfd]).unwrap();
        fs::write(root.join("valid.md"), "sources: [\"ref.pdf\"]").unwrap();

        let mut report = RelatedWikiPagesReport::default();
        let mut remaining = 100;
        collect_related_pages_with_limits(&root, "ref.pdf", 0, 10, &mut remaining, &mut report)
            .expect("partial read error keeps valid pages");
        assert_eq!(report.skipped_errors, 1);
        assert_eq!(report.pages.len(), 1);
        assert!(!report.truncated);

        let missing_root = root.join("missing-root");
        let mut missing_report = RelatedWikiPagesReport::default();
        let mut rem = 100;
        let root_err = collect_related_pages_with_limits(
            &missing_root,
            "ref.pdf",
            0,
            10,
            &mut rem,
            &mut missing_report,
        )
        .expect_err("unreadable root must fail");
        assert!(
            root_err.contains("Failed to read knowledge directory"),
            "{root_err}"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn issue202_14_crlf_frontmatter_and_sources_stem_boundary() {
        // Windows CRLF frontmatter must be detected
        assert!(frontmatter_mentions_source_lower(
            "---\r\nsources:\r\n  - notes.pdf\r\n---\r\nbody",
            "notes.pdf"
        ));
        assert!(frontmatter_mentions_source_lower(
            "---\r\nsources: [\"notes.pdf\"]\r\n---\r\nbody",
            "notes.pdf"
        ));
        // sources/ stem matching enforces exact stem or delimiter boundary
        assert!(is_source_summary_filename_match("1.md", "1"));
        assert!(is_source_summary_filename_match("1-summary.md", "1"));
        assert!(is_source_summary_filename_match("ref-summary.md", "ref"));
        assert!(!is_source_summary_filename_match("10.md", "1"));
        assert!(!is_source_summary_filename_match("11.md", "1"));
        assert!(!is_source_summary_filename_match("100-summary.md", "1"));
    }
}

#[cfg(test)]
#[path = "fs_wiki_related_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "fs_wiki_related_w3c5_tests.rs"]
mod w3c5_tests;
