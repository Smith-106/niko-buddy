// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 存储零 IO 纯函数层——M1-1 自 `store.rs` 增量剥离（S4 单轮收敛，fs_archive 模式）。
//!
//! 收容：LanceDB 路径/`SQL` 转义、Arrow schema ↔ `RecordBatch` 编解码、
//! 审计事件编解码、FNV-1a 事件 id 派生——全部确定性、无 IO。
//! `store.rs` 经 `pub(crate) use` 回引，外部 import 面零变化
//! （外部唯一用到 `crate::canon::store::CanonStore`，原位未动）。

use std::collections::HashMap;
use std::sync::Arc;

use arrow_array::{Array, BooleanArray, Int32Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema, SchemaRef};

use crate::canon::types::{
    validate_edge_temporal, CanonEdge, CanonEntity, CanonEpisode, CanonEvent,
};
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

pub(crate) fn shared_lancedb_dir(project_root: &std::path::Path) -> std::path::PathBuf {
    crate::local_index_store::resolve_lancedb_dir(project_root)
}

pub(crate) fn db_path(project_path: &str) -> String {
    shared_lancedb_dir(std::path::Path::new(project_path))
        .to_string_lossy()
        .replace('\\', "/")
}

/// 转义为 LanceDB SQL 字符串字面量（单引号包裹，内部单引号加倍）。
/// id/digest 等键值进 filter 前过此函数，防注入。
pub(crate) fn sql_str(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

// ──────────────────────────────────────────────────────────────────────────
// arrow schema（full current = v5；create_table 直接建满）
// ──────────────────────────────────────────────────────────────────────────

/// 判断字符是否属于 CJK 统一表意文字（含基本区、兼容表意文字与 Ext A–I 扩展区）。
pub(crate) fn is_cjk_char(c: char) -> bool {
    matches!(
        c,
        '\u{3400}'..='\u{4DBF}'      // CJK Ext A
            | '\u{4E00}'..='\u{9FFF}' // CJK Unified Ideographs
            | '\u{F900}'..='\u{FAFF}' // CJK Compatibility Ideographs
            | '\u{20000}'..='\u{2A6DF}' // CJK Ext B
            | '\u{2A700}'..='\u{2B73F}' // CJK Ext C
            | '\u{2B740}'..='\u{2B81F}' // CJK Ext D
            | '\u{2B820}'..='\u{2CEAF}' // CJK Ext E
            | '\u{2CEB0}'..='\u{2EBEF}' // CJK Ext F
            | '\u{2EBF0}'..='\u{2EE5F}' // CJK Ext I
            | '\u{2F800}'..='\u{2FA1F}' // CJK Compatibility Ideographs Supplement
            | '\u{30000}'..='\u{3134F}' // CJK Ext G
            | '\u{31350}'..='\u{323AF}' // CJK Ext H
    )
}

fn push_unique_token(
    tokens: &mut Vec<String>,
    seen: &mut std::collections::HashSet<String>,
    tok: String,
) {
    if !tok.is_empty() && seen.insert(tok.clone()) {
        tokens.push(tok);
    }
}

fn tokenize_fts_with_mode(raw: &str, emit_cjk_unigrams: bool, fallback_raw: bool) -> String {
    let mut tokens = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut cjk_buf: Vec<char> = Vec::new();
    let mut ascii_buf = String::new();

    let flush_cjk = |buf: &mut Vec<char>,
                     out: &mut Vec<String>,
                     seen: &mut std::collections::HashSet<String>| {
        if buf.is_empty() {
            return;
        }
        if emit_cjk_unigrams || buf.len() == 1 {
            for &ch in buf.iter() {
                push_unique_token(out, seen, ch.to_string());
            }
        }
        for pair in buf.windows(2) {
            let mut bigram = String::with_capacity(pair[0].len_utf8() + pair[1].len_utf8());
            bigram.push(pair[0]);
            bigram.push(pair[1]);
            push_unique_token(out, seen, bigram);
        }
        buf.clear();
    };

    let flush_ascii =
        |buf: &mut String, out: &mut Vec<String>, seen: &mut std::collections::HashSet<String>| {
            if !buf.is_empty() {
                push_unique_token(out, seen, std::mem::take(buf));
            }
        };

    for ch in raw.chars() {
        if is_cjk_char(ch) {
            flush_ascii(&mut ascii_buf, &mut tokens, &mut seen);
            cjk_buf.push(ch);
        } else if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_buf, &mut tokens, &mut seen);
            ascii_buf.push(ch.to_ascii_lowercase());
        } else {
            flush_cjk(&mut cjk_buf, &mut tokens, &mut seen);
            flush_ascii(&mut ascii_buf, &mut tokens, &mut seen);
        }
    }
    flush_cjk(&mut cjk_buf, &mut tokens, &mut seen);
    flush_ascii(&mut ascii_buf, &mut tokens, &mut seen);

    if tokens.is_empty() && fallback_raw {
        raw.trim().to_ascii_lowercase()
    } else {
        tokens.join(" ")
    }
}

