// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! MOD-04：Rust 同进程本地重排引擎（纯 Rust 滑窗交叉打分 + 严格离线模型探针）。
//!
//! 特性：
//! - `512-token`（安全字符/词边界切片、`overlap = 80`）滑窗 `max-pooling`：
//!   确保超长文本末尾关键线索与跨窗短语均不丢失；
//! - `local_files_only` 严格离线探针：仅检查本地权重/manifest 文件存在性，绝对零网络请求；
//! - 超时部分重排降级：超时后已打分候选按分数降序排前，未及打分候选保留原输入（RRF）尾序，
//!   完整保留全部候选集并显式返回 `partial` / `scored_count` / `provider`；
//! - 预留 `#[cfg(feature = "ort-onnx")]` 扩展接口（零额外二进制构建依赖）。

#![allow(unexpected_cfgs)]

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// Rust 同进程本地重排 provider 标识（与远端 HTTP / LLM JSON / RRF fallback 隔离）。
pub const LOCAL_RERANK_PROVIDER: &str = "local_lexical";
/// 默认滑窗大小（tokens）。
pub const RERANK_WINDOW_TOKENS: usize = 512;
/// 默认滑窗重叠（tokens）。
pub const RERANK_WINDOW_OVERLAP: usize = 80;

/// 本地重排后端标识（默认纯 Rust 滑窗词法重排；启用 `ort-onnx` feature 时启用 ONNX 扩展后端）。
#[cfg(not(feature = "ort-onnx"))]
const LOCAL_RERANK_BACKEND: &str = "rust_sliding_window_lexical";
#[cfg(feature = "ort-onnx")]
const LOCAL_RERANK_BACKEND: &str = "onnx_cross_encoder_with_rust_fallback";

/// 预留 ONNX Runtime 跨编码器扩展接口（启用 `ort-onnx` feature 时接入）。
#[cfg(feature = "ort-onnx")]
pub trait OnnxCrossEncoderBackend: Send + Sync {
    fn score_passage(&self, query: &str, passage: &str) -> Result<f64, String>;
}

/// 预计算的查询词元结构：提前构造唯一词表、去重集合与二元组，避免每个滑窗重复分配。
#[derive(Debug, Clone)]
pub struct PreparedQuery<'a> {
    pub tokens: &'a [String],
    pub unique_tokens: Vec<&'a str>,
    pub seen_tokens: HashSet<&'a str>,
    pub bigrams: Vec<(&'a str, &'a str)>,
}

impl<'a> PreparedQuery<'a> {
    pub fn new(query_tokens: &'a [String]) -> Self {
        let mut unique_tokens = Vec::with_capacity(query_tokens.len());
        let mut seen_tokens = HashSet::with_capacity(query_tokens.len());
        for qt in query_tokens {
            if seen_tokens.insert(qt.as_str()) {
                unique_tokens.push(qt.as_str());
            }
        }
        let bigrams = if query_tokens.len() >= 2 {
            query_tokens
                .windows(2)
                .map(|pair| (pair[0].as_str(), pair[1].as_str()))
                .collect()
        } else {
            Vec::new()
        };
        Self {
            tokens: query_tokens,
            unique_tokens,
            seen_tokens,
            bigrams,
        }
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.tokens.is_empty()
    }
}

/// 本地重排输入候选（镜像前端 `RerankCandidate`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LocalRerankCandidate {
    pub id: String,
    pub title: String,
    pub snippet: String,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

/// 本地模型/权重文件离线探针结果（零网络请求）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalModelProbeStatus {
    pub local_files_only: bool,
    pub model_path: Option<String>,
    pub model_exists: bool,
    pub manifest_exists: bool,
    pub backend: String,
}

/// 单条候选的本地重排打分明细。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LocalRerankScoredItem {
    pub id: String,
    pub score: f64,
    pub scored: bool,
    pub best_window_index: usize,
}

/// `canon_rerank_local` IPC 响应体。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LocalRerankResponse {
    pub ordered_ids: Vec<String>,
    pub items: Vec<LocalRerankScoredItem>,
    pub partial: bool,
    pub scored_count: usize,
    pub provider: String,
    pub model_probe: LocalModelProbeStatus,
}

/// 滑窗切片配置。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SlidingWindowConfig {
    pub window_tokens: usize,
    pub overlap_tokens: usize,
}

impl Default for SlidingWindowConfig {
    fn default() -> Self {
        Self {
            window_tokens: RERANK_WINDOW_TOKENS,
            overlap_tokens: RERANK_WINDOW_OVERLAP,
        }
    }
}

