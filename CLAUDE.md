# QMAI — 长篇写作主基底

> 本文件是 QMAI 会话级执行纪律。详细规范见交付文档包 `@../docs/niko-buddy-codex-delivery/`。

## 身份与边界

- **QMAI 是 niko-hub 唯一主基底**。外部项目（novel-harness / ainovel-cli / NovelForge / novel-tool / maestro-flow）只贡献**模式、契约、规则**，不做整仓迁移，不接管主程序。
- **禁止 clean-room 重写**。已有锚点能承载职责就不新开平行实现。
- 桌面架构固定 `Tauri 2 + React + Rust`；IPC 走直 invoke，不引入 Node gateway；向量存储沿用 LanceDB。

## 四条不可退让的硬约束

1. **`status.json` 是运行时唯一真源** — `.novel/status.json`，编排层与生成层共同读取、分层写入。禁止新建第二份会话状态文件替代它，禁止用临时 Markdown 清单替代状态契约。
2. **Draft-first 是默认写作安全边界（与 `write_authority.rs` C-002 同源）** — AI 生成正文与常规记忆默认严格进入 pending/ready 草稿，经用户显式 accept 后才回填正式正文与正式记忆（accept 前禁止污染正式层）。两类受控例外均须经用户显式授权且受审计/快照兜底：(a) 外部 MCP `full-legacy + grant_full` 会话直写正文须经用户逐会话显式授权，每次直写强制落 append-only 审计（C-008）并保留可回滚快照（C-002）；(b) 冷启动孵化器（`autonomous-incubator.ts`）正式写入骨架目录须经用户显式确认（`confirmFormalWrite: true`）并记录写盘审计摘要，未确认时走 Draft-first 草稿预览（零正式层写入）。
3. **门控优先级固定** — `Consistency(P0) > Anti-AI(P1) > Quality(P2)`。Quality 不得覆盖 Consistency 的失败；机械层检测先于语义层。
4. **收敛入口锁死** — 新增时间戳一律 `utils.todayStamp`，新增错误文案一律 `utils.toErrorMessage`；严禁在新文件中硬编码散落同类逻辑。

> **版本/CHANGELOG/generated 单写者红线（P0-2f）与 commit 纪律（P0-2g）**：以 `@../.workflow/PARALLEL-PACT.md` 会话地盘表「单写者红线」与 P16 为准。

## 主链文件锚点（现行）

修改前先确认目标落在哪个锚点。**只改下列已存在的文件**：