/// FTS 索引分词：对 CJK 连续串输出 unigram + bigram，对 ASCII/数字连续串输出小写词元。
pub(crate) fn tokenize_fts_cjk(raw: &str) -> String {
    tokenize_fts_with_mode(raw, true, false)
}

/// FTS 查询分词：长度 >= 2 的 CJK 连续串输出 bigram（保相邻精度），单字 CJK 输出 unigram，ASCII 输出小写词元。
pub(crate) fn tokenize_fts_query(raw: &str) -> String {
    tokenize_fts_with_mode(raw, false, true)
}

fn collect_json_strings_safe(val: &serde_json::Value, out: &mut Vec<String>) {
    match val {
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                collect_json_strings_safe(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if matches!(
                    k.as_str(),
                    "id" | "digest" | "known_by" | "embedding_model" | "embedding_version"
                ) {
                    continue;
                }
                collect_json_strings_safe(v, out);
            }
        }
        _ => {}
    }
}

fn push_non_empty(parts: &mut Vec<String>, value: &str) {
    let trimmed = value.trim();
    if !trimmed.is_empty() {
        parts.push(trimmed.to_string());
    }
}

pub(crate) fn entity_fts_text(e: &CanonEntity) -> String {
    let mut parts = Vec::new();
    push_non_empty(&mut parts, &e.canonical_name);
    push_non_empty(&mut parts, &e.entity_type);
    for s in &e.wish {
        push_non_empty(&mut parts, s);
    }
    for s in &e.motive {
        push_non_empty(&mut parts, s);
    }
    for s in &e.wma_action {
        push_non_empty(&mut parts, s);
    }
    if let Some(s) = e.mckee_ghost.as_deref() {
        push_non_empty(&mut parts, s);
    }
    if let Some(s) = e.mckee_conscious_desire.as_deref() {
        push_non_empty(&mut parts, s);
    }
    if let Some(s) = e.mckee_unconscious_need.as_deref() {
        push_non_empty(&mut parts, s);
    }
    if let Some(s) = e.mckee_empathy_core.as_deref() {
        push_non_empty(&mut parts, s);
    }
    if let Some(stage) = e.arc_stage {
        push_non_empty(&mut parts, stage.as_str());
    }
    if let Some(v) = e.arc_fundamentals.as_ref() {
        collect_json_strings_safe(v, &mut parts);
    }
    for s in &e.significant_details {
        push_non_empty(&mut parts, s);
    }
    for v in &e.visible_actions {
        collect_json_strings_safe(v, &mut parts);
    }
    if let Some(meta) = e.craft_meta.as_ref() {
        collect_json_strings_safe(meta, &mut parts);
    }
    tokenize_fts_cjk(&parts.join(" "))
}

