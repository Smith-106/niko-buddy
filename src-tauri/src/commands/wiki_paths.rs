use std::fs;
use std::path::{Path, PathBuf};

use crate::agent_gate_policy::{
    assert_no_symlink_in_ancestors, metadata_is_symlink_or_reparse_point,
};
use crate::commands::fs::{assert_safe_fs_path, KNOWLEDGE_DIR};
use crate::fs_scope::{assert_path, Access};

pub(crate) const PRIMARY_WIKI_DIR: &str = KNOWLEDGE_DIR;
pub(crate) const LEGACY_WIKI_DIR: &str = "wiki";
#[cfg(test)]
const META_DIR: &str = ".niko-buddy";
#[cfg(test)]
const WIKI_FTS_DB_FILE: &str = "wiki-fts.sqlite";
const DRAFT_SUFFIXES: [&str; 3] = ["-去AI味稿.md", ".draft.md", ".tmp"];

#[derive(Debug, Clone)]
pub(crate) struct ResolvedWikiRoot {
    pub project_root: PathBuf,
    pub wiki_root: PathBuf,
    pub wiki_dir_name: &'static str,
    pub normalized_project: String,
}

#[derive(Debug, Clone)]
pub(crate) struct ResolvedWikiFile {
    pub physical_path: PathBuf,
    pub rel_path: String,
    pub virtual_path: String,
}

/// Normalize backslashes and trim trailing slashes for consistent virtual paths.
pub(crate) fn normalize_slashes(raw: &str) -> String {
    raw.replace('\\', "/").trim_end_matches('/').to_string()
}

/// Returns true if the filename or path ends with a draft-only suffix excluded from FTS.
pub(crate) fn is_draft_markdown_name(file_name_or_path: &str) -> bool {
    let normalized = file_name_or_path.replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();
    DRAFT_SUFFIXES.iter().any(|suffix| {
        if suffix.is_ascii() {
            lower.ends_with(suffix)
        } else {
            normalized.ends_with(suffix)
        }
    })
}

/// Map a relative path under the active wiki dir into a canonical forward-slash virtual path.
pub(crate) fn normalize_to_virtual_wiki_path(
    project_path: &str,
    wiki_dir_name: &str,
    rel_path: &str,
) -> String {
    let proj = normalize_slashes(project_path);
    let dir = wiki_dir_name.trim_matches('/');
    let rel = rel_path
        .replace('\\', "/")
        .trim_start_matches('/')
        .to_string();
    if proj.is_empty() {
        format!("{dir}/{rel}")
    } else if rel.is_empty() {
        format!("{proj}/{dir}")
    } else {
        format!("{proj}/{dir}/{rel}")
    }
}

fn validate_no_traversal_or_trailing_dot(raw: &str) -> Result<(), String> {
    if raw.trim().is_empty() {
        return Err("路径不能为空".to_string());
    }
    if raw.contains('\0') {
        return Err("路径包含非法空字符".to_string());
    }
    for seg in raw.replace('\\', "/").split('/') {
        if seg == ".." {
            return Err("禁止路径穿越 '..'".to_string());
        }
        if seg.ends_with('.') && seg != "." || seg.ends_with(' ') {
            return Err(format!("路径片段存在非法尾部空白或句点: {seg}"));
        }
    }
    Ok(())
}

fn ensure_no_symlink_components(base: &Path, target: &Path) -> Result<(), String> {
    assert_no_symlink_in_ancestors(base, target)
}

fn validate_project_root(project_path: &str, access: Access) -> Result<PathBuf, String> {
    validate_no_traversal_or_trailing_dot(project_path)?;
    let root = PathBuf::from(project_path);
    assert_path(&root, access)?;
    assert_safe_fs_path(&root)?;
    let meta = fs::symlink_metadata(&root)
        .map_err(|e| format!("项目根目录不可访问 {}: {e}", root.display()))?;
    if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
        return Err(format!("项目根必须为真实目录: {}", root.display()));
    }
    Ok(root)
}

