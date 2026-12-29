// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! MOD-04：Rust 同进程本地重排引擎（纯 Rust 滑窗词法交叉打分 + 严格离线路径诊断）。
//!
//! 特性：
//! - `512-token`（安全字符/词边界切片、`overlap = 80`）滑窗 `max-pooling`：
//!   确保超长文本末尾关键线索与跨窗短语均不丢失；
//! - 诚实后端声明：当前构建仅包含纯 Rust 滑窗词法重排（未内置 ONNX Runtime 依赖），
//!   `probe_local_model` 仅作离线只读路径/manifest 诊断并显式回报 `onnx_runtime_available = false`、
//!   `model_exists = false`，绝不将本地 `.onnx` 文件误报为已启用神经推理；
//! - 超时部分重排降级：超时后已打分候选按分数降序排前，未及打分候选保留原输入（RRF）尾序，
//!   完整保留全部候选集并显式返回 `partial` / `scored_count` / `provider`。

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// Rust 同进程本地重排 provider 标识（与远端 HTTP / LLM JSON / RRF fallback 隔离）。
pub const LOCAL_RERANK_PROVIDER: &str = "local_lexical";
/// Rust 同进程本地混合语义重排 provider 标识（稠密向量余弦 + BM25-IDF 滑窗融合）。
pub const LOCAL_HYBRID_SEMANTIC_PROVIDER: &str = "local_hybrid_semantic";
/// 默认滑窗大小（tokens）。
pub const RERANK_WINDOW_TOKENS: usize = 512;
/// 默认滑窗重叠（tokens）。
pub const RERANK_WINDOW_OVERLAP: usize = 80;

/// 本地重排后端标识（纯 Rust 滑窗词法重排）。
pub const LOCAL_RERANK_BACKEND: &str = "rust_sliding_window_lexical";
/// 本地混合语义重排后端标识（稠密嵌入余弦 + BM25-IDF 滑窗交叉打分）。
pub const LOCAL_HYBRID_BACKEND: &str = "rust_bm25_sliding_window_dense_cosine";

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
    /// 可选稠密嵌入向量（来自 LanceDB / 本地或远端 Embedding 索引）；存在时启用混合语义余弦融合。
    #[serde(default)]
    pub embedding: Option<Vec<f32>>,
}

/// 本地重排离线路径诊断结果（零网络请求；当前构建未编译 ONNX Runtime，仅执行纯 Rust 词法重排）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalModelProbeStatus {
    pub local_files_only: bool,
    pub model_path: Option<String>,
    /// 当前构建未内置 ONNX 推理后端，恒为 `false`，避免将本地 `.onnx` 误报为可用神经重排模型。
    pub model_exists: bool,
    pub manifest_exists: bool,
    pub backend: String,
    /// 当前构建是否编译并启用了本地 ONNX Runtime（本构建恒为 `false`）。
    #[serde(default)]
    pub onnx_runtime_available: bool,
    /// 当调用方传入 `model_path` 时的诚实诊断说明（明确告知仍使用词法滑窗而非 ONNX 推理）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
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

/// 计算两个稠密向量的归一化余弦相似度（映射至 `[0.0, 1.0]`）；维度不匹配或零向量返回 `None`。
pub fn normalized_cosine_similarity(a: &[f32], b: &[f32]) -> Option<f64> {
    if a.is_empty() || a.len() != b.len() {
        return None;
    }
    let mut dot = 0.0_f64;
    let mut norm_a = 0.0_f64;
    let mut norm_b = 0.0_f64;
    for (&x, &y) in a.iter().zip(b.iter()) {
        if !x.is_finite() || !y.is_finite() {
            return None;
        }
        let xf = x as f64;
        let yf = y as f64;
        dot += xf * yf;
        norm_a += xf * xf;
        norm_b += yf * yf;
    }
    let denom = norm_a.sqrt() * norm_b.sqrt();
    if denom <= 1e-12 {
        return None;
    }
    let cos = (dot / denom).clamp(-1.0, 1.0);
    Some((cos + 1.0) * 0.5)
}

/// 候选预分词缓存：单次重排遍历中对每条候选仅分词一次，复用于 IDF、滑窗与 boost。
struct PreTokenizedCandidate {
    title_tokens: Vec<String>,
    snippet_tokens: Vec<String>,
}

impl PreTokenizedCandidate {
    fn from_candidate(cand: &LocalRerankCandidate) -> Self {
        Self {
            title_tokens: tokenize_for_rerank(&cand.title),
            snippet_tokens: tokenize_for_rerank(&cand.snippet),
        }
    }
}