pub(crate) fn edge_fts_text(e: &CanonEdge) -> String {
    // F-13: 绝不索引 known_by / digest / id
    let mut parts = Vec::new();
    push_non_empty(&mut parts, &e.source_id);
    push_non_empty(&mut parts, &e.predicate);
    push_non_empty(&mut parts, &e.target_id);
    push_non_empty(&mut parts, e.edge_kind.as_str());
    if let Some(s) = e.beat_label.as_deref() {
        push_non_empty(&mut parts, s);
    }
    if let Some(s) = e.hook_type.as_deref() {
        push_non_empty(&mut parts, s);
    }
    tokenize_fts_cjk(&parts.join(" "))
}

pub(crate) fn episode_fts_text(e: &CanonEpisode) -> String {
    // 绝不索引 digest / id
    let mut parts = Vec::new();
    push_non_empty(&mut parts, &e.summary);
    push_non_empty(&mut parts, &e.entity_id);
    push_non_empty(&mut parts, &e.narrative_stage);
    if let Some(s) = e.hook_type.as_deref() {
        push_non_empty(&mut parts, s);
    }
    for beat in &e.beat_hits {
        push_non_empty(&mut parts, &beat.beat_type);
    }
    if let Some(meta) = e.craft_meta.as_ref() {
        collect_json_strings_safe(meta, &mut parts);
    }
    tokenize_fts_cjk(&parts.join(" "))
}

pub(crate) fn entities_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("entity_type", DataType::Utf8, false),
        Field::new("canonical_name", DataType::Utf8, false),
        Field::new("first_seen_chapter", DataType::Int32, false),
        Field::new("valid_at", DataType::Int32, true),
        Field::new("invalid_at", DataType::Int32, true),
        Field::new("archived", DataType::Boolean, true),
        Field::new("embedding_model", DataType::Utf8, true),
        Field::new("embedding_version", DataType::Utf8, true),
        Field::new("fts_text", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, false),
    ]))
}

pub(crate) fn edges_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("source_id", DataType::Utf8, false),
        Field::new("target_id", DataType::Utf8, false),
        Field::new("predicate", DataType::Utf8, false),
        Field::new("edge_kind", DataType::Utf8, false),
        Field::new("valid_at", DataType::Int32, true),
        Field::new("invalid_at", DataType::Int32, true),
        Field::new("reference_time", DataType::Int32, true),
        Field::new("revealed_at", DataType::Int32, true),
        Field::new("confidence", DataType::Float32, true),
        Field::new("source_chapter", DataType::Int32, true),
        Field::new("digest", DataType::Utf8, false),
        Field::new("archived", DataType::Boolean, true),
        Field::new("created_at", DataType::Int64, true),
        Field::new("expired_at", DataType::Int64, true),
        Field::new("fts_text", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, false),
    ]))
}

pub(crate) fn episodes_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("chapter_number", DataType::Int32, false),
        Field::new("entity_id", DataType::Utf8, false),
        Field::new("narrative_stage", DataType::Utf8, false),
        Field::new("reference_time", DataType::Int32, true),
        Field::new("digest", DataType::Utf8, false),
        Field::new("archived", DataType::Boolean, true),
        Field::new("embedding_model", DataType::Utf8, true),
        Field::new("embedding_version", DataType::Utf8, true),
        Field::new("fts_text", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, false),
    ]))
}

pub(crate) fn meta_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        Field::new("key", DataType::Utf8, false),
        Field::new("value", DataType::Utf8, false),
    ]))
}

// ──────────────────────────────────────────────────────────────────────────
// 行 → arrow RecordBatch（upsert 用）
// ──────────────────────────────────────────────────────────────────────────

pub(crate) fn opt_str(s: &Option<String>) -> Option<&str> {
    s.as_deref()
}

pub(crate) fn entities_batch(e: &CanonEntity) -> Result<RecordBatch, String> {
    entities_batch_many(std::slice::from_ref(e))
}

