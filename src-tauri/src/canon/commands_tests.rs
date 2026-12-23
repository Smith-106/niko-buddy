use super::*;
use std::path::PathBuf;

/// 唯一临时项目目录（每测试一个；不清理——沿用 store 模式）。
fn tmp_project() -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let id = COUNTER.fetch_add(1, Ordering::SeqCst);
    let p = std::env::temp_dir().join(format!("canon-cmd-test-{}-{}", ts, id));
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn edge(id: &str, v: Option<i32>, inv: Option<i32>, povs: &[&str]) -> CanonEdge {
    let mut e = CanonEdge::new(id, "src", "tgt", "rel", EdgeKind::WorldFact);
    e.valid_at = v;
    e.invalid_at = inv;
    e.known_by = povs.iter().map(|s| s.to_string()).collect();
    e
}

// ── canon_query：known_by + valid_at_chapter 过滤 + max_revision ──

#[tokio::test]
async fn canon_query_filters_known_by_valid_at_and_revision() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    // 摄取一条 alice 独占、有效章 1..∞ 的边
    let mut e = edge("e1", Some(1), None, &["alice"]);
    e.source_chapter = Some(1);
    CanonStore::open(&pid)
        .await
        .unwrap()
        .upsert_edge(e)
        .await
        .unwrap();

    // alice @ ch5 应命中
    let r = canon_query_impl(
        &state,
        pid.clone(),
        CanonEdgeFilter {
            known_by: Some("alice".into()),
            valid_at_chapter: Some(5),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(r.edges.len(), 1);
    assert_eq!(r.edges[0].id, "e1");
    assert_eq!(r.max_revision, 0, "纯读路径不 bump revision");

    // bob 不知晓 → 过滤为空
    let r2 = canon_query_impl(
        &state,
        pid,
        CanonEdgeFilter {
            known_by: Some("bob".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(r2.edges.len(), 0);
}

// ── canon_query_batch：多查询单 invoke，结果顺序对应 ──

#[tokio::test]
async fn canon_query_batch_multiple_filters_single_invoke() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let mut e = edge("e1", Some(1), None, &["alice"]);
    e.source_chapter = Some(1);
    CanonStore::open(&pid)
        .await
        .unwrap()
        .upsert_edge(e)
        .await
        .unwrap();

    let filters = vec![
        CanonEdgeFilter {
            known_by: Some("alice".into()),
            ..Default::default()
        },
        CanonEdgeFilter {
            known_by: Some("carol".into()),
            ..Default::default()
        },
    ];
    let r = canon_query_batch_impl(&state, pid, filters).await.unwrap();
    assert_eq!(r.results.len(), 2, "一对一批量结果");
    assert_eq!(r.results[0].len(), 1, "alice 命中");
    assert_eq!(r.results[1].len(), 0, "carol 未命中");
    assert_eq!(r.max_revision, 0);
}

// ── v2.8 P1-2：canon_query 分页（offset/limit → total 全量计数）──

#[tokio::test]
async fn canon_query_paged_offset_limit_total() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let store = CanonStore::open(&pid).await.unwrap();
    for i in 0..5 {
        store
            .upsert_edge(edge(&format!("e{i}"), Some(1), None, &["alice"]))
            .await
            .unwrap();
    }
    drop(store);

    // offset=2 无 limit → 第 3 条起全量余下（3 条），total = 幸存集全量 5
    let r = canon_query_impl(
        &state,
        pid.clone(),
        CanonEdgeFilter {
            offset: Some(2),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(r.edges.len(), 3);
    assert_eq!(r.total, 5, "total 为过滤后全量计数（非页大小）");
    assert_eq!(r.edges[0].id, "e2", "skip(2) 后从第 3 条开始");

    // offset=0 + limit=2 → 首页 2 条，total 仍 5
    let page1 = canon_query_impl(
        &state,
        pid.clone(),
        CanonEdgeFilter {
            offset: Some(0),
            limit: Some(2),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(page1.edges.len(), 2);
    assert_eq!(page1.total, 5);

    // 无 offset（旧行为）→ 全量 5 条，total = edges.len()（与 episodes 契约一致）
    let all = canon_query_impl(&state, pid, CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(all.edges.len(), 5);
    assert_eq!(all.total, 5);
}

// ── v2.8 P1-2：canon_query_batch 分页（totals 与 results 下标对齐）──

#[tokio::test]
async fn canon_query_batch_paged_totals() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let store = CanonStore::open(&pid).await.unwrap();
    for i in 0..5 {
        store
            .upsert_edge(edge(&format!("e{i}"), Some(1), None, &["alice"]))
            .await
            .unwrap();
    }
    drop(store);

    // filter 1：分页（offset=2, limit=2）；filter 2：无分页（旧行为回归）
    let filters = vec![
        CanonEdgeFilter {
            offset: Some(2),
            limit: Some(2),
            ..Default::default()
        },
        CanonEdgeFilter::default(),
    ];
    let r = canon_query_batch_impl(&state, pid, filters).await.unwrap();
    assert_eq!(r.results.len(), 2);
    assert_eq!(r.totals.len(), 2, "totals 与 results 下标一一对应");
    assert_eq!(r.results[0].len(), 2, "分页 filter → 当前页 2 条");
    assert_eq!(r.totals[0], 5, "分页 filter → total 为全量计数");
    assert_eq!(r.results[1].len(), 5);
    assert_eq!(
        r.totals[1], 5,
        "无分页 filter → total = results[i].len()（旧行为）"
    );
}

// ── canon_facts_known_by：POV 认知轴封装 ──

#[tokio::test]
async fn canon_facts_known_by_filters_pov() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let mut e = edge("e1", Some(1), None, &["alice"]);
    e.source_chapter = Some(1);
    CanonStore::open(&pid)
        .await
        .unwrap()
        .upsert_edge(e)
        .await
        .unwrap();

    let r = canon_facts_known_by_impl(
        &state,
        pid.clone(),
        "alice".into(),
        Some(5),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(r.edges.len(), 1);
    assert_eq!(r.edges[0].id, "e1");

    let r2 = canon_facts_known_by_impl(&state, pid, "bob".into(), Some(5), None, None, None)
        .await
        .unwrap();
    assert_eq!(r2.edges.len(), 0);
}

// ── canon_facts_known_by_include_invalidated_passthrough（C: include_invalidated 透传）──

#[tokio::test]
async fn canon_facts_known_by_include_invalidated_passthrough() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    // 有效窗 [1,5) 的世界事实，alice 已知；在第 7 章已失效。
    let mut e = edge("e1", Some(1), Some(5), &["alice"]);
    e.source_chapter = Some(1);
    CanonStore::open(&pid)
        .await
        .unwrap()
        .upsert_edge(e)
        .await
        .unwrap();

    // 旧行为（None）：第 7 章不再有效 → 0 条。
    let old = canon_facts_known_by_impl(
        &state,
        pid.clone(),
        "alice".into(),
        Some(7),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(old.edges.len(), 0);

    // include_invalidated=true：保留已失效窗口边 → 1 条。
    let inc =
        canon_facts_known_by_impl(&state, pid, "alice".into(), Some(7), Some(true), None, None)
            .await
            .unwrap();
    assert_eq!(inc.edges.len(), 1);
    assert_eq!(inc.edges[0].id, "e1");
}

// ── canon_facts_known_by 分页：offset/limit/total ──

#[tokio::test]
async fn canon_facts_known_by_pagination_total_and_offset() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let store = CanonStore::open(&pid).await.unwrap();
    for id in ["e1", "e2", "e3"] {
        let mut e = edge(id, Some(1), None, &["alice"]);
        e.source_chapter = Some(1);
        store.upsert_edge(e).await.unwrap();
    }

    // offset=0, limit=2 → 2 条，total=3
    let page = canon_facts_known_by_impl(
        &state,
        pid.clone(),
        "alice".into(),
        None,
        None,
        Some(0),
        Some(2),
    )
    .await
    .unwrap();
    assert_eq!(page.edges.len(), 2);
    assert_eq!(page.total, 3, "total 保持全量计数");

    // offset=2, limit=2 → 1 条，total=3
    let page2 = canon_facts_known_by_impl(
        &state,
        pid.clone(),
        "alice".into(),
        None,
        None,
        Some(2),
        Some(2),
    )
    .await
    .unwrap();
    assert_eq!(page2.edges.len(), 1);
    assert_eq!(page2.total, 3);

    // offset=None, limit=None → 全量，total=3（旧行为，向后兼容）
    let all = canon_facts_known_by_impl(&state, pid, "alice".into(), None, None, None, None)
        .await
        .unwrap();
    assert_eq!(all.edges.len(), 3);
    assert_eq!(all.total, 3);
}

// ── canon_ingest_episode：幂等 + revision 自增 ──

#[tokio::test]
async fn canon_ingest_episode_idempotent_and_bumps_revision() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let ep = CanonEpisode::new("ep1", 1, "alice", "d1");

    let r1 = canon_ingest_episode_impl(&state, pid.clone(), ep.clone())
        .await
        .unwrap();
    assert!(r1.inserted, "首次写入");
    assert_eq!(r1.max_revision, 1, "写后 revision=1");

    let r2 = canon_ingest_episode_impl(&state, pid.clone(), ep)
        .await
        .unwrap();
    assert!(!r2.inserted, "同 (chapter,digest) 幂等跳过");
    assert_eq!(r2.max_revision, 2, "仍走写路径，revision 再自增");

    // 读路径返回最新 revision（未再 bump）
    let q = canon_query_impl(&state, pid, CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(q.max_revision, 2);
}

// ── canon_supersede_edges：批量封顶 + revision 自增 ──

#[tokio::test]
async fn canon_supersede_edges_caps_and_bumps_revision() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let store = CanonStore::open(&pid).await.unwrap();
    store
        .upsert_edge(edge("old1", Some(1), None, &["alice"]))
        .await
        .unwrap();
    store
        .upsert_edge(edge("old2", Some(1), None, &["alice"]))
        .await
        .unwrap();

    let new1 = edge("new1", Some(5), None, &["alice"]);
    let req = SupersedeRequest {
        old_edge_ids: vec!["old1".into(), "ghost".into()],
        cap_chapter: 5,
        new_edges: vec![new1],
        caused_by: None,
    };
    let r = canon_supersede_edges_impl(&state, pid.clone(), req)
        .await
        .unwrap();
    assert_eq!(r.result.capped, 1);
    assert_eq!(r.result.inserted, 1);
    assert_eq!(r.result.missing, vec!["ghost".to_string()]);
    assert_eq!(r.max_revision, 1, "supersede 自增 revision");

    // 读回验证 old1 封顶、new1 存在
    let q = canon_query_impl(&state, pid, CanonEdgeFilter::default())
        .await
        .unwrap();
    let edges = q.edges;
    assert_eq!(
        edges.iter().find(|e| e.id == "old1").unwrap().invalid_at,
        Some(5)
    );
    assert!(edges.iter().any(|e| e.id == "new1"));
}

// ── 多项目契约：project_id 隔离 revision，无跨库 join ──

#[tokio::test]
async fn multi_project_revision_isolation() {
    let dir_a = tmp_project();
    let dir_b = tmp_project();
    let pid_a = dir_a.to_string_lossy().to_string();
    let pid_b = dir_b.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    // 项目 A 写两次
    let _ = canon_ingest_episode_impl(&state, pid_a.clone(), CanonEpisode::new("a1", 1, "x", "da"))
        .await
        .unwrap();
    let ra2 =
        canon_ingest_episode_impl(&state, pid_a.clone(), CanonEpisode::new("a2", 2, "x", "db"))
            .await
            .unwrap();
    assert_eq!(ra2.max_revision, 2);

    // 项目 B 仅写一次 → 独立计数，不受 A 影响
    let rb =
        canon_ingest_episode_impl(&state, pid_b.clone(), CanonEpisode::new("b1", 1, "y", "dc"))
            .await
            .unwrap();
    assert_eq!(rb.max_revision, 1, "B 独立 revision 计数");

    // A 的读仍反映 A 的 revision
    let qa = canon_query_impl(&state, pid_a, CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(qa.max_revision, 2);
    let qb = canon_query_impl(&state, pid_b, CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(qb.max_revision, 1);
}

// ── DEBT-20260621-30b：R4 canon_query_episodes IPC ──

#[tokio::test]
async fn canon_query_episodes_ipc() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    // 摄取两个 chapter 的 episodes
    let _ = canon_ingest_episode_impl(
        &state,
        pid.clone(),
        CanonEpisode::new("ep1", 1, "alice", "d1"),
    )
    .await
    .unwrap();
    let _ = canon_ingest_episode_impl(
        &state,
        pid.clone(),
        CanonEpisode::new("ep2", 1, "alice", "d2"),
    )
    .await
    .unwrap();
    let _ = canon_ingest_episode_impl(
        &state,
        pid.clone(),
        CanonEpisode::new("ep3", 2, "bob", "d3"),
    )
    .await
    .unwrap();

    // 查询 chapter=1（无分页 = 旧语义全量）
    let res = canon_query_episodes_impl(&state, pid.clone(), 1, None, None)
        .await
        .unwrap();
    assert_eq!(res.episodes.len(), 2);
    assert_eq!(res.total, 2);
    assert!(res.episodes.iter().any(|e| e.digest == "d1"));
    assert!(res.episodes.iter().any(|e| e.digest == "d2"));

    // 查询 chapter=3（无数据）
    let empty = canon_query_episodes_impl(&state, pid.clone(), 3, None, None)
        .await
        .unwrap();
    assert_eq!(empty.episodes.len(), 0);
    assert_eq!(empty.total, 0);

    // v2.8 P1-2：分页（offset/limit）——total 保持全量计数
    let page = canon_query_episodes_impl(&state, pid.clone(), 1, Some(0), Some(1))
        .await
        .unwrap();
    assert_eq!(page.episodes.len(), 1);
    assert_eq!(page.total, 2);
    let page2 = canon_query_episodes_impl(&state, pid.clone(), 1, Some(1), Some(1))
        .await
        .unwrap();
    assert_eq!(page2.episodes.len(), 1);
    assert_ne!(page.episodes[0].digest, page2.episodes[0].digest);
}

// ── DEBT-20260820-15b：divergence trace 持久化 ──

#[tokio::test]
async fn canon_save_and_load_divergence_trace_roundtrip() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    // 写入 divergence trace
    let trace = r#"[{\"digest\":\"abc\",\"reasons\":[\"canon:boom\"]}]"#.to_string();
    canon_save_divergence_trace_impl(&state, pid.clone(), trace.clone())
        .await
        .unwrap();

    // 读回验证
    let store = CanonStore::open(&pid).await.unwrap();
    let loaded = store.load_divergence_trace().await.unwrap();
    assert_eq!(loaded, trace, "divergence trace roundtrip");

    // 验证 revision 独立（写入 divergence trace 不应覆盖 revision）
    let rev = store.load_revision().await.unwrap();
    assert_eq!(rev, 0, "divergence trace write should not affect revision");
}

// ── A: supersede 戳 recorded_revision + 封顶边原戳保留（A3）──

#[tokio::test]
async fn canon_supersede_edges_stamps_recorded_revision_and_preserves_capped() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let store = CanonStore::open(&pid).await.unwrap();
    // 旧边先打一个原戳（模拟上一 revision 写入），用于验 A3 封顶后原戳保留。
    let mut old1 = edge("old1", Some(1), None, &["alice"]);
    old1.recorded_revision = Some(7);
    store.upsert_edge(old1).await.unwrap();
    store
        .upsert_edge(edge("old2", Some(1), None, &["alice"]))
        .await
        .unwrap();

    let new1 = edge("new1", Some(5), None, &["alice"]);
    let req = SupersedeRequest {
        old_edge_ids: vec!["old1".into(), "ghost".into()],
        cap_chapter: 5,
        new_edges: vec![new1],
        caused_by: None,
    };
    let r = canon_supersede_edges_impl(&state, pid.clone(), req)
        .await
        .unwrap();
    assert_eq!(r.result.capped, 1);
    assert_eq!(r.result.inserted, 1);
    assert_eq!(r.max_revision, 1, "supersede 自增 revision");

    // 读回验证：new1 被戳 recorded_revision == max_revision(1)
    let q = canon_query_impl(&state, pid, CanonEdgeFilter::default())
        .await
        .unwrap();
    let by_id = |id: &str| q.edges.iter().find(|e| e.id == id).cloned();
    let new1_back = by_id("new1").expect("new1 应存在");
    assert_eq!(
        new1_back.recorded_revision,
        Some(1),
        "new_edges 戳 == max_revision"
    );
    // A3：封顶旧边 old1 原戳 (7) 在 supersede 后仍保留（invalidate_edge 不动 recorded_revision）
    let old1_back = by_id("old1").expect("old1 应仍封顶存在");
    assert_eq!(old1_back.recorded_revision, Some(7), "封顶边原戳保留（A3）");
    assert_eq!(old1_back.invalid_at, Some(5), "封顶 invalid_at 写入");
    // old2（未列入 old_edge_ids）应为 None 戳且仍有效
    let old2_back = by_id("old2").expect("old2 应存在");
    assert_eq!(old2_back.recorded_revision, None);
}

// ── §B：supersede 先落审计日志、再改状态（事件先落、状态后改）──

#[tokio::test]
async fn canon_supersede_appends_event_then_mutates() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    // 预置一条旧边
    let store0 = CanonStore::open(&pid).await.unwrap();
    store0
        .upsert_edge(edge("old1", Some(1), None, &["alice"]))
        .await
        .unwrap();

    // 通过 impl 触发 supersede（含审计日志先落）
    let req = SupersedeRequest {
        old_edge_ids: vec!["old1".into()],
        cap_chapter: 5,
        new_edges: vec![edge("new1", Some(5), None, &["alice"])],
        caused_by: Some("manual-correction".into()),
    };
    let r = canon_supersede_edges_impl(&state, pid.clone(), req)
        .await
        .unwrap();
    assert_eq!(r.result.capped, 1);
    assert_eq!(r.result.inserted, 1);

    // 审计事件已落（事件先落、状态后改）
    let store = CanonStore::open(&pid).await.unwrap();
    let events = store.query_canon_events().await.unwrap();
    assert_eq!(events.len(), 1, "supersede 恰好追加 1 条审计事件");
    assert_eq!(events[0].event_type, "supersede");
    assert_eq!(events[0].old_edge_ids, vec!["old1".to_string()]);
    assert_eq!(events[0].new_edge_ids, vec!["new1".to_string()]);
    assert_eq!(events[0].cap_chapter, Some(5));
    assert_eq!(events[0].caused_by, Some("manual-correction".to_string()));
    assert!(!events[0].event_id.is_empty(), "event_id 服务端派生非空");
    assert!(!events[0].occurred_at.is_empty(), "occurred_at 服务端填充");

    // 状态已改：old1 封顶、new1 可见
    let q = canon_query_impl(&state, pid, CanonEdgeFilter::default())
        .await
        .unwrap();
    let by_id = |id: &str| q.edges.iter().find(|e| e.id == id).cloned();
    assert_eq!(by_id("old1").unwrap().invalid_at, Some(5), "旧边已封顶");
    assert!(by_id("new1").is_some(), "新边已插入");
}

// ── §B：写放大 guard 命令入口早拒（零锁开销）──

#[tokio::test]
async fn canon_supersede_hard_cap_rejects() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    // 构造超出硬上限（old + new 总边数 > CAP）的请求
    let over = crate::canon::commands_core::CANON_SUPERSEDE_HARD_CAP + 1;
    let old_edge_ids: Vec<String> = (0..over).map(|i| format!("old{i}")).collect();
    let req = SupersedeRequest {
        old_edge_ids,
        cap_chapter: 5,
        new_edges: vec![],
        caused_by: None,
    };
    let res = canon_supersede_edges_impl(&state, pid, req).await;
    assert!(res.is_err(), "写放大 guard 应早拒超大 supersede");
    let msg = res.err().unwrap();
    assert!(
        msg.contains("too large") || msg.contains("hard cap"),
        "错误信息含硬上限提示: {msg}"
    );
}

// ── M2-01：重启后首写单调递增 + lazy_load 单调上界保护 ──

#[tokio::test]
async fn canon_first_write_after_restart_monotonically_increments_revision() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();

    // 进程 1：连续两次写 → 持久化 revision = 2
    let state1 = CanonCommandState::default();
    let r1 = canon_ingest_episode_impl(
        &state1,
        pid.clone(),
        CanonEpisode::new("ep-r1", 1, "alice", "dr1"),
    )
    .await
    .unwrap();
    assert_eq!(r1.max_revision, 1);
    let r2 = canon_ingest_episode_impl(
        &state1,
        pid.clone(),
        CanonEpisode::new("ep-r2", 2, "alice", "dr2"),
    )
    .await
    .unwrap();
    assert_eq!(r2.max_revision, 2);

    // 模拟进程重启（冷缓存 CanonCommandState）：首写 ingest 必须先懒加载 2 → bump 到 3
    let state2 = CanonCommandState::default();
    assert!(!state2.is_loaded(&pid));
    let r3 = canon_ingest_episode_impl(
        &state2,
        pid.clone(),
        CanonEpisode::new("ep-r3", 3, "alice", "dr3"),
    )
    .await
    .unwrap();
    assert_eq!(
        r3.max_revision, 3,
        "重启后首写 ingest 须从持久化 rev=2 单调递增到 3"
    );
    assert_eq!(
        CanonStore::open(&pid)
            .await
            .unwrap()
            .load_revision()
            .await
            .unwrap(),
        3
    );

    // 再次模拟重启：首写 supersede 必须先懒加载 3 → bump 到 4，新边 recorded_revision = Some(4)
    let state3 = CanonCommandState::default();
    let req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 4,
        new_edges: vec![edge("new-after-restart", Some(4), None, &["alice"])],
        caused_by: Some("restart-test".into()),
    };
    let rs = canon_supersede_edges_impl(&state3, pid.clone(), req)
        .await
        .unwrap();
    assert_eq!(
        rs.max_revision, 4,
        "重启后首写 supersede 须从持久化 rev=3 单调递增到 4"
    );
    let q = canon_query_impl(&state3, pid.clone(), CanonEdgeFilter::default())
        .await
        .unwrap();
    let new_edge = q
        .edges
        .iter()
        .find(|e| e.id == "new-after-restart")
        .expect("新边应落盘");
    assert_eq!(new_edge.recorded_revision, Some(4));

    // 单调上界保护：若内存已推进到 6，滞后的持久化值 (4) 不得回退内存 revision
    let state4 = CanonCommandState::default();
    for _ in 0..6 {
        state4.bump_revision(&pid);
    }
    let backend = crate::canon::backend::open_canon_backend(&pid)
        .await
        .unwrap();
    state4
        .lazy_load_revision(&pid, backend.as_ref())
        .await
        .unwrap();
    assert_eq!(
        state4.current_revision(&pid),
        6,
        "lazy_load_revision 不得用较旧 persisted 回退内存 revision"
    );
    assert!(state4.is_loaded(&pid));
}