| 能力 | 锚点 |
|------|------|
| 意图路由 | `src/lib/novel/control-plane/task-router.ts` |
| 上下文装配 | `src/lib/novel/context/context-engine.ts` + `src/lib/novel/context/context-data-sources.ts` |
| 章节生成 | `src/lib/novel/chapter/deep-chapter-generation.ts` + `src/lib/novel/chapter/deep-chapter-prompts.ts` |
| 草稿/会话状态 | `src/lib/novel/novel-session-status.ts`（拆分子模块：`src/lib/novel/pipeline/novel-session-status-{types,chase-debt,validation,external,lifecycle-helpers}.ts`，由 `src/lib/novel/novel-session-status.ts` 保持唯一状态写入口与对外 re-export） + `src/lib/novel/chapter/chapter-save-strategy.ts` |
| 审查/门控写回 | `src/lib/novel/review/{review-adapter,start-review-run,start-six-dimension-review-run,review-prompt-assembly}.ts`（M10 提取，登记：`resolveReviewGateKey` / `CORR108_LEGACY_{CONSISTENCY,ANTI_AI}_REVIEW_TYPES` / `buildReviewPrompt` / `buildCanonModalityContext` / `splitChapterForReview`；review-adapter 经同目录 import + re-export 保对外 import 面） |
| Anti-AI | `src/lib/novel/de-ai/{de-ai-rules,de-ai-adapter,mechanical-slop-detector}.ts` |
| 角色认知 | `src/lib/novel/character/{character-cognition,character-state,character-aura,bindable-characters}.ts` |
| 过程库门面 | `src/lib/novel/memory/process-library.ts`（E-02/E-04 登记：loadForPlanning / visibleInfoFor / auditChapter / computeVisibility / extractAuditInputsFromText） |
| 晋升桥凭证层 | `src/lib/novel/memory/promotion-bridge.ts`（E-05 登记：PromotionRecord / replayKey / transitionPromotionState / PROMOTION_GATE_ALGEBRA / evaluateGate / promote / promotionAudit；三桥共享，接线点：formal-writeback.ts / canon-dual-write.ts / canon-backfill.ts） |
| 治理·trust 分级 | `src/lib/novel/review/trust-grader.ts`（E-06 登记：normalizeADR / licensePolicy / synthesizeTrust / gradeTrust / isRetrievable / filterByTrust；纯函数零 IO，消费点即时计算不写回凭证） |
| 治理·生命周期 | `src/lib/novel/lifecycle-types.ts`（生命周期类型基线）；原 `archive/unwired/novel/kb-lifecycle.ts` 已归档未接线实现（decayFactorOf / recomputeDecay / markSuperseded / LIFECYCLE_POLICY） |
| 治理·评测 gate | `src/test-helpers/eval/eval-gate.ts`（E-06 登记：G-1 种子 zod schema / loadGovSeedSet 三态 / computeTripleCriteria / evaluateRetrievalGate PASS\|FAIL\|BLOCKED / renderEvalGateReport；gate 常量在 `src/test-helpers/eval/offline-replay-config.ts` EVAL_GATE，单测 `src/lib/novel/governance/eval-gate.spec.ts`） |
| 治理·可观测 | `src/lib/novel/canon/kb-observability.ts`（E-06 登记：collectKbMetrics 6 指标 / checkTruthFoldDrift 告警 / 3 健康检查 / classifyKbError + recoveryPlanFor 四类错误分级） |
| 治理·不变量与坐标 | `src/lib/novel/config-invariants.ts`（运行时零依赖安全不变量：`SAFETY_INVARIANTS` / `assertInvariantsNotDisabled`）+ `src/test-helpers/eval/kb-governance-coords.ts`（自原 `src/lib/novel/kb-governance.ts` 迁出的 E-06 测试/评测坐标：`DimensionCoord` 27 格 zod schema / `coordIndex` 双射 / `E06_FEATURE_IDS` / `assertBridgeTimeOnlyMove`） |
| 确定性连续性引擎 | `src/lib/novel/review/deterministic-continuity-engine.ts` + `src/lib/novel/planning/emotion-ledger.ts`（双层挂载：生成预检 + 审查兜底，机械层零 LLM） |
| Scene Breakdown | `src/lib/novel/chapter/scene-breakdown.ts`（阶段 1.5，`novelConfig.sceneBreakdownEnabled` 控制） |
| 章节摄取/快照 | `src/lib/novel/chapter/{chapter-ingest-output,chapter-snapshot-normalize}.ts`（ARCH-1 拆分） |
| 深章 task-brief | `src/lib/novel/chapter/deep-chapter-task-brief.ts`（ARCH-1 从 `src/lib/novel/chapter/deep-chapter-generation.ts` 拆出） |
| 大纲多智能体编排 | `src/lib/novel/planning/{outline-multi-agent-orchestrator,outline-result-protocol,outline-agent-context,outline-io-contract,outline-multi-agent-adapter}.ts`（前 4 项纯逻辑，自 v3 提取模式；adapter 负责 v2 接线：streamChat / streamChatWithFailover + deep-outline 降级） |
| 大纲结构化真源（P0） | `src/lib/novel/planning/{outline-model,outline-model-parse}.ts`（P0 登记：类型/校验/digest；md→model 三级识别解析；sidecar JSON 为真源，md 为投影；命名避让 `src-tauri/src/canon/` 三表） |
| UI 闭环 | `src/components/chat/{chat-panel,chat-message}.tsx` + `src/lib/chat/resume.ts` + `src/components/chat/chat-panel-continue-unfinished.ts` |
| 公开 Barrel 与依赖边界 | 窄领域子入口 `src/lib/novel/*/index.ts`（原 `src/lib/novel/index.ts` 已移除、原 `mod.ts` 已退役、`novel-deferred` 白名单已清零为 0）+ `eslint.config.js`（Tier 1 `error` + Tier 2 `error`：`exhaustive-deps` / `no-explicit-any` / `complexity <= 45` / `max-depth <= 6` + `reportUnusedDisableDirectives: 'error'` + `eslint-plugin-boundaries` 与 `scripts/check-boundaries.mjs` 26 组 fixture，锁定 `shared-legacy-store` 1 文件、`shared-legacy-novel` 0 文件、`novel-deferred` 0 文件）+ `eslint.typed.config.mjs`（`npm run lint:typed` 异步 Promise 类型感知检查） |
| 架构与跨端契约 | `docs/ARCHITECTURE.md`（分层架构与核心不变量总览）+ `src/lib/tauri-ipc-contracts.generated.ts`（`scripts/gen-tauri-ipc-types.mjs` 生成的 190 命令 / 164 DTO 强类型 IPC 契约）+ `src/lib/llm/provider-registry.ts`（11 内置 LLM Provider 运行时注册表）+ `src-tauri/src/canon/backend.rs`（`CanonStorageBackend` 存储抽象 trait）+ `src-tauri/src/commands/safe_http.rs`（DNS 固定解析 SSRF 防护出站代理） |
| 测试脚手架目录 | `src/test-helpers/`（`chat-panel/chat-panel-test-setup.tsx` + `chat-panel/chat-panel-test-fixtures.ts` + `stage-output-journal-test-helpers.ts` + `component-test-utils.tsx`；与生产源码隔离，由 `gen-module-atlas.mjs` 与 `check-consistency.mjs` 自动排除） |
| 书稿导出中心（P1-04） | `src/lib/novel/export-kit/export.ts`（TXT/DOCX/EPUB/PDF 全格式导出 + 章节范围/含草稿选项）+ `src/lib/export/pdf-export-gate.ts`（`.novel/export-history.json` 持久导出历史）+ `src/components/novel/export-center-view.tsx` |
| 批量提取与整本导入（P1-03） | `src/lib/novel/memory/snapshot-scanner.ts`（60 章批量上限 + 起止章区间筛选 + 同号冲突路径定位）+ `src/lib/novel/chapter/chapter-import.ts`（整本 TXT 拆章导入，严禁自动触发 `ingestChapter`） |
| 主控·配置视图（G1） | `src/lib/novel/control-plane/main-control-settings.ts`（登记：`MainControlSettingsView` / `projectMainControlSettings` / `clampChapterTargetChars` / `MAIN_CONTROL_CHAPTER_TARGET_{MIN,MAX,FALLBACK}`；`writingModel` 不在此视图内 —— D2=C 死字段） |
| 主控·配置落盘（G1） | `src/lib/novel/novel-config-persist.ts`（登记：`persistNovelConfigPatch` 唯一写入口；设置页与主控设置块共用，内存态 `setNovelConfig` 不算真源） |
| 主控·采纳+记忆回填（G2） | `src/lib/novel/chapter/accept-draft-with-ingest.ts`（登记：`acceptDraftAndIngest` 顺序=先 accept 后 ingest，状态分类 `AcceptDraftIngestStatus` 七值：`"ok"` / `"skipped-config"` / `"skipped-no-model"` / `"skipped-not-final"` / `"pending"` / `"partial"` / `"failed"`；`buildIngestActivity` 把结果转 `AgentActivityEvent`；保持 `.novel/post-accept-proposals.json` 单一写入口与对外 re-export）+ `src/lib/novel/chapter/accept-draft-training-rules.ts`（W27 外提：判官吻合率统计、候选写作规则提炼与盲续写训练规则暂存/审阅）+ `src/lib/novel/control-plane/main-control-draft-actions.ts`（登记：`createMainControlAcceptSeam` / `resolveMainControlDraftTarget` / `adoptMainControlDraft`，accept seam 复用 `draft-manager.acceptChapterDraft`） |
| 主控·门控重跑（G2） | `src/lib/novel/chapter/chapter-gate-evaluation.ts`（登记：`evaluateChapterGates` 薄编排 + `UNASSESSED_DIMENSION_{CHAPTER_CONTRACT,AI_REVIEW}`；判定仍归 `src/lib/novel/chapter/deep-chapter-decision-gates.ts` `buildDecisionGates`）+ `src/lib/novel/control-plane/main-control-gate-rerun.ts`（登记：`rerunMainControlGates` / `buildMainControlGateRows`，未评估落 skipped 不落 pass） |
| 主控·观测通道（G3） | `src/lib/novel/control-plane/main-control.ts` `MainControlResult.activities` + `src/lib/novel/telemetry/main-control-trace.ts` `buildTraceSnapshot`（fileVersion 2 投影）+ `src/lib/agent/tools/run-chapter-workflow.ts`（`stage_output` / 共识轨迹发射点）+ `src/lib/novel/chapter/chapter-title-generator.ts` `ensureChapterTitle`（`autoGenerateChapterTitle` 真开关，失败降级「第N章」） |
| ACP 会话动作辅助（W27） | `src/components/novel/antigravity-acp-action-helpers.ts`（W27 从 `use-antigravity-acp-actions.ts` 外提的本地 MCP 启动、会话重建与草稿/权限动作辅助函数） |

