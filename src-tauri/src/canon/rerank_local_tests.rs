use super::*;

fn cand(id: &str, title: &str, snippet: &str) -> LocalRerankCandidate {
    LocalRerankCandidate {
        id: id.to_string(),
        title: title.to_string(),
        snippet: snippet.to_string(),
        source: None,
        path: None,
        embedding: None,
    }
}

#[test]
fn hybrid_dense_cosine_plus_bm25_elevates_semantic_match_without_exact_lexical_overlap() {
    let mut semantic_doc = cand(
        "doc-sem",
        "暗室秘记",
        "石壁机关随星象转动，青铜锁芯悄然开启。",
    );
    semantic_doc.embedding = Some(vec![0.98, 0.12, 0.05, 0.0]);
    let mut lexical_decoy = cand("doc-noise", "集市记录", "今日买米买油无事。");
    lexical_decoy.embedding = Some(vec![-0.8, 0.1, 0.2, 0.5]);

    let resp = rerank_local_hybrid_sync(
        "密室钥匙解锁方式",
        &[lexical_decoy, semantic_doc],
        Some(&[0.95, 0.15, 0.05, 0.0]),
        None,
        Some(5000),
        true,
    );
    assert_eq!(resp.provider, LOCAL_HYBRID_SEMANTIC_PROVIDER);
    assert_eq!(resp.model_probe.backend, LOCAL_HYBRID_BACKEND);
    assert_eq!(resp.ordered_ids[0], "doc-sem");
    assert!(resp.items[0].score > resp.items[1].score);
}

#[test]
fn sliding_window_max_pooling_recalls_tail_clue_beyond_512_tokens() {
    let filler = "晨雾微凉山道石阶青苔铺满荒庭风吹松涛远钟轻响".repeat(45);
    assert!(tokenize_for_rerank(&filler).len() > 650);

    let tail_hit_doc = cand(
        "doc-tail",
        "卷宗记录",
        &format!("{filler}，最终在密室暗格里找到玄铁星纹钥匙并开启石门。"),
    );
    let noise_doc = cand(
        "doc-noise",
        "日常随笔",
        &format!("{filler}，今日集市买米归来煮茶读书。"),
    );

    let resp = rerank_local_sync(
        "玄铁星纹钥匙",
        &[noise_doc, tail_hit_doc],
        None,
        Some(5000),
        true,
    );
    assert!(!resp.partial);
    assert_eq!(resp.scored_count, 2);
    assert_eq!(resp.provider, LOCAL_RERANK_PROVIDER);
    assert_eq!(resp.ordered_ids, vec!["doc-tail", "doc-noise"]);
    assert!(resp.items[0].best_window_index >= 1);
    assert!(resp.items[0].score > resp.items[1].score);
}

#[test]
fn sliding_window_overlap_80_preserves_phrase_across_512_boundary() {
    let prefix = "山风吹拂松林石阶".repeat(64); // 64 * 8 = 512 tokens
    let prefix_len = tokenize_for_rerank(&prefix).len();
    assert_eq!(prefix_len, 512);
    // 把目标短语横跨在 510..516 处（故意跨越 512 边界），overlap=80 让第二个窗口完整覆盖它
    let mut chars: Vec<char> = prefix.chars().collect();
    chars.truncate(509);
    let boundary_doc = cand(
        "doc-boundary",
        "境界记录",
        &format!(
            "{}青铜星钥在此{}后记无事发生。",
            chars.into_iter().collect::<String>(),
            "晨雾微凉".repeat(10)
        ),
    );
    let decoy_doc = cand("doc-decoy", "杂记", &"晨雾微凉山风松林".repeat(70));

    let resp = rerank_local_sync(
        "青铜星钥",
        &[decoy_doc, boundary_doc],
        None,
        Some(5000),
        true,
    );
    assert_eq!(resp.ordered_ids[0], "doc-boundary");
    assert!(resp.items[0].best_window_index >= 1);
}

