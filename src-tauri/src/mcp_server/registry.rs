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

const STEWARD_READ_TOOLS: &[&str] = &[
    "planning.list_scene_beats",
    "planning.list_storylines",
    "planning.list_chronicle",
    "planning.inspect_state_ledger",
    "world.inspect",
    "world.list_assets",
    "world.list_sources",
    "world.read_source",
    "world.list_genres",
    "character.list_auras",
    "character.get_aura",
    "character.inspect_states",
    "review.analyze_impact",
    "review.follow_up_queue",
    "review.memory_lint",
    "review.list_anti_ai_rules",
    "creative.list_book_analyses",
    "creative.inspect_book_analysis",
    "creative.list_simulations",
    "creative.get_simulation_detail",
    "creative.inspect_hub",
    "creative.inspect_style_engine",
    "creative.inspect_market_radar",
    "ops.workbench_overview",
    "ops.status_dashboard",
    "ops.export_readiness",
    "ops.diagnostics",
    "ops.list_backups",
    "ui.list_views",
    "reference.inspect_pack",
    "reference.search_pack",
];

const STEWARD_ARCHITECT_WRITES: &[&str] = &[
    "planning.upsert_scene_beat",
    "planning.upsert_storyline",
    "planning.upsert_chronicle",
    "planning.upsert_character_state",
    "world.upsert_section",
    "world.set_genre",
    "character.upsert_aura",
    "character.set_aura_binding",
    "ui.navigate",
];

const STEWARD_WRITER_ONLY_WRITES: &[&str] = &["review.update_anti_ai_rule", "ops.export_book"];

const KNOWLEDGE_WEB_READ_TOOLS: &[&str] = &[
    "knowledge.search",
    "knowledge.list",
    "knowledge.read",
    "web.search",
    "web.read_page",
];

const COMPACT_WRITER_TOOLS: &[&str] = &[
    "tools.describe",
    "tools.invoke",
    "workflow.prepare_chapter_bundle",
    "review.audit_bundle",
    "review.l9_diagnose",
    "chapter.write",
    "draft.patch",
    "draft.rollback_if_regressed",
    "snapshot.stage_candidate",
    "draft.list",
    "draft.read",
    "gate.check_mechanical",
    "rules.get",
    "context.prepare_write",
    "workflow.next",
    "chapter.read",
    "canon.query",
    "knowledge.search",
    "knowledge.read",
    "web.search",
    "web.read_page",
];

const COMPACT_REVIEWER_TOOLS: &[&str] = &[
    "tools.describe",
    "tools.invoke",
    "review.audit_bundle",
    "review.l9_diagnose",
    "draft.list",
    "draft.read",
    "draft.diff",
    "draft.record_review",
    "gate.check_mechanical",
    "rules.get",
    "context.prepare_write",
    "canon.query",
    "chapter.read",
    "knowledge.search",
    "web.search",
];