// ── M2-01：normalize_project_key 统一写锁槽位、revision 缓存与失效 ──

#[test]
fn normalize_project_key_unifies_lock_and_revision() {
    assert_eq!(normalize_project_key("  /tmp//novel///  "), "/tmp/novel");
    assert_eq!(normalize_project_key("/"), "/");
    assert_eq!(normalize_project_key("///"), "/");
    assert_eq!(
        normalize_project_key(r"\\?\C:\Users\Alice\\Proj\"),
        normalize_project_key("C:/Users/Alice/Proj")
    );
    assert_eq!(
        normalize_project_key(r"\\?\UNC\Server\Share\\Book\"),
        normalize_project_key(r"\\Server\Share\Book/")
    );
    #[cfg(windows)]
    assert_eq!(
        normalize_project_key(r"C:\Foo\Bar\"),
        normalize_project_key("c:/foo/bar")
    );

    let state = CanonCommandState::default();
    let p_a = r"  C:\Work\Novel\\  ";
    let p_b = r"\\?\C:\Work\Novel/";
    let lock_a = state.write_lock(p_a);
    let lock_b = state.write_lock(p_b);
    assert!(
        Arc::ptr_eq(&lock_a, &lock_b),
        "不同写法须归一化到同一写锁实例"
    );

    assert_eq!(state.bump_revision(p_a), 1);
    assert_eq!(state.current_revision(p_b), 1, "归一化键共享 revision 槽位");

    state.invalidate_project(p_b);
    assert_eq!(
        state.current_revision(p_a),
        0,
        "invalidate_project 清除 revision"
    );
    assert!(!state.is_loaded(p_a), "invalidate_project 清除 loaded 标记");
}

// ── M2-01：canon_save_divergence_trace 走同项目写锁串行化 ──

#[tokio::test]
async fn canon_save_divergence_trace_serializes_with_write_lock() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let pid_variant = format!("{}/", pid.replace('\\', "/"));
    let state = Arc::new(CanonCommandState::default());

    // 预先占住同项目写锁
    let lock = state.write_lock(&pid);
    let guard = lock.lock().await;

    let state_bg = Arc::clone(&state);
    let trace = r#"[{"digest":"lock-test","reasons":["serialized"]}]"#.to_string();
    let trace_bg = trace.clone();
    let handle = tokio::spawn(async move {
        canon_save_divergence_trace_impl(&state_bg, pid_variant, trace_bg).await
    });

    // 持有写锁期间，后台 save_divergence_trace 必须阻塞等待，不得穿透并发写
    tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    assert!(
        !handle.is_finished(),
        "持有 write_lock 期间 save_divergence_trace 应阻塞串行化"
    );

    // 释放写锁后顺利完成写入并可读回
    drop(guard);
    handle.await.unwrap().unwrap();
    let loaded = canon_load_divergence_trace_impl(&state, pid).await.unwrap();
    assert_eq!(loaded, trace);
}

// ── R2-M12 / R2-M15：写失败不前推内存 revision 且失效缓存 + derive_event_id 路径归一 ──

#[tokio::test]
async fn canon_failed_write_invalidates_and_does_not_advance_revision() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    // 先成功写入 1 条 → revision = 1
    let r1 = canon_ingest_episode_impl(
        &state,
        pid.clone(),
        CanonEpisode::new("ep-ok", 1, "alice", "d-ok"),
    )
    .await
    .unwrap();
    assert_eq!(r1.max_revision, 1);

    // 传入非法时态边（valid_at > invalid_at）：supersede 早拒，内存与磁盘 revision 均停留 1
    let bad_req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 5,
        new_edges: vec![edge("bad-edge", Some(10), Some(5), &["alice"])],
        caused_by: Some("invalid-test".into()),
    };
    let err = canon_supersede_edges_impl(&state, pid.clone(), bad_req).await;
    assert!(err.is_err(), "非法时态边必须被拒绝");
    assert_eq!(state.current_revision(&pid), 1, "早拒不得前推内存 revision");

    // 构造运行中途失败：旧边 valid_at=8，封顶 cap_chapter=5 < 8 → supersede_edges 失败，
    // 必须 invalidate_project 并不前推磁盘 revision
    let store = CanonStore::open(&pid).await.unwrap();
    store
        .upsert_edge(edge("old-late", Some(8), None, &["alice"]))
        .await
        .unwrap();
    drop(store);

    let mid_fail_req = SupersedeRequest {
        old_edge_ids: vec!["old-late".into()],
        cap_chapter: 5,
        new_edges: vec![],
        caused_by: Some("mid-fail".into()),
    };
    let err2 = canon_supersede_edges_impl(&state, pid.clone(), mid_fail_req).await;
    assert!(err2.is_err(), "cap_chapter < valid_at 必须失败");
    assert!(
        !state.is_loaded(&pid),
        "中途失败后 loaded 标记必须被 invalidate_project 清除"
    );
    assert_eq!(
        state.current_revision(&pid),
        0,
        "中途失败后内存缓存必须清空，等待下次懒加载真实磁盘 revision"
    );
    let reloaded = canon_get_revision_impl(&state, pid.clone()).await.unwrap();
    assert_eq!(reloaded.max_revision, 1, "磁盘 revision 未被污染");

    // derive_event_id 对不同路径写法归一化到同一 event_id
    let ev = crate::canon::types::CanonEvent::new_supersede(
        1,
        &SupersedeRequest {
            old_edge_ids: vec!["a".into()],
            cap_chapter: 2,
            new_edges: vec![],
            caused_by: None,
        },
    );
    let id_a = crate::canon::store_state::derive_event_id(r"C:\Work\Novel\", 1, &ev);
    let id_b = crate::canon::store_state::derive_event_id(r"\\?\C:\Work\Novel//", 1, &ev);
    assert_eq!(id_a, id_b, "derive_event_id 必须对 project_id 做路径归一化");
}

#[test]
fn canon_command_state_recovers_from_poisoned_mutexes() {
    let state = Arc::new(CanonCommandState::default());
    let state_bg = Arc::clone(&state);

    // 按 A8 锁序毒化所有内部 Mutex，验证恢复路径不会传播二次 panic。
    let _ = std::thread::spawn(move || {
        let _proj = state_bg.inner.project_locks.lock().unwrap();
        let _loaded = state_bg.inner.loaded.lock().unwrap();
        let _revs = state_bg.inner.revisions.lock().unwrap();
        let _counts = state_bg.inner.write_counts.lock().unwrap();
        panic!("intentional poison for CanonCommandState");
    })
    .join();

    assert!(state.inner.project_locks.is_poisoned());
    assert!(state.inner.loaded.is_poisoned());
    assert!(state.inner.revisions.is_poisoned());
    assert!(state.inner.write_counts.is_poisoned());

    let pid = "/tmp/poison-recover-proj";
    let lock = state.write_lock(pid);
    assert!(Arc::ptr_eq(&lock, &state.write_lock(pid)));
    assert_eq!(state.current_revision(pid), 0);
    assert!(!state.is_loaded(pid));
    assert_eq!(state.bump_revision(pid), 1);
    assert_eq!(state.current_revision(pid), 1);
    state.set_revision(pid, 4);
    assert!(state.is_loaded(pid));
    assert_eq!(state.current_revision(pid), 4);
    assert!(!state.record_writes_and_should_compact(pid, 2));
    assert_eq!(state.write_count_for_test(pid), 2);
    state.invalidate_project(pid);
    assert!(!state.is_loaded(pid));
    assert_eq!(state.current_revision(pid), 0);
    assert_eq!(state.write_count_for_test(pid), 0);
}

// ── R3-M02 (R2-M15)：写计数触发周期压实 + 多项目桶隔离 + invalidate 清零 ──

#[tokio::test]
async fn canon_auto_compaction_tracks_writes_triggers_at_threshold_and_isolates_projects() {
    let dir_a = tmp_project();
    let dir_b = tmp_project();
    let pid_a = dir_a.to_string_lossy().to_string();
    let pid_b = dir_b.to_string_lossy().to_string();
    let state = CanonCommandState::default();
    state.set_compaction_threshold_for_test(3);

    // 1) ingest_episode：仅 inserted == true 计数 +1；幂等重放不累加
    let ep1 = CanonEpisode::new("ep-c1", 1, "alice", "d-c1");
    let r1 = canon_ingest_episode_impl(&state, pid_a.clone(), ep1.clone())
        .await
        .unwrap();
    assert!(r1.inserted);
    assert_eq!(state.write_count_for_test(&pid_a), 1);

    let r1_dup = canon_ingest_episode_impl(&state, pid_a.clone(), ep1)
        .await
        .unwrap();
    assert!(!r1_dup.inserted);
    assert_eq!(
        state.write_count_for_test(&pid_a),
        1,
        "幂等重放不得增加写计数"
    );

    // 2) 多项目隔离：项目 B 写入独立计数，不影响项目 A
    let rb = canon_ingest_episode_impl(
        &state,
        pid_b.clone(),
        CanonEpisode::new("ep-b1", 1, "bob", "d-b1"),
    )
    .await
    .unwrap();
    assert!(rb.inserted);
    assert_eq!(state.write_count_for_test(&pid_b), 1);
    assert_eq!(state.write_count_for_test(&pid_a), 1);

    // 3) supersede_edges：按 capped + inserted 累加（此处 capped=1, inserted=1 → delta=2，
    //    与项目 A 已有 1 合计 3 ≥ 阈值 3 → 触发 compact_tables 并清零项目 A 桶）
    CanonStore::open(&pid_a)
        .await
        .unwrap()
        .upsert_edge(edge("old-c1", Some(1), None, &["alice"]))
        .await
        .unwrap();
    let req = SupersedeRequest {
        old_edge_ids: vec!["old-c1".into(), "missing-id".into()],
        cap_chapter: 5,
        new_edges: vec![edge("new-c1", Some(5), None, &["alice"])],
        caused_by: Some("auto-compact-test".into()),
    };
    let rs = canon_supersede_edges_impl(&state, pid_a.clone(), req)
        .await
        .unwrap();
    assert_eq!(rs.result.capped, 1);
    assert_eq!(rs.result.inserted, 1);
    assert_eq!(
        state.write_count_for_test(&pid_a),
        0,
        "达到阈值触发压实后项目 A 写计数桶必须清零"
    );
    assert_eq!(
        state.write_count_for_test(&pid_b),
        1,
        "项目 A 压实不得清零项目 B 计数桶"
    );

    // 压实后数据与 revision 均完整可读
    let qa = canon_query_impl(&state, pid_a.clone(), CanonEdgeFilter::default())
        .await
        .unwrap();
    assert!(qa.edges.iter().any(|e| e.id == "new-c1"));
    assert_eq!(qa.max_revision, rs.max_revision);

    // 4) invalidate_project 同步清除对应项目写计数桶
    state.invalidate_project(&pid_b);
    assert_eq!(
        state.write_count_for_test(&pid_b),
        0,
        "invalidate_project 必须清除对应项目写计数"
    );
}

#[tokio::test]
async fn canon_search_finds_cjk_and_ascii_without_leaking_known_by_or_digest() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let store = CanonStore::open(&pid).await.unwrap();
    let mut ent = crate::canon::types::CanonEntity::new("char-lin", "character", "林渊", 1);
    ent.wish = vec!["追查玄剑宗失踪长老".into()];
    store.upsert_entity(ent).await.unwrap();

    canon_ingest_episode_impl(
        &state,
        pid.clone(),
        CanonEpisode {
            summary: "林渊夜探藏经阁发现密信 secret-cipher-digest".into(),
            ..CanonEpisode::new("ep-ch3", 3, "char-lin", "digest-must-not-leak")
        },
    )
    .await
    .unwrap();

    let mut e = edge("edge-sword", Some(2), None, &["pov_hidden_alice"]);
    e.predicate = "holds_weapon".into();
    e.target_id = "玄铁重剑".into();
    e.digest = "edge-digest-must-not-leak".into();
    store.upsert_edge(e).await.unwrap();

    let resp = canon_search_impl(
        &state,
        pid.clone(),
        "林渊".into(),
        None,
        None,
        None,
        Some(10),
        None,
    )
    .await
    .unwrap();
    assert!(!resp.cache_hit);
    assert!(
        resp.hits
            .iter()
            .any(|h| h.kind == "entity" && h.title == "林渊"),
        "应召回实体 林渊: {:?}",
        resp.hits
    );
    assert!(
        resp.hits
            .iter()
            .any(|h| h.kind == "episode" && h.id == "ep-ch3"),
        "应召回 episode ep-ch3: {:?}",
        resp.hits
    );

    let serialized = serde_json::to_string(&resp).unwrap();
    assert!(!serialized.contains("known_by"));
    assert!(!serialized.contains("pov_hidden_alice"));
    assert!(!serialized.contains("digest-must-not-leak"));

    let edge_resp = canon_search_impl(
        &state,
        pid,
        "holds_weapon".into(),
        Some("edge".into()),
        None,
        None,
        Some(5),
        None,
    )
    .await
    .unwrap();
    assert_eq!(edge_resp.hits.len(), 1);
    assert_eq!(edge_resp.hits[0].kind, "edge");
    assert_eq!(edge_resp.hits[0].entity_type, "world_fact");
    let edge_json = serde_json::to_string(&edge_resp).unwrap();
    assert!(!edge_json.contains("known_by"));
    assert!(!edge_json.contains("edge-digest-must-not-leak"));
}