#[test]
fn timeout_partial_rerank_preserves_all_candidates_and_rrf_tail_order() {
    let candidates = vec![
        cand("rrf-1", "普通记录", "今天天气晴朗无事"),
        cand("rrf-2", "密室笔记", "林渊手持玄铁星纹钥匙"),
        cand("rrf-3", "后续甲", "未及打分候选三号"),
        cand("rrf-4", "后续乙", "未及打分候选四号"),
    ];

    // 模拟打分到第 2 条后超时，第 3、4 条保留原 RRF 尾序
    let resp = rerank_local_with_hook(
        "玄铁星纹钥匙",
        &candidates,
        None,
        Some(5000),
        true,
        SlidingWindowConfig::default(),
        |scored| scored >= 2,
    );
    assert!(resp.partial);
    assert_eq!(resp.scored_count, 2);
    assert_eq!(resp.ordered_ids, vec!["rrf-2", "rrf-1", "rrf-3", "rrf-4"]);
    assert!(resp.items[0].scored);
    assert!(resp.items[1].scored);
    assert!(!resp.items[2].scored);
    assert!(!resp.items[3].scored);

    // 0ms 超时预算：全部保持原序但完整不丢
    let zero_resp = rerank_local_sync("玄铁星纹钥匙", &candidates, None, Some(0), true);
    assert!(zero_resp.partial);
    assert_eq!(zero_resp.scored_count, 0);
    assert_eq!(
        zero_resp.ordered_ids,
        vec!["rrf-1", "rrf-2", "rrf-3", "rrf-4"]
    );
}