const COMPACT_ARCHITECT_TOOLS: &[&str] = &[
    "tools.describe",
    "tools.invoke",
    "workflow.prepare_chapter_bundle",
    "workflow.next",
    "director.check",
    "project.state",
    "rules.get",
    "outline.read",
    "outline.write",
    "character.read",
    "character.upsert",
    "foreshadowing.list",
    "foreshadowing.upsert",
    "director.upsert_world",
    "compass.update",
    "audit.longform_health",
    "snapshot.stage_candidate",
    "knowledge.search",
    "knowledge.read",
    "web.search",
    "web.read_page",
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
                        "draft.record_review"
                            | "app.status"
                            | "pipeline.run_chapter"
                            | "pipeline.status"
                            | "gate.run"
                            | "chapter.batch"
                    )
            }
        }
    }

    /// 判断某个工具名是否在当前 Profile 下可见、可调。
    ///
    /// 与 `SessionScope` 取交集：
    /// - `FullLegacy`：全部 112 个已注册工具；
    /// - `WriterSub`（95 个）：零 LLM 读写原语 + 知识库/联网只读工具 + 懒发现/代理执行/单往返聚合/L9 诊断 + Draft-first 写与单调回滚/快照暂存工具（不含 `draft.record_review`，由独立 `reviewer` 写回） + 规划/治理与结算写工具 + 总管家 7 大域零 LLM 读写/导航/沙箱导出工具 + 离线参考包只读工具 + 项目生命周期工具，隐藏全部内部 API LLM 管线与全量直写工具；
    /// - `Reviewer`（69 个）：68 个全只读工具（含知识库/联网 5 个只读工具、总管家 7 大域 29 个只读工具、离线参考包 2 个只读工具、以及 `tools.describe`/`tools.invoke`/`workflow.prepare_chapter_bundle`/`review.audit_bundle`/`review.l9_diagnose`） + `draft.record_review`（仅记录审校门控，禁止任何写操作、回滚、快照暂存、删除、导航切换与导出）；
    /// - `Architect`（83 个）：聚焦开书/世界观/大纲/角色/书规/指南针/伏笔/支线/场景细纲/年表/灵魂/调研/知识库与联网只读/改稿影响分析/离线参考包/快照暂存与安全视图导航，不含正文写入、草稿修审、回滚、去 AI 规则写入、整书导出与风格范例工具。
    pub fn allows(self, tool_name: &str) -> bool {
        match self {
            Self::FullLegacy => true,
            Self::WriterSub => {
                KNOWLEDGE_WEB_READ_TOOLS.contains(&tool_name)
                    || STEWARD_READ_TOOLS.contains(&tool_name)
                    || STEWARD_ARCHITECT_WRITES.contains(&tool_name)
                    || STEWARD_WRITER_ONLY_WRITES.contains(&tool_name)
                    || matches!(
                        tool_name,
                        "app.ping"
                            | "app.status"
                            | "project.state"
                            | "chapter.list"
                            | "chapter.read"
                            | "context.inspect"
                            | "canon.query"
                            | "canon.facts_known_by"
                            | "canon.episodes"
                            | "draft.list"
                            | "draft.read"
                            | "rules.get"
                            | "gate.check_mechanical"
                            | "context.prepare_write"
                            | "director.check"
                            | "workflow.next"
                            | "foreshadowing.list"
                            | "character.read"
                            | "outline.read"
                            | "style.exemplars"
                            | "chapter.search"
                            | "draft.diff"
                            | "audit.longform_health"
                            | "skills.list"
                            | "skills.get"
                            | "deduction.list"
                            | "deduction.read"
                            | "tools.describe"
                            | "tools.invoke"
                            | "workflow.prepare_chapter_bundle"
                            | "review.audit_bundle"
                            | "review.l9_diagnose"
                            | "chapter.write"
                            | "draft.patch"
                            | "draft.rollback_if_regressed"
                            | "snapshot.stage_candidate"
                            | "outline.write"
                            | "character.upsert"
                            | "director.upsert_world"
                            | "director.commit_phase"
                            | "rules.upsert_book_rules"
                            | "compass.update"
                            | "foreshadowing.upsert"
                            | "subplot.upsert"
                            | "workflow.settle_arc"
                            | "project.create"
                            | "project.open"
                            | "project.switch"
                    )
            }
            Self::Reviewer => {
                KNOWLEDGE_WEB_READ_TOOLS.contains(&tool_name)
                    || STEWARD_READ_TOOLS.contains(&tool_name)
                    || matches!(
                        tool_name,
                        "app.ping"
                            | "app.status"
                            | "project.state"
                            | "chapter.list"
                            | "chapter.read"
                            | "context.inspect"
                            | "canon.query"
                            | "canon.facts_known_by"
                            | "canon.episodes"
                            | "draft.list"
                            | "draft.read"
                            | "rules.get"
                            | "gate.check_mechanical"
                            | "context.prepare_write"
                            | "director.check"
                            | "workflow.next"
                            | "foreshadowing.list"
                            | "character.read"
                            | "outline.read"
                            | "style.exemplars"
                            | "chapter.search"
                            | "draft.diff"
                            | "draft.record_review"
                            | "audit.longform_health"
                            | "skills.list"
                            | "skills.get"
                            | "deduction.list"
                            | "deduction.read"
                            | "tools.describe"
                            | "tools.invoke"
                            | "workflow.prepare_chapter_bundle"
                            | "review.audit_bundle"
                            | "review.l9_diagnose"
                    )
            }
            Self::Architect => {
                KNOWLEDGE_WEB_READ_TOOLS.contains(&tool_name)
                    || STEWARD_READ_TOOLS.contains(&tool_name)
                    || STEWARD_ARCHITECT_WRITES.contains(&tool_name)
                    || matches!(
                        tool_name,
                        "app.ping"
                            | "app.status"
                            | "project.state"
                            | "chapter.list"
                            | "chapter.read"
                            | "canon.query"
                            | "canon.facts_known_by"
                            | "canon.episodes"
                            | "draft.list"
                            | "rules.get"
                            | "context.prepare_write"
                            | "director.check"
                            | "workflow.next"
                            | "foreshadowing.list"
                            | "character.read"
                            | "outline.read"
                            | "chapter.search"
                            | "audit.longform_health"
                            | "skills.list"
                            | "skills.get"
                            | "deduction.list"
                            | "deduction.read"
                            | "tools.describe"
                            | "tools.invoke"
                            | "workflow.prepare_chapter_bundle"
                            | "snapshot.stage_candidate"
                            | "outline.write"
                            | "character.upsert"
                            | "director.upsert_world"
                            | "director.commit_phase"
                            | "rules.upsert_book_rules"
                            | "compass.update"
                            | "foreshadowing.upsert"
                            | "subplot.upsert"
                            | "workflow.settle_arc"
                            | "project.create"
                            | "project.open"
                            | "project.switch"
                    )
            }
        }
    }

    /// 当工具被当前 Profile 隐藏时，返回零 LLM 替代工具集合与清晰引导文案。
    ///
    /// 不变量：返回切片中的每一个替代工具都必须本身被 `self.allows(...)` 放行，
    /// 避免向只读 `reviewer` 或 `architect` 会话推荐其不可见的写工具。
    fn blocked_pipeline_guidance(
        self,
        tool_name: &str,
    ) -> Option<(&'static [&'static str], &'static str)> {
        match tool_name {
            "pipeline.run_chapter" | "chapter.batch" => Some(match self {
                Self::Reviewer => (
                    &[
                        "context.prepare_write",
                        "rules.get",
                        "gate.check_mechanical",
                        "draft.read",
                    ],
                    "Internal LLM pipeline tools are hidden in the read-only reviewer profile. Inspect context with context.prepare_write/rules.get, read drafts via draft.read, and audit via gate.check_mechanical.",
                ),
                Self::Architect => (
                    &[
                        "context.prepare_write",
                        "rules.get",
                        "outline.write",
                        "character.upsert",
                    ],
                    "Internal LLM chapter pipelines are hidden in the architect profile. Plan structure with context.prepare_write, rules.get, outline.write, and character.upsert, or switch to writer-sub to draft chapters.",
                ),
                _ => (
                    &[
                        "context.prepare_write",
                        "rules.get",
                        "gate.check_mechanical",
                        "chapter.write",
                    ],
                    "Internal LLM pipeline tools are hidden in this profile. Prepare context with context.prepare_write and rules.get, author directly with the host model, save drafts via chapter.write, and verify with gate.check_mechanical.",
                ),
            }),
            "pipeline.status" => Some((
                &["draft.list", "project.state"],
                "Internal pipeline polling is hidden in this profile. Inspect project progress via project.state and pending drafts via draft.list.",
            )),
            "gate.run" => Some(match self {
                Self::Architect => (
                    &["context.prepare_write", "rules.get", "director.check"],
                    "Internal LLM gate runner is hidden in the architect profile. Inspect planning readiness with context.prepare_write, rules.get, and director.check, or switch to reviewer/writer-sub for mechanical chapter checks.",
                ),
                _ => (
                    &[
                        "gate.check_mechanical",
                        "context.inspect",
                        "context.prepare_write",
                    ],
                    "Internal LLM gate runner is hidden in this profile. Run deterministic P0/P1 checks via gate.check_mechanical and inspect context/six-dim prompts via context.inspect or context.prepare_write.",
                ),
            }),
            "outline.generate" => Some(match self {
                Self::Reviewer => (
                    &["director.check", "rules.get", "project.state"],
                    "Internal LLM outline generation is hidden in the read-only reviewer profile. Inspect setup status via director.check, rules.get, and project.state, or switch to architect/writer-sub to edit outlines.",
                ),
                _ => (
                    &["director.check", "rules.get", "outline.write"],
                    "Internal LLM outline generation is hidden in this profile. Inspect setup status via director.check and rules.get, draft the outline with the host model, and save it via outline.write.",
                ),
            }),
            "director.advance" => Some(match self {
                Self::Reviewer => (
                    &["director.check", "project.state", "canon.query"],
                    "Internal LLM director advancement is hidden in the read-only reviewer profile. Diagnose setup gates via director.check, project.state, and canon.query, or switch to architect/writer-sub to update planning docs.",
                ),
                _ => (
                    &["director.check", "character.upsert", "outline.write"],
                    "Internal LLM director advancement is hidden in this profile. Diagnose gates via director.check, then write character entities and outlines directly via character.upsert and outline.write.",
                ),
            }),
            "chapter.write_direct" => Some(match self {
                Self::Reviewer => (
                    &["draft.list", "draft.read", "gate.check_mechanical"],
                    "Direct formal-chapter writes are hidden in the read-only reviewer profile. Inspect drafts via draft.list/draft.read and audit via gate.check_mechanical.",
                ),
                Self::Architect => (
                    &["draft.list", "outline.write", "context.prepare_write"],
                    "Direct formal-chapter writes are hidden in the architect profile. Use outline.write for planning, or switch to writer-sub to save Draft-first chapters.",
                ),
                _ => (
                    &["chapter.write"],
                    "Direct formal-chapter writes are hidden in this profile to preserve Draft-first safety. Save drafts via chapter.write and accept them in Niko Buddy.",
                ),
            }),
            "memory.write" => Some(match self {
                Self::Reviewer => (
                    &["canon.query", "draft.read", "project.state"],
                    "Direct formal-memory writes are hidden in the read-only reviewer profile. Query canon via canon.query and inspect drafts/project state without mutating formal memory.",
                ),
                Self::Architect => (
                    &["canon.query", "character.upsert", "outline.write"],
                    "Direct formal-memory writes are hidden in the architect profile to preserve Draft-first safety. Query canon via canon.query and maintain planning docs via character.upsert/outline.write.",
                ),
                _ => (
                    &["canon.query", "character.upsert", "chapter.write"],
                    "Direct formal-memory writes are hidden in this profile to preserve Draft-first safety. Query canon via canon.query, update planning characters via character.upsert, or keep draft changes via chapter.write.",
                ),
            }),
            "undo_last" => Some((
                &["draft.list", "project.state"],
                "Direct-write rollback is hidden in this profile because direct formal writes are disabled. Inspect drafts via draft.list and state via project.state.",
            )),
            _ => None,
        }
    }

    fn blocked_workflow_guidance(
        self,
        tool_name: &str,
    ) -> Option<(&'static [&'static str], &'static str)> {
        match tool_name {
            "chapter.write" => Some(match self {
                Self::Reviewer => (
                    &["draft.list", "draft.read", "gate.check_mechanical"],
                    "Write tools are hidden in the read-only reviewer profile. Inspect drafts with draft.list/draft.read and audit via gate.check_mechanical, or switch session to writer-sub.",
                ),
                Self::Architect => (
                    &["outline.write", "character.upsert", "draft.list"],
                    "Chapter drafting is hidden in the architect profile. Use outline.write and character.upsert for planning, or switch session to writer-sub to draft chapters.",
                ),
                _ => (
                    &["draft.list"],
                    "chapter.write is hidden by the active tool profile.",
                ),
            }),
            "draft.patch" => Some(match self {
                Self::Reviewer => (
                    &["draft.list", "draft.read", "gate.check_mechanical"],
                    "Draft patching is hidden in the read-only reviewer profile to enforce strict read-only isolation. Inspect drafts via draft.list/draft.read and audit via gate.check_mechanical, then hand structured patch instructions back to writer-sub.",
                ),
                Self::Architect => (
                    &["outline.write", "character.upsert", "draft.list"],
                    "Draft patching is hidden in the architect profile. Use outline.write and character.upsert for planning, or switch to writer-sub to patch chapter drafts.",
                ),
                _ => (
                    &["draft.list"],
                    "draft.patch is hidden by the active tool profile.",
                ),
            }),
            "draft.record_review" => Some(match self {
                Self::WriterSub => (
                    &["gate.check_mechanical", "draft.read", "draft.list"],
                    "Recording draft review verdicts is isolated from writer-sub to enforce independent reviewer verification. Run gate.check_mechanical and inspect drafts via draft.read/draft.list, then hand off to reviewer (niko-buddy-reviewer) to call draft.record_review.",
                ),
                Self::Architect => (
                    &["workflow.next", "director.check", "draft.list"],
                    "Recording draft review status is hidden in the architect profile. Inspect workflow state via workflow.next, director.check, and draft.list, or hand off to reviewer (niko-buddy-reviewer).",
                ),
                _ => (
                    &["draft.list"],
                    "draft.record_review is hidden by the active tool profile.",
                ),
            }),
            "style.exemplars" => Some(match self {
                Self::Architect => (
                    &[
                        "rules.get",
                        "context.prepare_write",
                        "outline.read",
                        "character.read",
                    ],
                    "Prose style exemplars are hidden in the architect profile to keep planning context focused. Use rules.get, context.prepare_write, outline.read, and character.read for planning, or switch to writer-sub/reviewer.",
                ),
                _ => (
                    &["rules.get"],
                    "style.exemplars is hidden by the active tool profile.",
                ),
            }),
            "draft.diff" => Some(match self {
                Self::Architect => (
                    &[
                        "audit.longform_health",
                        "draft.list",
                        "chapter.read",
                        "context.prepare_write",
                    ],
                    "Line-level draft diffing is hidden in the architect profile to keep planning context focused. Inspect book-wide health via audit.longform_health, check draft queue status via draft.list, or read chapters and planning context via chapter.read and context.prepare_write (or switch to writer-sub/reviewer).",
                ),
                _ => (
                    &["draft.list", "draft.read"],
                    "draft.diff is hidden by the active tool profile.",
                ),
            }),
            "outline.write" | "character.upsert" => Some((
                &["director.check", "project.state", "canon.query"],
                "Planning write tools are hidden in the read-only reviewer profile. Inspect project state via director.check, project.state, and canon.query, or switch session to architect/writer-sub.",
            )),
            "director.upsert_world" | "director.commit_phase" => Some((
                &["director.check", "workflow.next", "project.state"],
                "Director planning mutations are hidden in the read-only reviewer profile. Inspect gate readiness via director.check, workflow.next, and project.state, or switch session to architect/writer-sub.",
            )),
            "rules.upsert_book_rules" => Some((
                &["rules.get", "gate.check_mechanical", "project.state"],
                "Book rules mutations are hidden in the read-only reviewer profile. Inspect active rules via rules.get and audit compliance via gate.check_mechanical, or switch session to architect/writer-sub.",
            )),
            "compass.update" | "foreshadowing.upsert" | "subplot.upsert" => Some((
                &[
                    "foreshadowing.list",
                    "audit.longform_health",
                    "rules.get",
                    "project.state",
                ],
                "Planning ledger mutations are hidden in the read-only reviewer profile. Inspect foreshadowing, compass, and subplot health via foreshadowing.list, audit.longform_health, rules.get, and project.state, or switch session to architect/writer-sub.",
            )),
            "workflow.settle_arc" => Some((
                &[
                    "workflow.next",
                    "outline.read",
                    "foreshadowing.list",
                    "audit.longform_health",
                ],
                "Arc settlement mutations are hidden in the read-only reviewer profile. Inspect arc readiness and summaries via workflow.next, outline.read, foreshadowing.list, and audit.longform_health, or switch session to writer-sub/architect.",
            )),
            "context.inspect" | "draft.read" | "gate.check_mechanical" => Some((
                &[
                    "context.prepare_write",
                    "draft.list",
                    "rules.get",
                    "director.check",
                ],
                "Detailed chapter review tools are hidden in the architect profile. Use context.prepare_write, rules.get, and director.check for planning, or switch to writer-sub/reviewer.",
            )),
            "settings.schema" | "settings.list" | "settings.get" | "settings.set" => Some((
                &["app.status", "rules.get", "project.state"],
                "App settings tools are hidden in writing profiles to keep context focused. Read writing rules via rules.get or switch to full-legacy for settings administration.",
            )),
            "mcp.set_port" | "mcp.sync_client_config" => Some((
                &["app.status"],
                "MCP server administration tools (mcp.set_port, mcp.sync_client_config) require ?profile=full-legacy and settings scope, or configure via Settings UI / NIKO_BUDDY_MCP_PORT / --mcp-port.",
            )),
            "project.create" | "project.open" | "project.switch" => Some((
                &["project.state", "app.status"],
                "Project lifecycle management (create/open/switch) is disabled in the read-only reviewer profile. Inspect the active project via project.state or switch to writer-sub/architect to manage projects.",
            )),
            "export.run" => Some((
                &["project.state", "draft.list"],
                "Backup export is hidden in writing profiles. Inspect project status via project.state or switch to full-legacy to run project backup exports.",
            )),
            _ => None,
        }
    }

    fn blocked_l9_and_staging_guidance(
        self,
        tool_name: &str,
    ) -> Option<(&'static [&'static str], &'static str)> {
        match tool_name {
            "draft.rollback_if_regressed" => Some(match self {
                Self::Reviewer => (
                    &[
                        "draft.list",
                        "draft.read",
                        "review.l9_diagnose",
                        "gate.check_mechanical",
                    ],
                    "Draft rollback is hidden in the read-only reviewer profile to preserve strict read-only isolation. Inspect drafts via draft.read and review.l9_diagnose, then hand off rollback instructions to writer-sub.",
                ),
                Self::Architect => (
                    &["draft.list", "outline.read", "audit.longform_health"],
                    "Draft rollback is hidden in the architect profile. Switch to writer-sub to roll back chapter drafts.",
                ),
                _ => (
                    &["draft.list"],
                    "draft.rollback_if_regressed is hidden by the active tool profile.",
                ),
            }),
            "snapshot.stage_candidate" => Some((
                &["project.state", "canon.query", "chapter.read"],
                "Snapshot staging is disabled in the read-only reviewer profile. Inspect chapter facts via chapter.read/canon.query, and hand off snapshot staging to writer-sub or architect.",
            )),
            "review.audit_bundle" | "review.l9_diagnose" => Some((
                &[
                    "workflow.prepare_chapter_bundle",
                    "audit.longform_health",
                    "rules.get",
                ],
                "Chapter-level L9 review audit tools are hidden in the architect profile. Use audit.longform_health and rules.get for planning, or switch to reviewer/writer-sub.",
            )),
            _ => None,
        }
    }

    fn blocked_steward_guidance(
        self,
        tool_name: &str,
    ) -> Option<(&'static [&'static str], &'static str)> {
        match tool_name {
            "planning.upsert_scene_beat"
            | "planning.upsert_storyline"
            | "planning.upsert_chronicle"
            | "planning.upsert_character_state" => Some((
                &[
                    "planning.list_scene_beats",
                    "planning.list_storylines",
                    "planning.list_chronicle",
                    "planning.inspect_state_ledger",
                ],
                "Planning steward writes are disabled in the read-only reviewer profile. Inspect beats, storylines, chronicle, and state ledger via read-only planning.* tools, or switch to architect/writer-sub.",
            )),
            "world.upsert_section" | "world.set_genre" => Some((
                &["world.inspect", "world.list_genres", "world.list_assets"],
                "World steward writes are disabled in the read-only reviewer profile. Inspect world blueprint and genres via world.inspect/world.list_genres, or switch to architect/writer-sub.",
            )),
            "character.upsert_aura" | "character.set_aura_binding" => Some((
                &[
                    "character.list_auras",
                    "character.get_aura",
                    "character.inspect_states",
                ],
                "Character soul writes are disabled in the read-only reviewer profile. Inspect auras and character states via character.list_auras/character.inspect_states, or switch to architect/writer-sub.",
            )),
            "review.update_anti_ai_rule" => Some(match self {
                Self::Reviewer => (
                    &["review.list_anti_ai_rules", "rules.get", "gate.check_mechanical"],
                    "De-AI rule writes are disabled in the read-only reviewer profile. Inspect rules via review.list_anti_ai_rules/rules.get and audit via gate.check_mechanical, or hand off to writer-sub.",
                ),
                Self::Architect => (
                    &["review.list_anti_ai_rules", "rules.get", "review.analyze_impact"],
                    "De-AI rule writes are hidden in the architect profile. Inspect active De-AI rules via review.list_anti_ai_rules/rules.get or switch to writer-sub.",
                ),
                _ => (
                    &["review.list_anti_ai_rules"],
                    "review.update_anti_ai_rule is hidden by the active tool profile.",
                ),
            }),
            "ui.navigate" => Some((
                &["ui.list_views", "ops.workbench_overview"],
                "In-app UI navigation is disabled in the read-only reviewer profile to prevent view disruption. Inspect views via ui.list_views or switch to writer-sub/architect.",
            )),
            "ops.export_book" => Some(match self {
                Self::Reviewer => (
                    &["ops.export_readiness", "ops.status_dashboard"],
                    "Book export is disabled in the read-only reviewer profile. Check readiness via ops.export_readiness or switch to writer-sub.",
                ),
                Self::Architect => (
                    &["ops.export_readiness", "ops.status_dashboard"],
                    "Book export is hidden in the architect profile. Check readiness via ops.export_readiness or switch to writer-sub.",
                ),
                _ => (
                    &["ops.export_readiness"],
                    "ops.export_book is hidden by the active tool profile.",
                ),
            }),
            _ => None,
        }
    }

    pub fn blocked_guidance(self, tool_name: &str) -> (&'static [&'static str], &'static str) {
        if let Some(hit) = self.blocked_pipeline_guidance(tool_name) {
            return hit;
        }
        if let Some(hit) = self.blocked_workflow_guidance(tool_name) {
            return hit;
        }
        if let Some(hit) = self.blocked_l9_and_staging_guidance(tool_name) {
            return hit;
        }
        if let Some(hit) = self.blocked_steward_guidance(tool_name) {
            return hit;
        }
        (
            &["app.status", "project.state"],
            "This tool is hidden by the active MCP tool profile. Switch to full-legacy if you explicitly need legacy tools.",
        )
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

