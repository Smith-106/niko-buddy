//! MCP 工具注册表。
//!
//! 设计取向：工具是**编译期注册的静态集合**，不是运行时从外部加载的插件——
//! 这条是硬否决「不引入可执行脚本通道」的直接落实：外部 Agent 只能调用这里
//! 显式 `register` 过的类型化工具，没有任何路径能让它塞进来新代码。
//!
//! 每个工具自带 JSON Schema（`input_schema`），客户端据此生成调用参数；
//! 服务端仍要自己校验（客户端不可信），校验失败的报 `INVALID_PARAMS`。

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use serde_json::{json, Value};

use super::protocol::{INTERNAL_ERROR, INVALID_PARAMS};
use super::session::{SessionScope, ToolExposureMode, ToolNamingStyle, ToolProfile};
use super::tools::{ToolContext, ToolFuture};

/// 全部 4 档 Profile 共享的 26 个严格只读核心/分域工具（含 `tools.describe` / `tools.invoke` 与 `editorial.list_annotations`）。
const SHARED_READ_TOOLS: &[&str] = &[
    "app.info",
    "tools.describe",
    "tools.invoke",
    "project.state",
    "workflow.next",
    "workflow.prepare_chapter_bundle",
    "chapter.read",
    "draft.read",
    "context.prepare_write",
    "rules.get",
    "gate.check",
    "review.audit_bundle",
    "review.analyze",
    "audit.read",
    "editorial.list_annotations",
    "canon.query",
    "outline.read",
    "planning.read",
    "world.read",
    "character.read",
    "knowledge.query",
    "web.fetch",
    "skills.read",
    "reference.query",
    "creative.book_analysis_read",
    "ops.read",
];

/// WriterSub 与 Architect 共享的 16 个项目/规划/世界/图谱写入工具（14 Project + 2 Full；Reviewer 严格隐藏）。
const WRITER_ARCHITECT_WRITE_TOOLS: &[&str] = &[
    "project.manage",
    "ui.navigate",
    "workflow.settle_arc",
    "rules.upsert",
    "audit.resolve",
    "canon.write",
    "snapshot.stage_candidate",
    "snapshot.commit",
    "snapshot.maintenance",
    "outline.write",
    "planning.upsert",
    "world.upsert",
    "character.upsert",
    "creative.book_analysis_write",
    "ops.lease",
    "ops.create_backup",
];

/// 仅 WriterSub 独占的 9 个正文/草稿/主编批注编译/去 AI 规则/导出写入工具（7 Project + 2 Full；Architect 与 Reviewer 均不可见）。
const WRITER_ONLY_WRITE_TOOLS: &[&str] = &[
    "chapter.write",
    "chapter.commit_bundle",
    "draft.patch",
    "draft.rollback_if_regressed",
    "draft.archive",
    "draft.accept",
    "editorial.compile_patch_plan",
    "review.update_anti_ai_rule",
    "ops.export_book",
];

/// WriterSub Compact 首屏工具（Project 16 个 / Full 19 个；覆盖完整写作/修稿/质检/提交热路径）。
const COMPACT_WRITER_TOOLS: &[&str] = &[
    "tools.describe",
    "tools.invoke",
    "workflow.prepare_chapter_bundle",
    "workflow.next",
    "context.prepare_write",
    "rules.get",
    "chapter.read",
    "draft.read",
    "gate.check",
    "review.audit_bundle",
    "canon.query",
    "chapter.write",
    "draft.patch",
    "draft.rollback_if_regressed",
    "draft.archive",
    "snapshot.stage_candidate",
    "draft.accept",
    "snapshot.commit",
    "chapter.commit_bundle",
];

/// Reviewer Compact 首屏工具（Read 11 个 / Project & Full 12 个；严格只读 + `draft.record_review`）。
const COMPACT_REVIEWER_TOOLS: &[&str] = &[
    "tools.describe",
    "tools.invoke",
    "review.audit_bundle",
    "review.analyze",
    "draft.read",
    "draft.record_review",
    "gate.check",
    "rules.get",
    "context.prepare_write",
    "canon.query",
    "chapter.read",
    "audit.read",
];

/// Architect Compact 首屏工具（Project 15 个 / Full 17 个；聚焦开书/规则/大纲/世界观/角色与健康巡检）。
const COMPACT_ARCHITECT_TOOLS: &[&str] = &[
    "tools.describe",
    "tools.invoke",
    "workflow.prepare_chapter_bundle",
    "workflow.next",
    "project.state",
    "rules.get",
    "rules.upsert",
    "outline.read",
    "outline.write",
    "character.read",
    "character.upsert",
    "world.read",
    "world.upsert",
    "audit.read",
    "snapshot.stage_candidate",
    "snapshot.commit",
    "canon.write",
];

impl ToolProfile {
    /// 判断某个工具名是否在 Compact 曝光模式下固定出现在 `tools/list` 首屏。
    ///
    /// 不变量：返回 `true` 的每个工具都必须同时满足 `self.allows(tool_name)`。
    pub fn allows_in_compact_list(self, tool_name: &str) -> bool {
        if !self.allows(tool_name) {
            return false;
        }
        match self {
            Self::WriterSub => COMPACT_WRITER_TOOLS.contains(&tool_name),
            Self::Reviewer => COMPACT_REVIEWER_TOOLS.contains(&tool_name),
            Self::Architect => COMPACT_ARCHITECT_TOOLS.contains(&tool_name),
            Self::FullLegacy => {
                COMPACT_WRITER_TOOLS.contains(&tool_name)
                    || matches!(
                        tool_name,
                        "draft.record_review" | "app.info" | "settings.manage" | "mcp.admin"
                    )
            }
        }
    }