#[tokio::test]
async fn canon_search_hits_cache_and_invalidates_on_write() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    canon_ingest_episode_impl(
        &state,
        pid.clone(),
        CanonEpisode {
            summary: "青云宗试炼开启".into(),
            ..CanonEpisode::new("ep-ch1", 1, "hero", "d-1")
        },
    )
    .await
    .unwrap();

    let first = canon_search_impl(
        &state,
        pid.clone(),
        "青云宗".into(),
        None,
        None,
        None,
        Some(8),
        None,
    )
    .await
    .unwrap();
    assert!(!first.cache_hit);
    assert_eq!(first.hits.len(), 1);

    let second = canon_search_impl(
        &state,
        pid.clone(),
        "青云宗".into(),
        None,
        None,
        None,
        Some(8),
        None,
    )
    .await
    .unwrap();
    assert!(second.cache_hit, "相同查询与 revision 必须命中内存缓存");
    assert_eq!(second.max_revision, first.max_revision);
    assert_eq!(second.hits.len(), 1);

    // 写路径推进 revision，旧缓存应自动失效并召回新记录
    let write_resp = canon_ingest_episode_impl(
        &state,
        pid.clone(),
        CanonEpisode {
            summary: "青云宗后山禁地坍塌".into(),
            ..CanonEpisode::new("ep-ch2", 2, "hero", "d-2")
        },
    )
    .await
    .unwrap();
    assert!(write_resp.max_revision > first.max_revision);

    let third = canon_search_impl(
        &state,
        pid,
        "青云宗".into(),
        None,
        None,
        None,
        Some(8),
        None,
    )
    .await
    .unwrap();
    assert!(!third.cache_hit, "写后 revision 变更必须令缓存失效");
    assert_eq!(third.max_revision, write_resp.max_revision);
    assert_eq!(third.hits.len(), 2);
}