/// 工具注册表。
///
/// 注册顺序即 `tools/list` 的顺序，保持稳定输出便于客户端 diff。
/// 同时维护点号规范名与下划线别名两张 O(1) 哈希索引，以及按
/// `(SessionScope, ToolProfile, ToolNamingStyle)` 惰性预缓存的 `tools/list` 载荷，
/// 消除 98 工具线性扫描与重复 JSON Schema 构造。
pub struct ToolRegistry {
    tools: Vec<Arc<dyn McpTool>>,
    index_by_name: HashMap<&'static str, usize>,
    index_by_wire_name: HashMap<String, usize>,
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

    fn resolve_index(&self, name: &str) -> Option<usize> {
        self.index_by_name
            .get(name)
            .copied()
            .or_else(|| self.index_by_wire_name.get(name).copied())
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
        let domain_lower = domain.map(|d| d.trim_end_matches('.').to_ascii_lowercase());
        let query_tokens: Vec<String> = query
            .map(|q| {
                q.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '.' && c != '-')
                    .filter(|tok| !tok.is_empty())
                    .map(|tok| tok.to_ascii_lowercase())
                    .collect()
            })
            .unwrap_or_default();

        let exact_canonical: Vec<&'static str> = exact_names
            .iter()
            .filter_map(|raw| self.resolve_canonical_name(raw))
            .collect();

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
                if tool_domain != d && !name.to_ascii_lowercase().starts_with(d) {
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
            .map(|(_, _, t)| {
                let req_scope = t.required_scope();
                let mut obj = json!({
                    "name": style.format_tool_name(t.name()),
                    "canonicalName": t.name(),
                    "requiredScope": req_scope.as_str(),
                    "inCompactDefault": profile.allows_in_compact_list(t.name()),
                    "description": t.description(),
                });
                if include_schema {
                    obj["inputSchema"] = t.input_schema();
                }
                obj
            })
            .collect();

        json!({
            "activeProfile": profile.as_str(),
            "activeScope": scope.as_str(),
            "visibleTotal": visible_total,
            "totalMatches": total_matches,
            "returned": items.len(),
            "availableDomains": domain_counts,
            "tools": items,
        })
    }

