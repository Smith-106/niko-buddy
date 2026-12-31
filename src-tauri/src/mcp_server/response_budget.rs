// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! 全局 MCP `tools/call` 响应 Token 预算与结构化 JSON 截断信封（`#219-4`）。
//!
//! 设计不变量：
//! - 从 `tools/call` 的 `arguments` 透明剥离全局可选元参数 `maxResponseChars` / `max_response_chars`
//!   与 `detailLevel` / `detail_level`，全仓 54 个工具无需膨胀 `inputSchema` 即可原生支持；
//! - 绝不做破坏 JSON 结构的原始字符串切片，返回值经 `serde_json::to_string` 必须 100% 为合法 JSON；
//! - `DetailLevel::Full` 且未超限时零修改原样返回；
//! - 超限或 `Summary` / `Compact` 档位下优先保留核心元信息并渐进裁剪长数组/长文本，对于合理预算
//!   （`>= 200` 字节/字符）最终序列化长度严格 `<= max_response_chars`。

use std::collections::BTreeMap;

use serde_json::{json, Map, Value};

/// 响应详略档位。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum DetailLevel {
    Summary,
    Compact,
    #[default]
    Full,
}

impl DetailLevel {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "summary" => Some(Self::Summary),
            "compact" => Some(Self::Compact),
            "full" => Some(Self::Full),
            _ => None,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Summary => "summary",
            Self::Compact => "compact",
            Self::Full => "full",
        }
    }
}

/// 单次 `tools/call` 解析出的响应预算配置。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct ResponseBudgetOptions {
    pub max_response_chars: Option<usize>,
    pub detail_level: DetailLevel,
}

const META_MAX_CAMEL: &str = "maxResponseChars";
const META_MAX_SNAKE: &str = "max_response_chars";
const META_DETAIL_CAMEL: &str = "detailLevel";
const META_DETAIL_SNAKE: &str = "detail_level";

/// 优先保留的顶层元信息字段（裁剪与降级时最后才动）。
const PRIORITY_KEYS: &[&str] = &[
    "ok",
    "status",
    "code",
    "error",
    "message",
    "summary",
    "jobId",
    "job_id",
    "draftId",
    "draft_id",
    "chapterNumber",
    "chapter_number",
    "acceptedCount",
    "failedCount",
    "committedCount",
    "totalCount",
    "count",
    "total",
    "nextAction",
    "next_action",
    "nextStep",
    "workflowHint",
    "cursor",
    "nextCursor",
    "next_cursor",
    "page",
    "totalPages",
    "hasMore",
    "has_more",
    "offset",
    "limit",
    "prepareId",
    "verdict",
    "passed",
    "dryRun",
    "async",
];

const ENVELOPE_KEYS: &[&str] = &[
    "truncated",
    "omittedCounts",
    "budgetMeta",
    "continuationHint",
];

const DEFAULT_CONTINUATION_HINT: &str =
    "Response condensed to fit budget; paginate via cursor/offset/page or pass detailLevel=\"full\" with a higher maxResponseChars.";
const SHORT_CONTINUATION_HINT: &str = "Condensed; paginate or raise maxResponseChars.";

fn is_priority_key(key: &str) -> bool {
    PRIORITY_KEYS.contains(&key)
}

fn is_envelope_key(key: &str) -> bool {
    ENVELOPE_KEYS.contains(&key)
}

fn parse_max_chars(val: &Value) -> Option<usize> {
    let n = val.as_u64()?;
    if n == 0 {
        return None;
    }
    usize::try_from(n).ok()
}

/// 从 `tools/call` 的 `arguments` 中剥离全局可选元参数 `maxResponseChars`（兼容 `max_response_chars`）
/// 与 `detailLevel`（兼容 `detail_level`），返回解析后的预算配置及剥离后的参数对象（若无任何元参数则返回 `None` 避免多余克隆）。
pub(crate) fn extract_response_budget(args: &Value) -> (ResponseBudgetOptions, Option<Value>) {
    extract_response_budget_impl(args, true)
}