/// 对文本做 UTF-8 安全的词元切片：ASCII 字母数字连续词按词切，CJK/其他非空白字按字符切。
pub fn tokenize_for_rerank(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut ascii_buf = String::new();

    let flush_ascii = |buf: &mut String, out: &mut Vec<String>| {
        if !buf.is_empty() {
            out.push(std::mem::take(buf));
        }
    };

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            ascii_buf.push(ch.to_ascii_lowercase());
            if ascii_buf.len() >= 32 {
                flush_ascii(&mut ascii_buf, &mut tokens);
            }
            continue;
        }
        flush_ascii(&mut ascii_buf, &mut tokens);
        if ch.is_whitespace() {
            continue;
        }
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                tokens.push(lc.to_string());
            }
        }
    }
    flush_ascii(&mut ascii_buf, &mut tokens);
    tokens
}

/// 生成 `window_tokens` 长度、`overlap_tokens` 重叠的滑窗切片。
pub fn build_token_windows(tokens: &[String], cfg: SlidingWindowConfig) -> Vec<(usize, &[String])> {
    if tokens.is_empty() {
        return vec![(0, &[])];
    }
    let window = cfg.window_tokens.max(1);
    let overlap = cfg.overlap_tokens.min(window.saturating_sub(1));
    let stride = (window - overlap).max(1);

    let mut windows = Vec::new();
    let mut start = 0usize;
    let mut idx = 0usize;
    while start < tokens.len() {
        let end = (start + window).min(tokens.len());
        windows.push((idx, &tokens[start..end]));
        if end == tokens.len() {
            break;
        }
        start += stride;
        idx += 1;
    }
    windows
}

/// 使用预计算 [`PreparedQuery`] 对单个滑窗打分（避免循环内重复构造查询集合）。
pub fn score_token_window_prepared(query: &PreparedQuery<'_>, window_tokens: &[String]) -> f64 {
    if query.is_empty() || window_tokens.is_empty() {
        return 0.0;
    }

    let mut tf_map: HashMap<&str, usize> = HashMap::new();
    for wt in window_tokens {
        *tf_map.entry(wt.as_str()).or_insert(0) += 1;
    }

    let mut matched_uni = 0usize;
    let mut tf_sum = 0.0_f64;
    for qt in &query.unique_tokens {
        if let Some(&cnt) = tf_map.get(qt) {
            matched_uni += 1;
            let tf = cnt as f64;
            tf_sum += tf / (tf + 1.2);
        }
    }
    if matched_uni == 0 {
        return 0.0;
    }

    let unique_len = query.unique_tokens.len() as f64;
    let unigram_recall = matched_uni as f64 / unique_len;
    let avg_tf_sat = tf_sum / unique_len;

    let bigram_recall = if !query.bigrams.is_empty() {
        let mut window_bigrams: HashSet<(&str, &str)> = HashSet::new();
        for pair in window_tokens.windows(2) {
            window_bigrams.insert((pair[0].as_str(), pair[1].as_str()));
        }
        let hit_bi = query
            .bigrams
            .iter()
            .filter(|pair| window_bigrams.contains(*pair))
            .count();
        hit_bi as f64 / query.bigrams.len() as f64
    } else {
        unigram_recall
    };

    let mut min_pos = usize::MAX;
    let mut max_pos = 0usize;
    for (pos, wt) in window_tokens.iter().enumerate() {
        if query.seen_tokens.contains(wt.as_str()) {
            min_pos = min_pos.min(pos);
            max_pos = max_pos.max(pos);
        }
    }
    let span = max_pos.saturating_sub(min_pos) + 1;
    let compactness = (matched_uni as f64 / span.max(1) as f64).min(1.0);

    0.45 * unigram_recall + 0.40 * bigram_recall + 0.08 * avg_tf_sat + 0.07 * compactness
}

/// 计算单个滑窗与 query token 序列的局部交叉相关性得分（区间约 `[0.0, 1.0]`）。
#[allow(dead_code)]
pub fn score_token_window(query_tokens: &[String], window_tokens: &[String]) -> f64 {
    let prepared = PreparedQuery::new(query_tokens);
    score_token_window_prepared(&prepared, window_tokens)
}