完整映射见 `@../docs/niko-buddy-codex-delivery/10-file-mapping.md`。

## 历史阶段锚点索引

Wave-0（T00-T05）、Wave-1（T06-T18a）、v2.6 Tier1（F-001/F-002/F-006/F-009）、W1 启动波、G1 评测集与检索适配、G4/G6 编辑影响与 Plateau、检索强化（r2 R-1→R3 / r3 B1–B5）的完整锚点表与 `decision-log` 说明已归档至 `docs/anchors/historical-anchors.md`。

## 条件性目标锚点（当前不存在，勿当现行）

`src-tauri/src/novel/status_schema.rs`、`decision_gate.rs`、`consistency_gate.rs`、`src-tauri/src/commands/status_commands.rs`、`gate_commands.rs` — 这些是 **Stage 3 目标层**，仅当 Stage 2 gap audit 证明现有 TS 主链锚点不足时才进入。当前仓库不存在它们，修改时不得冒充现行锚点，只能在文档中标记为目标。

## v2.34.0 主控自主化闭环新增锚点（Wave 0–4 已落地，2026-11-27 同步）

| 能力 | 锚点 |
|------|------|
| 零 LLM 规划/治理 MCP 写工具 | `src/lib/mcp/planning-write-tools.ts`（6 项 `SessionScope::Project` 处理器：`runDirectorUpsertWorld` / `runDirectorCommitPhase` / `runRulesUpsertBookRules` / `runCompassUpdate` / `runForeshadowingUpsert` / `runSubplotUpsert`，经 `state-bridge.ts` 接入，零写前缀导出、零 `draft.accept`） |
| 主控 Agent 零 LLM 本地 MCP 门面 | `src/lib/novel/control-plane/main-control-mcp-tools.ts`（`MAIN_CONTROL_MCP_TOOL_NAMES` / `createMainControlMcpTools` 6 项只读诊断/门控门面，顶层仅 `import type`、执行体惰性动态导入 `@/lib/mcp/*` 防 barrel 循环，输出上限 12,000 字符） |
| ACP 快照 JSON 提取辅助 | `src/components/novel/antigravity-acp-snapshot-helpers.ts`（F1–F15 纯辅助模块：`extractSnapshotJsonCandidate`，供 ACP 消息级一键只读预览） |
| ACP 内联草稿审阅抽屉 | `src/components/novel/antigravity-acp-draft-drawer.tsx`（`AntigravityAcpDraftDrawer`，内联封装 `ChapterDraftDock`，仅在两步人工确认回调内传 `confirmed: true` 调用 `acceptDraftAndIngest`） |
| 主控顶层自主化启动条 | `src/components/novel/main-control-autonomy-bar.tsx`（`MainControlAutonomyBar`，在 `MainControlView` 承载长程战役与冷启动孵化弹窗并与 `Ctrl+K` `pendingLaunchDialog` 通道联动） |
| 创作总览一键修复映射 | `src/components/novel/creative-hub-actions.ts`（`CREATIVE_FINDING_ACTION_MAP` / `CREATIVE_GATE_ACTION_MAP` / `resolve*ActionTarget`，驱动创作总览诊断卡片一键跳转修复视图） |
| 拆书内联书架切换器 | `src/components/novel/book-analysis-bookshelf-switcher.tsx`（`BookAnalysisBookshelfSwitcher`，与 `BookAnalysisLibraryLayout` / `BookshelfView` 联动提供内联书架总览切换） |