    /// 判断某个工具名是否在当前 Profile 下可见、可调。
    ///
    /// 与 `SessionScope` 取交集（Phase 4 收敛后全量 54 个注册工具）：
    /// - `FullLegacy`：全部 54 个已注册工具（Read 26 / Settings 28 / Project 48 / Auto 50 / Full 54）；
    /// - `WriterSub`（Read 26 / Project 47 / Full 51）：全部 26 个零 LLM 只读工具 + 14 个共享项目写 + 7 个写作专属写；仅当显式授予 `SessionScope::Full` 时额外开放 `draft.accept` / `snapshot.commit` / `chapter.commit_bundle` / `canon.write` 4 个正式提交工具，始终隐藏 `settings.manage`、`mcp.admin` 与 `draft.record_review`；
    /// - `Reviewer`（Read 26 / Project & Full 27）：严格 26 个全只读工具 + `draft.record_review`（仅记录审校门控，禁止任何写操作、正式转正、回滚、快照暂存、导航切换与导出）；
    /// - `Architect`（Read 26 / Project 40 / Full 42）：26 个只读工具 + 14 个规划/世界/角色/项目生命周期/导航/运维写工具（Full 权限下额外开放 `snapshot.commit` 与 `canon.write`），不含正文写作/草稿修改/转正、去 AI 规则写与整书导出。
    pub fn allows(self, tool_name: &str) -> bool {
        match self {
            Self::FullLegacy => true,
            Self::WriterSub => {
                SHARED_READ_TOOLS.contains(&tool_name)
                    || WRITER_ARCHITECT_WRITE_TOOLS.contains(&tool_name)
                    || WRITER_ONLY_WRITE_TOOLS.contains(&tool_name)
            }
            Self::Reviewer => {
                SHARED_READ_TOOLS.contains(&tool_name) || tool_name == "draft.record_review"
            }
            Self::Architect => {
                SHARED_READ_TOOLS.contains(&tool_name)
                    || WRITER_ARCHITECT_WRITE_TOOLS.contains(&tool_name)
            }
        }
    }

    /// 当工具被当前 Profile 隐藏时，返回零 LLM 替代工具集合与清晰引导文案。
    ///
    /// 实现已拆分至 `registry_guidance.rs` 以遵守文件体积棘轮。
    pub fn blocked_guidance(self, tool_name: &str) -> (&'static [&'static str], &'static str) {
        super::registry_guidance::blocked_guidance(self, tool_name)
    }
}

/// 工具执行错误。
///
/// `code` 沿用 JSON-RPC 错误码语义：参数问题用 `INVALID_PARAMS`，
/// 其余用 `INTERNAL_ERROR`。业务失败（如"章节不存在"）**不应**用这个类型，
/// 而应返回 `Ok(tool_error(..))`——那是成功的调用、失败的业务。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolError {
    pub code: i64,
    pub message: String,
}

impl ToolError {
    pub fn invalid_params(message: impl Into<String>) -> Self {
        ToolError {
            code: INVALID_PARAMS,
            message: message.into(),
        }
    }

    /// 服务端内部失败（状态桥超时、IO 错误等）。
    pub fn internal(message: impl Into<String>) -> Self {
        ToolError {
            code: INTERNAL_ERROR,
            message: message.into(),
        }
    }

    /// 策略 / 权限拒绝（写入权威矩阵不通过、scope 不足）。
    ///
    /// 与 [`ToolError::internal`] 分开：内部错误意味着「该重试或报 bug」，权限拒绝
    /// 意味着「去做授权或换一个目标」，客户端该做的事完全不同。
    pub fn permission(message: impl Into<String>) -> Self {
        ToolError {
            code: super::protocol::PERMISSION_DENIED,
            message: message.into(),
        }
    }
}

/// 一个可被外部 Agent 调用的工具。
pub trait McpTool: Send + Sync {
    /// 工具名（对客户端可见，稳定不可改名）。
    fn name(&self) -> &'static str;
    /// 一句话说明（对客户端可见）。
    fn description(&self) -> &'static str;
    /// 入参 JSON Schema。
    fn input_schema(&self) -> Value;
    /// 执行。实现方不得 panic；不得静默吞错误。
    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>>;

    /// 调用该工具所需的会话权限域。默认只读——写工具必须显式覆盖。
    ///
    /// 放在 trait 上而不是在调度器里按名字硬编码，是为了让「新增一个写工具却忘了
    /// 声明权限」变成必须主动写一行的事，而不是默认放行。
    fn required_scope(&self) -> SessionScope {
        SessionScope::Read
    }

    /// 返回分域合并工具支持的 `(action 列表, default_action)`；独立工具返回 `None`。
    fn action_names(&self) -> Option<(Vec<&'static str>, Option<&'static str>)> {
        None
    }

    /// 返回分域合并工具指定 `action` 的精确子动作 Schema 与说明；独立工具或未知 action 返回 `None`。
    fn describe_action(&self, _action: &str) -> Option<Value> {
        None
    }
}

const SESSION_SCOPE_COUNT: usize = 5;
const TOOL_PROFILE_COUNT: usize = 4;
const TOOL_NAMING_STYLE_COUNT: usize = 2;
const TOOL_EXPOSURE_MODE_COUNT: usize = 2;
const TOOLS_LIST_CACHE_SLOTS: usize =
    SESSION_SCOPE_COUNT * TOOL_PROFILE_COUNT * TOOL_NAMING_STYLE_COUNT * TOOL_EXPOSURE_MODE_COUNT;

/// 把规范点号工具名转换为无点号下划线线名（如 `project.state` -> `project_state`）。
pub fn tool_wire_name(canonical: &str) -> String {
    canonical.replace('.', "_")
}

fn scope_cache_index(scope: SessionScope) -> usize {
    match scope {
        SessionScope::Read => 0,
        SessionScope::Settings => 1,
        SessionScope::Project => 2,
        SessionScope::Auto => 3,
        SessionScope::Full => 4,
    }
}

fn profile_cache_index(profile: ToolProfile) -> usize {
    match profile {
        ToolProfile::WriterSub => 0,
        ToolProfile::Reviewer => 1,
        ToolProfile::Architect => 2,
        ToolProfile::FullLegacy => 3,
    }
}

fn naming_cache_index(style: ToolNamingStyle) -> usize {
    match style {
        ToolNamingStyle::Dot => 0,
        ToolNamingStyle::Underscore => 1,
    }
}

fn exposure_cache_index(mode: ToolExposureMode) -> usize {
    match mode {
        ToolExposureMode::Full => 0,
        ToolExposureMode::Compact => 1,
    }
}

fn list_cache_slot(
    scope: SessionScope,
    profile: ToolProfile,
    style: ToolNamingStyle,
    mode: ToolExposureMode,
) -> usize {
    ((scope_cache_index(scope) * TOOL_PROFILE_COUNT + profile_cache_index(profile))
        * TOOL_NAMING_STYLE_COUNT
        + naming_cache_index(style))
        * TOOL_EXPOSURE_MODE_COUNT
        + exposure_cache_index(mode)
}