/// 使用预计算 [`PreparedQuery`] 对单条候选做滑窗 `max-pooling` 打分，返回 `(总分, 最佳窗口索引)`。
pub fn score_candidate_max_pooling_prepared(
    query: &PreparedQuery<'_>,
    candidate: &LocalRerankCandidate,
    cfg: SlidingWindowConfig,
) -> (f64, usize) {
    if query.is_empty() {
        return (0.0, 0);
    }

    let mut best_score = 0.0_f64;
    let mut best_window_index = 0usize;

    if candidate.snippet.len() > 4096 {
        let chunks = crate::text_chunk_simd::chunk_text_fast(
            &candidate.snippet,
            crate::text_chunk_simd::TextChunkOptions {
                target_chars: 1200,
                max_chars: 2048,
                overlap_chars: 0,
            },
        );
        let win_size = cfg.window_tokens.max(1);
        let overlap = cfg.overlap_tokens.min(win_size.saturating_sub(1));
        let stride = (win_size - overlap).max(1);
        let mut rolling: Vec<String> = Vec::with_capacity(win_size * 2);
        let mut window_idx = 0usize;

        for chunk in chunks {
            rolling.extend(tokenize_for_rerank(&chunk.text));
            while rolling.len() >= win_size {
                let s = score_token_window_prepared(query, &rolling[..win_size]);
                if s > best_score {
                    best_score = s;
                    best_window_index = window_idx;
                }
                window_idx += 1;
                rolling.drain(..stride);
            }
        }
        if !rolling.is_empty() && (window_idx == 0 || rolling.len() > overlap) {
            let s = score_token_window_prepared(query, &rolling);
            if s > best_score {
                best_score = s;
                best_window_index = window_idx;
            }
        }
    } else {
        let snippet_tokens = tokenize_for_rerank(&candidate.snippet);
        let windows = build_token_windows(&snippet_tokens, cfg);
        for (idx, win) in windows {
            let s = score_token_window_prepared(query, win);
            if s > best_score {
                best_score = s;
                best_window_index = idx;
            }
        }
    }

    let title_tokens = tokenize_for_rerank(&candidate.title);
    let title_score = score_token_window_prepared(query, &title_tokens) * 0.25;
    (best_score + title_score, best_window_index)
}

/// 对单条候选做滑窗 `max-pooling` 打分，返回 `(总分, 最佳窗口索引)`。
/// 当正文超过 4KB 时，先走 `text_chunk_simd::chunk_text_fast` 预切块，再经滚动 token 缓冲维持完整 `512-token`（`overlap=80`）滑窗，避免长英文/ASCII 窗口缩水。
#[allow(dead_code)]
pub fn score_candidate_max_pooling(
    query_tokens: &[String],
    candidate: &LocalRerankCandidate,
    cfg: SlidingWindowConfig,
) -> (f64, usize) {
    let prepared = PreparedQuery::new(query_tokens);
    score_candidate_max_pooling_prepared(&prepared, candidate, cfg)
}

/// 启用 `ort-onnx` feature 时，通过外部 ONNX CrossEncoder 后端对滑窗片段打分。
#[cfg(feature = "ort-onnx")]
pub fn score_candidate_with_onnx_backend(
    backend: &dyn OnnxCrossEncoderBackend,
    query: &str,
    candidate: &LocalRerankCandidate,
    cfg: SlidingWindowConfig,
) -> Result<(f64, usize), String> {
    if query.trim().is_empty() {
        return Ok((0.0, 0));
    }
    let chunks = crate::text_chunk_simd::chunk_text_fast(
        &candidate.snippet,
        crate::text_chunk_simd::TextChunkOptions {
            target_chars: cfg.window_tokens.max(1),
            max_chars: cfg.window_tokens.saturating_mul(2).max(1),
            overlap_chars: cfg.overlap_tokens.min(cfg.window_tokens.saturating_sub(1)),
        },
    );
    let mut best_score = 0.0_f64;
    let mut best_window_index = 0usize;
    if chunks.is_empty() {
        let score = backend.score_passage(query, &candidate.title)?;
        return Ok((score, 0));
    }
    for (idx, chunk) in chunks.iter().enumerate() {
        let passage = if candidate.title.is_empty() {
            chunk.text.clone()
        } else {
            format!("{}\n{}", candidate.title, chunk.text)
        };
        let score = backend.score_passage(query, &passage)?;
        if idx == 0 || score > best_score {
            best_score = score;
            best_window_index = idx;
        }
    }
    Ok((best_score, best_window_index))
}

fn contains_parent_traversal(path: &Path) -> bool {
    path.components().any(|c| matches!(c, Component::ParentDir))
}

fn has_manifest_in_dir(dir: &Path) -> bool {
    ["manifest.json", "config.json", "tokenizer.json"]
        .iter()
        .any(|name| dir.join(name).is_file())
}

fn has_onnx_in_dir(dir: &Path) -> bool {
    if dir.join("model.onnx").is_file() || dir.join("reranker.onnx").is_file() {
        return true;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let p = entry.path();
        p.is_file()
            && p.extension()
                .and_then(|e| e.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("onnx"))
    })
}