/// Resolve the active wiki directory for a project: prefers `<project>/QM` if it is a real dir,
/// otherwise falls back to `<project>/wiki`.
pub(crate) fn resolve_wiki_root(project_path: &str) -> Result<ResolvedWikiRoot, String> {
    let project_root = validate_project_root(project_path, Access::Read)?;
    let qm_dir = project_root.join(PRIMARY_WIKI_DIR);
    let legacy_dir = project_root.join(LEGACY_WIKI_DIR);

    let (wiki_root, wiki_dir_name) = match fs::symlink_metadata(&qm_dir) {
        Ok(meta) => {
            if metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!("拒绝符号链接知识目录: {}", qm_dir.display()));
            }
            if meta.is_dir() {
                (qm_dir, PRIMARY_WIKI_DIR)
            } else {
                return Err(format!(
                    "知识目录路径已存在但不是目录: {}",
                    qm_dir.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            match fs::symlink_metadata(&legacy_dir) {
                Ok(meta) => {
                    if metadata_is_symlink_or_reparse_point(&meta) {
                        return Err(format!("拒绝符号链接知识目录: {}", legacy_dir.display()));
                    }
                    if !meta.is_dir() {
                        return Err(format!(
                            "遗留知识目录路径已存在但不是目录: {}",
                            legacy_dir.display()
                        ));
                    }
                }
                Err(le) if le.kind() == std::io::ErrorKind::NotFound => {}
                Err(le) => {
                    return Err(format!(
                        "无法检查遗留知识目录 {}: {le}",
                        legacy_dir.display()
                    ));
                }
            }
            (legacy_dir, LEGACY_WIKI_DIR)
        }
        Err(e) => {
            return Err(format!("无法检查知识目录 {}: {e}", qm_dir.display()));
        }
    };

    // project_root 已通过 assert_safe_fs_path，且单一直接子目录 wiki_root 已由上方 symlink_metadata 验证非符号链接/重解析点；
    // 仅保留 fs_scope::assert_path 以执行 deny/readonly 规则。
    assert_path(&wiki_root, Access::Read)?;

    Ok(ResolvedWikiRoot {
        project_root,
        wiki_root,
        wiki_dir_name,
        normalized_project: normalize_slashes(project_path),
    })
}

/// 根据已校验的 `project_root` 解析项目 FTS 数据库路径：
/// - 生产/已配置 `app_local_data_dir` 时落在 `<app_local_data_dir>/project-indexes/<uuid>/wiki-fts.sqlite`
///   （避开 OneDrive/iCloud WAL 撕裂，改由 `validate_managed_local_index_path` 执行防穿越与符号链接校验）；
/// - 隔离单元测试未配置本机目录时回退至 `<project>/.niko-buddy/wiki-fts.sqlite`（保留 `fs_scope` 校验）。
pub(crate) fn wiki_fts_db_path_from_root(
    project_root: &Path,
    access: Access,
) -> Result<PathBuf, String> {
    let create_id = matches!(access, Access::Write);
    let (db_path, is_local) =
        crate::local_index_store::resolve_wiki_fts_db_path(project_root, create_id)?;
    if is_local {
        if let Some(base) =
            crate::local_index_store::resolve_local_index_base_for_project(project_root)
        {
            crate::local_index_store::validate_managed_local_index_path(&base, &db_path)?;
        }
        return Ok(db_path);
    }
    assert_path(&db_path, access)?;
    ensure_no_symlink_components(project_root, &db_path)?;
    Ok(db_path)
}

/// Return `<project>/.niko-buddy/wiki-fts.sqlite` validated under fs_scope & symlink guards.
#[cfg(test)]
pub(crate) fn wiki_fts_db_path(project_path: &str, access: Access) -> Result<PathBuf, String> {
    let project_root = validate_project_root(project_path, access)?;
    wiki_fts_db_path_from_root(&project_root, access)
}

fn strip_prefix_platform<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    #[cfg(windows)]
    {
        let text_lower = text.to_ascii_lowercase();
        let prefix_lower = prefix.to_ascii_lowercase();
        if text_lower.starts_with(&prefix_lower) {
            return text.get(prefix_lower.len()..);
        }
        None
    }
    #[cfg(not(windows))]
    {
        text.strip_prefix(prefix)
    }
}