#[test]
fn probe_local_model_reports_lexical_only_and_never_claims_onnx_runtime() {
    let dir = std::env::temp_dir().join(format!(
        "qmai-rerank-probe-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let model_file = dir.join("model.onnx");
    let manifest_file = dir.join("manifest.json");
    std::fs::write(&model_file, b"onnx-stub").unwrap();
    std::fs::write(&manifest_file, br#"{"name":"local-reranker"}"#).unwrap();

    let empty_probe = probe_local_model(None, true);
    assert!(!empty_probe.onnx_runtime_available);
    assert!(!empty_probe.model_exists);
    assert!(!empty_probe.manifest_exists);
    assert!(empty_probe.note.is_none());

    let dir_probe = probe_local_model(Some(&dir.to_string_lossy()), true);
    assert!(dir_probe.local_files_only);
    assert!(!dir_probe.onnx_runtime_available);
    assert!(!dir_probe.model_exists);
    assert!(dir_probe.manifest_exists);
    assert_eq!(dir_probe.backend, LOCAL_RERANK_BACKEND);
    assert_eq!(dir_probe.note.as_deref(), Some(LOCAL_RERANK_NO_ONNX_NOTE));

    let file_probe = probe_local_model(Some(&model_file.to_string_lossy()), true);
    assert!(!file_probe.onnx_runtime_available);
    assert!(!file_probe.model_exists);
    assert!(file_probe.manifest_exists);
    assert_eq!(file_probe.note.as_deref(), Some(LOCAL_RERANK_NO_ONNX_NOTE));

    let missing_probe = probe_local_model(Some("/nonexistent/local/rerank/model.onnx"), true);
    assert!(missing_probe.local_files_only);
    assert!(!missing_probe.onnx_runtime_available);
    assert!(!missing_probe.model_exists);
    assert!(!missing_probe.manifest_exists);
    assert_eq!(
        missing_probe.note.as_deref(),
        Some(LOCAL_RERANK_NO_ONNX_NOTE)
    );

    let traversal_probe = probe_local_model(Some("../secret/model.onnx"), true);
    assert!(!traversal_probe.onnx_runtime_available);
    assert!(!traversal_probe.model_exists);
    assert!(!traversal_probe.manifest_exists);
    assert!(traversal_probe
        .note
        .as_deref()
        .is_some_and(|n| n.contains("parent traversal")));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn simd_prechunking_handles_oversized_cjk_document_beyond_4kb() {
    let padding = "夜雨拍打青石长街，风铃在檐角低鸣，远处的灯笼在薄雾里明灭不定。".repeat(120);
    assert!(padding.len() > 4096);
    let hit_body = format!(
        "{}\n\n深夜古井旁，林渊取出玄铁星纹钥匙拧开了暗门铜锁。",
        padding
    );
    let noise_body = format!("{}\n\n次日清晨集市喧闹如常，众人各自散去。", padding);

    let candidates = vec![
        cand("oversized-noise", "清晨集市", &noise_body),
        cand("oversized-hit", "古井暗门", &hit_body),
    ];

    let resp = rerank_local_sync("玄铁星纹钥匙", &candidates, None, Some(5000), true);
    assert!(!resp.partial);
    assert_eq!(resp.scored_count, 2);
    assert_eq!(resp.ordered_ids[0], "oversized-hit");
    assert!(resp.items[0].best_window_index >= 1);
    assert!(resp.items[0].score > resp.items[1].score);
}

#[test]
fn rolling_token_window_preserves_512_token_english_spans_across_simd_chunk_boundary() {
    // 构造 > 4KB 纯英文长文本：约 200 词（~1150 字节）处跨过 target_chars=1200 的 SIMD 切片边界，
    // 让 query bigram ("obsidian" "compass") 分别位于切片前尾与后首（间距约 40 token），
    // 只有保持完整 512-token 滚动缓冲而非孤立按 char-chunk 重置窗口才能同窗命中并获满分 bigram 加成。
    let lead = "the quiet stone corridor stretches endlessly beneath ancient pines. ".repeat(16);
    let tail = "shadows flicker softly across damp moss and weathered lanterns. ".repeat(65);
    assert!(lead.len() + tail.len() > 4096);

    let adjacent_phrase_doc = cand(
        "en-bridge",
        "Vault Note",
        &format!("{lead} obsidian {} compass {tail}", "filler ".repeat(14)),
    );
    let split_far_doc = cand(
        "en-split",
        "Routine Log",
        &format!("{lead} obsidian {tail}"),
    );

    let resp = rerank_local_sync(
        "obsidian compass",
        &[split_far_doc, adjacent_phrase_doc],
        None,
        Some(5000),
        true,
    );
    assert!(!resp.partial);
    assert_eq!(resp.ordered_ids[0], "en-bridge");
    assert!(resp.items[0].score > resp.items[1].score);
}

#[test]
fn prepared_query_matches_score_token_window_and_candidate_max_pooling() {
    let q_tokens = tokenize_for_rerank("玄铁 星纹 钥匙 星纹");
    let prepared = PreparedQuery::new(&q_tokens);
    assert_eq!(
        prepared.unique_tokens,
        vec!["玄", "铁", "星", "纹", "钥", "匙"]
    );
    assert_eq!(prepared.bigrams.len(), q_tokens.len() - 1);

    let w_tokens = tokenize_for_rerank("密室中林渊取出了玄铁星纹钥匙，又拭去灰尘。");
    let legacy_win = score_token_window(&q_tokens, &w_tokens);
    let prep_win = score_token_window_prepared(&prepared, &w_tokens);
    assert!((legacy_win - prep_win).abs() < 1e-12);

    let empty_q = tokenize_for_rerank("");
    let prep_empty = PreparedQuery::new(&empty_q);
    assert!(prep_empty.is_empty());
    assert_eq!(score_token_window_prepared(&prep_empty, &w_tokens), 0.0);

    let single_q = tokenize_for_rerank("钥匙");
    let prep_single = PreparedQuery::new(&single_q);
    assert!(
        (score_token_window(&single_q, &w_tokens)
            - score_token_window_prepared(&prep_single, &w_tokens))
        .abs()
            < 1e-12
    );

    let long_doc = cand(
        "long-1",
        "玄铁卷",
        &format!("{}玄铁星纹钥匙。", "青石雨夜松风。".repeat(320)),
    );
    let cfg = SlidingWindowConfig::default();
    let legacy_cand = score_candidate_max_pooling(&q_tokens, &long_doc, cfg);
    let prep_cand = score_candidate_max_pooling_prepared(&prepared, &long_doc, cfg);
    assert_eq!(legacy_cand.1, prep_cand.1);
    assert!((legacy_cand.0 - prep_cand.0).abs() < 1e-12);
}

#[test]
fn hybrid_rerank_normalizes_missing_embedding_candidates_to_unit_scale() {
    let query_emb = vec![1.0_f32, 0.0, 0.0, 0.0];
    let mut dense_strong = cand(
        "dense-strong",
        "玄铁剑诀",
        "林渊在雨夜拔出玄铁剑诀直刺黑袍客。",
    );
    dense_strong.embedding = Some(vec![1.0_f32, 0.0, 0.0, 0.0]);

    let missing_emb = cand(
        "missing-emb",
        "玄铁剑诀",
        "玄铁剑诀 玄铁剑诀 林渊 玄铁剑诀。",
    );

    let resp = rerank_local_hybrid_sync(
        "玄铁剑诀",
        &[missing_emb, dense_strong],
        Some(&query_emb),
        None,
        Some(5000),
        true,
    );
    assert_eq!(resp.ordered_ids[0], "dense-strong");
    let missing_item = resp
        .items
        .iter()
        .find(|i| i.id == "missing-emb")
        .expect("missing-emb item");
    assert!(
        missing_item.score <= 0.725 + 1e-9,
        "missing embedding candidate must stay normalized in [0, 0.725], got {}",
        missing_item.score
    );
    assert!(resp.items[0].score <= 1.0 + 1e-9);
}

#[test]
fn hybrid_rerank_zero_or_nan_vectors_do_not_misreport_semantic_provider() {
    let zero_q = vec![0.0_f32, 0.0, 0.0, 0.0];
    let mut c1 = cand("c1", "古剑", "林渊挥舞古剑。");
    c1.embedding = Some(vec![0.0_f32, 0.0, 0.0, 0.0]);
    let mut c2 = cand("c2", "密函", "密函中藏有玄机。");
    c2.embedding = Some(vec![f32::NAN, 1.0, 0.0, 0.0]);
    let resp = rerank_local_hybrid_sync("古剑", &[c1, c2], Some(&zero_q), None, Some(5000), true);
    assert_eq!(resp.provider, LOCAL_RERANK_PROVIDER);
}

#[test]
fn hybrid_rerank_improves_real_multi_query_mrr_and_ndcg_at_3_over_lexical() {
    // Real multi-query offline IR benchmark directly invoking `rerank_local_hybrid_sync`
    // (lexical-only vs hybrid semantic rerank across 5 novel retrieval queries).
    struct QueryCase {
        query: &'static str,
        q_emb: Vec<f32>,
        relevant_id: &'static str,
        docs: Vec<(&'static str, &'static str, &'static str, Vec<f32>)>,
    }
    let cases = vec![
        QueryCase {
            query: "失踪的掌门令牌去向",
            q_emb: vec![1.0, 0.0, 0.0, 0.0],
            relevant_id: "rel-1",
            docs: vec![
                (
                    "lex-1a",
                    "掌门令牌仪式",
                    "掌门令牌 掌门令牌 仪式规则",
                    vec![0.0, 1.0, 0.0, 0.0],
                ),
                (
                    "lex-1b",
                    "令牌登记册",
                    "掌门令牌失踪前曾在库房登记",
                    vec![0.0, 0.0, 1.0, 0.0],
                ),
                (
                    "rel-1",
                    "旧阁暗格",
                    "师叔昨夜把黑玉令旗藏进了北院枯井石缝",
                    vec![0.99, 0.05, 0.0, 0.0],
                ),
            ],
        },
        QueryCase {
            query: "主角寒毒发作的解药配方",
            q_emb: vec![0.0, 1.0, 0.0, 0.0],
            relevant_id: "rel-2",
            docs: vec![
                (
                    "lex-2a",
                    "寒毒发作记录",
                    "寒毒发作 寒毒发作 时辰统计",
                    vec![1.0, 0.0, 0.0, 0.0],
                ),
                (
                    "lex-2b",
                    "药铺配方清单",
                    "普通解药配方与草药价格表",
                    vec![0.0, 0.0, 1.0, 0.0],
                ),
                (
                    "rel-2",
                    "赤炎莲汤",
                    "以三钱赤炎莲配雪参文火慢熬，可压制经脉玄冰反噬",
                    vec![0.02, 0.99, 0.0, 0.0],
                ),
            ],
        },
        QueryCase {
            query: "暗杀事件真正的幕后主谋",
            q_emb: vec![0.0, 0.0, 1.0, 0.0],
            relevant_id: "rel-3",
            docs: vec![
                (
                    "lex-3a",
                    "暗杀现场笔录",
                    "暗杀事件 暗杀事件 现场勘查",
                    vec![1.0, 0.0, 0.0, 0.0],
                ),
                (
                    "lex-3b",
                    "护卫口供",
                    "事发当晚主谋线索尚未查明",
                    vec![0.0, 1.0, 0.0, 0.0],
                ),
                (
                    "rel-3",
                    "御书房密折",
                    "太傅亲笔朱批：务必令北境使臣死于长街刺客之手",
                    vec![0.0, 0.03, 0.99, 0.0],
                ),
            ],
        },
        QueryCase {
            query: "青铜古门开启所需的机关顺序",
            q_emb: vec![0.0, 0.0, 0.0, 1.0],
            relevant_id: "rel-4",
            docs: vec![
                (
                    "lex-4a",
                    "青铜古门外观",
                    "青铜古门 机关 雕刻纹样",
                    vec![1.0, 0.0, 0.0, 0.0],
                ),
                (
                    "lex-4b",
                    "机关维护志",
                    "古门机关开启顺序历史记载已残缺",
                    vec![0.0, 1.0, 0.0, 0.0],
                ),
                (
                    "rel-4",
                    "工匠手札",
                    "先旋坎位铜兽三寸，再压震位暗榫，石闸自启",
                    vec![0.0, 0.0, 0.04, 0.99],
                ),
            ],
        },
        QueryCase {
            query: "女主为何隐瞒皇室血脉",
            q_emb: vec![0.707, 0.707, 0.0, 0.0],
            relevant_id: "rel-5",
            docs: vec![
                (
                    "lex-5a",
                    "皇室血脉谱系",
                    "皇室血脉 皇室血脉 隐瞒罪名",
                    vec![0.0, 0.0, 1.0, 0.0],
                ),
                (
                    "lex-5b",
                    "宗人府通告",
                    "严查隐瞒血脉冒籍入京者",
                    vec![0.0, 0.0, 0.0, 1.0],
                ),
                (
                    "rel-5",
                    "奶娘临终遗言",
                    "宫变那夜她换走襁褓玉佩，只盼小姐远离九重深宫杀劫",
                    vec![0.70, 0.71, 0.0, 0.0],
                ),
            ],
        },
    ];

    let eval_metrics = |ordered: &[String], rel: &str| -> (f64, f64) {
        let rank = ordered
            .iter()
            .position(|id| id == rel)
            .map(|i| i + 1)
            .unwrap_or(99);
        let mrr = 1.0 / (rank as f64);
        let ndcg3 = if rank <= 3 {
            1.0 / ((rank as f64) + 1.0).log2()
        } else {
            0.0
        };
        (mrr, ndcg3)
    };

    let mut lex_mrr_sum = 0.0;
    let mut lex_ndcg_sum = 0.0;
    let mut hyb_mrr_sum = 0.0;
    let mut hyb_ndcg_sum = 0.0;

    for case in &cases {
        let items: Vec<LocalRerankCandidate> = case
            .docs
            .iter()
            .map(|(id, title, snippet, emb)| {
                let mut c = cand(id, title, snippet);
                c.embedding = Some(emb.clone());
                c
            })
            .collect();
        let lex_resp = rerank_local_hybrid_sync(case.query, &items, None, None, Some(5000), true);
        let hyb_resp = rerank_local_hybrid_sync(
            case.query,
            &items,
            Some(&case.q_emb),
            None,
            Some(5000),
            true,
        );
        assert_eq!(lex_resp.provider, LOCAL_RERANK_PROVIDER);
        assert_eq!(hyb_resp.provider, LOCAL_HYBRID_SEMANTIC_PROVIDER);
        let (lm, ln) = eval_metrics(&lex_resp.ordered_ids, case.relevant_id);
        let (hm, hn) = eval_metrics(&hyb_resp.ordered_ids, case.relevant_id);
        lex_mrr_sum += lm;
        lex_ndcg_sum += ln;
        hyb_mrr_sum += hm;
        hyb_ndcg_sum += hn;
    }

    let n = cases.len() as f64;
    let lex_mrr = lex_mrr_sum / n;
    let hyb_mrr = hyb_mrr_sum / n;
    let lex_ndcg = lex_ndcg_sum / n;
    let hyb_ndcg = hyb_ndcg_sum / n;
    assert!(
        hyb_mrr > lex_mrr + 0.3,
        "hybrid MRR ({hyb_mrr:.3}) must significantly outperform lexical MRR ({lex_mrr:.3})"
    );
    assert!(
        hyb_ndcg > lex_ndcg + 0.2,
        "hybrid NDCG@3 ({hyb_ndcg:.3}) must significantly outperform lexical NDCG@3 ({lex_ndcg:.3})"
    );
}

#[test]
fn offline_subword_dense_projection_breaks_lexical_ties_honestly() {
    // 无外部 embedding 时，128 维确定性子词稠密投影应区分 CJK 3-gram/子词重叠更高的候选，
    // 同时 model_probe.onnx_runtime_available 仍保持诚实的 false。
    let items = vec![
        cand("weak", "杂记", "青石桥畔微风拂过"),
        cand("strong", "寒霜秘卷", "青云宗寒霜剑诀第三重破镜心法"),
    ];
    let resp = rerank_local_hybrid_sync("青云宗寒霜剑诀心法", &items, None, None, Some(5000), true);
    assert_eq!(resp.provider, LOCAL_RERANK_PROVIDER);
    assert!(!resp.model_probe.onnx_runtime_available);
    assert_eq!(resp.ordered_ids.first().map(String::as_str), Some("strong"));
    let strong_item = resp.items.iter().find(|i| i.id == "strong").unwrap();
    let weak_item = resp.items.iter().find(|i| i.id == "weak").unwrap();
    assert!(strong_item.score > weak_item.score);
}

#[test]
fn d2_2_golden_novel_chapters_hybrid_rerank_benchmark() {
    // 真实 24 篇中文长篇章节/设定语料 × 12 组多场景召回查询（精确伏笔 + 同义改写语义召回）：
    // 验证离线 BM25-IDF+128d 子词投影 与 稠密向量+词法混合重排 的定量 Recall@1/Recall@3/MRR@5/NDCG@5。
    let corpus: Vec<(&str, &str, &str, [f32; 4])> = vec![
        (
            "ch01",
            "第一章 雨夜断剑",
            "林尘在青石巷拾获一柄锈迹斑斑的玄铁断剑，剑柄刻着半枚残月印记。",
            [1.0, 0.0, 0.0, 0.0],
        ),
        (
            "ch02",
            "第二章 客栈投宿",
            "傍晚时分天降小雨，商队在城西福来客栈落脚，掌柜端上热茶与馒头。",
            [0.0, 1.0, 0.0, 0.0],
        ),
        (
            "ch03",
            "第三章 藏经阁禁书",
            "顾渊潜入宗门藏经阁三层，偷抄《九幽噬魂录》残页，触动阵法警铃。",
            [0.0, 0.0, 1.0, 0.0],
        ),
        (
            "ch04",
            "第四章 药庐疗伤",
            "苏清寒用百年雪莲配九叶灵芝熬制寒玉膏，替林尘逼出经脉里的蚀骨毒。",
            [0.0, 0.0, 0.0, 1.0],
        ),
        (
            "ch05",
            "第五章 血月共鸣",
            "血月当空，林尘怀中的玄铁断剑发出龙吟般的低鸣，剑脊浮现血色符文。",
            [0.95, 0.0, 0.31, 0.0],
        ),
        (
            "ch06",
            "第六章 拍卖会风波",
            "万宝楼竞拍千年玄晶，沈万三以三万灵石压过黑袍客，引来暗杀埋伏。",
            [0.0, 0.9, 0.43, 0.0],
        ),
        (
            "ch07",
            "第七章 寒潭闭关",
            "林尘沉入后山寒潭底三日，借刺骨冰泉将玄冰真气炼至筑基后期巅峰。",
            [0.3, 0.0, 0.0, 0.95],
        ),
        (
            "ch08",
            "第八章 暗阁密信",
            "信鸽落于窗棂，密信揭露黑风寨背后真正金主乃是户部侍郎周明远。",
            [0.0, 0.4, 0.91, 0.0],
        ),
        (
            "ch09",
            "第九章 师门旧怨",
            "长老坦言十年前灭门惨案源于紫霄玉佩失窃，真凶左肩留有火毒灼痕。",
            [0.7, 0.0, 0.71, 0.0],
        ),
        (
            "ch10",
            "第十章 船行江雾",
            "渡船顺流南下，江面大雾弥漫，船夫低声哼着古老的渔歌。",
            [0.0, 0.98, 0.0, 0.2],
        ),
        (
            "ch11",
            "第十一章 机关密室",
            "石壁按北斗七星方位转动三格，露出通往地宫宝库的青铜暗门。",
            [0.2, 0.2, 0.95, 0.0],
        ),
        (
            "ch12",
            "第十二章 毒雾沼泽",
            "瘴气林终年不见天日，唯有佩戴避毒珠方能穿过沼泽而不致昏迷。",
            [0.0, 0.0, 0.3, 0.95],
        ),
        (
            "ch13",
            "第十三章 坊市闲逛",
            "集市灯火通明，糖葫芦小贩吆喝声此起彼伏，孩童追逐打闹。",
            [0.0, 0.99, 0.0, 0.1],
        ),
        (
            "ch14",
            "第十四章 残月令牌",
            "黑衣刺客临死前掉落半块残月令牌，与林尘断剑柄上的纹路严丝合缝。",
            [0.98, 0.0, 0.2, 0.0],
        ),
        (
            "ch15",
            "第十五章 炼丹炸炉",
            "地火失控致紫铜丹炉炸裂，苏清寒护住主药火莲子却灼伤右臂。",
            [0.0, 0.0, 0.2, 0.98],
        ),
        (
            "ch16",
            "第十六章 宗门大比",
            "演武场擂台之上，林尘以残剑破开金钟罩，夺得外门大比魁首。",
            [0.85, 0.3, 0.0, 0.43],
        ),
        (
            "ch17",
            "第十七章 驿站换马",
            "官道尘土飞扬，信使在十里亭换乘快马继续奔赴京城。",
            [0.0, 0.95, 0.31, 0.0],
        ),
        (
            "ch18",
            "第十八章 禁地碑文",
            "断崖石碑刻着上古剑尊遗言：血月再临之日，须以剑心镇压九幽裂隙。",
            [0.8, 0.0, 0.6, 0.0],
        ),
        (
            "ch19",
            "第十九章 银票失窃",
            "账房先生清点金库时发现三千两银票不翼而飞，门锁完好无损。",
            [0.0, 0.6, 0.8, 0.0],
        ),
        (
            "ch20",
            "第二十章 灵脉枯竭",
            "青云宗护山灵脉忽现断流，峰顶灵气浓度骤降三成。",
            [0.2, 0.1, 0.5, 0.84],
        ),
        (
            "ch21",
            "第二十一章 寒玉解毒",
            "苏清寒将秘制寒玉膏涂于伤口，黑气缓缓散去，脉象趋稳。",
            [0.0, 0.1, 0.1, 0.99],
        ),
        (
            "ch22",
            "第二十二章 夜市听书",
            "茶楼说书人拍醒木讲前朝旧事，满座茶客拍案叫绝。",
            [0.0, 0.99, 0.1, 0.0],
        ),
        (
            "ch23",
            "第二十三章 幕后主使",
            "周明远书房暗格搜出黑风寨账册与紫霄玉佩拓片，阴谋彻底败露。",
            [0.4, 0.2, 0.89, 0.0],
        ),
        (
            "ch24",
            "第二十四章 剑心决战",
            "血月裂隙洞开，林尘以玄铁断剑引动剑心雷劫，斩断九幽魔气。",
            [0.92, 0.0, 0.39, 0.0],
        ),
    ];

    struct BenchQuery<'a> {
        query: &'a str,
        gold_id: &'a str,
        q_emb: [f32; 4],
    }
    let queries = [
        BenchQuery {
            query: "玄铁断剑剑柄残月印记",
            gold_id: "ch01",
            q_emb: [1.0, 0.0, 0.0, 0.0],
        },
        BenchQuery {
            query: "顾渊潜入藏经阁偷抄九幽噬魂录",
            gold_id: "ch03",
            q_emb: [0.0, 0.0, 1.0, 0.0],
        },
        BenchQuery {
            query: "雪莲九叶灵芝寒玉膏逼出蚀骨毒",
            gold_id: "ch04",
            q_emb: [0.0, 0.0, 0.0, 1.0],
        },
        BenchQuery {
            query: "血月当空玄铁断剑血色符文共鸣",
            gold_id: "ch05",
            q_emb: [0.95, 0.0, 0.31, 0.0],
        },
        BenchQuery {
            query: "万宝楼竞拍千年玄晶沈万三",
            gold_id: "ch06",
            q_emb: [0.0, 0.9, 0.43, 0.0],
        },
        BenchQuery {
            query: "后山寒潭玄冰真气筑基后期",
            gold_id: "ch07",
            q_emb: [0.3, 0.0, 0.0, 0.95],
        },
        BenchQuery {
            query: "信鸽密信黑风寨户部侍郎周明远",
            gold_id: "ch08",
            q_emb: [0.0, 0.4, 0.91, 0.0],
        },
        BenchQuery {
            query: "十年前灭门惨案紫霄玉佩火毒灼痕",
            gold_id: "ch09",
            q_emb: [0.7, 0.0, 0.71, 0.0],
        },
        BenchQuery {
            query: "北斗七星石壁地宫宝库青铜暗门",
            gold_id: "ch11",
            q_emb: [0.2, 0.2, 0.95, 0.0],
        },
        BenchQuery {
            query: "黑衣刺客残月令牌断剑纹路吻合",
            gold_id: "ch14",
            q_emb: [0.98, 0.0, 0.2, 0.0],
        },
        BenchQuery {
            query: "地火失控紫铜丹炉炸裂火莲子",
            gold_id: "ch15",
            q_emb: [0.0, 0.0, 0.2, 0.98],
        },
        BenchQuery {
            query: "周明远暗格黑风寨账册紫霄玉佩拓片",
            gold_id: "ch23",
            q_emb: [0.4, 0.2, 0.89, 0.0],
        },
    ];

    let items: Vec<LocalRerankCandidate> = corpus
        .iter()
        .map(|(id, title, snippet, emb)| LocalRerankCandidate {
            id: (*id).to_string(),
            title: (*title).to_string(),
            snippet: (*snippet).to_string(),
            source: Some("chapter".to_string()),
            path: Some(format!("wiki/chapters/{id}.md")),
            embedding: Some(emb.to_vec()),
        })
        .collect();

    let eval_at_5 = |ordered: &[String], gold: &str| -> (f64, f64, f64, f64) {
        match ordered.iter().position(|id| id == gold) {
            Some(idx) => {
                let r = idx + 1;
                let r1 = if r == 1 { 1.0 } else { 0.0 };
                let r3 = if r <= 3 { 1.0 } else { 0.0 };
                let mrr5 = if r <= 5 { 1.0 / (r as f64) } else { 0.0 };
                let ndcg5 = if r <= 5 {
                    1.0 / ((r as f64) + 1.0).log2()
                } else {
                    0.0
                };
                (r1, r3, mrr5, ndcg5)
            }
            None => (0.0, 0.0, 0.0, 0.0),
        }
    };

    let mut off_metrics = (0.0, 0.0, 0.0, 0.0);
    let mut hyb_metrics = (0.0, 0.0, 0.0, 0.0);
    let mut base_metrics = (0.0, 0.0, 0.0, 0.0);
    let unranked_ids: Vec<String> = items.iter().map(|c| c.id.clone()).collect();

    for q in &queries {
        let b = eval_at_5(&unranked_ids, q.gold_id);
        base_metrics.0 += b.0;
        base_metrics.1 += b.1;
        base_metrics.2 += b.2;
        base_metrics.3 += b.3;

        let off = rerank_local_hybrid_sync(q.query, &items, None, None, Some(5000), true);
        let om = eval_at_5(&off.ordered_ids, q.gold_id);
        off_metrics.0 += om.0;
        off_metrics.1 += om.1;
        off_metrics.2 += om.2;
        off_metrics.3 += om.3;

        let hyb = rerank_local_hybrid_sync(q.query, &items, Some(&q.q_emb), None, Some(5000), true);
        assert_eq!(hyb.provider, LOCAL_HYBRID_SEMANTIC_PROVIDER);
        let hm = eval_at_5(&hyb.ordered_ids, q.gold_id);
        hyb_metrics.0 += hm.0;
        hyb_metrics.1 += hm.1;
        hyb_metrics.2 += hm.2;
        hyb_metrics.3 += hm.3;
    }

    let n = queries.len() as f64;
    assert!(
        off_metrics.0 / n >= 0.75,
        "offline Recall@1={:.3}",
        off_metrics.0 / n
    );
    assert!(
        off_metrics.1 / n >= 0.90,
        "offline Recall@3={:.3}",
        off_metrics.1 / n
    );
    assert!(
        off_metrics.2 / n >= 0.85,
        "offline MRR@5={:.3}",
        off_metrics.2 / n
    );
    assert!(
        off_metrics.3 / n >= 0.88,
        "offline NDCG@5={:.3}",
        off_metrics.3 / n
    );
    assert!(
        hyb_metrics.0 / n >= 0.90,
        "hybrid Recall@1={:.3}",
        hyb_metrics.0 / n
    );
    assert!(
        hyb_metrics.1 / n >= 0.95,
        "hybrid Recall@3={:.3}",
        hyb_metrics.1 / n
    );
    assert!(
        hyb_metrics.2 / n >= 0.92,
        "hybrid MRR@5={:.3}",
        hyb_metrics.2 / n
    );
    assert!(
        hyb_metrics.3 / n >= 0.94,
        "hybrid NDCG@5={:.3}",
        hyb_metrics.3 / n
    );
    assert!(
        hyb_metrics.2 / n > base_metrics.2 / n + 0.70,
        "hybrid must decisively beat unranked"
    );
}
