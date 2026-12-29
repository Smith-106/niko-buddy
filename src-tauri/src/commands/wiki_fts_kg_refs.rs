// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! W2-1: SQLite `chunk_kg_refs` 双向血缘表命令模块。
//!
//! 承载切片/文档与 Canon 实体/边之间的双向溯源写入、删章波及预览（含手工连带边）
//! 及防剧透局部子图查询（无血缘行时 Fail-Closed，绝不静默回退全库）。

use std::collections::{BTreeSet, HashSet};

use rusqlite::{
    params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension,
    TransactionBehavior,
};
use serde::{Deserialize, Serialize};

use crate::commands::wiki_fts::{
    bump_write_gen_and_evict, ensure_schema, has_chunk_kg_refs_table, run_with_self_heal_detailed,
    unix_timestamp_secs, wiki_fts_lock_key, wiki_fts_rebuild_locked_default, wiki_fts_write_lock,
    with_read_only_conn,
};
use crate::commands::wiki_paths::{resolve_wiki_root, wiki_fts_db_path_from_root};
use crate::err_ctx::{lock_recover, ResultCtxExt};
use crate::fs_scope::Access;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkKgRefInput {
    pub chunk_id: String,
    pub doc_rel_path: String,
    pub chapter_num: Option<i64>,
    pub entity_id: Option<String>,
    pub edge_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiUpsertChunkKgRefsResult {
    pub upserted: usize,
    pub replaced_docs: usize,
    pub healed: bool,
    pub lineage_lost: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiDeleteChunkKgRefsPreview {
    pub doc_rel_paths: Vec<String>,
    pub removed_entity_ids: Vec<String>,
    pub removed_edge_ids: Vec<String>,
    pub retained_entity_ids: Vec<String>,
    pub removed_with_endpoint_relations: Vec<String>,
    pub lineage_available: bool,
    pub healed: bool,
    pub lineage_lost: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiScopedKgIdsResult {
    pub entity_ids: Vec<String>,
    pub edge_ids: Vec<String>,
    pub matched_chunk_count: usize,
    pub lineage_available: bool,
    pub warning: Option<String>,
}

fn normalize_rel_path(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_start_matches('/')
        .to_string()
}

fn normalize_optional_id(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

const SQL_IN_CHUNK_SIZE: usize = 400;

fn sql_placeholders(count: usize) -> String {
    let mut out = String::with_capacity(count.saturating_mul(2));
    for i in 0..count {
        if i > 0 {
            out.push(',');
        }
        out.push('?');
    }
    out
}

fn is_manual_relation_row(chunk_id: &str, doc_path: &str) -> bool {
    doc_path.starts_with("manual/")
        || doc_path.starts_with("manual:")
        || chunk_id.starts_with("manual:")
}

fn wiki_upsert_chunk_kg_refs_sync(
    project_path: &str,
    doc_rel_paths_to_replace: Option<Vec<String>>,
    refs: Vec<ChunkKgRefInput>,
) -> Result<WikiUpsertChunkKgRefsResult, String> {
    let root = resolve_wiki_root(project_path)?;
    let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Write)?;

    let mut replace_docs: BTreeSet<String> = doc_rel_paths_to_replace
        .unwrap_or_default()
        .into_iter()
        .map(|p| normalize_rel_path(&p))
        .filter(|p| !p.is_empty())
        .collect();

    type NormalizedChunkKgRefRow = (String, String, Option<i64>, Option<String>, Option<String>);
    let mut normalized_rows: Vec<NormalizedChunkKgRefRow> = Vec::with_capacity(refs.len());
    let mut seen_keys: HashSet<NormalizedChunkKgRefRow> = HashSet::new();

    for item in refs {
        let chunk_id = item.chunk_id.trim().to_string();
        let doc_rel_path = normalize_rel_path(&item.doc_rel_path);
        let entity_id = normalize_optional_id(item.entity_id.as_deref());
        let edge_id = normalize_optional_id(item.edge_id.as_deref());
        if chunk_id.is_empty()
            || doc_rel_path.is_empty()
            || (entity_id.is_none() && edge_id.is_none())
        {
            continue;
        }
        replace_docs.insert(doc_rel_path.clone());
        let row = (chunk_id, doc_rel_path, item.chapter_num, entity_id, edge_id);
        if seen_keys.insert(row.clone()) {
            normalized_rows.push(row);
        }
    }

    if replace_docs.is_empty() && normalized_rows.is_empty() {
        return Ok(WikiUpsertChunkKgRefsResult {
            upserted: 0,
            replaced_docs: 0,
            healed: false,
            lineage_lost: false,
        });
    }

    let lock_key = wiki_fts_lock_key(&db_path);
    let write_lock = wiki_fts_write_lock(&db_path);
    let _write_guard = lock_recover(&write_lock);
    let now = unix_timestamp_secs();
    let ((), heal_outcome) =
        run_with_self_heal_detailed(&db_path, "chunk_kg_refs_upsert", |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .ctx("开启 chunk_kg_refs 写入事务失败")?;
            ensure_schema(&tx)?;

            for doc in &replace_docs {
                tx.execute(
                    "DELETE FROM chunk_kg_refs WHERE doc_rel_path = ?1",
                    params![doc],
                )
                .ctx("清理旧 chunk_kg_refs 失败")?;
            }

            {
                let mut insert_stmt = tx
                    .prepare_cached(
                        "INSERT INTO chunk_kg_refs(chunk_id, doc_rel_path, chapter_num, entity_id, edge_id, updated_at)
                         VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                    )
                    .ctx("准备 chunk_kg_refs 插入语句失败")?;
                for (chunk_id, doc_rel_path, chapter_num, entity_id, edge_id) in &normalized_rows {
                    insert_stmt
                        .execute(params![
                            chunk_id,
                            doc_rel_path,
                            chapter_num,
                            entity_id,
                            edge_id,
                            now
                        ])
                        .ctx("写入 chunk_kg_refs 失败")?;
                }
            }

            tx.commit().ctx("提交 chunk_kg_refs 写入事务失败")?;
            Ok(())
        })?;
    if heal_outcome.healed {
        if let Err(err) = wiki_fts_rebuild_locked_default(project_path, &db_path, &lock_key) {
            log::warn!(
                "[wiki-fts] post-self-heal FTS rebuild after chunk_kg_refs upsert failed: {err}"
            );
        }
    }
    bump_write_gen_and_evict(&lock_key);

    Ok(WikiUpsertChunkKgRefsResult {
        upserted: normalized_rows.len(),
        replaced_docs: replace_docs.len(),
        healed: heal_outcome.healed,
        lineage_lost: heal_outcome.lineage_lost,
    })
}

type TargetRefSets = (BTreeSet<String>, BTreeSet<String>, BTreeSet<String>);

fn collect_delete_target_refs(
    conn: &Connection,
    target_docs: &HashSet<String>,
    chapter_num: Option<i64>,
) -> Result<TargetRefSets, String> {
    let (mut matched_docs, mut target_entities, mut target_edges) =
        (BTreeSet::new(), BTreeSet::new(), BTreeSet::new());
    let mut record = |doc_path: String, eid: Option<String>, ed_id: Option<String>| {
        matched_docs.insert(doc_path);
        if let Some(e) = eid {
            target_entities.insert(e);
        }
        if let Some(ed) = ed_id {
            target_edges.insert(ed);
        }
    };
    let doc_list: Vec<&str> = target_docs.iter().map(String::as_str).collect();
    for chunk in doc_list.chunks(SQL_IN_CHUNK_SIZE) {
        let sql = format!(
            "SELECT doc_rel_path, entity_id, edge_id FROM chunk_kg_refs WHERE doc_rel_path IN ({})",
            sql_placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql).ctx("查询待删文档 chunk_kg_refs 失败")?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter().copied()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .ctx("遍历待删文档 chunk_kg_refs 失败")?;
        for row_res in rows {
            let (d, e, ed) = row_res.ctx("读取 chunk_kg_refs 行失败")?;
            record(d, e, ed);
        }
    }
    if let Some(ch) = chapter_num {
        let mut stmt = conn
            .prepare_cached(
                "SELECT doc_rel_path, entity_id, edge_id FROM chunk_kg_refs WHERE chapter_num = ?1",
            )
            .ctx("按章节号查询 chunk_kg_refs 失败")?;
        let rows = stmt
            .query_map(params![ch], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .ctx("遍历待删章节 chunk_kg_refs 失败")?;
        for row_res in rows {
            let (d, e, ed) = row_res.ctx("读取 chunk_kg_refs 行失败")?;
            record(d, e, ed);
        }
    }
    Ok((matched_docs, target_entities, target_edges))
}

fn compute_delete_preview_on_conn(
    conn: &Connection,
    target_docs: &HashSet<String>,
    chapter_num: Option<i64>,
) -> Result<WikiDeleteChunkKgRefsPreview, String> {
    let unavailable = |doc_rel_paths: Vec<String>| WikiDeleteChunkKgRefsPreview {
        doc_rel_paths,
        removed_entity_ids: Vec::new(),
        removed_edge_ids: Vec::new(),
        retained_entity_ids: Vec::new(),
        removed_with_endpoint_relations: Vec::new(),
        lineage_available: false,
        healed: false,
        lineage_lost: false,
    };
    if !has_chunk_kg_refs_table(conn) {
        return Ok(unavailable(target_docs.iter().cloned().collect()));
    }
    let (matched_docs, target_entities, target_edges) =
        collect_delete_target_refs(conn, target_docs, chapter_num)?;
    if matched_docs.is_empty() {
        return Ok(unavailable(Vec::new()));
    }

    let is_target_row = |doc_path: &str, row_ch: Option<i64>| {
        target_docs.contains(doc_path) || (chapter_num.is_some() && row_ch == chapter_num)
    };
    let mut surviving_entities = HashSet::new();
    let mut surviving_edges = HashSet::new();
    let mut surviving_manual_relations: Vec<(String, String)> = Vec::new();

    // 2) 仅对目标实体 ID 用 WHERE entity_id IN (...) 索引检索存活引用与手工连带边
    let ent_list: Vec<&str> = target_entities.iter().map(String::as_str).collect();
    for chunk in ent_list.chunks(SQL_IN_CHUNK_SIZE) {
        let sql = format!(
            "SELECT chunk_id, doc_rel_path, chapter_num, entity_id, edge_id FROM chunk_kg_refs WHERE entity_id IN ({})",
            sql_placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql).ctx("按 entity_id 查询存活血缘失败")?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter().copied()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            })
            .ctx("遍历 entity_id 存活血缘失败")?;
        for row_res in rows {
            let (chunk_id, doc_path, row_ch, entity_id, edge_id) =
                row_res.ctx("读取 chunk_kg_refs 行失败")?;
            if is_target_row(&doc_path, row_ch) {
                continue;
            }
            if is_manual_relation_row(&chunk_id, &doc_path) {
                if let (Some(eid), Some(ed_id)) = (entity_id, edge_id) {
                    surviving_manual_relations.push((eid, ed_id));
                }
            } else if let Some(eid) = entity_id {
                surviving_entities.insert(eid);
            }
        }
    }

    // 3) 仅对目标边 ID 用 WHERE edge_id IN (...) 索引检索存活引用
    let edge_list: Vec<&str> = target_edges.iter().map(String::as_str).collect();
    for chunk in edge_list.chunks(SQL_IN_CHUNK_SIZE) {
        let sql = format!(
            "SELECT chunk_id, doc_rel_path, chapter_num, edge_id FROM chunk_kg_refs WHERE edge_id IN ({})",
            sql_placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql).ctx("按 edge_id 查询存活血缘失败")?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter().copied()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })
            .ctx("遍历 edge_id 存活血缘失败")?;
        for row_res in rows {
            let (chunk_id, doc_path, row_ch, edge_id) = row_res.ctx("读取 chunk_kg_refs 行失败")?;
            if is_target_row(&doc_path, row_ch) || is_manual_relation_row(&chunk_id, &doc_path) {
                continue;
            }
            if let Some(ed_id) = edge_id {
                surviving_edges.insert(ed_id);
            }
        }
    }

    let mut removed_entity_ids = Vec::new();
    let mut retained_entity_ids = Vec::new();
    let mut removed_entity_set = HashSet::new();
    for eid in target_entities {
        if surviving_entities.contains(&eid) {
            retained_entity_ids.push(eid);
        } else {
            removed_entity_set.insert(eid.clone());
            removed_entity_ids.push(eid);
        }
    }

    let removed_edge_ids: Vec<String> = target_edges
        .into_iter()
        .filter(|ed| !surviving_edges.contains(ed))
        .collect();
    let mut collateral_edges = BTreeSet::new();
    for (eid, ed_id) in surviving_manual_relations {
        if removed_entity_set.contains(&eid) {
            collateral_edges.insert(ed_id);
        }
    }

    Ok(WikiDeleteChunkKgRefsPreview {
        doc_rel_paths: matched_docs.into_iter().collect(),
        removed_entity_ids,
        removed_edge_ids,
        retained_entity_ids,
        removed_with_endpoint_relations: collateral_edges.into_iter().collect(),
        lineage_available: true,
        healed: false,
        lineage_lost: false,
    })
}

