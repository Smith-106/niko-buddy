// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::canon::types::EdgeKind;

#[test]
fn cache_invalidate_evicts_oldest_epoch_and_tracks_watermark() {
    let mut cache = CanonStoreCache::new();
    assert!(cache.get("missing").is_none());

    for i in 0..=MAX_CANON_STORE_INVALIDATION_EPOCHS {
        cache.invalidate(&format!("k{i}"), i as u64 + 1);
    }

    assert_eq!(
        cache.invalidated_epochs.len(),
        MAX_CANON_STORE_INVALIDATION_EPOCHS
    );
    assert_eq!(cache.min_untracked_epoch, 1);
    assert!(cache.was_invalidated_since("k0", 0, 1000));
    assert!(!cache.was_invalidated_since("k0", 1, 1000));
    assert!(!cache.was_invalidated_since("k0", 10, 10));
    assert!(cache.was_invalidated_since(
        &format!("k{MAX_CANON_STORE_INVALIDATION_EPOCHS}"),
        1,
        1000
    ));
}

#[test]
fn build_edge_sql_filter_covers_all_clauses_and_helpers() {
    let default_filter = CanonEdgeFilter::default();
    assert!(!has_empty_edge_filter(&default_filter));
    assert!(!has_rust_only_edge_filters(&default_filter));

    assert!(has_empty_edge_filter(&CanonEdgeFilter {
        edge_kinds: Some(vec![]),
        ..Default::default()
    }));
    assert!(has_rust_only_edge_filters(&CanonEdgeFilter {
        known_by: Some("hero".into()),
        ..Default::default()
    }));

    let filter = CanonEdgeFilter {
        archived: Some(true),
        edge_kinds: Some(vec![EdgeKind::WorldFact, EdgeKind::Arc]),
        predicates: Some(vec!["p1".into()]),
        entity_ids: Some(vec!["e1".into()]),
        valid_at_chapter: Some(3),
        include_invalidated: Some(false),
        digest: Some(vec!["d1".into()]),
        as_of_txn_time: Some(100),
        include_txn_retracted: Some(false),
        ..Default::default()
    };
    let sql = build_edge_sql_filter(&filter, true);
    assert!(sql.contains("archived = true"), "{sql}");
    assert!(sql.contains("edge_kind IN ('world_fact', 'arc')"), "{sql}");
    assert!(sql.contains("predicate IN ('p1')"), "{sql}");
    assert!(
        sql.contains("(source_id IN ('e1') OR target_id IN ('e1'))"),
        "{sql}"
    );
    assert!(sql.contains("invalid_at > 3"), "{sql}");
    assert!(sql.contains("digest IN ('d1')"), "{sql}");
    assert!(sql.contains("created_at <= 100"), "{sql}");
    assert!(sql.contains("expired_at > 100"), "{sql}");

    let sql2 = build_edge_sql_filter(
        &CanonEdgeFilter {
            valid_at_chapter: Some(5),
            include_invalidated: Some(true),
            ..Default::default()
        },
        true,
    );
    assert!(
        sql2.contains("(valid_at IS NULL OR valid_at <= 5)"),
        "{sql2}"
    );
    assert!(sql2.contains("expired_at IS NULL"), "{sql2}");
}