## v2.35.0 主控自主化闭环 Wave 2 深化新增锚点（2026-11-28 同步）

| 能力 | 锚点 |
|------|------|
| 零 LLM 技能只读 MCP 桥 | `src/lib/mcp/skills-read-tools.ts`（`runSkillsList` / `runSkillsGet` / `loadWritingSkillConfigReadOnly` / `loadDeAiSkillConfigReadOnly`，经受控子 barrel `@/lib/novel/{de-ai,pipeline,skills,host-port}` 导入、零 LLM 调用与零磁盘写入，供 `state-bridge.ts` 与 `main-control-mcp-tools.ts` 复用） |
| ACP 只读审校交接纯辅助 | `src/components/novel/antigravity-acp-handoff-helpers.ts`（F1–F15 纯辅助模块：`buildReviewerHandoffContextFromDrafts` / `buildReviewerHandoffPrompt` / `extractLatestPrepareId` / `summarizeDraftGateStatus` / `resolveSessionSlotArg` / `resolveEffectiveSlotProfileArg` / `pruneSavedDraftMapForTranscript`，严格仅预填零 IPC 自动发送） |
| ACP 多角色槽位切换条 | `src/components/novel/antigravity-acp-slot-bar.tsx`（F1–F15 无障碍纯展示子组件 `AntigravityAcpSlotBar`，承载 `writer` / `reviewer [RO]` / `architect` 键盘导航 `tablist` 与非破坏性审校交接触发按钮） |