/// 基于预分词候选批次计算查询词元 BM25-IDF 权重（稀有专名权重高于泛词，空批次返回等权 1.0）。
fn compute_batch_idf_weights_pretokenized<'a>(
    query: &PreparedQuery<'a>,
    pretokenized: &[PreTokenizedCandidate],
) -> HashMap<&'a str, f64> {
    let n = pretokenized.len() as f64;
    let mut df: HashMap<&'a str, usize> = HashMap::new();
    for cand in pretokenized {
        let mut present: HashSet<&str> = HashSet::new();
        for tok in cand.title_tokens.iter().chain(cand.snippet_tokens.iter()) {
            if let Some(&q_ref) = query.seen_tokens.get(tok.as_str()) {
                present.insert(q_ref);
            }
        }
        for q_ref in present {
            *df.entry(q_ref).or_insert(0) += 1;
        }
    }
    let mut idf = HashMap::with_capacity(query.unique_tokens.len());
    for &qt in &query.unique_tokens {
        let doc_freq = *df.get(qt).unwrap_or(&0) as f64;
        let val = (((n - doc_freq + 0.5) / (doc_freq + 0.5)).max(1e-6) + 1.0).ln();
        idf.insert(qt, val.max(0.1));
    }
    idf
}

/// 使用预分词结果对单条候选做滑窗 `max-pooling` 打分，返回 `(总分, 最佳窗口索引)`。
fn score_pretokenized_max_pooling(
    query: &PreparedQuery<'_>,
    pre: &PreTokenizedCandidate,
    cfg: SlidingWindowConfig,
) -> (f64, usize) {
    if query.is_empty() {
        return (0.0, 0);
    }
    let mut best_score = 0.0_f64;
    let mut best_window_index = 0usize;
    let windows = build_token_windows(&pre.snippet_tokens, cfg);
    for (idx, win) in windows {
        let s = score_token_window_prepared(query, win);
        if s > best_score {
            best_score = s;
            best_window_index = idx;
        }
    }
    let title_score = score_token_window_prepared(query, &pre.title_tokens) * 0.25;
    (best_score + title_score, best_window_index)
}

/// 计算单个滑窗与 query token 序列的局部交叉相关性得分（区间约 `[0.0, 1.0]`）。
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
pub fn score_candidate_max_pooling(
    query_tokens: &[String],
    candidate: &LocalRerankCandidate,
    cfg: SlidingWindowConfig,
) -> (f64, usize) {
    let prepared = PreparedQuery::new(query_tokens);
    score_candidate_max_pooling_prepared(&prepared, candidate, cfg)
}

fn contains_parent_traversal(path: &Path) -> bool {
    path.components().any(|c| matches!(c, Component::ParentDir))
}

fn has_manifest_in_dir(dir: &Path) -> bool {
    ["manifest.json", "config.json", "tokenizer.json"]
        .iter()
        .any(|name| dir.join(name).is_file())
}

/// 未内置 ONNX 推理运行时且调用方传入路径时的诚实诊断提示。
pub const LOCAL_RERANK_NO_ONNX_NOTE: &str =
    "ONNX runtime is not compiled in this build; using pure Rust sliding-window lexical reranking.";

/// 严格离线本地路径/manifest 诊断：绝对零 HTTP/HEAD 网络探测；
/// 当前构建未包含 ONNX Runtime，始终诚实回报 `onnx_runtime_available = false` 与 `model_exists = false`。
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
            onnx_runtime_available: false,
            note: None,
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
            onnx_runtime_available: false,
            note: Some(
                "Rejected path containing parent traversal; using pure Rust lexical reranking."
                    .to_string(),
            ),
        };
    }

    let manifest_exists = if p.is_file() {
        let parent_has_manifest = p.parent().is_some_and(has_manifest_in_dir);
        let is_manifest_file = p
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| matches!(n, "manifest.json" | "config.json" | "tokenizer.json"));
        parent_has_manifest || is_manifest_file
    } else if p.is_dir() {
        has_manifest_in_dir(p)
    } else {
        false
    };

    LocalModelProbeStatus {
        local_files_only,
        model_path: Some(raw_path.to_string()),
        model_exists: false,
        manifest_exists,
        backend: LOCAL_RERANK_BACKEND.to_string(),
        onnx_runtime_available: false,
        note: Some(LOCAL_RERANK_NO_ONNX_NOTE.to_string()),
    }
}

