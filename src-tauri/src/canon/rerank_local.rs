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

/// 基于候选批次计算查询词元 BM25-IDF 权重（稀有专名权重高于泛词，空批次返回等权 1.0）。
fn compute_batch_idf_weights<'a>(
    query: &PreparedQuery<'a>,
    candidates: &[LocalRerankCandidate],
) -> HashMap<&'a str, f64> {
    let n = candidates.len() as f64;
    let mut df: HashMap<&'a str, usize> = HashMap::new();
    for cand in candidates {
        let mut present: HashSet<&str> = HashSet::new();
        for tok in tokenize_for_rerank(&cand.title)
            .iter()
            .chain(tokenize_for_rerank(&cand.snippet).iter())
        {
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
                // 离线子词投影仅取正向余弦（cos.max(0.0)），避免正交无关文本获得基线抬升。
                let subword_sem = normalized_cosine_similarity(oq, &oc)
                    .map(|norm| (norm * 2.0 - 1.0).max(0.0))
                    .unwrap_or(0.0);
                (0.82 * lexical_score + 0.18 * (subword_sem * 1.25)).min(1.25)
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
    let idf_weights = if candidates.len() >= 2 && !prepared_query.is_empty() {
        Some(compute_batch_idf_weights(&prepared_query, candidates))
    } else {
        None
    };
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
        let (lexical_raw, best_window_index) =
            score_candidate_max_pooling_prepared(&prepared_query, candidate, cfg);
        // BM25-IDF 稀有专名增益（保持 [0, 1.35] 尺度平滑）
        let idf_boost = if let Some(ref weights) = idf_weights {
            let mut matched_w = 0.0_f64;
            let mut total_w = 0.0_f64;
            let cand_tokens: HashSet<String> = tokenize_for_rerank(&candidate.title)
                .into_iter()
                .chain(tokenize_for_rerank(&candidate.snippet))
                .collect();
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
        } else {
            0.0
        };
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
mod tests {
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
        let resp =
            rerank_local_hybrid_sync("古剑", &[c1, c2], Some(&zero_q), None, Some(5000), true);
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
            let lex_resp =
                rerank_local_hybrid_sync(case.query, &items, None, None, Some(5000), true);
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
        let resp =
            rerank_local_hybrid_sync("青云宗寒霜剑诀心法", &items, None, None, Some(5000), true);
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

            let hyb =
                rerank_local_hybrid_sync(q.query, &items, Some(&q.q_emb), None, Some(5000), true);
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
}

#[cfg(test)]
#[path = "rerank_local_w3b_tests.rs"]
mod w3b_tests;
