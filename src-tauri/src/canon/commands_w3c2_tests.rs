// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial};
use tauri::Manager;

#[test]
fn w3c2_project_search_cache_eviction_picks_oldest_seq() {
    let mut cache = ProjectSearchCache::with_capacity(2);
    let k1 = CacheKey {
        filter_canonical: "k1".to_string(),
        at_chapter: Some(1),
        canon_revision: 1,
    };
    let k2 = CacheKey {
        filter_canonical: "k2".to_string(),
        at_chapter: Some(2),
        canon_revision: 1,
    };
    let k3 = CacheKey {
        filter_canonical: "k3".to_string(),
        at_chapter: Some(3),
        canon_revision: 1,
    };
    cache.put(k1.clone(), Vec::new(), Vec::new());
    cache.put(k2.clone(), Vec::new(), Vec::new());
    // Touch k1 so k2 has the lower access_seq; inserting k3 must iterate over both
    // (covering best.is_none_or false branch) and evict k2.
    assert!(cache.get(&k1).is_some());
    cache.put(k3.clone(), Vec::new(), Vec::new());
    assert!(cache.get(&k2).is_none());
    assert!(cache.get(&k1).is_some());
    assert!(cache.get(&k3).is_some());
}

#[test]
fn w3c2_ipc_commands_reject_unscoped_project_paths() {
    let _serial = global_test_serial();
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c2-cmds-scope-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pid = dir.to_string_lossy().to_string();

    let backend = Arc::new(crate::canon::backend::InMemoryCanonBackend::new());
    let factory_backend = Arc::clone(&backend);
    let factory: crate::canon::backend::CanonBackendFactory = Arc::new(move |_pid| {
        let b = Arc::clone(&factory_backend);
        Box::pin(async move { Ok(b as Arc<dyn CanonStorageBackend>) })
    });
    let invalidator: crate::canon::backend::CanonBackendInvalidator = Arc::new(|_pid| {});
    let managed_state =
        CanonCommandState::with_backend_factory_and_invalidator(factory, invalidator);

    let (app, _win) = build_mock_app(|b| b.manage(managed_state));
    let state = app.state::<CanonCommandState>();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");

    // `fs_scope::with_test_scope_override` is `thread_local!`; run every #[tauri::command]
    // wrapper directly on this thread via a current_thread runtime.
    crate::fs_scope::with_test_scope_override(true, None, || {
        rt.block_on(async {
            let cases: Vec<(&str, Result<(), String>)> = vec![
                (
                    "canon_upsert_entities",
                    canon_upsert_entities(state.clone(), pid.clone(), vec![])
                        .await
                        .map(|_| ()),
                ),
                (
                    "canon_query",
                    canon_query(state.clone(), pid.clone(), CanonEdgeFilter::default())
                        .await
                        .map(|_| ()),
                ),
                (
                    "canon_query_batch",
                    canon_query_batch(state.clone(), pid.clone(), vec![])
                        .await
                        .map(|_| ()),
                ),
                (
                    "canon_facts_known_by",
                    canon_facts_known_by(
                        state.clone(),
                        pid.clone(),
                        "林".to_string(),
                        None,
                        None,
                        None,
                        None,
                    )
                    .await
                    .map(|_| ()),
                ),
                (
                    "canon_ingest_episode",
                    canon_ingest_episode(
                        state.clone(),
                        pid.clone(),
                        CanonEpisode::new("ep", 1, "e", "d"),
                    )
                    .await
                    .map(|_| ()),
                ),
                (
                    "canon_supersede_edges",
                    canon_supersede_edges(
                        state.clone(),
                        pid.clone(),
                        SupersedeRequest {
                            old_edge_ids: vec![],
                            new_edges: vec![],
                            cap_chapter: 1,
                            caused_by: None,
                        },
                    )
                    .await
                    .map(|_| ()),
                ),
                (
                    "canon_query_episodes",
                    canon_query_episodes(state.clone(), pid.clone(), 1, None, None)
                        .await
                        .map(|_| ()),
                ),
                (
                    "canon_get_revision",
                    canon_get_revision(state.clone(), pid.clone())
                        .await
                        .map(|_| ()),
                ),
                (
                    "canon_save_divergence_trace",
                    canon_save_divergence_trace(state.clone(), pid.clone(), "{}".to_string()).await,
                ),
                (
                    "canon_load_divergence_trace",
                    canon_load_divergence_trace(state.clone(), pid.clone())
                        .await
                        .map(|_| ()),
                ),
                (
                    "canon_search",
                    canon_search(
                        state.clone(),
                        pid.clone(),
                        "林".to_string(),
                        None,
                        None,
                        None,
                        None,
                        None,
                        None,
                        None,
                        None,
                        None,
                    )
                    .await
                    .map(|_| ()),
                ),
            ];
            for (cmd, res) in cases {
                let err = res.expect_err(&format!("{cmd} must reject unscoped project_id"));
                assert!(err.contains("FS_SCOPE_DENIED"), "{cmd}: {err}");
            }
        });
    });

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn w3c9_assert_canon_project_scope_covers_blocking_and_override_paths() {
    let _serial = global_test_serial();
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c9-canon-scope-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let pid = dir.to_string_lossy().to_string();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");

    // 1) 无 thread_local override：走 run_scope_guarded_blocking 的 blocking pool 路径。
    let blocking_res = rt.block_on(assert_canon_project_scope(
        &pid,
        crate::fs_scope::Access::Read,
    ));
    assert!(
        blocking_res.is_ok(),
        "expected blocking scope check to allow temp dir in tests: {blocking_res:?}"
    );

    // 2) 有 thread_local override（strict=true）：当前线程直跑并拒绝 temp dir。
    let denied = crate::fs_scope::with_test_scope_override(true, None, || {
        rt.block_on(assert_canon_project_scope(
            &pid,
            crate::fs_scope::Access::Read,
        ))
    });
    match denied {
        Err(err) => assert!(err.contains("FS_SCOPE_DENIED"), "unexpected err: {err}"),
        Ok(()) => panic!("expected FS_SCOPE_DENIED under strict scope override"),
    }

    // 3) 有 thread_local override（strict=false）：当前线程直跑并放行 temp dir。
    let allowed = crate::fs_scope::with_test_scope_override(false, None, || {
        rt.block_on(assert_canon_project_scope(
            &pid,
            crate::fs_scope::Access::Read,
        ))
    });
    assert!(
        allowed.is_ok(),
        "expected non-strict scope override to allow temp dir: {allowed:?}"
    );

    let _ = std::fs::remove_dir_all(&dir);
}