#[tokio::test]
async fn canon_search_filters_by_chapter_window_entity_type_and_limit() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    for (id, ch, summary) in [
        ("ep-1", 1, "北境防线告警"),
        ("ep-4", 4, "北境防线失守"),
        ("ep-8", 8, "北境防线重夺"),
    ] {
        canon_ingest_episode_impl(
            &state,
            pid.clone(),
            CanonEpisode {
                summary: summary.into(),
                ..CanonEpisode::new(id, ch, "general", format!("dig-{id}"))
            },
        )
        .await
        .unwrap();
    }

    let filtered = canon_search_impl(
        &state,
        pid.clone(),
        "北境防线".into(),
        Some("episode".into()),
        Some(2),
        Some(6),
        Some(5),
        None,
    )
    .await
    .unwrap();
    assert_eq!(filtered.hits.len(), 1);
    assert_eq!(filtered.hits[0].id, "ep-4");

    let limited = canon_search_impl(
        &state,
        pid,
        "北境防线".into(),
        Some("episode".into()),
        None,
        None,
        Some(2),
        None,
    )
    .await
    .unwrap();
    assert_eq!(limited.hits.len(), 2);
}

#[tokio::test]
async fn canon_upsert_entities_indexes_cjk_fts_and_enforces_f13_isolation() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let mut e1 = CanonEntity::new("ent-lin", "character", "林渊", 1);
    e1.wish = vec!["追查玄剑宗失踪长老".into()];
    e1.craft_meta = Some(serde_json::json!({ "aliases": ["阿渊", "青莲剑客"] }));
    let mut e2 = CanonEntity::new("ent-loc", "location", "藏经阁", 2);
    e2.significant_details = vec!["封印古剑剑鞘".into()];

    let write = canon_upsert_entities_impl(&state, pid.clone(), vec![e1, e2])
        .await
        .unwrap();
    assert_eq!(write.upserted, 2);
    assert_eq!(write.max_revision, 1);

    // 3 字 / 2 字 / alias / 单字 CJK 经 fts_text Tantivy 分词召回
    for q in ["玄剑宗", "青莲剑客", "剑"] {
        let resp = canon_search_impl(
            &state,
            pid.clone(),
            q.into(),
            None,
            None,
            None,
            Some(10),
            None,
        )
        .await
        .unwrap();
        assert!(!resp.hits.is_empty(), "v5 fts_text 应召回查询 `{q}`");
    }

    // F-13 隔离：v5 edge 的 known_by / digest 绝不进入 fts_text，搜索敏感词必返回空
    let store = CanonStore::open(&pid).await.unwrap();
    let mut edge_f13 = edge("edge-secret", Some(2), None, &["pov_secret_keeper"]);
    edge_f13.predicate = "guards".into();
    edge_f13.target_id = "玄铁剑".into();
    edge_f13.digest = "digest_never_searchable".into();
    store.upsert_edge(edge_f13).await.unwrap();

    for leaked_q in ["pov_secret_keeper", "digest_never_searchable"] {
        let leak_resp = canon_search_impl(
            &state,
            pid.clone(),
            leaked_q.into(),
            None,
            None,
            None,
            Some(10),
            None,
        )
        .await
        .unwrap();
        assert!(
            leak_resp.hits.is_empty(),
            "F-13 敏感词 `{leaked_q}` 禁止经 FTS/LIKE 召回: {:?}",
            leak_resp.hits
        );
    }
}