pub(crate) fn entities_batch_many(entities: &[CanonEntity]) -> Result<RecordBatch, String> {
    let schema = entities_schema();
    let mut ids = Vec::with_capacity(entities.len());
    let mut entity_types = Vec::with_capacity(entities.len());
    let mut canonical_names = Vec::with_capacity(entities.len());
    let mut first_seen = Vec::with_capacity(entities.len());
    let mut valid_at = Vec::with_capacity(entities.len());
    let mut invalid_at = Vec::with_capacity(entities.len());
    let mut archived = Vec::with_capacity(entities.len());
    let mut emb_models: Vec<Option<&str>> = Vec::with_capacity(entities.len());
    let mut emb_versions: Vec<Option<&str>> = Vec::with_capacity(entities.len());
    let mut fts_texts = Vec::with_capacity(entities.len());
    let mut datas = Vec::with_capacity(entities.len());

    for e in entities {
        let data = serde_json::to_string(e).ctx("serde")?;
        let fts = entity_fts_text(e);
        ids.push(Some(e.id.as_str()));
        entity_types.push(Some(e.entity_type.as_str()));
        canonical_names.push(Some(e.canonical_name.as_str()));
        first_seen.push(Some(e.first_seen_chapter));
        valid_at.push(e.valid_at);
        invalid_at.push(e.invalid_at);
        archived.push(Some(e.archived));
        emb_models.push(opt_str(&e.embedding_model));
        emb_versions.push(opt_str(&e.embedding_version));
        fts_texts.push(fts);
        datas.push(data);
    }

    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(ids)),
            Arc::new(StringArray::from(entity_types)),
            Arc::new(StringArray::from(canonical_names)),
            Arc::new(Int32Array::from(first_seen)),
            Arc::new(Int32Array::from(valid_at)),
            Arc::new(Int32Array::from(invalid_at)),
            Arc::new(BooleanArray::from(archived)),
            Arc::new(StringArray::from(emb_models)),
            Arc::new(StringArray::from(emb_versions)),
            Arc::new(StringArray::from(
                fts_texts
                    .iter()
                    .map(|s| Some(s.as_str()))
                    .collect::<Vec<_>>(),
            )),
            Arc::new(StringArray::from(
                datas.iter().map(|s| Some(s.as_str())).collect::<Vec<_>>(),
            )),
        ],
    )
    .ctx("batch")
}

pub(crate) fn edges_batch(e: &CanonEdge) -> Result<RecordBatch, String> {
    edges_batch_many(std::slice::from_ref(e))
}