/// 旧名兼容映射目标（仅供 `tools/call` / `tools.invoke` 运行时平滑路由，绝不出现在 `tools/list` 或 `len()`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LegacyAliasTarget {
    pub canonical_tool: &'static str,
    pub default_action: &'static str,
    /// 若为 `true`，当入参已含 `"action": v` 时将其拼接为 `format!("{default_action}_{v}")`
    /// （如 `proposals.resolve({action: "accept"})` → `audit.resolve({action: "proposal_accept"})`）。
    pub prefix_existing_action: bool,
    /// 废弃起始版本（`#154` P1 退场治理元数据）。
    pub deprecated_since: Option<&'static str>,
    /// 计划退场版本（`#154` P1 退场治理元数据）。
    pub sunset_version: Option<&'static str>,
    /// 当入参显式含 `"dryRun": true` 时改道至只读预览 `(canonical_tool, action)`，
    /// 避免 Read / Project 会话因主写工具需要 `SessionScope::Full` 而被误拦。
    pub read_only_dry_run_target: Option<(&'static str, &'static str)>,
}

/// 工具注册表。
///
/// 注册顺序即 `tools/list` 的顺序，保持稳定输出便于客户端 diff。
/// 同时维护点号规范名与下划线别名两张 O(1) 哈希索引、内部 legacy alias 路由表
/// （不进入 `tools/list` 与 `len()`），以及按 `(SessionScope, ToolProfile, ToolNamingStyle)`
/// 惰性预缓存的 `tools/list` 载荷。
pub struct ToolRegistry {
    tools: Vec<Arc<dyn McpTool>>,
    index_by_name: HashMap<&'static str, usize>,
    index_by_wire_name: HashMap<String, usize>,
    legacy_aliases: HashMap<&'static str, LegacyAliasTarget>,
    legacy_wire_aliases: HashMap<String, LegacyAliasTarget>,
    list_all_cache: OnceLock<Value>,
    list_for_cache: [OnceLock<Value>; TOOLS_LIST_CACHE_SLOTS],
}