#[tokio::test]
async fn canon_search_recalls_both_v5_and_legacy_v4_null_fts_rows_without_f13_leak() {
    use crate::canon::search::CanonSearch;
    use crate::canon::store_state::{edges_schema, entities_schema, opt_str};
    use crate::canon::types::{CANON_TABLE_EDGES, CANON_TABLE_ENTITIES};
    use arrow_array::{
        BooleanArray, Float32Array, Int32Array, Int64Array, RecordBatch, StringArray,
    };
    use std::sync::Arc;

    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    // 1. 写入带 fts_text 的 v5 新行
    let mut v5_ent = CanonEntity::new("ent-v5", "character", "玄剑宗新弟子", 1);
    v5_ent.wish = vec!["修行青莲剑诀".into()];
    canon_upsert_entities_impl(&state, pid.clone(), vec![v5_ent])
        .await
        .unwrap();

    // 2. 向真实 LanceDB 表直接写入 fts_text = NULL 的模拟 v4 迁移遗留行
    let search = CanonSearch::open(&pid).await.unwrap();
    let ent_table = search
        .connection()
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .unwrap();
    let mut legacy_ent = CanonEntity::new("ent-v4-null", "character", "玄剑宗遗留长老", 2);
    legacy_ent.wish = vec!["守护秘阁".into()];
    let legacy_ent_data = serde_json::to_string(&legacy_ent).unwrap();
    let legacy_ent_batch = RecordBatch::try_new(
        entities_schema(),
        vec![
            Arc::new(StringArray::from(vec![Some(legacy_ent.id.as_str())])),
            Arc::new(StringArray::from(vec![Some(
                legacy_ent.entity_type.as_str(),
            )])),
            Arc::new(StringArray::from(vec![Some(
                legacy_ent.canonical_name.as_str(),
            )])),
            Arc::new(Int32Array::from(vec![Some(legacy_ent.first_seen_chapter)])),
            Arc::new(Int32Array::from(vec![legacy_ent.valid_at])),
            Arc::new(Int32Array::from(vec![legacy_ent.invalid_at])),
            Arc::new(BooleanArray::from(vec![Some(legacy_ent.archived)])),
            Arc::new(StringArray::from(vec![opt_str(
                &legacy_ent.embedding_model,
            )])),
            Arc::new(StringArray::from(vec![opt_str(
                &legacy_ent.embedding_version,
            )])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec![Some(legacy_ent_data.as_str())])),
        ],
    )
    .unwrap();
    ent_table
        .add(vec![legacy_ent_batch])
        .execute()
        .await
        .unwrap();

    // 3. 向 edges 表写入 fts_text = NULL 且包含敏感 known_by / digest 的遗留边
    let edge_table = search
        .connection()
        .open_table(CANON_TABLE_EDGES)
        .execute()
        .await
        .unwrap();
    let mut legacy_edge = edge("edge-v4-null", Some(2), None, &["legacy_secret_pov"]);
    legacy_edge.source_id = "ent-v4-null".into();
    legacy_edge.predicate = "belongs_to".into();
    legacy_edge.target_id = "玄剑宗".into();
    legacy_edge.digest = "legacy_secret_digest".into();
    let legacy_edge_data = serde_json::to_string(&legacy_edge).unwrap();
    let legacy_edge_batch = RecordBatch::try_new(
        edges_schema(),
        vec![
            Arc::new(StringArray::from(vec![Some(legacy_edge.id.as_str())])),
            Arc::new(StringArray::from(vec![Some(
                legacy_edge.source_id.as_str(),
            )])),
            Arc::new(StringArray::from(vec![Some(
                legacy_edge.target_id.as_str(),
            )])),
            Arc::new(StringArray::from(vec![Some(
                legacy_edge.predicate.as_str(),
            )])),
            Arc::new(StringArray::from(vec![Some(
                legacy_edge.edge_kind.as_str(),
            )])),
            Arc::new(Int32Array::from(vec![legacy_edge.valid_at])),
            Arc::new(Int32Array::from(vec![legacy_edge.invalid_at])),
            Arc::new(Int32Array::from(vec![legacy_edge.reference_time])),
            Arc::new(Int32Array::from(vec![legacy_edge.revealed_at])),
            Arc::new(Float32Array::from(vec![legacy_edge.confidence])),
            Arc::new(Int32Array::from(vec![legacy_edge.source_chapter])),
            Arc::new(StringArray::from(vec![Some(legacy_edge.digest.as_str())])),
            Arc::new(BooleanArray::from(vec![Some(legacy_edge.archived)])),
            Arc::new(Int64Array::from(vec![legacy_edge.created_at])),
            Arc::new(Int64Array::from(vec![legacy_edge.expired_at])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec![Some(legacy_edge_data.as_str())])),
        ],
    )
    .unwrap();
    edge_table
        .add(vec![legacy_edge_batch])
        .execute()
        .await
        .unwrap();

    // 搜索「玄剑宗」：v5 与 v4 NULL 行必须同时被召回，不得静默漏召
    let resp = canon_search_impl(
        &state,
        pid.clone(),
        "玄剑宗".into(),
        None,
        None,
        None,
        Some(10),
        None,
    )
    .await
    .unwrap();
    let ids: Vec<&str> = resp.hits.iter().map(|h| h.id.as_str()).collect();
    assert!(
        ids.contains(&"ent-v5"),
        "mixed table should still recall v5 row: {ids:?}"
    );
    assert!(
        ids.contains(&"ent-v4-null"),
        "mixed table should also recall legacy v4 fts_text IS NULL row: {ids:?}"
    );
    assert!(
        ids.contains(&"edge-v4-null"),
        "mixed table should also recall legacy v4 edge row on safe fields: {ids:?}"
    );

    // 搜索遗留行敏感字段：必须被 row_matches_safe_fts 拦下
    for leaked_q in ["legacy_secret_pov", "legacy_secret_digest"] {
        let leak = canon_search_impl(
            &state,
            pid.clone(),
            leaked_q.into(),
            None,
            None,
            None,
            Some(10),
            None,
        )
        .await
        .unwrap();
        assert!(
            leak.hits.is_empty(),
            "legacy fts_text IS NULL row must never leak `{leaked_q}`: {:?}",
            leak.hits
        );
    }
}

#[test]
fn canon_ipc_scope_guard_rejects_unregistered_project() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();

    let err_cmd = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(canon_rerank_local(
            "test query".into(),
            vec![],
            None,
            Some(pid.clone()),
            None,
            Some(true),
        ))
    })
    .expect_err("unregistered canon_rerank_local model_path must fail fs_scope");
    assert!(err_cmd.contains("FS_SCOPE_DENIED"), "got: {err_cmd}");

    let err_read = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(assert_canon_project_scope(
            &pid,
            crate::fs_scope::Access::Read,
        ))
    })
    .expect_err("unregistered read canon scope must fail fs_scope");
    assert!(err_read.contains("FS_SCOPE_DENIED"), "got: {err_read}");

    let err_write = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(assert_canon_project_scope(
            &pid,
            crate::fs_scope::Access::Write,
        ))
    })
    .expect_err("unregistered write canon scope must fail fs_scope");
    assert!(err_write.contains("FS_SCOPE_DENIED"), "got: {err_write}");
}

#[tokio::test]
async fn canon_search_with_budget_reports_graph_truncation_and_recovers_on_normal_budget() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    canon_upsert_entities_impl(
        &state,
        pid.clone(),
        vec![
            CanonEntity::new("ent-seed", "character", "沈青", 1),
            CanonEntity::new("ent-neighbor", "location", "静水阁", 1),
        ],
    )
    .await
    .unwrap();
    let store = CanonStore::open(&pid).await.unwrap();
    let mut link = edge("edge-link", Some(1), None, &["沈青"]);
    link.source_id = "ent-seed".into();
    link.target_id = "ent-neighbor".into();
    link.predicate = "居于".into();
    store.upsert_edge(link).await.unwrap();

    // 0ms 预算触发图检索截断声明，同时保留直接 FTS 命中且不污染后续正常缓存
    let degraded = canon_search_with_budget_impl(
        &state,
        pid.clone(),
        "沈青".into(),
        None,
        None,
        None,
        Some(5),
        Some(0),
    )
    .await
    .unwrap();
    assert!(degraded.graph_truncated);
    assert!(degraded
        .truncation_reason
        .as_deref()
        .is_some_and(|r| !r.is_empty()));
    assert!(degraded.hits.iter().any(|h| h.id == "ent-seed"));

    // 默认 500ms 预算内完整返回并带出图邻接实体，且无截断
    let full = canon_search_with_budget_impl(
        &state,
        pid.clone(),
        "沈青".into(),
        None,
        None,
        None,
        Some(5),
        None,
    )
    .await
    .unwrap();
    assert!(!full.graph_truncated);
    assert_eq!(full.truncation_reason, None);
    assert!(full.hits.iter().any(|h| h.id == "ent-seed"));
    assert!(full.hits.iter().any(|h| h.id == "ent-neighbor"));
}

#[test]
fn canon_rerank_local_enforces_fs_scope_and_runs_blocking_off_executor() {
    let dir = tmp_project();
    let outside_model = dir.join("model.onnx");

    let denied = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(canon_rerank_local(
            "玄铁钥匙".into(),
            vec![LocalRerankCandidate {
                id: "c1".into(),
                title: "线索".into(),
                snippet: "暗格里藏着玄铁钥匙。".into(),
                source: None,
                path: None,
                embedding: None,
            }],
            None,
            Some(outside_model.to_string_lossy().to_string()),
            Some(2000),
            Some(true),
        ))
    })
    .expect_err("unregistered model_path must be rejected by fs_scope");
    assert!(denied.contains("FS_SCOPE_DENIED"), "got: {denied}");

    let ok = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(canon_rerank_local(
            "玄铁钥匙".into(),
            vec![LocalRerankCandidate {
                id: "c1".into(),
                title: "线索".into(),
                snippet: "暗格里藏着玄铁钥匙。".into(),
                source: None,
                path: None,
                embedding: None,
            }],
            None,
            None,
            Some(2000),
            Some(true),
        ))
    })
    .expect("None model_path must succeed via spawn_blocking");
    assert_eq!(ok.ordered_ids, vec!["c1"]);
}

#[test]
fn all_canon_tauri_commands_wrap_run_guarded_async_and_app_lock() {
    let src = include_str!("commands.rs");
    let prod_section = src.split("\nmod tests {").next().unwrap_or(src);
    let lines: Vec<&str> = prod_section.lines().collect();
    let attr_indices: Vec<usize> = lines
        .iter()
        .enumerate()
        .filter_map(|(idx, line)| (line.trim() == "#[tauri::command]").then_some(idx))
        .collect();
    assert_eq!(
        attr_indices.len(),
        12,
        "expected 12 #[tauri::command] entries in canon/commands.rs"
    );
    for (pos, &start) in attr_indices.iter().enumerate() {
        let end = attr_indices.get(pos + 1).copied().unwrap_or(lines.len());
        let block = lines[start..end].join("\n");
        assert!(
            block.contains("crate::panic_guard::run_guarded_async"),
            "missing run_guarded_async in block: {block}"
        );
        assert!(
            block.contains("crate::app_lock::require_unlocked_async"),
            "missing require_unlocked_async in block: {block}"
        );
    }
}