## v2.36.0 Wave 1 缓存优化 / 工具收敛 / 新手引导新增锚点（2026-11-28 同步）

| 能力 | 锚点 |
|------|------|
| Prompt Cache 诊断卡片与追踪快照 | `src/components/settings/llm-cache-stats-card.tsx`（`LlmCacheStatsCard`，挂载于 `src/components/settings/sections/llm-provider-section.tsx` 并读取 `src/lib/llm-client.ts#getLlmRequestTraceSnapshot()`；`src/lib/llm-providers.ts` 含 `clampAnthropicCacheBreakpoints` <= 4 与 `prompt_cache_key` 出站白名单；`src/lib/llm-stream-parsers.ts` 含 DeepSeek `prompt_cache_hit_tokens` 回退） |
| 主控三档固定工具掩码 | `src/lib/novel/control-plane/main-control.ts`（`MAIN_CONTROL_TOOL_MASKS` 与 `RunMainControlOptions.intentToolMask`，`main-control-view.tsx` 仅经 `@/lib/novel/pipeline` 窄领域子 barrel 调用；`tools-schema.ts`/`runner.ts` 过滤 `virtual`、`apply-skill.ts` Schema 静态化） |
| 零 Key ACP 直达与新手引导闭环 | `src/components/project/create-project-dialog.tsx`（草稿保留 + 零 Key `landingView: "antigravityAcp"` 跳转）与 `src/App.tsx` / `src/components/project/welcome-screen.tsx` / `src/components/novel/director-view.tsx` / `src/components/novel/autonomous-incubator-dialog.tsx` |

## v2.39.0 Wave 2–5 架构收口新增锚点（2026-12-03 同步）

| 能力 | 锚点 |
|------|------|
| 结构化 JSON Schema 适配与修复 | `src/lib/llm-schema-adapter.ts`（`applyJsonSchemaOverride` 覆盖 OpenAI/Responses/Ollama/Google Gemini + `parseStructuredJsonOutput` `jsonrepair` 容错；接入 `llm-providers.ts` 与 `chapter-ingest-extraction.ts`） |
| 书籍规则未知字段纠偏校验 | `src/lib/novel/planning/book-rules.ts`（`validateBookRulesSchema` / `collectUnknownBookRulesFields` / `levenshteinDistance` 递归拼写建议） |
| 审查门控 rule-stack 接线 | `src/lib/novel/review/review-adapter.ts`（`evaluateReviewFindingsThroughRuleStack` 接入 `combinePacks` + `runRuleStack` 执行 `P0>P1>P2` 硬短路与 `isFinale` 升格） |
| 确定性租约与 CAS 修订守卫 | `src/lib/novel/lease-cas.ts`（`LeaseToken` / `CasConflictError` / `assertCasRevision` / `compareAndSwapState`；相对 `../lease-cas` 接入 `src/lib/novel/pipeline/stage-output-journal.ts` 与 `src/lib/novel/control-plane/main-control.ts`） |
| 属性测试与体积棘轮收紧 | `src/lib/novel/review/trust-grader.spec.ts`、`src/lib/novel/planning/outline-model-parse.spec.ts` 与 `src/lib/llm-providers.spec.ts` 新增 `fast-check` 不变量；`scripts/size-ratchet-baseline.json` 收紧 `graph-view.tsx`（1312 / `GraphView` 1133） |

