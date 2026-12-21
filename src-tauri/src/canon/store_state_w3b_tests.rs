// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::canon::types::{ArcStage, BeatHit, ClosureState, EdgeKind};
use serde_json::json;

#[test]
fn w3b_paths_sql_escape_and_fts_text_builders() {
    assert_eq!(
        db_path("C:\\novel\\book"),
        "C:/novel/book/.niko-buddy/lancedb"
    );
    assert_eq!(sql_str("a'b"), "'a''b'");

    let mut ent = CanonEntity::new("ent-1", "character", "林渊", 1);
    ent.wish = vec!["复仇".into(), "   ".into()];
    ent.motive = vec!["守望".into()];
    ent.wma_action = vec!["拔剑".into()];
    ent.mckee_ghost = Some("旧伤".into());
    ent.mckee_conscious_desire = Some("登顶".into());
    ent.mckee_unconscious_need = Some("放下".into());
    ent.mckee_empathy_core = Some("护短".into());
    ent.arc_stage = Some(ArcStage::GhostExposed);
    ent.arc_fundamentals = Some(json!({
        "id": "SECRET_ID",
        "digest": "SECRET_DIGEST",
        "known_by": ["SECRET_POV"],
        "embedding_model": "SECRET_MODEL",
        "embedding_version": "SECRET_VER",
        "trait": ["坚毅", "  ", 42]
    }));
    ent.significant_details = vec!["黑曜戒".into()];
    ent.visible_actions = vec![json!({"act": "静坐"})];
    ent.craft_meta = Some(json!({"note": "弧光转折"}));

    let ent_fts = entity_fts_text(&ent);
    assert!(ent_fts.contains("林渊"));
    assert!(ent_fts.contains("黑曜"));
    assert!(ent_fts.contains("坚毅"));
    assert!(!ent_fts.contains("secret"));

    let mut edge = CanonEdge::new("ed-1", "ent-1", "ent-2", "ALLY", EdgeKind::WorldFact);
    edge.beat_label = Some("catalyst".into());
    edge.hook_type = Some("cliffhanger".into());
    edge.known_by = vec!["POV_SECRET".into()];
    let edge_fts = edge_fts_text(&edge);
    assert!(edge_fts.contains("catalyst"));
    assert!(edge_fts.contains("cliffhanger"));
    assert!(!edge_fts.contains("pov_secret"));

    let mut ep = CanonEpisode::new("ep-1", 3, "ent-1", "dg-secret");
    ep.summary = "寒夜突围".into();
    ep.hook_type = Some("reversal".into());
    ep.beat_hits = vec![BeatHit {
        beat_type: "midpoint".into(),
        intensity: 0.9,
        position_ratio: 0.5,
        arc_id: "arc-1".into(),
        closure_state: ClosureState::Closed,
    }];
    ep.craft_meta = Some(json!({"tone": "凌厉"}));
    let ep_fts = episode_fts_text(&ep);
    assert!(ep_fts.contains("寒夜"));
    assert!(ep_fts.contains("midpoint"));
    assert!(ep_fts.contains("reversal"));
    assert!(!ep_fts.contains("dg"));
}

#[test]
fn w3b_batches_readers_edge_chunks_and_event_id() {
    let ent = CanonEntity::new("e1", "character", "甲", 1);
    assert_eq!(entities_batch(&ent).unwrap().num_rows(), 1);

    let mut edge1 = CanonEdge::new("g1", "e1", "e2", "LIKES", EdgeKind::WorldFact);
    edge1.valid_at = Some(1);
    let mut edge1_dup = edge1.clone();
    edge1_dup.predicate = "TRUSTS".into();
    let chunks = prepare_edge_upsert_chunks(&[edge1.clone(), edge1_dup], 1234, 0).unwrap();
    assert_eq!(chunks.len(), 1);
    assert_eq!(chunks[0].0, "id IN ('g1')");
    let read_back = read_edges(std::slice::from_ref(&chunks[0].1)).unwrap();
    assert_eq!(read_back.len(), 1);
    assert_eq!(read_back[0].predicate, "TRUSTS");
    assert_eq!(read_back[0].created_at, Some(1234));

    let mut bad_edge = CanonEdge::new("bad", "e1", "e2", "P", EdgeKind::WorldFact);
    bad_edge.valid_at = Some(5);
    bad_edge.invalid_at = Some(2);
    assert!(prepare_edge_upsert_chunks(&[bad_edge], 10, 10)
        .unwrap_err()
        .contains("invalid edge temporal bounds"));

    let ep = CanonEpisode::new("ep1", 2, "e1", "d1");
    let ep_batch = episodes_batch(&ep).unwrap();
    assert_eq!(read_episodes(&[ep_batch]).unwrap().len(), 1);
    assert_eq!(meta_batch("k", "v").unwrap().num_rows(), 1);
    assert_eq!(edges_batch(&edge1).unwrap().num_rows(), 1);

    let ev = CanonEvent {
        event_id: "evt-1".into(),
        event_type: "supersede".into(),
        caused_by: Some("ch2".into()),
        revision: Some(7),
        old_edge_ids: vec!["g0".into()],
        cap_chapter: Some(2),
        new_edge_ids: vec!["g1".into()],
        occurred_at: "2026-12-21T00:00:00Z".into(),
        data: "{}".into(),
    };
    let ev_batch = events_batch(&ev).unwrap();
    assert_eq!(read_events(&[ev_batch]).unwrap().len(), 1);
    assert_eq!(fnv1a_64(b"abc"), fnv1a_64(b"abc"));
    let ev_id = derive_event_id("ProjA", 7, &ev);
    assert!(ev_id.starts_with("evt:"));
    assert_eq!(ev_id, derive_event_id("ProjA", 7, &ev));

    // read_data_column errors & NULL handling + corrupt JSON propagation
    let no_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("x", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["a"]))],
    )
    .unwrap();
    assert!(read_data_column(&no_data)
        .unwrap_err()
        .contains("missing data column"));

    let int_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "data",
            DataType::Int32,
            false,
        )])),
        vec![Arc::new(Int32Array::from(vec![1]))],
    )
    .unwrap();
    assert!(read_data_column(&int_data)
        .unwrap_err()
        .contains("not Utf8"));

    let mixed_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, true)])),
        vec![Arc::new(StringArray::from(vec![
            None,
            Some(""),
            Some("{bad"),
        ]))],
    )
    .unwrap();
    assert!(read_edges(std::slice::from_ref(&mixed_data))
        .unwrap_err()
        .contains("deserialize edge"));
    assert!(read_episodes(std::slice::from_ref(&mixed_data))
        .unwrap_err()
        .contains("deserialize episode"));
    assert!(read_events(&[mixed_data])
        .unwrap_err()
        .contains("deserialize event"));
}