fn strip_wiki_prefix(normalized_proj: &str, raw_file_path: &str) -> Result<String, String> {
    let file_norm = normalize_slashes(raw_file_path);
    let candidates = [
        format!("{normalized_proj}/{PRIMARY_WIKI_DIR}/"),
        format!("{normalized_proj}/{LEGACY_WIKI_DIR}/"),
    ];
    for prefix in &candidates {
        if let Some(rest) = strip_prefix_platform(&file_norm, prefix.as_str()) {
            return Ok(rest.to_string());
        }
    }
    let rel_trimmed = file_norm.trim_start_matches('/');
    for short_prefix in [
        format!("{PRIMARY_WIKI_DIR}/"),
        format!("{LEGACY_WIKI_DIR}/"),
    ] {
        if let Some(rest) = strip_prefix_platform(rel_trimmed, short_prefix.as_str()) {
            return Ok(rest.to_string());
        }
    }
    if Path::new(raw_file_path).is_absolute() {
        return Err(format!("文件不在项目 QM/wiki 目录内: {raw_file_path}"));
    }
    Ok(rel_trimmed.to_string())
}

fn resolve_wiki_file_path_inner(
    project_path: &str,
    file_path: &str,
    access: Access,
) -> Result<(ResolvedWikiFile, PathBuf), String> {
    validate_no_traversal_or_trailing_dot(file_path)?;
    let resolved_root = resolve_wiki_root(project_path)?;
    let rel_path = strip_wiki_prefix(&resolved_root.normalized_project, file_path)?;
    validate_no_traversal_or_trailing_dot(&rel_path)?;

    let mut physical_path = resolved_root.wiki_root.clone();
    for seg in rel_path.split('/').filter(|s| !s.is_empty()) {
        physical_path.push(seg);
    }

    // project_root 已通过 assert_safe_fs_path，ensure_no_symlink_components 会逐段检查 project_root 到 physical_path 的符号链接/重解析点。
    assert_path(&physical_path, access)?;
    ensure_no_symlink_components(&resolved_root.project_root, &physical_path)?;

    let virtual_path = normalize_to_virtual_wiki_path(
        &resolved_root.normalized_project,
        resolved_root.wiki_dir_name,
        &rel_path,
    );
    Ok((
        ResolvedWikiFile {
            physical_path,
            rel_path,
            virtual_path,
        },
        resolved_root.project_root,
    ))
}

/// Map an incoming `/wiki/...`, `/QM/...`, or relative path into a validated physical + virtual path.
#[cfg(test)]
pub(crate) fn resolve_wiki_file_path(
    project_path: &str,
    file_path: &str,
    access: Access,
) -> Result<ResolvedWikiFile, String> {
    let (resolved, _) = resolve_wiki_file_path_inner(project_path, file_path, access)?;
    Ok(resolved)
}