fn wiki_preview_delete_chunk_kg_refs_sync(
    project_path: &str,
    doc_rel_paths: Vec<String>,
    chapter_num: Option<i64>,
    apply_delete: Option<bool>,
) -> Result<WikiDeleteChunkKgRefsPreview, String> {
    let target_docs: HashSet<String> = doc_rel_paths
        .into_iter()
        .map(|p| normalize_rel_path(&p))
        .filter(|p| !p.is_empty())
        .collect();
    if target_docs.is_empty() && chapter_num.is_none() {
        return Ok(WikiDeleteChunkKgRefsPreview {
            doc_rel_paths: Vec::new(),
            removed_entity_ids: Vec::new(),
            removed_edge_ids: Vec::new(),
            retained_entity_ids: Vec::new(),
            removed_with_endpoint_relations: Vec::new(),
            lineage_available: false,
            healed: false,
            lineage_lost: false,
        });
    }

    let root = resolve_wiki_root(project_path)?;
    let should_apply = apply_delete.unwrap_or(false);
    let access = if should_apply {
        Access::Write
    } else {
        Access::Read
    };
    let db_path = wiki_fts_db_path_from_root(&root.project_root, access)?;
    if !db_path.is_file() {
        let mut sorted: Vec<String> = target_docs.into_iter().collect();
        sorted.sort();
        return Ok(WikiDeleteChunkKgRefsPreview {
            doc_rel_paths: sorted,
            removed_entity_ids: Vec::new(),
            removed_edge_ids: Vec::new(),
            retained_entity_ids: Vec::new(),
            removed_with_endpoint_relations: Vec::new(),
            lineage_available: false,
            healed: false,
            lineage_lost: false,
        });
    }

    if !should_apply {
        let maybe_preview = with_read_only_conn(&db_path, |conn| {
            compute_delete_preview_on_conn(conn, &target_docs, chapter_num)
        })?;
        return Ok(maybe_preview.unwrap_or_else(|| {
            let mut sorted: Vec<String> = target_docs.into_iter().collect();
            sorted.sort();
            WikiDeleteChunkKgRefsPreview {
                doc_rel_paths: sorted,
                removed_entity_ids: Vec::new(),
                removed_edge_ids: Vec::new(),
                retained_entity_ids: Vec::new(),
                removed_with_endpoint_relations: Vec::new(),
                lineage_available: false,
                healed: false,
                lineage_lost: false,
            }
        }));
    }

    let lock_key = wiki_fts_lock_key(&db_path);
    let write_lock = wiki_fts_write_lock(&db_path);
    let _write_guard = lock_recover(&write_lock);
    let (mut preview, heal_outcome) =
        run_with_self_heal_detailed(&db_path, "chunk_kg_refs_delete", |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .ctx("开启 chunk_kg_refs 删除事务失败")?;
            ensure_schema(&tx)?;
            let preview = compute_delete_preview_on_conn(&tx, &target_docs, chapter_num)?;
            if preview.lineage_available {
                for doc in &target_docs {
                    tx.execute(
                        "DELETE FROM chunk_kg_refs WHERE doc_rel_path = ?1",
                        params![doc],
                    )
                    .ctx("按 doc_rel_path 删除 chunk_kg_refs 失败")?;
                }
                if let Some(ch) = chapter_num {
                    tx.execute(
                        "DELETE FROM chunk_kg_refs WHERE chapter_num = ?1",
                        params![ch],
                    )
                    .ctx("按 chapter_num 删除 chunk_kg_refs 失败")?;
                }
            }
            tx.commit().ctx("提交 chunk_kg_refs 删除事务失败")?;
            Ok(preview)
        })?;
    preview.healed = heal_outcome.healed;
    preview.lineage_lost = heal_outcome.lineage_lost;
    if heal_outcome.healed {
        if let Err(err) = wiki_fts_rebuild_locked_default(project_path, &db_path, &lock_key) {
            log::warn!(
                "[wiki-fts] post-self-heal FTS rebuild after chunk_kg_refs delete failed: {err}"
            );
        }
    }
    if preview.lineage_available || heal_outcome.healed {
        bump_write_gen_and_evict(&lock_key);
    }
    Ok(preview)
}