/// 带目标工具 Schema 感知的元参数剥离：若目标工具自身 Schema 已显式声明 `detailLevel`
/// （例如 `gate.check(mechanical)` 原生接受 `detailLevel: "compact" | "full"`），则保留 `detailLevel`
/// 交由工具自身校验与处理，仍照常剥离 `maxResponseChars` / `max_response_chars` / `detail_level`。
pub(crate) fn extract_response_budget_for_schema(
    args: &Value,
    tool_schema: &Value,
) -> (ResponseBudgetOptions, Option<Value>) {
    let tool_owns_detail_level = tool_schema
        .get("properties")
        .and_then(Value::as_object)
        .is_some_and(|props| props.contains_key(META_DETAIL_CAMEL));
    if tool_owns_detail_level {
        extract_response_budget_impl(args, false)
    } else {
        extract_response_budget(args)
    }
}

fn extract_response_budget_impl(
    args: &Value,
    strip_camel_detail_level: bool,
) -> (ResponseBudgetOptions, Option<Value>) {
    let Some(obj) = args.as_object() else {
        return (ResponseBudgetOptions::default(), None);
    };
    let has_max_camel = obj.contains_key(META_MAX_CAMEL);
    let has_max_snake = obj.contains_key(META_MAX_SNAKE);
    let has_detail_camel = strip_camel_detail_level && obj.contains_key(META_DETAIL_CAMEL);
    let has_detail_snake = obj.contains_key(META_DETAIL_SNAKE);

    if !has_max_camel && !has_max_snake && !has_detail_camel && !has_detail_snake {
        return (ResponseBudgetOptions::default(), None);
    }

    let mut cleaned = obj.clone();
    let max_camel_val = cleaned.remove(META_MAX_CAMEL);
    let max_snake_val = cleaned.remove(META_MAX_SNAKE);
    let detail_camel_val = if strip_camel_detail_level {
        cleaned.remove(META_DETAIL_CAMEL)
    } else {
        None
    };
    let detail_snake_val = cleaned.remove(META_DETAIL_SNAKE);

    let max_response_chars = max_camel_val
        .as_ref()
        .and_then(parse_max_chars)
        .or_else(|| max_snake_val.as_ref().and_then(parse_max_chars));

    let detail_level = detail_camel_val
        .as_ref()
        .and_then(Value::as_str)
        .and_then(DetailLevel::parse)
        .or_else(|| {
            detail_snake_val
                .as_ref()
                .and_then(Value::as_str)
                .and_then(DetailLevel::parse)
        })
        .unwrap_or(DetailLevel::Full);

    (
        ResponseBudgetOptions {
            max_response_chars,
            detail_level,
        },
        Some(Value::Object(cleaned)),
    )
}