## v2.41.0 & StoryForge Surpass 新增锚点（2026-12-04 同步）

| 能力 | 锚点 |
|------|------|
| 离线参考包与原生 `wiki_fts` | `src-tauri/src/commands/reference_pack.rs` + `src/lib/novel/memory/reference-pack-reader.ts` + `src/lib/novel/control-plane/main-control-reference-tools.ts` + `src-tauri/src/commands/wiki_paths.rs` + `src-tauri/src/commands/wiki_fts.rs` + `src/lib/novel/context/wiki-fts-native.ts` + `src/lib/novel/context/vector-search-core.ts` |
| LanceDB Float16 ANN 与 Canon 召回 | `src-tauri/src/commands/vectorstore_ann.rs` + `src-tauri/src/commands/vectorstore_reconcile.rs` + `src-tauri/src/canon/rerank_local.rs` + `src-tauri/src/canon/bitemporal.rs` |
| MCP 安全审计、结卷门控与 JSONL 轮转 | `src/lib/mcp/stdio-audit-guard.ts` + `src/lib/mcp/transport/json-rpc.ts` + `src/lib/mcp/real-connector.ts` + `src/lib/mcp/workflow-settle-arc-tool.ts`（`bookCompleted` 经 `src/lib/novel/planning/story-compass.ts` 门控）+ `src/lib/novel/jsonl-rotation.ts`（`src/lib/novel/review/review-adapter.ts` / `src/lib/novel/canon/canon-dual-write.ts` 有界轮转 + `prevHash` 链衔接） |
| StoryForge Surpass 文风与质量门 | `src/lib/novel/character/voiceprint-baseline-resolver.ts` + `src/lib/novel/chapter/deep-chapter-stage6-polish.ts` + `src/lib/novel/review/document-quality-gate.ts` + `src/lib/novel/review/revision-verdict-guard.ts` + `src/lib/novel/de-ai/mechanical-slop-core.ts` + `src/lib/novel/de-ai/style-dual-mode.ts` + `src/lib/novel/de-ai/style-drift-guard.ts` |
| StoryForge Surpass 溯源、物理与容错 | `src/lib/novel/memory/source-taint-tracker.ts` + `src/lib/novel/context/context-firewall.ts` + `src/lib/novel/context/retrieval-confidence-gate.ts` + `src/lib/novel/review/physical-continuity-extractor.ts` + `src/lib/novel/canon/openkb-linter.ts` + `src/lib/novel/export-kit/json-canvas-interop.ts` + `src/lib/novel/review/arbiter-triage.ts` + `src/lib/llm-resilience.ts` |

## 巨型模块模块化拆分锚点（Step B1–B3 & Wave 29 收口）