fn wiki_query_scoped_kg_ids_sync(
    project_path: &str,
    max_chapter: Option<i64>,
    doc_paths: Option<Vec<String>>,
) -> Result<WikiScopedKgIdsResult, String> {
    let root = resolve_wiki_root(project_path)?;
    let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Read)?;
    let fail_closed = |msg: &str| WikiScopedKgIdsResult {
        entity_ids: Vec::new(),
        edge_ids: Vec::new(),
        matched_chunk_count: 0,
        lineage_available: false,
        warning: Some(msg.to_string()),
    };

    if !db_path.is_file() {
        return Ok(fail_closed(
            "wiki-fts 数据库尚未初始化，chunk_kg_refs 血缘不可用（按 Fail-Closed 策略拒绝静默全库回退）",
        ));
    }

    let normalized_docs: HashSet<String> = doc_paths
        .unwrap_or_default()
        .into_iter()
        .map(|p| normalize_rel_path(&p))
        .filter(|p| !p.is_empty())
        .collect();

    let maybe_result = with_read_only_conn(&db_path, |conn| {
        if !has_chunk_kg_refs_table(conn) {
            return Ok(fail_closed(
                "旧版只读库不含 chunk_kg_refs 血缘表（按 Fail-Closed 策略拒绝静默全库回退）",
            ));
        }

        let has_any_row: Option<i64> = conn
            .prepare_cached("SELECT 1 FROM chunk_kg_refs LIMIT 1")
            .and_then(|mut stmt| stmt.query_row([], |r| r.get(0)).optional())
            .ctx("检查 chunk_kg_refs 非空失败")?;
        if has_any_row.is_none() {
            return Ok(fail_closed(
                "chunk_kg_refs 血缘表为空，请先同步章节血缘（按 Fail-Closed 策略拒绝静默全库回退）",
            ));
        }

        let mut entity_ids = BTreeSet::new();
        let mut edge_ids = BTreeSet::new();
        let mut matched_chunks = HashSet::new();
        let mut record_row = |chunk_id: String, eid: Option<String>, ed_id: Option<String>| {
            matched_chunks.insert(chunk_id);
            if let Some(e) = eid {
                entity_ids.insert(e);
            }
            if let Some(ed) = ed_id {
                edge_ids.insert(ed);
            }
        };

        if !normalized_docs.is_empty() {
            let doc_list: Vec<&str> = normalized_docs.iter().map(String::as_str).collect();
            for chunk in doc_list.chunks(SQL_IN_CHUNK_SIZE) {
                let ph = sql_placeholders(chunk.len());
                let (sql, bind_vals): (String, Vec<SqlValue>) = if let Some(limit_ch) = max_chapter
                {
                    let mut vals = Vec::with_capacity(1 + chunk.len());
                    vals.push(SqlValue::Integer(limit_ch));
                    vals.extend(chunk.iter().map(|&d| SqlValue::Text(d.to_string())));
                    (format!("SELECT chunk_id, entity_id, edge_id FROM chunk_kg_refs WHERE chapter_num IS NOT NULL AND chapter_num <= ? AND doc_rel_path IN ({ph})"), vals)
                } else {
                    let vals = chunk
                        .iter()
                        .map(|&d| SqlValue::Text(d.to_string()))
                        .collect();
                    (format!("SELECT chunk_id, entity_id, edge_id FROM chunk_kg_refs WHERE doc_rel_path IN ({ph})"), vals)
                };
                let mut stmt = conn.prepare(&sql).ctx("查询局部子图 chunk_kg_refs 失败")?;
                let rows = stmt
                    .query_map(params_from_iter(bind_vals.iter()), |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    })
                    .ctx("读取局部子图 chunk_kg_refs 行失败")?;
                for row_res in rows {
                    let (chunk_id, eid, ed_id) = row_res.ctx("解析 chunk_kg_refs 行失败")?;
                    record_row(chunk_id, eid, ed_id);
                }
            }
        } else if let Some(limit_ch) = max_chapter {
            let mut stmt = conn
                .prepare_cached("SELECT chunk_id, entity_id, edge_id FROM chunk_kg_refs WHERE chapter_num IS NOT NULL AND chapter_num <= ?1")
                .ctx("按章节上限查询 chunk_kg_refs 失败")?;
            let rows = stmt
                .query_map(params![limit_ch], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                })
                .ctx("读取局部子图 chunk_kg_refs 行失败")?;
            for row_res in rows {
                let (chunk_id, eid, ed_id) = row_res.ctx("解析 chunk_kg_refs 行失败")?;
                record_row(chunk_id, eid, ed_id);
            }
        } else {
            let mut stmt = conn
                .prepare_cached("SELECT chunk_id, entity_id, edge_id FROM chunk_kg_refs")
                .ctx("查询局部子图 chunk_kg_refs 失败")?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                })
                .ctx("读取局部子图 chunk_kg_refs 行失败")?;
            for row_res in rows {
                let (chunk_id, eid, ed_id) = row_res.ctx("解析 chunk_kg_refs 行失败")?;
                record_row(chunk_id, eid, ed_id);
            }
        }

        Ok(WikiScopedKgIdsResult {
            entity_ids: entity_ids.into_iter().collect(),
            edge_ids: edge_ids.into_iter().collect(),
            matched_chunk_count: matched_chunks.len(),
            lineage_available: true,
            warning: None,
        })
    })?;

    Ok(maybe_result.unwrap_or_else(|| {
        fail_closed(
            "wiki-fts 索引未就绪，chunk_kg_refs 血缘不可用（按 Fail-Closed 策略拒绝静默全库回退）",
        )
    }))
}