/// 确定性离线子词稠密语义投影（128 维 FNV-1a signed feature hashing，零外部模型依赖）。
/// 在无远端 embedding 时提供 CJK 1/2/3-gram + ASCII 子词余弦语义信号，与 BM25-IDF 滑窗互补。
fn project_text_to_local_dense_vec(text: &str) -> [f32; 128] {
    let mut vec = [0.0_f32; 128];
    let mut accum = |feature: &str, weight: f32| {
        let mut h: u64 = 0xcbf29ce484222325;
        for b in feature.as_bytes() {
            h ^= u64::from(*b);
            h = h.wrapping_mul(0x100000001b3);
        }
        let idx = (h as usize) & 127;
        let sign = if ((h >> 7) & 1) == 0 {
            1.0_f32
        } else {
            -1.0_f32
        };
        vec[idx] += sign * weight;
    };
    let mut cjk_buf: Vec<char> = Vec::new();
    let flush_cjk = |buf: &mut Vec<char>, acc: &mut dyn FnMut(&str, f32)| {
        let mut s = String::with_capacity(12);
        for w in 1..=3 {
            if buf.len() < w {
                continue;
            }
            let weight = match w {
                1 => 0.45,
                2 => 1.0,
                _ => 1.35,
            };
            for win in buf.windows(w) {
                s.clear();
                for &c in win {
                    s.push(c);
                }
                acc(&s, weight);
            }
        }
        buf.clear();
    };
    let mut ascii_buf = String::new();
    for ch in text.chars() {
        if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            if !ascii_buf.is_empty() {
                accum(&ascii_buf, 1.0);
                ascii_buf.clear();
            }
            cjk_buf.push(ch);
        } else if ch.is_ascii_alphanumeric() {
            if !cjk_buf.is_empty() {
                flush_cjk(&mut cjk_buf, &mut accum);
            }
            ascii_buf.push(ch.to_ascii_lowercase());
        } else {
            if !cjk_buf.is_empty() {
                flush_cjk(&mut cjk_buf, &mut accum);
            }
            if !ascii_buf.is_empty() {
                accum(&ascii_buf, 1.0);
                ascii_buf.clear();
            }
        }
    }
    if !cjk_buf.is_empty() {
        flush_cjk(&mut cjk_buf, &mut accum);
    }
    if !ascii_buf.is_empty() {
        accum(&ascii_buf, 1.0);
    }
    let norm = vec.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > 0.0 && norm.is_finite() {
        for v in &mut vec {
            *v /= norm;
        }
    }
    vec
}