| 能力域 | 拆分后模块群（原入口保持对外门面与单一写者不变） |
|--------|--------------------------------------------------|
| Novel 会话状态（Step B1） | `src/lib/novel/novel-session-status.ts` + `src/lib/novel/pipeline/novel-session-status-{types,chase-debt,validation,external,lifecycle-helpers}.ts` |
| Antigravity ACP 容器会话（Step B2） | `src-tauri/src/commands/antigravity_acp.rs` + `src-tauri/src/commands/antigravity_acp_{types,sanitize,protocol,demux,session}.rs` |
| 云/本地同步目标与配置（Step B3） | `src-tauri/src/commands/sync_target.rs` + `src-tauri/src/commands/sync_target_{webdav,github,local,config}.rs` |
| Writer 声明式插件模板（Step B3） | `src-tauri/src/commands/writer_plugin.rs` + `src-tauri/src/commands/writer_plugin_templates.rs` |
| Canon 命令响应 DTO（W29） | `src-tauri/src/canon/commands_core.rs` + `src-tauri/src/canon/commands_types.rs`（纯 `serde` 响应 DTO，`0` 可执行行） |
| Subagent 工作区路径校验（W29） | `src-tauri/src/commands/antigravity_subagent.rs` + `src-tauri/src/commands/antigravity_subagent_path.rs`（工作区路径 fail-closed 校验与解析） |
| 文件同步持久化与队列锁（W29） | `src-tauri/src/commands/file_sync.rs` + `src-tauri/src/commands/file_sync_store.rs`（快照/队列持久化、MD5 元数据、项目队列锁与应用自写抑制） |
| MCP stdio 启动校验（W29） | `src-tauri/src/commands/mcp_stdio.rs` + `src-tauri/src/commands/mcp_stdio_validate.rs`（启动参数、环境变量黑名单与 `agent_gate` 目标校验） |
| 草稿审稿记录纯辅助（W29） | `src/lib/mcp/draft-record-review-tool.ts` + `src/lib/mcp/draft-record-review-helpers.ts`（`draft.record_review` 纯输入校验、门控映射与提示语辅助；`.novel/status.json` 读写留在主文件） |
| Canon 历史回填纯辅助（W29） | `src/lib/novel/canon/canon-backfill.ts` + `src/lib/novel/canon/canon-backfill-ops.ts`（快照发现、操作派生、合并分类、审计与活跃边更新） |
| 文档图谱分区组件（W29） | `src/components/graph/document-graph-view.tsx` + `src/components/graph/document-graph-sections.tsx`（风险汇总卡、筛选工具栏、节点卡片与内联编辑） |
| 预览章节生命周期辅助（W29） | `src/components/layout/use-preview-chapter-lifecycle.ts` + `src/components/layout/preview-chapter-lifecycle-helpers.ts`（章节加载/迁移、协调器订阅、生命周期守卫、防抖保存与写闸） |
| 侧栏动作与分区（W29） | `src/components/layout/sidebar-panel.tsx` + `src/components/layout/sidebar-panel-actions.ts`（新建章/条目动作）+ `src/components/layout/sidebar-panel-sections.tsx`（记忆中心视图、顶栏、导入下拉、内联创建与决策弹窗） |
| ACP 运维条与对话记录分区（W29） | `src/components/novel/antigravity-acp-ops-strips.tsx` + `src/components/novel/antigravity-acp-ops-sections.tsx`（CLI 连接卡、MCP 状态/就绪条、记忆模式横幅与插件卡）；`src/components/novel/antigravity-acp-transcript-pane.tsx` + `src/components/novel/antigravity-acp-transcript-sections.tsx`（会话顶栏、草稿交接条、权限审批卡、消息条目、stderr 抽屉与输入器） |
| 长程战役弹窗状态（W29） | `src/components/novel/campaign-dashboard-dialog.tsx` + `src/components/novel/campaign-dashboard-state.ts`（战役状态/弹窗同步、结果合并与执行器 Hook） |
| 角色灵魂视图分区（W29） | `src/components/novel/character-aura-view.tsx` + `src/components/novel/character-aura-sections.tsx`（标签栏、侧栏、绑定卡、预览与详情） |
| 伏笔面板状态与分区（W29） | `src/components/novel/foreshadowing-panel.tsx` + `src/components/novel/use-foreshadowing-panel-state.ts`（存储同步、清理与 CRUD 状态 Hook）+ `src/components/novel/foreshadowing-panel-sections.tsx`（顶栏、错误态、告警、清理区与主体列表） |
| 主控运行控制区（W29） | `src/components/novel/main-control-view.tsx` + `src/components/novel/main-control-run-controls.tsx`（顶栏标签、目标编辑器、执行按钮栏、状态提示与可选开关） |
| 写作技能库草稿与分区（W29） | `src/components/skill-library/writing-skill-library-view.tsx` + `src/components/skill-library/use-writing-skill-draft.ts`（草稿编辑状态 Hook）+ `src/components/skill-library/writing-skill-library-sections.tsx`（空态、编辑器顶栏、规则正文/元信息表单与技能包） |

> 注：Wave 29（`57084aef`）共新增 **19** 个生产拆分文件（`4` Rust + `15` TS/TSX，不含测试文件 `scripts/check-v8-ignore-ratchet.spec.mjs`）。

## 修改优先顺序

1. `task-router` / `context-engine` / `deep-chapter-generation`
2. `novel-session-status` / `chapter-save-strategy` / `review-adapter`（未来补 `status_schema`/`decision_gate` 仍归此层）
3. `src/components/chat/chat-panel.tsx` / `src/lib/chat/resume.ts`
4. 最后才补 `sidecar-client` 一类增强文件（Stage 4-5）

## 禁止做法

