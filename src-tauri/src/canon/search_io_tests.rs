use super::*;

#[test]
fn invalidation_epoch_tracker_evicts_oldest_and_tracks_watermark() {
    let mut tracker = InvalidationEpochTracker::default();
    assert!(!tracker.was_invalidated_since("k0", 0, 0));

    for i in 0..=MAX_SEARCH_INVALIDATION_EPOCHS {
        tracker.record_key(format!("k{i}"), (i + 1) as u64);
    }
    assert_eq!(tracker.per_key.len(), MAX_SEARCH_INVALIDATION_EPOCHS);
    assert_eq!(tracker.min_untracked_epoch, 1);
    assert!(!tracker.per_key.contains_key("k0"));
    assert!(tracker.was_invalidated_since("k0", 0, 10));
    assert!(!tracker.was_invalidated_since("k0", 1, 10));

    tracker.record_all(999);
    assert!(tracker.per_key.is_empty());
    assert_eq!(tracker.min_untracked_epoch, 999);
    assert!(tracker.was_invalidated_since("any", 500, 1000));
    assert!(!tracker.was_invalidated_since("any", 999, 1000));
}