#[test]
fn canon_command_state_enforces_bounded_lru_capacity_and_preserves_active_locks() {
    let state = CanonCommandState::default();
    let active_p0_lock = state.write_lock("/tmp/canon-lru-p00");

    for i in 0..MAX_CANON_STATE_PROJECTS {
        let pid = format!("/tmp/canon-lru-p{i:02}");
        state.set_revision(&pid, (i + 1) as u64);
        let _ = state.write_lock(&pid);
        let _ = state.record_writes_and_should_compact(&pid, 1);
        let key = CacheKey {
            filter_canonical: format!("{{\"q\":\"{i}\"}}"),
            at_chapter: None,
            canon_revision: (i + 1) as u64,
        };
        state.put_cached_search(&pid, key, Vec::new(), Vec::new());
    }

    // 刷新 p00 的访问时间，使 p01 成为最久未访问淘汰目标
    assert_eq!(state.current_revision("/tmp/canon-lru-p00"), 1);
    assert!(state.is_loaded("/tmp/canon-lru-p00"));

    for i in MAX_CANON_STATE_PROJECTS..(MAX_CANON_STATE_PROJECTS + 8) {
        let pid = format!("/tmp/canon-lru-p{i:02}");
        state.set_revision(&pid, (i + 1) as u64);
        let _ = state.write_lock(&pid);
        let _ = state.record_writes_and_should_compact(&pid, 1);
        let key = CacheKey {
            filter_canonical: format!("{{\"q\":\"{i}\"}}"),
            at_chapter: None,
            canon_revision: (i + 1) as u64,
        };
        state.put_cached_search(&pid, key, Vec::new(), Vec::new());
    }

    let (revs, loaded, locks, writes, caches) = state.state_sizes_for_test();
    assert_eq!(revs, MAX_CANON_STATE_PROJECTS);
    assert_eq!(loaded, MAX_CANON_STATE_PROJECTS);
    assert_eq!(locks, MAX_CANON_STATE_PROJECTS);
    assert_eq!(writes, MAX_CANON_STATE_PROJECTS);
    assert_eq!(caches, MAX_CANON_STATE_PROJECTS);

    // 被刷新过的 p00 存活，最早未访问的 p01 已被同步淘汰
    assert!(state.is_loaded("/tmp/canon-lru-p00"));
    assert_eq!(state.current_revision("/tmp/canon-lru-p00"), 1);
    assert!(!state.is_loaded("/tmp/canon-lru-p01"));
    assert_eq!(state.current_revision("/tmp/canon-lru-p01"), 0);

    // 外部持有的 p00 写锁绝不被淘汰，再次获取必须返回同一 Arc 实例
    let fetched_p0_lock = state.write_lock("/tmp/canon-lru-p00");
    assert!(Arc::ptr_eq(&active_p0_lock, &fetched_p0_lock));
    drop(fetched_p0_lock);
    drop(active_p0_lock);
}

#[tokio::test]
async fn canon_search_pov_filters_restricted_edges_isolates_cache_and_preserves_f13() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();
    let store = CanonStore::open(&pid).await.unwrap();

    // 实体：用于验证无 known_by 限制的实体始终可见，且图邻域扩展不跨越受限边
    let ent_seed = crate::canon::types::CanonEntity::new("ent-seed", "character", "星辰殿主", 1);
    let ent_secret =
        crate::canon::types::CanonEntity::new("ent-secret-vault", "location", "暗月密库", 1);
    let ent_public =
        crate::canon::types::CanonEntity::new("ent-public-hall", "location", "凌霄大殿", 1);
    store.upsert_entity(ent_seed).await.unwrap();
    store.upsert_entity(ent_secret).await.unwrap();
    store.upsert_entity(ent_public).await.unwrap();

    let mut e_alice = edge("edge-secret-alice", Some(1), None, &["alice"]);
    e_alice.source_id = "ent-seed".into();
    e_alice.target_id = "ent-secret-vault".into();
    e_alice.predicate = "guards_relic_token".into();
    e_alice.digest = "digest-alice-secret".into();
    store.upsert_edge(e_alice).await.unwrap();

    let mut e_wild = edge("edge-wildcard", Some(1), None, &["*"]);
    e_wild.source_id = "ent-seed".into();
    e_wild.target_id = "ent-public-hall".into();
    e_wild.predicate = "guards_relic_token".into();
    store.upsert_edge(e_wild).await.unwrap();

    let mut e_open = edge("edge-open", Some(1), None, &[]);
    e_open.source_id = "ent-seed".into();
    e_open.target_id = "ent-public-hall".into();
    e_open.predicate = "guards_relic_token".into();
    store.upsert_edge(e_open).await.unwrap();

    // (a) pov = alice 可见受限边 + 通配边 + 空 known_by 边
    let alice_resp = canon_search_with_pov_impl(
        &state,
        pid.clone(),
        "guards_relic_token".into(),
        Some("edge".into()),
        None,
        None,
        Some(10),
        Some(500),
        None,
        Some("alice".into()),
    )
    .await
    .unwrap();
    assert!(!alice_resp.cache_hit);
    let alice_ids: Vec<&str> = alice_resp.hits.iter().map(|h| h.id.as_str()).collect();
    assert!(alice_ids.contains(&"edge-secret-alice"), "{alice_ids:?}");
    assert!(alice_ids.contains(&"edge-wildcard"), "{alice_ids:?}");
    assert!(alice_ids.contains(&"edge-open"), "{alice_ids:?}");

    // (b) & (c) 紧接着查 pov = bob 必须 cache miss 且排除 alice 受限边，同时保留 "*" 与空 known_by
    let bob_resp = canon_search_with_pov_impl(
        &state,
        pid.clone(),
        "guards_relic_token".into(),
        Some("edge".into()),
        None,
        None,
        Some(10),
        Some(500),
        None,
        Some("bob".into()),
    )
    .await
    .unwrap();
    assert!(!bob_resp.cache_hit, "alice 缓存绝不能泄露给 bob");
    let bob_ids: Vec<&str> = bob_resp.hits.iter().map(|h| h.id.as_str()).collect();
    assert!(!bob_ids.contains(&"edge-secret-alice"), "{bob_ids:?}");
    assert!(bob_ids.contains(&"edge-wildcard"), "{bob_ids:?}");
    assert!(bob_ids.contains(&"edge-open"), "{bob_ids:?}");

    // 归一化空白后再次查 "  alice  " 应命中 alice 缓存；再次查 "bob" 应命中 bob 缓存
    let alice_cached = canon_search_with_pov_impl(
        &state,
        pid.clone(),
        "guards_relic_token".into(),
        Some("edge".into()),
        None,
        None,
        Some(10),
        Some(500),
        None,
        Some("  alice  ".into()),
    )
    .await
    .unwrap();
    assert!(alice_cached.cache_hit);
    assert!(alice_cached
        .hits
        .iter()
        .any(|h| h.id == "edge-secret-alice"));

    let bob_cached = canon_search_with_pov_impl(
        &state,
        pid.clone(),
        "guards_relic_token".into(),
        Some("edge".into()),
        None,
        None,
        Some(10),
        Some(500),
        None,
        Some("bob".into()),
    )
    .await
    .unwrap();
    assert!(bob_cached.cache_hit);
    assert!(!bob_cached.hits.iter().any(|h| h.id == "edge-secret-alice"));

    // pov = None（或纯空白）返回全部边（向后兼容）
    let none_resp = canon_search_with_pov_impl(
        &state,
        pid.clone(),
        "guards_relic_token".into(),
        Some("edge".into()),
        None,
        None,
        Some(10),
        Some(500),
        None,
        None,
    )
    .await
    .unwrap();
    assert!(!none_resp.cache_hit);
    assert!(none_resp.hits.iter().any(|h| h.id == "edge-secret-alice"));

    // 图邻域扩展：bob 搜索 ent-seed 时不能经由 alice 专属边扩展出 ent-secret-vault
    let bob_graph = canon_search_with_pov_impl(
        &state,
        pid.clone(),
        "星辰殿主".into(),
        None,
        None,
        None,
        Some(10),
        Some(500),
        None,
        Some("bob".into()),
    )
    .await
    .unwrap();
    let bob_graph_ids: Vec<&str> = bob_graph.hits.iter().map(|h| h.id.as_str()).collect();
    assert!(bob_graph_ids.contains(&"ent-seed"), "{bob_graph_ids:?}");
    assert!(
        bob_graph_ids.contains(&"ent-public-hall"),
        "{bob_graph_ids:?}"
    );
    assert!(
        !bob_graph_ids.contains(&"ent-secret-vault"),
        "图邻域扩展不得跨越受限边: {bob_graph_ids:?}"
    );

    // (d) 严守 F-13：所有序列化响应绝不含 "known_by" 或 digest
    for resp in [&alice_resp, &bob_resp, &none_resp, &bob_graph] {
        let json = serde_json::to_string(resp).unwrap();
        assert!(!json.contains("known_by"), "F-13 violation: {json}");
        assert!(
            !json.contains("digest-alice-secret"),
            "F-13 violation: {json}"
        );
    }
}

#[test]
fn project_search_cache_evicts_only_lru_entry_on_capacity() {
    let make_key = |q: &str, rev: u64| CacheKey {
        filter_canonical: q.to_string(),
        at_chapter: Some(1),
        canon_revision: rev,
    };
    let make_hit = |id: &str| {
        vec![CanonSearchHit {
            id: id.to_string(),
            kind: "entity".to_string(),
            entity_type: "character".to_string(),
            title: id.to_string(),
            snippet: String::new(),
            reference_chapter: Some(1),
            score: 1.0,
            temporal_status: None,
        }]
    };

    let mut cache = ProjectSearchCache::with_capacity(2);
    let k1 = make_key("alpha", 1);
    let k2 = make_key("beta", 1);
    let k3 = make_key("gamma", 1);

    cache.put(k1.clone(), Vec::new(), make_hit("h1"));
    cache.put(k2.clone(), Vec::new(), make_hit("h2"));
    // 访问 k1 刷新 LRU 序号，使 k2 成为最久未访问条目。
    assert_eq!(cache.get(&k1).unwrap()[0].id, "h1");

    cache.put(k3.clone(), Vec::new(), make_hit("h3"));
    assert_eq!(cache.hits_by_key.len(), 2);
    assert_eq!(cache.query_cache.len(), 2);
    assert!(cache.get(&k2).is_none(), "LRU entry k2 must be evicted");
    assert_eq!(cache.get(&k1).unwrap()[0].id, "h1");
    assert_eq!(cache.get(&k3).unwrap()[0].id, "h3");

    // 覆盖既有键不触发淘汰，且 revision 变化后旧 revision 未命中。
    let k1_v2 = make_key("alpha", 2);
    cache.put(k1_v2.clone(), Vec::new(), make_hit("h1-v2"));
    assert_eq!(cache.hits_by_key.len(), 2);
    assert!(cache.get(&k1).is_none());
    assert_eq!(cache.get(&k1_v2).unwrap()[0].id, "h1-v2");
    assert_eq!(cache.get(&k3).unwrap()[0].id, "h3");
}