1. 在 `src/lib/novel/` 之外平行复制一套 novel 主链。
2. 新建第二份会话状态文件替代 `.novel/status.json`。
3. 用临时 Markdown 清单替代状态契约作为运行真源。
4. 向已拆分的 15 个主视图/Store 文件直接堆砌新的纯辅助函数、静态配置或独立子面板（F1–F15 边界，见 `docs/REFACTOR_AUDIT.md` §二）：新增纯逻辑/解析函数必须放入对应的 `*-helpers.ts` / `*-content.ts` / `*-items.ts`；新增独立子组件必须放入对应的 `*-widgets.tsx` / `*-panels.tsx` / `*-cards.tsx`；新增静态配置必须放入 `*-config.ts` / `*-style.ts`。主文件只保留编排、Hook 时序与对外 export（re-export 保底）。
5. **向 `origin`（Mochocyang/QMAI）推送产品发布** — 产品远程真源是 **`smith` → `Smith-106/niko-buddy`**。日常：`git push smith HEAD:<branch>`；合并 master 走 PR 或 `smith/master`，禁止 force-push master。本地 `master...origin/main` diverge 是预期现象，不要用 `git pull origin` 同步产品线。

## Git 远程（防踩坑）

| remote | URL | 用途 |
|--------|-----|------|
| `smith` | `https://github.com/Smith-106/niko-buddy.git` | **唯一产品推送/发布** |
| `origin` | `https://github.com/Mochocyang/QMAI` | 上游/历史对照，**默认只读** |

助手脚本（在 QMAI 目录）：`../scripts/git-push-smith.ps1`（若存在）或手动 `git push smith`。

## 验证命令与内环纪律

- `npm run verify:fast`（`node scripts/verify-fast.mjs`，并行执行增量 `typecheck` + 缓存 `lint` + `consistency` + `complexity-ratchet`）：**仅用于编码内环快速检查（暖缓存 `<45s`，冷缓存随首次编译略有增加）**。
- 阶段结束、交付验收与 PR/CI **必须**运行完整门禁：`npm run typecheck:force`、`npm run lint`、`npm run lint:typed`、`npm run consistency`、`npm run gen:check`、`npm run check:complexity-ratchet`、`npm run check:dead-exports`、`npm run check:rust-dead-code`、`npm run eval:gov:gate`、`node scripts/verify-governance-anchors.mjs`、`node scripts/guard-consensus-antigoals.mjs`、`npm run test:mocks` 与 `npm run test:coverage:ratchet`（Node `>= 23.6`；日常健康诊断可执行 `npm run doctor`；Rust 侧执行 `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` 与 `cargo test --manifest-path src-tauri/Cargo.toml`）。

## 当前执行视图

- **当前主干版本**：`v2.51.0`（`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src/lib/changelog.ts`、`CHANGELOG.md`、`README.md`、`docs-site/src/content/docs/download.md`、`docs-site/README.md`、`CLAUDE.md`、`CONTRIBUTING.md` 10 处保持单源一致，由 `npm run consistency` 机械校验）。
- 近期版本演进：`v2.42.0`–`v2.49.0`（世界引擎六大面板、NMem 风格知识图谱、10 波性能与工具调用提速、主控总管家六大工具域、全站 48 视图空态与 `130%` 缩放原语升级、MCP/ACP 安全纵深与 Writer 默认锁定、离线不可逆反 AI 校准索引、开箱写作预设与架构清债冻结基线）详见 `CHANGELOG.md` 与 `README.md`；`v2.29.0`–`v2.41.0` 与早期 Stage 1–5 历史脉络已归档至 `docs/history/execution-view-log.md`；在 `niko-hub` 聚合工作区内可对照 `@../.workflow/project.md` 与 `@../docs/niko-buddy-codex-delivery/09-implementation-plan.md`（独立单仓克隆时上述 `../` 路径不存在，以仓内 `docs/` 为准）。

## 验收与证据

- 交付验收标准见 `@../docs/niko-buddy-codex-delivery/11-test-plan.md`，绑定写作质量目标而非仅编译通过。
- 发布证据链见 `@../docs/niko-buddy-codex-delivery/12-acceptance-evidence-current.md` 与 `@../docs/niko-buddy-codex-delivery/12-acceptance-evidence-20261203-v2.39.0.md`（阶段发布证据亦见 `@../.workflow/state.json` stage_view.note + `@../.workflow/milestones/` 归档）。
- 缺陷台账见 `@../docs/niko-buddy-codex-delivery/15-release-defect-ledger.md`。
