// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::canon::types::EdgeKind;

#[test]
fn w3c6_bitemporal_future_created_not_yet_valid_and_cap_paths() {
    let cfg = TemporalProximityConfig::from_decay(0.1, 1.0);
    let mut edge = CanonEdge::new("bi-1", "hero", "ring", "wears", EdgeKind::WorldFact);
    edge.valid_at = Some(10);
    edge.created_at = Some(2_000);

    // L129: edge created after as_of_txn_time does not match.
    let filter_past_txn = BitemporalFilter {
        at_chapter: Some(12),
        as_of_txn_time: Some(1_000),
        include_story_invalidated: true,
        include_txn_retracted: true,
    };
    assert!(!edge_matches_bitemporal(&edge, &filter_past_txn));

    // L157: temporal_proximity_weight_with_fallback returns 0.0 when not yet created.
    assert_eq!(
        temporal_proximity_weight(&edge, Some(12), Some(1_000), &cfg),
        0.0
    );

    // L135: edge not yet valid at chapter 5 does not match.
    let filter_early_ch = BitemporalFilter {
        at_chapter: Some(5),
        as_of_txn_time: Some(3_000),
        include_story_invalidated: true,
        include_txn_retracted: true,
    };
    assert!(!edge_matches_bitemporal(&edge, &filter_early_ch));

    // L225: invalidate_in_story fails when cap_chapter < valid_at.
    let err = invalidate_in_story(&mut edge, 5).expect_err("cap < valid_at must fail");
    assert!(err.contains("valid_at"), "{err}");

    // L215-217: apply_monotonic_story_cap populates expired_at when None.
    assert!(edge.expired_at.is_none());
    assert!(apply_monotonic_story_cap(&mut edge, 15, Some(2_500)));
    assert_eq!(edge.invalid_at, Some(15));
    assert_eq!(edge.expired_at, Some(2_500));

    // L197: validate_cap_chapter succeeds when valid_at is None.
    let no_valid = CanonEdge::new("bi-2", "hero", "cloak", "wears", EdgeKind::WorldFact);
    assert!(validate_cap_chapter(&no_valid, 1).is_ok());
}
