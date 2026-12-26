// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! `native_outline_diagnostics` — `outline.read` 原生侧主/归档大纲拆分与元数据诊断。

use serde_json::{json, Value};

const ARCHIVED_SEGMENTS: &[&str] = &[
    "archive",
    "archived",
    "backup",
    "bak",
    "old",
    "deprecated",
    "legacy",
    "归档",
    "废弃",
    "旧版",
    "历史",
    "备份",
];

const ARCHIVED_NAME_TOKENS: &[&str] = &[
    "archive",
    "archived",
    "backup",
    "bak",
    "old",
    "deprecated",
    "legacy",
];

const ARCHIVED_NAME_CN_TOKENS: &[&str] = &["归档", "废弃", "旧版", "历史", "备份"];

/// 判断大纲路径是否属于归档/备份/废弃目录或文件。
pub(crate) fn is_archived_outline_path(path: &str) -> bool {
    let normalized = path.replace('\\', "/").to_lowercase();
    let segments: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() > 1
        && segments[..segments.len() - 1]
            .iter()
            .any(|seg| ARCHIVED_SEGMENTS.contains(seg))
    {
        return true;
    }
    let name = segments.last().copied().unwrap_or("");
    if name == "story-outline.md" {
        return false;
    }
    if ARCHIVED_NAME_CN_TOKENS.iter().any(|tok| name.contains(tok)) {
        return true;
    }
    name.split(['.', '_', '-'])
        .any(|tok| ARCHIVED_NAME_TOKENS.contains(&tok))
}

pub(crate) struct ClassifiedOutlineFiles<T> {
    pub(crate) primary: Vec<T>,
    pub(crate) archived: Vec<T>,
    pub(crate) used_archived_fallback: bool,
}

impl<T> ClassifiedOutlineFiles<T> {
    pub(crate) fn selected(&self) -> &[T] {
        if !self.primary.is_empty() {
            &self.primary
        } else {
            &self.archived
        }
    }
}

/// 将大纲文件列表按 `story-outline.md` → 普通正式大纲 → 归档大纲拆分。
pub(crate) fn classify_outline_files<T, F>(files: Vec<T>, key_fn: F) -> ClassifiedOutlineFiles<T>
where
    F: Fn(&T) -> (&str, &str),
{
    let (mut canonical, mut regular, mut archived) = (Vec::new(), Vec::new(), Vec::new());
    for file in files {
        let (name, path) = key_fn(&file);
        if name.eq_ignore_ascii_case("story-outline.md") {
            canonical.push(file);
        } else if is_archived_outline_path(path) {
            archived.push(file);
        } else {
            regular.push(file);
        }
    }
    canonical.extend(regular);
    let used_archived_fallback = canonical.is_empty() && !archived.is_empty();
    ClassifiedOutlineFiles {
        primary: canonical,
        archived,
        used_archived_fallback,
    }
}