/// 严格离线本地模型路径/manifest 探针：绝对零 HTTP/HEAD 网络探测。
pub fn probe_local_model(
    model_path: Option<&str>,
    local_files_only: bool,
) -> LocalModelProbeStatus {
    let cleaned = model_path.map(str::trim).filter(|s| !s.is_empty());
    let Some(raw_path) = cleaned else {
        return LocalModelProbeStatus {
            local_files_only,
            model_path: None,
            model_exists: false,
            manifest_exists: false,
            backend: LOCAL_RERANK_BACKEND.to_string(),
        };
    };

    let p = Path::new(raw_path);
    if contains_parent_traversal(p) {
        return LocalModelProbeStatus {
            local_files_only,
            model_path: Some(raw_path.to_string()),
            model_exists: false,
            manifest_exists: false,
            backend: LOCAL_RERANK_BACKEND.to_string(),
        };
    }

    let (model_exists, manifest_exists) = if p.is_file() {
        let parent_has_manifest = p.parent().is_some_and(has_manifest_in_dir);
        let is_manifest_file = p
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| matches!(n, "manifest.json" | "config.json" | "tokenizer.json"));
        (true, parent_has_manifest || is_manifest_file)
    } else if p.is_dir() {
        (has_onnx_in_dir(p), has_manifest_in_dir(p))
    } else {
        (false, false)
    };

    LocalModelProbeStatus {
        local_files_only,
        model_path: Some(raw_path.to_string()),
        model_exists,
        manifest_exists,
        backend: LOCAL_RERANK_BACKEND.to_string(),
    }
}

/// 可注入测试中断条件的同进程本地重排实现（默认使用 `SlidingWindowConfig::default()`）。
pub fn rerank_local_with_hook<F>(
    query: &str,
    candidates: &[LocalRerankCandidate],
    model_path: Option<&str>,
    timeout_ms: Option<u64>,
    local_files_only: bool,
    cfg: SlidingWindowConfig,
    mut should_stop: F,
) -> LocalRerankResponse
where
    F: FnMut(usize) -> bool,
{
    let model_probe = probe_local_model(model_path, local_files_only);
    if candidates.is_empty() {
        return LocalRerankResponse {
            ordered_ids: Vec::new(),
            items: Vec::new(),
            partial: false,
            scored_count: 0,
            provider: LOCAL_RERANK_PROVIDER.to_string(),
            model_probe,
        };
    }

    let query_tokens = tokenize_for_rerank(query);
    let prepared_query = PreparedQuery::new(&query_tokens);
    let started = Instant::now();
    let deadline = timeout_ms.map(Duration::from_millis);

    let mut scored_records: Vec<(usize, LocalRerankScoredItem)> = Vec::new();
    let mut unscored_records: Vec<LocalRerankScoredItem> = Vec::new();
    let mut partial = false;

    for (idx, candidate) in candidates.iter().enumerate() {
        let timed_out = deadline.is_some_and(|limit| started.elapsed() >= limit);
        if timed_out || should_stop(scored_records.len()) {
            partial = true;
            for rest in &candidates[idx..] {
                unscored_records.push(LocalRerankScoredItem {
                    id: rest.id.clone(),
                    score: 0.0,
                    scored: false,
                    best_window_index: 0,
                });
            }
            break;
        }
        let (score, best_window_index) =
            score_candidate_max_pooling_prepared(&prepared_query, candidate, cfg);
        scored_records.push((
            idx,
            LocalRerankScoredItem {
                id: candidate.id.clone(),
                score,
                scored: true,
                best_window_index,
            },
        ));
    }

    scored_records.sort_by(|(idx_a, item_a), (idx_b, item_b)| {
        item_b
            .score
            .partial_cmp(&item_a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| idx_a.cmp(idx_b))
    });

    let scored_count = scored_records.len();
    let mut items: Vec<LocalRerankScoredItem> =
        scored_records.into_iter().map(|(_, item)| item).collect();
    items.extend(unscored_records);
    let ordered_ids = items.iter().map(|item| item.id.clone()).collect();

    LocalRerankResponse {
        ordered_ids,
        items,
        partial,
        scored_count,
        provider: LOCAL_RERANK_PROVIDER.to_string(),
        model_probe,
    }
}

/// 同进程本地重排主入口（`canon_rerank_local` 调用）。
pub fn rerank_local_sync(
    query: &str,
    candidates: &[LocalRerankCandidate],
    model_path: Option<&str>,
    timeout_ms: Option<u64>,
    local_files_only: bool,
) -> LocalRerankResponse {
    rerank_local_with_hook(
        query,
        candidates,
        model_path,
        timeout_ms,
        local_files_only,
        SlidingWindowConfig::default(),
        |_| false,
    )
}