    /// 按名调用（兼容规范点号名与下划线线名）。未知工具返回 `None`，由调用方决定报 `METHOD_NOT_FOUND`。
    pub async fn call(
        &self,
        ctx: &ToolContext,
        name: &str,
        args: &Value,
    ) -> Option<Result<Value, ToolError>> {
        let idx = self.resolve_index(name)?;
        let tool = &self.tools[idx];
        Some(tool.call(ctx, args).await)
    }

    /// 某工具所需的权限域（兼容规范点号名与下划线线名）。未知工具返回 `None`。
    pub fn required_scope(&self, name: &str) -> Option<SessionScope> {
        let idx = self.resolve_index(name)?;
        Some(self.tools[idx].required_scope())
    }

    /// 需要**高于只读**权限的工具名（安全断言用）。
    ///
    /// 名字叫 privileged 而不是 write：`pipeline.status` / `gate.run` 不改任何东西，
    /// 但它们暴露生成中/已生成的正文与门控结论，仍按项目级授权收口。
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
        assert_eq!(reg.len(), 112, "全量注册表应保持 112 个工具");

        let full_read = reg.names_visible_to_profile(SessionScope::Read, ToolProfile::FullLegacy);
        let full_settings =
            reg.names_visible_to_profile(SessionScope::Settings, ToolProfile::FullLegacy);
        let full_project =
            reg.names_visible_to_profile(SessionScope::Project, ToolProfile::FullLegacy);
        let full_auto = reg.names_visible_to_profile(SessionScope::Auto, ToolProfile::FullLegacy);
        let full_all = reg.names_visible_to_profile(SessionScope::Full, ToolProfile::FullLegacy);
        assert_eq!(full_read.len(), 71);
        assert_eq!(full_settings.len(), 74);
        assert_eq!(full_project.len(), 106);
        assert_eq!(full_auto.len(), 109);
        assert_eq!(full_all.len(), 112);