pub(crate) fn edges_batch_many(edges: &[CanonEdge]) -> Result<RecordBatch, String> {
    let schema = edges_schema();
    let mut ids = Vec::with_capacity(edges.len());
    let mut source_ids = Vec::with_capacity(edges.len());
    let mut target_ids = Vec::with_capacity(edges.len());
    let mut predicates = Vec::with_capacity(edges.len());
    let mut edge_kinds = Vec::with_capacity(edges.len());
    let mut valid_at = Vec::with_capacity(edges.len());
    let mut invalid_at = Vec::with_capacity(edges.len());
    let mut reference_time = Vec::with_capacity(edges.len());
    let mut revealed_at = Vec::with_capacity(edges.len());
    let mut confidence = Vec::with_capacity(edges.len());
    let mut source_chapter = Vec::with_capacity(edges.len());
    let mut digests = Vec::with_capacity(edges.len());
    let mut archived = Vec::with_capacity(edges.len());
    let mut created_at = Vec::with_capacity(edges.len());
    let mut expired_at = Vec::with_capacity(edges.len());
    let mut fts_texts = Vec::with_capacity(edges.len());
    let mut datas = Vec::with_capacity(edges.len());

    for e in edges {
        let fts = edge_fts_text(e);
        let data = serde_json::to_string(e).ctx("serde")?;
        ids.push(Some(e.id.as_str()));
        source_ids.push(Some(e.source_id.as_str()));
        target_ids.push(Some(e.target_id.as_str()));
        predicates.push(Some(e.predicate.as_str()));
        edge_kinds.push(Some(e.edge_kind.as_str()));
        valid_at.push(e.valid_at);
        invalid_at.push(e.invalid_at);
        reference_time.push(e.reference_time);
        revealed_at.push(e.revealed_at);
        confidence.push(e.confidence);
        source_chapter.push(e.source_chapter);
        digests.push(Some(e.digest.as_str()));
        archived.push(Some(e.archived));
        created_at.push(e.created_at);
        expired_at.push(e.expired_at);
        fts_texts.push(fts);
        datas.push(data);
    }

    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(ids)),
            Arc::new(StringArray::from(source_ids)),
            Arc::new(StringArray::from(target_ids)),
            Arc::new(StringArray::from(predicates)),
            Arc::new(StringArray::from(edge_kinds)),
            Arc::new(Int32Array::from(valid_at)),
            Arc::new(Int32Array::from(invalid_at)),
            Arc::new(Int32Array::from(reference_time)),
            Arc::new(Int32Array::from(revealed_at)),
            Arc::new(arrow_array::Float32Array::from(confidence)),
            Arc::new(Int32Array::from(source_chapter)),
            Arc::new(StringArray::from(digests)),
            Arc::new(BooleanArray::from(archived)),
            Arc::new(Int64Array::from(created_at)),
            Arc::new(Int64Array::from(expired_at)),
            Arc::new(StringArray::from(
                fts_texts
                    .iter()
                    .map(|s| Some(s.as_str()))
                    .collect::<Vec<_>>(),
            )),
            Arc::new(StringArray::from(
                datas.iter().map(|s| Some(s.as_str())).collect::<Vec<_>>(),
            )),
        ],
    )
    .ctx("batch")
}

pub(crate) fn prepare_edge_upsert_chunks(
    edges: &[CanonEdge],
    now_secs: i64,
    chunk_size: usize,
) -> Result<Vec<(String, RecordBatch)>, String> {
    let mut order: Vec<String> = Vec::with_capacity(edges.len());
    let mut by_id: HashMap<String, CanonEdge> = HashMap::with_capacity(edges.len());

    for raw in edges {
        validate_edge_temporal(raw).ctx("invalid edge temporal bounds")?;
        let mut normalized = raw.clone();
        if normalized.created_at.is_none() {
            normalized.created_at = Some(now_secs);
        }
        if !by_id.contains_key(&normalized.id) {
            order.push(normalized.id.clone());
        }
        by_id.insert(normalized.id.clone(), normalized);
    }

    let mut deduped: Vec<CanonEdge> = Vec::with_capacity(order.len());
    for id in &order {
        if let Some(edge) = by_id.remove(id) {
            deduped.push(edge);
        }
    }

    let size = chunk_size.max(1);
    let mut prepared = Vec::with_capacity(deduped.len().div_ceil(size));
    for chunk in deduped.chunks(size) {
        let id_list = chunk
            .iter()
            .map(|e| sql_str(&e.id))
            .collect::<Vec<_>>()
            .join(", ");
        let delete_filter = format!("id IN ({id_list})");
        let batch = edges_batch_many(chunk)?;
        prepared.push((delete_filter, batch));
    }
    Ok(prepared)
}

pub(crate) fn episodes_batch(e: &CanonEpisode) -> Result<RecordBatch, String> {
    let schema = episodes_schema();
    let fts = episode_fts_text(e);
    let data = serde_json::to_string(e).ctx("serde")?;
    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![Some(e.id.as_str())])),
            Arc::new(Int32Array::from(vec![Some(e.chapter_number)])),
            Arc::new(StringArray::from(vec![Some(e.entity_id.as_str())])),
            Arc::new(StringArray::from(vec![Some(e.narrative_stage.as_str())])),
            Arc::new(Int32Array::from(vec![e.reference_time])),
            Arc::new(StringArray::from(vec![Some(e.digest.as_str())])),
            Arc::new(BooleanArray::from(vec![Some(e.archived)])),
            Arc::new(StringArray::from(vec![opt_str(&e.embedding_model)])),
            Arc::new(StringArray::from(vec![opt_str(&e.embedding_version)])),
            Arc::new(StringArray::from(vec![Some(fts.as_str())])),
            Arc::new(StringArray::from(vec![Some(data.as_str())])),
        ],
    )
    .ctx("batch")
}