#[tauri::command]
pub async fn wiki_upsert_chunk_kg_refs(
    project_path: String,
    doc_rel_paths_to_replace: Option<Vec<String>>,
    refs: Vec<ChunkKgRefInput>,
) -> Result<WikiUpsertChunkKgRefsResult, String> {
    crate::panic_guard::run_guarded_async("wiki_upsert_chunk_kg_refs", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("wiki_upsert_chunk_kg_refs", move || {
            wiki_upsert_chunk_kg_refs_sync(&project_path, doc_rel_paths_to_replace, refs)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn wiki_preview_delete_chunk_kg_refs(
    project_path: String,
    doc_rel_paths: Vec<String>,
    chapter_num: Option<i64>,
    apply_delete: Option<bool>,
) -> Result<WikiDeleteChunkKgRefsPreview, String> {
    crate::panic_guard::run_guarded_async("wiki_preview_delete_chunk_kg_refs", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("wiki_preview_delete_chunk_kg_refs", move || {
            wiki_preview_delete_chunk_kg_refs_sync(
                &project_path,
                doc_rel_paths,
                chapter_num,
                apply_delete,
            )
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn wiki_query_scoped_kg_ids(
    project_path: String,
    max_chapter: Option<i64>,
    doc_paths: Option<Vec<String>>,
) -> Result<WikiScopedKgIdsResult, String> {
    crate::panic_guard::run_guarded_async("wiki_query_scoped_kg_ids", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("wiki_query_scoped_kg_ids", move || {
            wiki_query_scoped_kg_ids_sync(&project_path, max_chapter, doc_paths)
        })
        .await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TestTempDir(PathBuf);

    impl TestTempDir {
        fn new() -> Self {
            let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "niko-buddy-wiki-fts-kg-refs-{}-{}",
                std::process::id(),
                seq
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp test dir");
            Self(path)
        }

        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn mk_ref(
        chunk_id: &str,
        doc: &str,
        chapter_num: Option<i64>,
        entity_id: Option<&str>,
        edge_id: Option<&str>,
    ) -> ChunkKgRefInput {
        ChunkKgRefInput {
            chunk_id: chunk_id.into(),
            doc_rel_path: doc.into(),
            chapter_num,
            entity_id: entity_id.map(Into::into),
            edge_id: edge_id.map(Into::into),
        }
    }

    fn setup_project() -> (TestTempDir, String) {
        let dir = TestTempDir::new();
        let _ = crate::fs_scope::grant_dir_subtree(dir.path());
        let wiki_dir = dir.path().join("wiki");
        fs::create_dir_all(wiki_dir.join("chapters")).expect("create chapters dir");
        fs::write(
            wiki_dir.join("chapters/chapter-001.md"),
            "# 第一章\n林风持有青冥剑。\n",
        )
        .expect("write ch1");
        let proj = dir.path().to_string_lossy().to_string();
        (dir, proj)
    }

    #[test]
    fn upsert_preview_delete_and_scoped_query_roundtrip() {
        let (_dir, proj) = setup_project();

        let upsert = wiki_upsert_chunk_kg_refs_sync(
            &proj,
            None,
            vec![
                mk_ref(
                    "ch1-c1",
                    "chapters/chapter-001.md",
                    Some(1),
                    Some("ent:linfeng"),
                    Some("edge:ch1-sword"),
                ),
                mk_ref(
                    "ch1-c2",
                    "chapters/chapter-001.md",
                    Some(1),
                    Some("ent:shared"),
                    None,
                ),
                mk_ref(
                    "ch2-c1",
                    "chapters/chapter-002.md",
                    Some(2),
                    Some("ent:shared"),
                    Some("edge:ch2-secret"),
                ),
                mk_ref(
                    "manual-c1",
                    "manual/relations.md",
                    None,
                    Some("ent:linfeng"),
                    Some("edge:manual-bond"),
                ),
            ],
        )
        .expect("upsert refs");
        assert_eq!(upsert.upserted, 4);
        assert_eq!(upsert.replaced_docs, 3);

        // 防剧透局部子图查询：max_chapter = 1 不得返回第 2 章与 chapter_num=None 的行
        let scoped = wiki_query_scoped_kg_ids_sync(&proj, Some(1), None).expect("scoped query");
        assert!(scoped.lineage_available);
        assert!(scoped.warning.is_none());
        assert_eq!(scoped.matched_chunk_count, 2);
        assert_eq!(scoped.entity_ids, vec!["ent:linfeng", "ent:shared"]);
        assert_eq!(scoped.edge_ids, vec!["edge:ch1-sword"]);

        // 删章预览 chapter-001：ent:linfeng 仅由 ch1 产生，挂在 manual/relations.md 上的手工边
        // 必须被捕获至 removed_with_endpoint_relations；而 ent:shared 因 ch2 仍引用而保留。
        let preview_ch1 = wiki_preview_delete_chunk_kg_refs_sync(
            &proj,
            vec!["chapters/chapter-001.md".into()],
            Some(1),
            Some(false),
        )
        .expect("preview ch1");
        assert!(preview_ch1.lineage_available);
        assert_eq!(preview_ch1.removed_entity_ids, vec!["ent:linfeng"]);
        assert_eq!(preview_ch1.retained_entity_ids, vec!["ent:shared"]);
        assert_eq!(preview_ch1.removed_edge_ids, vec!["edge:ch1-sword"]);
        assert_eq!(
            preview_ch1.removed_with_endpoint_relations,
            vec!["edge:manual-bond"]
        );

        // 删章预览 chapter-002：ent:shared 在 ch1 仍存在 → retained；edge:ch2-secret 独属 ch2 → removed
        let preview_ch2 = wiki_preview_delete_chunk_kg_refs_sync(
            &proj,
            vec!["chapters/chapter-002.md".into()],
            Some(2),
            Some(false),
        )
        .expect("preview ch2");
        assert!(preview_ch2.lineage_available);
        assert_eq!(preview_ch2.retained_entity_ids, vec!["ent:shared"]);
        assert!(preview_ch2.removed_entity_ids.is_empty());
        assert_eq!(preview_ch2.removed_edge_ids, vec!["edge:ch2-secret"]);
        assert!(preview_ch2.removed_with_endpoint_relations.is_empty());

        // 未入库的历史章/大纲（即使同库已有其他章血缘行）必须返回 lineage_available=false，绝不伪装为确认零实体
        let preview_untracked = wiki_preview_delete_chunk_kg_refs_sync(
            &proj,
            vec!["chapters/chapter-099.md".into()],
            Some(99),
            Some(false),
        )
        .expect("preview untracked ch99");
        assert!(!preview_untracked.lineage_available);
        assert!(preview_untracked.doc_rel_paths.is_empty());

        let applied = wiki_preview_delete_chunk_kg_refs_sync(
            &proj,
            vec!["chapters/chapter-002.md".into()],
            Some(2),
            Some(true),
        )
        .expect("apply delete ch2");
        assert_eq!(applied.removed_edge_ids, vec!["edge:ch2-secret"]);

        let scoped_after =
            wiki_query_scoped_kg_ids_sync(&proj, Some(2), None).expect("scoped after delete");
        assert!(!scoped_after
            .edge_ids
            .contains(&"edge:ch2-secret".to_string()));
    }

    #[test]
    fn legacy_db_without_chunk_kg_refs_stays_compatible_and_fails_closed() {
        let (dir, proj) = setup_project();
        let db_path = dir.path().join(".niko-buddy/wiki-fts.sqlite");
        fs::create_dir_all(db_path.parent().expect("parent")).expect("mkdir");
        {
            // 构造仅含 wiki_docs + wiki_docs_fts 两表的旧版数据库
            let conn = Connection::open(&db_path).expect("open legacy db");
            conn.execute_batch(
                "CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY, rel_path TEXT, virtual_path TEXT, title TEXT, content TEXT, updated_at INTEGER);
                 CREATE TABLE wiki_docs_tokens (rowid_id INTEGER PRIMARY KEY, title_tokens TEXT, content_tokens TEXT);
                 CREATE VIRTUAL TABLE wiki_docs_fts USING fts5(title_tokens, content_tokens);",
            )
            .expect("create legacy tables");
        }

        // 旧库读查询必须 Fail-Closed（lineage_available=false + warning），且不报错
        let scoped = wiki_query_scoped_kg_ids_sync(&proj, Some(5), None).expect("legacy scoped");
        assert!(!scoped.lineage_available);
        assert!(scoped.entity_ids.is_empty());
        assert!(scoped
            .warning
            .as_deref()
            .unwrap_or("")
            .contains("Fail-Closed"));

        let preview = wiki_preview_delete_chunk_kg_refs_sync(
            &proj,
            vec!["chapters/chapter-001.md".into()],
            Some(1),
            Some(false),
        )
        .expect("legacy preview");
        assert!(!preview.lineage_available);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn tauri_command_wrappers_and_edge_cases_cover_all_paths() {
        let _serial = crate::tauri_test_harness::global_test_serial_async().await;
        let (_dir, proj) = setup_project();

        // 1) 未初始化库时：命令包装器返回 Fail-Closed 且不报错
        let missing_scoped = wiki_query_scoped_kg_ids(proj.clone(), Some(3), None)
            .await
            .expect("missing db scoped");
        assert!(!missing_scoped.lineage_available);
        assert!(missing_scoped.warning.is_some());

        let missing_preview = wiki_preview_delete_chunk_kg_refs(
            proj.clone(),
            vec!["chapters/chapter-001.md".into()],
            Some(1),
            Some(false),
        )
        .await
        .expect("missing db preview");
        assert!(!missing_preview.lineage_available);
        assert_eq!(
            missing_preview.doc_rel_paths,
            vec!["chapters/chapter-001.md"]
        );

        // 2) 空目标删除预览与无效/空行写入早退
        let empty_preview =
            wiki_preview_delete_chunk_kg_refs(proj.clone(), vec!["  ".into()], None, Some(false))
                .await
                .expect("empty preview");
        assert!(!empty_preview.lineage_available);

        let empty_upsert = wiki_upsert_chunk_kg_refs(
            proj.clone(),
            None,
            vec![
                mk_ref(
                    "   ",
                    "chapters/chapter-001.md",
                    Some(1),
                    Some("ent:a"),
                    None,
                ),
                mk_ref("c1", "chapters/chapter-001.md", Some(1), Some("  "), None),
            ],
        )
        .await
        .expect("empty upsert");
        assert_eq!(empty_upsert.upserted, 0);
        assert_eq!(empty_upsert.replaced_docs, 0);

        // 3) 真实写入（含重复行去重、shared edge、manual: 前缀）+ 完整命令查询与删章
        let dup_row = mk_ref(
            "c1",
            "\\chapters\\chapter-001.md",
            Some(1),
            Some("ent:hero"),
            Some("edge:shared"),
        );
        let upserted = wiki_upsert_chunk_kg_refs(
            proj.clone(),
            Some(vec!["chapters/chapter-001.md".into()]),
            vec![
                dup_row.clone(),
                dup_row,
                mk_ref(
                    "c2",
                    "chapters/chapter-002.md",
                    Some(2),
                    Some("ent:ally"),
                    Some("edge:shared"),
                ),
                mk_ref(
                    "manual:m1",
                    "manual:bonds",
                    None,
                    Some("ent:hero"),
                    Some("edge:manual-hero"),
                ),
            ],
        )
        .await
        .expect("upsert via command");
        assert_eq!(upserted.upserted, 3);

        // doc_paths 精确过滤 + max_chapter=None
        let filtered = wiki_query_scoped_kg_ids(
            proj.clone(),
            None,
            Some(vec!["chapters/chapter-002.md".into()]),
        )
        .await
        .expect("doc_paths filtered");
        assert!(filtered.lineage_available);
        assert_eq!(filtered.entity_ids, vec!["ent:ally"]);
        assert_eq!(filtered.edge_ids, vec!["edge:shared"]);

        // 删 ch1：edge:shared 因 ch2 存活而保留；manual:m1 因 ent:hero 删除进入 collateral
        let del_ch1 = wiki_preview_delete_chunk_kg_refs(
            proj.clone(),
            vec!["chapters/chapter-001.md".into()],
            Some(1),
            Some(true),
        )
        .await
        .expect("delete ch1");
        assert!(del_ch1.lineage_available);
        assert_eq!(del_ch1.removed_entity_ids, vec!["ent:hero"]);
        assert!(del_ch1.removed_edge_ids.is_empty());
        assert_eq!(
            del_ch1.removed_with_endpoint_relations,
            vec!["edge:manual-hero"]
        );

        // 清空剩余行后，表存在但总行数为 0 -> Fail-Closed
        let _ = wiki_preview_delete_chunk_kg_refs(
            proj.clone(),
            vec!["chapters/chapter-002.md".into(), "manual:bonds".into()],
            None,
            Some(true),
        )
        .await
        .expect("clear all");
        let empty_table_scoped = wiki_query_scoped_kg_ids(proj.clone(), None, None)
            .await
            .expect("empty table scoped");
        assert!(!empty_table_scoped.lineage_available);
        assert!(empty_table_scoped
            .warning
            .as_deref()
            .unwrap_or("")
            .contains("为空"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn covers_dto_derives_edge_branches_corrupt_db_and_app_lock() {
        let _serial = crate::tauri_test_harness::global_test_serial_async().await;
        let (dir, proj) = setup_project();

        // 1) DTO Debug/Clone/Serialize/Deserialize derives
        let input_dto = ChunkKgRefInput {
            chunk_id: "c-dbg".into(),
            doc_rel_path: "chapters/chapter-001.md".into(),
            chapter_num: Some(1),
            entity_id: Some("ent:a".into()),
            edge_id: None,
        };
        let input_clone = input_dto.clone();
        assert!(format!("{input_clone:?}").contains("c-dbg"));
        let de_full: ChunkKgRefInput = serde_json::from_value(serde_json::json!({
            "chunkId": "c-de",
            "docRelPath": "chapters/ch-1.md",
            "chapterNum": 1,
            "entityId": "ent:de",
            "edgeId": "edge:de"
        }))
        .expect("deserialize full ChunkKgRefInput");
        assert_eq!(de_full.chunk_id, "c-de");
        let de_min: ChunkKgRefInput = serde_json::from_value(serde_json::json!({
            "chunkId": "c-min",
            "docRelPath": "chapters/ch-2.md"
        }))
        .expect("deserialize minimal ChunkKgRefInput");
        assert!(de_min.chapter_num.is_none());
        assert!(serde_json::from_value::<ChunkKgRefInput>(serde_json::json!({})).is_err());

        // 2) Replace-only upsert (empty refs) + blank doc_rel_path skip + edge-only row + manual chunk prefix
        let replace_only = wiki_upsert_chunk_kg_refs_sync(
            &proj,
            Some(vec!["chapters/chapter-001.md".into(), "  ".into()]),
            vec![],
        )
        .expect("replace-only upsert");
        assert_eq!(replace_only.upserted, 0);
        assert_eq!(replace_only.replaced_docs, 1);
        assert!(format!("{:?}", replace_only.clone()).contains("replaced_docs"));
        assert_eq!(
            serde_json::to_value(&replace_only).expect("serialize upsert result")["replacedDocs"],
            1
        );

        let mixed = wiki_upsert_chunk_kg_refs_sync(
            &proj,
            None,
            vec![
                mk_ref("skip-blank-doc", "   ", Some(1), Some("ent:ignored"), None),
                mk_ref(
                    "ch1-edge-only",
                    "chapters/chapter-001.md",
                    Some(1),
                    None,
                    Some("edge:only"),
                ),
                mk_ref(
                    "ch1-ent",
                    "chapters/chapter-001.md",
                    Some(1),
                    Some("ent:e1"),
                    None,
                ),
                mk_ref(
                    "ch2-keep",
                    "chapters/chapter-002.md",
                    Some(2),
                    Some("ent:keep"),
                    None,
                ),
                mk_ref(
                    "manual:chunk-only-prefix",
                    "notes/custom.md",
                    None,
                    Some("ent:e1"),
                    Some("edge:m-chunk"),
                ),
                mk_ref(
                    "m-no-edge",
                    "manual/incomplete.md",
                    None,
                    Some("ent:e1"),
                    None,
                ),
                mk_ref(
                    "m-keep",
                    "manual/surviving.md",
                    None,
                    Some("ent:keep"),
                    Some("edge:m-keep"),
                ),
            ],
        )
        .expect("mixed upsert");
        assert_eq!(mixed.upserted, 6);

        // apply_delete: None defaults to false; captures manual: chunk-only prefix collateral
        let preview_none = wiki_preview_delete_chunk_kg_refs_sync(
            &proj,
            vec!["chapters/chapter-001.md".into()],
            None,
            None,
        )
        .expect("preview apply_delete=None");
        assert!(preview_none.lineage_available);
        assert_eq!(preview_none.removed_entity_ids, vec!["ent:e1"]);
        assert_eq!(preview_none.removed_edge_ids, vec!["edge:only"]);
        assert_eq!(
            preview_none.removed_with_endpoint_relations,
            vec!["edge:m-chunk"]
        );
        assert!(format!("{:?}", preview_none.clone()).contains("lineage_available"));
        assert_eq!(
            serde_json::to_value(&preview_none).expect("serialize delete preview")
                ["lineageAvailable"],
            true
        );

        // apply_delete: Some(true) when target is untracked (lineage_available == false)
        let untracked_apply = wiki_preview_delete_chunk_kg_refs_sync(
            &proj,
            vec!["chapters/chapter-099.md".into()],
            Some(99),
            Some(true),
        )
        .expect("untracked apply");
        assert!(!untracked_apply.lineage_available);

        // doc_paths with blank entries normalizes to empty; non-matching doc_paths filters out all
        let blank_docs_scoped = wiki_query_scoped_kg_ids_sync(&proj, None, Some(vec!["  ".into()]))
            .expect("blank doc_paths");
        assert!(blank_docs_scoped.lineage_available);
        assert!(blank_docs_scoped
            .edge_ids
            .contains(&"edge:only".to_string()));
        assert!(format!("{:?}", blank_docs_scoped.clone()).contains("matched_chunk_count"));
        assert_eq!(
            serde_json::to_value(&blank_docs_scoped).expect("serialize scoped kg result")
                ["lineageAvailable"],
            true
        );

        let unmatched_scoped = wiki_query_scoped_kg_ids_sync(
            &proj,
            None,
            Some(vec!["chapters/nonexistent.md".into()]),
        )
        .expect("unmatched doc_paths");
        assert!(unmatched_scoped.lineage_available);
        assert_eq!(unmatched_scoped.matched_chunk_count, 0);

        // 3) Legacy DB without chunk_kg_refs with apply_delete: Some(true)
        let (legacy_dir, legacy_proj) = setup_project();
        let legacy_db = legacy_dir.path().join(".niko-buddy/wiki-fts.sqlite");
        fs::create_dir_all(legacy_db.parent().expect("parent")).expect("mkdir");
        {
            let conn = Connection::open(&legacy_db).expect("open legacy");
            conn.execute_batch(
                "CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY, rel_path TEXT, virtual_path TEXT, title TEXT, content TEXT, updated_at INTEGER);",
            )
            .expect("create legacy table");
        }
        let legacy_apply = wiki_preview_delete_chunk_kg_refs_sync(
            &legacy_proj,
            vec!["chapters/chapter-001.md".into()],
            Some(1),
            Some(true),
        )
        .expect("legacy apply delete");
        assert!(!legacy_apply.lineage_available);

        // 4) Invalid project path & corrupt SQLite DB errors
        assert!(wiki_upsert_chunk_kg_refs_sync("", None, vec![]).is_err());
        assert!(
            wiki_preview_delete_chunk_kg_refs_sync("", vec!["a.md".into()], None, None).is_err()
        );
        assert!(wiki_query_scoped_kg_ids_sync("", None, None).is_err());

        let db_path = dir.path().join(".niko-buddy/wiki-fts.sqlite");
        let lock_key = wiki_fts_lock_key(&db_path);
        bump_write_gen_and_evict(&lock_key);
        fs::write(&db_path, b"not a valid sqlite database file").expect("corrupt db");
        let corrupt_preview = wiki_preview_delete_chunk_kg_refs_sync(
            &proj,
            vec!["chapters/chapter-001.md".into()],
            Some(1),
            Some(false),
        );
        assert!(
            corrupt_preview.is_err() || !corrupt_preview.unwrap().lineage_available,
            "corrupt db read-only preview must either error or fail-closed"
        );
        let corrupt_scoped = wiki_query_scoped_kg_ids_sync(&proj, Some(1), None);
        assert!(
            corrupt_scoped.is_err() || !corrupt_scoped.unwrap().lineage_available,
            "corrupt db read-only scoped query must either error or fail-closed"
        );
        // RS-06: write paths quarantine corrupt SQLite DB and self-heal instead of staying broken.
        assert!(wiki_upsert_chunk_kg_refs_sync(
            &proj,
            Some(vec!["chapters/chapter-001.md".into()]),
            vec![],
        )
        .is_ok());
        bump_write_gen_and_evict(&lock_key);
        fs::write(&db_path, b"not a valid sqlite database file").expect("corrupt db again");
        let healed_apply = wiki_preview_delete_chunk_kg_refs_sync(
            &proj,
            vec!["chapters/chapter-001.md".into()],
            Some(1),
            Some(true),
        )
        .expect("apply_delete write path should self-heal corrupt sqlite");
        assert!(!healed_apply.lineage_available);
        assert!(healed_apply.removed_entity_ids.is_empty());
        assert!(healed_apply.removed_edge_ids.is_empty());

        // 5) Locked app rejects all 3 Tauri commands
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        assert!(wiki_upsert_chunk_kg_refs(proj.clone(), None, vec![])
            .await
            .unwrap_err()
            .contains("[app_lock]"));
        assert!(
            wiki_preview_delete_chunk_kg_refs(proj.clone(), vec!["a.md".into()], None, None)
                .await
                .unwrap_err()
                .contains("[app_lock]")
        );
        assert!(wiki_query_scoped_kg_ids(proj, None, None)
            .await
            .unwrap_err()
            .contains("[app_lock]"));
    }

    #[test]
    fn tauri_commands_dispatch_via_mock_ipc_for_valid_and_invalid_payloads() {
        use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

        let _serial = global_test_serial();
        let (_dir, proj) = setup_project();
        let (_app, win) = build_mock_app(|b| {
            b.invoke_handler(tauri::generate_handler![
                wiki_upsert_chunk_kg_refs,
                wiki_preview_delete_chunk_kg_refs,
                wiki_query_scoped_kg_ids,
            ])
        });

        let upserted = invoke_ipc_json(
            &win,
            "wiki_upsert_chunk_kg_refs",
            serde_json::json!({
                "projectPath": proj,
                "docRelPathsToReplace": ["chapters/chapter-001.md"],
                "refs": [{
                    "chunkId": "ipc-c1",
                    "docRelPath": "chapters/chapter-001.md",
                    "chapterNum": 1,
                    "entityId": "ent:ipc-hero",
                    "edgeId": "edge:ipc-bond"
                }]
            }),
        )
        .expect("ipc upsert");
        assert_eq!(upserted["upserted"], 1);
        assert_eq!(upserted["replacedDocs"], 1);

        let scoped = invoke_ipc_json(
            &win,
            "wiki_query_scoped_kg_ids",
            serde_json::json!({
                "projectPath": proj,
                "maxChapter": 1,
                "docPaths": ["chapters/chapter-001.md"]
            }),
        )
        .expect("ipc scoped");
        assert_eq!(scoped["lineageAvailable"], true);
        assert_eq!(scoped["entityIds"], serde_json::json!(["ent:ipc-hero"]));

        let preview = invoke_ipc_json(
            &win,
            "wiki_preview_delete_chunk_kg_refs",
            serde_json::json!({
                "projectPath": proj,
                "docRelPaths": ["chapters/chapter-001.md"],
                "chapterNum": 1,
                "applyDelete": true
            }),
        )
        .expect("ipc preview delete");
        assert_eq!(preview["lineageAvailable"], true);
        assert_eq!(
            preview["removedEntityIds"],
            serde_json::json!(["ent:ipc-hero"])
        );

        // Cover Tauri command serde error arms for each parameter of all 3 commands.
        for (cmd, payload) in [
            ("wiki_upsert_chunk_kg_refs", serde_json::json!({})),
            (
                "wiki_upsert_chunk_kg_refs",
                serde_json::json!({"projectPath": proj, "docRelPathsToReplace": 123, "refs": []}),
            ),
            (
                "wiki_upsert_chunk_kg_refs",
                serde_json::json!({"projectPath": proj, "refs": "bad"}),
            ),
            ("wiki_preview_delete_chunk_kg_refs", serde_json::json!({})),
            (
                "wiki_preview_delete_chunk_kg_refs",
                serde_json::json!({"projectPath": proj, "docRelPaths": "bad"}),
            ),
            (
                "wiki_preview_delete_chunk_kg_refs",
                serde_json::json!({"projectPath": proj, "docRelPaths": [], "chapterNum": "bad"}),
            ),
            (
                "wiki_preview_delete_chunk_kg_refs",
                serde_json::json!({"projectPath": proj, "docRelPaths": [], "applyDelete": "bad"}),
            ),
            ("wiki_query_scoped_kg_ids", serde_json::json!({})),
            (
                "wiki_query_scoped_kg_ids",
                serde_json::json!({"projectPath": proj, "maxChapter": "bad"}),
            ),
            (
                "wiki_query_scoped_kg_ids",
                serde_json::json!({"projectPath": proj, "docPaths": "bad"}),
            ),
        ] {
            assert!(invoke_ipc_json(&win, cmd, payload).is_err(), "{cmd}");
        }
    }

    #[test]
    fn chunk_kg_refs_upsert_self_heals_corrupt_sqlite_db() {
        let dir = std::env::temp_dir().join(format!(
            "niko-kg-refs-corrupt-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(dir.join(".niko-buddy")).expect("mkdir .niko-buddy");
        std::fs::create_dir_all(dir.join("wiki").join("chapters")).expect("mkdir wiki/chapters");
        std::fs::write(
            dir.join("wiki").join("chapters").join("ch1.md"),
            "# 第一章\n\n主角启动了玄渊灵脉自愈验证装置。\n",
        )
        .expect("write wiki markdown");
        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(&dir).expect("grant");
        let db_path = dir.join(".niko-buddy").join("wiki-fts.sqlite");
        std::fs::write(&db_path, b"not-a-valid-sqlite-header-payload").expect("write corrupt");

        let res = wiki_upsert_chunk_kg_refs_sync(
            &dir.to_string_lossy(),
            None,
            vec![mk_ref(
                "c-heal-1",
                "chapters/ch1.md",
                Some(1),
                Some("ent-1"),
                None,
            )],
        )
        .expect("upsert must self-heal corrupt sqlite");
        assert_eq!(res.upserted, 1);
        assert!(res.healed, "self-heal flag must be reported");

        let conn = Connection::open(&db_path).expect("open healed sqlite");
        let fts_docs: i64 = conn
            .query_row("SELECT COUNT(*) FROM wiki_docs", [], |r| r.get(0))
            .expect("count wiki_docs");
        assert_eq!(
            fts_docs, 1,
            "wiki_docs FTS index must be automatically rebuilt after self-heal"
        );
        let kg_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM chunk_kg_refs", [], |r| r.get(0))
            .expect("count chunk_kg_refs");
        assert_eq!(
            kg_rows, 1,
            "chunk_kg_refs rows must survive post-self-heal FTS rebuild"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn w2d_delete_cleans_orphan_kg_refs_while_upsert_preserves_and_combined_filter_works() {
        let (dir, proj) = setup_project();
        let ch2_path = dir.path().join("wiki/chapters/chapter-002.md");
        fs::write(&ch2_path, "# 第二章\n沈清霜登场。\n").expect("write ch2");
        let ch1_path = dir.path().join("wiki/chapters/chapter-001.md");

        crate::commands::wiki_fts::wiki_fts_upsert_for_wal(&proj, &ch1_path.to_string_lossy())
            .expect("fts ch1");
        crate::commands::wiki_fts::wiki_fts_upsert_for_wal(&proj, &ch2_path.to_string_lossy())
            .expect("fts ch2");
        wiki_upsert_chunk_kg_refs_sync(
            &proj,
            None,
            vec![
                mk_ref(
                    "c1",
                    "chapters/chapter-001.md",
                    Some(1),
                    Some("ent:ch1"),
                    None,
                ),
                mk_ref(
                    "c2",
                    "chapters/chapter-002.md",
                    Some(2),
                    Some("ent:ch2"),
                    None,
                ),
            ],
        )
        .expect("upsert kg refs");

        // 1) max_chapter + doc_paths 组合索引 WHERE 过滤
        let combo = wiki_query_scoped_kg_ids_sync(
            &proj,
            Some(1),
            Some(vec![
                "chapters/chapter-001.md".into(),
                "chapters/chapter-002.md".into(),
            ]),
        )
        .expect("combo query");
        assert_eq!(combo.entity_ids, vec!["ent:ch1"]);

        // 2) 重新 upsert ch1 不得误删 chunk_kg_refs（delete_doc_in_tx 共享路径安全）
        crate::commands::wiki_fts::wiki_fts_upsert_for_wal(&proj, &ch1_path.to_string_lossy())
            .expect("re-upsert ch1");
        let after_upsert = wiki_query_scoped_kg_ids_sync(&proj, None, None).expect("after upsert");
        assert_eq!(after_upsert.entity_ids, vec!["ent:ch1", "ent:ch2"]);

        // 3) 显式删除 ch1 必须同步清理 ch1 的孤儿 chunk_kg_refs，同时保留 ch2
        crate::commands::wiki_fts::wiki_fts_delete_for_wal(&proj, &ch1_path.to_string_lossy())
            .expect("delete ch1");
        let after_delete = wiki_query_scoped_kg_ids_sync(&proj, None, None).expect("after delete");
        assert_eq!(after_delete.entity_ids, vec!["ent:ch2"]);
    }
}