        let writer_read = reg.names_visible_to_profile(SessionScope::Read, ToolProfile::WriterSub);
        let writer_full = reg.names_visible_to_profile(SessionScope::Full, ToolProfile::WriterSub);
        let writer_proj =
            reg.names_visible_to_profile(SessionScope::Project, ToolProfile::WriterSub);
        assert_eq!(writer_read.len(), 68);
        assert_eq!(writer_full.len(), 95);
        for kb_web in [
            "knowledge.search",
            "knowledge.list",
            "knowledge.read",
            "web.search",
            "web.read_page",
        ] {
            assert!(writer_proj.contains(&kb_web));
        }
        assert!(!ToolProfile::WriterSub.allows("draft.record_review"));
        assert!(!writer_full.contains(&"draft.record_review"));
        assert!(writer_proj.contains(&"tools.describe"));
        assert!(writer_proj.contains(&"tools.invoke"));
        assert!(writer_proj.contains(&"workflow.prepare_chapter_bundle"));
        assert!(writer_proj.contains(&"review.audit_bundle"));
        assert!(writer_proj.contains(&"review.l9_diagnose"));
        assert!(writer_proj.contains(&"draft.rollback_if_regressed"));
        assert!(writer_proj.contains(&"snapshot.stage_candidate"));
        assert_eq!(
            writer_full, writer_proj,
            "WriterSub 即使在 Full scope 下也不得暴露任何 Full 专属工具或 Settings 工具"
        );

