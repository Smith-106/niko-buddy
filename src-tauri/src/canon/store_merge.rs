// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 实体字段合并逻辑——自 `store.rs` 剥离（M9 收敛拆分）。

use std::collections::HashSet;

use crate::canon::types::CanonEntity;

fn pick_non_blank_str(existing: &str, incoming: &str) -> String {
    if incoming.trim().is_empty() {
        existing.to_string()
    } else {
        incoming.to_string()
    }
}

fn pick_non_blank_opt_str(existing: &Option<String>, incoming: &Option<String>) -> Option<String> {
    if let Some(val) = incoming {
        if !val.trim().is_empty() {
            return Some(val.clone());
        }
    }
    existing.clone()
}

fn pick_non_null_json(
    existing: &Option<serde_json::Value>,
    incoming: &Option<serde_json::Value>,
) -> Option<serde_json::Value> {
    match incoming {
        Some(v) if !v.is_null() => Some(v.clone()),
        _ => existing.clone(),
    }
}

fn merge_string_vec(existing: &[String], incoming: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(existing.len() + incoming.len());
    let mut seen = HashSet::new();
    for item in existing.iter().chain(incoming.iter()) {
        if item.trim().is_empty() {
            continue;
        }
        if seen.insert(item.clone()) {
            out.push(item.clone());
        }
    }
    out
}

fn merge_json_value_vec(
    existing: &[serde_json::Value],
    incoming: &[serde_json::Value],
) -> Vec<serde_json::Value> {
    if incoming.is_empty() {
        return existing.to_vec();
    }
    let mut out = Vec::with_capacity(existing.len() + incoming.len());
    for item in existing.iter().chain(incoming.iter()) {
        if item.is_null() {
            continue;
        }
        if !out.iter().any(|prev| prev == item) {
            out.push(item.clone());
        }
    }
    out
}

/// 合并既有与新传入实体（全 21 字段），保护初见章与既有技法/时态/行为历史不因增量覆盖丢失。
pub(super) fn merge_canon_entity(existing: &CanonEntity, incoming: &CanonEntity) -> CanonEntity {
    let first_seen_chapter = match (
        existing.first_seen_chapter > 0,
        incoming.first_seen_chapter > 0,
    ) {
        (true, true) => existing.first_seen_chapter.min(incoming.first_seen_chapter),
        (true, false) => existing.first_seen_chapter,
        (false, true) => incoming.first_seen_chapter,
        (false, false) => 0,
    };

    CanonEntity {
        id: existing.id.clone(),
        entity_type: pick_non_blank_str(&existing.entity_type, &incoming.entity_type),
        canonical_name: pick_non_blank_str(&existing.canonical_name, &incoming.canonical_name),
        first_seen_chapter,
        valid_at: incoming.valid_at.or(existing.valid_at),
        invalid_at: incoming.invalid_at.or(existing.invalid_at),
        wish: merge_string_vec(&existing.wish, &incoming.wish),
        motive: merge_string_vec(&existing.motive, &incoming.motive),
        wma_action: merge_string_vec(&existing.wma_action, &incoming.wma_action),
        mckee_ghost: pick_non_blank_opt_str(&existing.mckee_ghost, &incoming.mckee_ghost),
        mckee_conscious_desire: pick_non_blank_opt_str(
            &existing.mckee_conscious_desire,
            &incoming.mckee_conscious_desire,
        ),
        mckee_unconscious_need: pick_non_blank_opt_str(
            &existing.mckee_unconscious_need,
            &incoming.mckee_unconscious_need,
        ),
        mckee_empathy_core: pick_non_blank_opt_str(
            &existing.mckee_empathy_core,
            &incoming.mckee_empathy_core,
        ),
        arc_stage: incoming.arc_stage.or(existing.arc_stage),
        arc_fundamentals: pick_non_null_json(
            &existing.arc_fundamentals,
            &incoming.arc_fundamentals,
        ),
        significant_details: merge_string_vec(
            &existing.significant_details,
            &incoming.significant_details,
        ),
        visible_actions: merge_json_value_vec(&existing.visible_actions, &incoming.visible_actions),
        craft_meta: pick_non_null_json(&existing.craft_meta, &incoming.craft_meta),
        archived: incoming.archived,
        embedding_model: pick_non_blank_opt_str(
            &existing.embedding_model,
            &incoming.embedding_model,
        ),
        embedding_version: pick_non_blank_opt_str(
            &existing.embedding_version,
            &incoming.embedding_version,
        ),
        embedding: None,
    }
}
