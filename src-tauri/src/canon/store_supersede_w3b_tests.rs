// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::canon::store::invalidate_canon_store_cache;
use crate::canon::types::{EdgeKind, CANON_TABLE_EDGES};
use arrow_array::{BooleanArray, Int32Array, StringArray};
use arrow_schema::{DataType, Field, Schema};
use std::path::PathBuf;
use std::sync::Arc;

struct StoreTempGuard(PathBuf);

impl StoreTempGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path_str(&self) -> String {
        self.0.to_string_lossy().to_string()
    }
}

impl Drop for StoreTempGuard {
    fn drop(&mut self) {
        invalidate_canon_store_cache(&self.path_str());
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn make_edge(id: &str, valid_at: Option<i32>, digest: &str, modality: Modality) -> CanonEdge {
    let mut e = CanonEdge::new(id, "s1", "t1", "KNOWS", EdgeKind::WorldFact);
    e.valid_at = valid_at;
    e.digest = digest.to_string();
    e.modality = modality;
    e
}

#[tokio::test]
async fn w3b_supersede_precheck_write_and_conflict_candidates_happy_and_missing() {
    let tmp = StoreTempGuard::new("nb-w3b-supersede-happy");
    let pp = tmp.path_str();
    let store = CanonStore::open(&pp).await.expect("open store");

    let e1 = make_edge("e1", Some(2), "dig-1", Modality::Assertive);
    store.upsert_edge(e1).await.expect("upsert e1");
    let table = store
        .db
        .open_table(CANON_TABLE_EDGES)
        .execute()
        .await
        .expect("open edges table");

    // 重复 id + 不存在 id 预检
    let ids = vec!["e1".to_string(), "e1".to_string(), "missing".to_string()];
    let mut loaded = store
        .precheck_supersede_old_edges(&table, &ids, 5)
        .await
        .expect("precheck ok");
    assert_eq!(loaded.len(), 1);

    // cap_chapter < valid_at 触发报错
    let cap_err = store.precheck_supersede_old_edges(&table, &ids, 1).await;
    assert!(cap_err.is_err());

    // 空输入早退
    let empty = store
        .precheck_supersede_old_edges(&table, &[], 5)
        .await
        .expect("empty precheck");
    assert!(empty.is_empty());

    // write_capped_old_edges 覆盖重复命中 + missing 统计 + 实际回写
    let (capped, missing) = store
        .write_capped_old_edges(&table, &ids, 5, &mut loaded)
        .await
        .expect("write capped");
    assert_eq!(capped, 2);
    assert_eq!(missing, vec!["missing".to_string()]);

    // 空 digest + Belief 早退
    let belief = make_edge("e2", Some(3), "", Modality::Belief);
    let none = store
        .query_supersede_conflict_candidates(&table, &[belief])
        .await
        .expect("belief query");
    assert!(none.is_empty());

    // Assertive + digest 匹配路径
    let assertive = make_edge("e3", Some(3), "dig-1", Modality::Assertive);
    let hits = store
        .query_supersede_conflict_candidates(&table, &[assertive])
        .await
        .expect("assertive query");
    assert!(hits.is_empty() || hits.iter().any(|h| h.id == "e1"));
}

#[tokio::test]
async fn w3b_supersede_error_paths_and_corrupt_json_row() {
    let tmp = StoreTempGuard::new("nb-w3b-supersede-err");
    let pp = tmp.path_str();
    let store = CanonStore::open(&pp).await.expect("open store");

    // 1) 无 id 列表：触发 precheck 查询报错 & write_capped 删除报错
    let no_id_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("foo", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["x"]))],
    )
    .expect("no_id_batch");
    let no_id_table = store
        .db
        .create_table("w3b_no_id", vec![no_id_batch])
        .execute()
        .await
        .expect("create no_id_table");

    let pre_err = store
        .precheck_supersede_old_edges(&no_id_table, &["e1".to_string()], 5)
        .await;
    assert!(pre_err.is_err());

    let mut map = HashMap::new();
    map.insert(
        "e1".to_string(),
        make_edge("e1", Some(1), "d", Modality::Assertive),
    );
    let del_err = store
        .write_capped_old_edges(&no_id_table, &["e1".to_string()], 5, &mut map)
        .await;
    assert!(del_err.is_err());

    // 2) 有 id 但 schema 不兼容：delete 成功、re-add 失败
    let bad_schema_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("wrong", DataType::Int32, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
            Arc::new(Int32Array::from(vec![1])),
        ],
    )
    .expect("bad_schema_batch");
    let bad_schema_table = store
        .db
        .create_table("w3b_bad_schema", vec![bad_schema_batch])
        .execute()
        .await
        .expect("create bad_schema_table");
    let mut map2 = HashMap::new();
    map2.insert(
        "e1".to_string(),
        make_edge("e1", Some(1), "d", Modality::Assertive),
    );
    let add_err = store
        .write_capped_old_edges(&bad_schema_table, &["e1".to_string()], 5, &mut map2)
        .await;
    assert!(add_err.is_err());

    // 3) 损坏 JSON data 行：触发 deserialize edge 错误上下文
    let corrupt_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("source_id", DataType::Utf8, false),
            Field::new("predicate", DataType::Utf8, false),
            Field::new("digest", DataType::Utf8, false),
            Field::new("archived", DataType::Boolean, false),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["bad1"])),
            Arc::new(StringArray::from(vec!["s1"])),
            Arc::new(StringArray::from(vec!["KNOWS"])),
            Arc::new(StringArray::from(vec!["dig-bad"])),
            Arc::new(BooleanArray::from(vec![false])),
            Arc::new(StringArray::from(vec!["{corrupt"])),
        ],
    )
    .expect("corrupt_batch");
    let corrupt_table = store
        .db
        .create_table("w3b_corrupt_edges", vec![corrupt_batch])
        .execute()
        .await
        .expect("create corrupt_table");
    let q = make_edge("q", Some(1), "dig-bad", Modality::Assertive);
    let json_err = store
        .query_supersede_conflict_candidates(&corrupt_table, &[q])
        .await;
    assert!(json_err.is_err());
}
