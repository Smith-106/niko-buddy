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
    let cleaned = raw.trim().replace('\\', "/");
    let trimmed = cleaned.trim_start_matches('/');
    // #201.5: 统一剥离 `wiki/` 与 `QM/` 前缀，确保 QM/ 书库按路径预览/删除血缘与写入口径一致。
    let stripped = trimmed
        .strip_prefix("wiki/")
        .or_else(|| trimmed.strip_prefix("WIKI/"))
        .or_else(|| trimmed.strip_prefix("QM/"))
        .or_else(|| trimmed.strip_prefix("qm/"))
        .unwrap_or(trimmed);
    stripped.trim_start_matches('/').to_string()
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
                        "INSERT OR REPLACE INTO chunk_kg_refs(chunk_id, doc_rel_path, chapter_num, entity_id, edge_id, updated_at)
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

        // #127.2 防剧透策略：显式指定 `max_chapter` 时 SQL 下推 `chapter_num IS NOT NULL AND chapter_num <= ?`，
        // 严格拦截无章号手工行（`chapter_num IS NULL`）避免剧透泄漏；仅 `max_chapter == None` 时包含手工行。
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
#[path = "wiki_fts_kg_refs_tests.rs"]
mod tests;