        let reviewer_full = reg.names_visible_to_profile(SessionScope::Full, ToolProfile::Reviewer);
        let reviewer_read = reg.names_visible_to_profile(SessionScope::Read, ToolProfile::Reviewer);
        let reviewer_proj =
            reg.names_visible_to_profile(SessionScope::Project, ToolProfile::Reviewer);
        assert_eq!(reviewer_read.len(), 68);
        assert_eq!(reviewer_full.len(), 69);
        for kb_web in [
            "knowledge.search",
            "knowledge.list",
            "knowledge.read",
            "web.search",
            "web.read_page",
        ] {
            assert!(reviewer_proj.contains(&kb_web));
        }
        assert!(reviewer_proj.contains(&"draft.record_review"));
        assert!(reviewer_proj.contains(&"tools.describe"));
        assert!(reviewer_proj.contains(&"tools.invoke"));
        assert!(reviewer_proj.contains(&"review.audit_bundle"));
        assert!(reviewer_proj.contains(&"review.l9_diagnose"));
        assert!(!reviewer_proj.contains(&"chapter.write"));
        assert!(!reviewer_proj.contains(&"draft.patch"));
        assert!(!reviewer_proj.contains(&"draft.rollback_if_regressed"));
        assert!(!reviewer_proj.contains(&"snapshot.stage_candidate"));
        assert!(!reviewer_proj.contains(&"ui.navigate"));
        assert!(!reviewer_proj.contains(&"ops.export_book"));
        assert!(!reviewer_proj.contains(&"review.update_anti_ai_rule"));
        assert_eq!(
            reviewer_full, reviewer_proj,
            "Reviewer 在 Project/Full 下开放 62 个只读工具 + draft.record_review，严禁暴露 Full 专属或写/导航工具"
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
        let architect_full =
            reg.names_visible_to_profile(SessionScope::Full, ToolProfile::Architect);
        let architect_proj =
            reg.names_visible_to_profile(SessionScope::Project, ToolProfile::Architect);
        assert_eq!(architect_read.len(), 61);
        assert_eq!(architect_full.len(), 83);
        for kb_web in [
            "knowledge.search",
            "knowledge.list",
            "knowledge.read",
            "web.search",
            "web.read_page",
        ] {
            assert!(architect_proj.contains(&kb_web));
        }
        assert!(architect_proj.contains(&"tools.describe"));
        assert!(architect_proj.contains(&"tools.invoke"));
        assert!(architect_proj.contains(&"workflow.prepare_chapter_bundle"));
        assert!(architect_proj.contains(&"snapshot.stage_candidate"));
        assert!(!architect_proj.contains(&"draft.rollback_if_regressed"));
        assert!(architect_proj.contains(&"ui.navigate"));
        assert!(architect_proj.contains(&"review.analyze_impact"));
        assert!(!architect_proj.contains(&"review.update_anti_ai_rule"));
        assert!(!architect_proj.contains(&"ops.export_book"));
        assert_eq!(architect_full, architect_proj);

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
        // 且每个替代工具本身必须被当前 profile 放行（绝不向只读 reviewer 推荐隐藏写工具）。
        for profile in [
            ToolProfile::WriterSub,
            ToolProfile::Reviewer,
            ToolProfile::Architect,
        ] {
            for name in reg.names() {
                if !profile.allows(name) {
                    let (replacements, msg) = profile.blocked_guidance(name);
                    assert!(
                        !replacements.is_empty(),
                        "{profile:?} 隐藏工具 {name} 必须提供替代工具"
                    );
                    assert!(!msg.trim().is_empty());
                    for replacement in replacements {
                        assert!(
                            profile.allows(replacement),
                            "{profile:?} 隐藏工具 {name} 推荐的替代工具 `{replacement}` 必须本身在 {profile:?} 下可见可用"
                        );
                    }
                }
            }
        }

        // 核对关键替代工具清单。
        assert_eq!(
            ToolProfile::WriterSub
                .blocked_guidance("pipeline.run_chapter")
                .0,
            &[
                "context.prepare_write",
                "rules.get",
                "gate.check_mechanical",
                "chapter.write"
            ]
        );
        assert_eq!(
            ToolProfile::WriterSub.blocked_guidance("chapter.batch").0,
            &[
                "context.prepare_write",
                "rules.get",
                "gate.check_mechanical",
                "chapter.write"
            ]
        );
        assert_eq!(
            ToolProfile::WriterSub.blocked_guidance("gate.run").0,
            &[
                "gate.check_mechanical",
                "context.inspect",
                "context.prepare_write"
            ]
        );
        assert_eq!(
            ToolProfile::WriterSub
                .blocked_guidance("outline.generate")
                .0,
            &["director.check", "rules.get", "outline.write"]
        );
        assert_eq!(
            ToolProfile::WriterSub
                .blocked_guidance("director.advance")
                .0,
            &["director.check", "character.upsert", "outline.write"]
        );
        assert_eq!(
            ToolProfile::WriterSub
                .blocked_guidance("chapter.write_direct")
                .0,
            &["chapter.write"]
        );

        // 核对 Phase 2 新增 3 个按 Profile 隐藏的工具引导（只读 Reviewer 必须引导回交 writer-sub）。
        let (rev_patch_repl, rev_patch_msg) = ToolProfile::Reviewer.blocked_guidance("draft.patch");
        assert_eq!(
            rev_patch_repl,
            &["draft.list", "draft.read", "gate.check_mechanical"]
        );
        assert!(rev_patch_msg.contains("read-only") && rev_patch_msg.contains("writer-sub"));

        assert!(ToolProfile::Reviewer.allows("draft.record_review"));
        assert!(!ToolProfile::WriterSub.allows("draft.record_review"));
        let (writer_rev_repl, writer_rev_msg) =
            ToolProfile::WriterSub.blocked_guidance("draft.record_review");
        assert_eq!(
            writer_rev_repl,
            &["gate.check_mechanical", "draft.read", "draft.list"]
        );
        assert!(
            writer_rev_msg.contains("reviewer") && writer_rev_msg.contains("niko-buddy-reviewer")
        );

        assert_eq!(
            ToolProfile::Architect.blocked_guidance("draft.patch").0,
            &["outline.write", "character.upsert", "draft.list"]
        );
        assert_eq!(
            ToolProfile::Architect
                .blocked_guidance("draft.record_review")
                .0,
            &["workflow.next", "director.check", "draft.list"]
        );
        assert_eq!(
            ToolProfile::Architect.blocked_guidance("style.exemplars").0,
            &[
                "rules.get",
                "context.prepare_write",
                "outline.read",
                "character.read",
            ]
        );
        assert!(!ToolProfile::Architect.allows("draft.patch"));
        assert!(!ToolProfile::Architect.allows("draft.record_review"));
        assert!(!ToolProfile::Architect.allows("style.exemplars"));
        assert!(!ToolProfile::Architect.allows("draft.diff"));
        assert!(ToolProfile::Architect.allows("audit.longform_health"));
        assert!(ToolProfile::Reviewer.allows("style.exemplars"));
        assert!(ToolProfile::Reviewer.allows("draft.diff"));
        assert!(ToolProfile::Reviewer.allows("audit.longform_health"));
        assert!(ToolProfile::WriterSub.allows("draft.diff"));
        assert!(ToolProfile::WriterSub.allows("audit.longform_health"));
        assert_eq!(
            ToolProfile::Architect.blocked_guidance("draft.diff").0,
            &[
                "audit.longform_health",
                "draft.list",
                "chapter.read",
                "context.prepare_write",
            ]
        );

        // 核对 TASK-002 新增 6 个零 LLM 规划/治理写工具在 WriterSub / Architect 放行，在 Reviewer 严格隐藏并仅推荐只读工具。
        for planning_write in [
            "director.upsert_world",
            "director.commit_phase",
            "rules.upsert_book_rules",
            "compass.update",
            "foreshadowing.upsert",
            "subplot.upsert",
            "workflow.settle_arc",
        ] {
            assert!(ToolProfile::WriterSub.allows(planning_write));
            assert!(ToolProfile::Architect.allows(planning_write));
            assert!(!ToolProfile::Reviewer.allows(planning_write));
            let (repl, msg) = ToolProfile::Reviewer.blocked_guidance(planning_write);
            assert!(!repl.is_empty());
            assert!(msg.contains("read-only"));
            for alt in repl {
                assert!(ToolProfile::Reviewer.allows(alt));
                assert_eq!(reg.required_scope(alt), Some(SessionScope::Read));
            }
        }

        // 核对 Wave 2 新增 4 项严格只读工具在全部 4 档 Profile 下放行且声明 Read 作用域。
        for readonly_tool in [
            "canon.facts_known_by",
            "canon.episodes",
            "skills.list",
            "skills.get",
            "deduction.list",
            "deduction.read",
        ] {
            assert_eq!(
                reg.required_scope(readonly_tool),
                Some(SessionScope::Read),
                "{readonly_tool} 必须严格声明 SessionScope::Read"
            );
            for profile in ToolProfile::ALL {
                assert!(
                    profile.allows(readonly_tool),
                    "{profile:?} 必须放行只读工具 {readonly_tool}"
                );
            }
        }

        // 核对 Stage 1 新增 3 个项目生命周期工具：仅 FullLegacy / WriterSub / Architect 放行，Reviewer 严格隐藏并保留只读引导。
        for lifecycle_tool in ["project.create", "project.open", "project.switch"] {
            assert_eq!(
                reg.required_scope(lifecycle_tool),
                Some(SessionScope::Project),
                "{lifecycle_tool} 必须严格声明 SessionScope::Project"
            );
            assert!(
                reg.privileged_tools().contains(&lifecycle_tool),
                "{lifecycle_tool} 必须进入 privileged 集合"
            );
            assert!(ToolProfile::FullLegacy.allows(lifecycle_tool));
            assert!(ToolProfile::WriterSub.allows(lifecycle_tool));
            assert!(ToolProfile::Architect.allows(lifecycle_tool));
            assert!(!ToolProfile::Reviewer.allows(lifecycle_tool));
            let (repl, msg) = ToolProfile::Reviewer.blocked_guidance(lifecycle_tool);
            assert!(!repl.is_empty());
            assert!(msg.contains("read-only"));
            for alt in repl {
                assert!(ToolProfile::Reviewer.allows(alt));
                assert_eq!(reg.required_scope(alt), Some(SessionScope::Read));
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

        // app_ping 与 app.ping 均可直接调度执行。
        let ctx = ToolContext::for_test();
        let dot_res = reg
            .call(&ctx, "app.ping", &json!({}))
            .await
            .expect("app.ping registered")
            .expect("app.ping ok");
        let wire_res = reg
            .call(&ctx, "app_ping", &json!({}))
            .await
            .expect("app_ping registered")
            .expect("app_ping ok");
        assert_eq!(dot_res, wire_res);
        assert_eq!(wire_res["pong"], json!(true));
    }
}

#[cfg(test)]
#[path = "registry_w3b_tests.rs"]
mod w3b_tests;