/// 启用 `ort-onnx` feature 时的同进程本地重排入口：优先调用外部 [`OnnxCrossEncoderBackend`]，
/// 单条打分失败时回落至预计算滑窗打分。
#[cfg(feature = "ort-onnx")]
pub fn rerank_local_with_onnx_backend(
    backend: &dyn OnnxCrossEncoderBackend,
    query: &str,
    candidates: &[LocalRerankCandidate],
    model_path: Option<&str>,
    timeout_ms: Option<u64>,
    local_files_only: bool,
    cfg: SlidingWindowConfig,
) -> LocalRerankResponse {
    let model_probe = probe_local_model(model_path, local_files_only);
    if candidates.is_empty() {
        return LocalRerankResponse {
            ordered_ids: Vec::new(),
            items: Vec::new(),
            partial: false,
            scored_count: 0,
            provider: LOCAL_RERANK_PROVIDER.to_string(),
            model_probe,
        };
    }

    let started = Instant::now();
    let deadline = timeout_ms.map(Duration::from_millis);

    let mut scored_records: Vec<(usize, LocalRerankScoredItem)> = Vec::new();
    let mut unscored_records: Vec<LocalRerankScoredItem> = Vec::new();
    let mut partial = false;

    for (idx, candidate) in candidates.iter().enumerate() {
        if deadline.is_some_and(|limit| started.elapsed() >= limit) {
            partial = true;
            for rest in &candidates[idx..] {
                unscored_records.push(LocalRerankScoredItem {
                    id: rest.id.clone(),
                    score: 0.0,
                    scored: false,
                    best_window_index: 0,
                });
            }
            break;
        }
        // DEF-048: 单条 ONNX 推理失败时标记 partial=true 并归入 unscored_records，
        // 禁止把不同量纲的词面分混入 ONNX logit 排序池并伪报 scored:true / partial:false。
        match score_candidate_with_onnx_backend(backend, query, candidate, cfg) {
            Ok((score, best_window_index)) => {
                scored_records.push((
                    idx,
                    LocalRerankScoredItem {
                        id: candidate.id.clone(),
                        score,
                        scored: true,
                        best_window_index,
                    },
                ));
            }
            Err(err) => {
                log::warn!(
                    "[rerank_local] ONNX scoring failed for candidate '{}' (marking partial): {err}",
                    candidate.id
                );
                partial = true;
                unscored_records.push(LocalRerankScoredItem {
                    id: candidate.id.clone(),
                    score: 0.0,
                    scored: false,
                    best_window_index: 0,
                });
            }
        }
    }

    scored_records.sort_by(|(idx_a, item_a), (idx_b, item_b)| {
        item_b
            .score
            .partial_cmp(&item_a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| idx_a.cmp(idx_b))
    });

    let scored_count = scored_records.len();
    let mut items: Vec<LocalRerankScoredItem> =
        scored_records.into_iter().map(|(_, item)| item).collect();
    items.extend(unscored_records);
    let ordered_ids = items.iter().map(|item| item.id.clone()).collect();

    LocalRerankResponse {
        ordered_ids,
        items,
        partial,
        scored_count,
        provider: LOCAL_RERANK_PROVIDER.to_string(),
        model_probe,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cand(id: &str, title: &str, snippet: &str) -> LocalRerankCandidate {
        LocalRerankCandidate {
            id: id.to_string(),
            title: title.to_string(),
            snippet: snippet.to_string(),
            source: None,
            path: None,
        }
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
    fn probe_local_model_checks_filesystem_strictly_offline() {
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

        let dir_probe = probe_local_model(Some(&dir.to_string_lossy()), true);
        assert!(dir_probe.local_files_only);
        assert!(dir_probe.model_exists);
        assert!(dir_probe.manifest_exists);

        let file_probe = probe_local_model(Some(&model_file.to_string_lossy()), true);
        assert!(file_probe.model_exists);
        assert!(file_probe.manifest_exists);

        let missing_probe = probe_local_model(Some("/nonexistent/local/rerank/model.onnx"), true);
        assert!(missing_probe.local_files_only);
        assert!(!missing_probe.model_exists);
        assert!(!missing_probe.manifest_exists);

        let traversal_probe = probe_local_model(Some("../secret/model.onnx"), true);
        assert!(!traversal_probe.model_exists);
        assert!(!traversal_probe.manifest_exists);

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
        let lead =
            "the quiet stone corridor stretches endlessly beneath ancient pines. ".repeat(16);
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
}
