// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn make_cand(
    id: &str,
    title: &str,
    snippet: &str,
    embedding: Option<Vec<f32>>,
) -> LocalRerankCandidate {
    LocalRerankCandidate {
        id: id.to_string(),
        title: title.to_string(),
        snippet: snippet.to_string(),
        source: None,
        path: None,
        embedding,
    }
}

#[test]
fn w3b_tokenize_windows_cosine_and_single_token_scoring() {
    // 超过 32 字符的连续 ASCII 词元切分
    let long_word = "a".repeat(40);
    let toks = tokenize_for_rerank(&long_word);
    assert_eq!(toks.len(), 2);
    assert_eq!(toks[0].len(), 32);
    assert_eq!(toks[1].len(), 8);

    // 空 token 序列滑窗返回单空窗
    let empty_wins = build_token_windows(&[], SlidingWindowConfig::default());
    assert_eq!(empty_wins, vec![(0, &[][..])]);

    // 单词元查询（无 bigram）命中窗口
    let q = vec!["dragon".to_string()];
    let w = vec!["ancient".to_string(), "dragon".to_string()];
    let s = score_token_window(&q, &w);
    assert!(s > 0.5, "unexpected score: {s}");

    // 空向量与长度不匹配返回 None
    assert!(normalized_cosine_similarity(&[], &[]).is_none());
    assert!(normalized_cosine_similarity(&[1.0, 0.0], &[1.0]).is_none());

    // 空查询 max-pooling 返回 (0.0, 0)
    let c = make_cand("c1", "title", "snippet", None);
    assert_eq!(
        score_candidate_max_pooling(&[], &c, SlidingWindowConfig::default()),
        (0.0, 0)
    );
}

#[test]
fn w3b_oversized_snippet_trailing_rolling_window_and_manifest_probe() {
    // >4096 字节长文本，关键查询词落在末尾剩余滚动窗（rolling.len() > overlap）
    let mut snippet = " filler".repeat(620); // ~4340 bytes
    snippet.push_str(" needle_alpha needle_beta ");
    snippet.push_str(&" tailtok".repeat(30));
    let cand = make_cand("long", "", &snippet, None);
    let cfg = SlidingWindowConfig {
        window_tokens: 64,
        overlap_tokens: 8,
    };
    let q = tokenize_for_rerank("needle_alpha needle_beta");
    let (score, best_idx) = score_candidate_max_pooling(&q, &cand, cfg);
    assert!(score > 0.5, "expected trailing hit, got {score}");
    assert!(
        best_idx > 0,
        "expected trailing window index, got {best_idx}"
    );

    // probe_local_model 直接指向 manifest.json 文件
    let tmp = TempDirGuard::new("nb-w3b-rerank-manifest");
    let manifest = tmp.0.join("manifest.json");
    std::fs::write(&manifest, "{}").expect("write manifest");
    let status = probe_local_model(manifest.to_str(), true);
    assert!(status.manifest_exists);
    assert!(!status.model_exists);
    assert!(!status.onnx_runtime_available);
}

#[test]
fn w3b_dense_projection_and_hybrid_rerank_edge_branches() {
    // 覆盖 ASCII→CJK 与 CJK→ASCII 切换及空输入零向量分支
    let v_mix = project_text_to_local_dense_vec("abc中文123");
    let norm: f32 = v_mix.iter().map(|x| x * x).sum::<f32>().sqrt();
    assert!((norm - 1.0).abs() < 1e-4, "norm={norm}");
    let v_empty = project_text_to_local_dense_vec("");
    assert!(v_empty.iter().all(|&x| x == 0.0));

    // 空候选集早退
    let empty_resp = rerank_local_hybrid_sync("query", &[], None, None, None, true);
    assert!(empty_resp.ordered_ids.is_empty());
    assert!(!empty_resp.partial);
    assert_eq!(empty_resp.scored_count, 0);

    // has_dense_pair == true 且另一候选向量维度不匹配
    let cands = vec![
        make_cand("ok", "sword", "iron blade", Some(vec![1.0, 0.0])),
        make_cand("bad_dim", "sword", "steel blade", Some(vec![1.0, 0.0, 0.0])),
    ];
    let q_emb = [1.0_f32, 0.0];
    let hybrid = rerank_local_hybrid_sync("sword", &cands, Some(&q_emb), None, None, true);
    assert_eq!(hybrid.provider, LOCAL_HYBRID_SEMANTIC_PROVIDER);
    assert_eq!(hybrid.scored_count, 2);
    assert_eq!(hybrid.ordered_ids[0], "ok");

    // 空白查询（offline_query_vec == None）走纯词法分支
    let ws_resp = rerank_local_hybrid_sync("   ", &cands, None, None, None, true);
    assert_eq!(ws_resp.provider, LOCAL_RERANK_PROVIDER);
    assert_eq!(ws_resp.scored_count, 2);
}