impl Default for ToolRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self {
            tools: Vec::new(),
            index_by_name: HashMap::new(),
            index_by_wire_name: HashMap::new(),
            legacy_aliases: HashMap::new(),
            legacy_wire_aliases: HashMap::new(),
            list_all_cache: OnceLock::new(),
            list_for_cache: std::array::from_fn(|_| OnceLock::new()),
        }
    }

    /// 注册一个工具。规范名或下划线别名重名直接 panic——这是编程错误，不是运行时状况。
    pub fn register(&mut self, tool: Arc<dyn McpTool>) {
        let name = tool.name();
        assert!(
            !self.index_by_name.contains_key(name),
            "duplicate MCP tool name: {name}"
        );
        let wire_name = tool_wire_name(name);
        assert!(
            !self.index_by_wire_name.contains_key(&wire_name),
            "duplicate MCP underscore tool wire name: {wire_name} (from {name})"
        );
        let idx = self.tools.len();
        self.tools.push(tool);
        self.index_by_name.insert(name, idx);
        self.index_by_wire_name.insert(wire_name, idx);
        self.list_all_cache = OnceLock::new();
        self.list_for_cache = std::array::from_fn(|_| OnceLock::new());
    }

    /// 注册一条内部 legacy alias（仅针对被合并的旧名；绝不进入 `tools/list`、`len()` 或 `names()`）。
    pub fn register_legacy_alias(&mut self, legacy_name: &'static str, target: LegacyAliasTarget) {
        assert!(
            self.index_by_name.contains_key(target.canonical_tool),
            "legacy alias `{legacy_name}` points to unregistered canonical tool `{}`",
            target.canonical_tool
        );
        assert!(
            !self.index_by_name.contains_key(legacy_name),
            "legacy alias `{legacy_name}` collides with registered tool"
        );
        let wire = tool_wire_name(legacy_name);
        assert!(
            !self.index_by_wire_name.contains_key(&wire),
            "legacy alias wire name `{wire}` collides with registered tool"
        );
        let prev = self.legacy_aliases.insert(legacy_name, target);
        assert!(prev.is_none(), "duplicate legacy alias: {legacy_name}");
        let prev_wire = self.legacy_wire_aliases.insert(wire.clone(), target);
        assert!(
            prev_wire.is_none(),
            "duplicate legacy wire alias: {wire} (from {legacy_name})"
        );
    }

    fn resolve_index(&self, name: &str) -> Option<usize> {
        self.index_by_name
            .get(name)
            .copied()
            .or_else(|| self.index_by_wire_name.get(name).copied())
    }

    fn resolve_legacy_target(&self, name: &str) -> Option<LegacyAliasTarget> {
        self.legacy_aliases
            .get(name)
            .copied()
            .or_else(|| self.legacy_wire_aliases.get(name).copied())
    }

    /// 查询某工具名是否为内部遗留别名及其退场/改道元数据（兼容点号与下划线线名）。
    pub fn legacy_alias_info(&self, name: &str) -> Option<LegacyAliasTarget> {
        self.resolve_legacy_target(name)
    }

    /// 将入站工具名（规范点号名或下划线兼容线名）解析为编译期注册的规范点号名。
    pub fn resolve_canonical_name(&self, name: &str) -> Option<&'static str> {
        let idx = self.resolve_index(name)?;
        Some(self.tools[idx].name())
    }

    /// 按入站工具名（规范点号名或下划线兼容线名）单次查找并返回已注册工具句柄。
    pub fn resolve_tool(&self, name: &str) -> Option<&Arc<dyn McpTool>> {
        let idx = self.resolve_index(name)?;
        Some(&self.tools[idx])
    }

    /// 按入站工具名解析调用目标：优先命中 54 个已注册规范工具（点号/下划线），
    /// 未命中时再查内部 legacy alias 表并自动为入参注入目标 `action`。
    /// 针对 `#151`：`canon.write(action="auto_supersede_plan", dryRun=true)` 或对应别名在 `dryRun: true`
    /// 时自动改道至只读 `canon.query(action="auto_supersede_preview")`，确保 Read/Project 可预览且绝不破 Reviewer 隔离。
    /// 已物理删除的幽灵工具一律返回 `None`。
    pub fn resolve_call(
        &self,
        raw_name: &str,
        args: &Value,
    ) -> Option<(&Arc<dyn McpTool>, Option<Value>)> {
        let is_explicit_dry_run = args.get("dryRun").and_then(Value::as_bool) == Some(true);
        let is_record_scorecard =
            args.get("operation").and_then(Value::as_str) == Some("record_scorecard");

        if let Some(idx) = self.resolve_index(raw_name) {
            let tool = &self.tools[idx];
            if tool.name() == "canon.write"
                && is_explicit_dry_run
                && args.get("action").and_then(Value::as_str) == Some("auto_supersede_plan")
            {
                if let Some(ro_idx) = self.index_by_name.get("canon.query").copied() {
                    if let Some(map) = args.as_object() {
                        let mut cloned = map.clone();
                        cloned.insert("action".to_string(), json!("auto_supersede_preview"));
                        return Some((&self.tools[ro_idx], Some(Value::Object(cloned))));
                    }
                }
            }
            if tool.name() == "workflow.settle_arc"
                && is_record_scorecard
                && args.get("action").and_then(Value::as_str) == Some("batch_unit_action")
            {
                if let Some(rev_idx) = self.index_by_name.get("review.analyze").copied() {
                    if let Some(map) = args.as_object() {
                        let mut cloned = map.clone();
                        cloned.remove("operation");
                        cloned.insert("action".to_string(), json!("batch_unit_record_scorecard"));
                        return Some((&self.tools[rev_idx], Some(Value::Object(cloned))));
                    }
                }
            }
            return Some((tool, None));
        }

        let target = self.resolve_legacy_target(raw_name)?;
        let redirect_batch_scorecard = target.canonical_tool == "workflow.settle_arc"
            && target.default_action == "batch_unit_action"
            && is_record_scorecard;
        let (effective_tool, effective_action, force_action_override) = if redirect_batch_scorecard
        {
            ("review.analyze", "batch_unit_record_scorecard", true)
        } else if is_explicit_dry_run {
            if let Some((ro_tool, ro_action)) = target.read_only_dry_run_target {
                (ro_tool, ro_action, true)
            } else {
                (target.canonical_tool, target.default_action, false)
            }
        } else {
            (target.canonical_tool, target.default_action, false)
        };

        if let Some(since) = target.deprecated_since {
            log::debug!(
                "[mcp] deprecated legacy tool alias `{raw_name}` -> `{effective_tool}`(action=\"{effective_action}\") (deprecated_since={since}, sunset={})",
                target.sunset_version.unwrap_or("unscheduled")
            );
        }

        let idx = self.index_by_name.get(effective_tool).copied()?;
        let patched = match args.as_object() {
            Some(map) => {
                let mut cloned = map.clone();
                if redirect_batch_scorecard {
                    cloned.remove("operation");
                }
                if force_action_override {
                    cloned.insert(
                        "action".to_string(),
                        Value::String(effective_action.to_string()),
                    );
                } else if target.prefix_existing_action {
                    if let Some(existing) = cloned.get("action").and_then(Value::as_str) {
                        let combined = format!("{}_{}", effective_action, existing);
                        cloned.insert("action".to_string(), Value::String(combined));
                    }
                } else if !cloned.contains_key("action") {
                    cloned.insert(
                        "action".to_string(),
                        Value::String(effective_action.to_string()),
                    );
                }
                Value::Object(cloned)
            }
            None => args.clone(),
        };
        Some((&self.tools[idx], Some(patched)))
    }

    fn build_list_payload<'a>(
        &self,
        iter: impl Iterator<Item = &'a Arc<dyn McpTool>>,
        style: ToolNamingStyle,
    ) -> Value {
        let tools: Vec<Value> = iter
            .map(|t| {
                let scope = t.required_scope();
                let read_only = scope == SessionScope::Read && t.name() != "tools.invoke";
                let destructive = scope == SessionScope::Full;
                json!({
                    "name": style.format_tool_name(t.name()),
                    "description": t.description(),
                    "inputSchema": t.input_schema(),
                    "annotations": {
                        "readOnlyHint": read_only,
                        "destructiveHint": destructive,
                        "openWorldHint": false,
                    },
                })
            })
            .collect();
        json!({ "tools": tools })
    }

    /// `tools/list` 的全量 result 体（保持既有内省与兼容性测试语义不变）。
    pub fn list(&self) -> Value {
        self.list_all_cache
            .get_or_init(|| self.build_list_payload(self.tools.iter(), ToolNamingStyle::Dot))
            .clone()
    }

    /// 按 `(scope, profile)` 单调交集过滤后的 `tools/list` result 体（点号命名，按组合缓存）。
    pub fn list_for(&self, scope: SessionScope, profile: ToolProfile) -> Value {
        self.list_for_style(scope, profile, ToolNamingStyle::Dot)
    }

    /// 按 `(scope, profile, style)` 单调交集过滤后的全量 `tools/list` result 体（按组合缓存）。
    pub fn list_for_style(
        &self,
        scope: SessionScope,
        profile: ToolProfile,
        style: ToolNamingStyle,
    ) -> Value {
        self.list_for_style_and_mode(scope, profile, style, ToolExposureMode::Full)
    }

    /// 按 `(scope, profile, style, exposure_mode)` 单调交集过滤后的 `tools/list` result 体（按组合缓存）。
    pub fn list_for_style_and_mode(
        &self,
        scope: SessionScope,
        profile: ToolProfile,
        style: ToolNamingStyle,
        exposure_mode: ToolExposureMode,
    ) -> Value {
        let slot = list_cache_slot(scope, profile, style, exposure_mode);
        self.list_for_cache[slot]
            .get_or_init(|| {
                self.build_list_payload(
                    self.tools.iter().filter(|t| {
                        scope.satisfies(t.required_scope())
                            && profile.allows(t.name())
                            && (exposure_mode == ToolExposureMode::Full
                                || profile.allows_in_compact_list(t.name()))
                    }),
                    style,
                )
            })
            .clone()
    }

    fn format_described_tool(
        tool: &Arc<dyn McpTool>,
        profile: ToolProfile,
        style: ToolNamingStyle,
        include_schema: bool,
        action: Option<&str>,
    ) -> Value {
        let req_scope = tool.required_scope();
        let mut obj = json!({
            "name": style.format_tool_name(tool.name()),
            "canonicalName": tool.name(),
            "requiredScope": req_scope.as_str(),
            "inCompactDefault": profile.allows_in_compact_list(tool.name()),
            "description": tool.description(),
        });
        if let Some((actions, default_action)) = tool.action_names() {
            obj["availableActions"] = json!(actions);
            if let Some(def) = default_action {
                obj["defaultAction"] = json!(def);
            }
        }
        if let Some(act) = action {
            if let Some(info) = tool.describe_action(act) {
                obj["selectedAction"] = json!(act);
                obj["actionDescription"] = info["description"].clone();
                if include_schema {
                    obj["inputSchema"] = info["inputSchema"].clone();
                }
                return obj;
            }
        }
        if include_schema {
            obj["inputSchema"] = tool.input_schema();
        }
        obj
    }

    /// 零 LLM 按需 Schema 发现：严格限制在 `(scope, profile)` 可见集合内检索，绝不泄露越权工具。
    #[allow(clippy::too_many_arguments)]
    pub fn describe_tools_for(
        &self,
        scope: SessionScope,
        profile: ToolProfile,
        style: ToolNamingStyle,
        query: Option<&str>,
        domain: Option<&str>,
        exact_names: &[String],
        include_schema: bool,
        limit: usize,
    ) -> Value {
        self.describe_tools_for_with_action(
            scope,
            profile,
            style,
            query,
            domain,
            exact_names,
            None,
            include_schema,
            limit,
        )
    }

    /// 判断已通过权限裁剪的工具是否归属于指定领域：
    /// 1. 规范工具名首段或前缀匹配（如 `skills.read` -> `skills`）；
    /// 2. 合并工具的子动作名匹配（如 `skills.read` 含 `deduction_list` / `deduction_read` -> `deduction`）；
    /// 3. 指向该规范工具的遗留别名首段匹配（如 `deduction.list` -> `skills.read`）。
    fn tool_belongs_to_domain(&self, tool: &Arc<dyn McpTool>, domain_lower: &str) -> bool {
        let name = tool.name();
        let tool_domain = name.split('.').next().unwrap_or(name);
        if tool_domain == domain_lower || name.to_ascii_lowercase().starts_with(domain_lower) {
            return true;
        }
        if let Some((actions, _)) = tool.action_names() {
            let action_prefix = format!("{domain_lower}_");
            if actions.iter().any(|act| {
                let act_lower = act.to_ascii_lowercase();
                act_lower == domain_lower || act_lower.starts_with(&action_prefix)
            }) {
                return true;
            }
        }
        self.legacy_aliases.iter().any(|(&legacy_name, target)| {
            target.canonical_tool == name
                && legacy_name
                    .split('.')
                    .next()
                    .unwrap_or(legacy_name)
                    .eq_ignore_ascii_case(domain_lower)
        })
    }

    /// 零 LLM 按需 Schema 发现（支持可选 `action` 精确展开分域工具子动作 Schema，并回传遗留别名退场提示）。
    #[allow(clippy::too_many_arguments)]
    pub fn describe_tools_for_with_action(
        &self,
        scope: SessionScope,
        profile: ToolProfile,
        style: ToolNamingStyle,
        query: Option<&str>,
        domain: Option<&str>,
        exact_names: &[String],
        action: Option<&str>,
        include_schema: bool,
        limit: usize,
    ) -> Value {
        let domain_lower = domain.map(|d| d.trim_end_matches('.').to_ascii_lowercase());
        let query_tokens: Vec<String> = query
            .map(|q| {
                q.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '.' && c != '-')
                    .filter(|tok| !tok.is_empty())
                    .map(|tok| tok.to_ascii_lowercase())
                    .collect()
            })
            .unwrap_or_default();

        let mut exact_canonical: Vec<&'static str> = Vec::new();
        let mut deprecated_aliases: Vec<Value> = Vec::new();
        for raw in exact_names {
            if let Some(canonical) = self.resolve_canonical_name(raw) {
                exact_canonical.push(canonical);
            } else if let Some(alias) = self.resolve_legacy_target(raw) {
                if let Some(tool) = self.resolve_tool(alias.canonical_tool) {
                    if scope.satisfies(tool.required_scope()) && profile.allows(tool.name()) {
                        exact_canonical.push(alias.canonical_tool);
                        deprecated_aliases.push(json!({
                            "alias": raw,
                            "canonicalTool": style.format_tool_name(alias.canonical_tool),
                            "defaultAction": alias.default_action,
                            "deprecatedSince": alias.deprecated_since,
                            "sunsetVersion": alias.sunset_version,
                        }));
                    }
                }
            }
        }

        let mut visible_total = 0usize;
        let mut domain_counts: std::collections::BTreeMap<&str, usize> =
            std::collections::BTreeMap::new();
        let mut scored: Vec<(usize, usize, &Arc<dyn McpTool>)> = Vec::new();

        for (idx, tool) in self.tools.iter().enumerate() {
            let name = tool.name();
            if !scope.satisfies(tool.required_scope()) || !profile.allows(name) {
                continue;
            }
            visible_total += 1;
            let tool_domain = name.split('.').next().unwrap_or(name);
            *domain_counts.entry(tool_domain).or_insert(0) += 1;

            if !exact_names.is_empty() && !exact_canonical.contains(&name) {
                continue;
            }
            if let Some(ref d) = domain_lower {
                if !self.tool_belongs_to_domain(tool, d) {
                    continue;
                }
            }
            if let Some(act) = action {
                if tool.describe_action(act).is_none() {
                    continue;
                }
            }
            let score = if query_tokens.is_empty() {
                1
            } else {
                let name_lower = name.to_ascii_lowercase();
                let desc_lower = tool.description().to_ascii_lowercase();
                let mut s = 0usize;
                for tok in &query_tokens {
                    if name_lower == *tok || tool_wire_name(name) == *tok {
                        s += 10;
                    } else if name_lower.contains(tok) {
                        s += 5;
                    } else if desc_lower.contains(tok) {
                        s += 2;
                    }
                }
                s
            };
            if score > 0 {
                scored.push((score, idx, tool));
            }
        }

        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let total_matches = scored.len();
        let items: Vec<Value> = scored
            .into_iter()
            .take(limit)
            .map(|(_, _, t)| Self::format_described_tool(t, profile, style, include_schema, action))
            .collect();

        let mut payload = json!({
            "activeProfile": profile.as_str(),
            "activeScope": scope.as_str(),
            "visibleTotal": visible_total,
            "totalMatches": total_matches,
            "returned": items.len(),
            "availableDomains": domain_counts,
            "tools": items,
        });
        if let Some(act) = action {
            payload["requestedAction"] = json!(act);
        }
        if !deprecated_aliases.is_empty() {
            payload["deprecatedAliases"] = Value::Array(deprecated_aliases);
        }
        payload
    }

    /// 按名调用（兼容规范点号名、下划线线名及被合并旧名 legacy alias）。未知工具返回 `None`，由调用方决定报 `METHOD_NOT_FOUND`。
    pub async fn call(
        &self,
        ctx: &ToolContext,
        name: &str,
        args: &Value,
    ) -> Option<Result<Value, ToolError>> {
        let (tool, patched) = self.resolve_call(name, args)?;
        let effective = patched.as_ref().unwrap_or(args);
        Some(tool.call(ctx, effective).await)
    }

    /// 某工具所需的权限域（兼容规范点号名与下划线线名）。未知工具返回 `None`。
    pub fn required_scope(&self, name: &str) -> Option<SessionScope> {
        let idx = self.resolve_index(name)?;
        Some(self.tools[idx].required_scope())
    }

    /// 需要**高于只读**权限的工具名（安全断言用）。
    pub fn privileged_tools(&self) -> Vec<&'static str> {
        self.tools
            .iter()
            .filter(|t| t.required_scope() != SessionScope::Read)
            .map(|t| t.name())
            .collect()
    }

    /// 某权限域下可调用的工具名（设置页展示用：用户能看清授权换来了什么）。
    pub fn names_visible_to(&self, scope: SessionScope) -> Vec<&'static str> {
        self.tools
            .iter()
            .filter(|t| scope.satisfies(t.required_scope()))
            .map(|t| t.name())
            .collect()
    }

    /// 按 `(scope, profile)` 单调交集可见的工具名（`scope.satisfies(required) && profile.allows(name)`）。
    pub fn names_visible_to_profile(
        &self,
        scope: SessionScope,
        profile: ToolProfile,
    ) -> Vec<&'static str> {
        self.tools
            .iter()
            .filter(|t| scope.satisfies(t.required_scope()) && profile.allows(t.name()))
            .map(|t| t.name())
            .collect()
    }

    /// 已注册工具名（测试与内省用）。
    pub fn names(&self) -> Vec<&'static str> {
        self.tools.iter().map(|t| t.name()).collect()
    }

    pub fn len(&self) -> usize {
        self.tools.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tools.is_empty()
    }
}