/// 一次校验项目根同时解析 Wiki 文件路径与 wiki-fts 数据库路径，消除 upsert/delete 中的重复校验。
pub(crate) fn resolve_wiki_file_and_db_path(
    project_path: &str,
    file_path: &str,
    file_access: Access,
    db_access: Access,
) -> Result<(ResolvedWikiFile, PathBuf), String> {
    let (resolved, project_root) =
        resolve_wiki_file_path_inner(project_path, file_path, file_access)?;
    let db_path = wiki_fts_db_path_from_root(&project_root, db_access)?;
    Ok((resolved, db_path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs_scope::with_test_scope_override;

    fn temp_project(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qmai_wiki_paths_{tag}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp project");
        dir
    }

    #[test]
    fn resolve_wiki_root_prefers_qm_when_present_else_wiki() {
        let dir = temp_project("prefer_qm");
        let dir_str = dir.to_string_lossy().to_string();
        with_test_scope_override(false, None, || {
            let legacy = resolve_wiki_root(&dir_str).expect("fallback wiki");
            assert_eq!(legacy.wiki_dir_name, "wiki");
            assert_eq!(legacy.wiki_root, dir.join("wiki"));

            fs::create_dir_all(dir.join("QM/entities")).expect("mkdir QM");
            let qm = resolve_wiki_root(&dir_str).expect("prefer QM");
            assert_eq!(qm.wiki_dir_name, "QM");
            assert_eq!(qm.wiki_root, dir.join("QM"));
        });
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn maps_wiki_virtual_path_to_qm_physical_and_rejects_traversal() {
        let dir = temp_project("map_and_guard");
        fs::create_dir_all(dir.join("QM/chapters")).expect("mkdir QM/chapters");
        let target = dir.join("QM/chapters/ch-1.md");
        fs::write(&target, "# Chapter 1").expect("write chapter");
        let proj = normalize_slashes(&dir.to_string_lossy());

        with_test_scope_override(false, None, || {
            let resolved = resolve_wiki_file_path(
                &proj,
                &format!("{proj}/wiki/chapters/ch-1.md"),
                Access::Read,
            )
            .expect("resolve /wiki -> QM physical");
            assert_eq!(resolved.physical_path, target);
            assert_eq!(resolved.rel_path, "chapters/ch-1.md");
            assert_eq!(resolved.virtual_path, format!("{proj}/QM/chapters/ch-1.md"));

            let mixed = resolve_wiki_file_path(
                &proj,
                &format!(
                    "{}\\wiki\\chapters\\ch-1.md",
                    if cfg!(windows) {
                        proj.to_ascii_lowercase()
                    } else {
                        proj.clone()
                    }
                ),
                Access::Read,
            )
            .expect("resolve mixed separator / windows case prefix");
            assert_eq!(mixed.rel_path, "chapters/ch-1.md");

            let err = resolve_wiki_file_path(&proj, "../secret.md", Access::Read)
                .expect_err("reject traversal");
            assert!(err.contains("穿越"));
        });

        assert!(is_draft_markdown_name("chapters/第三章-去AI味稿.md"));
        assert!(is_draft_markdown_name("notes/outline.draft.md"));
        assert!(is_draft_markdown_name("notes/work.TMP"));
        assert!(!is_draft_markdown_name("chapters/第三章.md"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn def_w2_034_resolve_wiki_root_and_symlink_guard_fail_closed() {
        let dir = temp_project("def_w2_034");
        let dir_str = dir.to_string_lossy().to_string();

        with_test_scope_override(false, None, || {
            // Regular file at QM must fail closed instead of falling back to wiki/
            fs::write(dir.join("QM"), "not a dir").unwrap();
            let err = resolve_wiki_root(&dir_str).expect_err("non-dir QM must fail closed");
            assert!(err.contains("不是目录"), "got: {err}");
            fs::remove_file(dir.join("QM")).unwrap();

            // Regular file at legacy wiki/ must also fail closed
            fs::write(dir.join("wiki"), "not a dir").unwrap();
            let err2 = resolve_wiki_root(&dir_str).expect_err("non-dir wiki must fail closed");
            assert!(err2.contains("不是目录"), "got: {err2}");
            fs::remove_file(dir.join("wiki")).unwrap();

            // ensure_no_symlink_components delegates to assert_no_symlink_in_ancestors
            assert!(ensure_no_symlink_components(&dir, &dir.join("..").join("escape")).is_err());

            #[cfg(windows)]
            {
                let outside = temp_project("def_w2_034_outside");
                let qm_link = dir.join("QM");
                let status = std::process::Command::new("cmd")
                    .args(["/C", "mklink", "/J"])
                    .arg(&qm_link)
                    .arg(&outside)
                    .status()
                    .expect("spawn mklink /J");
                assert!(status.success());
                assert!(
                    resolve_wiki_root(&dir_str).is_err(),
                    "junction QM must fail closed"
                );
                assert!(
                    ensure_no_symlink_components(&dir, &qm_link.join("a.md")).is_err(),
                    "ensure_no_symlink_components must reject junction ancestor"
                );
                let _ = fs::remove_dir(&qm_link);
                let _ = fs::remove_dir_all(&outside);
            }
        });

        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
#[path = "wiki_paths_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "wiki_paths_w3c6_tests.rs"]
mod w3c6_tests;