pub(crate) fn meta_batch(key: &str, value: &str) -> Result<RecordBatch, String> {
    let schema = meta_schema();
    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![Some(key)])),
            Arc::new(StringArray::from(vec![Some(value)])),
        ],
    )
    .ctx("batch")
}

// ──────────────────────────────────────────────────────────────────────────
// RecordBatch → 结构体（读 `data` 列反序列化）
// ──────────────────────────────────────────────────────────────────────────

pub(crate) fn read_data_column(batch: &RecordBatch) -> Result<Vec<String>, String> {
    let col = batch
        .column_by_name("data")
        .ok_or_msg("missing data column")?;
    let arr = col
        .as_any()
        .downcast_ref::<StringArray>()
        .ok_or_msg("data column not Utf8")?;
    Ok((0..arr.len())
        .map(|i| {
            if arr.is_null(i) {
                String::new()
            } else {
                arr.value(i).to_string()
            }
        })
        .collect())
}

pub(crate) fn read_edges(batches: &[RecordBatch]) -> Result<Vec<CanonEdge>, String> {
    let mut out = Vec::new();
    for b in batches {
        for json in read_data_column(b)? {
            if json.is_empty() {
                continue;
            }
            let e: CanonEdge = serde_json::from_str(&json).ctx("deserialize edge")?;
            out.push(e);
        }
    }
    Ok(out)
}

pub(crate) fn read_episodes(batches: &[RecordBatch]) -> Result<Vec<CanonEpisode>, String> {
    let mut out = Vec::new();
    for b in batches {
        for json in read_data_column(b)? {
            if json.is_empty() {
                continue;
            }
            let e: CanonEpisode = serde_json::from_str(&json).ctx("deserialize episode")?;
            out.push(e);
        }
    }
    Ok(out)
}

// ──────────────────────────────────────────────────────────────────────────
// §B events：schema / batch / read（data-JSON 承载，损坏行 Err 传播）
// ──────────────────────────────────────────────────────────────────────────
//
// 设计（选项 Z + ox-alpha）：独立 `canon_events` 物理表，与三表隔离（防爆半径
// F6）。`data` 列承载完整事件 JSON；物理列仅保留审计/溯源标量键。读取时只反
// 序列化 `data` 列。损坏行（非空但非法 JSON / 结构）→ Err 传播（done-when 升格，
// 不照抄 edges 的空串 continue 静默跳过——此处仅空串跳过，非法 JSON 必报错）。

/// §B 审计事件表 arrow schema（v1，零迁移：旧库经 `ensure_table` 自动补建）。
pub(crate) fn events_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("event_type", DataType::Utf8, true),
        Field::new("caused_by", DataType::Utf8, true),
        Field::new("revision", DataType::Int64, true),
        Field::new("cap_chapter", DataType::Int32, true),
        Field::new("occurred_at", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, false),
    ]))
}

/// 事件 → 单行 RecordBatch（data 列承载完整 JSON）。
pub(crate) fn events_batch(e: &CanonEvent) -> Result<RecordBatch, String> {
    let schema = events_schema();
    let data = serde_json::to_string(e).ctx("serde")?;
    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![Some(e.event_id.as_str())])),
            Arc::new(StringArray::from(vec![Some(e.event_type.as_str())])),
            Arc::new(StringArray::from(vec![opt_str(&e.caused_by)])),
            Arc::new(Int64Array::from(vec![e.revision.map(|r| r as i64)])),
            Arc::new(Int32Array::from(vec![e.cap_chapter])),
            Arc::new(StringArray::from(vec![Some(e.occurred_at.as_str())])),
            Arc::new(StringArray::from(vec![Some(data.as_str())])),
        ],
    )
    .ctx("batch")
}