#[test]
fn normalize_project_key_covers_empty_whitespace_and_drive_roots() {
    assert_eq!(normalize_project_key(""), "");
    assert_eq!(normalize_project_key("   \t  "), "");
    assert_eq!(normalize_project_key("/"), "/");
    assert_eq!(normalize_project_key("///"), "/");
    #[cfg(windows)]
    {
        assert_eq!(normalize_project_key("C:/"), "c:/");
        assert_eq!(normalize_project_key(r"C:\"), "c:/");
        assert_eq!(normalize_project_key(r"\\?\C:\\"), "c:/");
    }
    #[cfg(not(windows))]
    {
        assert_eq!(normalize_project_key("C:/"), "C:/");
        assert_eq!(normalize_project_key("C:\\"), "C:/");
        assert_eq!(normalize_project_key("//?/C://"), "C:/");
    }
}

#[test]
fn evict_lru_and_project_search_cache_cover_tie_breakers_and_edge_branches() {
    // 1) evict_lru_map_entry：同 seq 字典序 tie-break + 全不可淘汰返回 None。
    let mut m: HashMap<String, (u64, bool)> = HashMap::new();
    m.insert("b".to_string(), (1, true));
    m.insert("a".to_string(), (1, true));
    let victim = evict_lru_map_entry(&mut m, 2, "c", |&(seq, _)| seq, |&(_, ok)| ok);
    assert_eq!(victim.as_deref(), Some("a"));
    m.insert("a".to_string(), (1, false));
    m.insert("b".to_string(), (1, false));
    assert_eq!(
        evict_lru_map_entry(&mut m, 2, "c", |&(seq, _)| seq, |&(_, ok)| ok),
        None
    );

    // 2) ProjectSearchCache::put 同 seq 字典序 tie-break + get 缺 slot / revision 不一致分支。
    let make_key = |q: &str, rev: u64| CacheKey {
        filter_canonical: q.to_string(),
        at_chapter: Some(1),
        canon_revision: rev,
    };
    let make_hit = |id: &str| {
        vec![CanonSearchHit {
            id: id.to_string(),
            kind: "entity".to_string(),
            entity_type: "character".to_string(),
            title: id.to_string(),
            snippet: String::new(),
            reference_chapter: Some(1),
            score: 1.0,
            temporal_status: None,
        }]
    };
    let mut cache = ProjectSearchCache::with_capacity(2);
    let ka = make_key("alpha", 1);
    let kb = make_key("beta", 1);
    let kc = make_key("gamma", 1);
    cache.put(ka.clone(), Vec::new(), make_hit("ha"));
    cache.put(kb.clone(), Vec::new(), make_hit("hb"));
    for entry in cache.hits_by_key.values_mut() {
        entry.1 = 5;
    }
    cache.put(kc.clone(), Vec::new(), make_hit("hc"));
    assert!(!cache
        .hits_by_key
        .contains_key(&("alpha".to_string(), Some(1))));
    assert!(cache
        .hits_by_key
        .contains_key(&("beta".to_string(), Some(1))));

    // 手动制造 hits_by_key 缺失与 revision 不一致。
    cache.hits_by_key.remove(&("beta".to_string(), Some(1)));
    assert!(cache.get(&kb).is_none());
    if let Some(entry) = cache.hits_by_key.get_mut(&("gamma".to_string(), Some(1))) {
        entry.0 = 99;
    }
    assert!(cache.get(&kc).is_none());
}

#[tokio::test]
async fn canon_command_state_compaction_flags_factories_and_eviction_edges() {
    let state = CanonCommandState::default();
    assert!(!state.record_writes_and_should_compact("/tmp/zero-delta", 0));

    // try_acquire_compaction_flag：首次成功，重复返回 None，超上限淘汰空闲标志但保留在途标志。
    let p0_flag = state
        .try_acquire_compaction_flag("/tmp/compact-00")
        .expect("first acquire");
    assert!(state
        .try_acquire_compaction_flag("/tmp/compact-00")
        .is_none());
    for i in 1..MAX_CANON_STATE_PROJECTS {
        let pid = format!("/tmp/compact-{i:02}");
        let f = state.try_acquire_compaction_flag(&pid).expect("acquire");
        if i % 2 == 1 {
            f.store(false, Ordering::Release);
        }
    }
    let extra = state
        .try_acquire_compaction_flag("/tmp/compact-extra")
        .expect("evict idle and acquire");
    assert!(extra.load(Ordering::Acquire));
    // invalidate_project：空闲标志移除，在途标志保留。
    let idle_pid = "/tmp/compact-idle-invalidate";
    let idle_flag = state.try_acquire_compaction_flag(idle_pid).unwrap();
    idle_flag.store(false, Ordering::Release);
    state.invalidate_project(idle_pid);
    assert!(!state
        .lock_compacting()
        .contains_key(&normalize_project_key(idle_pid)));
    state.invalidate_project("/tmp/compact-00");
    assert!(state
        .lock_compacting()
        .contains_key(&normalize_project_key("/tmp/compact-00")));
    p0_flag.store(false, Ordering::Release);

    // evict_loaded_and_revisions：仅 revs 超限时触发独立淘汰循环。
    let mut loaded = HashMap::new();
    let mut revs = HashMap::new();
    for i in 0..MAX_CANON_STATE_PROJECTS {
        revs.insert(format!("/tmp/rev-{i:02}"), (i as u64, i as u64));
    }
    CanonCommandState::evict_loaded_and_revisions(&mut loaded, &mut revs, "/tmp/rev-new");
    assert_eq!(revs.len(), MAX_CANON_STATE_PROJECTS - 1);

    // bump_revision 超上限淘汰循环。
    for i in 0..(MAX_CANON_STATE_PROJECTS + 2) {
        let _ = state.bump_revision(&format!("/tmp/bump-{i:02}"));
    }

    // poisoned query_caches + compacting 恢复。
    let poison_state = Arc::new(CanonCommandState::default());
    let bg = Arc::clone(&poison_state);
    let _ = std::thread::spawn(move || {
        let _qc = bg.inner.query_caches.lock().unwrap();
        let _cp = bg.inner.compacting.lock().unwrap();
        panic!("poison query_caches and compacting");
    })
    .join();
    assert!(poison_state.inner.query_caches.is_poisoned());
    assert!(poison_state.inner.compacting.is_poisoned());
    poison_state.invalidate_project("/tmp/poison-qc");

    // 自定义 backend_factory / invalidator 与 lazy_load_revision 命中已加载分支。
    let backend = Arc::new(crate::canon::backend::InMemoryCanonBackend::new());
    let backend_for_factory = Arc::clone(&backend);
    let factory: crate::canon::backend::CanonBackendFactory = Arc::new(move |_pid| {
        let b = Arc::clone(&backend_for_factory);
        Box::pin(async move { Ok(b as Arc<dyn CanonStorageBackend>) })
    });
    let invalidations = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let inv_counter = Arc::clone(&invalidations);
    let invalidator: crate::canon::backend::CanonBackendInvalidator = Arc::new(move |_pid| {
        inv_counter.fetch_add(1, Ordering::Relaxed);
    });
    let custom_state =
        CanonCommandState::with_backend_factory_and_invalidator(Arc::clone(&factory), invalidator);
    let opened = custom_state.open_backend("/tmp/custom-proj").await.unwrap();
    assert_eq!(opened.backend_name(), "in_memory");
    custom_state
        .lazy_load_revision("/tmp/custom-proj", opened.as_ref())
        .await
        .unwrap();
    // 第二次命中已加载快路径。
    custom_state
        .lazy_load_revision("/tmp/custom-proj", opened.as_ref())
        .await
        .unwrap();
    custom_state.invalidate_project("/tmp/custom-proj");
    assert_eq!(invalidations.load(Ordering::Relaxed), 1);

    let factory_only = CanonCommandState::with_backend_factory(factory);
    factory_only.invalidate_project("/tmp/factory-only-proj");
}

#[test]
fn ipc_all_12_canon_commands_roundtrip_and_enforce_app_lock() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};
    use tauri::Manager;

    let _serial = global_test_serial();
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir).expect("grant temp canon project");

    let backend = Arc::new(crate::canon::backend::InMemoryCanonBackend::new());
    let factory_backend = Arc::clone(&backend);
    let factory: crate::canon::backend::CanonBackendFactory = Arc::new(move |_pid| {
        let b = Arc::clone(&factory_backend);
        Box::pin(async move { Ok(b as Arc<dyn CanonStorageBackend>) })
    });
    let invalidator: crate::canon::backend::CanonBackendInvalidator = Arc::new(|_pid| {});
    let managed_state =
        CanonCommandState::with_backend_factory_and_invalidator(factory, invalidator);

    let (app, win) = build_mock_app(|b| {
        b.manage(managed_state)
            .invoke_handler(tauri::generate_handler![
                canon_upsert_entities,
                canon_query,
                canon_query_batch,
                canon_facts_known_by,
                canon_ingest_episode,
                canon_supersede_edges,
                canon_query_episodes,
                canon_get_revision,
                canon_save_divergence_trace,
                canon_load_divergence_trace,
                canon_search,
                canon_rerank_local,
            ])
    });

    // 1) 全 12 个 IPC 命令端到端调用。
    let ent = CanonEntity::new("ent-1", "character", "林渊", 1);
    let upsert_res = invoke_ipc_json(
        &win,
        "canon_upsert_entities",
        serde_json::json!({
            "projectId": pid,
            "entities": [ent],
        }),
    )
    .expect("canon_upsert_entities ipc");
    assert_eq!(upsert_res["upserted"], 1);

    let ep = CanonEpisode::new("ep-1", 1, "ent-1", "dig-ep-1");
    let ingest_res = invoke_ipc_json(
        &win,
        "canon_ingest_episode",
        serde_json::json!({
            "projectId": pid,
            "episode": ep,
        }),
    )
    .expect("canon_ingest_episode ipc");
    assert_eq!(ingest_res["inserted"], true);

    let mut new_edge = edge("e-ipc-1", Some(1), None, &["ent-1"]);
    new_edge.source_id = "ent-1".into();
    new_edge.target_id = "ent-2".into();
    new_edge.predicate = "holds".into();
    let sup_req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 1,
        new_edges: vec![new_edge],
        caused_by: None,
    };
    let sup_res = invoke_ipc_json(
        &win,
        "canon_supersede_edges",
        serde_json::json!({
            "projectId": pid,
            "request": sup_req,
        }),
    )
    .expect("canon_supersede_edges ipc");
    assert_eq!(sup_res["result"]["inserted"], 1);

    let query_res = invoke_ipc_json(
        &win,
        "canon_query",
        serde_json::json!({
            "projectId": pid,
            "filter": CanonEdgeFilter::default(),
        }),
    )
    .expect("canon_query ipc");
    assert_eq!(query_res["total"], 1);

    let batch_res = invoke_ipc_json(
        &win,
        "canon_query_batch",
        serde_json::json!({
            "projectId": pid,
            "filters": [CanonEdgeFilter::default()],
        }),
    )
    .expect("canon_query_batch ipc");
    assert_eq!(batch_res["results"].as_array().unwrap().len(), 1);

    let pov_res = invoke_ipc_json(
        &win,
        "canon_facts_known_by",
        serde_json::json!({
            "projectId": pid,
            "pov": "ent-1",
            "atChapter": 1,
            "includeInvalidated": false,
            "offset": 0,
            "limit": 10,
        }),
    )
    .expect("canon_facts_known_by ipc");
    assert_eq!(pov_res["edges"].as_array().unwrap().len(), 1);

    let eps_res = invoke_ipc_json(
        &win,
        "canon_query_episodes",
        serde_json::json!({
            "projectId": pid,
            "chapterNumber": 1,
            "offset": 0,
            "limit": 10,
        }),
    )
    .expect("canon_query_episodes ipc");
    assert_eq!(eps_res["total"], 1);

    let rev_res = invoke_ipc_json(
        &win,
        "canon_get_revision",
        serde_json::json!({ "projectId": pid }),
    )
    .expect("canon_get_revision ipc");
    assert!(rev_res["max_revision"].as_u64().unwrap() >= 2);

    invoke_ipc_json(
        &win,
        "canon_save_divergence_trace",
        serde_json::json!({
            "projectId": pid,
            "traceJson": "{\"ok\":true}",
        }),
    )
    .expect("canon_save_divergence_trace ipc");

    let trace_res = invoke_ipc_json(
        &win,
        "canon_load_divergence_trace",
        serde_json::json!({ "projectId": pid }),
    )
    .expect("canon_load_divergence_trace ipc");
    assert_eq!(trace_res.as_str(), Some("{\"ok\":true}"));

    let search_res = invoke_ipc_json(
        &win,
        "canon_search",
        serde_json::json!({
            "projectId": pid,
            "query": "林渊",
            "entityType": null,
            "chapterMin": null,
            "chapterMax": null,
            "limit": 5,
            "budgetMs": 500,
            "queryEmbedding": null,
            "povCharacter": "ent-1",
        }),
    )
    .expect("canon_search ipc");
    assert!(search_res["hits"].is_array());

    let rerank_res = invoke_ipc_json(
        &win,
        "canon_rerank_local",
        serde_json::json!({
            "query": "玄铁钥匙",
            "candidates": [{
                "id": "c1",
                "title": "线索",
                "snippet": "暗格里藏着玄铁钥匙。",
                "source": null,
                "path": null,
                "embedding": null
            }],
            "queryEmbedding": null,
            "modelPath": "   ",
            "timeoutMs": 2000,
            "localFilesOnly": true
        }),
    )
    .expect("canon_rerank_local ipc");
    assert_eq!(rerank_res["ordered_ids"], serde_json::json!(["c1"]));

    // 2) 锁定状态下全部 12 个命令必须被 app_lock 拒绝。
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");
    let state_ref = app.state::<CanonCommandState>();
    let pid_locked = pid.clone();
    rt.block_on(async move {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        for (name, res) in [
            (
                "canon_upsert_entities",
                canon_upsert_entities(state_ref.clone(), pid_locked.clone(), vec![])
                    .await
                    .err(),
            ),
            (
                "canon_query",
                canon_query(
                    state_ref.clone(),
                    pid_locked.clone(),
                    CanonEdgeFilter::default(),
                )
                .await
                .err(),
            ),
            (
                "canon_query_batch",
                canon_query_batch(state_ref.clone(), pid_locked.clone(), vec![])
                    .await
                    .err(),
            ),
            (
                "canon_facts_known_by",
                canon_facts_known_by(
                    state_ref.clone(),
                    pid_locked.clone(),
                    "ent-1".into(),
                    None,
                    None,
                    None,
                    None,
                )
                .await
                .err(),
            ),
            (
                "canon_ingest_episode",
                canon_ingest_episode(
                    state_ref.clone(),
                    pid_locked.clone(),
                    CanonEpisode::new("ep-lock", 1, "ent-1", "d"),
                )
                .await
                .err(),
            ),
            (
                "canon_supersede_edges",
                canon_supersede_edges(
                    state_ref.clone(),
                    pid_locked.clone(),
                    SupersedeRequest {
                        old_edge_ids: vec![],
                        cap_chapter: 1,
                        new_edges: vec![],
                        caused_by: None,
                    },
                )
                .await
                .err(),
            ),
            (
                "canon_query_episodes",
                canon_query_episodes(state_ref.clone(), pid_locked.clone(), 1, None, None)
                    .await
                    .err(),
            ),
            (
                "canon_get_revision",
                canon_get_revision(state_ref.clone(), pid_locked.clone())
                    .await
                    .err(),
            ),
            (
                "canon_save_divergence_trace",
                canon_save_divergence_trace(state_ref.clone(), pid_locked.clone(), "{}".into())
                    .await
                    .err(),
            ),
            (
                "canon_load_divergence_trace",
                canon_load_divergence_trace(state_ref.clone(), pid_locked.clone())
                    .await
                    .err(),
            ),
            (
                "canon_search",
                canon_search(
                    state_ref,
                    pid_locked,
                    "q".into(),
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
                .err(),
            ),
            (
                "canon_rerank_local",
                canon_rerank_local("q".into(), vec![], None, None, None, None)
                    .await
                    .err(),
            ),
        ] {
            let msg = res.unwrap_or_else(|| panic!("{name} must reject when locked"));
            assert!(msg.contains("[app_lock]"), "{name} got: {msg}");
        }
    });
}