fn compute_hybrid_candidate_score(
    lexical_score: f64,
    query_embedding: Option<&[f32]>,
    candidate: &LocalRerankCandidate,
    has_dense_pair: bool,
    offline_query_vec: Option<&[f32; 128]>,
) -> f64 {
    let lexical_norm = lexical_score / 1.25;
    match (query_embedding, candidate.embedding.as_deref()) {
        (Some(qe), Some(ce)) => match normalized_cosine_similarity(qe, ce) {
            Some(sem) => 0.55 * sem + 0.45 * lexical_norm,
            None if has_dense_pair => 0.725 * lexical_norm,
            None => lexical_score,
        },
        _ if has_dense_pair => 0.725 * lexical_norm,
        _ => match offline_query_vec {
            Some(oq) => {
                let cand_text = format!("{} {}", candidate.title, candidate.snippet);
                let oc = project_text_to_local_dense_vec(&cand_text);
                // 离线 128 维哈希投影易产生碰撞噪声，降权至 3% 仅作平局微调，以词法/IDF 为主。
                let subword_sem = normalized_cosine_similarity(oq, &oc)
                    .map(|norm| (norm * 2.0 - 1.0).max(0.0))
                    .unwrap_or(0.0);
                (0.97 * lexical_score + 0.03 * (subword_sem * 1.25)).min(1.25)
            }
            None => lexical_score,
        },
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
    should_stop: F,
) -> LocalRerankResponse
where
    F: FnMut(usize) -> bool,
{
    rerank_local_with_embeddings_hook(
        query,
        candidates,
        None,
        model_path,
        timeout_ms,
        local_files_only,
        cfg,
        should_stop,
    )
}

/// 支持稠密向量语义融合 + BM25-IDF 滑窗的同进程本地重排实现。
#[allow(clippy::too_many_arguments)]
pub fn rerank_local_with_embeddings_hook<F>(
    query: &str,
    candidates: &[LocalRerankCandidate],
    query_embedding: Option<&[f32]>,
    model_path: Option<&str>,
    timeout_ms: Option<u64>,
    local_files_only: bool,
    cfg: SlidingWindowConfig,
    mut should_stop: F,
) -> LocalRerankResponse
where
    F: FnMut(usize) -> bool,
{
    rerank_local_with_embeddings_dyn(
        query,
        candidates,
        query_embedding,
        model_path,
        timeout_ms,
        local_files_only,
        cfg,
        &mut should_stop,
    )
}

fn compute_candidate_idf_boost(
    prepared_query: &PreparedQuery<'_>,
    idf_weights: Option<&HashMap<&str, f64>>,
    pretokenized: Option<&[PreTokenizedCandidate]>,
    idx: usize,
) -> f64 {
    let (Some(weights), Some(pre_list)) = (idf_weights, pretokenized) else {
        return 0.0;
    };
    let pre = &pre_list[idx];
    let cand_tokens: HashSet<&str> = pre
        .title_tokens
        .iter()
        .chain(pre.snippet_tokens.iter())
        .map(String::as_str)
        .collect();
    let mut matched_w = 0.0_f64;
    let mut total_w = 0.0_f64;
    for &qt in &prepared_query.unique_tokens {
        let w = *weights.get(qt).unwrap_or(&1.0);
        total_w += w;
        if cand_tokens.contains(qt) {
            matched_w += w;
        }
    }
    if total_w > 0.0 {
        0.10 * (matched_w / total_w)
    } else {
        0.0
    }
}

#[allow(clippy::too_many_arguments)]
fn rerank_local_with_embeddings_dyn(
    query: &str,
    candidates: &[LocalRerankCandidate],
    query_embedding: Option<&[f32]>,
    model_path: Option<&str>,
    timeout_ms: Option<u64>,
    local_files_only: bool,
    cfg: SlidingWindowConfig,
    should_stop: &mut dyn FnMut(usize) -> bool,
) -> LocalRerankResponse {
    let mut model_probe = probe_local_model(model_path, local_files_only);
    let has_dense_pair = query_embedding.is_some_and(|qe| {
        candidates.iter().any(|c| {
            c.embedding
                .as_deref()
                .and_then(|ce| normalized_cosine_similarity(qe, ce))
                .is_some()
        })
    });
    if has_dense_pair {
        model_probe.backend = LOCAL_HYBRID_BACKEND.to_string();
    }
    let provider = if has_dense_pair {
        LOCAL_HYBRID_SEMANTIC_PROVIDER
    } else {
        LOCAL_RERANK_PROVIDER
    };

    if candidates.is_empty() {
        return LocalRerankResponse {
            ordered_ids: Vec::new(),
            items: Vec::new(),
            partial: false,
            scored_count: 0,
            provider: provider.to_string(),
            model_probe,
        };
    }

    let query_tokens = tokenize_for_rerank(query);
    let prepared_query = PreparedQuery::new(&query_tokens);
    let offline_query_vec = (!has_dense_pair && !query.trim().is_empty())
        .then(|| project_text_to_local_dense_vec(query));
    let started = Instant::now();
    let deadline = timeout_ms.map(Duration::from_millis);
    // 仅当有时间预算且查询非空时对候选执行一次预分词，避免 IDF + 滑窗 + boost 三重分词。
    let pretokenized: Option<Vec<PreTokenizedCandidate>> =
        if !prepared_query.is_empty() && timeout_ms != Some(0) {
            Some(
                candidates
                    .iter()
                    .map(PreTokenizedCandidate::from_candidate)
                    .collect(),
            )
        } else {
            None
        };
    let idf_weights = pretokenized.as_ref().and_then(|pre| {
        if pre.len() >= 2 {
            Some(compute_batch_idf_weights_pretokenized(&prepared_query, pre))
        } else {
            None
        }
    });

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
        let (lexical_raw, best_window_index) = if let Some(ref pre_list) = pretokenized {
            score_pretokenized_max_pooling(&prepared_query, &pre_list[idx], cfg)
        } else {
            score_candidate_max_pooling_prepared(&prepared_query, candidate, cfg)
        };
        // BM25-IDF 稀有专名增益（复用预分词结果，零重复分词）
        let idf_boost = compute_candidate_idf_boost(
            &prepared_query,
            idf_weights.as_ref(),
            pretokenized.as_deref(),
            idx,
        );
        let lexical_score = (lexical_raw + idf_boost).min(1.25);
        let final_score = compute_hybrid_candidate_score(
            lexical_score,
            query_embedding,
            candidate,
            has_dense_pair,
            offline_query_vec.as_ref(),
        );
        scored_records.push((
            idx,
            LocalRerankScoredItem {
                id: candidate.id.clone(),
                score: final_score,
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
        provider: provider.to_string(),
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

/// 支持可选稠密向量的同步重排主入口（`canon_rerank_local` 调用）。
pub fn rerank_local_hybrid_sync(
    query: &str,
    candidates: &[LocalRerankCandidate],
    query_embedding: Option<&[f32]>,
    model_path: Option<&str>,
    timeout_ms: Option<u64>,
    local_files_only: bool,
) -> LocalRerankResponse {
    rerank_local_with_embeddings_hook(
        query,
        candidates,
        query_embedding,
        model_path,
        timeout_ms,
        local_files_only,
        SlidingWindowConfig::default(),
        |_| false,
    )
}

#[cfg(test)]
#[path = "rerank_local_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "rerank_local_w3b_tests.rs"]
mod w3b_tests;