/// 基于结构化大纲章节列表生成缺失 goal / 伏笔 / 约束元数据诊断。
pub(crate) fn build_outline_parse_diagnostics(model_loaded: bool, chapters: &[Value]) -> Value {
    const SAMPLE_LIMIT: usize = 50;
    if !model_loaded {
        return json!({
            "modelLoaded": false,
            "chapterCount": 0,
            "missingGoalChapters": [],
            "missingForeshadowChapters": [],
            "missingConstraintChapters": [],
            "missingGoalCount": 0,
            "missingForeshadowCount": 0,
            "missingConstraintCount": 0,
            "warnings": ["未加载结构化大纲模型（outline-model.json），跳过章节元数据完整性诊断"],
        });
    }
    let mut missing_goal: Vec<u64> = Vec::new();
    let mut missing_foreshadow: Vec<u64> = Vec::new();
    let mut missing_constraint: Vec<u64> = Vec::new();
    for ch in chapters {
        let ch_num = ch.get("chapter").and_then(Value::as_u64).unwrap_or(0);
        let has_goal = ch
            .get("prose")
            .and_then(|p| p.get("goal"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        if !has_goal {
            missing_goal.push(ch_num);
        }
        let fs = ch.get("foreshadow");
        let plant_len = fs
            .and_then(|f| f.get("plant"))
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        let payoff_len = fs
            .and_then(|f| f.get("payoff"))
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        if plant_len == 0 && payoff_len == 0 {
            missing_foreshadow.push(ch_num);
        }
        let constraint_len = ch
            .get("constraints")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        if constraint_len == 0 {
            missing_constraint.push(ch_num);
        }
    }
    let mut warnings = Vec::new();
    if !missing_goal.is_empty() {
        warnings.push(format!(
            "{} 章缺少本章目标（prose.goal）",
            missing_goal.len()
        ));
    }
    if !missing_foreshadow.is_empty() {
        warnings.push(format!(
            "{} 章缺少伏笔埋设/回收元数据（foreshadow）",
            missing_foreshadow.len()
        ));
    }
    if !missing_constraint.is_empty() {
        warnings.push(format!(
            "{} 章缺少硬约束元数据（constraints）",
            missing_constraint.len()
        ));
    }
    json!({
        "modelLoaded": true,
        "chapterCount": chapters.len(),
        "missingGoalChapters": missing_goal.iter().copied().take(SAMPLE_LIMIT).collect::<Vec<_>>(),
        "missingForeshadowChapters": missing_foreshadow.iter().copied().take(SAMPLE_LIMIT).collect::<Vec<_>>(),
        "missingConstraintChapters": missing_constraint.iter().copied().take(SAMPLE_LIMIT).collect::<Vec<_>>(),
        "missingGoalCount": missing_goal.len(),
        "missingForeshadowCount": missing_foreshadow.len(),
        "missingConstraintCount": missing_constraint.len(),
        "warnings": warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_archived_outline_paths() {
        assert!(is_archived_outline_path("wiki/outlines/archive/v1.md"));
        assert!(is_archived_outline_path("wiki/outlines/归档/旧纲.md"));
        assert!(is_archived_outline_path("wiki/outlines/outline.bak.md"));
        assert!(is_archived_outline_path("wiki/outlines/outline_old.md"));
        assert!(!is_archived_outline_path("wiki/outlines/story-outline.md"));
        assert!(!is_archived_outline_path("wiki/outlines/第1卷总纲.md"));
    }

    #[test]
    fn builds_missing_metadata_diagnostics() {
        let unloaded = build_outline_parse_diagnostics(false, &[]);
        assert_eq!(unloaded["modelLoaded"], json!(false));
        assert_eq!(unloaded["warnings"].as_array().map(Vec::len), Some(1));

        let chapters = vec![
            json!({
                "chapter": 1,
                "prose": { "goal": "引出危机" },
                "foreshadow": { "plant": ["玉佩"], "payoff": [] },
                "constraints": ["不得暴露身份"]
            }),
            json!({
                "chapter": 2,
                "prose": { "goal": "" },
                "foreshadow": { "plant": [], "payoff": [] },
                "constraints": []
            }),
        ];
        let diag = build_outline_parse_diagnostics(true, &chapters);
        assert_eq!(diag["missingGoalChapters"], json!([2]));
        assert_eq!(diag["missingForeshadowChapters"], json!([2]));
        assert_eq!(diag["missingConstraintChapters"], json!([2]));
        assert_eq!(diag["warnings"].as_array().map(Vec::len), Some(3));
    }

    #[test]
    fn classifies_primary_and_archived_outline_files() {
        let mixed = vec![
            ("old.md", "wiki/outlines/archive/old.md"),
            ("vol1.md", "wiki/outlines/vol1.md"),
            ("story-outline.md", "wiki/outlines/story-outline.md"),
        ];
        let res = classify_outline_files(mixed, |item| (item.0, item.1));
        assert!(!res.used_archived_fallback);
        assert_eq!(res.primary.len(), 2);
        assert_eq!(res.primary[0].0, "story-outline.md");
        assert_eq!(res.archived.len(), 1);
        assert_eq!(res.selected().len(), 2);

        let archive_only = vec![("old.md", "wiki/outlines/backup/old.md")];
        let fallback = classify_outline_files(archive_only, |item| (item.0, item.1));
        assert!(fallback.used_archived_fallback);
        assert!(fallback.primary.is_empty());
        assert_eq!(fallback.selected().len(), 1);
    }
}