fn serialized_len(value: &Value) -> usize {
    serde_json::to_string(value).map(|s| s.len()).unwrap_or(0)
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> (String, usize) {
    if s.len() <= max_bytes {
        return (s.to_string(), 0);
    }
    if max_bytes <= 3 {
        let kept: String = "...".chars().take(max_bytes).collect();
        return (kept, s.chars().count());
    }
    let budget = max_bytes - 3;
    let mut end = 0;
    for (idx, ch) in s.char_indices() {
        let next = idx + ch.len_utf8();
        if next > budget {
            break;
        }
        end = next;
    }
    let omitted_chars = s[end..].chars().count();
    (format!("{}...", &s[..end]), omitted_chars)
}

#[derive(Clone, Copy)]
struct PruneProfile {
    max_array_items: usize,
    max_string_bytes: usize,
    max_priority_string_bytes: usize,
    max_depth: usize,
    summarize_non_priority_objects: bool,
}

fn record_omitted(omitted: &mut BTreeMap<String, usize>, key: String, delta: usize) {
    if delta > 0 {
        *omitted.entry(key).or_insert(0) += delta;
    }
}

fn prune_value(
    value: &Value,
    path: &str,
    depth: usize,
    profile: PruneProfile,
    omitted: &mut BTreeMap<String, usize>,
) -> Value {
    match value {
        Value::String(s) => {
            let limit = if depth == 1 && is_priority_key(path) {
                profile.max_priority_string_bytes
            } else {
                profile.max_string_bytes
            };
            if s.len() > limit {
                let (trimmed, omitted_chars) = truncate_utf8_bytes(s, limit);
                let label = if path.is_empty() {
                    "text_chars".to_string()
                } else {
                    format!("{path}_chars")
                };
                record_omitted(omitted, label, omitted_chars.max(1));
                Value::String(trimmed)
            } else {
                Value::String(s.clone())
            }
        }
        Value::Array(arr) => {
            let keep = arr.len().min(profile.max_array_items);
            let dropped = arr.len().saturating_sub(keep);
            if dropped > 0 {
                let label = if path.is_empty() {
                    "items".to_string()
                } else {
                    path.to_string()
                };
                record_omitted(omitted, label, dropped);
            }
            if depth >= profile.max_depth && !arr.is_empty() {
                if keep > 0 {
                    let label = if path.is_empty() {
                        "items".to_string()
                    } else {
                        path.to_string()
                    };
                    record_omitted(omitted, label, keep);
                }
                return Value::Array(Vec::new());
            }
            let out = arr
                .iter()
                .take(keep)
                .map(|item| prune_value(item, path, depth + 1, profile, omitted))
                .collect();
            Value::Array(out)
        }
        Value::Object(map) => {
            if depth >= profile.max_depth && !map.is_empty() {
                let label = if path.is_empty() {
                    "fields".to_string()
                } else {
                    path.to_string()
                };
                record_omitted(omitted, label, map.len());
                return json!({ "_omittedKeys": map.len() });
            }
            let mut out = Map::new();
            for (k, v) in map {
                if depth == 0 && is_envelope_key(k) {
                    continue;
                }
                if depth == 0 && profile.summarize_non_priority_objects && !is_priority_key(k) {
                    match v {
                        Value::Array(arr) => {
                            if !arr.is_empty() {
                                record_omitted(omitted, k.clone(), arr.len());
                            }
                            out.insert(k.clone(), Value::Array(Vec::new()));
                            continue;
                        }
                        Value::Object(inner) => {
                            if !inner.is_empty() {
                                record_omitted(omitted, k.clone(), inner.len());
                                out.insert(k.clone(), json!({ "_omittedKeys": inner.len() }));
                            } else {
                                out.insert(k.clone(), json!({}));
                            }
                            continue;
                        }
                        _ => {}
                    }
                }
                let child_path = if path.is_empty() { k.as_str() } else { path };
                out.insert(
                    k.clone(),
                    prune_value(v, child_path, depth + 1, profile, omitted),
                );
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn build_envelope(
    pruned: Value,
    omitted: &BTreeMap<String, usize>,
    opts: &ResponseBudgetOptions,
    original_chars: usize,
    hint: Option<&str>,
) -> Value {
    let mut obj = match pruned {
        Value::Object(map) => map,
        other => {
            let mut wrapped = Map::new();
            wrapped.insert("data".to_string(), other);
            wrapped
        }
    };
    let omitted_map: Map<String, Value> =
        omitted.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    obj.insert("truncated".to_string(), json!(true));
    obj.insert("omittedCounts".to_string(), Value::Object(omitted_map));
    if let Some(hint_str) = hint {
        obj.insert("continuationHint".to_string(), json!(hint_str));
    }
    obj.insert(
        "budgetMeta".to_string(),
        json!({
            "detailLevel": opts.detail_level.as_str(),
            "maxResponseChars": opts.max_response_chars,
            "originalChars": original_chars,
            "finalChars": 0,
        }),
    );
    let mut envelope = Value::Object(obj);
    finalize_budget_meta_len(&mut envelope);
    envelope
}

fn finalize_budget_meta_len(envelope: &mut Value) {
    for _ in 0..3 {
        let len = serialized_len(envelope);
        if let Some(meta) = envelope
            .get_mut("budgetMeta")
            .and_then(Value::as_object_mut)
        {
            meta.insert("finalChars".to_string(), json!(len));
        }
    }
}

fn sync_omitted_counts(envelope: &mut Value, omitted: &BTreeMap<String, usize>) {
    if let Some(obj) = envelope.as_object_mut() {
        let omitted_map: Map<String, Value> =
            omitted.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
        obj.insert("omittedCounts".to_string(), Value::Object(omitted_map));
    }
    finalize_budget_meta_len(envelope);
}

fn fit_envelope_to_budget(
    mut envelope: Value,
    mut omitted: BTreeMap<String, usize>,
    opts: &ResponseBudgetOptions,
    original_chars: usize,
    budget: usize,
) -> Value {
    if serialized_len(&envelope) <= budget {
        return envelope;
    }

    // 阶段 B：按体积从大到小逐个移除非优先顶层字段
    loop {
        if serialized_len(&envelope) <= budget {
            return envelope;
        }
        let next_drop = envelope.as_object().and_then(|obj| {
            obj.iter()
                .filter(|(k, _)| !is_priority_key(k) && !is_envelope_key(k))
                .max_by_key(|(k, v)| k.len() + serialized_len(v))
                .map(|(k, _)| k.clone())
        });
        let Some(key) = next_drop else {
            break;
        };
        if let Some(obj) = envelope.as_object_mut() {
            obj.remove(&key);
        }
        record_omitted(&mut omitted, "droppedFields".to_string(), 1);
        sync_omitted_counts(&mut envelope, &omitted);
    }

    // 阶段 C：缩短提示语并压缩 omittedCounts 体积
    if serialized_len(&envelope) > budget {
        if let Some(obj) = envelope.as_object_mut() {
            obj.insert(
                "continuationHint".to_string(),
                json!(SHORT_CONTINUATION_HINT),
            );
        }
        finalize_budget_meta_len(&mut envelope);
    }
    if serialized_len(&envelope) > budget && omitted.len() > 1 {
        let total: usize = omitted.values().copied().sum();
        omitted.clear();
        omitted.insert("total".to_string(), total.max(1));
        sync_omitted_counts(&mut envelope, &omitted);
    }
    if serialized_len(&envelope) > budget {
        if let Some(obj) = envelope.as_object_mut() {
            obj.remove("continuationHint");
        }
        finalize_budget_meta_len(&mut envelope);
    }

    // 阶段 D：缩短较长的优先字符串字段，再必要时移除较大优先非标量字段
    for max_prio_str in [120usize, 48, 24, 12] {
        if serialized_len(&envelope) <= budget {
            return envelope;
        }
        let mut changed = false;
        if let Some(obj) = envelope.as_object_mut() {
            for (k, v) in obj.iter_mut() {
                if is_envelope_key(k) {
                    continue;
                }
                if let Value::String(s) = v {
                    if s.len() > max_prio_str {
                        let (trimmed, _) = truncate_utf8_bytes(s, max_prio_str);
                        *v = Value::String(trimmed);
                        changed = true;
                    }
                }
            }
        }
        if changed {
            finalize_budget_meta_len(&mut envelope);
        }
    }

    // 若仍超限（如优先字段过多），从大到小移除非核心信封字段
    loop {
        if serialized_len(&envelope) <= budget {
            return envelope;
        }
        let next_drop = envelope.as_object().and_then(|obj| {
            obj.iter()
                .filter(|(k, _)| !is_envelope_key(k))
                .max_by_key(|(k, v)| k.len() + serialized_len(v))
                .map(|(k, _)| k.clone())
        });
        let Some(key) = next_drop else {
            break;
        };
        if let Some(obj) = envelope.as_object_mut() {
            obj.remove(&key);
        }
        if let Some(total) = omitted.get_mut("total") {
            *total += 1;
        } else {
            record_omitted(&mut omitted, "droppedFields".to_string(), 1);
        }
        if omitted.len() > 1 {
            let total: usize = omitted.values().copied().sum();
            omitted.clear();
            omitted.insert("total".to_string(), total.max(1));
        }
        sync_omitted_counts(&mut envelope, &omitted);
    }

    if serialized_len(&envelope) <= budget {
        return envelope;
    }

    // 阶段 E：极小预算（< ~160 字节）退化为最小合法 JSON 信封，绝不产出非法 JSON
    let compact_meta = json!({
        "truncated": true,
        "originalChars": original_chars,
        "detailLevel": opts.detail_level.as_str(),
    });
    if serialized_len(&compact_meta) <= budget {
        return compact_meta;
    }
    let tiny = json!({
        "truncated": true,
        "originalChars": original_chars,
    });
    if serialized_len(&tiny) <= budget {
        return tiny;
    }
    json!({ "truncated": true })
}

/// 按预算与详略档位对 MCP 工具返回 JSON 进行零破坏结构化裁剪。
pub(crate) fn apply_response_budget(value: Value, opts: &ResponseBudgetOptions) -> Value {
    let original_chars = serialized_len(&value);
    let over_budget = opts
        .max_response_chars
        .is_some_and(|max| original_chars > max);

    if opts.detail_level == DetailLevel::Full && !over_budget {
        return value;
    }

    let initial_profile = match opts.detail_level {
        DetailLevel::Summary => PruneProfile {
            max_array_items: 0,
            max_string_bytes: 120,
            max_priority_string_bytes: 200,
            max_depth: 2,
            summarize_non_priority_objects: true,
        },
        DetailLevel::Compact => PruneProfile {
            max_array_items: 5,
            max_string_bytes: 240,
            max_priority_string_bytes: 400,
            max_depth: 3,
            summarize_non_priority_objects: false,
        },
        DetailLevel::Full => PruneProfile {
            max_array_items: 20,
            max_string_bytes: 512,
            max_priority_string_bytes: 800,
            max_depth: 4,
            summarize_non_priority_objects: false,
        },
    };

    let mut omitted = BTreeMap::new();
    let pruned = prune_value(&value, "", 0, initial_profile, &mut omitted);
    let mut envelope = build_envelope(
        pruned,
        &omitted,
        opts,
        original_chars,
        Some(DEFAULT_CONTINUATION_HINT),
    );

    let Some(budget) = opts.max_response_chars else {
        return envelope;
    };

    if serialized_len(&envelope) <= budget {
        return envelope;
    }

    // 阶段 A：按递进裁剪档位逐步收紧数组长度与文本长度
    let stages = [
        PruneProfile {
            max_array_items: 8,
            max_string_bytes: 256,
            max_priority_string_bytes: 360,
            max_depth: 3,
            summarize_non_priority_objects: false,
        },
        PruneProfile {
            max_array_items: 3,
            max_string_bytes: 128,
            max_priority_string_bytes: 240,
            max_depth: 3,
            summarize_non_priority_objects: false,
        },
        PruneProfile {
            max_array_items: 1,
            max_string_bytes: 80,
            max_priority_string_bytes: 160,
            max_depth: 2,
            summarize_non_priority_objects: true,
        },
        PruneProfile {
            max_array_items: 0,
            max_string_bytes: 48,
            max_priority_string_bytes: 120,
            max_depth: 2,
            summarize_non_priority_objects: true,
        },
    ];

    for stage in stages {
        let mut stage_omitted = BTreeMap::new();
        let stage_pruned = prune_value(&value, "", 0, stage, &mut stage_omitted);
        let candidate = build_envelope(
            stage_pruned,
            &stage_omitted,
            opts,
            original_chars,
            Some(DEFAULT_CONTINUATION_HINT),
        );
        omitted = stage_omitted;
        envelope = candidate;
        if serialized_len(&envelope) <= budget {
            return envelope;
        }
    }

    fit_envelope_to_budget(envelope, omitted, opts, original_chars, budget)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_response_budget_strips_camel_and_snake_meta_params() {
        // 无元参数时返回 None（零克隆热路径）
        let plain = json!({ "chapterNumber": 3 });
        let (opts, stripped) = extract_response_budget(&plain);
        assert_eq!(opts, ResponseBudgetOptions::default());
        assert!(stripped.is_none());

        // camelCase 剥离
        let camel = json!({
            "chapterNumber": 3,
            "maxResponseChars": 1500,
            "detailLevel": "compact"
        });
        let (opts, stripped) = extract_response_budget(&camel);
        assert_eq!(opts.max_response_chars, Some(1500));
        assert_eq!(opts.detail_level, DetailLevel::Compact);
        assert_eq!(stripped, Some(json!({ "chapterNumber": 3 })));

        // snake_case 兼容剥离
        let snake = json!({
            "query": "林渊",
            "max_response_chars": 800,
            "detail_level": "SUMMARY"
        });
        let (opts, stripped) = extract_response_budget(&snake);
        assert_eq!(opts.max_response_chars, Some(800));
        assert_eq!(opts.detail_level, DetailLevel::Summary);
        assert_eq!(stripped, Some(json!({ "query": "林渊" })));

        // 目标工具自带 detailLevel 时保留 detailLevel 给工具自身校验
        let gate_schema = json!({
            "type": "object",
            "properties": {
                "text": { "type": "string" },
                "detailLevel": { "type": "string", "enum": ["compact", "full"] }
            }
        });
        let gate_args = json!({
            "text": "正文",
            "detailLevel": "compact",
            "maxResponseChars": 900
        });
        let (gate_opts, gate_stripped) =
            extract_response_budget_for_schema(&gate_args, &gate_schema);
        assert_eq!(gate_opts.max_response_chars, Some(900));
        assert_eq!(gate_opts.detail_level, DetailLevel::Full);
        assert_eq!(
            gate_stripped,
            Some(json!({ "text": "正文", "detailLevel": "compact" }))
        );
    }

    #[test]
    fn full_detail_within_budget_is_returned_unmodified() {
        let payload = json!({
            "ok": true,
            "summary": "all good",
            "items": [1, 2, 3]
        });
        let out_default = apply_response_budget(payload.clone(), &ResponseBudgetOptions::default());
        assert_eq!(out_default, payload);

        let out_generous = apply_response_budget(
            payload.clone(),
            &ResponseBudgetOptions {
                max_response_chars: Some(4096),
                detail_level: DetailLevel::Full,
            },
        );
        assert_eq!(out_generous, payload);
    }

    #[test]
    fn over_budget_large_array_and_chinese_text_yield_valid_json_within_limit() {
        let items: Vec<Value> = (1..=60)
            .map(|i| {
                json!({
                    "id": format!("item-{i}"),
                    "title": format!("第{i}章 青云宗决战伏笔回收"),
                    "body": "玄铁剑光斩破黑雾，".repeat(30)
                })
            })
            .collect();
        let payload = json!({
            "ok": true,
            "status": "completed",
            "jobId": "job-219-001",
            "acceptedCount": 60,
            "failedCount": 0,
            "cursor": "cur-next-61",
            "items": items,
            "rawReport": "超长审校报告内容：".repeat(200)
        });

        for budget in [1200usize, 600, 300, 200] {
            let out = apply_response_budget(
                payload.clone(),
                &ResponseBudgetOptions {
                    max_response_chars: Some(budget),
                    detail_level: DetailLevel::Full,
                },
            );
            let raw = serde_json::to_string(&out).expect("must serialize");
            let reparsed: Value = serde_json::from_str(&raw).expect("must be valid JSON");
            assert!(
                raw.len() <= budget,
                "budget={budget}, actual_len={}, json={raw}",
                raw.len()
            );
            assert_eq!(reparsed["truncated"], json!(true));
            assert!(reparsed["omittedCounts"].is_object());
            assert_eq!(reparsed["budgetMeta"]["detailLevel"], json!("full"));
            assert_eq!(reparsed["budgetMeta"]["maxResponseChars"], json!(budget));
            assert_eq!(reparsed["budgetMeta"]["finalChars"], json!(raw.len()));
            if budget >= 600 {
                assert_eq!(reparsed["ok"], json!(true));
                assert_eq!(reparsed["jobId"], json!("job-219-001"));
                assert_eq!(reparsed["acceptedCount"], json!(60));
            }
        }
    }

    #[test]
    fn summary_compact_full_modes_behave_distinctly() {
        let payload = json!({
            "ok": true,
            "status": "ready",
            "summary": "10 chapters inspected",
            "items": (1..=12).map(|i| json!({"ch": i, "note": "a".repeat(300)})).collect::<Vec<_>>(),
            "details": { "k1": "v1", "k2": "v2", "k3": "v3" }
        });

        let summary_out = apply_response_budget(
            payload.clone(),
            &ResponseBudgetOptions {
                max_response_chars: None,
                detail_level: DetailLevel::Summary,
            },
        );
        assert_eq!(summary_out["truncated"], json!(true));
        assert_eq!(summary_out["budgetMeta"]["detailLevel"], json!("summary"));
        assert_eq!(summary_out["items"], json!([]));
        assert_eq!(summary_out["omittedCounts"]["items"], json!(12));
        assert_eq!(summary_out["ok"], json!(true));
        assert_eq!(summary_out["status"], json!("ready"));

        let compact_out = apply_response_budget(
            payload.clone(),
            &ResponseBudgetOptions {
                max_response_chars: None,
                detail_level: DetailLevel::Compact,
            },
        );
        assert_eq!(compact_out["truncated"], json!(true));
        assert_eq!(compact_out["budgetMeta"]["detailLevel"], json!("compact"));
        assert_eq!(compact_out["items"].as_array().unwrap().len(), 5);
        assert_eq!(compact_out["omittedCounts"]["items"], json!(7));

        let full_out = apply_response_budget(
            payload.clone(),
            &ResponseBudgetOptions {
                max_response_chars: None,
                detail_level: DetailLevel::Full,
            },
        );
        assert_eq!(full_out, payload);
    }

    #[test]
    fn extreme_tiny_budget_and_non_object_values_always_produce_valid_json() {
        let arr_payload = json!((0..100)
            .map(|i| format!("entry-{i}-{}", "x".repeat(40)))
            .collect::<Vec<_>>());
        let wrapped = apply_response_budget(
            arr_payload,
            &ResponseBudgetOptions {
                max_response_chars: Some(250),
                detail_level: DetailLevel::Full,
            },
        );
        let wrapped_raw = serde_json::to_string(&wrapped).unwrap();
        assert!(wrapped_raw.len() <= 250, "len={}", wrapped_raw.len());
        assert_eq!(wrapped["truncated"], json!(true));

        let huge = json!({ "ok": true, "blob": "长文本".repeat(500) });
        for tiny_budget in [100usize, 50, 20, 1] {
            let out = apply_response_budget(
                huge.clone(),
                &ResponseBudgetOptions {
                    max_response_chars: Some(tiny_budget),
                    detail_level: DetailLevel::Summary,
                },
            );
            let raw = serde_json::to_string(&out).unwrap();
            let parsed: Value = serde_json::from_str(&raw).expect("always valid JSON");
            assert_eq!(parsed["truncated"], json!(true));
        }
    }
}