/// 批量读取审计事件：损坏行 Err 传播（非静默跳过）。
pub(crate) fn read_events(batches: &[RecordBatch]) -> Result<Vec<CanonEvent>, String> {
    let mut out = Vec::new();
    for b in batches {
        for json in read_data_column(b)? {
            if json.is_empty() {
                continue;
            }
            let e: CanonEvent = serde_json::from_str(&json).ctx("deserialize event")?;
            out.push(e);
        }
    }
    Ok(out)
}

/// FNV-1a 64 位摘要（稳定、确定性，用于事件 id 派生）。
pub(crate) fn fnv1a_64(input: &[u8]) -> String {
    const OFFSET: u64 = 0xcbf29ce484222325;
    const PRIME: u64 = 0x100000001b3;
    let mut h = OFFSET;
    for &b in input {
        h ^= b as u64;
        h = h.wrapping_mul(PRIME);
    }
    format!("{:016x}", h)
}

/// 服务端派生 event_id：f(project_id, max_revision, payload-hash)。
///
/// payload-hash 覆盖 event_type / old_edge_ids / cap_chapter / new_edge_ids /
/// caused_by（确定性，不含 event_id / occurred_at 等变体），保证「同一逻辑
/// supersede」派生同一 id——query-before-add 幂等基础（done-when #1）。
pub(crate) fn derive_event_id(project_id: &str, revision: u64, ev: &CanonEvent) -> String {
    let normalized_project = crate::canon::commands::normalize_project_key(project_id);
    let payload = format!(
        "{:?}|{:?}|{:?}|{:?}|{:?}",
        ev.event_type, ev.old_edge_ids, ev.cap_chapter, ev.new_edge_ids, ev.caused_by
    );
    let hash = fnv1a_64(payload.as_bytes());
    format!("evt:{}:{}:{}", normalized_project, revision, hash)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenize_fts_cjk_and_query_modes_preserve_exact_semantics() {
        assert_eq!(tokenize_fts_cjk("玄剑宗"), "玄 剑 宗 玄剑 剑宗");
        assert_eq!(tokenize_fts_query("玄剑宗"), "玄剑 剑宗");

        assert_eq!(tokenize_fts_cjk("剑"), "剑");
        assert_eq!(tokenize_fts_query("剑"), "剑");

        assert_eq!(tokenize_fts_cjk("林渊LinYuan99!!"), "林 渊 林渊 linyuan99");
        assert_eq!(tokenize_fts_query("林渊LinYuan99!!"), "林渊 linyuan99");

        assert_eq!(tokenize_fts_cjk("  ---  "), "");
        assert_eq!(tokenize_fts_query("  ---  "), "---");
        assert_eq!(tokenize_fts_query("  ABC! "), "abc");

        // #127.1: CJK Unified Ideographs Extensions B–I must be tokenized
        assert!(is_cjk_char('\u{20000}')); // Ext B
        assert!(is_cjk_char('\u{2A700}')); // Ext C
        assert!(is_cjk_char('\u{2B740}')); // Ext D
        assert!(is_cjk_char('\u{2B820}')); // Ext E
        assert!(is_cjk_char('\u{2CEB0}')); // Ext F
        assert!(is_cjk_char('\u{30000}')); // Ext G
        assert!(is_cjk_char('\u{31350}')); // Ext H
        assert!(is_cjk_char('\u{2EBF0}')); // Ext I
        let rare = "\u{20000}\u{30000}";
        assert_eq!(tokenize_fts_query(rare), rare);
        assert!(tokenize_fts_cjk(rare).contains('\u{20000}'));
        assert!(tokenize_fts_cjk(rare).contains('\u{30000}'));
    }
}

#[cfg(test)]
#[path = "store_state_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "store_state_w3c6_tests.rs"]
mod w3c6_tests;