/// `app.ping` 占位工具：只证明链路通，不读不写任何状态。
pub struct PingTool;

impl McpTool for PingTool {
    fn name(&self) -> &'static str {
        "app.ping"
    }

    fn description(&self) -> &'static str {
        "Liveness probe. Returns pong plus server version. Reads and writes nothing."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        _ctx: &'a ToolContext,
        _args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            Ok(json!({
                "pong": true,
                "server": super::protocol::SERVER_NAME,
                "version": super::protocol::SERVER_VERSION,
            }))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry() -> ToolRegistry {
        let mut r = ToolRegistry::new();
        r.register(Arc::new(PingTool));
        r
    }

    #[test]
    fn lists_registered_tool_with_schema() {
        let list = registry().list();
        let tools = list["tools"].as_array().expect("tools array");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["name"], "app.ping");
        assert_eq!(tools[0]["inputSchema"]["type"], "object");
    }

    #[tokio::test]
    async fn call_known_tool_succeeds() {
        let ctx = ToolContext::for_test();
        let out = registry()
            .call(&ctx, "app.ping", &json!({}))
            .await
            .expect("found")
            .expect("ok");
        assert_eq!(out["pong"], true);
    }

    #[tokio::test]
    async fn call_unknown_tool_returns_none() {
        // None 让上层报 METHOD_NOT_FOUND，而不是伪造一个成功响应。
        let ctx = ToolContext::for_test();
        assert!(registry()
            .call(&ctx, "nope.nope", &json!({}))
            .await
            .is_none());
    }

    #[test]
    #[should_panic(expected = "duplicate MCP tool name")]
    fn duplicate_registration_panics() {
        let mut r = ToolRegistry::new();
        r.register(Arc::new(PingTool));
        r.register(Arc::new(PingTool));
    }

    #[test]
    fn names_preserve_registration_order() {
        assert_eq!(registry().names(), vec!["app.ping"]);
    }

    #[test]
    fn profile_visibility_matrix_is_monotonic_and_matches_exact_counts() {
        let reg = crate::mcp_server::tools::build_registry();
        assert_eq!(reg.len(), 54, "全量注册表应严格收敛至 54 个工具");
        assert!(reg.len() <= 65, "Phase 4 注册工具数必须 <= 65");

        let full_read = reg.names_visible_to_profile(SessionScope::Read, ToolProfile::FullLegacy);
        let full_settings =
            reg.names_visible_to_profile(SessionScope::Settings, ToolProfile::FullLegacy);
        let full_project =
            reg.names_visible_to_profile(SessionScope::Project, ToolProfile::FullLegacy);
        let full_auto = reg.names_visible_to_profile(SessionScope::Auto, ToolProfile::FullLegacy);
        let full_all = reg.names_visible_to_profile(SessionScope::Full, ToolProfile::FullLegacy);
        assert_eq!(full_read.len(), 26);
        assert_eq!(full_settings.len(), 28);
        assert_eq!(full_project.len(), 48);
        assert_eq!(full_auto.len(), 50);
        assert_eq!(full_all.len(), 54);

        let writer_read = reg.names_visible_to_profile(SessionScope::Read, ToolProfile::WriterSub);
        let writer_proj =
            reg.names_visible_to_profile(SessionScope::Project, ToolProfile::WriterSub);
        let writer_full = reg.names_visible_to_profile(SessionScope::Full, ToolProfile::WriterSub);
        assert_eq!(writer_read.len(), 26);
        assert_eq!(writer_proj.len(), 47);
        assert_eq!(writer_full.len(), 51);
        assert!(writer_proj.contains(&"ui.navigate"));
        assert!(writer_proj.contains(&"knowledge.query"));
        assert!(writer_proj.contains(&"web.fetch"));
        assert!(!ToolProfile::WriterSub.allows("draft.record_review"));
        assert!(!writer_full.contains(&"draft.record_review"));
        assert!(!writer_full.contains(&"settings.manage"));
        assert!(!writer_full.contains(&"mcp.admin"));
        for full_only in [
            "draft.accept",
            "snapshot.commit",
            "chapter.commit_bundle",
            "canon.write",
        ] {
            assert!(
                !writer_proj.contains(&full_only),
                "WriterSub 在 Project scope 下严禁暴露 Full 工具: {full_only}"
            );
            assert!(
                writer_full.contains(&full_only),
                "WriterSub 在 Full scope 下应解锁正式提交工具: {full_only}"
            );
        }

        let reviewer_read = reg.names_visible_to_profile(SessionScope::Read, ToolProfile::Reviewer);
        let reviewer_proj =
            reg.names_visible_to_profile(SessionScope::Project, ToolProfile::Reviewer);
        let reviewer_full = reg.names_visible_to_profile(SessionScope::Full, ToolProfile::Reviewer);
        assert_eq!(reviewer_read.len(), 26);
        assert_eq!(reviewer_proj.len(), 27);
        assert_eq!(reviewer_full.len(), 27);
        assert!(reviewer_proj.contains(&"draft.record_review"));
        assert!(reviewer_proj.contains(&"ops.read"));
        assert!(reviewer_proj.contains(&"review.audit_bundle"));
        assert!(reviewer_proj.contains(&"gate.check"));
        assert!(!reviewer_proj.contains(&"chapter.write"));
        assert!(!reviewer_proj.contains(&"draft.patch"));
        assert!(!reviewer_proj.contains(&"draft.rollback_if_regressed"));
        assert!(!reviewer_proj.contains(&"snapshot.stage_candidate"));
        assert!(!reviewer_proj.contains(&"ui.navigate"));
        assert!(!reviewer_proj.contains(&"ops.export_book"));
        assert!(!reviewer_proj.contains(&"review.update_anti_ai_rule"));
        assert!(!reviewer_proj.contains(&"project.manage"));
        assert_eq!(
            reviewer_full, reviewer_proj,
            "Reviewer 在 Project/Full 下仅开放 26 只读工具 + draft.record_review"
        );
        for name in &reviewer_read {
            assert_eq!(
                reg.required_scope(name),
                Some(SessionScope::Read),
                "Reviewer Read 档严禁包含非 Read 工具: {name}"
            );
        }
        for name in &reviewer_full {
            let scope = reg.required_scope(name);
            assert!(
                scope == Some(SessionScope::Read) || *name == "draft.record_review",
                "Reviewer 严禁包含非 Read 且非 draft.record_review 的写工具: {name}"
            );
        }

        let architect_read =
            reg.names_visible_to_profile(SessionScope::Read, ToolProfile::Architect);
        let architect_proj =
            reg.names_visible_to_profile(SessionScope::Project, ToolProfile::Architect);
        let architect_full =
            reg.names_visible_to_profile(SessionScope::Full, ToolProfile::Architect);
        assert_eq!(architect_read.len(), 26);
        assert_eq!(architect_proj.len(), 40);
        assert_eq!(architect_full.len(), 42);
        assert!(architect_proj.contains(&"ui.navigate"));
        assert!(architect_proj.contains(&"project.manage"));
        assert!(architect_proj.contains(&"planning.upsert"));
        assert!(architect_full.contains(&"snapshot.commit"));
        assert!(architect_full.contains(&"canon.write"));
        assert!(!architect_full.contains(&"draft.accept"));
        assert!(!architect_full.contains(&"chapter.commit_bundle"));
        assert!(!architect_proj.contains(&"chapter.write"));
        assert!(!architect_proj.contains(&"draft.patch"));
        assert!(!architect_proj.contains(&"draft.record_review"));
        assert!(!architect_proj.contains(&"review.update_anti_ai_rule"));
        assert!(!architect_proj.contains(&"ops.export_book"));

        // 20 个已物理删除的幽灵工具绝不出现在注册表或 legacy alias 中。
        for ghost in [
            "pipeline.run_chapter",
            "pipeline.status",
            "gate.run",
            "chapter.batch",
            "director.advance",
            "outline.generate",
            "export.run",
            "chapter.write_direct",
            "memory.write",
            "undo_last",
            "creative.inspect_hub",
            "creative.list_simulations",
            "creative.get_simulation_detail",
            "creative.upsert_simulation",
            "creative.inspect_style_engine",
            "creative.upsert_style_engine",
            "world.list_genres",
            "world.set_genre",
            "ops.status_dashboard",
            "context.inspect",
        ] {
            assert!(
                reg.resolve_tool(ghost).is_none(),
                "deleted ghost tool `{ghost}` must not be registered"
            );
            assert!(
                reg.resolve_call(ghost, &json!({})).is_none(),
                "deleted ghost tool `{ghost}` must not have a legacy alias"
            );
        }

        // 单调子集不变量：任意 (scope, profile) 必为 names_visible_to(scope) 子集，且 list_for 与 names_visible_to_profile 1:1 对齐。
        for scope in [
            SessionScope::Read,
            SessionScope::Settings,
            SessionScope::Project,
            SessionScope::Auto,
            SessionScope::Full,
        ] {
            let scope_visible = reg.names_visible_to(scope);
            for profile in ToolProfile::ALL {
                let visible = reg.names_visible_to_profile(scope, profile);
                let list_payload = reg.list_for(scope, profile);
                let listed: Vec<&str> = list_payload
                    .get("tools")
                    .and_then(Value::as_array)
                    .expect("tools array")
                    .iter()
                    .filter_map(|t| t["name"].as_str())
                    .collect();
                assert_eq!(listed, visible, "list_for 与 names_visible_to_profile 漂移");
                for name in &visible {
                    assert!(scope_visible.contains(name));
                    assert!(profile.allows(name));
                }
            }
        }

        // 所有被 WriterSub / Reviewer / Architect 隐藏的工具必须有非空零 LLM 引导与替代工具，
        // 且每个替代工具本身必须已注册且被当前 profile 放行。
        let registered = reg.names();
        for profile in [
            ToolProfile::WriterSub,
            ToolProfile::Reviewer,
            ToolProfile::Architect,
        ] {
            for name in &registered {
                if !profile.allows(name) {
                    let (replacements, msg) = profile.blocked_guidance(name);
                    assert!(
                        !replacements.is_empty(),
                        "{profile:?} 隐藏工具 {name} 必须提供替代工具"
                    );
                    assert!(!msg.trim().is_empty());
                    for replacement in replacements {
                        assert!(
                            registered.contains(replacement),
                            "{profile:?} 隐藏工具 {name} 推荐的替代工具 `{replacement}` 必须在 54 个已注册工具中"
                        );
                        assert!(
                            profile.allows(replacement),
                            "{profile:?} 隐藏工具 {name} 推荐的替代工具 `{replacement}` 必须本身在 {profile:?} 下可见可用"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn registry_o1_index_and_list_for_cache_match_expected_visibility() {
        let reg = crate::mcp_server::tools::build_registry();
        assert_eq!(reg.index_by_name.len(), reg.len());
        for name in reg.names() {
            assert!(reg.required_scope(name).is_some());
        }
        assert_eq!(reg.required_scope("does.not.exist"), None);

        // 连续两次调用命中预缓存且与 names_visible_to_profile 完全一致。
        for scope in [
            SessionScope::Read,
            SessionScope::Settings,
            SessionScope::Project,
            SessionScope::Auto,
            SessionScope::Full,
        ] {
            for profile in ToolProfile::ALL {
                let first = reg.list_for(scope, profile);
                let second = reg.list_for(scope, profile);
                assert_eq!(first, second);
                let cached_names: Vec<&str> = first["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| item["name"].as_str().unwrap())
                    .collect();
                assert_eq!(cached_names, reg.names_visible_to_profile(scope, profile));
            }
        }
    }

    #[tokio::test]
    async fn underscore_wire_names_are_bijective_have_annotations_and_dispatch() {
        let reg = crate::mcp_server::tools::build_registry();
        assert_eq!(reg.index_by_wire_name.len(), reg.len());

        for canonical in reg.names() {
            let wire = tool_wire_name(canonical);
            assert!(
                !wire.contains('.'),
                "wire name must not contain dots: {wire} (from {canonical})"
            );
            assert_eq!(reg.resolve_canonical_name(canonical), Some(canonical));
            assert_eq!(reg.resolve_canonical_name(&wire), Some(canonical));
            assert_eq!(reg.required_scope(&wire), reg.required_scope(canonical));
        }

        let underscore_list = reg.list_for_style(
            SessionScope::Full,
            ToolProfile::FullLegacy,
            ToolNamingStyle::Underscore,
        );
        let items = underscore_list["tools"].as_array().expect("tools array");
        assert_eq!(items.len(), reg.len());
        for item in items {
            let name = item["name"].as_str().expect("tool name");
            assert!(
                !name.contains('.'),
                "underscore list leaked dot name: {name}"
            );
            let canonical = reg
                .resolve_canonical_name(name)
                .expect("wire name must resolve back to canonical");
            let scope = reg.required_scope(canonical).expect("scope");
            let ann = item["annotations"].as_object().expect("annotations object");
            assert_eq!(
                ann["readOnlyHint"],
                json!(scope == SessionScope::Read && canonical != "tools.invoke")
            );
            assert_eq!(ann["destructiveHint"], json!(scope == SessionScope::Full));
            assert_eq!(ann["openWorldHint"], json!(false));
        }

        // app.info(action="ping")、app_info(action="ping") 与旧名 legacy alias app.ping / app_ping 均可直接调度执行。
        let ctx = ToolContext::for_test();
        let dot_res = reg
            .call(&ctx, "app.info", &json!({ "action": "ping" }))
            .await
            .expect("app.info registered")
            .expect("app.info ping ok");
        let wire_res = reg
            .call(&ctx, "app_info", &json!({ "action": "ping" }))
            .await
            .expect("app_info registered")
            .expect("app_info ping ok");
        let legacy_dot = reg
            .call(&ctx, "app.ping", &json!({}))
            .await
            .expect("app.ping legacy alias")
            .expect("app.ping ok");
        let legacy_wire = reg
            .call(&ctx, "app_ping", &json!({}))
            .await
            .expect("app_ping legacy alias")
            .expect("app_ping ok");
        assert_eq!(dot_res, wire_res);
        assert_eq!(dot_res, legacy_dot);
        assert_eq!(dot_res, legacy_wire);
        assert_eq!(wire_res["pong"], json!(true));
    }

    #[test]
    fn compact_lists_satisfy_profile_allows_and_expose_moat_tools() {
        let reg = crate::mcp_server::tools::build_registry();
        let all_registered = reg.names();

        for (label, profile, list) in [
            (
                "COMPACT_WRITER_TOOLS",
                ToolProfile::WriterSub,
                COMPACT_WRITER_TOOLS,
            ),
            (
                "COMPACT_REVIEWER_TOOLS",
                ToolProfile::Reviewer,
                COMPACT_REVIEWER_TOOLS,
            ),
            (
                "COMPACT_ARCHITECT_TOOLS",
                ToolProfile::Architect,
                COMPACT_ARCHITECT_TOOLS,
            ),
        ] {
            let mut seen = std::collections::HashSet::new();
            for &name in list {
                assert!(seen.insert(name), "{label} contains duplicate tool: {name}");
                assert!(
                    all_registered.contains(&name),
                    "{label} references unregistered tool: {name}"
                );
                assert!(
                    profile.allows(name),
                    "{label} entry `{name}` violates {profile:?}.allows()"
                );
                assert!(
                    profile.allows_in_compact_list(name),
                    "{label} entry `{name}` must be allowed in compact list"
                );
            }
        }

        for (scope, profile, expected) in [
            (SessionScope::Project, ToolProfile::WriterSub, 16),
            (SessionScope::Full, ToolProfile::WriterSub, 19),
            (SessionScope::Project, ToolProfile::Reviewer, 12),
            (SessionScope::Project, ToolProfile::Architect, 15),
            (SessionScope::Full, ToolProfile::FullLegacy, 23),
        ] {
            let list = reg.list_for_style_and_mode(
                scope,
                profile,
                ToolNamingStyle::Dot,
                ToolExposureMode::Compact,
            );
            assert_eq!(list["tools"].as_array().unwrap().len(), expected);
        }
    }

    #[test]
    fn issue193_describe_domain_deduction_returns_skills_read_and_preserves_reviewer_acl() {
        let reg = crate::mcp_server::tools::build_registry();
        assert_eq!(reg.len(), 54);

        for (scope, profile) in [
            (SessionScope::Read, ToolProfile::Reviewer),
            (SessionScope::Project, ToolProfile::WriterSub),
            (SessionScope::Full, ToolProfile::FullLegacy),
        ] {
            let desc = reg.describe_tools_for(
                scope,
                profile,
                ToolNamingStyle::Dot,
                None,
                Some("deduction"),
                &[],
                false,
                20,
            );
            let tools = desc["tools"].as_array().expect("tools array");
            assert!(
                !tools.is_empty(),
                "domain=deduction must return matching tool(s) for {profile:?}"
            );
            let skills_read = tools
                .iter()
                .find(|item| item["canonicalName"] == json!("skills.read"))
                .expect("skills.read must match deduction domain");
            let actions: Vec<&str> = skills_read["availableActions"]
                .as_array()
                .expect("availableActions")
                .iter()
                .filter_map(Value::as_str)
                .collect();
            assert!(actions.contains(&"deduction_list"));
            assert!(actions.contains(&"deduction_read"));
        }

        // Reviewer ACL must remain intact even when querying a legacy write domain (`entity` -> `planning.upsert`).
        let rev_entity = reg.describe_tools_for(
            SessionScope::Full,
            ToolProfile::Reviewer,
            ToolNamingStyle::Dot,
            None,
            Some("entity"),
            &[],
            false,
            20,
        );
        assert!(
            rev_entity["tools"].as_array().unwrap().is_empty(),
            "Reviewer must not see write-only entity/planning.upsert tools via domain alias"
        );
    }
}

#[cfg(test)]
#[path = "registry_w3b_tests.rs"]
mod w3b_tests;