struct FailLoadRevBackend(crate::canon::backend::InMemoryCanonBackend);
impl CanonStorageBackend for FailLoadRevBackend {
    fn backend_name(&self) -> &'static str {
        "fail_load_rev"
    }
    fn schema_version(&self) -> crate::canon::types::SchemaVersion {
        self.0.schema_version()
    }
    fn upsert_entities<'a>(
        &'a self,
        e: &'a [CanonEntity],
    ) -> crate::canon::backend::BackendFuture<'a, Result<usize, String>> {
        self.0.upsert_entities(e)
    }
    fn upsert_edge<'a>(
        &'a self,
        e: CanonEdge,
    ) -> crate::canon::backend::BackendFuture<'a, Result<(), String>> {
        self.0.upsert_edge(e)
    }
    fn query_edges<'a>(
        &'a self,
        f: &'a CanonEdgeFilter,
    ) -> crate::canon::backend::BackendFuture<'a, Result<Vec<CanonEdge>, String>> {
        self.0.query_edges(f)
    }
    fn query_edges_paged<'a>(
        &'a self,
        f: &'a CanonEdgeFilter,
    ) -> crate::canon::backend::BackendFuture<'a, Result<(Vec<CanonEdge>, usize), String>> {
        self.0.query_edges_paged(f)
    }
    fn query_episodes_by_chapter<'a>(
        &'a self,
        c: i32,
        o: Option<usize>,
        l: Option<usize>,
    ) -> crate::canon::backend::BackendFuture<'a, Result<(Vec<CanonEpisode>, usize), String>> {
        self.0.query_episodes_by_chapter(c, o, l)
    }
    fn supersede_edges<'a>(
        &'a self,
        r: SupersedeRequest,
    ) -> crate::canon::backend::BackendFuture<
        'a,
        Result<crate::canon::types::SupersedeResult, String>,
    > {
        self.0.supersede_edges(r)
    }
    fn ingest_episode<'a>(
        &'a self,
        ep: CanonEpisode,
    ) -> crate::canon::backend::BackendFuture<'a, Result<bool, String>> {
        self.0.ingest_episode(ep)
    }
    fn load_revision(&self) -> crate::canon::backend::BackendFuture<'_, Result<u64, String>> {
        Box::pin(async { Err("load rev fail".to_string()) })
    }
    fn save_revision(
        &self,
        r: u64,
    ) -> crate::canon::backend::BackendFuture<'_, Result<(), String>> {
        self.0.save_revision(r)
    }
    fn save_divergence_trace<'a>(
        &'a self,
        j: &'a str,
    ) -> crate::canon::backend::BackendFuture<'a, Result<(), String>> {
        self.0.save_divergence_trace(j)
    }
    fn load_divergence_trace(
        &self,
    ) -> crate::canon::backend::BackendFuture<'_, Result<String, String>> {
        self.0.load_divergence_trace()
    }
    fn append_canon_event<'a>(
        &'a self,
        ev: &'a mut crate::canon::types::CanonEvent,
    ) -> crate::canon::backend::BackendFuture<'a, Result<(), String>> {
        self.0.append_canon_event(ev)
    }
    fn table_version<'a>(
        &'a self,
        t: &'a str,
    ) -> crate::canon::backend::BackendFuture<'a, Result<u64, String>> {
        self.0.table_version(t)
    }
    fn rollback_table_version<'a>(
        &'a self,
        t: &'a str,
        v: u64,
        c: &'a str,
    ) -> crate::canon::backend::BackendFuture<'a, Result<(), String>> {
        self.0.rollback_table_version(t, v, c)
    }
    fn compact_tables(&self) -> crate::canon::backend::BackendFuture<'_, Result<(), String>> {
        self.0.compact_tables()
    }
    fn load_raw_rows_by_ids<'a>(
        &'a self,
        t: &'a str,
        i: &'a std::collections::HashSet<String>,
    ) -> crate::canon::backend::BackendFuture<'a, Result<(Vec<String>, bool), String>> {
        self.0.load_raw_rows_by_ids(t, i)
    }
    fn sync_entity_vectors<'a>(
        &'a self,
        r: &'a [crate::canon::backfill::CanonVectorRow],
        d: &'a [String],
    ) -> crate::canon::backend::BackendFuture<'a, Result<(), String>> {
        self.0.sync_entity_vectors(r, d)
    }
    fn recall_fts<'a>(
        &'a self,
        q: &'a str,
        e: Option<&'a str>,
        l: usize,
    ) -> crate::canon::backend::BackendFuture<
        'a,
        (Vec<crate::canon::search_scoring::RecallItem>, bool),
    > {
        self.0.recall_fts(q, e, l)
    }
    fn recall_vectors<'a>(
        &'a self,
        q: Option<&'a [f32]>,
        e: Option<&'a str>,
        c: Option<i32>,
        l: usize,
    ) -> crate::canon::backend::BackendFuture<
        'a,
        (Vec<crate::canon::search_scoring::RecallItem>, bool),
    > {
        self.0.recall_vectors(q, e, c, l)
    }
    fn query_edges_bitemporal<'a>(
        &'a self,
        f: &'a CanonEdgeFilter,
        b: &'a crate::canon::bitemporal::BitemporalFilter,
    ) -> crate::canon::backend::BackendFuture<'a, Result<Vec<CanonEdge>, String>> {
        self.0.query_edges_bitemporal(f, b)
    }
}

#[tokio::test]
async fn w3b_lazy_load_revision_propagates_backend_error() {
    let state = CanonCommandState::default();
    let backend = FailLoadRevBackend(crate::canon::backend::InMemoryCanonBackend::new());
    let err = state
        .lazy_load_revision("mem://lazy-err", &backend)
        .await
        .expect_err("lazy_load_revision must propagate error");
    assert!(err.contains("load rev fail"), "{err}");
    assert!(!state.is_loaded("mem://lazy-err"));
}
