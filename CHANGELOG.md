# Changelog

本文件记录 Niko Buddy (原 QMAI) 的所有重要变更。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/)，
项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

> 注：v2.7 系列按 roadmap 五波组织小节（收敛泛化波等），不使用标准 Added/Changed/Fixed 分类；v2.6.x 及更早条目使用标准分类。

## [2.54.0] - 2026-12-31

> 卷级工业运维与运行时确定性里程碑正式版（Issues `#218`–`#221` 阶段性收口 + 依赖安全审计高危清零 + 研发内环提速工具链）：在完整继承 `v2.53` 系列全部长篇实战能力的基础上，交付面向多卷百万字无人值守生产的四项工业运维能力、四项零 LLM 运行时确定性护栏、全仓高危依赖修复与 TS 覆盖率基线单调收紧。

### Added

- **卷级工业运维四件套（Issue `#219`）**：
  - **批量转正预检与持久化异步任务（`#219-1`）**：新增 `src/lib/mcp/draft-accept-jobs.ts`，为 `draft.accept` 增加 `dryRun`（零写入一致性/重号/状态/租约预检）与 `async`（落盘 `.novel/draft-accept-jobs.json` 后台逐章转正），并在 `ops.read(action="job_status")` 提供任务轮询与断点恢复入口；
  - **零截断卷交接包与写前自动注入（`#219-2`）**：新增 `src/lib/mcp/volume-handoff-pack.ts`，在 `workflow.settle_arc` 卷末/全书结算时落盘 `.novel/handoffs/vol-NN-handoff.{json,md}`（含确定性 SHA-256 校验与复式账本对账），并在 `workflow.prepare_chapter_bundle` 自动作为 L1 锚点注入；
  - **受限 Full 权限租约与自动降级（`#219-3`）**：新增 `src-tauri/src/mcp_server/session_full_lease.rs`，支持按 `ttl`、`max_calls`、`tool_allowlist`、`forbid_force` 签发受限 Full 租约并在 `handle_tools_call` 与 `tools.invoke` 双通道强约束，到期或耗尽自动回落至 `Project` 权限域；
  - **全局 MCP 响应预算与摘要裁剪信封（`#219-4`）**：新增 `src-tauri/src/mcp_server/response_budget.rs`，支持全局 `maxResponseChars` 与 `detailLevel`（`summary` / `compact` / `full`），按优先级结构化裁剪并始终返回合法 JSON（附 `truncated`、`omittedCounts`、`budgetMeta`）。
- **运行时确定性护栏四件套（Issue `#220`）**：
  - **多账户财务与跨章槽位/冷却单写者护栏（`#220-1`）**：新增 `src/lib/novel/canon/account-state-store.ts`（单写者 `.novel/account-state.json`）并接入 `gate.check_mechanical`，校验多账户小数余额与跨章持久槽位/资源池不变量；
  - **Wave C 剧透规则分卷与保密锁严格 Schema 告警（`#220-2`）**：为 `spoilerGuards` 扩展 `requireAt`、`aliases`、`excludePattern`、`volume` 分片（单卷 200 / 全书 2000）与大纲预编译入口，并在 `secrecy-locks.ts` 拦截常见拼写漂移键（如 `unlockedChapter`、`unlock_chapter`、`secret_id`）；
  - **模糊复读、RPG 属性面板、元指令泄漏与现代题材时代词预设（`#220-3`）**：新增 `src/lib/novel/review/runtime-determinism-guards.ts` 与 `narrative-echo-detector.ts` 模糊结构比对，接入 `gate.check_mechanical`；
  - **权威正文统计统一口径（`#220-4`）**：新增 `src/lib/novel/review/chapter-body-stats.ts`（`computeAuthoritativeBodyStats`），统一纯汉字数、总字数、对话占比、平均句长与段落 P95 指标。
- **研发内环提速与 Issue 分诊治理**：新增改动范围分层门禁（`npm run verify:changed`）、Issue 分诊装箱脚本（`npm run issues:triage`）与结构化 `.github/ISSUE_TEMPLATE/{bug_report,feature_rfc,config}.yml` 模板。

### Changed

- **TS 覆盖率基线单调收紧（Issue `#221`）**：新增 9 份纯单测规格（`*.coverage.spec.ts`），将全仓覆盖率基线由 `96.47% / 92.18% / 97.86% / 97.50%` 单调收紧至 `96.81% / 92.82% / 98.02% / 97.76%`（未放宽任何既有门禁，未新增 `v8 ignore`）。
- **零引用冗余清理（Issue `#218` 安全项）**：移除无生产引用的 100.7 KB 重复文件 `src/lib/novel/vendor/avoid-ai-writing/patterns.cjs`，同步 `SECURITY.md` 安全支持窗口至 `2.54.x` 并刷新 `module-atlas.generated.json` 与 `THIRD-PARTY-NOTICES.txt`。

### Fixed

- **最大化窗口与 130% 界面缩放布局失真修复**：
  - 为 `ForeshadowingPlotTreeCanvas` 与 `CharacterRelationCanvas` 引入随 `uiFontSizeScale` 联动的节点坐标间距缩放（消除高缩放下 `rem` 节点与固定像素坐标重叠）、容器 `ResizeObserver` 视口自动重适配 `fitView`（消除最大化/还原后顶部节点裁切）及基于 `100dvh` 的弹性高度填充（消除最大化大屏底部大片空白）；
  - 为 `ForeshadowingStudioView`、`StateLedgerView`、`DirectorView`、`BackupExportView`、`CanonEditor`、`SoulView`、`CharacterAuraView` 及 `EditorialStudioShell` 补齐超宽屏内容居中上限（`max-w-[1440px..1760px]`），并将 `IconSidebar` 由 `w-44` 加宽至 `w-48` 避免高缩放下导航标签截断。
- **依赖安全审计高危漏洞清零**：修复根仓 `js-yaml` 高危漏洞（`GHSA-2xrw-5p2q-h55j`）及 `analytics-worker` 传递依赖 `ws` / `miniflare` / `wrangler` 高危漏洞，实现 `node scripts/audit-gate.mjs` 在 `root`、`analytics-worker`、`docs-site` 三个工作区全部零高危通过。

## [2.53.2] - 2026-12-31

> `v2.53` 里程碑正式发行版（Fix-Forward 全绿收口，完整包含 `v2.53.0` 与 `v2.53.1` 全部能力）：在远程 15 项全平台 CI 门禁中清零最后 4 项残余缺陷（Linux-only `#[cfg(unix)]` Rust 测试编译漂移、Windows 桌面冒烟路径变量名、单仓反 AI 强注入测试占比口径），实现 Windows x64 签名发行版零豁免全绿发布。

### Fixed

- **Linux/Unix Rust 测试编译与告警清零**：
  - 修复 `src-tauri/src/commands/backup_stage_w3c5_tests.rs` 缺失的 `inspect_commit_dest` 导入、`mcp_stdio_unix_tests.rs` 对 `StdioWaiterError` 改用 `.as_str().is_empty()`、`sync_target_w3c5_tests.rs` 对齐四参 `prepare_pull_commit_dir(&ctx, &target_dir, "snapshot", None)`、`vectorstore_lancedb_w3c6_tests.rs` 补齐 `lancedb::table::{CompactionOptions, OptimizeAction}` 导入，以及 `pdf_export.rs` 非 Windows 下的 `unused_mut` 警告。
- **Windows 桌面冒烟与单仓反 AI 单测收口**：
  - 修复 `scripts/tauri-desktop-smoke.mjs` 动态读取 `WRITER_PLUGIN_VERSION` 时使用的仓库根目录变量名（`ROOT`）；
  - 将 `src/lib/novel/de-ai/anti-ai-mutation-full.spec.ts` 强 AI 注入用例对齐至 ≥67%（`>= 2x` 原文长度）以在单仓小语料池下稳定满足 `ratioMin = 1.5` 判定，并在双语料模式下均实测 5/5 通过。

## [2.53.1] - 2026-12-31

> `v2.53.0` 正式版发布前跨平台 CI / 安全依赖 / WCAG / i18n 全绿收口补丁（Fix-Forward 正式发行版，完整包含 `v2.53.0` 全部能力）：在远程全平台门禁中拦截并根治 10 项跨平台、安全供应链、可访问性与英文国际化缺陷，确保 Windows x64 签名安装包与全链路门禁零豁免一次通过。

### Fixed

- **跨平台构建与供应链安全收口**：
  - 修复 `src-tauri/src/commands/safe_http.rs` 内联测试模块 `#[path = "../../safe_http_w3c*_tests.rs"]` 在 POSIX Linux 下路径解析失败的问题，改为顶层直连相对路径；
  - 升级 `src-tauri/Cargo.lock` 中 `zbus`（`5.15.0` → `5.19.2`）、`zvariant`（`5.11.0` → `5.15.2`）与 `field-offset`（`0.3.6` → `0.3.8`），清零 `RUSTSEC-2026-0724` / `0740` / `0741` 及 yanked crate 告警；
  - 在 `.github/workflows/ci.yml` 的 `check-macos` 作业补齐官方 `chromium/8206` macOS PDFium 动态库下载与 SHA-256 验签流程；
  - 修复 `scripts/tauri-desktop-smoke.mjs` 中过期的 Writer Plugin 版本硬编码（改为动态读取 `WRITER_PLUGIN_VERSION`）。
- **WCAG 24px 触控热区与英文态 i18n 完整性**：
  - 修复外部控制自启复选框（`external-control-autostart-toggle`）、章节树筛选芯片（`chapter-tree-filter-chip-*`）、故事时钟切换按钮（`story-clock-toggle`）与状态账本时间回放滑块（`time-replay-slider`）4 处 `< 24px` 触控热区；
  - 为 `StoryClockStrip` 默认章号展示与全部 24 项内置写作技能描述补齐中英文 i18n 映射，消除英文界面下的中文文本泄漏。
- **单仓 CI 单测与 Playwright E2E 架构对齐**：
  - 为无外部语料库的单仓 CI 环境补齐 `anti-ai-candidate-pool.spec.ts` 与 `anti-ai-mutation-full.spec.ts` 脱敏种子等价自建索引测试路径，并为覆盖率插桩模式下的 `offline-zh-proofread.spec.ts` 区分插桩与常规耗时预算；
  - 同步更新 11 份 Playwright E2E 规格文件至 Stage B 16 核心视图 / 17 设置分类架构（含懒加载按钮显式等待），全部 66 项用例实机通过。

## [2.53.0] - 2026-12-30

> 面向百万字长篇实战的里程碑正式版（Issues `#50`–`#199` 全量清零）：完成 Option C 单主干收敛与 Wave A–C 方法论闭环、拆书与文风学习全栈升级、两期产品大瘦身（MCP 148 → 54 规范工具收敛）与后瘦身清底、Phase 4 下一代长篇引擎护栏与主编终审台交付、150 万字长篇实战引擎套件、Stage D1/D2 创作者体验与工作流增强（章节树纯内存筛选与纯阅读校对态、Ollama 本地健康探测、改稿偏好挖掘、场景级 POV 头跳检测、CAS 分支写作），以及 Rust↔TS `#[serde(flatten)]` 线协议契约自动对账与实机全按钮冒烟防线。

### Added

- **150 万字长篇实战引擎套件（Issues `#155`–`#156`）**：
  - **跨章零帧无缝衔接校验（`#155.1`）**：新增零 LLM `zero-frame-seam-verifier.ts` 并接入 `gate.check_mechanical`，校验相邻章时辰/天气/位置/在场人物/姿态伤势/手持道具/激活保密锁连续性及元回顾/逐句复读；
  - **多币种汇率、双资金池隔离与装备携带槽位（`#155.2`）**：新增 `declarative-invariants-commerce.ts`（`LoadoutSlotRule`、`PoolIsolationRule`、`CurrencyFxTable`）与 `resource-ledger.ts` 向后兼容扩展字段（`holderEntityId`/`locationNote`/`itemState`）；
  - **三章一批单元编排与盲审计分卡硬门（`#155.3`）**：新增 `batch-unit-orchestrator.ts` 并通过 `workflow.next(batch_unit_status)` / `workflow.settle_arc(batch_unit_action)` 暴露受控状态机与防自审 JSON 计分卡硬门；
  - **活体账本巡检、预提交快照防毒门与 L0/L1/L2 预算裁剪（`#156`）**：新增 `ledger-hygiene.ts`（`audit.read(ledger_hygiene/validate_snapshot)`、`snapshot.maintenance(validate/repair_ledger_hygiene)` 与 `formal-commit-tools.ts` 入库前防毒门）与 `context-budget-pruner.ts`（`context.prepare_write` 透传 `budgetTokens`/`pinnedKeys`/`mutedKeys` 并输出 Token 分账单）。
- **Phase 4 下一代长篇引擎护栏与主编终审台（Issues `#116`–`#119`）**：
  - **时空连续性与大纲偏航重锚（`#116`）**：新增 `world-topology.ts`、`spatiotemporal-guard.ts` 与 `outline-drift.ts`，支持地理拓扑最短行程校验、重伤/冷却行进约束、里程碑偏航雷达与局部大纲重锚；
  - **多 Agent 协作控制面与遥测（`#117`）**：新增 `resource-leases.ts` 协作租约、`pipeline-telemetry.ts` 500 条环形事件遥测、Canon 矛盾检测与 `tools/list` 阶段感知 Compact 扩展槽提示；
  - **商业节奏与伏笔因果套件（`#118`）**：新增 `causal-chain-graph.ts` 因果伏笔充分度审计、`commercial-craft-audit.ts` 黄金三章/留存转折与场景信息增量审计、以及 `pacing-blueprint.ts` / `cast-callback-scheduler.ts` 等长篇护城河套件（`#101`–`#104`）；
  - **主编终审台与合规筛查（`#119`）**：新增合规与原创度本地筛查门控及主编终审视图，支持逐项审阅、批量处理与一键直写修订工作流。
- **拆书分析与文风学习全栈升级（Issues `#55`–`#59`）**：新增商业结构/黄金三章/爽点节拍/情绪曲线/钩子库拆解、多书横向对比学习矩阵、写后 24 维文风偏差自校准闭环，以及零 LLM MCP 风格库读写工具。
- **Wave A–C 工作流原生闭环与 Full 权限转正能力**：补齐项目级 MCP 隔离、双门控采纳与整本批量导入、三槽位 ACP 冷盲审交接、防剧透韵律门、卷级平账校验及 Full 权限受控草稿转正与 Canon 快照提交。
- **Stage D1/D2 创作者体验升级与工程防线（Issues `#120`–`#199`）**：
  - 新增章节树纯内存筛选、分卷字数汇总与桌面纯阅读校对态（`#179`）；
  - 新增本地 Ollama 回环健康探测与模型能力自检卡片（`#181`）、草稿改稿偏好差分挖掘器与待审候选卡片（`#190`）、场景级第三人称有限视角 POV 头跳检测与只读审校徽章（`#199`），以及多分支 CAS 协作归档与故事流入口（`#132`/`#133`/`#144`/`#145`/`#168`）；
  - 新增 Rust `#[serde(flatten)]` IPC 契约代码生成、`serde_json::to_value` ↔ TS 生成契约自动对账单测、`check-ipc-wire-parity.mjs`（接入 `gen:check`）与隔离窗口全按钮零报错实机冒烟脚本（`npm run test:desktop-buttons-smoke`）。

### Changed

- **两期产品大瘦身、后瘦身清底与架构收口（Issues `#100`、`#115`、`#154`）**：将 MCP 工具面由 `148` 项收敛合并为 `54` 项动作参数化规范工具（`<= 65` 预算），移除 31 份僵尸外壳/死抽屉/废弃实验开关与未引用 `spike_fts.rs`，默认折叠低频诊断面板并收拢企业设置至高级折叠区，发布 `docs/agent-chat-freeze-policy.md` 冻结策略，统一域投影容器与可选题材技能包外置机制，并通过 `vite.config.ts` 拆分 `novel-book-analysis` / `novel-export-kit` chunk 守住单 chunk `<= 490 KiB` gzip 预算。
- **依赖与底层运行时对齐**：将 PDFium 升级至官方 `chromium/8206` 并对齐 SHA-256 校验台账；按 `ADR-008` 完成 Option C 单主干收敛与 `README.md` 隔离重写；将 `SECURITY.md` 安全支持窗口推进至 `2.53.x`，拆分 `agent_gate.rs` / `consolidated.rs` / `direct_outline_read` 守住 Rust 体积棘轮，同步刷新模块图谱、Tauri IPC 契约与 `dead-exports` 基线（`0/0` 未引用导出，`testOnly` 单调收紧至 `1677/1679`）。

### Fixed

- **长篇实战核心缺陷集中清零（Issues `#50`–`#54`、`#60`–`#98`、`#105`–`#114`、`#148`–`#153`）**：
  - 修复 Canon 双写/回填漏传 `embeddingConfig`、`backfillLegacyFactsAndPromotions` 生产接线与 LanceDB 同毫秒压实护栏（`#148`）；
  - 升级 Writer Plugin 至 `v1.7.0`（修复 8 组动作漂移、补齐注册表交叉测试与 SHA-256 内容哈希同步检测），补齐 `bulk_seed` 10 集合 Schema、ENOENT 独占回滚、`tools.describe(action)` 子动作查询与合并 Schema 约束保留（`#149`）；
  - 修复状态桥遥测字段/异常路径、`reanchorOutline` 双文件锁与原子回滚、全写路径锁内资源租约护栏（`#150`）、时空护栏 `draftId`/真实严重度分级、主编终审面板竞态/TTS 逐句高亮与批注 25 条上限/CRLF 锚定、`auto_supersede` 只读预览与 6 项 P2（`#151`）；
  - 统一中文大数解析器、修复账本首条 `stock` 锚点与裸单位隔离、混合卷区间与分卷弧键及 `book-rules` 重复执行（`#152`），修复跨章扫描并发/目录序、角色气场短名与排序、DOCX/EPUB CRLF 与多语目录及拆书/风格库 8 处暗病（`#153`）；
  - 修复 `SAMPLE_TEXT_LIMIT` 24,000 字截断及 `voiceStyleGuide` / 24 维指纹 / 双态样本落盘断链（`#55`）；
  - 修复备份校验假索引、草稿过滤、原子提交回滚、目标章号错位、不变量误抹除与跨章数值核账（`#105`–`#109`）；
  - 修复情绪熔断器反派误触发、活人死亡误判、古汉语成语穿越误报、历史章重放倒退、共现矩阵 O(K³) 膨胀、`external_draft_states` 无限增长、状态桥 15s 假超时与 `subplot_board`/`resource_ledger` 重建清零；
  - 修复 450 章长程存储稳态与 LanceDB 压实/对账路径，以及 Rust `rustfmt` / `clippy -D warnings` 全部告警与 `CLAUDE.md` 过期锚点；
  - 修复设置页「外部控制」点击写入项目级 `mcp_config.json` 时因 Rust `#[serde(flatten)]` 扁平线协议与旧嵌套 TS 契约不一致导致的 `TypeError (reading 'profile')` 崩溃，以及 Stage D2 双轴审查发现的 8 项切书竞态与归属路径缺陷。

## [2.52.2] - 2026-12-26

> 面向外部 CLI Agent 全流程无人值守协作的正式发行版（汇总交付 `v2.52.0` / `v2.52.1` 全量能力）：开放服务端级 `auto` 与 `full`（二次确认）权限域，支持运行中原地热切权限且不踢掉在线客户端，同时修复 Windows 生产二进制冷启动冒烟的 PowerShell 轮询测量抖动。

### Added

- **外部控制服务端级 5 档权限域（开放 `auto` 与 `full`）**：设置页「外部 Agent 可以做什么」与官方启动契约（`--mcp-scope` / `NIKO_BUDDY_MCP_SCOPE`）完整支持 `read` / `settings` / `project` / `auto` / `full`；其中 `auto` 合并设置与项目动作并严守 Draft-first，`full` 需在界面完成内联二次确认并强制保留自动快照、不可关闭审计日志与 `ToolProfile` 隔离。

### Changed

- **运行中原地热切换权限域（零重启、零断连）**：切换本地 MCP 权限域时通过 `ServerState::set_granted_scope_in_place` 与 `SessionRegistry::sync_all_base_scopes` 原地更新并同步全部在线会话，不再重启监听或强制断开客户端；向低权限降级时立即收回旧的逐会话高权限，并更新 5 档权限说明文案对齐真实工具能力。

### Fixed

- **会话有效权限升级优先级与 Windows 冷启动冒烟测量抖动**：修复 `effective_scope_of` 在逐会话 `auto_granted` 存在时反向压低服务端 `Full` 权限域的边界缺陷；将 `scripts/tauri-desktop-smoke.mjs` 的 Win32 原生窗口轮询重构为单常驻 PowerShell 进程内 50ms 探测，消除每轮重开子进程引入的测量抖动（严格维持 `15000ms` 冷启动预算不放松）。

### Option C 收敛收口（`ADR-008` / `TRACK-B`，2026-12-26）

- **唯一活跃主线确立与单向 `MIT → GPL-3.0-only` 回流闭环**：依据 Owner 签署的 `DEC-OPT-C-BIZ = TRACK-B` 与 [`ADR-008`](docs/decision-log/ADR-008-final-single-mainline-convergence.md)，本仓库正式确立为 Niko Buddy 唯一活跃主线，完成 `Goal C-2B`（`98e65bfa`）纵深安全与 WAL 核心单向回流（`WEBVIEW_ALLOWED_PREFIXES = &[]` 保真流式、`air_gap.rs`、`backup_crypto.rs`、`clipboard_guard.rs`、`storage_wal*.rs`、`local_index_store.rs`、`split-debuginfo = "packed"`，均保留原 `MIT` SPDX 头，详见 `docs/legal/UPSTREAM-PROVENANCE-GPL3.md` §4.1）及 `Goal C-3` 真机桌面终审验收（详见 `docs/uat/OPTION-C-FINAL-UAT.md`）；`niko-buddy-clean` 双本地副本已转为永久只读归档。

## [2.52.1] - 2026-12-26

> 面向高并发本地交互写作场景的正式补丁版（汇总交付 `v2.52.0` 全量能力）：彻底取消已通过 Bearer Token 鉴权的本地回环 `/mcp` 与 `/clipper/*` 请求限流，仅保留未鉴权/错误令牌防爆破保护，并将按 LRU 自动淘汰的活跃会话池上限由 `64` 扩容至 `256`。

### Changed

- **已鉴权本地回环 MCP / Clipper 零限流**：`verify_mcp_http_guards_traced` 与 `verify_clipper_guards` 在完成常时间 244-bit Bearer Token 鉴权后直接放行，彻底移除已鉴权滑动窗口限流桶，消除多进程 `agy.exe` 成对并发调用 `niko-buddy-writer` + `niko-buddy-reviewer` 触发 HTTP `429` 的根因。
- **防爆破保护严格收口至未鉴权/错误令牌（401）**：`check_unauthenticated_request` 与分桶 `auth_backoff` 仅作用于鉴权失败流量，确保旧客户端过期令牌不会连坐合法已鉴权会话。
- **活跃会话 LRU 容量扩容至 `256`**：将 `SessionRegistry::MAX_SESSIONS` 从 `64` 提升至 `256`（继续沿用按 `last_call_at` 最久未活跃自动 LRU 淘汰机制，绝不返回 429），防止高频成对建连提前驱逐等待模型响应的活跃会话。

## [2.52.0] - 2026-12-26

> 企业级七波稳定性加固、Antigravity ACP 全方位升级、UI 可配本地回环 MCP 端口与跨客户端 429 隔离、外部 Agent 正式控制四支柱（112 项 MCP 工具）、移除旧版 Monaco 编辑器依赖及 Rust 原生剪贴板安全复制：面向纯 Windows x64 未签名开源发行（保留 Tauri Ed25519 `.exe.sig`、PDFium SHA-256、`SHA256SUMS.txt`、CycloneDX 1.5 SBOM 与 SLSA 溯源证明）。

### Added

- **Antigravity ACP 全方位升级**：补齐 `session/set_mode`、`session/list`、`session/fork`、原生 `agy` 生态探测（`antigravity_acp_ecosystem_info`）、多模态图片与 `@file` 上下文附件、附加工作区目录及沙箱启动选项。
- **UI 可配本地回环 MCP 端口与事务式热切换**：支持在设置界面自定义 `1024..=65535` 监听端口（默认 `45871`），持久化至 `mcp-server-port.json` 并在切换端口时执行事务式热重启与状态同步。
- **外部 Agent 正式控制四支柱（112 项 MCP 工具）**：
  - 新增 `mcp.set_port` 与 `mcp.sync_client_config` 工具（MCP 工具面扩展至 112 项），基于 `mcp-server-port.json` 完成端口与客户端配置受控同步；
  - `settings.set` 扩展至 18 个可写设置键并保持白名单与审计落盘；
  - 落地官方 CLI 与环境变量启动契约（`--mcp-port` / `NIKO_BUDDY_MCP_PORT`、`--mcp-autostart` / `NIKO_BUDDY_MCP_AUTOSTART`、`--mcp-scope` / `NIKO_BUDDY_MCP_SCOPE`），fail-closed 拒绝危险档位 `full` / `auto`；
  - `ui.navigate` 支持 `action="open_view"` + `view="settings"` + `settingsCategory` 直达具体设置分类。

### Changed

- **移除旧版 Monaco 编辑器依赖与安全直写剪贴板**：清理旧版 Monaco 编辑器相关依赖以缩减包体与内存开销；将设置页 MCP Bearer Token 复制路径切至 Rust 原生操作系统剪贴板直写（零暴露给 WebView，45 秒后按哈希校验安全自动清空）。
- **七波企业级稳定性加固与工程契约同步**：完成 Waves 1–7 跨模块健壮性修复；同步更新 211 条 Tauri IPC 命令、173 个 DTO 与 112 项 MCP 工具契约，并将 `SECURITY.md` 支持窗口推进至 `2.52.x`。

### Fixed

- **MCP 跨客户端 429 冷却隔离与槽位韧性**：将 MCP `auth_backoff` 429 冷却与会话槽位隔离细化至客户端维度，避免短生命周期子进程退出后占槽触发 429 连坐其他活跃客户端。
- **零降阈双栈覆盖率补强**：在不放松任何覆盖率、体积、死代码与 panic-guard 棘轮基线的前提下，补齐 ACP 生态/分叉、MCP 原生只读卸载与写盘、WebDAV/ZIP 同步重试边界等跨模块 Rust/TS 覆盖率单测。

## [2.51.0] - 2026-12-24

> AGY 订阅写作三模式全栈升级、Stage 0–2 记忆/检索/反 AI/PDF 深度加固、高价值 UI 补接与供应链安全收口：面向纯 Windows x64 未签名开源发行（保留 Tauri Ed25519 `.exe.sig`、PDFium SHA-256、`SHA256SUMS.txt`、CycloneDX 1.5 SBOM 与 SLSA 溯源证明）。

### Added

- **AGY 写作三模式全栈升级与 MCP 105 工具韧性底座**：新增 7 项元工具、打包检索、快照暂存与 Track L9 诊断工具（全量工具面升级至 105 项，支持 `?compact=1` 精简模式）；落地 60 秒 Bearer Token 轮换宽限窗、按路由/槽位分桶限流、StateBridge 纪元快速失败（epoch fail-fast）、主控 AGY 步骤缓存与 ACP 草稿抽屉/暂存快照面板 UI。
- **Stage 0–2 长篇引擎核心升级与三项高价值 UI 补接**：
  - 记忆中心与知识树接入 `chunk_kg_refs` 删除血缘级联预览提示，删除来源前可提前查看受影响的图谱边与分块；
  - 记忆中心新增可断点续跑的暂存式记忆重建入口（`rebuildFromCommittedSnapshotStaged`），失败不污染正式记忆库；
  - 机械门控与去 AI 报告显性展示反矫枉过正保护信息提示（`info` 级），同时接入卷级爽点峰谷图、分阶段红线诊断、画布无障碍与性能拆分优化；
  - 补充说明：`entity-rename-propagation`、`multiHopTokenBudget`、`retrieval-funnel-diagnostics` 与写侧确定性记忆巩固等 Stage 1A/2A 底层模块已作为受测引擎 API 就绪，其独立 UI 交互将于后续版本按需接线。

### Changed

- **构建产物体积拆分与工程文档同步**：拆分 `character-aura-data` 与 `mermaid-vendor` 独立 chunk 以守住包体预算；同步更新 190 条 Tauri IPC 命令、164 个 DTO、105 项 MCP 工具文档与 Windows 桌面烟测矩阵，并将 `SECURITY.md` 支持窗口推进至 `2.51.x`。

### Fixed

- **依赖安全漏洞清零（零新增豁免）**：通过 `overrides` 升级 `es-toolkit`、`css-select` 与 `domutils`，消除根包与 `docs-site` 高危安全通告，全套 `audit-gate`、`sca:licenses` 与 `cargo-deny` 零告警通过。
- **PDFium 乱码探针与纯 Rust PDF CMap 关键缺陷修复**：修正 `pdfium()` 原始句柄绑定顺序以恢复生产态 W1-7 乱码/PUA 探针与 OCR 兜底；修复纯 Rust PDF CMap 内容流扫描遇到 `>>` / `)` 分隔符时的死循环缺陷，并为纯 Rust PDF 路径补齐文件体积、累计解压与 CMap 映射上限。
- **MCP 配置重写、审计日志与前端状态桥稳定性加固**：重写 Antigravity `mcp_config.json` 时自动剥离过期 `x-niko-profile`/`x-niko-compact` 请求头；MCP 审计日志对控制字符与换行执行清洗防注入；修复 `StateBridge` 卸载时未移除 `beforeunload`/`pagehide` 监听器及重复发信号问题，并在不放松任何基线的前提下补齐 Rust/TS 覆盖率单测。

## [2.50.7] - 2026-12-23

> 面向 `v2.50.6` 的发布流水线收口补丁（fix-forward）：修正 `.github/workflows/build.yml` 中 PowerShell 双引号字符串内中文弯引号引发的语法解析失败，在全部 14 项 `Release CI Gate` 全绿的基础上闭合纯 Windows x64 未签名开源打包与正式 Release 交付。

### Fixed

- **Windows 发行流水线 PowerShell 解析修复**：将 `.github/workflows/build.yml` 开源未签名发行提示中的中文弯引号替换为直角引号「未知发布者」，消除 `pwsh` 将弯引号误判为字符串闭合符导致的 `ParserError`，并完成全部 `pwsh` 步骤 AST 语法校验。
- **发行清单与模块图谱同步**：统一更新全套版本单源清单、下载文档与 `module-atlas.generated.json`，所有静态门禁与生成物检查零偏差。

## [2.50.6] - 2026-12-23

> 面向 `v2.50.5` 的全绿 CI 发行收口补丁（fix-forward）：去重搜索缓存 FIFO 淘汰实现、为 `exemplar_commands` 异步单测补齐全局串行锁消除并发抖动，并补齐 Linux Rust 跨模块行/函数覆盖率余量，闭合全部 14 项 `Release CI Gate` 门禁，完成纯 Windows x64 未签名开源正式 Release 交付。

### Fixed

- **搜索缓存 FIFO 淘汰去重与单测并发隔离**：提取 `canon/search_io.rs` 共享 `evict_oldest_entry` 辅助函数消除重复淘汰分支，并在 `exemplar_commands_tests.rs` 异步往返单测补充 `global_test_serial_async()` 隔离，根治并发 `TRUSTED_WORKSPACES_FAIL_CLOSED` 抖动。
- **Linux Rust 行覆盖率棘轮余量补齐**：在 `fs_dialog`、`fs_transfer`、`reference_pack`、`mcp_server/handle` 与 `app_settings` 补齐跨平台与 Unix 边界单测，在不放松任何基线的前提下确保 Linux `rust-coverage` 三维指标（regions/functions/lines）全部留足余量通过。
- **发行清单与模块图谱同步**：统一更新全套版本单源清单、下载文档与 `module-atlas.generated.json`，所有静态门禁与生成物检查零偏差。

## [2.50.5] - 2026-12-23

> 面向 `v2.50.4` 的全绿 CI 发行收口补丁（fix-forward）：修正 Unix 平台 `cli_resolver` `.ps1` 路径边界单测的引号测试输入，闭合全部 14 项 `Release CI Gate` 门禁，完成纯 Windows x64 未签名开源正式 Release 交付。

### Fixed

- **Unix `cli_resolver` `.ps1` 边界单测引号断言**：修正 `w3c10_unix_build_safe_cli_command_rejects_symlink_to_ps1_and_ps1_edges` 中尾随句点置于引号外的测试输入，分别覆测引号内尾随句点与空白字符路径，使 Linux `rust-coverage` 全量测试与覆盖率门禁全绿通过。
- **发行清单与模块图谱同步**：统一更新全套版本单源清单、下载文档与 `module-atlas.generated.json`，所有静态门禁与生成物检查零偏差。

## [2.50.4] - 2026-12-23

> 面向 `v2.50.3` 的全绿 CI 发行收口补丁（fix-forward）：将 LanceDB 搜索连接与表元数据缓存上限淘汰改为 FIFO 单项淘汰以消除并发单测竞态，并补齐 Rust 跨平台 CLI 解析、`safe_http`、`clipper`、时光机快照与代理边界单测以稳定通过 Linux `rust-coverage` 棘轮门禁，完成纯 Windows x64 未签名开源正式 Release 交付。

### Fixed

- **搜索连接与表元数据缓存并发淘汰竞态**：将 `canon/search_io.rs` 中的 `SearchConnCacheState` 与 `TableMetaCacheState` 上限淘汰策略由全量 `clear()` 改为基于单调序号 `next_seq` 的 FIFO 单项淘汰，并在 `w3b_cache_epoch_commits_and_invalidation` 启动时重置缓存，彻底消除并发 `canon::search` 用例误清空目标条目导致的间歇性失败与运行时缓存雪崩风险。
- **Linux Rust 覆盖率棘轮闭环**：在 `cli_resolver_w3c5_tests.rs`、`safe_http_tests.rs`、`clipper_tests.rs`、`snapshot_timemachine_w3c5_tests.rs` 与 `proxy.rs` 增补跨平台符号链接 `.ps1` 校验、IPv4-compatible IPv6 代理/元数据拦截、Web Clipper CORS 与降级桥接、时光机暂存/重命名失败清理边界单测，在不放松基线的前提下通过 Linux `rust-coverage` 门禁。
- **发行清单与模块图谱同步**：统一更新全套版本单源清单、下载文档与 `module-atlas.generated.json`，所有静态门禁与生成物检查零偏差。

## [2.50.3] - 2026-12-23

> 面向 `v2.50.2` 的全绿 CI 发行收口补丁（fix-forward）：补齐 Rust 跨平台项目/安全 HTTP/时光机快照边界单测与 TypeScript 全量四维覆盖率棘轮单测（不放松任何基线），完成纯 Windows x64 未签名开源正式 Release 交付。

### Fixed

- **Rust 跨平台覆盖率棘轮闭环**：在 `project_tests.rs`、`safe_http_tests.rs` 与 `snapshot_timemachine_tests.rs` 增补跨平台路径、安全 HTTP 与时光机快照边界用例，在不改动生产代码与覆盖率基线的前提下稳定超过 Linux `rust-coverage` 门禁。
- **TypeScript 全量四维覆盖率棘轮闭环**：为 Track L9 抬分、整书质量优化断点续传、审校桥接、编辑器撤销历史、备份导出生命周期、设置页与主控运行态等模块补齐 35 份单测（含 5 份新增测试文件），四维覆盖率均高于严格棘轮基线。
- **发行清单与模块图谱同步**：统一更新 10 处版本单源清单与 `module-atlas.generated.json`，全套静态门禁与生成物检查零偏差。

## [2.50.2] - 2026-12-23

> 面向 `v2.50.1` 的全绿 CI 发行收口补丁（fix-forward）：补齐 `coverage-gate` 完整 Git 历史拉取以闭合 SPDX 许可头守卫、消除草稿确认面板切换竞态、补全 Rust Web Clipper / 代理 / `fs_scope` 边界单测并重同步模块图谱生成产物，完成纯 Windows x64 未签名开源正式 Release 交付。

### Fixed

- **CI 覆盖率门禁完整历史检出**：在 `.github/workflows/checks.yml` 的 `coverage-gate` 作业补充 `fetch-depth: 0`，确保 `check-consistency.spec.mjs` 内的 `legal/license-headers` 能稳定解析分叉基点提交历史。
- **草稿确认面板切换单测竞态与模块图谱同步**：在 `chapter-draft-dock.coverage.spec.tsx` 中显式等待目标章节切换完成再触发取消以消除并发竞态，并在切版同步 `src/lib/changelog.ts` 后重生成 `module-atlas.generated.json` 闭合 `gen:check`。
- **Rust 覆盖率棘轮闭环与 `clipper.rs` 错误映射收敛**：复用 `clipper.rs` 共享错误构造辅助并补全 Web Clipper HTTP 鉴权/限流/路径校验/状态桥合流、`safe_http` 代理策略、`proxy` 元数据主机拦截与 `fs_scope` 显式授权单测。

## [2.50.1] - 2026-12-22

> 面向 `v2.50.0` 纯 Windows x64 开源发行的修复跟进版本（fix-forward）：修复跨平台 `.ps1` 安全拦截、大纲评估纯函数模块边界、`React.lazy` 弹窗测试竞态与 Windows 桌面冒烟冷启等待窗口超时，确保全套 CI 门禁与 Windows x64 安装包流水线绿灯交付。

### Fixed

- **跨平台 `.ps1` CLI 拒绝守卫**：将 `build_safe_cli_command` 中的 PowerShell `.ps1` 脚本（含符号链接目标）拒绝逻辑提升至全平台生效，修复 Linux 覆盖率测试下 4 项 `p1_2_*` 安全单测误触发 `Permission denied`。
- **大纲评估纯模块拆分与干净检出死导出闭环**：将 `evaluateOutlineThrillCheckpoints` 与阈值/标签定义抽离至 `outline-thrill-eval.ts` 并拆分复杂度辅助函数，消除本地忽略脚本掩盖导致的 CI `dead-exports` 门禁偏差。
- **懒加载弹窗单测与桌面冒烟稳定性**：在 `App.spec.tsx` 中等待 `React.lazy` 弹窗完成挂载以消除高负载覆盖率模式竞态，同时放宽 `tauri-desktop-smoke` 的 WebView2 冷启窗口等待上限并修复切换 Architect 槽位时的 DOM 竞态。

## [2.50.0] - 2026-12-22

> Track L9 有界多轮自动抬分闭环、反 AI 真实语料嵌入式索引 `block` 档硬挡、Rust MCP Web Clipper、37 维审阅与全站中英双语/GPLv3 声明及纯 Windows x64 未签名开源发行正式版：在 `v2.49.0` 基础上推进写作质量闭环（Track L9 自动抬分 + 反 AI `block` 档标定 + 37 维审阅接线）、生态采集（Rust MCP Web Clipper + Bearer 鉴权扩展）、全站双语与许可证合规门禁，并落地阶段性未签名纯 Windows x64 开源发行流水线。

### Added

- **Track L9 有界多轮自动抬分闭环**：实现 `deep-chapter-l9-lifter` 多轮有界抬分编排、配置默认项与状态落盘接线，支持中后章质量达标闭环。
- **反 AI 真实语料嵌入式索引 `block` 档标定与默认硬挡**：完成真实语料嵌入式索引阈值标定（`anti-ai-thresholds.generated.ts`）与默认 `block` 档机械硬挡闭环，并将生成物校验纳入 `gen:check`。
- **Rust MCP Web Clipper 与 Bearer 鉴权扩展**：新增 Rust 侧 MCP Web Clipper 服务端，重构浏览器剪藏扩展的 Bearer Token 鉴权并加固代理、CLI 解析与权限快照。
- **37 维审阅接线、全站中英双语与 SPDX 许可头门禁**：补齐 37 维审阅接线与连续性检测，完成全站中英双语国际化与 GPLv3 法律声明卡片，并新增 `check:license-headers` SPDX 源码许可头门禁与双语巡检 E2E 用例。

### Changed

- **落地纯 Windows x64 阶段性未签名开源发行策略**：在未配置商业 Authenticode 凭据时跳过 PE Authenticode 签名并在发布说明中追加 SmartScreen 与校验提示（支持通过 `REQUIRE_AUTHENTICODE=true` 一键复锁），同时继续强制保留 Tauri Ed25519 `.exe.sig` 更新签名、PDFium SHA-256、CycloneDX 1.5 SBOM、`SHA256SUMS.txt` 与 SLSA 构建溯源。
- **代码复杂度拆分与 MCP 工具派发精简**：拆分高复杂度辅助函数并消除 MCP 工具派发中的冗余查找死分支，同步棘轮基线与文档站内容。

### Fixed

- **升级 `parse5` 消除高危依赖审计漏洞并补强测试覆盖**：升级 `parse5` 修复安全通告，并补齐 MCP/ACP 与 TypeScript 分支覆盖率单测。

## [2.49.0] - 2026-12-22

> 十维工程架构升级、51 篇网文技法库、Rust 后端双平台高覆盖率（Linux 三维 `>= 98%`，Windows 实测 `97.89% / 98.83% / 97.36%`）与纯 Windows x64 发布主干里程碑（自 `v2.48.2` / `v2.49.0-rc.5` 收敛）：完整承接 `v2.49.0-rc.1`–`rc.5` 的域模块化重构、IPC 强类型契约生成、双库路由与本地混合重排、SSRF/CSP/ACL/Ed25519 纵深安全加固与 Windows x64 供应链流水线，并合入路线 B 八项选择性回流、51 篇 `web-novel-craft` 写作手册接入、Rust 三维覆盖率实测基线收紧以及实机联测与推理模型审稿链路三项定向修复。

### Added

- **路线 B 八项选择性回流与 51 篇网文技法手册接入**：回流 ACP 词法分析、纯 Rust DOCX 导出、`fs_scope` 边界守卫、Milkdown/Mermaid 编辑与深章/Worker 加固；将 51 篇 `web-novel-craft` 写作手册完整接入运行时技能库与只读 MCP 检索。
- **插件一致性门禁与 SemVer 分级发布节奏**：将 `@tauri-apps/plugin-updater` 同步升级至 `~2.14.1` 并新增 JS↔Rust Tauri 插件版本一致性校验，按 SemVer 分级修订发布节奏规则并收敛至纯 Windows x64 签名交付。

### Changed

- **Rust 后端三维覆盖率双平台实测收紧（Linux `>= 98%`，Windows `97.89% / 98.83% / 97.36%`）**：统一 Rust 阻塞命令守护与零闭包错误上下文基础设施，推进 Wave 1–3 全域 Rust 单测与跨平台覆盖率补强并消除多处并发端口、全局缓存与临时目录清理竞态。

### Fixed

- **兼容 agy 1.6.1 下划线 MCP 工具名与最新协议**：更新 `mcp_server` 与 `antigravity-acp` 协议及工具注册/路由适配，保障外部 Agent 控制面稳定互联。
- **修复实机联测暴露的代理、路由、协议与交互视觉缺陷**：解决 TUN 代理拦截、模型路由偏差、MCP 协议边界与前端交互视觉问题。
- **修复推理模型审稿与一致性守卫边界误判**：修正推理模型审稿预算与六维补全截断，消除跨章序数误报与专名守恒误回滚。

## [2.49.0-rc.5] - 2026-12-20

> 纯 Windows x64 签名构建 `Check release cadence` Shell 修复候选版（prerelease 渠道验证）：修复 `build-windows` 在 `windows-latest` 默认 `pwsh` 下无法展开 `"$GITHUB_REF_NAME"` 的阻断，承接 14/14 全绿 Release CI Gate 完成纯 Windows x64 签名发版。

### Fixed

- **修复 Windows 发布作业 `Check release cadence` Shell 变量展开**：在 `.github/workflows/build.yml` 为 `Check release cadence` 步骤显式声明 `shell: bash`（并在 `scripts/ci-updater-artifacts.spec.mjs` 锁定回归断言），彻底避免 `windows-latest` 默认 PowerShell 报错 `The variable '$GITHUB_REF_NAME' cannot be retrieved because it has not been set`。

## [2.49.0-rc.4] - 2026-12-20

> 纯 Windows x64 单平台发布收敛与卸载定时器修复候选版（prerelease 渠道验证）：按掌舵人决策移除 Linux x64 发布打包与跨平台 CI 矩阵（不发布 macOS / Linux），保留 Windows x64 全量签名与供应链产物，并修复 `StoryDraftView` 复制定时器在组件卸载后的未捕获异常。

### Changed

- **发布与交付收敛为纯 Windows x64**：从 `.github/workflows/build.yml` 移除 `build-unix` 与 Linux 资产上传，从 `.github/workflows/ci.yml` 移除 `cross-platform-rust-check` 与 `cross-platform-e2e`，删除未使用的 `linux-release-signing` GitHub 环境，并同步收口 `verify-windows-release-assets.mjs`、`check-release-cadence.mjs`、`sync-release-docs.mjs`、`README.md`、`RELEASING.md` 与 `docs-site` 下载页平台说明。每个 Release 聚焦交付 6 项 Windows x64 产物：NSIS 安装包 `.exe`、`.exe.sig`、整目录便携版 `.zip`、`latest.json`、`SHA256SUMS.txt` 与 CycloneDX 1.5 SBOM。

### Fixed

- **修复 `StoryDraftView` 卸载后定时器泄漏**：在 `src/components/novel/story-simulation/story-draft-view.tsx` 中用 `useRef` 托管复制成功提示定时器并在卸载 `useEffect` 及重复触发前执行 `clearTimeout`，彻底消除组件卸载后 `dispatchSetState` 触发的 `ReferenceError: window is not defined` 竞态。

## [2.49.0-rc.3] - 2026-12-20

> Windows x64 + Linux x64 双平台发布收敛与云端全门禁清零候选版（prerelease 渠道验证）：按掌舵人决策移除 macOS 发布目标与 macOS 云端 Runner，修复 `coverage-gate` 测试竞态并补强语句覆盖，重标定重构外提 `*_tests.rs` 后的 Linux 纯生产 Rust 覆盖率基线。

### Changed

- **发布目标收敛为 Windows x64 + Linux x64**：从 `.github/workflows/build.yml`、`.github/workflows/ci.yml` 及发版校验/文档同步脚本中移除 macOS 构建与发布资产，保留 Windows x64（NSIS 安装包 + 便携 ZIP）与 Linux x64（AppImage + deb）签名产物、`latest.json`、`SHA256SUMS.txt`、CycloneDX 1.5 SBOM 与 SLSA 溯源证明。
- **Linux 纯生产 Rust 覆盖率基线重标定**：十维重构将 26 个内联 `#[cfg(test)]` 模块（~2.7 万行测试代码）外提至 `*_tests.rs` 后触发 `cargo-llvm-cov` 默认测试排除正则（零测试删减），经确认将 `scripts/rust-coverage-baseline-linux.json` 重标定为纯生产基线 `82.93% lines / 73.75% functions / 82.20% regions` 并继续实行只升不降棘轮。

### Fixed

- **软链守卫、测试竞态与 TS 语句覆盖补齐**：`src-tauri/src/commands/skill_bundle_io.rs` 复用 `is_os_canonical_system_symlink` 防御系统规范别名误拦；`activity-dock.ratchet-w2.spec.tsx` 等待取消按钮获焦确保 React 18 被动副作用注册完毕后再触发 `Escape`；补齐 `director-agent`、`anti-ai-candidate-pool` 与 `enrichCandidatesForLocalRerank` 分支单测覆盖。

## [2.49.0-rc.2] - 2026-12-20

> `v2.49.0-rc.1` 云端跨平台 CI 门禁与预发布版本号解析全清零候选版（自 `v2.49.0-rc.1` 起，prerelease 渠道验证）：完整承载 `v2.49.0-rc.1` 十维工程与架构升级，并修复首轮云端三平台 CI 暴露的 6 项构建与门禁阻断。

### Fixed

- **Tauri 插件版本精确对齐（修复 `desktop-smoke-windows`）**：将 `package.json` / `package-lock.json` 中 `@tauri-apps/plugin-updater` 升级锁定至 `2.12.0` 以匹配 Rust `tauri-plugin-updater 2.12.0`，并清除锁文件残留 `@tauri-apps/plugin-http`。
- **跨平台 Rust CI 与格式化清零（修复 `rust-fmt` / `cross-platform-rust-check` / `rust-coverage`）**：执行全量 `cargo fmt`；修复 `src-tauri/src/mcp_server/tools/shared.rs` 在 Unix 条件编译下的 `clippy::needless_bool`；兼容 `src-tauri/src/commands/skill_bundle_io.rs` 单测在 Linux 下的 `ENOTDIR` fail-closed 报错。
- **SemVer 预发布版本号比较与干净检出基线校准（修复 `coverage-gate` / `node-gates`）**：升级 `src/lib/changelog.ts` 与两项 changelog 一致性单测原生支持 `-rc.N` 预发布后缀比较，并校准 `scripts/dead-exports-baseline.json`（排除本地忽略脚本漂移）。

## [2.49.0-rc.1] - 2026-12-20

> 十维工程与架构全量升级候选版（自 `v2.48.2` 起，prerelease 渠道验证）：完成面向生产级架构、检索记忆、安全隐私、质量门禁、交互无障碍与跨平台交付的 Wave 1–9 全维度升级，包含 `src/lib/novel/` 域模块化重组、Rust↔TS IPC 强类型契约生成、双库路由与本地混合重排默认开启、SSRF/CSP/ACL/Skill Ed25519 纵深安全加固，以及 Windows / macOS / Linux 三平台签名发布与 CycloneDX 1.5 SBOM 流水线。

### Added

- **架构模块化与契约代码生成**：
  - 将 `src/lib/novel/` 拆分为 `chapter/`、`context/`、`review/`、`canon/`、`pipeline/`、`kernel/` 等域子目录，配套 26 项边界夹具守卫与 `docs/ARCHITECTURE.md`；
  - 新增 `scripts/gen-tauri-ipc-types.mjs` 与 `npm run gen:check`（自动生成并校验 187 条 Tauri IPC 命令与 160 个 DTO 强类型契约）；
  - `ProviderRegistry` 实际注册全部 11 个内置 LLM Provider 并打通 `resolvePromptCacheStrategy`；Rust 侧新增 `src-tauri/src/canon/backend.rs` 抽象 `CanonBackend` trait 解耦 LanceDB 直连。
- **工程质量与性能预算硬门禁**：
  - 新增类型感知 ESLint（`eslint.typed.config.mjs` / `npm run lint:typed`）、圈复杂度棘轮（`check-complexity-ratchet.mjs`）、死导出守卫（`check-dead-exports.mjs`）、Rust 死代码守卫（`check:rust-dead-code`）、包体预算门（`check-bundle-budget.mjs`）、冷启动基准门（`bench-startup.mjs`）与 `CLAUDE.md` 锚点越界校验（`check-claude-anchors.mjs`）；
  - 新增 `scripts/verify-fast.mjs` 并行内环自检与 `scripts/rollback-release.mjs` 一键重钉 Latest 应急回滚脚本。
- **跨平台三端发布与供应链安全**：
  - `.github/workflows/build.yml` 升级为 Windows x64 / macOS Apple Silicon / Linux x64 三平台构建矩阵与清单元数据合并（`merge-release-manifests.mjs`），配套 PDFium 归档 SHA-256 校验（`verify-pdfium-archive.mjs`）、Windows Authenticode 签名脚本（`sign-windows-binary.mjs`）、CycloneDX 1.5 SBOM（`gen-sbom.mjs`）、`SHA256SUMS.txt` 与 SLSA 构建溯源证明。

### Changed

- **写作主链与检索记忆升级**：
  - Draft-first 五态全量落盘（`draft → confirming → saving → saved/discarded`）、`(chapter, draft)` 同锁域原子回滚与卸载竞态守卫；
  - Anti-AI 机械门控统一 NFKC / 零宽字符 / 软连字符清洗防绕过并覆盖极高自重复阻断；
  - 默认开启 `dualKbRoutingEnabled` 与 `usefulnessRerankEnabled`，新增 `embedding-batch.ts` 单次批量 POST + LRU 缓存 + `AbortSignal` 熔断及 Rust `rerank_local.rs` 本地稠密+BM25 混合重排；
  - `state-delta-light-check.ts` 接入 Track A P0 阻断并补齐回忆/遗物语境过滤、跨子句非主语隔离与跌境豁免。
- **交互、国际化与无障碍提升**：
  - 统一复用 `ConfirmGateDialog` 标准确认原语，补齐孵化弹窗与引导流程全量中英 i18n（含 48 项 `novel.incubator.*` 对称键），WCAG 2.1 AA 5 主题审计收紧至零 `moderate` 违例；
  - 彻底移除第三方 `gh-proxy.com` 更新镜像，统一走官方 GitHub Releases 端点。

### Security

- **WebView CSP 与 Rust SSRF 纵深防线**：收紧 `tauri.conf.json` CSP，外联 HTTP 下沉至 Rust `safe_http_fetch` 执行 DNS 解析后私网段拦截与连接固定，闭环 DNS rebinding 与 WebView 绕过风险；
- **凭据隔离与备份脱敏**：OS Keyring 降级至 `enc::v2` 时向上层 UI 推送显式告警；备份导出/导入双侧递归清洗凭据/token/`vault::`/`enc::`/URL userinfo；Windows DACL 先设 ACL 再原子落盘；
- **MCP 与 Skill Bundle 安全闭环**：打通 `mcp_stdio.rs` 流水线 `notifications/tools/list_changed` 通知广播；新增 `scripts/sign-skill-bundle.mjs` Ed25519 发布者签名与 32 MiB/非法文件名拦截，`skill_bundle.rs` 全命令收口宿主目录并覆盖 Windows Junction / Unix symlink 防逃逸测试。

## [2.48.2] - 2026-12-18

> `v2.48.0` 完整交付与云端真机烟测/单测稳定性收口补丁版（自 `v2.48.1` 起）：完整承载 `v2.48.0`（Antigravity ACP 驾驶舱 10 维定向加固、MCP Steward 全域工具对等与多工作区高 Prompt Cache 命中率协同架构）及 `v2.48.1`（双栈覆盖率补强与多章缓存测试辅助跟踪）的全部内容，并修复 `v2.48.1` 云端门禁中真机桌面烟测的过期断言与批量去 AI 味取消单测在高负载下的时序竞态。

### Fixed

- **Windows 真机桌面烟测断言对齐（修复云端 `desktop-smoke-windows` 阻断）**：将 `scripts/tauri-desktop-smoke.mjs` 中的 `writer_plugin_status.pluginVersion` 预期值由 `1.4.1` 对齐至当前 Rust 真源 `1.6.0`，并将 Check #12 的 MCP Profile 工具总数矩阵断言同步更新至 `WriterSub(83) / Architect(74) / Reviewer(59) / FullLegacy(94 -> 98)`，本地真机 Windows WebView2 全量 13/13 + Wave 4 Studios 6/6 实测通过。
- **消除批量去 AI 味中止单测的 50ms 时序竞态（修复云端 `coverage-gate` 偶发抖动）**：将 `src/components/layout/preview-panel.spec.tsx` 中「批量去AI味：中止 → abort 控制器」用例的 `setTimeout(..., 50)` 替换为监听 `AbortSignal` 的确定性 Promise，消除覆盖率高并发负载下提前 resolve 导致的假失败。

## [2.48.1] - 2026-12-18

> `v2.48.0` 完整交付与云端发布门禁修复补丁版（自 `v2.48.0` 起）：完整承载 `v2.48.0` 的 Antigravity ACP 驾驶舱 10 维定向加固、MCP Steward 全域工具对等与多工作区高 Prompt Cache 命中率协同架构，并修复 `v2.48.0` 云端发布门禁中的测试辅助文件忽略遗漏与双栈覆盖率棘轮阻断。

### Fixed

- **多章缓存测试辅助入库跟踪（修复云端 `node-gates` / `desktop-smoke-windows` / `coverage-gate` 阻断）**：在 `.gitignore` 新增 `!src/test-helpers/cache-hit-harness-multichapter.ts` 例外规则并纳入版本控制，消除云端检出缺失 `cache-hit-harness-multichapter.ts` 导致的测试加载失败。

### Tests

- **Rust MCP Steward 全域分支覆盖率补强**：在 `src-tauri/src/mcp_server/tools/tests/steward_parity.rs` 补充覆盖规划、世界观、角色、审改、运维及 K-11 参考包只读域全部 42 项工具的正常/完整可选字段与非法参数分支测试，通过 `cargo fmt --check`、`cargo clippy --all-targets -- -D warnings` 与全量 `cargo test`，恢复 Rust 区域覆盖率至基线之上。
- **TypeScript 双栈覆盖率棘轮加固**：围绕 ACP Steward 回执条、主控续推助手、盲审隔离、分工作区缓存诊断、Anthropic 提供商与草稿管理等核心模块新增/扩充 13 个测试文件，实测全仓 TS 覆盖率达 `S=99.22% / B=97.08% / F=99.61% / L=99.56%`，四项指标全面超越棘轮基线（`99.20 / 97.05 / 99.55 / 99.52`）。

## [2.48.0] - 2026-12-18

> Antigravity ACP 驾驶舱 10 维工程加固与多工作区上下文隔离 × 高 Prompt Cache 命中率协同架构正式版（自 `v2.47.1` 起）：完成 5 轮独立红队清零的 ACP 10 维定向加固与 MCP Steward 全域工具对等，同时全面落地七大 Prompt Cache 击穿漏洞修复（K-01 ~ K-07）、双热池分层前缀（`ProjectCanonPool`）、零正文句柄主控编排、盲审物理隔离与 6 项 CI 防回退棘轮（Phase 1–3）。

### Added

- **Antigravity ACP 驾驶舱 10 维定向加固与双轨协同**：
  - 落地 Rust + TS 双端 Draft-first 路径硬守卫（`antigravity_acp_guard.rs` / `antigravity-acp-permission-helpers.ts`），配置 22 条跨语言共享对抗向量（`antigravity-acp-guard-vectors.json`）与四桶防饿死隔离，正式正文 / `.novel/**` / `wiki/**` / `qm/**` 高危写盘永久禁用 `allow_always`，一击放行强制二步破窗确认。
  - 新增项目级非敏感会话持久化（`antigravity-acp-session-persistence.ts`）、断线重连与 `session/load` 失效时的零丢失回退续聊预填。
  - 新增单轮上下文窗口填充仪表、`/compact` 斜杠命令栏（`antigravity-acp-commands-bar.tsx`）、上下文侧栏（`antigravity-acp-context-sidebar.tsx`）、外部 MCP opt-in 透传卡片（最多 8 个，Reviewer `[RO]` 自动剥离非只读服务）及快捷键（`Alt+1/2/3`、`Ctrl+Shift+D/B`）。
  - 新增草稿抽屉三轨审校记分卡（`antigravity-acp-review-scorecard.tsx`）、`reviewer[RO]` + `architect` 并行双审合流返修、以及一键脱敏交接原生 AGY（附 `/swarm` 策略与 `PreToolUse` 硬拦截钩子片段）。
- **零 Key 本地管家条、主控内嵌 ACP 与 MCP Steward 全域工具对等**：
  - 主控缺模型横幅下新增零 LLM 本地管家条 `MainControlZeroKeyStewardBar` 与内嵌 ACP 视图 `main-control-acp-embedded.tsx`；Rust MCP 后端新增 `steward_planning.rs`、`steward_world_character.rs`、`steward_review_creative.rs`、`steward_ops_nav.rs`、`reference_pack_read.rs` 与前端 `steward-bridge.ts`，达成全套 Steward 工具与 K-11 参考包隔离只读检索对等。
- **双热池分层前缀与多工作区缓存协同（K-01 ~ K-07 / Phase 1–3）**：
  - 落地热池 B 共享正典块 `ProjectCanonPool`（`relocateCanonPoolToSystem` 搬迁不复制），统一覆盖写手、六维 1+5 预热审校、共识辩论、改稿、Stage 5 / 5.7 / 6 精修与孤立复审；引入热池 B 统一路由键 `buildPoolBCacheKey`（`niko:pool_b:<hash>`）。
  - 支持 Anthropic Per-block TTL 与动态 `anthropic-beta: extended-cache-ttl-2025-04-11` 头（滚动尾 BP4 锁 `5m`）、OpenAI `prompt_cache_retention: "24h"` 与主控挂载长耗时工具时的 Anthropic 直连 `1h` 自动保活。
  - 扩展 `llm-request-trace.ts` 缓冲至 128 条并新增 6 类自动漂移归因与 `llm-cache-workspace-diagnostics.ts` 分工作区诊断引擎，在设置页缓存卡片新增分工作区面板与热池 B 跨模型分裂警告条。
- **多工作区物理隔离与盲审硬守卫（C-04 ~ C-12）**：
  - 主控 `run_chapter_workflow` 默认切换 `returnMode: "receipt_only"` 返回 `<= 400` tokens 零正文句柄回执，`score_chapter` / `revise_chapter` 支持按 `draftId + expectedSha256` 读盘并派生新草稿。
  - 新增 `blind-review-isolation.ts`（`assertBlindReviewIsolation`）、`novel-session-status-merge.ts`（子智能体状态并发安全合并）、`.qm/breakpoints/<scope>.json` 分片、`draft-manager` `baseSnapshotId` 乐观锁、W2 Director 零正文草稿摘要视图、`main-control-handoff` 与大纲对话跨项目清空隔离、以及故事模拟框架签名防陈旧与外部拆文/市场雷达防火墙清洗。

### Fixed

- **Anthropic 缓存断点裁剪与上下文裁剪保活（K-02 / K-03 / K-05）**：修正 `clampAnthropicCacheBreakpoints` 优先级以必保滚动尾 BP4；泛化 `trimMessagePreservingCachedBlocks` 保护全部 `cacheControl: true` 区块；聊天前缀 v4 下沉单轮意图并启用滞后窗口；主控自由文本超轮续跑锁定首轮 `resolvedIntent` 与工具掩码。
- **门控账本防遮蔽与凭据脱敏加固（C-06 / Dim 2）**：隔离 `DRAFT_RECORD_REVIEW_INTENT` 防止空组遮蔽三门控证据，校验 `draft_id` / `chapter_number` 阻断跨草稿 findings 串读；Rust 与前端同步补全 `Bearer` / `Basic` / `x-api-key` / `ya29.` / JSON 引号与敏感 query 参数脱敏并封禁 `niko-buddy` 保留外部 MCP 名称。

### Tests

- 新增 6 项 CI Byte-Exact Prefix Ratchet 守卫（`prompt-cache-ratchet.spec.ts`）、多章时间感知成本加权 Harness（`cache-hit-harness-multichapter.spec.ts`，单章 14 请求闭环实测复用 `80.85%`、3 章双 `1h` 跨章稳态命中率 `88.63%`）及 ACP 10 维加固/Steward 对等全套双栈单测；全量 `typecheck:force`、`lint`、`consistency`（23/23）、`gen:check`（8/8）、`sca`、`cargo clippy -D warnings`、`cargo test`（1,488 单元 + 13 安全集成）与 `test:mocks`（25,847 项单测）全部通过。

## [2.47.1] - 2026-12-17

> 全维度工程完备性收口与开箱体验修复补丁版（自 `v2.47.0` 起）：全面清零 Swarm 审计实锤的 9 类仓内工程缺陷（DEF-01 ~ DEF-09），根治窗口关闭 ACL 与双弹窗冲突、默认 PDF 导出切换 TrueType 真子集化、打通建项深度激活与 6 大工作室入口、上线编辑器 Slash 命令与行内 Hunk Diff、清零 `vite` 高危依赖漏洞，并推动全仓 TS 分支/函数覆盖率双双突破 `97.0% / 99.5%` 终态目标。

### Fixed

- **窗口关闭 ACL 与双确认弹窗冲突根治（DEF-01）**：在 `src-tauri/capabilities/default.json` 补齐 `core:window:allow-destroy`，移除 `src-tauri/src/lib.rs` 硬编码中文原生退出确认框，收敛为单一 i18n 应用内防丢弹窗并完整保留 `runLifecycleFlushes()`；在 `check-consistency.mjs` 与真机桌面烟测 Check #13 补齐静态与运行时双守护。
- **主控 `list_drafts` Schema 枚举对齐与 L3 真实状态注入（DEF-02 / DEF-06）**：由 `main-control-draft-surgical.ts` 导出共享 `DRAFT_STATUS_FILTERS` 对齐工具描述与运行时白名单；`eval-l3-replay.ts` 与 `eval-harness.real-llm.spec.ts` 注入真实快照/角色/伏笔状态消除零信号。
- **默认 PDF 导出 TrueType 真子集化（DEF-05）**：随包字体由 `24.54 MB` CFF/OTF 替换为 TrueType `NotoSerifCJKsc-Regular.ttf`，3,000 字章节默认导出即命中 `subset_applied=true`、单章 `< 1.5 MB`、节省超 `20 MB`。
- **`paper-ink` 五主题 WCAG 2.1 AA 零违例（DEF-07）**：将旗舰宣纸主题 `paper-ink` 纳入 `e2e/a11y-audit.ts` 自动扫描，并修复 `review-dimension-nav.tsx` 侧栏在 `#eae4da` 底色下的对比度违例（`4.21 → >= 4.5`）。
- **依赖安全漏洞清零**：升级 `vite` 与相关传递依赖修复上游通告 `GHSA-p4f5-76q4-ffq7`（`npm audit` 与 `audit-gate.mjs` 0 漏洞通过）。
- **发布节奏策略修复**：在 `check-release-cadence.mjs` 引入 SemVer `patch` 快速通道并修复 `--draft-promotion` 二次评估透传 `{ policy }` 的缺陷。

### Added

- **建项深度激活与 6 大工作室快捷抽屉（DEF-08）**：不触动 `DEFAULT_NOVEL_CONFIG` 与 ADR-48 锁死默认值的前提下，在新建项目与欢迎向导接入三档深度方案单选（默认推荐 `balanced_pro` 达成 `6/6 = 100%` 能力激活，联动 `cuttlefish-mystery → deep_craft`）；在默认 `writer` 导航提供「创作工作室」抽屉 `<= 2` 步直达工作台与全部 6 大工作室。
- **编辑器 `/` Slash 命令与 Draft-first 正文内联 Hunk Diff 局部采纳（P2-3）**：新增 `editor-slash-commands.ts`、`slash-command-menu.tsx`、`hunk-diff.ts` 与 `draft-hunk-diff-panel.tsx`，支持零破坏局部采纳草稿修改块。
- **Track L9 校准报告只读视图与 PAT-G2 CLI 重构（DEF-04）**：审查中心技法抽屉新增 `L9CalibrationReportPanel` 只读 JSON 校准可视化视图；`scripts/track-l9-calibrate.mjs` 直引 `l9-pairwise-calibrator.ts` 并接入 `checks.yml` 离线门禁。
- **跨平台 E2E、未签名构建与 Rust 单体拆分（DEF-09）**：`ci.yml` 新增 Ubuntu/macOS `cross-platform-e2e` 与跨平台 `cargo test --lib --tests`；新增 `.github/workflows/cross-platform-unsigned.yml`；`rust-perf-gate` 改用真实 `libpdfium.so`；拆分 `mcp_server/mod.rs` 与 `canon/store.rs` 超大单体。

### Tests

- 新增 23 个精准单测文件与 `e2e/writer-completeness.spec.ts`（零生产代码妥协、零 `v8 ignore` 新增），全仓 TS 覆盖率实测提升至 `S=99.23% / B=97.08% / F=99.59% / L=99.55%`（`branches` 与 `functions` 双双突破 `97.0% / 99.5%` 终态目标），`coverage-baseline.json` 收紧至 `99.20 / 97.05 / 99.55 / 99.52`，`v8-ignore` 基线收紧至 `473`、`silent-catch` 基线收紧至 `297`；补充 Rust `pdf_export` / `store_cache` / `mcp_server` 高密度单测，全量 Playwright E2E（102/102）与真机 Windows WebView2 桌面烟测（13/13 + Wave 4 Studios）全绿通过。

## [2.47.0] - 2026-12-16

> 开源合规收口（ADR-005 `GPL-3.0-only`）、安全加固与全维度工程交付正式版（自 `v2.46.0` 起）：在原有 P0-2..P1-E 安全清债基线上，补录提交 `940d1d90`（ADR-005 单仓开源合规与 4 项洁净室回流），并完成主控手术刀草稿对齐、开箱深度能力激活、Rust 异步调度与 PDF TTF 字体子集化、前端 2-hop IPC 闭环、跨平台 Rust CI 矩阵、Track L9 Pairwise 校准引擎、SCA 许可证门禁接线与 E2E 硬等待归零。

### Legal & Compliance

- **ADR-005 `GPL-3.0-only` 开源收口与 4 项洁净室回流（`940d1d90`）**：确立 `QMAI/` 为唯一公开开源主干并统一 `LICENSE` 与上游溯源声明（`docs/legal/UPSTREAM-PROVENANCE-GPL3.md`、`README.md`、`WORKSPACE-MAP.md`、`.workflow/project.md` 四处同步对齐）；完成 4 项洁净室机制回流；将 `npm run sca:licenses` 与 `npm run sca:cargo-deny` 正式接入 `.github/workflows/checks.yml` 独立 `sca-licenses` 门禁作业。

### Security

- **MCP/ACP 鉴权、沙箱与全局日志凭据脱敏（P0-2）**：加固本地 MCP Server 鉴权/会话/HTTP 守卫、应用锁、子智能体与状态桥安全边界，新增 `src/lib/redact-log-text.ts` 对运行日志中的敏感凭据执行统一脱敏。
- **`AcpRoleSlot::Writer` 默认锁定 `writer-sub` 与显式 `full-legacy` opt-in（P1-A）**：Rust 与前端全链路将 Writer 槽位默认锁定为最小权限 `writer-sub`，未授权请求 `full-legacy` 按 fail-closed 拒绝；提供默认关闭的显式 opt-in 复选框并持久化至过期 MCP 刷新，取消勾选或断开连接自动复位 `writer-sub`，永久拒绝跨槽 `reviewer`/`architect` 越权。

### Added

- **主控手术刀草稿工具对齐 MCP `writer-sub`**：新增 `src/lib/novel/main-control-draft-surgical.ts`，在 `review_impact_studio` 域接入 `list_drafts` / `read_draft` / `diff_draft` / `patch_draft` 四项手术刀草稿原语（携带 `bodySha256` 乐观并发校验与 5 次硬熔断），严守 Draft-first 边界且零暴露 `draft.accept`，维持 `MAIN_CONTROL_TOOLS` 22 工具与 `main-control.ts` 体积上限不变。
- **普通作者开箱深度能力激活方案（Writer Depth Profiles）**：新增 `src/lib/novel/writer-depth-profiles.ts` 与 `src/components/settings/sections/writer-depth-profile-card.tsx`（挂入基础设置页顶部），提供「快节奏连载 / 均衡进阶 / 深度精修」三档透明能力方案与 6 项核心能力就绪度自检，严格不改写 `DEFAULT_NOVEL_CONFIG` 与 ADR-48 锁定开关。
- **Track L9 跨模型判官校准与 Pairwise 胜率引擎**：新增 `src/lib/novel/l9-pairwise-calibrator.ts` 与 `scripts/track-l9-calibrate.mjs`，支持按锚点或跨模型共识剥离单模型家族系统性偏置、计算 pairwise Δ 中位 / `maxDimDelta` / Kendall's τ 与 Bradley-Terry 胜率排序，并严格贯彻 `Consistency(P0) > Anti-AI(P1) > Quality(P2)` 硬红线与 SHA-256 测量指纹。
- **跨平台 Rust CI 编译与测试矩阵**：在 `.github/workflows/ci.yml` 恢复 `ubuntu-22.04` 与 `macos-latest` 跨平台 Rust 编译与单测验证（`cross-platform-rust-check`），同时保持 Windows 签名发布流水线与防缓存污染门禁不变。
- **前端 2-hop IPC 与工作台完整闭环**：在 `WorkbenchView` 补齐 6 个独立工作室直达入口卡片；在 `AppLockSection` 接线 `vault_has_secret`、在 `BacklinksPanel` 接线 `find_related_wiki_pages`、在 `WritingSkillLibraryView` 接线 `skill_bundle_export`、在 `ConfirmGateDialog` 接线只读 `confirm_gate_classify` 策略判定芯片。
- **离线不可逆反 AI 校准统计索引（P1-C）**：新增 `scripts/generate-anti-ai-calibrated-index.mjs` 与 `src/lib/novel/anti-ai-calibrated-index.generated.json`（严格仅提取 6 个授权 `indexed` 批次 1035 篇人工 + 400 篇 AI 样本的聚合标点指纹与 2/3-gram 高频统计，零原文、零 `unlicensed-ref`、体积 `< 150 KB`），接入 `anti-ai-candidate-pool.ts` 并注册为 `scripts/check-generated.mjs` 第 8 项门禁，同时 100% 保持既有 60 样本 `anti-ai-seeds.generated.json` 契约不动。
- **新建小说项目开箱写作预设选择器（P1-D）**：新增 `src/lib/novel/writing-presets.ts`、`src/components/project/create-project-writing-preset-picker.tsx` 与 `src/components/project/create-project-llm-service-section.tsx`，在 `CreateProjectDialog` 中联动欢迎向导题材自动推荐 4 套内置工艺预设（`commercial-thrill` / `deathgame-puzzle` / `cuttlefish-mystery` / `literary-wuxia-history`），支持切换或跳过并以 best-effort 非阻断应用，组件函数保持 `295` 行低于 `311` 行棘轮上限。
- **预算受控真实 LLM Smoke CI（P1-B）**：新增仅支持手动 `workflow_dispatch` 触发的 `.github/workflows/real-llm-smoke.yml`（`timeout-minutes: 5`、`include_cache_probe` 默认 `false`、缺失密钥安全退出 0 且 CWE-532 零密钥回显）及 `package.json` `test:llm:smoke` 脚本。

### Changed

- **本地重排诚实语义清理（`rerank_local.rs`）**：移除误导性的 `.onnx` 磁盘探测语义，在 `LocalModelProbeStatus` 显式返回 `onnx_runtime_available: false` 与纯 Rust 词法重排说明，并同步至前端 `src/commands/canon.ts` 与 `e2e/tauri-mock.ts`。
- **Rust 后端异步调度与 PDF 字体子集化加固**：将 `sync_scheduler.rs` 定时循环中的阻塞磁盘配置与跳过日志读写迁入 `tokio::task::spawn_blocking`；`pdf_export.rs` 优先解析 `.ttf` CJK 字体解锁真子集化并在回退 `.otf` 时记录明确诊断日志。
- **半接线死代码清理与 `eval` 辅助彻底剥离（P0-3 / P0-4 / P1-E）**：清理 `deep-chapter-route-shell.ts`、`memory-op.ts` 等废弃或半接线死路径，将零生产消费者的 `model-resolver`、`LITERARY_DIMS` 与 `runSixDimBounded` 迁出生产主链至 `src/test-helpers/eval/`，同步更新历史锚点与开发文档，并收紧 `silent-catch` / `v8-ignore` 棘轮基线。
- **GitHub Actions 运行时同步升级**：`checks.yml` 升级至 `actions/upload-artifact@v6`，`deploy-analytics-worker.yml` 升级至 Node 24。

### Tests

- 清除 `e2e/` 下全部 `21` 处 `page.waitForTimeout(...)` 硬等待并替换为渲染帧与目标态确定性断言（`e2e/wait-helpers.ts`）；补齐手术刀草稿、开箱能力方案、Track L9 校准、前端 2-hop IPC、Rust `rerank_local` / `sync_scheduler` / `pdf_export` 与 CI 矩阵回归单测，全量本地 TS / Rust / SCA / 覆盖率棘轮 / 生成产物门禁与云端 CI 全绿通过。

## [2.46.0] - 2026-12-13

> 全站空置与留白 UI 全面修复及布局原语升级正式版（自 `v2.45.0` 起）：系统审计全站 `62` 个视图，新增 `EditorialEmptyState` / `EditorialStudioBody` 共享布局原语，修复全部 `48` 个空置与留白界面在 `100%–130%` 字体缩放下的横向槽宽与纵向填充问题；严格保留 `10` 个正文阅读/正常排版视图不变，独立两轴终审零硬违规通过，全量覆盖率棘轮高于基线通过。

### Added

- **共享纸面空态原语 `EditorialEmptyState`**：新增 `src/components/ui/editorial-empty-state.tsx` 并在全站 `47` 个组件中统一接入，支持 `sheet` / `plain` 双表面、`min-h-full` / `flex-1` 纵向填满、异步 CTA 防双击 `settling` + `inFlightRef` + `Loader2` 守卫（对齐 Wiki `legacy-76753d80` 规则 2）以及 `titleAs="h1" | "h2"` 语义地标配置。
- **独立工作室容器封装 `EditorialStudioBody`**：在 `EditorialStudioShell` 中新增外层 `@container/studio` 与内层响应内边距解耦的 `EditorialStudioBody`，并落地于改稿影响、故事年表与故事线三大独立工作室。
- **桌面 `130%` 缩放多列与三栏主区回归审计**：在 `e2e/ui-audit-walk.spec.ts` 新增 `worldLibrary` / `marketRadar` 样本、`maxGridColumns >= 2` 多列轨数断言及 `worldLibrary` `mainRegionWidthRatio >= 0.48`（实测 `0.516`）硬断言。

### Changed

- **130% 字体缩放桌面容器断点与侧栏轨宽重构**：将 `EditorialStudioShell` 与 `EditorialOverviewGrid` 全量切换为像素容器断点（`@[768px]/studio`、`@[1160px]/studio`、`@[520px]/main`、`@[960px]/main`），三栏侧栏轨宽改为上界锁定的 `clamp(px, rem, px)`，消除 `130%` 缩放下三栏主区被挤压跌破 40% 的问题。
- **全站 48 个 P0/P1/P2 视图流式宽屏与空态填充优化**：全面优化改稿影响、故事年表、故事线、市场雷达、资产库、导出中心、备份导出、设置中心、审查中心、技能库、书架、欢迎页、爽点仪表盘（含六维雷达明细）等 48 个视图，流式视图桌面 `widthRatio` 达 `94.1%–100.0%`、`0px` 水平溢出。
- **`ReportSection` 嵌套 Flex 支持**：为 `src/components/novel/report-page.tsx` 的 `ReportSection` 增加可选 `bodyClassName`，打通市场雷达等报表区块内部空态卡片的纵向居中撑满链路。

### Fixed

- **消除 CSS Containment Level 3 容器自查询死规则**：修复改稿影响、故事年表、故事线 3 个 P0 独立工作室同元素声明 `@container/studio` 与 `@[1360px]/studio:p-6` 导致的响应内边距失效问题。
- **恢复 4 个整页空态视图 `<h1>` 语义地标与异步 CTA 防重入**：为伏笔工作室、场景细纲、状态总账与状态总览 4 个整页空态补齐 `titleAs="h1"`，并将 `GraphEmptyStateView` 打开项目回调直传 `Promise` 纳入异步忙态守卫；同步清理 2 个冗余 `skillLibrary` i18n 键（中英精确 `7593 / 7593` 对齐）。

### Tests

- 新增 `src/components/ui/editorial-empty-state.spec.tsx`，扩展 `editorial-studio-shell.coverage.spec.tsx`、`report-page.spec.tsx`、`craft-panels.spec.tsx` 与 `e2e/ui-audit-walk.spec.ts`；全量覆盖率棘轮实测 statements `98.94%` / branches `96.51%` / functions `99.26%` / lines `99.33%`（四维均高于基线），Playwright `14/14`（18 视图 × 4 主题 WCAG AA 零违规）与独立视觉审查全部通过。

## [2.45.0] - 2026-12-13

> 主控总管家全域工具矩阵与运维桥接直调正式版（自 `v2.44.0` 起）：落地规划/世界/创作/角色/审改影响/运维六大工具域与后台作业中枢，主控可直调 `export_book`、项目生命周期、回收站恢复与受控 Antigravity 子智能体委派；所有新增模块覆盖率 99% 以上，全仓覆盖率棘轮零降阈并上抬。

### Added

- **主控总管家六大工具域**：新增 planning / world / creative / character / review impact / maintenance ops 工具域，统一分级权限（read / write / confirm）、预览优先与 Draft-first 约束，覆盖场景细纲、故事线、年表、伏笔看板、世界设定、正典事实、文风、标题、灵魂光环、反 AI 味规则、整书优化预检与草稿等。
- **运维桥接直调**：主控直调 `export_book`（沙箱导出到项目输出目录）、`project_create` / `project_open` / `project_switch`（硬确认）、`restore_trash_domain`（回收站域恢复）与 `delegate_antigravity_subagent`（默认关闭、逐次确认、仅调用未经改动的 `agy -p --sandbox`）。
- **后台作业中枢与作业条**：新增 job hub 与主控作业条，整书优化、快照扫描等长任务可查看进度、查询状态与取消。

### Changed

- `NovelConfig` 新增 `enableUserMcpTools`（默认关闭）与 Antigravity 子智能体开关的持久化归一；主控工具上限保持 `22` 并通过总管家注册表按需装配。

### Tests

- 为全部新增总管家模块补齐单元测试（每个新模块行覆盖率均达 `99%` 以上），全仓覆盖率棘轮抬升至 statements `98.94%` / branches `96.5%` / functions `99.27%` / lines `99.33%`。

## [2.44.0] - 2026-12-11

> 创作者工作台、世界引擎与可视化全面升级正式版（自 `v2.42.4` 累计 `148` 个提交；遵循 `RELEASING.md` 保留未产出公开资产的不可变 `v2.43.0` tag，合并交付 `v2.43.0` 全部内容及其后 `71` 个提交）：落地世界引擎六大面板、整书优化、NMem 风格知识图谱、伏笔/故事线/年表/细纲/改稿影响工作室、双向链接与书卷宣纸视觉体系，完成 10 波性能与工具调用攻坚及全栈 fail-closed 加固，零降阈通过远端 CI `13/13` 全绿门禁。

### Added

- **世界引擎与长篇工作室矩阵**：新增世界引擎六大设定面板（规则与起源、自然与地理、人文与社会、历史与事实、多世界与位面、世界总览）、修炼与状态总账、场景细纲、改稿影响分析、故事线轨道、故事年表及伏笔脉络工作台（支持时间链条与剧情树双形态可视化），并扩展书规时代约束校验 `severity` 与 `exemptContexts` 字段。
- **整书质量门优化与双向链接体系**：新增整书质量门优化引擎（支持旧书导入全书抛光修复与自定义分数门槛逐章返修编排，严格遵守 Draft-first 草稿门）；上线全站双向链接索引与三批 ECharts 创作数据可视化面板。
- **NMem 风格知识图谱工作室**：按 NMem 视觉与交互范式升级知识图谱工作台，支持多维筛选、聚焦探索、上下文快捷动作与可读性增强。
- **双栈零降阈覆盖率测试扩充**：新增 `42` 份 TS 确定性单元测试文件与 `110` 条跨平台 Rust 单元测试（覆盖 `fs_archive`、`fs_office`、`fs_transfer`、`backup_stage`、`project_migrate`、`sync_target_webdav`、`skill_bundle_installed` 与 `mcp_remote_sse`），在不降低任何覆盖率或性能基线的前提下稳定通过双平台棘轮门禁。

### Changed

- **汇总正式发布 `v2.43.0` 里程碑成果**：严格遵守 `RELEASING.md` 不移动或删除已推送 tag 的铁律，以 `v2.44.0` 向前合并交付未产出公开 Release 资产的 `v2.43.0` 全部 UI/UX 精修与安全/可靠性/无障碍成果。
- **书卷宣纸视觉与宽屏自适应打磨**：落地书卷宣纸视觉体系与 StoryForge 启发式长篇编辑布局，优化全站宽屏防拉伸、语义高对比度、多语言热更新覆盖并将跟进中心重构为作者可读白话视图。
- **十波性能与工具调用深度提速（`PERF-B1..B5` / `TOOL-B1..B5`）**：完成首屏分包瘦身、单语懒载、Rust 热路径快照缓存与分片锁、Canon/Vector 批写与后台压实、草稿 O(1) 直读、外部 MCP 连接池、本地 MCP 单往返状态桥与零化凭据，同时同步 `REFERENCE-KB-VIEW` 消费面快照至 `sha256:bf9fa519c5711b42`。

### Fixed

- **全栈 Fail-Closed 与质量门治理（`DEC-01..05` / `DEC-W2-01..05`）**：清零同步日志、备份恢复、沙箱路径、向量与设定库、6 维评审、采纳门、连续性/数值核查、MCP 远程默认写权限与 K-11 参考包安全隔离等 fail-closed 缺陷，将 `silent-catch` 棘轮基线净降 49 处收紧至 `328`，并闭环三轮独立复核发现项。
- **构建、Rust 1.100 与跨平台 CI 收口**：消除 Rolldown 生产分块循环依赖，修复项目身份 ENOENT 判定与 STD-004 子智能体工作区 `fs_scope` 守卫，清零 Rust 1.100 `clippy -D warnings` 告警、集成测试编译与向量性能回归，并修复主题选择器/快捷栏 WCAG AA 无障碍规范、Linux 符号链接断言及 `GraphView` 上下文菜单异步重载竞态，达成远端 `CI`（`48868286070`）`13/13` 全绿。

## [2.43.0] - 2026-12-10

> 全栈 UI/UX 精修与安全/性能/可靠性里程碑正式版（自 `v2.42.4` 累计 `70+` 个提交）：完整交付两轮 Odyssey UI 体验重塑（专注模式、四主题对比度、720p/390px 响应式适配、设置中心搜索与防抖串行落盘、命令面板全量索引、欢迎向导与 ACP 渐进式上手、WCAG AA 零违规无障碍加固）、全栈安全/可靠性/性能/可观测性治理及 Milkdown/IME 关键交互修复。

### Added

- **设置搜索、快捷键与命令面板全量索引**：新增设置中心即时搜索与 `Ctrl/⌘+,` 直达快捷键，基于 `useDebouncedPersist` 为小说高频设置项提供防抖串行落盘与卸载刷盘；命令面板新增全部设置分区与主题模式快捷切换入口。
- **可观测性与结构化诊断体系**：补齐 Rust `panic_guard` 崩溃守卫、结构化日志、前端有界环形日志缓冲（`logger-ring-buffer`）、MCP 审计日志、LLM 调用遥测与全局未捕获异常钩子，并对错误与导出路径统一执行敏感凭据脱敏。
- **异步事件退订与焦点隔离基础原语**：新增 `safeUnlisten` 异步清理辅助，消除组件卸载期间的 Tauri 事件监听竞态；统一 `useFocusTrap` 的 `Escape` 隔离回调并在高危确认门落地 WAI-ARIA 默认安全聚焦。

### Changed

- **专注模式、写作壳层与响应式体验重塑**：专注写作画布精简为单条顶部控制栏以最大化正文占比；统一四主题阴影层级、护眼模式、降动效与 WCAG 对比度令牌；修复 `1280×720` 弹窗裁切溢出与 `390px` 窄屏抽屉/侧栏操作换行；重排资产库卡片信息层级并收敛 Antigravity ACP 未连接态为渐进式披露。
- **首日上手与创作闭环打磨**：打通新建项目后的首日模型自动激活与欢迎向导基调衔接，增强文件编辑预览撤回与选区改写恢复体验，完善回收站工作区隔离、诊断中心可读时间戳与设定表吸顶布局。
- **核心链路性能与包体优化**：完成冷启动包体拆分、流式对话与 WikiLink 渲染优化、编辑器大文稿响应优化、目录树读取提速、设定库与图谱连续性检索加速及 SSE/Embedding 吞吐优化。

### Fixed

- **全栈安全纵深加固**：修复同步作用域隔离、WebDAV SSRF 校验、项目符号链接/Windows 目录联接逃逸、备份代理与导出凭据脱敏、CSP 与 Tauri Capabilities 权限收紧、Webview 外链拦截、Mermaid 样式作用域及 CLI 启动安全边界。
- **高危可靠性缺陷清零**：修复自动保存、快照恢复、备份导入、设定库事务、Wiki FTS、回收站、窗口关闭未保存守卫、摄取队列、主控台、文件同步与多章推进器等核心持久化及并发稳定性问题。
- **编辑器、IME 与无障碍缺陷修复**：修复 Milkdown `.hidden` 样式级联覆盖、命令面板 IME 组合输入穿透与 `@` 引用清框问题，补齐顶层视图 `<h1>` 语义地标与编辑区无障碍命名，并将确认门、模型选择器与账本非 ENOENT 失败面单测及 Rust 格式化与体积棘轮全部收敛至全绿。

## [2.42.4] - 2026-12-09

> Windows 签名构建与发布收口正式版：汇总交付均未产生公开资产的 `v2.42.0`、`v2.42.1`、`v2.42.2` 与 `v2.42.3`（其中 `v2.42.3` 已实现 `CI` 与 `Release CI Gate` 双 `18/18` 全绿，保留既有不可变 tag），修复 `.github/workflows/build.yml` 签名构建作业 `Check release cadence` 步骤缺失 `GH_TOKEN` 环境变量的问题，完整面向用户发布自 `v2.41.0` 以来累计 31 波全栈质量治理与跨平台加固成果。

### Changed

- **汇总正式发布 `v2.42.0`–`v2.42.3` 全栈质量治理与跨平台加固成果**：严格遵守 `RELEASING.md` 不移动或删除已推送 tag 的铁律，以 `v2.42.4` 向前修复合并交付 `v2.42.0`（31 波全栈质量治理、第 10 轮盲审 10/10 维度双精度 `>= 9.0`）、`v2.42.1`（`serde_json 1.0.157` 安全修复、POSIX `process_tree` 与无头 `test-vault-stub`）、`v2.42.2`（SSRF 前置、真实 PDFium、性能容差、桌面烟测 `<main>` 与 V8 串行分片）及 `v2.42.3`（Linux ELF Rust 独立覆盖率基线与 7 项独立 TS 单测，达成 `18/18` 门禁全绿）全部内容。

### Fixed

- **修复签名构建作业 `Check release cadence` 步骤缺失 `GH_TOKEN`**：`.github/workflows/build.yml` 的 `build` 作业（`contents: read` 最小权限）为 `Check release cadence` 步骤显式注入 `env.GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`（不接触 `Build signed Tauri app` 签名步骤），并在 `scripts/ci-updater-artifacts.spec.mjs` 增加静态工作流回归断言，杜绝 `gh api` 鉴权缺失阻断签名构建。

## [2.42.3] - 2026-12-09

> 发布门禁 18/18 全绿收口正式版：汇总交付因 `Release CI Gate` 阻断未产生公开资产的 `v2.42.0`、`v2.42.1` 与 `v2.42.2`（保留既有不可变 tag），在不削弱任何基线阈值的前提下清零最后 2 项跨平台/单仓覆盖率基线环境差异，将自 `v2.41.0` 以来累计 31 波全栈质量治理与跨平台加固成果完整发布至用户。

### Changed

- **汇总正式发布 `v2.42.0` + `v2.42.1` + `v2.42.2` 完整质量治理与跨平台加固成果**：严格遵守 `RELEASING.md` 不移动或删除已推送 tag 的铁律，以 `v2.42.3` 向前修复合并交付 `v2.42.0`（31 波全栈质量治理、第 10 轮盲审 10/10 维度双精度 `>= 9.0`）、`v2.42.1`（`serde_json 1.0.157` 安全升级、POSIX `process_tree` 与无头 `test-vault-stub`）及 `v2.42.2`（SSRF 前置校验、`rust-coverage` 真实 PDFium、`rust-perf-gate` CI 容差、桌面烟测 `<main>` 对齐与 V8 串行分片）全部内容。

### Fixed

- **建立 Linux ELF Rust 覆盖率独立防退化基线（不削弱 Windows 基线）**：基于 `ubuntu-22.04` 真实 `cargo llvm-cov` 产物新增 `scripts/rust-coverage-baseline-linux.json`（`85.62% lines / 75.47% functions / 85.48% regions`，`bootstrap: false`），保持既有 Windows MSVC 基线 `scripts/rust-coverage-baseline.json`（`86.98% / 75.90% / 87.99%`）原样不变；`.github/workflows/checks.yml` 的 `rust-coverage` 作业切换至 Linux 基线并由 `scripts/check-rust-coverage.spec.mjs` 同步守卫双平台防回退棘轮。
- **零降阈补齐 7 项独立 TS 单测消除单仓 CI `-0.02%` 覆盖率缺口**：针对 GitHub 单仓检出缺少同级 `../reference` 与 `../corpus` 导致 21 项 hub 专属用例跳过的客观差额，保持 `scripts/coverage-baseline.json`（`98.68% / 96.15% / 98.93% / 99.08%`）丝毫不降，新增 `src/components/graph/graph-insights-panel.spec.tsx` 并扩充 `workflow-mode.spec.ts`、`subplot-board.spec.ts`、`remote.spec.ts`、`module-heatmap-view.spec.tsx`、`nav-items.spec.ts` 与 `main-control-view.spec.tsx` 共 7 组确定性单测，使单仓 CI 全量测试稳定越过基线。

## [2.42.2] - 2026-12-09

> 发布门禁全绿收口正式版：汇总交付因 `Release CI Gate` 阻断未产生公开资产的 `v2.42.0` 与 `v2.42.1`（保留既有不可变 tag），清零其余 5 项跨平台 Rust/覆盖率/性能/桌面冒烟 CI 阻断，使自 `v2.41.0` 以来累计 31 波全栈质量治理与跨平台加固成果完整面向用户发布。

### Changed

- **汇总正式发布 `v2.42.0` + `v2.42.1` 全栈质量治理与跨平台安全加固交付**：严格遵守 `RELEASING.md` 不移动或删除已推送 tag 的铁律，以 `v2.42.2` 向前修复合并交付 `v2.42.0`（31 波全栈质量治理、第 10 轮盲审 10/10 维度双精度 `>= 9.0`）与 `v2.42.1`（`serde_json 1.0.157` 安全升级、POSIX `process_tree` 与 `test-vault-stub`）全部内容。

### Fixed

- **加固远程 MCP SSRF 前置校验与跨平台备份测试对齐**：
  - `src-tauri/src/mcp_remote_http.rs` 在 `send_plan_outcome` 中将 `validate_remote_endpoint_with_policy` 提前至 `read_vault_token` 之前，既避免向 SSRF 拦截地址提前拉取系统凭据库（纵深防御），也消除无头 Ubuntu runner 上 `send_plan_blocks_ssrf_targets_by_default` 的 OS Keyring 访问错误。
  - `src-tauri/src/commands/backup.rs` 保留 `fs_scope.rs` 对 POSIX `ENOTDIR` 的 `STD-006` fail-closed 安全不变量，在非 Windows 平台的 `extract_dir_from_zip_filesystem_and_deflate_error_paths` 用例中显式兼容 `FS_SCOPE_DENIED`。
- **修复 `rust-coverage` 真实 PDFium 运行时与 `rust-perf-gate` CI 虚拟机容差**：`.github/workflows/checks.yml` 的 `rust-coverage` 作业改为下载真实 `pdfium-linux-x64.tgz`（与 `ci.yml` 对齐，清零 5 项 `pdf_export` 动态库加载失败）；将 `rust-perf-gate` 仅限 2-vCPU CI 环境的 `PERF_GATE_MULTIPLIER` 由 `1.5` 调整至 `2.5`（本地 `scripts/perf-gate-baseline.json` 保持严格不变）。
- **对齐 Windows 桌面烟测 `<main>` 语义化容器与消除 `coverage-gate` V8 插桩超时**：
  - `scripts/tauri-desktop-smoke.mjs` 将 4 处主内容区选择器由旧 `div.min-w-0.flex-1` 更新为 W31 无障碍升级后的 `main.min-w-0.flex-1`，消除 DESKTOP-E2E-12 视图遍历超时。
  - 将全仓 AST 扫描型 `scripts/check-silent-catch.spec.mjs` 与子进程密集型 `scripts/eval-gov-gate.spec.mjs` 纳入 `scripts/run-coverage.mjs` 的 `SERIAL_SCAN_SPECS` 串行分片，并为重型全仓扫描用例补充充裕显式超时预算。

## [2.42.1] - 2026-12-09

> 跨平台发布门禁收口与安全补丁正式版：汇总交付因 `Release CI Gate` 阻断未产生公开资产的 `v2.42.0`（保留既有不可变 `v2.42.0` tag），并一次性清零 6 类安全漏洞、跨平台 Rust CI、无头集成测试与 Windows 桌面冒烟缺陷，使 `v2.42.0` 全栈 31 波质量治理成果正式面向用户发布。

### Changed

- **汇总发布 `v2.42.0` 全栈 31 波质量治理交付**：因 `v2.42.0` 在 `Release CI Gate` 阶段被跨平台 CI 与新近 `serde_json` 安全公告阻断而未产出 GitHub Release 资产（严格遵守 `RELEASING.md` 不移动或删除已推送 tag），其自 `v2.41.0` 以来累计 96 个提交的 31 波全栈质量治理（安全与凭据库加固、巨型模块拆解、MCP `2025-06-18`、检索治理与性能门控、i18n/WCAG 无障碍、TS/Rust 双栈覆盖率跃升及第 10 轮盲审 10/10 维度双精度 `>= 9.0`）随 `v2.42.1` 正式发布。

### Fixed

- **升级 `serde_json` 至 `1.0.157` 清零 Rust 安全公告**：消除 `serde_json 1.0.149` 命中的 `RUSTSEC-2026-0649`、`RUSTSEC-2026-0650`、`RUSTSEC-2026-0659` 三项安全通告，通过 `cargo audit`。
- **修复 Unix/macOS 跨平台 Rust CI 与进程组终止缺陷**：
  - `process_tree.rs`（`#[cfg(unix)]`）改用直接 POSIX `kill`/`getpgid` 替代 `Command::new("kill")`（规避 Ubuntu `procps` 缺 `--` 时的 `getopt` 解析缺陷导致误杀 CI runner），并在 `cursor_cli.rs` / `mcp_stdio.rs` 测试子进程补齐 `configure_isolated_process_group`。
  - `agent_gate_policy.rs` 在父路径为普通文件时兼容 Unix `ErrorKind::NotADirectory`（`ENOTDIR`），保持 macOS canonical symlink 防护同时对齐 Windows 报错语义；`vectorstore_ann.rs` 将 Windows UNC 断言收归 `#[cfg(windows)]` 并补齐跨平台 POSIX 词法断言。
  - 修复 Linux `cargo clippy --all-targets -- -D warnings` 下 3 处被 `#[cfg(windows)]` 掩盖的未使用导入（`agent_gate_policy.rs`、`file_sync.rs`、`fs.rs`）。
- **新增仅测试期 `test-vault-stub` feature 解决无头 Linux CI 集成测试阻塞**：在无 D-Bus Secret Service 的 Ubuntu runner 上为 `tests/perf_canon_fts_regression.rs` 与 `tests/sec_path_ssrf.rs` 复用 `MemoryVault` 使 `app_lock` 走真实 `NotConfigured` 路径；生产发布构建（`cargo build --release`）绝不启用此 feature，`app_lock` 保持 fail-closed。
- **对齐 Windows 桌面烟测与 Vitest 超时基线**：更新 `scripts/tauri-desktop-smoke.mjs` 校验严格 opt-in 遥测默认值（`aria-checked="false"`）及完整 `false -> true -> false` 落盘与重入往返；为 `scripts/eval-gov-gate.spec.mjs` 4 处 `spawnSync` 密集用例配置显式 `60s` 超时以消除 `coverage-gate` V8 插桩超时。

## [2.42.0] - 2026-12-09

> 全栈 31 波质量治理里程碑正式版（自 `v2.41.0` 累计 `96` 个提交）：涵盖安全与凭据库加固、核心巨型模块拆解与依赖边界清零、MCP `2025-06-18` 协议互通、检索治理与性能基线门控、i18n / WCAG 无障碍深化、TS/Rust 双栈覆盖率跃升及全仓 158 个 Rust 文件跨平台 `clippy -D warnings` 风险清零；经第 10 轮盲审蚁群评估（`run-077`），全部 `10` 项校准共识维度在 `1dp`（`ROUND_HALF_UP`）与严格未舍入 `4dp` 口径下均 `>= 9.0`（最低 `9.0200`，算术均分 `9.2165`，加权总分 `9.2208`）。

### Added

- **MCP `2025-06-18` 互通增强、单服务覆写与旧版 SSE 兼容（Wave 12 / 16 / 20）**：补齐远程 MCP runtime 与 endpoint/transport 透传闭环、JSON-RPC notification 路由、动态工具合并、stderr 环形缓冲、SSE 流式解析、单服务配置覆写与 `AbortSignal` 取消支持；注册 Tauri IPC 命令由 `170` 增至 **`179`**（含 `vault_status`、`get_device_key_material_v2_cmd` 等，`0` 死命令）。
- **无障碍确认弹层与前后端非 mock 性能门控（Wave 1 / 19）**：以带焦点陷阱的确认弹层替代原生确认框并接入一致性守卫；新增 `scripts/bench-perf-node.mjs`（含 `maxHeapDeltaMb` 堆门槛）与 Rust `perf_canon_fts_regression` 基准门控及 `scripts/perf-gate-baseline.json`。
- **工程治理与静态防回归门禁体系（Wave 1 / 13 / 17 / 23 / 31）**：新增 TS/Rust 双栈覆盖率只升不降棘轮、`v8 ignore` 棘轮、AST 级 `check-silent-catch.mjs`、`check-panic-guard.mjs`（含前置早退/锁校验 `inspectPreGuardPrefix`）与 `check-stream-chat-facade.mjs`，并将 `scripts/` 与 `eval-harness/` 纳入 ESLint 检查。

### Changed

- **架构分层与超级 Barrel 拆解（Wave 1–21）**：将 `1,809L` `src/lib/novel/index.ts` 超级 barrel 拆分为 `14` 个领域子入口并建立 `NovelHostPorts` 端口反转，消除 `novel` 对 `stores` 的逆向依赖并将边界白名单清零（`boundaries 18/18`）；同步拆分 `mcp_stdio`、`export`、`fs`、`state-bridge` 与 `context-inspection` 至 `1,200L` 以内。
- **核心大文件模块化拆分与体积收敛（Phase B Steps B1–B3）**：
  - 拆分 `src/lib/novel/novel-session-status.ts`（`3,027L -> 1,099L`）为 `novel-session-status-{types,chase-debt,validation,external,lifecycle-helpers}.ts`，保持 `.novel/status.json` 单一写入口与 `acceptDeepChapterDraftWithinLock` / `markExternalDraftAcceptedInStatus` 行数 `<= 150L`。
  - 拆分 `src-tauri/src/commands/antigravity_acp.rs`（`3,936L -> 562L` 生产代码）为 `antigravity_acp_{types,sanitize,protocol,demux,session}.rs`，5 个超长函数全部收敛至 `<= 118L`。
  - 拆分 `src-tauri/src/commands/sync_target.rs`（`3,098L -> 1,139L` 生产代码，不含 `#[cfg(test)]`）为 `sync_target_{webdav,github,local,config}.rs`，并将 `pull_verified`（`231L`）拆分为 `stage_verified_pull_blocks` / `prepare_pull_commit_dir` / `record_pull_commit_outcome` / `commit_refused_pull` / `commit_pull_decision`（保持远端快照/冲突 manifest 单写者静态路径可追踪性与零 `file_sync` 引用不变量）；同步拆分 `writer_plugin_templates.rs` 并收敛 `writer_plugin.rs`（`830L`）、`file_sync.rs`（`1,147L`，纯路径/JSON 辅助迁入 `file_sync_watch.rs`）、`antigravity_subagent.rs`（`1,176L`）。
  - 严格单调收紧 `scripts/size-ratchet-baseline.json`（`38 文件 / 315 函数 -> 28 文件 / 297 函数`，消除全部 `> 2,500L` 超大文件），并同步 `CLAUDE.md` 文件锚点表与模块化索引。
- **质量治理与多波次模块化/覆盖率/性能门禁收口（Wave 22–31）**：
  - **体积与 `v8 ignore` 棘轮压降（W24 / W27 / W29 / W30）**：全仓 `> 1200L` 超限文件清零（`files: 0`）；`> 150L` 超限函数由 `212` 连续压降至 `177`（W24）、`140`（W27）、`122`（W29，最大 `683L -> 541L`）与 **`117`**（W30，清零全部 5 个 `>= 500L` 巨函数 `PresetRow` / `ChapterToolbarHeader` / `DirectorView` / `EmbeddingSection` / `StoryDraftView`，最大函数 **`541L -> 482L`**）；`v8 ignore` 指令由 `741` 压降至 `647`（W24）、`553`（W27）、`551`（W29）与 **`498`**（W30，`253` 文件，累计净减 `243`，且 Wave 30–31 零新增 `!` 非空断言）。
  - **TS 与 Rust 覆盖率基线跃升（W22 / W25 / W28 / W30 / W31）**：
    - TS 覆盖率（不降低 `vite.config.ts` `99.9/97/99.5/99.9` 目标阈值）：W25 新增 30 份测试将基线收紧至 `97.59% / 93.06% / 98.36% / 98.34%`；W28 新增 36 份并扩充 7 份 `*.coverage.spec.ts(x)`（零生产行为改动、零新增 `v8 ignore`）收紧至 `S=98.27% (104838/106673) / B=94.76% (78296/82623, 较 W27 +1382 分支) / F=98.82% (21735/21994) / L=98.83% (92384/93473)`（单文件最大未覆盖分支 `27B`）；W30 再新增 `56` 份并扩充 `7` 份 `*.coverage.spec.ts(x)`（零新增 `v8 ignore`）将基线收紧至 `S=98.68% (105977/107392) / B=96.15% (79312/82487, 较 W28 +1.39pp，未覆盖分支净减 1152B) / F=98.92% (21989/22227) / L=99.08% (93047/93909)`（单文件最大未覆盖分支降至 `20B`）；W31 补齐 `agent-consumer.spec.ts` 分支用例并将 `scripts/coverage-baseline.json` 单调收紧至 **`S=98.68% (106003/107411) / B=96.15% (79325/82494, 4dp 96.1585%, 未覆盖分支再减 6B 至 3169B) / F=98.93% (21998/22235, +0.01pp) / L=99.08% (93071/93926)`**（`module-atlas.generated.json` 边数 `6445 -> 6443`、`0` unwired）。
    - Rust LLVM 覆盖率：W22 退出 bootstrap 建立实测基线（`83.49% L / 71.01% F / 84.77% R`，CI 启用 `--fail-on-bootstrap`）；W28 为 9 个低覆盖命令模块补充 `35` 条离线 `#[cfg(test)]` 单测收紧至 `L=85.50% / F=73.57% / R=86.61%`（`141` 文件）；W30 为 12 个命令模块末尾追加 `#[cfg(test)] mod w30_coverage_tests`（`+4,643/-0` 行，零生产改动，`+43` 条离线单测，`1211 passed / 0 failed / 13 ignored`）收紧至 `L=86.95% (85023/97788) / F=75.86% (6901/9097, 较 W28 +2.29pp / 较 W22 +4.85pp) / R=87.96% (136286/154940)`；W31 补齐跨平台与可靠性单测（`1214 passed / 0 failed / 13 ignored`）并将 `scripts/rust-coverage-baseline.json` 单调收紧至 **`L=86.98% (85220/97981, +0.03pp) / F=75.90% (6922/9120, +0.04pp) / R=87.99% (136639/155291, +0.03pp)`**（`144` 个 LLVM 可执行文件，较 W28 `141` 文件 `+3`：含 W29 拆出的 `file_sync_store.rs`、`mcp_stdio_validate.rs` 与 `antigravity_subagent_path.rs`；另 `canon/commands_types.rs` 为纯 `serde` DTO、含 `0` 可执行行，不计入 LLVM 文件表）。
  - **检索治理、性能堆门槛与 i18n / WCAG 无障碍加固（W22 / W23 / W24 / W26 / W29 / W30 / W31）**：打通跨题材过滤、`craft` 规则注入、POV 解析与 hapax-bigram (`corpusDf < 2`) PRF（`eval:gov:gate` `110/110`，`canon_violation_rate=0`）；在 `bench-perf-node.mjs` 强制 `maxHeapDeltaMb` 门控与可选 `gc()` 预清理并收紧 Node/Rust 性能基线；持续迁移 UI 硬编码 CJK 至 i18n（`ANCHOR_FILES` 由 `52` 扩至 `72`（W29）、`92`（W30）与 **`93`**（W31，`ConfirmGateDialog` 晋升锚点），`MAX_CJK_COMPONENT_FILES` 由 `184` 收紧至 `164`（W29）与 **`144`**（W30–W31），`zh/en.json` **`6005/6005`** 键与插值完全对齐）；升级 `ui-audit-walk.spec.ts` 至 4 主题 Axe 审计并修复 `.deep-blue` / `.eye-care` 与 `ConfirmGateDialog` 对比度；W30–W31 新增并扩展 `e2e/en-locale-integrity.spec.ts` 至全部 `18` 个侧栏视图与 `11` 个锚定 `<main>` CJK 零泄漏断言、移除 `waitForTimeout`、在 `gate-host`/`settings-ux-walk`/`ui-audit-walk` 接入 `getModerateAxeSummary`（全部 `0` moderate，Playwright 全量 **`97 passed`**），修复 `feedback-section`/`webhook-section`/`book-analysis-result-viewer` WAI-ARIA 语义并移除 `SIX_REVIEW_DIMENSIONS` 间接 CJK 泄漏。
  - **文档与台账同步（W22 / W26 / W28 / W30 / W31）**：同步 `CLAUDE.md`（补齐 `AcceptDraftIngestStatus` 7 态枚举与 19 个 W29 拆分生产文件索引）、`docs/p0/gov-seed/README.md`、`docs-site/src/content/docs/features/settings.md`、`docs/history/execution-view-log.md`（并补充 v2.41.0 历史 `170` 命令与当前 `179/179` 演进口径说明）与 `docs/unreachable-branch-ledger.md`（移除无效 `noUncheckedIndexedAccess` 声明并同步 144 个 Rust LLVM 文件台账）。

### Fixed

- **安全基线、凭据库与隐私防线全面加固（Wave 1–14）**：API Key 迁入 OS 凭据库并脱敏备份，落地 `enc::v2::` 密钥派生与显式 opt-in 遥测（加固 `analytics-worker` 鉴权与隐私）；强化 CSP、HTTP 重定向 SSRF 防护、Windows `mcp_config` ACL、持久化 `AppLock` fail-closed 限流、提示注入全规则审计、战役并发仲裁、写工具确认门禁及 Unix 进程树隔离。
- **检索、流式主链与异步稳定性修复（Wave 1–18）**：消除 `ContextPack` 双检索并补齐 `referencePackPath` 透传、wiki FTS 删写同步与启动对账、LanceDB 扫描分页与信任过滤；统一 `streamChatManaged` 门面与流式 failover 回归单测，支持 LLM 并发槽 abort 与幂等释放，并将 `file_sync` 与对账队列异步非阻塞化。
- **修复 `reference_pack.rs` 测试临时目录并发碰撞**：`temp_pack_path` 引入 `uuid::Uuid::new_v4().simple()` 后缀避免同进程并发竞争。
- **静默异常捕获治理与防幽灵锚点加固（W23 / W26 / W27 / W28 / W29 / W30）**：引入 AST 级 `check-silent-catch.mjs` 棘轮（接入 `consistency #23`）及 `unusedBoundCatch = 0` 全仓强制门禁，将全仓静默捕获由 `1027` 连续收敛至 `805`（W28）、`463`（W29，`157` 锚点）与 **`378`**（W30，`240` 文件：`silentPromiseCatch=97 / emptyTryCatch=79 / bareTryCatchFallback=202`），零容忍锚点扩编至 **`179`** 个（全部在盘、启用 `runSilentCatchCheck` 及 `--write-baseline` 双重防幽灵校验）；同步修复 `book-analysis-sidebar-panel.tsx` 渲染期 `loadBooksRef` 写入及 W30 本地化排查发现的 `review-view*` 插值缺参 / `feedback-section.tsx` `isErrorStatus` 布尔判断缺陷。
- **清零全仓 `react-hooks/exhaustive-deps` 豁免（W25 / W26）**：移除残余全部 9 处（W25 `6` 处 + W26 `3` 处）`eslint-disable` 注释，保持无过期闭包与无渲染循环。
- **统一检索 POV 屏蔽、Rust `panic_guard` 与连接缓存上限（W26）**：在 `searchRelevantContentUnified` 接入 `filterCanonHitsWithPovMask`（保持 `dualKbRoutingEnabled: false` 默认值）；将 `sync_target.rs` 全部 `9/9` 异步命令的前置锁/路径校验纳入 `panic_guard::run_guarded_async`（`179/179` 全覆盖）；为 `vectorstore_ann::DB_CONN_CACHE` 增设 `MAX_DB_CONN_CACHE_ENTRIES=32` 的 `AtomicU64` LRU 淘汰；修复 `zh.json` `bindAndAdd` 双空格与 `bookAnalysis.viewer.aliasSeparator` 本地化分隔符（W27）。
- **Wave 31 Rust 跨平台 CI 告警清零、运行时可靠性加固与静态门禁升级**：消除全仓（158 个 `.rs` 文件，含 `build.rs`）**15 处**仅在 `#[cfg(windows)]` 生效的潜在 Linux `cargo clippy --all-targets -- -D warnings` 告警（8 处 W30 测试 `let mut tmp` + `#[cfg(unix)]` 符号链接对称测试，以及 `fs_atomic_batch.rs`/`skill_bundle.rs`/`antigravity_subagent.rs`/`pipeline_export_round1.rs`/`antigravity_acp.rs` 7 处隐藏告警）；修复 `file_sync_watch.rs` `"qm/media/"` 小写匹配与原子 `write_json` 落盘、`sync_scheduler.rs` 释放 `MutexGuard` 后 `spawn_blocking` 异步读盘、`vectorstore.rs` 与 `canon/commands_core.rs` 吞错改 `log::warn!`、`ProjectSearchCache` 单条目 LRU 淘汰、`backup.rs` 分阶段原子导出与落盘恢复后先于 `restore_app_state_via_store` 执行 `invalidate_project`、`writer_plugin_sync_project` 锁对称校验与 `vault_status` 接入 `run_guarded_async`，并为 `phase1c_maintenance.rs` 补充显式 `#[ignore = "..."]` 理由；同步清除 `review-center-sidebar-panel.tsx` 运行态 `SIX_REVIEW_DIMENSIONS` 残余硬编码中文；将 3 处 React 渲染期 ref 写入迁入 `useEffect`、修复 `story-draft-view.tsx` 空捕获与未取消异步（静默捕获收紧至 **`377`**，`239` 文件）、移除 `deep-chapter-generation.ts` 4 处空导入并统一 `agent-consumer`/`canon-graph-client` 至 `logger.warn`；升级 `scripts/check-panic-guard.mjs` 静态拦截前置早退/锁校验并新增 5 组 `scripts/check-panic-guard.spec.mjs` 回归单测。

## [2.41.0] - 2026-12-05

> 里程碑合流与全链收口正式版：汇总装载未独立发版的 `v2.40.0`（Hybrid A+B 检索架构与 Rust `wiki_fts`）以及其后 `52` 项核心交付——涵盖 Wave 2–5（`MOD-01..20`）、`feat/storyforge-surpass-20261203` 与 `feat/benchmark-surpass-20261203` 超越合流、`GAP-01..07` 可靠性门禁、参考知识库指纹 `sha256:a99de1f6cbb29183` 校准对齐、第三方合规与 Rust/NPM 高危漏洞清零。

### Added

- **Wave 2–5 写作连续性、记忆图谱、可视化画布与清洗分词体系（`MOD-01..20`）**：引入 `@xyflow/react` 可视化画布、真双时态 Canon 查询过滤、场景边界切分、SIMD 文本分块（`text_chunk_simd.rs`）、清洗分词与 Schema/RuleStack/CAS 检查体系，新增 5 题材知识包拓展并建立 GPL-3.0 上游溯源台账。
- **StoryForge 与 Benchmark 超越分支合流（`SPEC-4` / `Track A` / `Track B` / `D3–D4`）**：闭环 `SPEC-4` 原语生产接线、`evidenceSpan` 持久化与污点锁安全；新增 `Track A` 模型网关韧性、盲续写训练晋升与并发脱敏诊断；新增 `Track B` `SKILL.md` 打包、`pdf_subset.rs` TTF/OTF 字体子集化、双源 OTA 与溯源审计；补齐 D4 续写训练与规则审阅 UI、Ollama keepalive 冷却、D3 重叠并发开关与严格模式审稿 Schema 契约。
- **GAP-01/02/03/05/06/07 可靠性与完本质量门禁**：落地声纹基线检查、Stage6 润色守卫、Track C-Cont 连续性评测、JSONL 有界轮转与 `GAP-06` 完本 fail-closed 确认门禁。

### Changed

- **汇总发布 `v2.40.0` Hybrid A+B 混合检索架构**：因 `v2.40.0` 在 `Release CI Gate` 阶段受 E2E 与审计门阻断未形成公开 Release（保留既有 `v2.40.0` tag），其只读 SQLite FTS5 参考包检索、Rust `wiki_fts`、`LanceDB` Float16 × 1024 / Canon RRF 混合召回及主控 `22` 项只读工具一并随 `v2.41.0` 正式面向用户发布。
- **参考知识库视图指纹与评测快照同步至 `sha256:a99de1f6cbb29183`**：完成 `reference/` 全量 220 仓编目收口（分流 7 个画布参考仓），对齐校准后的 102 篇写作参考面与 `N=361` 内部评测集，补全 `avoid-ai-writing` MIT `LICENSE`/`NOTICE.md` 归属及 9 个核心模块洁净室声明注释，并将 `tauri-commands-reference.md` 恢复为完整 `170` 注册命令 / `0` 死命令。

### Fixed

- **安全防线、依赖漏洞与发布 CI 门禁清零**：加固 Canon 绝对路径与 LanceDB 路径防线、rerank 迁移原子性及配置脱敏；升级 `dompurify` 至 `3.5.1`、`i18next` 至 `26.7.2`、`calamine` 至 `0.39.0`（修复 `RUSTSEC-2026-0628`）与 `rusqlite` 至 `0.43.0` / `libsqlite3-sys 0.40.0`（修复 `RUSTSEC-2026-0459`）；修复 `e2e/tauri-mock.ts` 反引号语法错、`e2e/writing-flow.spec.ts` 精确按钮选择器、14 个 `.rs` 文件 `rustfmt` 格式、4 处 Rust 1.100 Clippy 告警及 `canon/store.rs` 体积棘轮回归。

## [2.40.0] - 2026-12-03

> Hybrid A+B 跨系统知识架构与 QMAI 本地检索瘦身全量交付（Phase 1A–2B / G1–G5）：落地零 Docker 离线 SQLite FTS5 参考包通道与 146k 古籍纯 BM25 索引加速、对齐 `QM/` 与 `/wiki/` 路径边界并迁移本地全文检索至 Rust SQLite FTS5、完成 LanceDB `Float16 x 1024` + `IvfPq Cosine` 与 Canon RRF 瘦身重建、接入 MainControl 3 个参考检索只读工具及 `stdio` C6+K-11 审计守卫，并同步参考知识库视图指纹至 `sha256:49deed8fefa40953`。

### Added

- **离线参考包 SQLite FTS5 只读通道与两阶段 Top-K 加速（Phase 1A / 2B）**：新增 `src-tauri/src/commands/reference_pack.rs`（`fs_scope` / symlink / K-11 禁入 `tech` / FTS5 词法转义）与 `src/lib/novel/reference-pack-reader.ts` 接入 `retrieveDualTrack`；上线 `WITH top_fts AS MATERIALIZED` 两阶段精确 Top-K CTE 与稀疏 `collection` 无损全表回退，经 103,135 篇 WeKnora 参考包（`768.98 MiB`）与 146,126 篇古籍纯 BM25 包（`2.800 GiB`）实盘基准验证零 `tech` 泄漏与低延迟检索。
- **Rust 原生 `wiki_fts` 全文检索与路径边界模块（Phase 1B）**：新增 `src-tauri/src/commands/wiki_paths.rs` 与 `wiki_fts.rs`（5 条 `wiki_fts_*` IPC 命令）及前端 `wiki-fts-native.ts`（含降级回退）；统一将 `VECTOR_WIKI_DIRS`（纳入 `outlines` 等 14 类目录）与 `isAuthoritativeGenerationPath` 对齐 `QM/` 与 `/wiki/` 双目录边界。
- **主控 Agent 参考检索只读工具与 `stdio` 安全审计守卫（Phase 2A）**：新增 `main-control-reference-tools.ts` 3 个只读工具（`MAIN_CONTROL_TOOLS = 22`）及 WeKnora MCP 桥接支持，并在 `stdio-audit-guard.ts` 与 `json-rpc.ts` 落地 C6+K-11 多块结构化 JSON 出口审计、串行互斥锁与 `90_000ms` 请求超时。

### Changed

- **LanceDB `Float16` 瘦身与 Canon FTS / 向量联合召回（Phase 1C）**：实施跨 Section 短块合并、`memory/*` 与 tracker 过滤、1024 维 Matryoshka、`vectorstore_ann` `Float16 x 1024` + `IvfPq Cosine` 及连接/表缓存；回填 Canon `fts_text` 零空值并接入 `canon_vectors` RRF 召回，将实盘 `wiki_chunks_v2.lance` 体积压降至 `10.41 MiB`。
- **参考知识库视图指纹与评测快照同步**：对齐 `reference/REFERENCE-KB-VIEW.json` 至 `sha256:49deed8fefa40953`（四写作面 `corpus=5 / craft=12 / lexicon=53 / world_ref=32`，`entryCount=102`），同步 `kb-routing-view.generated.json`、`internal-eval-set.generated.json`（`N=361`）及策展债务与通道 B 归因单测。

### Fixed

- **修复 `RealMcpConnector.call` 静态导入拉起 `@/lib/novel` barrel 回归**：在 `src/lib/mcp/real-connector.ts` 将 `./stdio-audit-guard` 改为在 `extractMcpText(result)` 之后懒加载，彻底消除无关前端测试套件触发重型 barrel 图的循环依赖与初始化回归，并补正 `kb-routing-view.spec.ts` 条均体积预算的真实投影分母口径。

## [2.39.0] - 2026-12-02

> G2–G5 全链路交付正式版：补齐主控 Agent 写作闭环、文学质量契约与前置事实拦截、默认 6 核心视图体验减法、可维护性体积棘轮与模块拆分，以及 `backup` / `STD-004` 安全作用域深化收口。

### Added

- **主控 Agent 闭环三工具与段摘要上下文（G2）**：新增 `workflow_settle_arc`、`draft_record_review`（严限 callerProfile，保持 `Draft-first` 人工拍板边界）与带确认门及路径沙箱的 `export_book`；在 `buildContextPack` 与 `getAllDataSources` 中注入防未来卷剧透的段摘要上下文，并接入 3 章以上 `stub-LLM` E2E 测试（`npm run test:e2e:stub-llm`）。
- **大纲契约、前置事实拦截与多评分器校准框架（G4）**：大纲与章节 Brief 结构化加入并校验 `conflict` / `hook` / `thrillBeat` / `payoff` 契约并注入提示词；P0 事实矛盾前置拦截并进入返修环；新增离线 `multi-scorer` 校准框架与人工真值评测模板，以及爽感（`thrill`）与节奏（`pacing`）专项返修策略。
- **第 18 项一致性门控 `maintainability/size-ratchet`（G5）**：为超限文件与长函数设立只降不升基线约束，纳入 `npm run consistency` 18/18 与 `verify:fast` 门禁。

### Changed

- **默认 6 核心视图「作家模式」与命令面板联动（G5）**：默认隐藏非高频维护视图，通过 `localStorage` 与自定义事件在 `IconSidebar` 和 `CommandPalette` 之间持久同步切换「作家模式 / 高级模式」（无 React state updater 副作用），保留命令面板对全部视图与章节的直达导航。
- **Rust 与前端超长模块结构拆分（G5）**：将 `src-tauri/src/mcp_server/tools` 按领域子模块拆分，并将 `antigravity-acp-view`、`preview-panel`、`main-control-view` 三大巨型前端视图组件均拆解至 `1200` 行以内，保持交互行为与可访问性属性（`role="region"`、`aria-controls`）完整。
- **知识库视图快照与 CI 发布工作流对齐（G3 / 发布链路）**：同步 `reference` 知识库指纹至 `sha256:f5f40f2122e34edf` 并更新评测集快照（`N=343`），同步 Hub 文档版本生成器 `sync-doc-versions.mjs`；修复 `build.yml` `stage-release-draft` 分页拉取与失败回退逻辑及跨平台 CI 兼容性。

### Fixed

- **`STD-004` IPC 收敛、`.git` 写入封锁与备份恢复安全加固（G5）**：统一在 `fs_scope::assert_path` 中拦截 `.git` 子路径写入并将 `STD-004` 历史 IPC 模块纳入受控作用域；在 `commands/backup.rs` 新增 `resolve_safe_zip_dest`、`collect_restore_targets` 与 `validate_restore_target_path`，确保解压 `.git`/越权条目零落盘且 `Full`/`Selective` 导入在写 `app-state.json` 或任何项目目录前完成全目标预校验。

## [2.38.1] - 2026-12-02

> G1 安全与架构边界收口正式版（含未单独发版的 `v2.38.0` 变更内容）：落地 7 步 `FsScope` 路径作用域策略、全量高危文件系统命令与原生授权对话框收敛、`.novel/status.json` 非原子写硬阻断、`mcp_stdio` 四元组 SHA-256 登记白名单与 `ToolProfile::WriterSub` 默认收敛，并完成首轮双轴复核后的全量安全加固整改。

### Added

- **7 步 `FsScope` 路径作用域与项目根目录校验（D1 / D2）**：新增 `src-tauri/src/fs_scope.rs` 并在 `lib.rs` `.setup` 一次性初始化 `OnceLock<AppDirs>`；所有绝对路径请求按 7 步优先级裁决（Step 1–2 规范化并拒绝空/控制字节/`..`/`DeviceNS`/`Verbatim`/NTFS ADS/悬空符号链接，Step 3 `user_assets_root` 放行普通资产同时阻断 `trusted-workspaces.json`/`app-state.json`/`mcp-stdio-registry.json`/`.rust-internal`/`agent-gate-audit`/`agent-gate-halt`，Step 4 `deny_roots` 优先封锁 `app_data_dir`/`app_config_dir`/`app_local_data_dir`，Step 5 仅放行已注册 `project_roots` 与精确对话授权，Step 6 只读放行应用资源与可执行目录，Step 7 默认拒绝 `FS_SCOPE_DENIED`）；`std::env::temp_dir()` 全局放行严格收敛至 `#[cfg(test)]`，非测试构建零临时目录旁路；`validate_project_root` 在建项与开项前拦截盘符根、UNC 共享根、家目录、OS 系统目录、凭据目录、应用内部目录及符号链接/Windows 目录联接点。
- **Rust 原生文件/保存授权通道 `fs_pick_open` / `fs_pick_save`（D3）**：在 `commands/fs.rs` 与 `lib.rs` 新增非阻塞回调 + `tokio::sync::oneshot` 原生选择器（零 `blocking_*` 调用），`fs_pick_save` 仅授予精确文件读写（绝不放行父目录或同级路径），`fs_pick_open` 分别授予精确文件只读或目录子树读写，取消零授权。
- **`mcp_stdio` 四元组 SHA-256 登记制与原生确认弹窗（D5 / B5）**：在 `commands/mcp_stdio.rs` 与 `lib.rs` 新增 `mcp_stdio_register`（`OkCancel` 非阻塞弹窗且仅展示 `env_keys`）、`mcp_stdio_unregister` 与 `mcp_stdio_list_registered`；以规范 `mcp-stdio-tuple-v2`（绑定 `shim` 与解包 `launch_args`，长度前缀 SHA-256）登记至 `<app_config_dir>/.rust-internal/mcp-stdio-registry.json`（绝不落盘或返回明文环境变量值）；前端 `TauriStdioTransport` 支持首次 `MCP_STDIO_NOT_REGISTERED` 自动引导登记并至多重试一次，`McpSection` 支持查看已授权本地 MCP 子进程指纹/环境变量键名、错误态回显（`mcp-registered-error`）及一键撤销授权，删除服务配置同步 best-effort 注销。

### Changed

- **默认 MCP `ToolProfile` 收敛为 `WriterSub` 并显式化 `?profile=full-legacy`（D6）**：将 `session.rs` 与 `mod.rs` 全部 5 处运行时/分发默认入口（含裸 `/mcp` `initialize`）由 `FullLegacy` 收敛为 `WriterSub`（`41` 工具，保留 `ToolContext::for_test` 为 `FullLegacy`）；所有 profile 均显式生成 `?profile=<as_str>` URL；`chapter.write_direct` 与 `memory.write` 工具描述补充 `"bypasses Draft-first"` 警示；设置页外部控制会话列表展示 `profile` 徽标与 `?profile=full-legacy` 提示，同时严格保留 `mcp_session_grant_full` 纯 `scope` 语义（无 profile 提权命令）。
- **前端文件对话框全量迁移与建项 pre-bind 清理（D3）**：将 `src/` 全部 11 个生产文件（19 处调用）及 16 个测试文件的 `open`/`save` 迁移至 `pickOpen`/`pickSave`，生产代码不再残留 `@tauri-apps/plugin-dialog` 的 `open`/`save` 导入（保留 `ask`/`confirm`/`message`）；移除 `create-project-dialog.tsx` 建项前的越界 `createDirectory(parentDir)` 调用。
- **桌面端冒烟校验与生成物同步（D7）**：更新 `scripts/tauri-desktop-smoke.mjs` Check #6/#8（将 FS 读写/枚举与 `agent_gate` 校验移入已绑定 `SmokeBookA` 内，新增未绑定 `workspaceDir` 与 `app_data_dir`/`app_config_dir` 内部真源文件的 `FS_SCOPE_DENIED` 负向断言）与 Check #12（断言默认无 `?profile=` 握手收敛至 `WriterSub` 41 工具、显式 `?profile=full-legacy` 扩展工具集及未登记 `mcp_stdio_spawn` 返回 `MCP_STDIO_NOT_REGISTERED`）；同步更新 `docs/generated/tauri-commands-reference.md` 与 `src/lib/novel/module-atlas.generated.json`（0 死命令）并修正 `check-consistency.spec.mjs` 计数断言。

### Fixed

- **全量核心 FS 与兄弟命令作用域闭合（D2 / D4）**：为 `commands/fs.rs` 全部 17 个路径命令及 `vectorstore.rs`（13 处）、`file_sync.rs`（4 处）、`extract_images.rs`（8 处）、`skill_bundle.rs`（9 处）补齐 `fs_scope::assert_path` 守卫；将 `do_write_file` / `do_write_file_atomic` / `resolve_batch_target_readonly` 与 `do_copy_file` / `do_copy_directory` 收口至共享 `guard_write` 与原子 `StagedBytes` 写入，对 `.novel/status.json` 的普通 `write_file` 写入一律以 `STATUS_JSON_REQUIRES_ATOMIC` 硬拒；`commands/fs.rs` 移除 `cache_path_for` 的 `temp_dir` 回退并静音跳过只读目录；`mcp_stdio_spawn` 对未登记或参数被篡改的四元组在 `agent_gate` 计数前 fail-closed 返回 `MCP_STDIO_NOT_REGISTERED`。
- **首轮双轴复核安全加固整改（STD-001 ~ STD-009 / SPEC-001）**：在 `commands/project.rs` 中对 `open_project_folder` 与 `open_file_location` 接入 `fs_scope` 校验并将 `bind_gate_project_root` 失败改为 fail-closed 中止；`fs_scope.rs` 对非 `NotFound` 错误改为 fail-closed 拦截，`extract_images.rs` 补齐文件级符号链接校验；`commands/mcp_stdio.rs` Windows 路径 `canonicalize` 失败 fail-closed 并复用 `trusted_workspaces::strip_verbatim_prefix`；`McpSection` 补齐 `mountedRef`/请求序号/定时器清理、`registeredLoadFailed` 错误反馈及 `testConnection` 的 `finally` 刷新逻辑。

### 已知范围边界

- **非 FS 历史 IPC 命令分期收敛边界（`STD-004`）**：`51` 条历史非 `commands/fs.rs` IPC 命令（涵盖 `backup`、`docx_export`、`epub_export`、`pdf_export`、`exemplar_commands`、`canon_*`、`sync_target` 等）保留既有门禁与路径校验，按里程碑排期统一归口至 `G5` / `v2.39.0` 完成 `fs_scope` 接入（高危入口 `open_project_folder` 与 `open_file_location` 已于本次 `v2.38.1` 提前修复）。
- **待视觉实测项（`unverified_visual`）**：`ExternalControlSection` 的 `profile` 徽标与 `?profile=full-legacy` 提示、`McpSection` 已登记子进程清单/错误态 UI 以及 `mcp_stdio_register` 原生 `OkCancel` 确认弹窗已完成类型检查、单测与后端功能验证，界面视觉排版将在后续人工/真机交互验收中复核。

## [2.38.0] - 2026-12-02

> P0/P1 安全与工作流全量收口版：完成 WebView/MCP 隔离加固、受控 `antigravity_subagent` 沙箱与进程树取消、Draft-first 状态桥与缓存一致性修复、Module Atlas `0/0` 生产接线归零与 Windows 真机 WebView2 桌面烟测扩展。

### Added

- **受控 `agy` 子智能体委派、进程树取消与沙箱边界（P0-2 / P1-2）**：新增 `antigravity_subagent_run` / `antigravity_subagent_cancel` 及前端 `delegate_antigravity_subagent` / `cancelAntigravitySubagent`，实现 6 步 fail-closed CWD 安全校验（拦截 UNC/Verbatim/设备路径、符号链接、Windows 目录联接点、凭证目录及 OS 系统目录，仅放行受信任工作区与活动项目根）与 `ProcessTree` + `AbortSignal` 全链路取消传播，并以 `HeadlessEnvelopeInput` 消除 Clippy `too_many_arguments` 告警。
- **Google Antigravity 2026-11-30 合规声明与 ACP 按槽隔离**：在 `AntigravityAcpView` 折叠区外常驻 `acp-compliance-notice` 合规声明并补齐内存态触发监测；拆分 ACP 按槽独立连接容器并支持 `session/load`；同步新增 MCP `deduction` 只读工具与 `project` 生命周期工具、`workflow.settle_arc` 卷末结算、匿名遥测 Opt-out 开关及双语 `5,352` 键 1:1 对齐。
- **全量生产接线归零与真机桌面烟测扩展（P0-4）**：完成 `MarketRadar`、`StyleEngine`、`WorkflowEditor`、`PromptLab`、`CharacterWorkstation`、`WorldLibraryView` 与 `ForeshadowingPanel` 原位结构化接线，实现 `Module Atlas` `1,047` 模块 / `4,898` 边 `unwired=0` 与 `specOnly=0` 棘轮归零；升级 `check-consistency` 至 `17/17` 项并扩展 `tauri-desktop-smoke.mjs` 覆盖 `WriterSub` 41 工具隔离、合规声明、插件 `v1.4.1`、子智能体沙箱/取消与 `workbench -> pipelineMotion` 路由。

### Changed

- **WriterSub 双层隔离与声明式插件 `v1.4.1`（P0-3 / P1-1 / S-1）**：将 4 档 MCP Profile 工具数精准收敛为 `56 / 41 / 34 / 28`，从 `WriterSub` 移除 `draft.record_review` 并在 `DraftRecordReviewTool::call` 与 `draft-record-review-tool.ts` 无条件拦截非 `reviewer` / `full-legacy` 调用；纯声明式 `niko-buddy-writer` 插件升至 `v1.4.1` 并引导交接独立 `niko-buddy-reviewer`。
- **主控有界批准后续推与工作流回调透传（P1-5）**：为 `run-chapter-workflow` 补齐 `onWorkflowEvent` / `onActivityEvent` / `onRequestTrace` 透传并激活全部 4 项原 `it.skip` 用例；为 `main-control` 引入 opt-in 有界批准后续推（仅限 `POST_APPROVAL_CONTINUATION_TOOLS`，默认上限 `2` 且续推写操作仍严守 `approval_required`）；`test:coverage` 对齐 `graph-view.spec.tsx` OOM 隔离策略。

### Fixed

- **移除 `secret_get` WebView IPC 与沙箱安全加固（P0-1 / SEC-3）**：彻底从 `secret_store.rs` 与 `lib.rs` 移除 `secret_get` WebView IPC 暴露（保留 crate 内部 `read_secret_sync` 供 `sync_target.rs` 使用），同步加固路径沙箱、符号链接/重解析点防护、IPv6 SSRF 拦截与 WebView 零明文 MCP 凭据。
- **封堵 Draft-first 旁路与草稿缓存/重开回读修复（P1-4 / S-2 / S-5）**：在 `agent-tools.ts` 章节改道后非致命同步 `syncExternalDraftToSessionStatus`、结构化大纲直写后经校验落盘 `saveOutlineModel`；在 `MainControlView` 与 `AntigravityAcpView` 采纳草稿后立即调用 `invalidateChapterCache`；修复 `CampaignDashboardDialog` 关闭重开自动回读 `.qm-drafts/` 并按 `getDraftGateStatus` 严守门控采纳；统一同步 IPC 空值归一与 Canon v5 FTS/向量原子队列。

## [2.37.1] - 2026-11-29

> Fix-Forward 内测发布：`v2.37.0` 因 Windows CI 便携版 ZIP 步骤缺少 `src-tauri/target/release/pdfium/pdfium.dll` 回退路径导致构建中止未发布，依 `RELEASING.md` 不移动/删除旧 tag，以 `v2.37.1` 修复后优先签发 `prerelease` 供 5–10 名作者冷启动实测验收。

### Fixed

- **便携版整目录 ZIP `pdfium.dll` 源路径回退修复**：在 `scripts/build-portable.mjs` 的 `resolvePortableSources` 为 `pdfiumCandidates` 补充仓库自带路径 `src-tauri/pdfium/pdfium.dll` 作为 `release` profile 兜底（不跨 profile 混搭），同步补全 `scripts/build-portable.spec.mjs` 回归单测，确保 Windows CI `npx tauri build --bundles nsis` 后 `niko-buddy_2.37.1_windows_X64_portable.zip` 完整打入 `pdfium/pdfium.dll`、`skills/`、`niko-buddy.exe` 与 `version-info.json`。

### 交付与分支说明

- 本版包含 `v2.37.0` 全部三阶段交付内容及上述便携版构建修复，决策日志更新见 `docs/decision-log/20261129-v237-roadmap-release.md`。

## [2.37.0] - 2026-11-29

> 日期为版本登记日，实际发布时间与安装包资产以 GitHub Releases 回读为准。本版首发先通过 `prerelease` 内测渠道签发，供 5–10 名非程序员网文作者冷启动实测验收后晋升稳定版。

### Added

- **便携版整目录 ZIP、反馈域对齐与发版文档自动同步**：Windows 便携版升级为包含 `niko-buddy.exe`、`pdfium/pdfium.dll`、`skills/` 与 `version-info.json` 的整目录 ZIP（`niko-buddy_2.37.0_windows_X64_portable.zip`）；对齐 `analytics-worker` 现网域名与防 SOCKS5 代理崩溃的 `deploy-and-verify.mjs` 一键部署验收套件及 GitHub Actions 手动部署工作流；`sync-release-docs.mjs` 与 `check-consistency.mjs` 将 `README.md` 及 `docs-site/src/content/docs/download.md` 纳入单源版本自动门禁。
- **WeKnora 三库桥接、创作基座整合与「作家模式 / 高级模式」分层**：合入 WeKnora 小说知识三库只读 MCP 桥接器与 99 项 SkillHub 写作/角色技能路由；落地流派工艺预设（`CraftPreset`）、分级去 AI 覆写、`RuntimeSkillResolver` 与上下文诊断回放；推出默认仅露出 6 个核心创作入口的「作家模式 / 高级模式」分层，并在写作台右 Dock 原地闭合「生成草稿 → 门控复核 → 采纳定稿」流程。
- **Windows 真桌面 WebView2 冒烟 E2E、安全审计与作者冷启动包**：接入 `desktop-smoke-windows` 真 Tauri WebView2 + Rust IPC 7 项端到端冒烟验证与 CI `cargo-audit` 门禁；新增 `docs/uat/cold-start-author-test-kit.md` 与诚实冻结的 Track L9 验收说明。

### Changed

- **Wave 1.2 Prompt Cache 释放与六维审查 45% 降本**：在生产调用链按项目与章节透传 `promptCacheKey`，将深章易变上下文与 `runner.ts` 任务契约下沉首条用户消息并补齐多轮尾断点 BP4，同时对只读工具开启并发调度；将六维文学审查从 13 次串行调用压缩为 7 次单步结构化 JSON 并对齐共享缓存前缀。
- **百章记忆与 Rust Canon 读链贯通**：向 `context-engine` 暴露 Rust `CanonSearch` + `CanonQueryCache` 读链，导入与初始化阶段自动触发受控 `activateCanonDualMigration` 双写迁移，并为 `narrative-state`、`story-compass`、`subplot-board` 补齐领域级 retain 留存。
- **工程收敛与单主干清理**：统一 `BookRules` 至 `book-rules.ts` 单一真源并接入 `CanonEditor`；折叠 `antigravity-acp-view.tsx` 6 层运维条至连接状态胶囊并去工程术语；完成 `module-atlas` 未接线模块裁剪归档（`217 -> 94`），正式归档只读 `niko-studio/`。

### Fixed

- **防重前缀与代码质量清零**：根治 `R2-001` 错误双前缀与直写中文问题；清零全仓 72 条 React Hook `exhaustive-deps` 告警并将 ESLint 锁定 `--max-warnings=0`；升级 `zip 9` 与 `calamine 0.38` 修复已知传递依赖告警并消除 `preview-panel` 批量去 AI 味测试异步竞态。

### 交付与分支说明

- 本版汇集 post-`v2.36.0` 三阶段路线图合入（`PR #37`–`#45`）与 `release/v2.37.0` 发版准备，决策日志见 `docs/decision-log/20261129-v237-roadmap-release.md`。

## [2.36.0] - 2026-11-28

> 日期为版本登记日，实际发布时间与安装包资产以 GitHub Releases 回读为准。

### Added

- **Prompt Cache 跨通道协议优化与命中诊断面板**：`toAnthropicTools` 为末尾工具定义添加 `ephemeral` 断点，`clampAnthropicCacheBreakpoints` 跨 `system` / `tools` / `messages` 按优先级严格限流 `<= 4` 断点；`stripWireAgnosticOverrides` 升级为出站白名单并为 OpenAI Chat Completions 与 Responses API 安全映射 `prompt_cache_key`；`extractOpenAiUsage` / `extractResponsesUsage` 支持 DeepSeek `prompt_cache_hit_tokens` 兜底解析；在不重开 `antigravity-cli` 红线的前提下为 `buildLlmRequestPrefixDescriptor` 增加隐式前缀描述器；`llm-client.ts` 导出只读 `getLlmRequestTraceSnapshot()`，并在 `LlmProviderSection` 内挂载 `<LlmCacheStatsCard />` 展示实时命中率与节省 Token 数。
- **Agent 工具面收敛与三档主控固定意图掩码**：`toOpenAITools` 与 `AgentRunner` 出站及可调用工具过滤 `category !== "virtual"`；`task-router.ts` 与 `main-control.ts` 新增按 ASCII 字典序冻结的三档主控工具掩码（`read_plan` / `write_edit` / `full`，严格排除 `write_memory` 等禁用工具），通过 `RunMainControlOptions.intentToolMask` 经 `@/lib/novel` barrel 派生。
- **零 API Key「创建并打开 Antigravity (ACP)」与引导修复**：`CreateProjectDialog` 新增零 Key 一键建项直达交互式 `antigravityAcp` 视图（经 `composition-root.ts` `landingView` 路由，绝不静默发送），在 `DirectorView` `llmBlocked` 新增 ACP 跳转 CTA，在 `AutonomousIncubatorDialog` 接入 `assessLlmHealth` 前置守卫，并在 `LlmProviderSection` 无项目时展示全局作用域提示横幅。
- **工程治理文档瘦身与内环脚本**：`CLAUDE.md` 精简至 `20 KB` 内并将历史锚点表/演进日志归档至 `docs/anchors/historical-anchors.md` 与 `docs/history/execution-view-log.md`；`package.json` 新增 `verify:fast` 编码内环脚本。

### Changed

- **外部控制 4 档 MCP Profile 校准与默认 `writer-sub`**：对照 `registry.rs` 同步 `full-legacy`（50）/ `writer-sub`（36）/ `architect`（28）/ `reviewer`（25）工具数并切换 UI 默认推荐档位为 `writer-sub`（`36` 工具），同步修正 `session.rs` 注释、单测与中英 i18n（4,873 键 1:1 对齐）。
- **工具 Schema 逐字节稳定化**：移除 `apply-skill.ts` 动态技能名清单拼接，保证增删技能时序列化工具 Schema 逐字节不变。

### Fixed

- **新手上路第 2 步断链与草稿丢失修复**：接通 `WelcomeScreen` 第 2 步模型配置入口与 `App.tsx` 双分支跳转；保留 `CreateProjectDialog` 往返配置模型时的表单草稿与自定义目录，修正 4 步进度指示并统一 `formatOperationError` 错误提示。

### 交付与分支说明

- 本版合并自 PR #32（纯净重建分支 `feat/v236-wave1-pure`，CI `46130890627` **7/7 全绿**，`--rebase` 线性合入 `smith/master` `fa175d83`），对应 A-34 决策日志见 `docs/decision-log/20261128-v236-wave1-cache-onboarding.md`。

## [2.35.0] - 2026-11-28

> 日期为版本登记日，实际发布时间与安装包资产以 GitHub Releases 回读为准。

### Added

- **零 LLM 技能/正典只读桥与 4 项严格只读 Rust MCP 工具**：新增 `src/lib/mcp/skills-read-tools.ts`（`runSkillsList`、`runSkillsGet`、`loadWritingSkillConfigReadOnly`、`loadDeAiSkillConfigReadOnly`，严守 `@/lib/novel` 单一 barrel 窄接口、零 LLM 调用与零写盘）并在 `state-bridge.ts` 新增 `skills-list` / `skills-get` 操作；Rust MCP 静态注册 4 项 `SessionScope::Read` 工具（`skills.list`、`skills.get`、`canon.facts_known_by`、`canon.episodes`），4 档 `ToolProfile` 演进为 `full-legacy`（50）、`writer-sub`（36）、`architect`（28）、`reviewer`（25，100% 严格只读），特权工具严格锁定 22 项且永不注册 `draft.accept`；纯声明式 `niko-buddy-writer` 插件升至 `v1.4.0`（14 份纯 `.json`/`.md` 声明式文件，内置 `mcp_config.dual-profile.example.json` 与双 Profile Antigravity MCP 配置纯辅助生成器）；应用内主控本地门面由 6 扩至 8（新增 `skills_list` / `skills_get`，总工具面 `20 -> 22`）。
- **嵌入式 ACP 单进程多角色槽池与非破坏性审校交接 UI**：Rust `antigravity_acp.rs` 将单会话标量重构为并发多角色槽池（`writer`、`reviewer [RO]` 硬锁 `ToolProfile::Reviewer` 与有效 `SessionScope::Read`、`architect`），在 `src-tauri/src/lib.rs` 注册新命令 `antigravity_acp_switch_slot`（全仓 147 条注册 Tauri 命令、0 死命令），完整守恒三处 `conn_epoch` 围栏、防毒化 `exit_guard`、按槽权限排空与 `(Some(_), None) => false` 严格匹配；前端按 F1–F15 拆分新增 `antigravity-acp-handoff-helpers.ts` 与无障碍 `antigravity-acp-slot-bar.tsx`，升级纯内存 `antigravity-acp-store.ts` / `antigravity-acp-client.ts`（跨槽隔离 + 顶层向后兼容镜像）、落地仅预填的非破坏性审校交接与 `skills.list` / `skills.get` 快捷提示，中英双语对齐至 4,854 键 1:1 匹配（`en.json` 零 CJK）。
- **受控 `canon_migration = "dual"` 迁移编排器与回退读链**：在 `novel-session-status.ts` 与 `canon-backfill.ts` 新增 `setCanonMigrationMode` 与 `activateCanonDualMigration`，在干净双写提交后非致命自动晋升 `dual` 模式；`context-engine-technique-sources.ts` 的 `loadCanonSourceFacts` 在 `canon.db` 为空或不可用时确定性回退 `.novel/facts.json`。

### Changed

- **Rust `canon.db` 写侧物化与 `canon-legacy.jsonl` O(N²) 消除**：`chapter-ingest-utils.ts` 新增 `collectSnapshotKnownBy` 与 `parseCanonFactTriple` 纯辅助；`chapter-ingest.ts` 正式章提交同步物化可查询 `world_fact` 边（带归一化 `known_by` 视角持有人与真实先序冲突 `old_edge_ids` 驱动 `formerFacts` 演化）并在提交后非致命排空 `promotion-retry.jsonl`（零嵌套锁）；`canon-dual-write.ts` 引入按章批量写 `snapshotLegacyBatchWriter` 消除逐事实整文件重写，并将写前冲突查询收窄至非空目标 `CanonEdgeFilter`。
- **单次上下文装配 3× → 1× `foldBeforeChapter` 盘读去重**：`context-engine.ts`、`context-data-source.ts`、`context-data-sources.ts` 与 `context-derived-stores.ts` 通过共享惰性快照预加载消除同一次 `buildContextPack` 内的 3 次重复盘上快照重放。

### Fixed

- **大纲多智能体空 `contextPack` 桩、裸技能 ID 注入与内置技能遗漏修复**：`state-bridge.ts` 的 `readEnabledWritingSkillsReadOnly` 修复合并内置写作技能（`ensureBuiltinSkills`）；`outline-generation.ts` 与 `outline-multi-agent-adapter.ts` 以真实 `buildContextPack` 与技能正文注入替代空上下文桩与裸技能 ID。
- **时序安全活跃支线解锁**：`context-engine.ts` 在严守 `context-projection-temporal.spec.ts` 全部防未来剧透契约的前提下，解除 `readSubplotBoardText` 对活跃支线的静默阻断。

### 交付与分支说明

- 本版为在独立工作树 `QMAI-v234-autonomy`（分支 `feat/v235-autonomy-wave2`）完成的主控自主化闭环 Wave 2 深化（`TASK-001`..`TASK-007`）源码版本登记，对应 A-34 决策日志见 `docs/decision-log/20261128-v235-autonomy-wave2.md`。
- 本次仅登记源码版本号、变更日志、生成产物与决策日志，尚未创建或推送签名 Release Tag `v2.35.0`，不宣称已产出或真机验收新签名安装包。

## [2.34.0] - 2026-11-27

> 日期为版本登记日，实际发布时间与安装包资产以 GitHub Releases 回读为准。

### Added

- **6 项零 LLM 规划/治理 MCP 工具与 4 档 Profile 矩阵升级**：在 Rust 静态注册表与 TS `planning-write-tools.ts` / `state-bridge.ts` 新增 `director.upsert_world`、`director.commit_phase`、`rules.upsert_book_rules`、`compass.update`、`foreshadowing.upsert`、`subplot.upsert`（全部归入 `SessionScope::Project`，零写前缀导出，始终不暴露 `draft.accept`），MCP 总工具数由 40 升至 46（特权 22），4 档 `ToolProfile` 演进为 `full-legacy`（46）、`writer-sub`（32）、`architect`（24）、`reviewer`（21，100% `SessionScope::Read` 严格只读）；同步为 `book-rules.ts` 补齐 `.novel/book-rules.json` 原子持久化并将纯声明式 `niko-buddy-writer` 插件升至 `v1.3.0`。
- **主控 Agent 工具面对等扩展（20 基础工具 + 6 项零 LLM 本地门面）**：新增 `main-control-mcp-tools.ts`（惰性动态导入 `@/lib/mcp/*` 防静态循环，输出上限 12,000 字符），向 `runMainControlAgent` 注入 `gate_check_mechanical`、`audit_longform_health`、`canon_query`、`foreshadowing_list`、`character_read`、`workflow_next` 以及 `apply_skill` / `write_outline_node`（保持排除 `write_memory`/`route_task`/`trim_context`），并让冷启动孵化器产出兼容 `DirectorOrchestrator` 的 `wiki/outlines/volume-plan.md` 与 `.novel/director-pipeline.json`。
- **ACP 内联草稿抽屉、消息级一键只读快照 JSON 预览与主控自主化顶栏**：新增 `antigravity-acp-snapshot-helpers.ts` 与 `antigravity-acp-draft-drawer.tsx`，在 `AntigravityAcpView` 内联封装 `ChapterDraftDock`（严格保留两步人工确认后才传 `confirmed: true` 调 `acceptDraftAndIngest`）及消息级一键只读预览 `AntigravitySnapshotIngestDialog`（Step 3 提交仍需人工点击）；新增 `MainControlAutonomyBar` 将长程战役与冷启动孵化扶正至 `MainControlView` 顶栏与 `Ctrl+K` 命令面板。
- **核心工作区导航收敛与拆书/创作总览可行动化**：恢复 `worldLibrary` 与 `knowledgeLibrary` 进入侧栏与 `Ctrl+K` 搜索，将 `bookshelf` 移至次级并隐藏永久空壳 `marketRadar`（保留既有路由向后兼容）；新增 `creative-hub-actions.ts` 让创作总览全部下一步、诊断、绑定与体检卡片支持一键跳转修复；新增 `book-analysis-bookshelf-switcher.tsx` 实现拆书内联书架切换，并修复加入灵魂库后经 barrel `listCharacterAuras` 即时绑定；中英双语对齐至 4,840 键 1:1 匹配。

### Changed

- **`.qm-drafts` 与 `.novel/status.json` 状态桥接及共享采纳总闸**：抽出共享 `finalizeAcceptedChapter`（状态更新、追读债初始化、摄取后情绪账本与 `promote("formal-writeback")`），以增量可选字段在不覆写运行中对话会话的前提下桥接外部草稿修订与状态，无第二份会话状态文件；`MainControlView` 深章完成后幂等自动落入 `.qm-drafts/` 消除重复手动存草稿。
- **百章级投影留存策略与写作上下文装配升级**：`projection-store.ts` 支持领域感知 `ArrayFieldCapRule`（固定索引 0 主角、活跃 `planted`/`advanced` 伏笔优先保留）；`emotion-ledger.ts` 实施近 5 章精确、20 章窗口 0.85 衰减与 `[-5, 5]` 钳位；`context-engine` 正式接入 `foreshadowingToContextText`、`styleExemplars`、`.novel/book-rules.json` 与优先级角色切片（配 `ContextGap` 计账），`load_context` 改为完整调用 `contextPackToPrompt` 渲染预算上下文。
- **Module Atlas 符号级 BFS 诚实化与纯内存 ToS 触发监测**：修复 `scripts/gen-module-atlas.mjs` 穿透纯 re-export barrel 掩蔽未消费 `specOnly` 模块的统计失真（1,208 模块、4,891 条边达成 0 条 `r && x` 矛盾）；将 `tos-trigger-monitor.ts` 纯内存无写盘接入 `antigravity-acp-store.ts`，并无损保留 `src/lib/quality/*` 与 `src/lib/user-memory-learning/*` 历史治理套件。

### Fixed

- **封堵 4 条 Draft-first 绕过路径并接入真实弧末结算边界**：将对话修改模式（`chat-panel-edit-mode.ts`）、`<file_edit>` 章节目标（`agent-tools.ts`）与推演导入（`draft-importer.ts` / `story-draft-view.tsx`）统一改道 `writeDraft`（零正式章直写、零提前 `ingestChapter`）；`campaign-runner.ts` 要求 `cruiseMode && confirmAutoAccept` 二次硬确认并接入真实 `resolveArcEndChapterForChapter` 弧末结算边界，`autonomous-incubator.ts` 默认巡航改为 `cruiseMode: false`。
- **导演 Phase 2 世界观死锁、审校反自证与 Hybrid/Pure-ACP 摄取修复**：修复 `world-blueprint.ts` 与 `director-auto-advance.ts` 缺失 `axioms`/`background` 层映射导致的 Phase 2 数学死锁；加固 `draft.record_review`（调用确定性 `runMechanicalGateForMcp`、`quality === "fail"` 阻断自动挂单 `ready`、章节级持久 5 轮熔断与通过清陈旧告警）及 `workflow.next` 完整控制核入参；修复 `chapter-ingest-projections.ts` 黄金混合社区摘要 `extract` 模型回退及 `antigravity-hybrid-ingest.ts` 交互快照提示词字段完整性。

### 交付与分支说明

- 本版为基于纯净 `HEAD 77c2ac34` 在独立工作树 `QMAI-v234-autonomy`（分支 `feat/v234-autonomy-wave01`）完成的主控自主化闭环 Wave 0–4（`TASK-001`..`TASK-009`）源码版本登记，对应 A-34 决策日志见 `docs/decision-log/20261127-v234-master-agent-autonomy-wave01.md`。
- 本次仅登记源码版本号、变更日志、生成产物与决策日志，尚未创建或推送签名 Release Tag `v2.34.0`，不宣称已产出或真机验收新签名安装包。

## [2.33.0] - 2026-11-27

> 日期为版本登记日，实际发布时间与安装包资产以 GitHub Releases 回读为准。

### Added

- **原生 API 分角色温度锁定、可选角色模型槽位与共识互评正典摘要**：在 `NovelConfig` 与 `normalizeNovelConfig` 中增量支持可选 `plannerModel`、`polishModel`、`canonAuditModel` 槽位（留空 100% 沿用既有默认链，`canon_audit` 依次回退 `canonAuditModel → reviewModel → 主模型`），新增冻结常量 `NOVEL_ROLE_TEMPERATURES`（策划 `0.5` / 正文 `0.8` / 润色 `0.6` / 审稿与正典考据 `0.15`）及零 store 读取身份透传函数 `resolveOptionalRoleModel` 保护多席位共识模型；原生章节、审查与共识管线全链路锁定分角色温度，并在共识辩论轮与互评提示词中注入有界正典/世界观摘要 `buildConsensusCanonDigest`（上限 1,400 字符，空输入返回空串零干扰）。
- **2 项零 LLM 只读 MCP 工具（`draft.diff` 与 `audit.longform_health`）与 4 档 Profile 矩阵升级**：`draft.diff` 基于 Myers 行级差异（配 `diffLines` 超限回退）与 `computeCheckpointDigest` SHA-256 校验输出紧凑 unified diff hunks，支持草稿互比或草稿对照正式章（自动剥离正式章 YAML frontmatter）；`audit.longform_health` 严格以 `{ readOnly: true, includeNonBlockingAudit: true }` 零写盘聚合伏笔债、追读债/支线债、情绪账本熔断、待审草稿与连续性风险，按 `Consistency(P0) > Anti-AI(P1) > Quality(P2)` 输出健康态势与有序触发器；MCP 总工具数升至 40（特权维持 16，零 `draft.accept`），4 档 `ToolProfile` 演进为 `full-legacy`（40）、`writer-sub`（26）、`reviewer`（21，100% `SessionScope::Read`）、`architect`（18，放行 `audit.longform_health` 并隐藏 `draft.diff`）。
- **`nbskill/1` 人工复核密码学回执与 C-007 单向声明式 `SKILL.md` 导出**：新增 `skill_bundle_list_installed`、`skill_bundle_mark_reviewed` 与 `skill_bundle_export_declarative_skill_md` 3 条 Tauri 命令（全仓共 146 条注册命令、0 死链）；彻底忽略 `manifest.json` 自述 `trust_level`，强制在进程写锁保护下核验盘上独立密码学复核收据 `.nb-review-receipt.json`（与重算的 `content_hash` + `manifest_sha256` 严格绑定，且 zip 与清单层双重拦截伪造收据），仅向非保护外部目录单向原子导出清洗后的纯声明式 `SKILL.md`（单行转义 `{name, description}` YAML frontmatter）与 `references/*.md`，严拒可执行脚本、`hooks.json`、符号链接/尾斜杠目录联接及全部 `write_authority` 保护面。
- **角色模型与锁温展示 UI、`nbskill/1` 人工复核导出面板与双语对齐**：`NovelSection` 与 `ModelRoutesView` 新增只读温度锁定徽标条及 3 个可选角色槽位（保留 `snapshot.routes` 4 项兼容并增量输出 3 条 `snapshot.roleRoutes`，维持全页零孤立 `<label>`）；`WritingSkillLibraryView` 与 `SkillPackPanel` 统一对齐 `<project>/user-assets` 落点根，落地显式勾选确认/撤销复核门禁、未复核强禁用导出（`disabled` + `aria-disabled` + `aria-describedby`）与 `role="status"` C-007 零脚本校验反馈；`ExternalControlSection` 与 `zh.json`/`en.json`（4,801 键 1:1 对齐）同步更新至 `40 / 26 / 21 / 18` 档位描述。

### Changed

- **纯声明式 `niko-buddy-writer` 写作插件升级至 v1.2.0**：保持严格 13 份 `.json`/`.md` 文件与 C-007 零脚本红线（`RULES_AGENTS_MD <= 1800B`、`PROJECT_AGENTS_MD_BLOCK <= 600B`、6 技能空闲 frontmatter `< 450` tokens），将 `draft.diff` 接入润色/审稿技能与写手/润色/责编角色（严格排除 `novel-architect`），将 `audit.longform_health` 接入全书运维与策划大纲角色，并将项目块纳入禁词扫描测试。
- **模型连通性测试显式映射**：`testNovelModel` 扩展支持 `planner` / `polish` / `canon_audit`，改用显式任务字段映射表替代模板字符串拼接。

### Fixed

- **跨层参数 `null` 容错、安全锁序与无障碍加固**：对齐 `phase3-read-tools.ts` 全部 5 处可选参数解析器对显式 `null` 的 1:1 容错（与 Rust `tools.rs` 一致，同时保持拒绝未知 `null` 键与全 `null` 缺模式调用）；在 `export_declarative_skill_md_impl` 提前持有 `lock_file_mutations()` 消除并发撤销复核 TOCTOU 窗口；加固 Unix 根目录 `/` 重叠判定、`.novel` 复核收据拦截与多版本技能包唯一 `disabledHintId`。

### 交付与分支说明

- 本版为 `master` 主干源码版本登记，完成 Phase 3（原生 API 分角色温度锁与可选角色模型槽位、共识互评正典摘要、`draft.diff` / `audit.longform_health` 与插件 v1.2.0、`nbskill/1` 人工复核单向声明式 `SKILL.md` 导出）。按 P16 规则在纯净 HEAD 工作树将手写业务变更与生成产物/锁文件严格分批提交：手写提交为 `b4d48af1`（Rust MCP 40/26/21/18、插件 v1.2.0 与 `nbskill/1` 复核导出）、`98eac6df`（TS 原生锁温、可选角色槽与共识正典摘要）、`d0391d8f`（零 LLM `draft.diff` / `audit.longform_health` 引擎、状态桥与技能包客户端）、`804019a8`（UI 设置/路由/导出面板与 4,801 键 1:1 中英对齐），纯净生成产物提交为 `f0916ca4`（146 条 Tauri 命令参考与模块索引），随后单独登记 2.33.0 版本清单与锁文件同步提交。
- 本次仅推进 `master` 主干源码版本号与变更日志并推送至 `smith`，尚未创建或推送签名 Release Tag `v2.33.0`，不宣称已产出或真机验收新安装包。

## [2.32.0] - 2026-11-27

> 日期为版本登记日，实际发布时间与安装包资产以 GitHub Releases 回读为准。

### Added

- **8 项零 LLM MCP 工具与 4 档 Profile 矩阵升级**：新增 `workflow.next`、`draft.patch`、`draft.record_review` 以及 5 组原子只读查询工具（`foreshadowing.list`、`character.read`、`outline.read`、`style.exemplars`、`chapter.search`），MCP 总工具数扩展至 38（特权 16，零 `draft.accept`）；4 档 `ToolProfile` 同步演进为 `full-legacy`（38）、`writer-sub`（24）、`reviewer`（19，严格 100% `SessionScope::Read` 零写工具）、`architect`（17）。
- **`context.prepare_write` `prepareId` 5 分钟 LRU 缓存与 `page` 分页**：支持跨六维审稿复用同一 `prepareId` 快照（0× 重复装配 `ContextPack`），在 Rust 与 TS 双端强制 `page` 与显式 `offset` 互斥及安全整数溢出校验。
- **黄金混合模式检测与零 API Key 人工确认交互式快照提交**：新增 `antigravity-hybrid-ingest`（`detectAntigravityMemoryMode`、`buildInteractiveIngestPrompt`、`prepareInteractiveChapterSnapshot`、`commitInteractiveChapterSnapshot`）与符合 WCAG Level A 的 `AntigravitySnapshotIngestDialog`，零静默后台 LLM 调用，经人工预览并显式确认后委托 `commitPreparedChapterIngest` 原子落盘正式记忆与正史 Canon。
- **ACP 黄金混合状态栏、状态感知动态快捷指令与外部控制档位摘要**：`AntigravityAcpView` 新增纯订阅/黄金混合/完整 API `role="status"` 横幅与一键跳转提取模型配置/快照弹窗入口；`AntigravityAcpQuickActions` 新增第 6 项只读 `workflow_next` 按钮与状态感知推荐角标；`ExternalControlSection` 实时呈现各档位工具数（38/24/19/17）与能力边界摘要。

### Changed

- **纯声明式 `niko-buddy-writer` 写作插件升级至 v1.1.0**：维持严格 13 份 `.json`/`.md` 文件与 C-007 零脚本红线（`RULES_AGENTS_MD <= 1800B`、6 技能空闲 frontmatter `< 450` tokens），全面更新规则、技能与编辑部角色剧本以涵盖 Phase 2 全部规范工具及 `nb-story-ops` 交互式 `ChapterSnapshot` JSON 流程，同时清除内嵌文档中的 `draft.accept` 字面量并加入单测禁词扫描。
- **草稿修订链元数据与双语词条扩展**：`ChapterDraft` 新增可选 `parentDraftId` 与 `revisionRound` 字段（缺省不改原 frontmatter 字节），`zh.json` / `en.json` 保持 4757 键 1:1 完整对齐。

### Fixed

- **跨层参数契约对齐与 `style.exemplars` 原文防截断**：统一 Rust 与 TS 侧 `outline.read` 分模式 `limit`（文件模式 `1..=50_000` 字符、结构化模式 `1..=200` 章节条目）与 `window` 依赖/互斥校验、统一 5 组只读工具整数上界（`100_000` / `10_000_000`）与 `draft.patch.note`/`blockingIssues[i]` 1,000 字符上限；修复 `style.exemplars` 在 `topK` 模式下被 `pickTopKExemplars` 提前硬截断至 2,000 字符导致的 `originalChars`/`truncated` 失真。
- **草稿并发锁对齐、防跨草稿污染与部分提交防重加固**：`draft.patch` 共享 `draft-manager.ts` 草稿级项目锁并强制 `HARD_FUSE_LIMIT = 5` 与 `GATED_DRAFT_PATCH_FORBIDDEN`（绝不写 `adoption_gate` 防止零 API Key 采纳死锁）；`draft.record_review` 拒绝非 `draft` 态并在 `existing.draft.draft_id !== draft.id` 时短路返回 `null` 零写盘，避免跨草稿覆写 `.novel/status.json` 的 `draft_auto_arm`；快照弹窗补齐 `ledgerSaveFailed`/`pendingProjections`/未对账 Canon 告警及提交后防重点击保护。

### 交付与分支说明

- 本版为 `master` 主干源码版本登记，完成 Phase 2（黄金混合模式、零 API Key `commitPreparedChapterIngest` 交互快照提交、`workflow.next` / `draft.patch` / `draft.record_review`、`prepareId` 缓存及 5 组原子查询工具）。按 P16 规则将手写业务变更与生成产物/锁文件严格分批提交：手写提交为 `d216a871`（Rust 8 项零 LLM MCP 工具、4 档 Profile 矩阵与声明式插件 v1.1.0）、`4c7b534a`（TS 5 组原子只读工具、工作流草稿闭环、`prepareId` 缓存与混合摄取服务）、`67d50a19`（黄金混合状态栏、人工确认快照提交弹窗、动态快捷指令与双语词条），生成产物同步提交为 `89cdaf5b`（Phase 2 模块索引），随后单独登记 2.32.0 版本清单与锁文件同步提交。
- 本次仅推进 `master` 主干源码版本号与变更日志并推送至 `smith`，尚未创建或推送签名 Release Tag `v2.32.0`，不宣称已产出或真机验收新安装包。

## [2.31.0] - 2026-11-27

> 日期为版本登记日，实际发布时间与安装包资产以 GitHub Releases 回读为准。

### Added

- **MCP 动态角色 Profile 与防提权冻结**：新增 `writer-sub`（16 工具）、`reviewer`（13 个严格只读工具）、`architect`（12 工具）与 `full-legacy`（30 工具）4 档 `ToolProfile`，在 `tools/list` 与 `tools/call` 执行单调子集交集 `scope && profile`；支持 `?profile=` 与 `X-Niko-Profile`（未知/重复/冲突 fail-closed HTTP 400），`initialize` 冻结 Profile 且提权试探拒绝时不刷新会话计数；隐藏工具返回紧凑 `TOOL_HIDDEN_BY_PROFILE` 替代建议（严格限定当前档位可见工具）。
- **纯声明式 `niko-buddy-writer` 写作插件包与项目脚手架**：新增 `writer_plugin_status`、`writer_plugin_sync_project` 与 `writer_plugin_install_global` 3 个 Tauri 命令，内嵌 13 份纯 `.json`/`.md` 声明式文件（`plugin.json`、精简 `rules/AGENTS.md`、6 个渐进式技能与 5 份编辑部角色剧本，严格遵循 C-007 零脚本与零 `hooks.json`）；默认释放至 `~/.niko-buddy/agy-plugin/niko-buddy-writer/` 保持代码仓零 Token 占用，支持项目一键非破坏合并 `.agents/plugins.json` 与 `AGENTS.md` 标记块、可选生成 `CLAUDE.md`、显式点击默认禁用全局安装以及上级代码仓污染预警（`detect_parent_code_repo_warning`）。
- **ACP 创审隔离会话与外部控制 Profile 切换**：`AntigravityAcpView` 新增角色 Profile 选择器、一键开启独立只读复核会话（创审上下文分离）、上级代码仓污染 `role="status"` 横幅与写作插件同步卡片；`ExternalControlSection` 支持按 Profile 拼接 `?profile=<id>` 的 Antigravity MCP 配置片段与插件同步操作。

### Changed

- **MCP 紧凑协议与零 LLM 状态桥减负去重**：`protocol.rs` `tool_result` 切换为单行紧凑 JSON，新增可选字段显式 `null` 归一化（含 `canon.query` `filter: null` 兼容，保留必填与 `SettingsSetTool` 严格语义）；`rules.get(compact=true)` 跳过冗余 `soul.md`/`writing-style.json` 重读并省去 `structuredRules` AST；`gate.check_mechanical(detailLevel="compact")` 按 `Consistency(P0) > Anti-AI(P1)` 单份去重排序、截断前 25 条 `pinpointHits` 并附 `metricsSummary` 与 `workflowHint`。
- **ACP 快捷预填指令与双语词条对齐**：更新快捷预填指令采用 `retrievalMode="local_only"`、`compact=true`、`draftId` 与 `detailLevel="compact"`（严格仅预填不自动提交、无 `draft.accept`），`zh.json` / `en.json` 保持 4687 键 1:1 对齐。

### Fixed

- **纯内存引用计数离线守卫与网络泄漏封堵**：`context.prepare_write(retrievalMode="local_only")` 引入引用计数纯内存 `useWikiStore.setState({ offlineMode: true })` 守卫（绝不调用写 `localStorage` 的 `setOfflineMode()`），覆盖 `buildContextPack` 与 `buildChapterPlan` 四处网络检索泄漏，修复并发重入叠加用户切换的覆盖竞态与同步监听抛错泄漏，并在省略参数时保留原有 fail-closed 行为。
- **根目录尾斜杠符号链接防御与孤立复核态保护**：`writer_plugin.rs` 在 `symlink_metadata` 前先执行 `path.components().collect()` 归一化以阻断尾部分隔符绕过根目录符号链接/联接点校验；一键独立只读复核会话延迟至 RPC 成功后才提交 UI/档位切换，并在 `attachedLocalMcp=false` 时诚实提示未挂载本地只读 MCP 工具。

### 交付与分支说明

- 本版为 `master` 主干源码版本登记，完成 Phase 1（Antigravity 写作角色隔离、MCP 动态 Profile、零 LLM 紧凑桥接与纯声明式写作插件）。按 P16 规则将手写业务变更与生成产物/锁文件严格分批提交：手写提交为 `06be41ae`（Rust MCP Profile、紧凑协议与声明式写作插件命令）、`862c8d37`（零 LLM 桥接紧凑去重、内存离线守卫与写作插件客户端）、`a44d0291`（ACP 角色档位与创审隔离会话、插件同步卡片及双语词条），生成产物同步提交为 `500fb01d`（Tauri 命令参考与模块索引），随后单独登记 2.31.0 版本清单与锁文件同步提交。
- 本次仅推进 `master` 主干源码版本号与变更日志并推送至 `smith`，尚未创建或推送签名 Release Tag `v2.31.0`，不宣称已产出或真机验收新安装包。

## [2.30.0] - 2026-11-26

> 日期为版本登记日，实际发布时间与安装包资产以 GitHub Releases 回读为准。

### Added

- **官方 Google Antigravity 订阅交互式 ACP 工作台**：新增 Rust `antigravity_acp` 后端与前端 `AntigravityAcpView` / `antigravity-acp-store` 交互工作台，直连未修改的官方 `agy acp` 进程，提供人工权限确认、流式正文输出、安全 Markdown 排版（`SafeMarkdownProse`）、本地「存为草稿」兜底、待审草稿实时角标、五项快捷预填指令（`AntigravityAcpQuickActions`）与本地 MCP 配置漂移实时恢复横幅。
- **零 API Key 全书生命周期 MCP 工具链**：新增 7 项零 LLM MCP 工具（`draft.list`、`draft.read`、`rules.get`、`gate.check_mechanical`、`context.prepare_write`、`director.check` 与受控 `outline.write`），补齐 `mechanical-gate`、`context-inspection` 与 `state-bridge` 零 LLM 桥接，并在外部控制设置页支持一键写入 Antigravity `mcp_config.json` 配置。

### Changed

- **退役旧版 `antigravity-cli` 后台封装并收敛零 Key 健康判定**：按 Google Antigravity 服务条款合规要求彻底退役旧版无头 `antigravity-cli` 后台封装与预设入口，收敛 `has-usable-llm` / `llm-health` 零 API Key 健康判定与无 LLM 环境下的社区摘要跳过守卫。
- **零 API Key 新手引导与双语对齐**：更新欢迎页（`WelcomeScreen`）与新建项目对话框（`CreateProjectDialog`）对 Antigravity 订阅免 Key 使用路径的指引，保持 `zh.json` / `en.json` 1:1 键位与文案对齐。

### Fixed

- **协议安全、ToS 合规与 Draft-first 边界加固**：声明真实的 `niko-buddy` ACP 客户端身份，加固回环 Streamable HTTP MCP 传输与不向前端暴露 Bearer 令牌的本地 MCP 配置 SHA-256 漂移追踪；为 ACP 协议读取增加 16 MiB 有界标准输出上限与 UTF-8 安全密钥脱敏；为 `SafeMarkdownProse` 补齐 WebView2 安全链接协议过滤。
- **零 LLM 审查降级与无死锁草稿采纳**：修复无 API Key 环境下章节审查（`review-adapter`）的机械检查提前返回路径，确保未评估草稿如实记录元数据且不阻断正式采纳（Accept）。

### 交付与分支说明

- 本版为 `master` 主干源码版本登记，完成官方 Google Antigravity 订阅合规适配与零 LLM 写作闭环。按 P16 规则将手写业务变更与生成产物/锁文件严格分批提交：手写提交为 `858c787b`（Rust Antigravity ACP 后端、零 LLM MCP 工具与协议安全加固）、`cc1f46e7`（退役旧版 `antigravity-cli` 封装与零 Key 健康判定）、`d528fd0f`（零 LLM 全书生命周期 MCP 桥接、机械门控与审查降级）、`7f8dd46d`（Antigravity 交互工作台、安全 Markdown 排版与零 Key 引导），生成产物同步提交为 `b6fa379f`（Tauri 命令参考与模块索引），随后单独登记 2.30.0 版本清单与锁文件同步提交。
- 本次仅推进 `master` 主干源码版本号与变更日志并推送至 `smith`，尚未创建或推送签名 Release Tag `v2.30.0`，不宣称已产出或真机验收新安装包。

## [2.29.0] - 2026-11-26

> 日期为版本登记日，实际发布时间与安装包资产以 GitHub Releases 回读为准。

### Added

- **整本导入与批量抽取闭环**：新增整本 TXT 自动分章导入与批量知识抽取流程，支持自定义章号范围、单批上限 60 章、同名章跳过/覆盖/顺延冲突策略、实时进度持久化与中断恢复。
- **真实多格式成书导出与 v2 全书稿备份**：打通 TXT、DOCX、EPUB、PDF 真实导出管线及持久化导出历史；全书稿备份升级至 v2 契约，完整覆盖 `QM/`、`.novel/` 与 `canon/` 正史数据库。
- **工程治理与静态门禁**：启用 `eslint.config.js` 分层规则与 CI 离线治理三门（`guard-consensus-antigoals` / `check-curation-debt` / `verify-governance-anchors`），接入 Rust `cargo clippy --all-targets -- -D warnings` 强门禁，新增 Ed25519 Windows 发行资产校验与治理回归测试。

### Changed

- **作家向 UI、无障碍与双语收敛**：重构模型分工（`ModelRoutesView`）为响应式实时状态视图，主控/设置/向导统一作家向语言并去除内部工程代号；清零 WCAG Level A 键盘导航、ARIA 角色与对话框焦点管理缺陷；`WritingWorkspace` 改为单树挂载防止切换布局时卸载编辑器；补齐 `zh.json` / `en.json` 键位与口径对齐。
- **上下文引擎与多模型共识升级**：升级 `ContextEngine`、深章上下文装配、多模型共识双链路与检索来源管线；优化大项目 `.novel` 浅层列目录与社区摘要并发策略，避免冗余 Embedding 与大书树截断。
- **核心模块收敛与依赖层级修正**：退役冗余兼容入口 `src/lib/novel/mod.ts` 并统一收口至 `src/lib/novel/index.ts`；将测试脚手架迁入 `src/test-helpers/`；核验 `src/lib/novel/canon-reconcile.ts` 运行时直接依赖后，将 `fast-diff` 由 `devDependencies` 提升至 `dependencies`。

### Fixed

- **桌面端安全控制面与最小权限加固**：将 `src-tauri/tauri.conf.json` 的 `assetProtocol.scope` 由 `["**"]` 收窄为 `[]` 并改为建项/开项经 `canonicalize` 动态 `allow_directory`；移除未使用的窗口创建权限；修复 `agent_gate_policy` 路径规则与 Windows OneDrive/WOF 重解析点兼容（收敛为 `IsReparseTagNameSurrogate`）；引入 60s 单次内容 SHA-256 锁定回滚凭据解除新建章节回滚死锁；补齐 MCP `Host`/`Origin` 校验、会话上限与退出停服，全仓 Rust 互斥锁补齐 poison 恢复，Rust Clippy 与编译器告警清零。
- **Draft-first 边界与门控不变量修复**：将 `chase_debt` 创建与计息移出草稿生成期并迁入采纳锁内与 `status.json` 原子落盘；解除非阻断 Quality 题材警告升级与 `collectBlockingIssues` 之间的永久采纳死锁，守恒 `Consistency(P0) > Anti-AI(P1) > Quality(P2)`；加固 `chapter-ingest` 写锁、回滚校验与 `reconcile_chunks` 社区摘要命名空间豁免；修复 `DiagnosticsCenter` / `CopyButton` 跨项目与卸载竞态。

### 交付与分支说明

- 本版为 `master` 主干源码版本登记，涵盖三轮多专家全栈加固与产品能力闭环。按 P16 规则将手写业务变更与生成产物/锁文件严格分批提交：手写提交为 `48b11516`（Rust 安全与 Canon）、`a3331cd9`（写作主链与共识）、`6361333b`（记忆/正史/导入导出数据层）、`9136e716`（前端 UI/无障碍/i18n）、`b805d598`（工程治理/CI/`fast-diff` 依赖层级）、`1110d922`（文档与决策日志），生成产物与权限 Schema 同步提交为 `217c5980`，随后单独登记 2.29.0 版本清单与锁文件同步提交。
- 本次仅推进 `master` 主干版本号与变更日志并推送至 `smith`，尚未创建或推送签名 Release Tag `v2.29.0`，不宣称已产出或真机验收新安装包；桌面真机 `assetProtocol` 切项目冒烟（`DEBT-20261126-02`）与远端签名发版仍按发布流程单独执行。

## [2.28.1] - 2026-11-22

> 日期为版本登记日，实际发布时间以 Release 回读为准。

### Fixed

- 为 `searchWiki` 增加同路径 in-flight Promise 去重与 `wikiCacheEpoch` 失效守卫，消除大项目并行构建 `ContextPack` 时的重复 IPC 读风暴。
- 为需要构建或查找的 `context.inspect` 请求改用 `context-inspect-start` 与 250ms 有界轮询，在不放宽 15 秒状态桥默认超时和外部契约的前提下支持真实检索网络耗时。

### 交付与发布节奏

- 本版包含已通过独立只读 Reviewer 审查的检索并发去重与 `context.inspect` 异步状态桥修复。手写修正提交 `1dce8573a012dcdbccd1b3d02f319614d635754e` 与生成索引提交 `c12440fea52b49b44c1b0466f86fc22f771772e0` 按 P16 分开捕获。
- 发布节奏：依据用户授予的完整 Goal 执行与方案签署权限，协调者登记本版 `weekly-stable` / `thirty-day-stable` 两项豁免。基于 94 条完整发布记录与现行算法，预测 ISO 周 2026-11-16 有 4 个 stable（v2.27.5、v2.27.6、v2.28.0 与本候选，上限 1），东京 2026-11-22 当日仅本候选 1 个，近 30 天有 19 个 stable（含本候选，上限 4）。发布后按真实 `publishedAt` 复算；工程门、主干、资产、签名及真机更新重启验收照常执行。协调者依用户授权代签，未声称用户亲自审核本版差异。

## [2.28.0] - 2026-11-21

> 日期为版本登记日，实际发布时间以 Release 回读为准。

### Added

- 新增只读 MCP context.inspect，回读章节的生效公开配置、精确正文来源和审查窗口。
- 显式请求可回读生产 ContextPack 与六维基座用户 Prompt；同一个 inspectionId 在六维和分页之间复用同一份 pack。
- 检查期间项目、章节身份、正文或完整配置变化时明确拒绝，过期或漂移的检查快照会失效；本路径丢弃检索遥测。
- 可选 gold 上下文不可用时如实报告，基座 Prompt 同时标明 runtime hook 和 system prompt 的覆盖边界。

### Fixed

- 升级 Zod 至 4.6.7、KaTeX 至 0.18.2，定向锁定四处 KaTeX 间接依赖；同步迁移评分、事件与 skill-pack 数据校验及 Markdown/WikiEditor 集成。
- 修复故事模拟共享 info 提示的 TTL 归属，避免旧回调清除新提示；覆盖成功重试和同步订阅重入，保留原提示期限。

### 交付与发布节奏

- 本版包含此前已审的 context.inspect，以及独立复核通过的安全依赖与 info TTL 修正。修正手写提交 `1d81324355c89d8134a80379853dbcbe3c7839f5` 与生成提交 `71d9e308ffeaf4c1e0143993539e2fac110e6e87` 按 P16 分开捕获；最终源码 tip 为 `71d9e308ffeaf4c1e0143993539e2fac110e6e87`（tree=`1ca72a41bf61a520e9b8bba2a16e8e0693e4245e`）。
- 发布节奏：依据用户授予的完整 Goal 执行与方案签署权限，协调者登记本版 weekly-stable / thirty-day-stable 两项豁免。基于 93 条完整发布记录与现行算法，预测 ISO 周 2026-11-16 有 3 个 stable（v2.27.5、v2.27.6 与本候选，上限 1），东京 2026-11-21 当日仅本候选 1 个，近 30 天有 19 个 stable（含本候选，上限 4）。以上为 2026-11-21T03:52:34.773Z 的预测，提升后按真实 publishedAt 复算；工程门、主干、资产、签名及真实安装更新验收照常执行。协调者依用户授权代签，未声称用户亲自审核本版差异。
- 本版沿用单一新 tag 的现有 Windows 构建链；真实 MCP 输入资格、scorer 校准和全书 L9 验收按各自已签流程继续。

## [2.27.6] - 2026-11-20

> 日期为版本登记日，实际发布时间以 Release 回读为准。

### Fixed

- 章节摄取在提交前重新读取同一正式章节；正文变化、无法读取或任务取消时，返回明确的失败原因。
- 草稿采纳后的摄取结果回传本次正文来源、实际保存的标准化快照和 Canon 更新结果。
- 摄取失败时保留已经完成的正文采纳，并如实报告记忆同步失败。

### 交付与发布节奏

- 源码增量已独立复核：手写提交 `e5985f6b1d20c3363232a94ff84fbbe3bb0c0366` 与生成提交 `9fd934f58a5cddb54dc3a976bd9ee5fe15660b0a`（tree=`9982b0e401864259645ff164002216eeb78ea189`）。
- 提交点以同次提取所用 originalContent 的完整原始字符串严格比较，并检查 AbortSignal；来源 SHA 作为瞬时回执。
- 发布节奏：依据用户授予的完整 Goal 执行与方案签署权限，协调者登记本版 weekly-stable / same-day-duplicate / thirty-day-stable 三项豁免。预测 ISO 周 2026-11-16 与东京 2026-11-20 各有 2 个 stable（v2.27.5 与本版），30 天 stable 为 18 个（含预测候选，上限 4）；这是不同 tag 的先后发布，未重打或改动任何既有 tag。以上预测在实际提升后按真实 publishedAt 重算；不放宽规则或跳过工程门。协调者依用户授权代签，未声称用户亲自审核本版差异。
- 本版按单一新 tag 的现有 Windows 构建链交付；实际安装更新与全书文学验收按各自原有流程执行。

## [2.27.5] - 2026-11-19

> 日期为版本登记日，实际发布时间以 Release 回读为准。

### Fixed

- 按正式章节身份读取前情和上一章结尾；章号冲突、重复来源及损坏元数据继续报告上下文缺口。
- 统一卷纲和细纲副本的来源选择，再截取上下文窗口，减少不同副本内容混用。
- 修复故事模拟、访谈记录和草稿的错误提示归属：成功重试保留旧消息的原到期时间，旧回调不会误清后来发布的错误。
- 恢复历史分析记录时补齐取消判定，防止已取消的恢复操作更新当前界面。
- 更新测试与静态检查依赖的安全修补，并同步锁文件。

### 交付与发布节奏

- 源码来自独立准入的增量修补：`a5959c68a497caf7b1f5bb0ad49bb44ae7f5e345`（tree=`c072c29387ce413210338ba64dc3c004a62256db`）。Windows 发行采用单个新 tag 的既有构建流程。书稿质量验收按全书流程单独执行。
- `thirty-day-stable`：依据用户于 2026-11-19 授予的完整 Goal 执行和方案签署权限，协调者为当前已独立准入的源码修补选择 v2.27.5 Windows 交付。源码捕获：a5959c68a497caf7b1f5bb0ad49bb44ae7f5e345（tree=c072c29387ce413210338ba64dc3c004a62256db），包含已审历史上下文/纲目选择、错误消息归属、分析历史取消守卫、依赖审计修补及正式章节 reader 身份与错误处理修正。2026-11-19 Asia/Tokyo 的只读 Release 列表共 91 条；按现行 check-release-cadence.mjs 同源算法预测，本版发布前 30 天 stable 18 个（含预测候选，既有 17 个；上限 4），触发 thirty-day-stable。此数值是预测，真实 candidate publishedAt 下必须重算；该周与该日尚无其他 stable，因此不登记 weekly-stable 或 same-day-duplicate。仅豁免 thirty-day-stable，必要工程门、主干、签名、活跃目标资产和真实更新重启验收照常执行。用户授权协调者代签，未声称用户亲自审阅这份具体版本差异。

## [2.27.3] - 2026-11-15

> 日期口径：2026-11-15 是已批准的**最早计划发布日**；实际发布时间以 release 回读为准，本节不预支发布时间。

### Fixed

- 修复（由 `6f4db0d6` 交付）：采纳章节草稿复用了同一个选中文件路径，编辑区的装载 effect 因此不重跑，面板继续显示采纳前的正文，而磁盘上的正式章已经变更。现在三个既有组件共用一套自有写入协议：单调递增的采纳令牌把额外重载限定在采纳路径上；采纳写入被排到 accept **之前**（而非之后）；在途写者按受影响路径排队（FIFO），只有读回 refs 落定后才释放归属；未保存正文/标题快照在写入准入**之前**取得（而非等旧 tail 落定之后）；已确认但目标路径发生迁移的请求按新目标重新确认，而不是继续作用在旧路径上。
- 修复（由 `6f4db0d6` 交付）：失败与生命周期边界不再丢未保存输入。成功的读回先安装 refs 再消费旧恢复正文；读失败保留 dirty 正文、raw 标题与原错误，不用通用提示替代，也不渲染进别的章；释放写租约或重新挂载面板，不会把上一次的成功变成允许丢弃本次失败的许可。
- 该修复未改动的部分：`chapter-draft-dock.tsx`、accept 链（`draft-manager.ts`）、`chapter-save-strategy.ts`、Rust 写盘层（`fs.rs`）与 Draft-first 边界；无新 store、无新状态权威、无新依赖、无 i18n 或样式改动，普通切章与「保存为终稿」的既有行为保持不变。

### 装配范围（无新功能）

- 本版把已独立接受、已落在 `smith/master` 但不在 v2.27.2 安装包里的 R6 源码修补装进真包：`6f4db0d6`（五份手写源码/spec）、`c832e2f3`（脚本生成的 module-atlas）、`0291b841`（决策记录）。按已接受状态复用，不重做、不新增功能、不改门或阈值。
- 源码域复核范围：一次 fresh 只读复核覆盖原协调的七条路径 7/7、0 跳过，在已批准的源码域内未发现材料性缺陷（`approve_scoped`）。它**没有**复核，本节也**不**宣称：全体正式写者（`chat-panel.tsx` 的深层草稿采纳路径不在本协调器内）、跨进程或外部窗口的写序、以及真实应用内的端到端时序。

### 发布节奏豁免（已登记）

- `weekly-stable`：ISO 周 2026-11-09 已有 v2.27.0、v2.27.1、v2.27.2 三个 stable，本版令该周为 4，超出「stable：每周 ≤1」。用户已明确批准登记豁免（`approvedBy=user`，`approvedAt=2026-11-15`）。
- `thirty-day-stable`：发布前 30 天 stable 已超上限 4，属历史连续高频发布的累积结果，不是跳过工程门禁。用户已明确批准登记豁免（`approvedBy=user`，`approvedAt=2026-11-15`）。
- 未列入 `release-cadence-exemptions.json` 的规则照常判定：`same-day-duplicate` 本次未登记（也不声称其触发或豁免，将在提升时按真实 candidate `published_at` 重新判定）；主干 / 签名 / 活跃目标资产齐全 / 必要工程门 / 真实安装更新重启等硬门一律不变。本版豁免事由是普通源码修补交付，明确不属于资产补齐，也不是旧 v2.27.2 资产的 fix-forward。

> 说明：本节只描述源码层装配与源码域复核；tag 触发的 CI 真包、其签名与 manifest、以及安装 / 更新 / 重启验收仍未验证，不因本节而视为包级验收已通过。章节侧宣称（L9 等）不适用于本次纯应用发版 —— 本次未跑章节评分 / writer / 门控重跑，也未改正文、canon 或记忆；整体 G5 / L9 仍未达成，空的 anti_ai pass 不等于「反AI已验」。

## [2.27.2] - 2026-11-12

> 日期口径：2026-11-12 是已批准的**最早计划发布日**（JST 2026-11-12 00:00 = `2026-11-11T15:00:00Z`）；实际发布时间以 release 回读为准，本节不预支发布时间。

### Fixed

- 修复（由 `0cf0815c` 交付）：机械层角色行为检测产出的 type `character_behavior` 不是已登记的审计维 id，门控解析因此落到保守的 `quality`（P2）缺省分支 —— P1 的 Anti-AI finding 被 Anti-AI 门当作 clean，同时又污染 P2 的题材 warn 到 fail 计数。现在一张非导出的生产者别名表在查表之前把该 type 归一到规范维 `behavioral_repetition`，门归属重新唯一由 `GATE_MAPPING` 决定，不硬编码门键。raw finding 的 type / severity / evidence / suggestion、分组优先级、体裁阈值、repair severity 与 Draft-first 边界均未改；CORR-108 历史别名数组字节不变；unknown / empty / near-miss 仍回落 `quality`。

### 装配范围（无新功能）

- 本版把已落在 `smith/master` 但不在 v2.27.1 安装包里的三项交付装进真包：P1 角色行为路由归一（`0cf0815c`，随附 module-atlas 重生 `5f71a7fe`）、README 交付元数据纠正（`0eaecdb4`）、公开质量门与平台覆盖声明纠正（`13b37dc5`）。三项按已交付状态复用，不重做、不新增功能、不改门或阈值。

### 发布节奏豁免（已登记）

- `weekly-stable`：ISO 周 2026-11-09 已有 v2.27.0（2026-11-09 发布）与 v2.27.1（`2026-11-10T22:22:42Z` 发布）两个 stable，超过「stable：每周 ≤1」。用户已明确批准登记豁免（`approvedBy=user`，`approvedAt=2026-11-11`）。
- `thirty-day-stable`：发布前 30 天 stable 已超上限 4（v2.27.1 登记时用同源算法实测为 23 个），属历史连续高频发布的累积结果，不是跳过工程门禁。用户已明确批准登记豁免（`approvedBy=user`，`approvedAt=2026-11-11`）。
- 未列入 `release-cadence-exemptions.json` 的规则照常判定：`same-day-duplicate` 本次未登记（也不声称其触发或豁免）；主干 / 签名 / 活跃目标资产齐全 / 必要工程门 / 真实安装更新重启等硬门一律不变。本版豁免事由是普通源码修补交付，明确不属于资产补齐。

> 说明：本节只描述源码层装配与其库测试结果；新版本安装/升级后的 MCP 回读仍未验证，不因本节而视为包级验收已通过。章节侧宣称（L9 等）不适用于本次纯应用发版 —— 本次未跑章节评分 / writer / 门控重跑，也未改正文、canon 或记忆；整体 G5 / L9 仍未达成，空的 anti_ai pass 不等于「反AI已验」。

## [2.27.1] - 2026-11-11

### Fixed

- 修复：应用内 MCP 的 `app.status` 一直自报 `readOnly: true`。该字段此前是硬编码常量，拿到写授权的会话读到的仍是「只读」，与权限闸门的实际放行相反。现在 `readOnly` 如实表示**本次请求**的有效 scope 是否只读，并同时返回 `scope`（`read` / `settings` / `project` / `auto` / `full`）——`readOnly: false` 只说明该会话有某项写授权，**不**代表可直写正文（那仍是 `full` 的逐会话授权）。caller scope 由请求局部上下文带入，共享的服务端上下文保持只读基线、不会被某个会话的授权污染；权限检查、工具 `required_scope`、审计与快照路径均未改动。
- 修复：`chapter.write` 的工具描述写「写到 `.novel/drafts`」，与章节草稿的实际目录 `.qm-drafts` 不符（`.novel/drafts` 仍是合法的记忆草稿区，不受影响）。现在描述指向 `.qm-drafts`，`required_scope` 仍为 `project`。

### 发布节奏豁免（已登记）

- `weekly-stable`：本 ISO 周（2026-11-09 起）已有 v2.27.0（2026-11-09），v2.27.1 令该周 stable 计数为 2，超出「stable：每周 ≤1」。用户已明确批准登记豁免（`approvedBy=user`，2026-11-10）。
- `thirty-day-stable`：自 2026-10-12 起累计 23 个稳定版，发布前 30 天 stable 23 个（上限 4），属历史高频发布的累积结果，不是跳过工程门禁。用户已明确批准登记豁免（`approvedBy=user`，2026-11-10）。
- 未列入 `release-cadence-exemptions.json` 的规则照常判定：`same-day-duplicate` 本版未触发（2026-11-11 与前一 stable 2026-11-09 不同日），因此未登记豁免；类型 / lint / 测试 / 签名 / 安装 / 主干等硬门一律不变。

> 说明：本节只描述源码层修补与其库测试结果；新版本安装/升级后的 MCP 回读（`app.status` 的 `scope` / `readOnly`、`tools/list` 描述）仍待真实安装包验证，不因本节而视为包级验收已通过。

## [2.27.0] - 2026-11-09

### Added

- 新增：MCP 一窗口全流程 —— `auto` 会话档加 5 个编排工具。外部会话只需一次授权就能起章、查状态、读记忆、写记忆与直写正文，工具真正注册进 `generate_handler!`（此前只活在文档里），`auto` 档的断言也按实际授权口径重写而不是自说自话。
- 新增：深章任务把成品正文落到 `.qm-drafts` 草稿并回 `artifactPath`。此前 4k 字的产出只在内存里停一会就散掉，外部调用方拿到的 `taskId` 什么也换不回来；现在任务终态就带着可采纳草稿的落点与字节规模。
- 新增：`pipeline.status` 投影补 5 个字段（`kind` / `phase` / `advanced` / `advancedCount` / `artifactPath`）。老字段一个没动，调用方不必再靠猜 `stage` 字符串判断任务类型与推进幅度。
- 新增：普通草稿坞采纳后按设置回填记忆，并把结果分四态如实呈现（成功 / 配置跳过 / 无模型跳过 / 失败），跳过与失败不再渲染成绿色成功块。
- 新增：草稿持久化 `partial` 标记。被传输超时截断的部分稿此前与完整稿在采纳点毫无区别，现在草稿坞在列表项与确认块各给一条警示，采纳与否仍由你决定。
- 新增：`workflowMode` 映射到管线真实深度开关。快速 / 标准 / 严格三档此前只是 UI 状态，现在真的改变深章管线走多深。
- 新增：参考池再重建，corpus 从 6 扩到 7（DEBT-20261108-08 结项）。

### Changed

- 变更：LLM 请求头超时默认值从 20s 抬到 60s，`auto` 档的授权按钮补齐中英文案。慢模型不再在拿到首字节前被判死。
- 变更：审查阶段超时改为可配，长章节生成与审查不再共用同一个短上限。

### Fixed

- 修复：采纳草稿覆盖既有正式章时会抹掉它的 frontmatter（`type` / `chapter_number` / `chapter_status`），页面因此降级成非章节页，后续记忆回填在真实路径上永远失败（判 `not_chapter`）。现在只换正文、保留原 frontmatter；目标章不存在时行为不变。
- 修复：frontmatter 前夹了脏行的页，采纳时会连带删掉那些前缀行。现在按 frontmatter 的实际位置切出前缀一并保留。
- 修复：容量类 503（`no_healthy_account` 等）不再一次就失败，改走有界退避重试；传输层配置缺项时回退到默认值而不是直接抛错。
- 修复：传输停滞判定只认自然语言 `name`，HTTP provider 的 partial-preserve 分支实际不可达。现在结构化字段同样认。
- 修复：`cargo test` 在两种 cwd 下都能跑（`src-tauri` 内与仓库根）。

## [2.26.5] - 2026-11-07

### Added

- 新增：设置页补齐 3 个「有消费点、无控件」的字段 —— `autoPlanningEnabled`（默认开，对齐消费点 `deep-chapter-context-assembly` 的 fail-open 语义）、`residualCampaignIncludeFreezeChapters`（紧邻 `residualCampaignEnabled`，封印章走常驻可见提示）、`journalTtlMs`（留空即不写该键，绝不写 0，写入前过 `sanitizeJournalTtlMs`）。三个字段默认值未改动，零行为变更，中英文成对补齐。

### Changed

- 变更：覆盖率门禁从 80 / 75 / 80 / 80 棘轮到 statements 99.9 / branches 97 / functions 99.5 / lines 99.9。此前门禁长期恒红，本轮覆盖率战役后实测 99.99% / 97.55% / 99.80% / 99.98%，`npm run test:coverage` 恢复常态化绿。statements 的天花板是 99.99% 而非 100%：`src/lib/novel/deep-chapter-review-repair.ts` 有 7 条语句被 `p1-dedup-016`（ISS-20260708-016）回归护栏禁止加 ignore，且该块的「结构性不可达」结论已被实测证伪 —— 正确处置是补 resume 路径用例，不是抑制。
- 变更（破坏性）：`NovelConfig` 删除 `writingModel`，并清掉两个真死字段 `decayEnabled` / `supersessionFilterEnabled`（接口 53 → 50 字段，`DEFAULT_NOVEL_CONFIG` 51 → 48 键）。`writingModel` 一直没有生产写入口（`model-resolver` 的 writer / reviser 映射改走会话模型，`deep-chapter-route-shell` 的 `configuredWriting` 一并移除，i18n 零引用死键删除），线上行为零变化；旧项目里已有的该键按「接受切换 + 留痕 + 告知」处理，设置页显示被丢弃的原值并说明正文现在始终使用 AI 会话当前模型。

### Fixed

- 修复：主控轨迹快照的读回端只恢复 `entries` / `savedAt`。现在 `activities` / `finalText` / `goal` / `ok` / `stopReason` / `roundsUsed` 六项全部读回（写侧零改动，问题在读回端），并且「快照不存在」与「快照存在但那次没有阶段事件」不再共用一句假空态文案。
- 修复：agent 装配层两处接线缺失 —— `load_context` 从未注册、`list_outlines` 默认章号恒空，现在装配层就地推导 taskRoute 并注入 virtualToolContext（不新增 prop、不造第二套规则）；`planBlueprint` 三处一次接线（生成入口 → 工作流 → 提示词与阶段 2 任务书，并纳入 stageJournal digest），不再只是工具描述里的空承诺。
- 修复：确定性工具武装在真实主路径不生效 —— `requiredToolsOnce` 现在确实拿到 `resolveRequiredToolsOnce()` 的返回值。同时补上路由本体缺口：原 patterns 全部 ^ 锚定动词，匹配不到以「为」开头的章节页交接文案「为「第N章 X」生成本章草稿」，该目标因此被当普通对话而不武装；武装判定改为结构化 `gateIntent` 加路由本体识别的正则，不再在装配层做文本猜测。
- 修复：设置页「正文写作模型已被丢弃」告知横幅在生产环境永不渲染 —— 留痕写侧用人类可读作用域串做 key、读侧用裸项目路径查，两者不可能相等。key 契约统一由 `noticeKeyForProject()` 产出（归一化路径与尾斜杠，无路径落 `__global__` 哨兵），并补走 `loadNovelConfig` 的跨模块用例钉住写读对齐、项目间隔离与全局哨兵。
- 修复：模块热度快照读盘不校验元素，盘上一条脏记录就让热力图视图永久崩溃且不自愈。现在读盘侧逐条过滤（`path` 为非空 string、`at` / `ms` 为有限 number、`detail` 为 string），坏条目丢弃而非整份快照失效，`fileVersion` 契约不变。
- 修复：nudge 消息形态不变量纠偏 —— 原断言「相邻消息不得同角色」是错的（一轮两个 tool call 就合法产生相邻 tool），收窄为「system 不紧跟 system」，并把 nudge 并入尾部 system，让误传在类型上不可表达。
- 修复：旧写作模型配置被丢弃时的留痕与告知（DEBT-residual-04）与 `module-heat` 读盘加固（A-04）等遗留台账一并清偿，不再有「接受切换但用户不知情」的静默路径。

## [2.26.4] - 2026-11-04

### Added

- 新增：主控 run 页签内的写作设置块 —— 章节目标字数、写前门控模式、审稿模型、场景切分开关、门控后文学打磨，以及新的项目级 `aiWorkflowMode`（快速 / 标准 / 严格）。写入走与设置页同一个 `novelConfig` 落盘入口（`persistNovelConfigPatch`），不存在第二套真源。`writingModel` 按决策不暴露为控件（写作始终用 AI 会话当前模型），只在块内显示一行说明。
- 新增：主控 drafts 页签的「采纳」动作 —— 走与章节草稿坞同一个 `acceptChapterDraft` 实现，保留两步确认（第一步只解析目标并探占用，零写盘），采纳后可选记忆回填并回报结构化 ingest 结果。
- 新增：主控 live 页签的「重跑门控」动作 —— 调用深章门控评估（判定仍归 `buildDecisionGates` 唯一真源），按门渲染通过 / 失败 / 跳过；未评估的维度与门如实落「跳过」，不出假通过。
- 新增：主控 activities 观测通道与轨迹投影 —— 深章阶段产出、共识写作（席位 / 互评轮次 / 胜出稿 / 失败席位）、章节标题生成、采纳后的记忆回填四项接进 trace 与 live 页签。快照升 `fileVersion: 2`，v1 旧快照仍可读。
- 新增：`docs/decision-log/20261104-mainctl-3tier-powers.md` 记录本轮三档权能（配置 / 触发 / 观测）的决策与不变量。

### Fixed

- 修复：`autoGenerateChapterTitle` 从「恒真」变为真开关。此前 `generateChapterTitle` 零生产调用方、`autoGenerateChapterTitle` 零消费者，提示词里的标题要求恒开。现在仅在开关打开且正文没有富标题时才生成标题，任何异常降级为朴素「第N章」且不阻断正文，提示词侧的标题要求跟随同一开关。

## [2.26.3] - 2026-11-04

### Changed

- 变更：去掉应用名重复。无边框改造后顶栏（TitleBar）是唯一窗口外框、已显示「Niko Buddy · 项目名」，侧栏顶部的品牌块不再重复「Niko Buddy」文字；该按钮保留 logo 作为「章节列表」折叠开关，并补 `aria-label` 让无可见文字时仍可被读屏识别。
- 变更：「总字数」显示加清晰。由 12px 低对比灰字改为独立数据块 —— 13px、`font-medium`、`tabular-nums`、`text-foreground/80`，并加 `bg-muted` 内边距底色；标题行对齐由 `items-baseline` 改为 `items-center` 以适配该块。字数统计口径与文案（`总字数：N字`）未变，`buildChapterTotalWordCountLabel` 契约保持不变。

### 发布语义

- 变更：发布语义 **stable**。2026-11-04 由用户批准（登记 `weekly-stable` / `same-day-duplicate` / `thirty-day-stable` 三项节奏豁免）。

## [2.26.2] - 2026-11-04

### Fixed

- 修复：v2.26.1 的无边框窗口在真机上不生效，仍显示两条标题栏。根因是 `tauri-plugin-window-state` 默认 `StateFlags::all()` 包含 `DECORATIONS`，启动时用持久化的 `decorated` 值调用 `set_decorations()`（插件 `lib.rs:185`），把 `tauri.conf.json` 的 `decorations: false` 覆盖回 `true`；老用户的状态文件（`<config-dir>/.window-state.json`）里存的正是 `decorated: true`，所以配置改对了、真机仍是有边框。现在把 `DECORATIONS` 从恢复集里排除 —— 窗口装饰属静态配置，不该被运行时状态恢复。

### Changed

- 变更：发布语义 **stable**。2026-11-04 由用户批准（登记 `weekly-stable` / `same-day-duplicate` / `thirty-day-stable` 三项节奏豁免），使已装 v2.26.1 的用户可通过应用内更新器自动升级。

## [2.26.1] - 2026-11-03

### Fixed

- 修复：主窗口的 `decorations` 从未在 `tauri.conf.json` 中设置（默认 `true`），而应用内 `TitleBar` 自带最小化/最大化/关闭按钮、本就按无边框窗口设计 —— Windows 因此又绘制了一层原生标题栏，应用名、项目名与三个窗口按钮各重复一次。
- 修复：应用内顶栏的最小化/最大化/关闭按钮此前**完全无响应**。`core:window:default` 只放行读取类命令，`minimize` / `toggle_maximize` / `close` / `start_dragging` 都不在默认集，而 `capabilities/default.json` 只显式给了 `allow-set-title`；`win()` 外层的 `try/catch` 把权限拒绝静默吞掉了。

### Changed

- 变更：主窗口改为无边框（`"decorations": false`），顶栏根元素声明 `data-tauri-drag-region="deep"` 承担拖拽与双击最大化/还原；边缘拖拽缩放不受影响（tao 在 `RESIZABLE` 时始终保留 `WS_SIZEBOX`，`WM_NCHITTEST` 分支专为无边框窗口给出边缘/角落缩放光标）。
- 变更：`capabilities/default.json` 补 `core:window:allow-start-dragging` / `allow-minimize` / `allow-toggle-maximize` / `allow-close` 四个权限。
- 变更：代价已知情接受 —— 失去 Win11 悬停最大化的 Snap Layouts 与标题栏右键系统菜单；无边框窗口在 Win11 下为直角且无系统投影。
- 变更：发布语义 **stable**。2026-11-03 由用户批准直接发稳定版（登记 `weekly-stable` / `same-day-duplicate` / `thirty-day-stable` 三项节奏豁免），使已装 v2.26.0 的用户可通过应用内更新器自动升级。

## [2.26.0] - 2026-11-03

### Added

- 新增：应用内 MCP 控制面 P0–P3 全量交付。axum 0.8 回环监听 + `Authorization: Bearer` 鉴权 + MCP `2025-06-18`，**默认不启动**、工具注册表编译期静态登记。共 17 个工具：`ping`、`app.status`、`settings.schema|list|get|set`、`project.state`、`chapter.list|read|write|write_direct`、`canon.query`、`memory.write`、`pipeline.run_chapter|status`、`gate.run`、`undo_last`。
- 新增：会话分档 `SessionScope`（read / settings / project / full）。`full` 只能**逐会话**显式授权、可随时吊销，且**不能**在 `mcp_server_start` 授予；`effective_scope(id)` 是唯一权限闸门入口。
- 新增：`settings.set` 写入 + append-only 审计日志；`chapter.write_direct` / `undo_last` 直写走 `direct_write`，顺序固定为「权威矩阵判定 → 开审计 → before hash → 快照 → 原子写 → after hash → 裁剪 → 写审计行」。
- 新增：直写快照与回滚。`.novel/snapshots` 存「原始字节 + meta」双文件，保留上限 50 份 / 7 天，索引 0 永不裁剪；`existed=false` 的回滚语义是删除目标；还原前后双校验。
- 新增：设置页「外部控制」——总开关、会话可见性列表、逐会话「完整写入」授权徽标与吊销按钮（授权/吊销不重启监听）。
- 新增：写入权威矩阵 `ExternalAgent` 来源与 C-008 / C-009 约束；`AUDIT_CAN_BE_DISABLED=false`，快照仅对 `ExternalAgent` 的 Canon / Reference 目标强制。

### Changed

- 章节列表改为按文件名中的章号排序（此前按字典序，第 10 章会排在第 2 章前面）。
- 状态桥响应超时放宽到 15s；切换 scope 触发的端口重绑改为 20×100ms 有界重试，避免 `10048`。
- `memory.write` 在 P2 档改为**明确拒绝**（应用没有记忆草稿审阅入口），P3 `full` 档才允许直写。
- 草稿路径统一复用写入器常量 `DRAFTS_DIR`，不再各自拼字符串。
- 管线动态视图不再压缩宽度，改为纵向滚动；限制放大层级、隐藏数量可见。
- 变更：发布语义 **stable**。v2.26.0 先以 prerelease 发布，2026-11-03 经用户批准提升为 Latest 稳定版（登记 `weekly-stable` / `thirty-day-stable` 节奏豁免），使已装 v2.25.2 的用户可通过应用内更新器自动升级。

### Fixed

- 修复：`chapter-window.ts` 的 `env` 默认参数裸用 `process.env`，而 WebView 没有 `process` 全局、默认参数在调用时求值，导致深章管线走到评审阶段必抛 `ReferenceError: process is not defined`。此前每次真机跑深章都在更早的 provider 401 处失败，从未走到评审，该崩溃一直潜伏。新增 WebView 回归用例。
- 修复：权限不足的错误文案尾部多余空白。
- 修复：IPC 注册面 / 调用面对账长期红 2 条——状态桥回传命令名改回字面量，`STATE_RESPOND_COMMAND` 常量删除。

## [2.25.2] - 2026-11-02

### Added

- 新增：GitHub 私有仓同步备份三原语真机验收。`GitHubTarget` 覆盖 ≤1MiB 单 PUT（contents API）、>1MiB 分片（Git Data API blob→tree→commit→ref）、列举三路径；新增 env-gated 真机往返测试 `github_live_push_pull_roundtrip`（默认 `#[ignore]`，CI 不联网不执行），已用一次性私有仓验证两个对象真实落库并回读一致。
- 新增：同步冲突逐项决策链（`sync_apply_per_item_decision` + `sync_target_decision.rs`）。默认终态恒为 `keep_both`；`pick_mine`/`pick_theirs` 需显式用户动作；无 base 时仅允许 `keep_both`（UI 禁用其余选项）。`base_available` 如实反映基线可得性，方向记为 `refused` 而非静默降级。
- 新增：`snapshot-scanner.ts` 批次范围快照。以 `missing_optional_field` / `missingOptionalField` 表达「字段缺失」语义，不再用 revision 冒充字段版本。
- 新增：缓存命中 harness（`cache-hit-harness.ts`）三层口径分离。理论层（字节级最长公共前缀）、模拟层（`simulated: true`，显式声明不是线上口径）、线上实测层（`liveMeasured`，仅由真读上游 `usage` 产生；`runCacheHitHarness()` 恒为 `null`，未测时不产出任何数字）。
- 新增：同步备份功能文档（`docs-site/src/content/docs/features/sync-backup.md`）与两份决策日志（`20261102-ralph-sync-cache.md`、`20261102-sync-conflict-semantics.md`）。

### Changed

- 变更：G6 跨章稳定前缀缓存。`ContextPack` 新增 `canonRulesBase`（可选，项目级不变基线）；稳定缓存段放 base、动态段只放 temporal 增量，使同一项目跨章节的稳定前缀字节一致、上游前缀缓存可真正命中。切分收敛为 `splitCanonRules()` 单一真源，两侧共用同一 `trim` 归一化；base 不是前缀时**清空稳定段**（宁可零缓存收益，绝不重复渲染规则）。`STABLE_PREFIX_VERSION` 1→2。
- 变更：`RESERVED_CANON_RULES_CHARS` 改口径为参考阈值。模块不再从 `maxCtx` 扣减该值，注释与文档同步说明；既有 5%/50%/15% 配额未动。
- 变更：发布语义 **stable**。v2.25.2 先以 prerelease 发布，2026-11-02 经用户批准提升为 Latest 稳定版（登记 thirty-day-stable 节奏豁免），使已装 v2.24.1 的用户可通过应用内更新器自动升级。

### Fixed

- 修复：G7 缓存块零截断。`trimSystemMessagePreservingCachedBlocks` 保留带 `cacheControl` 的缓存块（稳定前缀含世界规则 base）零截断，只压缩非缓存动态块；字符串形态 system 消息仍走通用裁剪，避免破坏 400 超额重试路径。
- 修复：`check-consistency` 的 IPC 命令解析对 CRLF 不宽容。命令属性与 `fn` 之间存在其它属性（如 `#[allow(clippy::too_many_arguments)]`）且文件为 CRLF 换行时，`#[tauri::command]` 后接 `
` 的匹配失败，导致命令被误判「无定义」；改为 `
?
` 后 14/14 通过（是修复漏检，不是放宽门禁）。
- 修复：同步配置校验（B1）。`validateSyncConfig` 的 github 分支改用 `GITHUB_CREDENTIAL_REF_PREFIX` / `isGitHubCredentialRef`，杜绝把非 GitHub 凭据引用误当合法配置。
- 修复：凭据目标解析（F-001/F-005）。`CloudBackupPanel` 走 `resolveCredentialTargetForDomain(GITHUB_SECRET_DOMAIN, …)`；冲突选项渲染如实反映可选性。

## [2.25.1] - 2026-11-01

### Added

- 新增：统一状态总览页（`statusDashboard` 视图）。五维只读聚合（人物关系/场景/人物状态/伏笔/正史）：全量口径主行 + 视图过滤次行；canon 非 Tauri 环境渲染 degraded-empty；伏笔行 60 行封顶；无项目空态。
- 新增：图谱侧边栏维度开关组。10 维 checkboxes 只写私有 hiddenTypes（additive），直驱图谱画布显隐；mode preset 保持 `allowedNodeTypes` 权威；左侧导航 shen 组 primary 入口，中英 i18n 键齐备，开关可聚焦 + 命名 a11y。
- 新增：主控大屏 P1 转译拓扑（视频 10 层蓝图阶段一）。有参考阈值（仅显式范文 ID/拆书报告触发 B 路仿写分支，其余直写 A 路）；A 大纲直写默认主路，B/C/D 以分支桩 + 回落逻辑存在；四形态分支（章回正文/卷纲合集/设定集/出版导出包）只展示不新增真源；能力池以 12+8 泳道矩阵 + 6 库 + skill 全集呈现；控制台保持只读投影。

### Changed

- 发布语义：**prerelease**（内测渠道先行，Latest 稳定版仍为 v2.24.1）。

## [2.25.0] - 2026-11-01

### Added

- 新增：结构化大纲侧车存储 `outline-model-store.ts`。提供 `.novel/outline-model.json` 单文件读写与注入式依赖；内置三道根形状防御闸（拒绝无 schemaVersion、无 volumes、无关 JSON 等损坏形态），损坏侧车恒返回 `{ model: null, error }`，绝不回退空大纲覆盖坏数据；保存前强制执行 `validateOutlineModel` 闸；严格采用无尾随换行格式保证 digest 稳定一致。
- 新增：大纲 Schema 迁移机制 `OUTLINE_MODEL_MIGRATIONS`。包含首个真实 v1→v2 迁移（补齐章级 pov 字段），执行在模型校验之前，确保老版本历史大纲无缝平滑升级。
- 新增：上下文工程消费者双轨接线（源 A 字段寻址）。`context-engine.ts` 的 `selectActiveEntities` 优先通过 `flattenOutlineChapters` 寻址大纲侧车的 `chapter.entities` 字段；恰好 1 命中且 entities 非空时直接采信，0 命中、≥2 歧义或 entities 为空数组时安全回退至旧文本扫描路径，同时保持 `pack.outline` 长文本喂入 prompt 兜底。
- 新增：解析器增强与置信度真实化（`outline-model-parse.ts`）。支持四类前缀识别、序章/楔子/引子/终章/番外等特殊章识别、粗体行内字段标签识别；章号夹取不复用合并既有章（修复第零章与第一章正文吞噬问题）；置信度分档扩充为 high/medium/low 三档 + `confidenceScore` (0..1) + `signals` 细粒度指标；分母改用真实章数；断言通过变异测试具备可证伪性。
- 新增：治理登记与架构规范。`projections-registry.ts` 登记 `outline-model.json`，根据读侧已接/写侧未接现状如实标记为 `orphan: true, consumer: "internal"`；模块索引 atlas 校验通过；决策日志沉淀 OL-P1-1..7 及挂起债务清单。

### Changed

- 发布语义：**prerelease**（内测渠道先行，同日遵守 weekly ≤ 1 / same-day duplicate = 0 节奏硬检）。

## [2.24.1] - 2026-11-01

### Added

- 新增：标签网格限流 `labelGridCellSize`（默认 90、聚焦 110、全部 40），限制同一网格内的标签数量，缓解中心区文字重叠；悬停与选中仍强制显示标签。
- 新增：边线层级回归契约——任何密度档下 `maxEdgeSize` 必须小于 `baseNodeSize`、`maxEdgeAlpha` 小于 0.4；强度滑块上下限断言 40/200，置灰边尺寸断言为常态减半。

### Fixed

- 修复：密集图谱里边线叠成黑网，压住节点颜色与标签。根因是边宽基准过大且被强度放大（大图档 0.2~1.2px、默认强度 180% → 实际 0.36~2.16px，与节点基准 4px 同量级）。现改为大图 0.12~0.75px、中图 0.16~1.0px、小图 0.22~1.2px，默认强度降到 100%；节点基准同步上调（大图 4→5、中图 5→6，上限 14→15 / 17→18），重建「节点为主体、边为背景」的层级。
- 修复：强度滑块只能调粗、不能调细。区间由 min=100/max=260 改为 40~200（默认 100），读取夹取同步放宽；存量用户的 180% 仍在新区间内继续生效。
- 修复：置灰边反而比常态边更粗。`edgeReducer` 里 dimmed 固定 `size=0.3`，在细线基准下会盖过正常关系；现改为按常态边减半并带 0.06 下限。
- 修复：仅改基准尺寸对已安装用户无效。旧实现把默认强度 180% 在组件挂载时就写进 localStorage，用户读回的仍是 180%；边宽基准下调后旧键数值已不是同一语义，故存储键重基为 `lk-graph-edge-strength-v2`，统一落到新默认 100%，需要更粗可在「线条设置」里重调。

### Changed

- 改进：边透明度上限按密度档下调（大图 0.25→0.20、中图 0.34→0.26、小图 0.42→0.32），下限 0.14→0.08，弱关系不再被叠成实线，密集区不再因叠加而发黑。
- 发布语义：**stable**。

## [2.24.0] - 2026-11-01

### Added

- 新增：图谱节点关系抽屉。点击任一节点，右侧列出该节点信息与**全部**直接关联关系，入边/出边分组，每项带关系名与对端类型徽章；点关系项即选中并飞入对端节点。数据源取全量图而非当前视图，与头部连接数口径一致；关系项 key 含关系名，同一对端有多条关系时不再丢行。
- 新增：选中态 1 度高亮与置灰。选中节点与其 1 度邻居高亮、其余节点与无关边置灰；点击画布空白取消。高亮复用既有 insightHighlight/dimmed 通道，不新增着色器程序；选中与图例批量高亮互斥，任一入口开启即关闭另一套。
- 新增：图内节点搜索与飞入定位。模糊匹配按相关性分档（全等 > 前缀 > 子串 > 仅类型），同级按连接数降序；支持 ↑/↓/Enter/Escape 与外部点击收起。选中结果后同步切焦点并飞入居中，布局 tween 落定后按最终坐标再校正一次。

### Fixed

- 修复：关系抽屉遮挡缩放控件（改为右侧留出让位）；双击节点跳正文后抽屉不再残留。
- 修复：悬停预览与选中态取交集导致「悬停无反应」。原逻辑只给非邻域节点加置灰、不撤销基准态置灰，选中后悬停选区外节点时对方始终是灰的；现改为悬停集合内撤销置灰、集合外补置灰，悬停始终呈现完整 1 度邻域，离开后按基准态整体恢复。
- 修复：对端被当前筛选隐藏时点关系项无任何反应且无提示；现在该类关系项标注「已过滤」并给出说明。

### Changed

- 改进：抽屉支持 Escape 关闭并把焦点移入面板；搜索框补齐 combobox 语义（aria-expanded / aria-controls / aria-activedescendant），读屏可感知当前活动项。
- 改进：思维导图三个重渲染用例显式放宽超时，消除 CPU 高负载下的已知假红（断言强度不变）。
- 发布语义：**stable**（2026-11-01 用户批准由候选版提升为 Latest 稳定版）。v2.24.0 与 v2.23.1 同属 ISO 周 2026-10-26，按发布节奏硬检（每周 stable ≤1）与近 30 天 stable 上限，两项豁免已登记于 `release-cadence-exemptions.json`（scope 逐条列出规则键）；提升后 `release:cadence` 审 Latest PASS。

## [2.23.1] - 2026-10-31

### Fixed

- 修复：De-AI 另存草稿的文件名不再被当成正规章号。草稿原本写作 `chapter-0001-去AI 味稿.md`，而章号提取在「第N章」不匹配时会回退取文件名里的第一串数字，于是草稿被章节索引、查章号与导出视为与正文同号的章节。现统一为「草稿文件名判定 + 命名常量」双层：草稿判定（`-去AI 味稿.md` / `.draft.md` / `.tmp`）下沉到文件平铺的单一入口，章节索引、章节号查询、导出、重建与全文索引全部自动受益；另存草稿的命名改用同一常量，消除字面量双写。反推大纲的两处章节采样也同步排除草稿。
- 修复：无分隔符的章标题也能解析出序号。「第一章测试」「第10章初见」这类标题原先因强制要求分隔符而不被识别，现在允许标签后直接跟章名；「第三回合」「第二卷」「第3节」等仍然不算章节，不受影响。
- 修复：13 个长期存在的 E2E 失败全部清零。根因是导航改成六组后，次级视图藏在每组「更多 (N)」开关之后才进入 DOM，而测试的展开助手只展开了分组、没有展开「更多」；另有两处用例缺少该助手调用、页内 tab 汉化改名与熔断横幅文案漂移。现于 Windows 与 Ubuntu 两个平台均为 0 失败。

### Changed

- 改进：更新器实测链路已验证到「检查更新 → 发现新版本 → 呈现下载入口」；启动时的静默检查不弹窗，交互式检查入口位于「设置 → 更新日志」。
- 发布语义：**stable**（2026-10-31 用户批准由 prerelease 提升为 Latest 稳定版，使已装 2.22.2 用户可直接自动更新；同周 stable ≤1；30 天节奏豁免已登记；安装包由 tag Release 构建附上）。

## [2.23.0] - 2026-10-30

### Added

- 新增：六维评分结果标明评分模型；同一章节混用不同模型的结果时提示「分数不可直接对比」，建议用同一模型重跑六维。
- 新增：旧版项目目录与新目录并存时自动合并，以新目录为准，同名冲突的旧文件备份到 legacy-conflicts/，失败整体回滚；迁移可回滚。
- 新增：历史备份列表一键恢复；关闭窗口时自动保存立即落盘。

### Fixed

- 修复：Anthropic 开思考时，思考预算不再挤占正文预算（max_tokens = 正文 + 思考，上限 64000）；长章不再被截断后触发扩写补足。
- 修复：切换项目后「继续未完成」按新项目读写会话；在设置里改题材等配置后，深度生成立即用新配置。

### Changed

- 改进：大纲层 thrill 审计与生成提示统一口径，可整本审计；关键词命中不再等同于可指认的爽点链条。
- 改进：快照、向量、写盘等多处独立读写并行化，冷启动构建上下文更快；token 计量校准并显示缓存命中。
- 改进：设置页、草稿闭环与长任务状态反馈、导航与表单可访问性（Label 关联、窄窗口对话框宽度）。
- 发布语义：prerelease，不进 Latest。

## [2.22.2] - 2026-10-24

### Fixed

- 故事推演穿帮修复：全局 recentEventDescs 按黑板 observableBy 过滤，agentDecideAndAct、agentDecideAndActWithReact、triggerReaction 三处调用点不再把其他角色 visibility === "self"（conceal/evaluate/observe）或非本人 target_only 事件泄进当前 Prompt。
- 好感度实名化：【你对其他角色的情感】显示真实姓名（对角色[姓名]（ID）：好感度 X），introspect 工具同步；查不到名时回退旧格式。
- 推演原话直通草稿：buildChapterPrompt 支持注入【本节点一手推演事件序列】（轮次 + 角色名 + 动作类型 + 原话内容），台词与关键动作保留推演原话与交锋顺序；推演页透传 timelineEvents。
- 导航提权：故事推演从 maint/secondary 提至 si/primary（紧随导演之后），总量 31 不变，主次分层 15/16 → 16/15。
- 发布语义：prerelease。同日已有 v2.22.1 prerelease（tag 不可变，不移动），本版不进 Latest。

## [2.22.1] - 2026-10-24

### Added

- 控制面真实化：诊断 volumeArc 接卷纲真源（卷号/起承转合/卷内计数，诚实空态），budget 台账累计 stage_metrics（tokenCost/latencyMs/条数）。
- 深色终端拓扑大屏：管线运动驾驶舱挂载主控/实况，CLI 四探针条 + DAG 回放抽屉挂载诊断设置面。
- UX 收敛：导出收进 More（写作台工具条为主入口）；设置三域分存（模型/存储/界面仅保存本域）+ 导入双确认；导出目录选择器（绝对/相对双兼容）。

### Fixed

- 发布语义：prerelease。同日已有 v2.22.0 prerelease（tag 不可变，不移动），本版不进 Latest。安装包仍用 v2.22.0，直到本 tag 的构建附上资产。

## [2.22.0] - 2026-10-24

### Added

- 图谱 Obsidian 式交互：单击聚焦 Ego 子图并留在图谱内连续探图，双击（或右键跳到正文）打开档案页并定位到首标题锚点。
- 写作专注模式：隐藏图标栏与侧栏，编辑区居中窄栏。

### Changed

- 导航分组瘦身；主控收纳为跑流程/收草稿/本章上下文三 Tab。
- README 与文档站补齐图谱交互说明。

### Fixed

- 发布语义：prerelease。同周已有 v2.21.0 stable，本版不进 Latest，不移动任何已有 tag。安装包仍用 v2.21.0，直到本 tag 的构建附上资产。
- 设置数据管理页经由 `@/lib/novel` 桶导入 canon-backfill，消除 boundaries 方向违规（lint 门禁恢复）。

## [2.21.1] - 2026-10-22

### Changed

- 首屏和报告页里的内部英文码改成中文。测试锁定的原文留在无障碍文本里，或把整句断言改成新的中文句子。文件格式名和 AES-256 保持原样。
- 只读报告页先给出下一步；正常诊断收起。
- 当前项目的 Canon 回填处理已发现的全部章节快照，不再停在上一章。不改正文，不补审查门、运行事件或场景文件。
- 巡航接受失败时不再把正文直接写进正式文件。

### Fixed

- 发布语义：prerelease。同日已有 v2.21.0 stable，本版不进 Latest，不移动 tag v2.21.0。安装包仍以下载页的 v2.21.0 stable 为准，直到本 tag 的构建附上资产。

## [2.21.0] - 2026-10-22

### Added

- 仪表盘、确认门、审查、校注、云备份、快照时间线和 PDF 导出复用 StatusChip 与 MeterBar。颜色不是唯一提示；错误文案优先于已确认文案；备份不再画编造清单；时间线只在选中快照时显示对比。
- 暖纸护眼模式；第一小时能写字；热力三要素；入口分组默认折叠；主 Agent 状态诚实化。

### Changed

- 灵魂文档默认按 Markdown 阅读，保留源码切换；Canon 与通用文案去黑话；空态补下一步；浅色主题 muted 文字对比度达到 AA。
- 发布语义：stable。用户于 2026-10-22 批准由 prerelease 提升；同周已有 v2.20.0，weekly-stable 与 thirty-day-stable 豁免已登记。零资产旧 tag 改指到门禁变绿的提交，安装包由该 tag 的 Release 构建附上。

## [2.20.0] - 2026-10-21

### Changed

- 全仓大文件拆分＋重构波（F1–F15，约 -5670 行，零 public API 变更）：graph-view 2198→1119 行冻结、llm-provider 1453→131、wiki-store 1087→468、chat-panel 2900→2731、chat-panel.spec 拆为 test-setup＋4 主题文件（196 用例零损失）。
- 流式性能批刷：chat-store 32ms/1KB 批刷、outline/访谈节流、三路 CLI 后端 24ms/8KB 聚合刷、epub/docx/备份大构建搬入 spawn_blocking（按章真进度）。
- 类型加固与线协议对账：门枚举 TS 运行时元组、canon 未知值回退、serde 加法兼容 alias（proxy/backup/canon/mcp），线协议/持久化 Schema 零触碰。
- 门禁：typecheck 0、cargo 423 绿、vitest 15441 绿/0 红（基线 15413）。
- 发布语义：常规 tag 触发 CI 构建安装包（v2.19.0 未打 tag，本版含其全部内容）。

## [2.19.0] - 2026-10-19

### Added

15 张灰卡占位全部转正为真实只读视图（planned 注册表清零）：

- **WaveA 运行态 3 视图**：实时执行 / 跟进中心 / 创意中心。
- **WaveB 资产库 6 视图**：书架（book-analysis 快照）/ 类型库（CHANNELS 真源）/ 故事模式库 / 标题工作室（种子 schema 校验）/ 风格引擎（挂载零写盘，只读装载）/ 防 AI 规则。
- **WaveC 配置数据 6 视图**：模型路由（只读）/ MCP 管理（启停落盘）/ 工作流（只读）/ 市场雷达（诚实空态）/ 帮助（静态）/ 导出中心（书稿导出）。
- content-area 15 cases + nav 30 项（后随搜索入口增至 31 项），`module-atlas.generated.json` 1077 模块 / 865 可达，`gen:check` 6/6。

### Fixed

- 对抗式审查（grok-4.7 xhigh）对灰卡转正的 BLOCK/MAJOR 修复：六入口 desc 诚实化（只读/预留位/筛选/摘要）、风格引擎挂载改只读装载（写盘仅用户显式切换，spec 加挂载零写盘断言）、genre/bookshelf 删内嵌快照改导入真源、title 种子收窄走 schema 校验。
- 复审残留 MINOR-1~5 清零：工作流标签去“编辑器”暗示、标题种子透传 projectId/modelHint、书架条目 `Pick<BookLibraryEntry>` 绑定＋非负整数校验、mcp/modelRoutes 空态补指引、三视图门标签定案为刻意展示变体（spec 锁定）。

- 发布语义：prerelease（v2.18.1 stable 2026-10-19 在同日，同周 stable ≤1，候选版先走内测渠道；安装包资产由 tag 触发 CI 自动构建，验证通过后提升 stable）。

## [2.18.1] - 2026-10-19

### Fixed

对抗式审查（grok-4.7 xhigh）对 2.18.0 的终局审查判 BLOCK（无 P0），6 条 P1 全部修复：

- **模板占位不再被读成数据**：章纲模板里的 `- 压力级：1-5` 曾被 `(\d{1,2})` 抓成「压力级 1」，风格雷达会显示一个不存在目标节奏；`parsePositionTableFromMarkdown` 的 `parseInt("1-5")` 同样得到 1。现在 loader 用负向前瞻排除「数字+区间符+数字」，表格数值格要求整格匹配数字。
- **资产联动覆盖判定不再自相矛盾**：① 同一行里一条长描述命中就放行整行（另一条未回填的事实被「洗白」）→ 改为全部决定性描述都要覆盖；② 描述被逗号切成两半导致「原文在场却判未回填」→ 整段描述（含标点）原样出现即算覆盖；③ `王` ⊂ `王府` 这类子串端点给出硬结论 → 端点走最长匹配，单字端点记 N/A；④ 空白行不再算「已回填」。
- **单字人物名不再造缺口**：wiki 有「王」、角色状态没有、正文只出现「王府」时，2.18.0 会报 `character_not_in_state`。单字名在中文里无法可靠判人，现在恒 N/A 并列出被跳过的名字。
- **关系候选不再被同框灌满**：同句共现按 C(n,2) 产出缺口且无上限，一句「众人都在场」就能淹没真缺口。现在只判可靠名（多字）、按句内距离排序、上限 20 条并写明截断，且恒定声明「共现只是候选、不做语义判断」。
- **Agent 能力矩阵不再是重言式**：2.18.0 的挂载点用「技能自己的 kinds」反推角色需求，导致「角色需要 X」与「有技能声明 X」永远同时成立，结构上报不出任何缺口。需求侧改为写作出稿管线的固定角色（计划 / 大纲 / 正文 / 审稿 / 改写 / 知识，取技能库既有 7 类 kind）。技能库加载失败也不再被读成「没有任何角色需要技能」。
- **未装载时不画覆盖结论**：技能库未装载时面板曾显示「可用技能：N/A（无命中）」与「被覆盖角色：0」——「无命中」和「0」都是覆盖结论。现在整段 N/A、不涂缺口色、不出缺口节点；资产提取缺口摘要同理（未检查时写 N/A，不写「0 条」）。
- **雷达背景环几何修正**：缺值轴存在时，背景环曾按剩余轴数等分重排，与辐线、数据点错位；现在环/辐线/顶点统一按**有值轴的原始轴位**取角，并新增叉积同向的几何回归测试。

## [2.18.0] - 2026-10-18

### Added

- **动态工作热力图（进行中）**：新面板挂在「主控 Agent」视图内，真源为 `.novel/status.json` 的 `stage_metrics`。按「阶段 × 时间桶」聚合 token / 耗时 / partial 计数，页面可见时 5s 轮询、隐藏时暂停，失败保留上次数据并显式报错（不把失败画成 0）。投影层 `work-heatmap-projection.ts` 为纯函数（`now` 由调用方注入），无时间戳条目单列 `undated`，超窗口条目计入 `foldedCount` 并说明；三条明确 N/A：无章节轴、非实时事件流、无质量分真源。token / 耗时缺值一律 `null`，不聚合为 0。
- **风格 / 节奏雷达（只读）**：新面板挂在「评审中心 → 技法面板 → 风格节奏雷达」页签。半径只放 6 项**机械代理指标**（篇幅 / 对话节奏 / 段落节奏 / 句式变化 / 场景分段 / 开篇钩子，0–100，来自既有 `self-assessment` 机械打分器）。`BookStyleProfile` 的九个风格维度是自由文本、无有限数值范围，只以「目标风格（无数值）」文本列表呈现，绝不编成半径；卷纲定位的压力级 1–5 / 情绪强度 1–10 是另一套量纲，单独作为数字卡片展示，不叠进雷达。无正文 → 不画雷达（不画 0 分雷达）。
- **资产联动一致性只读诊断**：新面板挂在「资产库」视图。`asset-linkage-audit.ts` 纯函数比对三面：① 角色状态复算 hash ↔ relationship 产物 `contentHash`（陈旧 → `relationship_edge_drift`）；② 快照 `relationshipChanges` 是否已回填到角色关系（未回填 → `snapshot_relation_not_in_state`，覆盖判定要求端点同名**且**关系文本片段有实质重叠，避免同名不同事误判）；③ 图谱边缺/多（可选面，未同时提供两侧键则整面 N/A）。资产产物是不可变快照，诊断只列清单不自动改写；关系语义一律 `unknown`，不猜种类；角色状态未装载时整段 N/A，绝不按空集判漂移。

- **Agent 能力矩阵（只读）**：新面板挂在「技能库」侧栏（默认折叠）。`agent-capability-matrix.ts` 把「角色需要的 kinds/stages」与「技能声明的 kinds/stages」取交集，逐行给出可用技能、缺口，并单列「全角色都无人覆盖的能力」与「有技能但无角色需要（冗余候选）」。技能库未装载 → 整段 N/A，不把「没读到」说成「零覆盖」。本面板不生成技能、不改技能库、不决定模型路由。
- **资产提取缺口（只读，续写/拆书共用）**：新面板挂在「资产库」视图。`asset-extraction-gap.ts` 找出①`wiki/entities/characters` 有实体、正文出现、但角色状态里没有的人物；②正文同句出现、但双方都没有关系条目的角色对。每条带章号与截断证据片段，并生成**可直接粘去草稿区**的补充建议（Draft-first：面板不建实体、不改资产）。单字名按最长匹配消歧（「王」不命中「王府」）；世界构建与场景因无结构化真源一律 N/A，不猜实体。

### Changed

- **冗余 A 级精简**：删除 `src/lib/novel/token-estimator.ts`（仅 spec 引用的别名，唯一估算口径已是 `context-compact.estimateCompactTokens`），同步移除 `scripts/verify-niko-buddy-audit-fast.mjs` 中的失效条目。
  - 说明：`src/lib/novel/mod.ts` **保留**——它不是死别名，而是 ADR-34 防火墙使用的主链 barrel（`persona-sidecar-runner.spec.ts` 断言它不导出 sidecar），发版 CI 门禁实测拦下了这次误删。
- **解析器不再编数**：`parsePositionTableFromMarkdown` 对压力级/情绪强度的非法数值格不再默认成 `1`，而是整行跳过（宁缺勿造）。
- **i18n**：新增 `reviewCenter.craftTabs.styleRadar`（zh/en 键集保持一致）。

## [2.17.1] - 2026-10-18

### Added

- **运动热力图（模块接线地图 + 运行遥测 + 分层视图）**：`scripts/gen-module-atlas.mjs` 扫全仓 `src/**` 建 import 图（入口 BFS 判可达，区分 orphan / specOnly / barrel-only），按 12 条主链泳道 + 8 条支撑泳道分类，输出确定性生成物 `module-atlas.generated.json`（无时间戳、字节可复现，纳入 `gen:check` 第 6 项门禁）。运行侧 `module-heat.ts` 纯函数（环形缓冲 / 对数归一 / 未接线分类 / 注入式 sink）+ 节流落盘 `.novel/telemetry/module-heat.json`，埋点接入 campaign-runner、autonomous-incubator、director-orchestrator、chapter-pipeline。呈现侧新增「运动热力图」视图：四色图例、六格统计条、主链泳道热度着色与当前路径高亮、返工回路标记、节点下钻（出入边 / 调用 / 日志）、未接线清单与会话日志。
- **主控 Agent（阶段 1）**：新增「主控 Agent」视图与 `runMainControlAgent`——一句话目标 → 只读工具取证（章节 / 记忆 / 大纲 / 上下文 / 任务路由）→ 起草到草稿区；轨迹收敛为步骤列表并进热力图日志。白名单只含只读工具 + `write_chapter(draftMode)`，Draft-first 边界不变。
- **质量自主迭代闭环**：`quality-iteration.ts` 复用 review-center 六维评分，按「中位 ≥9.0 / 最多 3 轮 / 最小增益 0.1」循环做定向重写，未提升即停并保留历史最佳稿；闭环结果转成 `gate-run` / `retry` / `accept|stage` 运行事件写入 run-event-ledger。
- **运行轨迹与工具证据面板**：主控 Agent 每次运行可回放每一步工具调用（输入摘要、完整结果、耗时、失败原因、语义明细），快照落 `.novel/telemetry/main-control-trace.json`。

### Changed

- 工作台与侧栏新增「运动热力图」「主控 Agent」入口；`workflow-trace` 导出 `AgentWorkflowStep` / `AgentWorkflowDetail` 供轨迹面板复用。

### Fixed

- **章节标题链**：缺失章节名时从大纲 `### 第N章 章名` 补全（修复脚本新增 `--outline-dirs`，默认 dry-run + 自动备份 + 幂等）；写入边界（批量 accept、章节导入）自动归一富标题与单一 canonical H1。

### 仓库卫生

- 本地清理：删除 `.tmp/` 与 `tsbuildinfo` 缓存、一次性分析产物（`ch-dump/`、`ch*-hits.json`、`.tmp-swarm-*.json`）与 UUID 运行残留目录；可视化 / 分析文档归档到 `.workflow/archive-20261018/`。
- 知识库与检索：maestro KG 全量重建、Wiki 健康检查、知识库审计归并。

### 验证

- `npm run typecheck` 0 错误；`npm run lint` 通过（boundaries 5/5 fixture）；`npm run gen:check` 6/6；定向 vitest 全绿（热力图、主控 Agent、质量闭环、轨迹、i18n 键覆盖）。

## [2.17.0] - 2026-10-17

### Added

- **导航与命令面板**：新增命令面板（`command-palette`，键盘优先检索 + 专项用例）与导航真源 `nav-items`；侧栏/工作台/顶栏统一接线，新增章节空态（`chapter-empty-state`）。
- **门控体验**：`ConfirmGateDialog` 错误态与 `GateHost` 可用性降级路径（各配专项 spec），门控不再以静默失败收场。
- **安全入口收敛**：新增 `secret-client`（密钥读写唯一入口）+ 契约用例；新增 `ipc-surface-contract` 用例；`capabilities/default.json` 未挂载能力登记并收口（台账见 `docs/decision-log`）。
- **小说主链**：正典写前门（`canon-pre-write-gate`）、章节保存策略（`chapter-save-strategy`）、正式回填（`formal-writeback`）、锁并发语义（`novel-locks`）、会话状态损坏保全（`corrupt-preserve`）、评审一致性（`review-agreement`）、去 AI 味批量调度（`de-ai-batch`）。
- **工程质量工具**：`quality-gate-97` 系列（preflight / slop / a7-consistency / l9-baseline|pilot|rewrite / reconcile / pack-probe）、`audit-modules`、导入与重写脚本族。
- **文档结构**：新增 `docs/README.md` 文档目录索引（分区 + 维护纪律）与 `docs/arch-decisions.md` ADR 统一索引。

### Changed

- **巨文件拆分（同实现搬迁，零逻辑变更）**：`deep-chapter-generation.ts` 2917→1249、`context-engine.ts` 2426→1456、`deterministic-continuity-engine.ts` 1672→1477、`search-adapter.ts` 1171→1046；`impl >1500` 行文件由 15 个降至 12 个。
- **检索公共层**：新增 `retrieval-source-pipeline.ts`（源权重 / RRF 融合 / 去重代表选择 / 单源超时），`search-adapter` 接入，检索语义与阈值零变更。
- **命名收敛**：新增 `naming-canonical-map.ts`（弧末步骤双轨 + 实体目录三轨唯一映射真源，配一致性守卫）。
- **仓库卫生**：`.gitignore` 补一次性诊断脚本与 E2E/覆盖率产物规则；构建产物与缓存（`src-tauri/target` 39G、`dist`、`node_modules/.vite`、`docs-site/dist`）清理。

### Fixed

- `novel-session-status.twin-structural` 结构守卫误报（锁内变体 `persistCheckpointBaseWithinLock` 未被计数）。
- 章节导入/保存与正式回填路径的多处边界修复（含 `chapter-ingest-store-apply`、`previous-chapters-analysis`）。

### 验证

- `npm run typecheck` 0 错误；`npm run test:mocks` 全绿：**1120 spec / 14647 tests passed**；lint / boundaries / 依赖审计门均绿。

## [2.16.0] - 2026-10-16

### Added

- **自动化闭环**：无头驱动器（headless-runner 薄封装端到端生产）+ 巡航仲裁接线（arbitration-pending 上报 + 命名映射）+ 弧末结算契约层（触发判定 + 事务顺序推导）。
- **晋升收拢**：批量验收经正式晋升通道（状态晋升 + 情绪账本 + promotion 登记，失败降级直写）。
- **结构化记忆**：跨章承接三段式（章号 + 末段收束 + 开端锚点）替代 2000 字盲截断。
- **验证**：55 + 10 用例绿 + typecheck 0 错 + review PASS。

## [2.15.1] - 2026-10-15

### Fixed

- **E2E修复（#208）**：使用引导弹窗 left-14→left-48 避让 w-44 侧栏 + data-testid；tooltip 用例兼容行内文案 +title 语义；5 个 e2e boot 预置 localStorage 关闭弹窗。
- **验证**：CI 6/6 全绿（含 win + ubuntu E2E）。

## [2.15.0] - 2026-10-15

### Added

- **UI柔化**：soft圆角/阴影token（--radius 0.75rem，未改色值）+ 顶栏TitleBar（主题/字号/窗口控制收纳）+ w-44图标文字并排侧栏。
- **字号联动**：layout + 全仓 text-[Npx]硬编码清零转rem。
- **管线**：出箱定稿闭环finalizeManuscript、恢复候选可见化listResumeCandidates、批量管线batch层createBatchChapterPipeline、指纹幂等导入即副本。
- **AI自检可见化**：批量对话框逐行展示规则自检摘要（persona LLM评审保持咨询性原位）。
- **验证**：typecheck 0错；我方域830/830绿；eslint我方0违规；boundaries 4/4；gen:check 5/5。

## [2.14.7] - 2026-10-14

### Changed

- **文档对齐**：README（badge 2.14.6、平台 Windows-only、版本表增 2.14.6 行）+ 文档站下载页（最新版本节 + v2.14.6 更新亮点）。
- **发布语义**：纯文档 patch，无功能变更。

## [2.14.6] - 2026-10-14

### Added

- **J14 历史检索反向溯源 + J15 诊断中心纵切面**：导出→PDF→确认版→Run→源资产→重启一致。
- **R24 实盘平台期接线**：`recommendPostPlateauAction` + 轮唱/复读家族/静默段机械检测，早退点输出诊断驱动的结构手术建议（仅 onThinking 建议，break 路径不变，行为零变更）。

### Fixed

- 小说模式新建项目默认带大纲人物样例章；LLM 默认模型；保存下一章忽略旧章节引用；技能库真实分类；带空格行首章节导入；版本历史补齐。
- **验证**：`npm run typecheck` 0 错误；定向 vitest 全绿；R23-vs-R24 实盘信号对照（复读 7→2）。

## [2.14.5] - 2026-10-07

### Fixed

- **maestro-odyssey 三轮自动化审计整改（20 提交）**：链1/链2/链3 对 novel/编辑器/图谱/设置/导入/备份等表面做 debug/improve/ui 审计，累计修复：
  - **异步竞态**：file-preview Image/Video/Audio、历史结果弹窗、灵魂文档、伏笔、光环、分支对比、campaign 弹窗等迟到 IPC/动态导入结果一律加 cancelled 标志或禁用守卫，防过期 setState 覆盖；forceStop 孤儿消息守卫；canon-dual-write/canon-backfill `chapter_number` 非法值改为校验正整数+warn 不再静默归0污染凭证层。
  - **可访问性**：8 个图标按钮补 aria-label；删除/图谱/备份导出/wiki 门控/离线模式 switch/progressbar 补可访问名；preview-panel「更多功能」disclosure 补 `aria-expanded`/`aria-haspopup`/`aria-controls` + `role=menu`。
  - **国际化**：preview-panel「去AI味/批量/解构铺排/取消」及 TextTransformPreviewDialog 等 ~13 处硬编码中文全部改为 `t()`，`zh.json`/`en.json` 各新增 15 keys。
  - **静默失败上屏**：scheduled-import / 手动导入 / 分支对比 / 伏笔 / 光环等失败路径由 `.catch(()=>{})` 改为 console.error/warn，与统一口径一致。
- **验证**：`npm run typecheck`（tsc --build）0 错误；lint boundaries 4/4；preview-panel 定向 vitest 145/145；累计改动 +122/−37 跨 10+ 文件。
- **发布语义**：notes-only（源码 tip 语义，未重建安装包资产）。

## [2.14.4] - 2026-10-04

### Fixed

- **Round15 评估驱动整改（F15）**：中文切分移除省略号/单换行切点（切点集仅。？！），切点后闭引号 `/”/』`前瞻归入本段；EPUB 导出注入项目名作书名（author 无项目级真源，缺省无 dc:creator）；`ScheduledScanSummary` 新增 `skippedCount`，扫描 toast/i18n 并列跳过数；error-boundary 在 clipboard 不可用时明确失败态，不假报"已复制"。
- **供应链卫生**：vendored shadcn CSS 登记入 THIRD-PARTY-NOTICES（补齐 20 项存量缺失，`license-audit --check` PASS）；`audit-gate.mjs` 例外收紧为 advisory 级精确豁免并新增契约自测 `audit-gate.spec.mjs`。
- **清理**：删除根目录无引用 `QM-LOGO.png`/`QM-LOGO-original.png`（约 2MB）+ 过期 shadcn `components.json`；修复 `index.html` favicon 404 引用为真实 `src/assets/niko-buddy-logo.png`；`download.md` v2.14.1 发布语义按 Releases 实测修正（Latest=v2.14.2）。
- **验证**：tsc --build 0 错误；eslint 0 错误；boundaries 4/4；定向 vitest 全绿；Rust docx_export 6/6；license-audit PASS；audit-gate PASS。
- 发布语义：2026-10-04 用户批准由 prerelease 提升 **stable**（同日真机冒烟通过；latest.json 版本/签名与通道验证通过；近 30 天 stable 第 4 个，≤4 达上限，决策已登记 release body）。

## [2.14.3] - 2026-10-03

### Added

- **EPUB 元数据注入**：`EpubMeta`（title/author/language/identifier）可选注入，转义后写入 opf；缺省 identifier 由固定串改为每次导出新 UUID v4。
- **docx/epub 共用中文兜底切分**：`split_body_paragraphs`（空行切分 + 超长单段按中文句读兜底），避免一段到底塌段。

### Fixed

- **UX 反馈补齐**：scheduled-import 返回 `ScheduledScanSummary` 供扫描条数 toast；LLM 配置保存失败改 `toast.error` 不再静默；error-boundary 新增复制错误详情/刷新页面；孵化器 STAGES 去英文标识纯中文文案；i18n zh/en 对称补键。
- **验证**：tsc --build 0 错误；相关 vitest 179/179 通过；Rust 定向 5/5 通过；独立评审 PASS_WITH_COMMENTS 零阻挡。
- 发布语义：prerelease（v2.14.2 stable 2026-10-02 在同周，同周 stable ≤1，候选版先走内测渠道）。

## [2.14.2] - 2026-10-02

### Fixed

- **技能库卡片溢出修复**：`UnifiedSkillLibrarySidebarPanel` 与 `SkillLibrarySidebarPanel` 的技能条目卡片主按钮缺少 `w-full min-w-0`，导致内层 flex 行无法被 `truncate` 约束、长技能名/说明撑破卡片边界。修复为 `w-full min-w-0 cursor-pointer`（统一检索面板与去AI味面板同型）。
- **验证**：vitest 44/44 通过；tsc --noEmit 0 错误。

## [2.14.1] - 2026-10-01

### Fixed

- **九轮内部整改链（R8→R14）**：wish-drive 文案全 i18n（含 blocked 去码去术语）、per-project journal TTL（`NovelConfig.journalTtlMs`，`sanitizeJournalTtlMs` 唯一真源）、en 全文件零 CJK（含全宽标点半宽化）、违规码仅机读（`data-violation-code` + title）；barrel 5 别名契约化（历史内部复盘轮次记录，现行质量以自动化工程门禁为准）。
- **依赖审计门归零**：`npm audit fix` 清除 1 high（brace-expansion 二次展开 DoS）+ dompurify + hono 漏洞；`npm audit --audit-level=high` 归零通过。
- **验证**：tsc --build 0 错误；eslint 0 错误；boundaries probe 4/4 全部通过；全量测试 14439 通过 + 2 预存 real-llm 失败（上游 HTTP 426，与 stash 基线逐行同签名）。

## [2.14.0] - 2026-09-30

### Added

- **巨石拆分专轮（F4-1→F4-7）**：自 context-engine / deep-chapter-generation / chapter-ingest / chat-panel / story-simulation-view 剥离 7 个纯函数子模块（累计 -396 行，逐字搬运 + brace-match diff 校验，re-export 保 import 面）。
- **六轮内部回归整改（R1→R6）**：F1 内容区 ErrorBoundary、F2 欢迎屏首步直达、F3 小说演示模板零 API 试写、F5 文档常见坑，每轮回归全绿。
- **验证**：tsc --build 0 错误；eslint 0 错误；boundaries probe 4/4 全部通过；全量测试 1098 文件 / 14406 用例全绿。

## [2.13.0] - 2026-09-29

### Added

- **多主角并行织网视图架构 (Multi-POV Mesh)**：支持不同角色支线的独立前情切片与视窗隔离、时空相近场景交汇对撞检测与视点交汇对齐包生成。
- **端侧轻量 SLM 穿帮极速初筛**：接入本地 Ollama/轻量模型，在草稿初成期快速核查角色认知视窗边界，杜绝全知视角与隐秘剧情外泄。
- **Rust 端侧闲时自适应压实机制**：在 Rust 原生后端建立低优先级闲时自适应 LanceDB 向量索引压实、碎片整理与垃圾回收。
- **自主孵化器与长程战役调度**：新增项目自主孵化工作台、大纲自动解构分发器与连写下一章操作，健全三权分立与用户写入锁机制。
- **生命周期标准框架与新增模块覆盖补齐**：落地 ISO/IEC 12207 软件处置过程与 ISO 25010/25059 质量度量导出器，为本批次新增叙事推演与多视点织网模块补齐单元测试覆盖（全仓覆盖率以 `scripts/coverage-baseline.json` 棘轮实测为准）。
- **验证**：tsc --build 0 错误；eslint 0 错误；boundaries probe 4/4 全部通过；全量测试全绿。

## [2.12.2] - 2026-09-28

### Fixed

- **UI 交互健壮性与无障碍优化**：
  - **消除嵌套交互元素**：欢迎界面最近项目解构为语义化 `<div>` 容器，按键平级排布，彻底消除控制台 `In HTML, <button> cannot be a descendant of <button>` 水合告警；全书分析卡片与推演历史项解构外层点击卡片，消除交互内嵌；图谱风险状态标签转为无障碍 span 按钮。
  - **消除非法标签水合告警**：技能包导入弹窗 `SkillBundleImportDialog` 修复 `<details>` / `<summary>` 位于段落 `<p>` 内的不规范 HTML 结构。
  - **弹窗遮罩/键盘防死锁**：推演历史记录、访谈历史视图、技能包导入弹窗、快照恢复确认与自动门控弹窗全面补齐 `Escape` 按键监听退出与遮罩点击关闭（Backdrop Click Dismiss），对破坏性或正在运行的操作严格守卫防误关。
  - **无障碍访问（a11y）标签补全**：技能库分类拖拽/重命名/删除按钮、标签移除按钮及推演结果删除按钮补全规范 `aria-label` 与 `title`。
  - **主题 Token 统一与多语言扩充**：推演面板与门控确认按钮全面采用 Tailwind 语义色彩 Token；补充 `common.rename` / `common.dragSort` 及会话编辑/删除二次确认多语言映射。
- **验证**：`tsc --build` 0 错误；`npm run lint` 0 错误（ESLint + boundaries 4/4 通过）；全量受影响组件单元测试全绿。
- 发布语义：prerelease（安装包资产由 tag 触发 CI 自动构建，验证通过后提升 stable）。

## [2.12.1] - 2026-09-27

### Changed

- **三债清零批次**（C2/C3/C4，ISS-20260914-004/002/001）：类型债——生产代码零 `any`，`tsc --build` 0 错误；UI 债——349 处中文硬编码 key 化进 zh/en 双语表，aria-label 补齐，调色板切语义 token，嵌套交互修复；测试债——180 个新 spec 覆盖全部无 spec 生产文件（纯类型导出剔除、bench 走独立通道）。
- **工程卫生**：`.gitignore` 放行 `setup-i18n-mock.ts`（C3 新增全局 i18n mock，曾致 CI 1071 suites 缺文件挂）；删除遮蔽跟踪版的过期 `component-test-utils.ts` 草稿。
- **验证**：`tsc --build` 0 错误；`npm run lint` 0；`test:mocks` 1070 files / 14155 tests + graph-view 75/75 全绿。
- 发布语义：prerelease（同周 stable ≤1 约束；安装包资产由 tag 触发 CI 自动构建，验证通过后提升 stable）。

## [2.12.0] - 2026-09-26

### Added

- **写作主链能力批次**（#88/#89/#90/#91/#98）：章节契约 + 评审举证硬门 + 评分 verdict 解耦；指南针 + 完结清单 + 上下文压缩；style_stats rollup + recentCast + 最小返工集 + 四维度重评收口；三权分立单章编排容器落 repair-loop + DEBT-90a 偿还；关闭 DEBT-89b transitional 过渡章契约段自声明。
- **导出闭环**（#43）：PDF 导出确认门 + 导出历史闭环（门禁 1/7/9 F-J12-02/03）；删除源资产时导出历史处理（sourceMissing 标记）。
- **Agent/会话/LLM**：J09 confirm 工具批准执行通道（approval_required→approved→execute 幂等）；J10-02 status.json 加 interrupted 态修复重启幽灵 running；J05 F-010 跳过 LLM 本地写作路径 + LLM 状态六态接入 + 空骨架反馈；J05-05 凭据失败错误恢复语义；J01 首次安装到第一次成功纵切面（onboarding）。
- **导演/预览**：F-010 本地写作落 QM/chapters + 编辑器认 QM 章节径。

### Fixed

- **写作主链回归**（#93/#99/#104/#112）：collectCompletionChecklistInput 可注入 listSnapshots 缝 + 全量 flaky 根因确立；巨型模块冷加载 flaky 根治（产品侧延迟加载 + spec 传递闭包隔离）；trimContextPack honor excludeOutline（§GAP-103f）+ trim fields 顺序对齐 CONTEXT_DROP_ORDER + compactSectionText stale 注释修正；#112 空包/归一化/站点 B 对称等 20+ 轮审查落码（N/0 不可达、NaN 兜底、量纲归一化、drop 序不变量）。
- **验收门脚本**（#103/#108/#112/#118/#119）：R1R2/R3R4/R567 三验收脚本 + negprobe 51 阳性对照 + wrapper 默认拒绝 fail-closed + ENV-FAULT 三路故障注入证据；全族子进程统一 timeout 60s；numPassed 数字边界 + noFailLines 扩展（FAILED/FAILURE/not-ok/×✖）+ F16 双层锚点断言。
- **工程卫生**：llm-wiki-model-settings 补 antigravity-cli provider 枚举；BASELINE-CHANGELOG-001 补 2.11.x 条目 + 去 md 重复头；Cargo.lock version 漂移补提（v2.11.1 教训：bump 必须含 lock 包 version）。
- **验证**：`tsc --build` 0 错误； acceptance 三门禁 WRAPPER/NEGPROBE/typecheck 全绿；mocks 890 files / 13331 tests + comp 176 files / 2980 tests + graph 75/75 通过。
- 发布语义：prerelease（安装包资产由 tag 触发 CI 自动构建，验证通过后提升 stable）。

## [2.11.1] - 2026-09-21

### Fixed

- **A-34 typecheck 4 真错误**（v2.11.0 发布时 `tsc --build` 增量缓存掩盖，全量 `tsc --noEmit` 复验抓出，commit `00ffdbe2`）：
  - `select-skills-plugin.ts` `input.novelConfig` 可选 → 回退 store novelConfig（`resolveNovelModel` 要求必填）
  - `select-skills-plugin.spec.ts` `taskRoute.intent` `string` → `as NovelTaskIntent`
  - `streamError` CFA 收窄为 `never` → 可变 ref 容器 `streamErrorRef.current`
- 验证：`npx tsc --noEmit` 0 错；`vitest src/lib/agent/` 20 files / 175 passed + 8 skipped；已推 smith (`00ffdbe2`)。

### Docs

- `docs/how-to-ask-progress.md`（hub 根，非本仓）：查进度提问模板 7 维度 + 部件追问三问 + 现态快照 + 提问纪律，含版本边界说明（tag `16867c82` 是 `00ffdbe2` 祖先，2.11.0 tag 不含修复→2.11.1 才含）。
- `scripts/verify-how-to-ask-progress.mjs`（hub 根）：验收脚本 `node` exit 0。

## [2.11.0] - 2026-09-21

### Added — Capability Commander（A-34，能力发现/规划/追踪闭环）

- **能力召回层** `src/lib/agent/capability-retrieval.ts`：UserSkill/AiCapability 归一化为 CapabilityDoc，复用 `lib/novel/bm25-ranking.ts` 中文 bigram BM25 做 Top-K 召回（字段加权 name6/label5/tags3/desc2/content1）；Rule Filter 按 mode/intent/allowedSources/autoOnly 硬裁剪构成能力沙箱。
- **能力规划器** `src/lib/agent/capability-planner.ts`：LLM 产出 Capability DAG `{capabilityId, dependsOn, permission, reason, finalReview}`；closed-world 约束 `capabilityId ∈ 召回候选集`（防幻觉）；`validateCapabilityPlan` 校验 id 唯一/依赖存在/DFS 环/上限 6。
- **决策 trace 持久化** `src/lib/agent/capability-trace-store.ts`：append-only JSONL 落 `.novel/capability-traces/trace.jsonl`，记录 query/intent/retrieved/filteredOut/planned/outcome，IO 失败吞错不阻断主链。
- **接线** `select-skills-plugin.ts`：`planExecuteEnabled && mode!=="fast"` 走 Commander 链（召回→过滤→规划→DAG校验→映射回 selectedSkills），失败/超时/无 LLM 静默回退确定性查表；规划理由落 `SelectedCapabilityTrace.reason`。

**边界**：fast 模式不走规划器；permission 不可提升；Capability Selector/偏好学习未启用（待独立决策）。
**文档**：ADR `docs/decision-log/2026-09-21-capability-commander.md`；Spec `.workflow/specs/architecture-constraints-capability-commander.md`。
**验证**：`tsc --noEmit` 0 错；`vitest src/lib/agent/` 20 files / 175 passed + 8 skipped，零回归。

## [2.10.0] - 2026-09-19

### 质量与标准合规（Added — ISO 全维度验收 + 需求工程/SRS 完备化）

- **ISO/IEC 25010:2023 内部自评清单与证据文档族落盘**：按 9 特性梳理内部自查与证据文档族（functional-completeness/performance/reliability/flexibility/safety evidence）；属历史内部自查记录，现行质量以自动化工程门禁与独立复核为准。
- **可维护性 analysability 工具**：`scripts/impact-analysis.mjs` 静态影响面分析（扇入/扇出/符号引用/风险评分）；`ipc-contract.spec.ts` 契约测试（60+ 命令 snake_case + 顶层参数 camelCase）。
- **交互能力补强**：welcome-screen 首次无项目显示 3 步快速上手引导（learnability/self-descriptiveness）；审计链密码学化（SHA-256 链式 prevHash/entryHash + timestamp/actor，业务字段幂等）。
- **ISO/IEC/IEEE 29148 需求工程**：22+ REQ/NFR frontmatter 全属性完备（version/owner/risk/difficulty）；`.workflow/srs/SRS-niko-buddy.md` 集中 SRS（接口/usability/数据库需求汇聚）+ NFR-usability-001。
- **ISO/IEC/IEEE 26531/14764/12207/21840** 内部自查清单落盘：CCMS 内容管理 / 软件维护 / 生命周期 / SoS 治理（属历史内部自查记录，现行质量以自动化工程门禁为准）。
- **工程卫生**：kg 知识库 maestro.db VACUUM 回收 18.6G；临时/缓存/构建产物清理。

**验证**：typecheck 0 错，全量测试通过；ISO 标准符合性文档族完备（`.workflow/`）。

## [2.9.5] - 2026-09-19

### 架构风险修复（Fixed — 8维 odyssey 全收敛）

- **模块边界 god-object 全拆**（W4）：3 个 >2900 行文件全拆分至 <2900——`deep-chapter-generation` 3464→2747（拆出 decision-gates/utils/review/resolve/continuity 5 个子模块）、`context-engine` 2928→2882（outline-helpers）、`chapter-ingest` 3198→2821（拆出 utils/store-apply + apply 函数族并入，P2-IMP-14 registry↔ingest 循环依赖环断开）。
- **错误处理静默 catch 清零**（W1）：27 个真空 `catch{}` 全补 `logger.warn` 降级标记（character-aura-context/character-aura/context-derived-stores/context-engine/timeline/volume/generation-history/user-skill-store/lint）。
- **性能资源 .novel 无界增长 cap**（W2）：`createAtomicJsonStore` 加 `arrayFieldCaps`（save 截尾保最近 N 条），覆盖 12 个增长型 store（emotion-ledger/emotional-arcs/particle-ledger/foreshadowing-tracker/subplot-board/resource-ledger/materials-library/character-state/chapter-summaries/narrative-state）。
- **复用率 frontmatter 收敛**（W3）：8 处私有解析 regex 全并入 canonical `parseFrontmatter`（embedding/volume/vector-search-core/skill-hub-seed/ingest/search/sweep-reviews/wiki-graph）。
- **可测性**（W5）：chapter-ingest 补纯函数 spec（10 tests）+ corr-colon-parity 改双源断言（21 tests）。
- **残余孤岛**（W6）：4 个真实投影登记 projections-registry（promotions/promotion-events/audit-findings/inspirations）。
- **failing tests 全修**：curation-gate fixture 重生成（新 sha 989f0ce9）/ reset-project-state 超时 / kb-routing-view 产物重同步 / startup.bench mock 环境断言。

**验证**：typecheck 0 错，全量 13264+ tests 通过（串行 0 fail）。17 个 arch-risk commit 推送。

## [2.9.4] - 2026-09-18

### 端点补全（Fixed）

- **rerank/embedding base 自动补全**（e1ee9979）：填 base URL（如 `https://api.siliconflow.cn/v1`）不再被当 chat 测试报 `Model does not exist`——`isRerankCapableEndpoint`（custom+非chat尾即可直连）+ `resolveDirectRerankUrl` 自动补 `/rerank`，embedding generic adapter `resolveGenericEmbeddingUrl` 自动补 `/embeddings`。

### 章节删除（Fixed）

- **draft 章节可删除**（8e2e32db）：corkboard 卡片合并 wiki/chapters 文件源——未 ingest 的 draft 章节（无快照）也出卡片可打开/删除；`chapter_number` frontmatter 容忍带引号标量。

### 迁移连贯性接线（Changed）

- **MIG-001 开书导演门读真实产物**（4f37bae6）：5 阶段门从手动 checkbox 改 `collectProjectSnapshot` 自动采集——world←world-blueprint 校验、character←entities/characters 启发式、outline←wiki/outlines、chapters←listSnapshots；world-blueprint 补 `.novel/world-blueprint.json` 原子 store。
- **MIG-002 孤岛投影汇入主链**（8c0e841c/55ad5411/c0253b58/394f9b1a）：`worldBlueprint` 注入 `ContextPack` L2 段；`deriveWorldBlueprint` 生成器从 entities 子目录聚类映射骨架层 + director-view「生成/刷新世界骨架」按钮；`.novel` 投影注册表声明 21 个投影写者/读者/消费面/孤岛标记。
- **MIG-003 剩余孤岛接线**（65352508/7ff88b36/9e2d0550）：`event-causality` NarrativeEvent 接 graph（event 节点 + CAUSES/INVOLVES 边）；`narrativeVisibility` 视角可见性注入 ContextPack L2 段（信息差防剧透）；literary-gold/scenes 注册表校正为已有消费方。

## [2.9.3] - 2026-09-18

### 实体物理分层（Changed）

- **wiki/entities 物理分层**：改由 `entity-subdir-resolver` 路由——写按 `entity_subtype` 落入 5 个子目录（characters/items/locations/organizations/events），读先扫子目录再扁平回退，`listEntityFiles` 递归聚合；已有 335 个实体迁入子目录（c5f7f393）。扁平 `wiki/entities/{name}.md` 字面量路径已废弃，固化为 spec `wiki-entities-resolver-contract`。

### frontmatter 收敛（Changed）

- **graph-relevance 私有 frontmatter 收敛**（6b7b5eda）：私有 regex 解析收敛到 canonical `parseFrontmatter` + LLM 坏格式（inline array）regex 容错回退——REV-005 又少一份重复实现。

### UI 修复（Fixed）

- **detective-board 线索圆点非法 CSS**（fb48d718）：`hsl(var(--primary))` 在 `--primary` 为 oklch token 时为非法 CSS，颜色静默丢失；改 `var(--primary)`（UI-001）。

### 治理审计沉淀（Internal）

- **全库治理审计**：7 个 odyssey session（review/defensive/security/improve/IPC/perf/UI）端到端审计，50 findings 入档；边界 spec（resolver 契约 / IPC typed layer / catch 日志 / helper 收敛 / oklch token）+ knowhow 模板 + issue 池固化于 `.workflow/`（governance-acceptance-20260918）。

## [2.9.2] - 2026-09-15

### 归档加固（Fixed）

- **enumerate_files 隐藏文件过滤**（43284803）：点前缀路径组件不再进入归档清单——隐藏/系统杂质（.DS_Store、._* 资源分叉、.git 内部文件）被彻底排除；macOS runner 曾因此类杂质致 CI `dedupes_identical_blocks` 块数断言假红（根因定位并修复，非内容寻址不确定性）。
- **新增 spec `excludes_hidden_files`**：验证隐藏文件不入 manifest 与块目录；dedupes_identical_blocks 运维注记由「未复现」更新为「已根治」。
- **验证**：cargo test canon::archive 5/5、fmt clean、CI 34873551050 全作业首轮绿（macOS cargo test 无需 rerun）。

## [2.9.1] - 2026-09-14

### 安全修复（Security）

- **互动影游导出页运行时 XSS（CWE-79，FIX-HIGH）**（f59b1361）：不可信剧情内容未转义直达 DOM，导出预览路径补齐转义与防御假设文档化。
- **npm audit fix 7 漏洞（2H/4M/1L）+ CI 依赖审计回归门**（0544de22）：依赖升级消除全部已知审计发现，并新增 CI 门——后续新审计发现直接阻断流水线。

### UI 可达性与语义修复（Fixed）

- **全局焦点环/禁用态基线 + 键盘可达卡片区 + role 语义**（94e3eb5d）：dashboard 与技能视图统一焦点可见性，卡片交互区补键盘路径。
- **ARIA 嵌套 6 处包裹层重构**（ee945de6）：role=button 卡内含交互控件的违规全部平级化——graph-view 蓝卡关闭钮绝对定位、trash-panel 内容区包裹、skill-library / unified / writing×2 复选框与收藏钮出嵌套层；`aria-current` 归位 wrapper（全局属性）；spec 同步 4 处点击目标。
- **mermaid 灯箱焦点回移**（ee945de6）：灯箱关闭后焦点回到展开触发点（对话框焦点管理惯例）。
- **dashboard 域 UI 发现项 H/M/L 分层处置**（37153b3c）。

### 其他修复

- **agent 写入工具 preview 存在性检查失败静默降级 → 响亮报错**（0691a58a，FIX-LOW）。

### 验证

- 触达域 vitest 188/188（skill-library / graph / trash-panel / mermaid）、e2e 84/84、tsc --build 0、eslint 0、ARIA 嵌套扫描 0 残留；全量套件在发布硬门重跑。

## [2.9.0] - 2026-09-14

### 任务级自定义（feature）

- **五类任务可配置**：正文写作、大纲生成、六维审查、章节摘要、设定提取均可在「设置 → 小说 → 任务提示词与技能」中配置追加提示词与技能名单覆盖（中英双语）。
- **空配置逐字节等价**：三层等价设计保证（resolver 空安全、builder 空直通、plugin 缺省路径不变），附专项等价回归 spec。
- **agent 链强化**：PrePluginInput 新增可选 novelConfig；select-skills-plugin 按 writing/outline/review 意图应用用户技能名单覆盖（技能库存在性校验，缺失名单进入诊断面）。

### 六维质量改进（odyssey-improve，0C/1H/4M/3L）

- **分层修复**：llm-presets/preset-resolver（含 3 个 spec）下沉 `src/lib/llm-config/`、chat-resume 下沉 `src/lib/chat/`——lib→components 反向依赖 **7→0 清零**。
- **共识链可观测化**：consensus-review/consensus-writing 的辩论席位失败、流中断、全败路径补齐 scope 日志（此前 0 日志静默降级）。
- **安全面**：mermaid SVG 注入点将 securityLevel-strict 防御假设文档化；依赖审计 7 项漏洞（2H/4M/1L）均有修复版本可用。

### 清理与验证

- **死代码清理**：未接线的 agent pre-plugin 链 5 文件删除（零引用审计，git 历史 d21cb3f6 可找回）。
- **测试债跟踪**：新建 ISS-20260914-001（185 生产文件无覆盖），首项已还——story-simulation-store 冒烟 spec（最后一个无 spec 的 store）。
- **验证纪律**：全量 mock 套件 **12799/12810 绿（829 文件）**、`tsc --build` 0、生产构建通过；新增等价回归 spec 13+。

## [2.8.3] - 2026-09-13

### 三模型共识缺陷猎取（R1–R4）

- **四轮共识审计**：deepseek-v4-flash + GLM-5.3-flash + qwen3.8-flash 对 7 个此前未复核的高流量面（chat-panel / deep-chapter-generation / chapter-ingest / context-engine / graph-view / preview-panel / review-view）三模型全覆盖；行号门对冻结的派发修订版核验：193 条发现 / 185 条行号验证通过、62 个跨模型共识点；四轮累计修复 **69 项确认缺陷**（24d3db1d、490746de、0b0eb503）。
- **两处数据丢失路径封堵**：preview-panel 读档失败不再把错误文本写进编辑器（防 1s 防抖自动保存用错误串覆盖原文件）；graph-view 档案页读档失败不再回退模板内容进入编辑（保存目标仍指真实档案页，保存即覆盖）。

### odyssey-ui 外壳与宿主接线

- 面板滚动不可达、页面泄露/重叠、MCP 连接状态缺失、英文诊断串直出修复（4c79ee58）。
- 7 个移植面板接入真实宿主（3b919b00）；门与锁挂载进应用壳层（4862dee2）。

### 错误面与 i18n 口径统一

- 用户可感知失败统一走 `formatOperationError`（本地化引导 + 原始诊断；R3 重写 27 处并在 R4 各面推广）。
- 可见坏键 160→0、en 缺译 133→0；zh/en 键集双侧一致各 **2659**。
- 批量 a11y：筛选器/对话框 `aria-label`、`role=alert` 错误横幅、`role=tablist` 容器、`useId`+`htmlFor` 关联。

### 验证纪律

- 3 处反证（重注入缺陷后新断言原样失败）；9 处「把缺陷写成预期」的评审债测试反转；新增回归用例 28+。
- 全量套件绿：831 文件 / **12793** 用例（12 skipped）+ 实机 e2e **84** 通过。

## [2.8.2] - 2026-09-12

### LLM provider 修复（用户可感知）

- **GLM 思考链下发修复（f06b5242）**：思考输出不再通过「流式 reasoning 字段」请求，改由顶层 `enable_thinking` 开关控制
- **GLM max_tokens 下限（734a80c9）**：思考模型在 provider 层获得 6000 token 下限，思考 token 不再吃光预算；修复此前 GLM 格子返回 0 字节、`finish_reason=length`、取不到评分的失败

### 公共导入面与 lint 棘轮终局（T18）

- **单一 barrel（55aab6b7）**：458 处 app 侧导入迁移至统一公共导入面
- **棘轮 162→100→0（a39be4f3、82085c72）**：boundaries 门禁迁移 v7 文件类别 + 正负 fixture 并升为硬门；`--max-warnings` 删除，lint 0 problems

### 过程债务收敛批次

- app 侧 Python 归零（fecc618f）；PS1 内联块下沉 Node + 签名键单源（5a852d3e）；`.test.ts` 白名单归零（f3c921fc）；bench 基线写盘与受控源解耦（60e3ca81）；retry sunset 钉 v2.9.0（ce942222）；`patterns.cjs` eval 沙箱改直接 ESM 导入、new Function 归零（02036e2e）；analytics-worker 过渡期 CI 门接线（0c8f7a25）

### CI 与测试稳定性

- **e2e 冷启动根治（e690bbf3）**：e2e 服务改构建产物（vite build + vite preview）替代 vite dev；两处 120s 单测超时特例删除。CI e2e：ubuntu 4.25min→0.25min、windows 失败 6.21min→成功 1.91min
- build.yml 三平台统一断言 protoc（f0a4a5fa）；Node-20 action 运行时归零（5d46d2aa）；llm-provider-section 未清理定时器修复（9bf01382）

### 证据与文档

- C1/C2 语料与 hash 清单入版本库（aa6a0a55）；工程收敛批次补录本文件（47521dfc）；avoid-ai-patterns 注释去字面 `new Function`（be2b9415）；C4 preferred-panel stretch-2 重测证据 + hash 清单，含 GLM token 下限仪器变更披露（b6f1d0df、43cd1dbe）

### 验证

见发布验收清单 `product-release-acceptance-filled-20260912-v2.8.2-canon.md`（typecheck / eslint / vitest 全量；证据落 `.workflow/harvest-staging/release-20260912-v2.8.2/`）。

### 发布形态

纯应用发版（prerelease 内测语义；安装包资产由 tag 触发 CI 自动构建）；不宣称书稿 Track L9。

## [2.8.1] - 2026-09-09

### Post-tag 清偿批次补录（exec-plan-20260908 蓝本清偿，2026-09-09）

> 补录 v2.8.0 tag 后 5 个清偿 commits（B1 债，登记簿 consensus-todo-register-20260909 建议批次）。

- **P1-3 DoD 迁移（1d6858bf）**：verify-dod v27x 迁移 vitest specs + v26x 归档（v2611 坏死标注）
- **P2-1 cjs→mjs（a2a463a7）**：ab-* 脚本 ESM 规范化 + 归档 tmp-split-check2 + 拆聚合 shim
- **P2-5 canon 纯移（694312b1）**：canon 域分组入 canon/ 模块目录（纯移动零签名变更）
- **R1 kappaAgreement 复活（608f6070）**：kappaAgreement（内联 Cohen kappa，诊断面指标）+ v2611 DoD 断言迁移 vitest spec
- **R3 cargo fmt（c3d2476b）**：全仓 cargo fmt 规范化（210 个存量 hunks）+ CI rust-fmt 门

### 过程债务治理（B2）

- **eslint 棘轮回紧 163→162**：--max-warnings cap 回紧至实测值（c3d2476b 树型五门 CI 绿实测 162），T18 barrel 重构继续下行

### 验证

typecheck 0 错误 / vitest 全量绿 / eslint 162 warnings 0 error（cap 162）/ cargo fmt 门绿

### 工程收敛批次补录（exec-plan-20260908 工程批次，2026-09-10）

> 补录 v2.8.1 tag 后 15 个工程/CI commits（登记簿 consensus-todo-register-20260909 A/B 节批次 + 残量 R 系列）。

- **P1-1 analytics-worker 过渡门（0c8f7a25）**：analytics-worker CI job 接线（原零保护 → 受门禁保护）
- **P1-2 patterns.cjs 去 eval（02036e2e）**：eval 沙箱 → 直接 ESM 导入；`new Function` 机械门禁归零
- **P1-6 T18 barrel 收口（55aab6b7 + a39be4f3）**：`src/lib/novel/index.ts` 单一公共导入面（145 模块 / 371 value / 187 type 显式具名 re-export，458 处 app 导入改走 barrel）；eslint 棘轮 162→100
- **T18-G boundaries 门禁迁移（82085c72）**：elements 退目录粒度 + 新增 boundaries/files 类别（novel-barrel / novel-deferred 19 项受控延迟叶子）→ **硬门**；正负 fixture 4/4（后两条兼作熔断器防「分类失效→静默假绿」）；**eslint 棘轮终局 100→0**（162→100→0），`--max-warnings` 棘轮删除，lint 0 problems
- **P2 过程债批次（fecc618f / 5a852d3e / f3c921fc / 60e3ca81 / ce942222）**：app 侧 Python 归零；PS1 内联块下沉 Node + 签名键单源化；`.test.ts` 白名单收敛至 0；bench 基线写盘与受控源解耦；retry sunset 钉到 v2.9.0
- **B4 Node-20 EOL 清偿（5d46d2aa）**：checkout v5 / setup-node v5 / upload-artifact v6 / deploy-pages v5；`arduino/setup-protoc@v3`（无 node24 版）改 choco；全仓 `uses:` 0 个 node20 运行时
- **CI 真实缺陷修复（9bf01382）**：llm-provider-section 未清理定时器致 node-gates exit 1
- **M1 门禁口径修正（be2b9415）**：`avoid-ai-patterns` 文档注释去掉字面 `new Function`（机械门禁读到 0；实现语义未变）
- **R4 e2e 冷启动根治（e690bbf3）**：e2e 服务由 `vite dev`（首个请求按需 transform 整图）改 `vite build && vite preview`；删除两处 `setTimeout(120000)` 特例，套件超时收回常规 45s。CI 实测 e2e 步骤 ubuntu 4.25min→0.25min、windows failure 6.21min→success 1.91min
- **R2 发版链自检（f0a4a5fa）**：`build.yml` 三平台统一 `Verify protoc` 步骤（Windows choco 路径的失败面显式化）

### 验证（工程收敛批次）

typecheck 0 错误 / lint **0 problems**（棘轮 162→100→0，`--max-warnings` 已删）/ test:mocks 801 files、12476 tests passed（11 skipped）/ boundaries fixture 4/4 / `cargo check` exit 0 / `git status --porcelain` 0 / CI 三平台 **6/6 全绿**（run 34440953377）

## [2.8.0] - 2026-09-09

### P2 过程/项目记忆库清偿批次（三模型共识 2026-09-07）

- **#3 sync 直写注册表派生**：`SYNC_FOLD_PROJECTION_IDS` 硬编码 3 元删除，改由 `syncDirectWriteProjectionIds()` 从 `PROJECTION_REGISTRY.syncDirectWrite` 标志惰性派生（新增投影标 flag 即自动入 sync 路径）
- **#4 账本 v2**：`ProjectionStatusLedger.schemaVersion="2"`（emptyLedger 产 v2；load v1 文件 lazy 迁移 + save 写回升版，往返幂等测试）；未知 v3+ fail-loud 拒绝静默降级
- **#6① sync per-class 审计记账**：sync 直写循环 per-iteration committed/failed 审计（保留 sync_snapshot_to_memory 总事件；失败不阻断）
- **#7 community_summary 确定性兜底**：生成前现版摘要复制 `.last-good` 快照，整体失败时恢复（防静默空档）+ failed 审计留痕
- **#5 M3b 翻转（等效证据替代）**：`hardInjectEnabled` 默认 true（renderIf 双门控结构性保证空数据/无 POV 字节级不变；POV 真源已落地；硬注入预算探针激活；单点 flag 可回滚）
- **recentWindow=3 口径固化（ADR-46）**：sanctioned 时间窗近似升格正式口径（非缺口），三模型 seal；预算分层锚点（context-budget.ts:68-75 三态 / tieredSlice protected|compressible / hardInject 独立保护槽 / usage 探针）；仓库内副本见 docs/decision-log/2026-09-07-adr46-recentwindow-repo-copy.md（含 v3.2.6 治理出处登记）
- **syncDirectWrite 双向静态守卫**：正向三类必标 + 负向 6 类非直写显式断言（防新增投影漏标）

### 验证

typecheck 0 错误 / vitest 全量绿（相关 spec：48+29+14+266 等）/ 生成器 --check 0

### R5 检索实测与 UI/隔离线（三模型 P1 复评 9.58 收敛，2026-09-09）

- **KB 影子双臂检索实测 harness（真实码路零镜像）**：golden 34 baseline hitRate/top3/coverage 1.000 + paired 不变式；eval-gov-gate `--shadow-input` 实测消费 68 行（34/34 缺失 0）
- **判别力毒化压力臂 v2（治疗-对照设计）**：veto 臂（带标记）覆盖恢复 +64.7pp（22/34，如实标注否决规则自洽面）vs fit 对照臂（无标记）0.0pp——去标记增益归零，归属锚定否决信号本身；差异化先验阈值 fail-loud（veto≥17 实测 22 / fit≥12 实测 13）双断言入 test:mocks 常态套件（零 IO）
- **设置页 UI 补全**：KB 路由区（dualKbRoutingEnabled / usefulnessRerankEnabled / hardInjectEnabled 三 Switch + entityBoostWeight 0-1 输入）+ 内容装配区（七 Switch）+ 治理 E-06 三只读徽章（DEFERRED 不开 Switch）+ R5 采集触发 UI（同意门 + 串行互斥 + 状态文案）；i18n zh/en 约 30 新键；novel-section.spec 33/33
- **数据隔离加固**：隔离审计 10 面核验全 ✓（LanceDB 项目级 / novelConfig projectPath / kb-shadow 遥测项目目录 + harness 独立根 / 三缓存键控 / consent 应用级 + 数据项目级 / single-instance / writeFileAtomic / Draft-first）；consent 作用域显式裁决 `docs/decision-log/20260909-consent-scope.md`（应用级同意键 + 项目级数据文件 + 升级触发器）

### 验证（R5 线）

typecheck 0 / test:mocks 12420 passed | 11 skipped | 0 failed（含压力臂常态断言层）/ gen:check 5/5；三模型 P1 五维复评综合 9.58 ≥9.5（95 三条件式三席全票 TRUE）

## [2.7.9] - 2026-09-07

### 68 号评估全量完成（fix-forward 资产补齐）

- **68 号完整性评估 14 项全量闭环**：P0-1/2/3/4（typecheck 唯一口径钉死 + 契约修复 + 在途结案 + CI 三平台全绿 run 34092520163）、P1-5/6/7/8/9（勘误/索引/I-001 同维分母/例外台账 8→4/口径钉死）、P2-12 文档批、P2-14 master 回流（ff-only，master=smith/master）
- **发布语义**：v2.7.8 为 notes-only（0 资产，CI gate 红导致 build 跳过，body 已追加资产说明）——本版为 **fix-forward 资产补齐**（stable 渠道，RELEASING.md fix-forward 豁免登记：链路修复目的 + 用户批准 + 10/2 前不再发 stable）
- **A2 处置**：v2.7.5 错版本资产（`niko-buddy_2.7.4_windows_X64.exe`，FileVersion=2.7.4 ≠ 标签 2.7.5，曾致 12h 无限更新循环）4 资产已删除（备份 `.workflow/backup/v2.7.5-assets/` + SHA256.manifest），v2.7.5 回归 notes-only 0 资产语义
- **A3 合规**：prepare-github-release.mjs portable 命名合规化（`niko-buddy_<version>_windows_X64_portable.exe`，RELEASING.md 唯一规范）
- **RELEASING.md**：发布节奏加 fix-forward 豁免条款（2026-09-07 第二轮 9 票共识决策 3）

### 验证

typecheck 0 错误 / CI 三平台全绿（typecheck+lint+vitest+E2E+cargo test+build）/ verify-update-chain 3/3 PASS

## [2.7.8] - 2026-09-06

### 64 号实施：63 号共识 20 缺口 100% 落地（三轴）

- **机制轴（7）**：多文件原子写 `write_files_atomic`（fs.rs：temp 写入 + 统一 rename + 失败回滚零 rename）；章节 source 五标签（manual/llm/campaign/template/migrated，三标签无损扩展）；run kind 8 种（lint/review/snapshot-*6，snapshotMeta 不含正文）；`advanceBudgetBatch` 自动连写（--count 语义）；卷弧滚动（起承转合 2:3:3:2 + `advanceVolumeArc` + director 接线）；项目医生整链诊断（6 机械项 + 3 形态挂载项，`runProjectDoctor` 只读）；8 模块零接线收口（retrieval-trace/chapter-backup/plot-forecast/book-rules/chapter-workspace/cover-brief 等）
- **检索轴（6）**：chunk 标注入库；RAG 注入审计 layer-8 回注（`prompt-injection-auditor` 9 规则零 LLM 机械扫描，12/12 层全覆盖断言）；查询分解（`decomposeNovelQuery/classifyNovelIntent/buildQueryPlan`）；multi-query RRF 融合（`generateMultiQueries/fuseAcrossQueries`）；FTS5 持久 bigram 索引（`rebuildWikiFtsIndex` 可重建）；分支正史绑定 + stale 半环清理（`computeFrameworkSignature/createBranchCanonBinding/detectBindingStaleness/pruneStaleBranchBindings`）
- **形态轴（7）**：互动影游图（`interactive-film-graph`：knot/stitch/choice/end 六节点 + 阻断诊断 + ink/HTML 导出 + `exportInteractiveStory` 接线）；Play 可玩面（`play-runtime`：stepPlay/renderPlayFrame/replayPlay 崩溃续玩幂等）；同人四模式 + 正典合并导入器（`validateFanficChapter` + `proposeCanonMerge`，`.novel/fanfic-merge-pending.json` Draft-first）；翻译执行链（`buildTranslationPrompt/runTranslationProject` 分段续跑复用预算机，草稿落 `.novel/translation-drafts/`）；封面 provider（`buildCoverImageTask` aspect 表驱动 + 幂等 skip）；Webhook 守护（HMAC 签名 `buildSignedWebhookRequest` + `shouldNotify` 边沿判定）；形态诊断挂载（fanfic-merge-pending/translation-drafts/play-graph）
- **形态 Skill 补缺（P1-10）**：SkillHub 第 8 类 `XingshiSkill/` 5 个 SKILL.md（story-cover/interactive-film/play-world/translation/storyboard），均含引擎契约对齐节

### 版本与治理

- 清偿 v2.7.7 漏改债：Cargo.toml 版本滞后 2.7.6 → 三处统一 **2.7.8**（package.json / tauri.conf.json / Cargo.toml）
- 发布语义：**notes-only**（安装包资产沿用 v2.7.7，源码 tip 语义，未附书稿 overall≥9 宣称）

### 验证

typecheck 0 错误 / vitest 12206 绿 / cargo 全绿 / 文档站构建通过

## [2.7.7] - 2026-09-04

### 参考池覆盖 v2（55 号设计全链）

- **W1 波**：genre 单真源全链（NovelConfig.genre + genre-codes 9 码映射 + 三调用点透传）；EPUB/DOCX reveal 按钮接线；reconcile 告警消费；stage6 终稿回流幂等再规范化；chase_debt UI 结账（结清/核销按钮 + 事件日志 written_off）
- **W2 波**：大纲线 normalizeMarkdownBody 四处写盘路径补接（frontmatter 逐字节保留）；divergence trace 读路径（Rust canon_load_divergence_trace + TS 包装 + 设置页诊断卡）；replayPendingQueue 独立触发；avoid_ai_summary 审计持久化；数值事实检查（numeric-fact-checker 14 类 + warn-only）；自重复率 rep_2/3/4（第 5 因子，2026-09-04 激活阈值 0.35）；CJK 切分增强（cjk_clauses 层 + chunk-fingerprint v1: 版本位）；全角化/ mojibake 修复（mojibake 默认开启，正常文本零变更）
- **W3 波**：hit-rag 契约文档；RAG 注入安全审计（12 层矩阵 11/12 覆盖）；EPUB 往返验收 PASS（PYTHONIOENCODING=utf-8 修复 GBK 乱码根因）；humanizer 115 条模式矩阵（45 覆盖/68 豁免/2 缺口）；索引一致性归零
- **覆盖度 100%**：L1 34/34 / L2 9/9 / L3 40/40（声纹匹配激活 + mojibake 默认开启 + 编辑影响分析 computeEditImpact + 9 项重新判定覆盖）
- **E-03/E-04 双库架构收尾**：process-library/promotion-bridge/trust-grader/kb-governance 等新模块 + 项目占用锁（owner.json）

### 验证

typecheck 0 错误 / vitest 11998 绿 / cargo 318 passed / 基线 0 漂移

## [2.7.6] - 2026-09-02

### Bugfix（运行时修复）

- **修复：chat-panel ①-7 审计拦截对 `__TAURI_INTERNALS__.invoke` 赋值报 `Cannot assign to read only property 'invoke'`**——Tauri 2 运行时该属性可能为只读；现按属性描述符降级（writable → 直接赋值；configurable → defineProperty 重定义；两者皆否 → 放弃拦截，best-effort 不影响主流程）

## [2.7.5] - 2026-09-02

### 发布收尾（docs & i18n 收口，46 号 Gate 后）

- **i18n 全量化**：storySimulation 13 组件硬编码中文串全部 i18n 化（zh/en 各 348 key，45 号）
- **UI 走查修复**：43 号 16/16 activeView 走查 + 44 号 P2-1 修复（storySimulation 31 key 补漏）
- **Docs & Design Gate 勘误**：46 号 A2/A3/B 档 13 项（P1-1 反向标注修正、RELEASING CI 门禁改人工纪律、悬空引用改指、平台口径交叉澄清、canon 头注 5→8 等）
- **文档站**：docs-site 补 11 个 activeView 页面（wiki/sources/search/lint/settings/trash/skillLibrary/storySimulation/backupExport/canonEditor）
- **清理**：构建产物/缓存/临时文件清理（回收约 34G：src-tauri/target 33G + dist/.vite/tsbuildinfo 等）

## [2.7.4] - 2026-08-28

### 收敛泛化波（stretch gate，roadmap v2.7 第五波）

- **维度收敛**：核心维 ≤3 仅聚合层裁剪（非删维）；Track B 六维全量保留（明细可展开）；门控中位方差降 ≥15%（同协议同窗 N≥5，跨版本对比锁定基线，维度数归一化对照）；负向集召回双门 ≥基线−2%（收敛不得掩盖检测退化）。
- **跨模型泛化**：同文同窗 pairwise Δ中位 ≤0.5（N≥5），分维度报告（无单维 >0.7）。
- **跨语言泛化**：F1 ≥ 源域锁定基线×95%（相对阈值，每语言独立，基线版本钉死）。
- **不变量**：P0>P1>P2 不变；stretch 可选不升硬门；ADR-19 零 LLM/IO。

> 注（2026-08-31）：stretch gate 四项指标（维度收敛方差/跨模型 Δ/跨语言 F1）为自述目标，v2.7.4 无独立基准报告佐证——deferred（owner=质量门控模块，跟进见 docs/qmai-codex-delivery/16-final-acceptance-framework-20260829.md（stretch gate 证据 deferred 状态）），不阻塞纯应用发版。补证（维度收敛方差/跨模型 Δ/跨语言 F1 独立基准报告）随 L9 脉冲 κ Round-2 一并执行（65 号共识 G10，2026-09-06 挂账）。
>
> 注（2026-09-07 修订）：stretch gate **四项**指标——① 门控中位方差降 ≥15%（`dimension-converge.ts`）② 负向集召回 ≥基线−2%（`variance-regression.ts`）③ 跨模型 pairwise Δ中位 ≤0.5（`cross-model-bias.ts`）④ 跨语言 F1 ≥源域基线×95%（`cross-lang-f1.ts`）——为自述目标，v2.7.4 仅有合成数据 DoD 断言（`scripts/verify-dod-v274.js`，输入为公式合成，非真实测章窗），**无真实基准报告佐证 → 状态 UNVERIFIED（deferred）→ 现转显式披露**（67 号交付 `docs/qmai-codex-delivery/67-stretch-gate-disclosure-20260907.md`）。owner=质量门控模块。例外编号 **E8**（边界：仅 stretch 诊断面，不入 Track A 硬门；不阻塞纯应用发版；跟踪见 `.workflow/harvest-staging/split-acceptance-tracks.md` §v2.7.4 stretch 证据状态）。
> 逐项状态：① 披露（归一化门数学缺陷，实际等效门槛 ≈57.5% raw 方差降，缺陷单 I-001 待修复；无 v2.7.3 基线臂；模块零生产调用点）；② 披露 + **B 轨实测闭环**（本波重跑 `scripts/anti-ai-calibrate.js`：FPR=0.0% 0/1035、召回=100.0% 139/139，基线 55d8f1dd（v2.7.3 祖先验证 OK）→ 当前 d7196e97，regression=0 ≤0.02，passed=true；产物 `.workflow/harvest-staging/stretch-gate-20260907/recall-double-gate.json`，in-sample 边界明示）；③ 待专项研究（`cross-model-bias.ts` 需 ≥5 模型，三模型结构性不过门；前置门禁 sub2 relay 模型枚举）；④ 披露（英文域零 AI 正样本，门控检测器按中文构造）。
> 注（2026-09-07 修订二，68 号 P1-7 执行）：缺陷单 **I-001 已修复**——`dimension-converge.ts` 归一化分母改同维数对照（`curNorm = curVar / dims.length`），归一化门与原始方差门合并为同一判据，等效门槛由 ≈57.5% 恢复标称 15%（阈值 0.15 未改）；spec 新增恒等式/中等降幅/空维数三回归 + `verify-dod-v274.js` ALL PASS；issue 台账 I-001 已 closed（owner=质量门控模块）。**① 可进入 A 轨尝试**（前置：无 v2.7.3 基线臂、维度命名不匹配两项附证仍在案）。
> 原挂账宿主「κ Round-2」已于 2026-09-07 降级为可选佐证（66 号 §5-6），本项**改绑可达触发**：① 缺陷单 I-001 修复后；③ 非 adversarial 真实语料批次（合规授权）入库后与判官池真实盲测同波执行。阈值不因补证结果下调（`blueprint-v274-20260828.md` §3 阈值定死）。

## [2.7.3] - 2026-08-28

### 写作产能波（roadmap v2.7 第四波）

- **风格模板自动套用**：4 维可量化风格因子（句长/标点/限定词频/视角漂移=0 硬约束）；一致率 ≥90%，P95<2s/章（>5k 字分块）；内容保真 diff（contentDrift≤10% 超限回退）；建议 diff 非强制覆盖。
- **回溯显影**：历史章节一致性扫描，命中 ≥90% / 误报 ≤10%（双人标注集 Kappa≥0.8）；非阻塞侧栏+置信度排序+一键忽略可撤销+低置信 <0.5 折叠；只读（永不改写正文）。
- **记忆自动改写**：pending/ready→accept 闸门（正式层零直写）；diff=0 字符级纯替换（声明替换点外零增删，diff 空为铁证）；拒绝保留记忆（不降级不删除）；确定性回填。
- **编辑真实 accept 率**：双标注+仲裁 ≥80%；P0 失败一票否决（剔除不计入）；闸门渗透测试 0 成功；P0>P1>P2 不变量。

## [2.7.2] - 2026-08-28

### 自动化闭环波（roadmap v2.7 第三波）

- **双门自愈回滚**：P0/P1 失败触发自动回滚（P2 仅建议）；成功率 ≥90%（注入 N=100），P95<60s 双条件；强制 trace 100% + 人工回滚通道 + 熔断（单章连续 ≥3 / 单波累计 ≥10）；静默回滚=0；只动 pending/ready 草稿。
- **熔断三态**：closed → open（300s 冷却转人工）→ half-open（1 次试探，成功转 closed 失败回 open）。
- **混沌平台**：默认 disabled，仅影子环境（只读回放），双人授权，只注可观测故障（网络/延迟/资源）；P0 一致性引擎只读保护壳（注入下 100% 保持）；`.novel/status.json` 零脏写。
- **冷评收口**：仅 Track A 机械门控（L9 文学分永不自动收口）；误结案 <2%（独立复核 N≥200，95%CI 单侧上界 <2%）+ 人工确认闸口 + 低置信转人工。
- **W3 采纳自动干预**：白名单动作（采纳/驳回/重评/标 P0/派发任务——永不改写正式内容）；100% 审计 trace（规则 ID + veto）；门控不变量 P0>P1>P2 零违反。

## [2.7.1] - 2026-08-28

### 对抗纵深波（roadmap v2.7 第二波）

- **D3 探针**：分层三票加权（规则 0.3+嵌入 0.4+一致性 0.3）；检出率 ≥90% 且误报率 ≤5% 双门同报；灰区 [0.4,0.7] 全量转人工复审（边界稳定 ≤1.5×）。
- **对抗样本扩库**：≥2× 基线（7 攻击族），入库 100% 标注复核，真阳性抽检 ≥95%（样本 ≥50），只增不改版本化。
- **在线持续回归**：金标（已 accept 稿件）日级 CI 门禁，0 回退=窗口内任一回退即阻断（检出<90% 或误报>5%）。
- **新攻击向量闭环**：语义改写（归一化→回译一致性）+ 越狱（指令覆盖+角色边界）——五段闭环（复现/检中/归因/补丁/回归）100%，各 ≥10 用例。
- **写作流保护**：误报降级为软告警（草稿标记/侧栏），绝不阻断 accept/回填；判定理由透明可查。

## [2.7.0] - 2026-08-28

### 门控地基波（roadmap v2.7 第一波）

- **门控解耦证明**：同稿 3 模型决策级三元一致率 ≥95%（95%CI 下限 ≥90%，N≥30）；结论翻转（pass↔fail）=0 红线；逐维 5% 容差仅辅助诊断。
- **换模型硬门**：模型指纹/版本/权重变更触发 100%（CI 监听模型清单）；漏报=0（注入阴性样本全捕获）；审计留痕。
- **版本锁**：build 产物哈希（前端 bundle + Rust 二进制）+ 门控配置全谱哈希（prompt/温度/权重）写 manifest；同 commit 两次构建一致；失配 fail-fast（不做静默降级）。
- **冷评全自动结案**：P0/P1 全自动 + P2 异常回退（单章分<8 或波动>1.5σ 回退人工）；零人工结案率 ≥90%，人工兜底 ≤10% 全留痕；审计报告 100% 可追溯；Draft-first 守卫只落 pending/ready。

## [2.6.13] - 2026-08-28

### 检测 W4 对抗压测 + 验收双门认证 + W3 显影补闭环（roadmap 9.5 Phase 3 收口）

- **对抗压测（W4）**：三路攻击（改写/风格迁移/水印剥离）各 N≥30 确定性生成器（seed 可复现）；通过率较 v2.6.12 冻结基线显著下降（配对 p<0.05 AND 降幅≥30%，绝对≥5pp 兜底）；对抗集与验收集零交集（防泄漏过拟合）。
- **双门认证**：四项 AND（中位≥9.5 ∧ 分章 σ<0.3 ∧ 分章 Δ<0.15）——任一章不过整书不过（防均分掩盖单章塌方）；独立复现 ≥9.0（跨种子硬门 ≥3 seed；换模型≥9.0 作泛化补证）；压测前后各跑一次产出衰减对比。
- **隐性价值显影闭环（W3）**：曝光（高亮）→感知（悬浮说明）→采纳（一键回传）三态埋点（覆盖 100%，回写成功率≥99%）+ 熔断降级（双门返工自动降级不阻塞发版）。
- **共识复核**：7 方向共识分复核 ≥9.5（独立评分取中位，ICC≥0.8）。
- **DoD 收口**：清单 100% 勾选 + DEFER 项登记 owner+日期 + 集成验收无 P0/P1 阻断。

## [2.6.12] - 2026-08-28

### 用户 W1-W4 + 测试 W2-W3（roadmap 9.5 Phase 3）

- **知情接受（W1）**：理由卡一键生成（可回溯锚点：来源/证据片段——防虚假归因）+ 知情接受率 ≥90% 硬门（N≥50；分母剔除未展示理由的灰盒事件）。
- **记忆固化主动召回（W2）**：accept 后主动召回相关固化记忆（非打断式侧边提醒）；召回→被 accept 硬口径（防刷量：展示不计数，reject 计负分）+ 成功率 ≥70%（N≥30）。
- **风格脚手架（W4）**：静态签名（句长/对话密度/叙事节奏指纹）作生成期软约束；可选+可关闭（防同质化，不自动重写既有章节）。
- **周度冷评（测试 W2）**：盲评流水线（评者非作者——不与改写链路耦合）；六维 overall 中位 ≥9.0 出关（N≥5）；Consistency(P0) 恒为硬门不得覆盖。
- **变异分水岭（测试 W3）**：影子分支内容变异 kill score ≥80%（语义余弦 <0.85 记有效变异；风格变异仅辅助观测不计门）+ 专项/混沌回归（故障注入限影子环境，0 阻断级失败，白名单豁免已知抖动）。

## [2.6.11] - 2026-08-28

### 域漂移基准 + 跨维交叉门 + 全文窗漂移门 + P0 锁死（roadmap 9.5 Phase 3）

- **域漂移基准（D1）**：(章次,模型,提示词) 三元组版本锚定（防漂移门无参照系）+ cosine 距离 + 训练分布 ±σ 硬基线（超阈即漂）。
- **跨维交叉门（D4）**：矛盾矩阵规则表（thril×pacing / consistency×anti_ai / pull×context）；多信号一致（≥2 矛盾）才判 AI；单维命中降级灰区（不杀）。
- **全文窗漂移门（D5）**：滑窗检测分序列（窗大小 3）；窗间漂移超阈（0.15）整章重检；合法手法（闪回/POV 切换/时间跳跃/梦境）零误杀。
- **P0 锁死（D7）**：状态机「任一 P0 开→LOCKED」；锁触发输出集=P0 项∪D8 未清 Q0 项（禁止静默清零）；仅显式逐项 close 才缩减；严格限定 P0（误扩 P1/P2 瘫痪产出）；Quality 高分不得解锁（对抗性负向测试）。
- **观测**：FDR 监控（D2，EWMA 控制图非硬门）/ 灰区复核（D6，进阈值 0.45/出阈值 0.55，双人盲评 Kappa≥0.7，阻断写作至人工复核）。

## [2.6.10] - 2026-08-28

### 写作 W3-W4 + 编辑 W2-W3（roadmap 9.5 Phase 3）

- **盲测复述（D1）**：一句话复述 ≥95% 命中率（口径冻结：要点召回率≥70% 记命中）+ 距离衰减曲线（长程记忆验证）。
- **伏笔追踪（D2）**：登记→回收闭环（key 归一化+别名词典，置信度≥0.7 才入册）+ 回扣质量二级校验（逐字复述偷懒回扣惩罚）。
- **伏笔差分入 P0（D4）**：纯函数集合运算（机械可判零 LLM）+ 跨段差分（人设漂移检测）；Quality 不得覆盖 P0。
- **独立签字表（D6）**：top/bottom 10% 结论摘要≥50 字+异议栏+原文引用≥10 字且与结论绑定（防只签不评/签而不看）。
- **观测**：回灌 dry-run（D3，只带锚点摘要）/ 双盲三编辑视角分裂（D5）/ 归因反哺（D7）。

## [2.6.9] - 2026-08-28

### 检测链强化（roadmap 9.5 Phase 2）

- **分层人类基线（D1）**：AI 风格真人子群 N≥200/层（不可退化为合并）+ 漂移阈值锁定 0.05 + 不回溯重判既有章节。
- **保角门（D2）**：split conformal + 残差式 nonconformity + 边际 FDR≤0.05（BH 校正）+ 最小窗 N≥200 兜底。
- **联合分布（D3，观测）**：多信号相关性 + 维度 2→10 退化检查（观测通道不升格硬门）。
- **标尺可信性（D4，观测）**：ECE + 单调性（最小形态，split hash 固定）。
- **单维方差门（D5）**：σ 冻结分维动态（软维 2.0-2.2 放宽/硬维 0.8-1.0 收紧）；只判不稳不判无效（真实低分须穿过门）；N≥5 才计入；缺元数据回退最宽松。

## [2.6.8] - 2026-08-28

### 写作意图 + 编辑校准（roadmap 9.5 Phase 1）

- **校准基线（D1）**：六维分维分布（N≥5）+ rubric 版本冻结 + 确定性（同输入同输出）。
- **地板闸（D2）**：consistency 9.0 单维一票否决 / anti_ai 8.5 / quality 8.5 不得覆盖 P0；只挡正文回填（草稿修正自由）；n<30 回退 P50 临时闸。
- **意图单射（D3）**：信号→诊断→动作表；伏笔/铺垫受保护（锁死需作者解封）；剥离进 pending 不静默丢弃；单射≠双向唯一（复调不压制）。
- **不可逆决策点（D4）**：append-only 日志 + hash 链校验 + 写前拒非追加（数据层强制）+ 锚件 Anti-AI 白名单。
- **改写判据（D5）**：复合触发（≥2 软维触地板 且 中位<9.0 才改写）；P0 失败短路抑制改写；可回滚/不可回滚二分类 + 快照锚点。

## [2.6.7] - 2026-08-28

### 地基波（roadmap 9.5 Phase 0——信任根先行）

- **黄金基线（D1）**：commit-pin + 产物 hash + 漂移探针（mismatch 即 fail）；只锁结构性约束（门控顺序 Consistency>Anti-AI>Quality——不锁文风）。
- **最小埋点（D2）**：3 事件钉死（app_launch/gen_done/crash）；独立 jsonl 通道 10MB 滚动；invoke 前隐私门；永不进入 Track A 硬门。
- **状态契约（D3）**：字段白名单 + 未知字段拒绝 + 章节状态机硬校验（不静默 coerce）。
- **提交纪律（D4）**：单章 Draft-first 闭环；正式正文+记忆成对（无中间态）。

## [2.6.6] - 2026-08-27

### 维护发版（notes-only）

- 性能基线 timestamp 刷新（测试自动产物，无功能变更）。
- 仓库清理：冗余远程分支归档删除、构建产物清理、知识库重新同步。

## [2.6.5] - 2026-08-26

### 评分缺口补足（7 团队共识 · 蓝图 blueprint-v265）

- **评分核心（D1）**：severity 硬否决/建议两档 + 降级封顶（降级永不触发硬否决）+ 四维清单状态机（指纹/判官/L9/anti-ai）。
- **旧分迁移（D2）**：旧分保留 + legacy 显式标记（不重算不追溯）+ schemaVersion 递增 + 幂等纯函数迁移。
- **文档三件套（D3）**：19 项术语→白话映射（加注双读）+ [STUB] 图例（占位非缺陷·零阳性）+ 重标定对照表（前后分/漂移/判官/签字位）。
- **运行保障（D4）**：申诉回执三块（因子链/基线版本/对照锚点——缺任一块拒收）+ 状态机 reject→draft 环回 + 稳定性门 N≥3 差≤0.5。

## [2.6.4] - 2026-08-26

### 检测对抗强化（7 团队共识 · 蓝图 blueprint-v264）

- **对抗回归集框架**（`src/lib/novel/adversarial/`）：改写攻击样本 schema（paraphrase/homoglyph/llm_rewrite × L1-L3）+ 分层召回计算 + 诚实报告（`data_status=stub` 不产模拟分——攻击面覆盖审计范式）。
- **双向似然诊断因子**（Binoculars 系）：LLR 数学计算（手工 logits fixture 可测）+ 对称聚合 + 显式降级语义（`model_available`/`llr=null`/`degraded`/`fallback_reason`）——与 sentenceEntropy 同级注册，ADR-19 机械层零 LLM。
- **原笔指纹基线**：句长/标点/对话/段落抽取 + 漂移检测（阈值 0.3）——判官池重标定参照。
- **判官池重标定计划**（引用锚点/滚动近端基线/L9 显式触发+回退）与 **L9 复验计划**（N≥5/漂移阈值/双签/升级路径）文档落盘。

## [2.6.3] - 2026-08-26

### 检索与评测工程（S5' / G1）

- **S5' 多源检索适配**：`novelMixedSearch` 六源混合检索（keyword/vector/graph/recent_chapter/canon）+ RRF 融合（rrfK）+ rerank，统一 `search-adapter` 派发。
- **G1 评测集落地**：`src/lib/novel/eval/` 整目录（schema/adapters/metrics/harness/report/gates/corpus-synth/l3-replay/index + A 门 spec×2 + C 门 real-llm 测试 + fixtures 含 V4 重建 baseline.json）。
- **真实基线门**：`scripts/eval-baseline.mjs`（`npm run eval:baseline`）+ `scripts/eval-extract-real.mjs`，入口 `npm run eval:l3`。
- **快照修复脚本**：`scripts/repair-snapshot-object-string.mjs`。

### de-ai F-009 迁移

- **F-009 112 词分级检测器**：`runDeAiDualPass` 真源收敛到 `de-ai-rules.ts`（112 词分级两遍 detect→rewrite→re-detect），`de-ai-dual-pass.ts` 改为兼容重导出；spec 重写为 F-009 契约 + tiered 分级表编辑 UI。

### canon_search 模块迁移

- `canon_search.rs` 从 `commands/` 迁至 `src/`（新增 `ensure_fts_index`、`FullTextSearchQuery`/`_score`），`lib.rs` 注册 `mod canon_search`；spec 随迁，`cargo test --lib canon_search: 52 passed, 0 failed`。

### typecheck 清理

- 修复 9 处 ISS-006/legacy 轨 typecheck 错误；清理 anti-ai spec TS6133 未用导入。

### Notes-only 发布

- 安装包资产沿用 v2.6.2；本次为源码 tip 语义发布，资产重建前不更新安装包。

## [2.6.2] - 2026-08-24

### 反AI 语料与遥测闭环（#34 / T01b 轨）

- **反AI影子遥测接线**：四因子池报告逐章写入 JSONL sink（F-34 同意开关默认关、CWE-532 脱敏、轮转保留）——≥200 章标定累积钟启动；门裁语义零变更（warn-only 不进门裁）
- **语料打包方案②**：合成种子构建期内嵌（60 片/93KB 入库），生产四因子零 node:fs 产出真值；修复 webview 下模块级 `fileURLToPath` 抛 ERR_INVALID_URL 导致整池加载失败的问题
- **授权语料参数化摄取管线**：`ingest-authorized-corpus.mjs`（§4 六值枚举强制、unlicensed 双重红线、同批跨层增量合并、配额硬上限与 stopping_conditions）
- **消费端守卫三件套**：`corpus-guard.mjs` indexed-only fail-closed 断言接入三个标定/画像脚本；打包器 genre 枚举 throw 式校验；16 项隔离不变量测试 + `corpus-check.mjs` 一致性校验器（蓝图 T01b-2）

### T36 精品模式（实验性，默认关闭）

- **精品模式为实验性功能，默认关闭**（`DEFAULT_PREMIUM_CONFIG.premiumMode = false`）。T36 终端硬门五项门槛机械层 3/3 PASS（一致性非劣/墙钟≤45min/无写入风暴），但**真实补验轮门槛①③ FAIL**：六维 overall 中位差 0.0（CI[-0.5,0] 含 0，未达 ≥+0.5）；盲评 Cohen's κ≈-0.01（随机水平，未达 ≥0.6）。
- 按蓝图契约处置：精品模式保持 opt-in 默认关闭；使用前建议先跑人工评估基准质量。
- 启用前置：`checkHardPreconditions`（canon_migration ≥ dual 且 reconcile 零差异持续 ≥3 章）+ 前缀缓存检查。
- 一键回退 `rollbackToSingleModel()`：premiumMode=false + 清空 fallbackChains + 关前缀缓存。

### Added

- **T32-T35 检索重调参 + 精品 registry + 哨兵**：rerank-api（custom endpoint 直连重排）+ embedding 三实现（Google/DashScope/Generic）+ canon_search.rs RRF 融合（α=0.08/β=0.75 网格扫描赢家 NDCG@10=0.941）+ model-resolver 五角色路由 + provider-registry add-only + premium-config/execution（GCR 两轮封顶 + 共识门 + 双判官）+ control-sentinels（13 分支互斥 + 720k 穷举哨兵）
- **T01b 语料 κ 盲标质量门**：`src/lib/novel/corpus-kappa.ts` Cohen's κ 纯函数计算（混淆矩阵→Po→Pe→κ）+ Landis-Koch 级别映射 + 黄金集合格线 GOLD_QUALIFIED_KAPPA=0.7 (A-21.2/A-23.2)；15 测试全绿；机械层零 LLM (ADR-19)；Draft-first (ADR-08) κ 结果先进 pending

### Fixed

- **eslint no-eval 规则注册**：`chunk-fingerprint.ts` 的 disable 指令引用了未注册的 `@typescript-eslint/no-eval`（该规则是 ESLint 内置非 TS 插件），改为 `no-eval` 恢复 T18 自设 "0 error" 底线
- **changelog-section 版本断言**：v2.6.1 发版漏改测试 mock 版本号（2.6.0→2.6.1），徽标匹配失耦修复

## [2.6.1] - 2026-08-23

### Added

- **反AI 文本来源埋点（#34 前置）**：新增 `AntiAiTextOrigin`（`ai_draft`／`user_text`／`unknown`）additive 可选字段；调用方经 `CorePackInputs.origin` 在 pack 层装饰进分析报告（`mech-pack` memo 点浅拷贝打标，`analyze` 本体保持 `text→report` 纯函数），`withPoolReportOrigin` 助手供测试与未来 #34 sink 复用；纯元数据绝不进 `finding` message、不影响任何门控结果。
- **route_shell_mode 值归一（#42，A-11 解锁条件 a 前半）**：`RouteShellMode` 新增 `authoritative` 别名档位并在 `resolveRouteShellMode` 单点归一为 `route`——消除「写 authoritative 静默回退 legacy」的失效路径；gate 集成测试钉住与 route 档等价。

### Fixed

- **反AI句式熵因子误报修复**：生产检测器由原始比特线 (<3.5 bits) 切换为认证链归一化口径 (<0.7, 归一化熵 = rawEntropy/log2(观测桶数))。中文句长普遍落在 ≤10 个 5 字符桶，log2(K)≤3.32 恒低于旧线，导致任意 ≥8 句章节必然产生熵 warn 噪声。切换仅削减 warn 噪声，门控语义不变 (warning-only)；新增孪生奇偶校验测试钉住双实现一致性。
- **反AI 影子画像脚本生产等价对齐**：采样口径对齐生产单元——移除 `>=30` 字过滤、`2500` 字窗 × `<=12` 窗全书等分偏移、去掉 `slice(0,8000)` 截断；PL warn 率由 35–53% 降至 0.0–0.8%，书口径 CV<0.30、FPR 0.88%（n=340 本）；新增书本级聚合视图与种子缺失中止守卫。

### Fixed（v2.5.1 发版后 CI 修复链）

- **CI**：vitest `retry: process.env.CI ? 2 : 0`（仅 CI 重试时序型 flaky，本地保持 loud fail；根因 knowledge-tree 回退标题连字符竞态已定位待修）
- **deps**：async-process/concurrent-queue 锁定版本从已 yanked 的 2.5.1 降回 2.5.0（修复 cargo metadata --locked 解析失败）
- **deps**：windows 0.61 → 0.62 绕开已 yanked 的 windows-future 0.2.1（其引用非 Windows 目标不存在的 IMarshal）
- **build**：windows 依赖移入 `[target.'cfg(windows)'.dependencies]`——声明与代码 cfg 门控对齐，修复 ubuntu/macos 编译 E0425
- **unix**：claude_cli.rs kill(pid) 补 u32→i32 显式转换（修复非 Windows 平台 E0308）
- 效果：master CI 自 v2.5.0 以来首次三平台全绿


## [2.6.0] - 2026-08-22

### Summary（摄取与索引增强 + 图谱精度 + 断点/伏笔增强 + 决策回放 + 角色工作台 + 自评估）

v2.6.0 聚焦 Read 侧摄取与索引质量、图谱可靠性、断点/伏笔生命周期，以及写作侧的可追溯性与角色/章节可视化。涵盖八项新能力。

### Added

- **EPUB/HTML 特化摄取 + 提取器注册表**：导入 EPUB/HTML 参考素材走特化管线，按文档类型自动分派对应提取器；缓存键已版本化，解析升级后旧缓存自动失效
- **跨页 chunk 指纹去重**：为 chunk 建立 SHA-256 指纹索引，跨页 / 跨章节重复片段只入库一次，检索更精准、向量库增长受控
- **chunk 表自动 compaction + 对账纯函数**：自动压缩碎片化记录，配套纯函数对账校验索引一致性，长线写作数据不漂移
- **图谱抽取双层精度过滤**：关系边先机械层校验再语义层复核，拦截幻觉边，保证图谱与检索基于可靠边集
- **阶段断点 TTL 配置 + 伏笔 abandoned 态**：断点保留时长（TTL）可配置、过期自动清理；伏笔新增 abandoned（废弃）态，废弃后不计入活跃债务与回收提醒
- **ContextPack 决策回放面板**：聊天内可折叠面板逐条展示上下文组入的记忆、命中来源与取舍顺序，追溯每次生成依据
- **角色工作台**：角色识别后在独立工作台视图集中呈现档案、状态、认知、关系与近期出场，快速切换独立工位
- **章节自评估**：结构化输出 `{score, gap, fix}`——质量评分、缺口定位与返修建议，返修前锁定问题点

## [2.5.1] - 2026-08-21

### Summary（工程卫生 + 文档对齐）

小版本维护：CI typecheck 口径统一、仓库清理（回收 94GB 构建产物）、CHANGELOG 补齐 v2.5.0 条目、文档站部署链修复（deploy-docs 触发分支从 release-b51ab03 改回 master，修复线上文档站停留在 v2.4.4 的脱节问题）。无功能变更，纯 notes-only 发版。

### Changed

- **CI**：typecheck 口径统一为 `npm run typecheck`（T00 步骤⑥，A-31）
- **文档站部署**：`deploy-docs.yml` 触发分支 `release-b51ab03` → `master`（根因修复：产品真源已回 master，旧绑定导致 Pages 部署与主线脱节）

### Fixed

- CHANGELOG 补记缺失的 [2.5.0] 条目（Wave 1-5 发布叙事此前仅存在于应用内 changelog.ts，未同步到本文件）
- README 版本徽标与 docs-site download/build 页版本引用同步至 2.5.1

## [2.5.0] - 2026-08-18

### Summary（五大 Wave：用户记忆 / @引用 / 计划模式 / 批量去AI味 / 上下文圆环）

v2.5.0 以五个 Wave 交付写作主链纵深能力，全部守 Draft-first 与机械层纯函数纪律；基线重冻（T00 最终门全量跑）后打 tag。发布叙事与 `src/lib/changelog.ts` 应用内条目一致。

### Added（Wave 1 用户记忆系统）

- **写作指纹记忆**：主链接线 + 会话单例 + 避用词 prompt 注入；设置页写作偏好最小表单（手动录入版，自动提炼计划在 v2.6）；de-AI 规则权重 + 六维审查校准联动

### Added（Wave 2 @引用系统）

- **@-mention 引用注入（混合检索三路融合）**：对话框输入 @角色/@地点/@设定 即触发三路融合（图谱活跃实体 + 向量检索 + 用户记忆）再生成；ContextPack 新增具名引用槽位，模型看到被引用记忆的精确内容 + 检索证据而非转述；与正文预算去重

### Added（Wave 3 计划模式）

- **确定性章节范围**：新增 Plan Mode 开关，先写本章计划（目标/节拍/人物/伏笔债务）再深度生成；计划约束生成 prompt 并喂给一致性引擎伏笔债务台账；Draft-first 依旧（计划先为 pending 草稿，accept 后生效）

### Added（Wave 4 批量去AI味）

- **一键处理整本项目**：DeAiBatch 库（并发调度 + 草稿 + 断点续跑 + 双 pass 适配器）按偏好去 AI 味规则矩阵与流派基线执行；实时进度对话框逐章回填/拒绝 + 全部回填；断点存于 status.json 重启可续跑

### Added（Wave 5 上下文用量圆环）

- **透明度可视化**：生成完成页纯 SVG 圆环展示上下文预算在记忆/检索/图谱/正文/其他五段的分配，读自冻结的 ContextPack.contextUsage 快照并 additive 写入 status.json；旧数据优雅降级

## [2.4.11] - 2026-08-18

### Summary（Phase 1 速赢：统一导出 DOCX + pangu 排版 + wake-lock）

基于双模型（GLM-5.2 产品视角 + deepseek-v4-pro 技术视角）联合制定的功能路线图 Phase 1 三项速赢落地：投稿链闭环（DOCX 导出）、排版质量（pangu 中英空格）、长任务防休眠（wake-lock）。全部守 A 既有纪律：零新重依赖（复用已有 docx-rs）、Draft-first、机械层纯函数。

### Added（统一导出 DOCX）

- **导出小说 Word 文档**：Rust 新命令 `export_novel_docx`（复用已有 `docx-rs` 依赖，非新增重库）；final 状态章节按章节号排序，标题映射 Heading1（Word 导航窗格/TOC 可用），正文按空行分段；TS 端 `exportNovelDocx` 复用 `exportProject` 的章节加载逻辑；设置页「数据管理」新增导出卡片（无项目时禁用）

### Added（pangu 中英空格排版）

- **format-normalizer 可选 pangu 步骤**：`formatNormalize` 新增 `enablePangu` 选项（默认 false 保向后兼容）+ `panguSpaced` 计数字段；在所有规范化（删除套话→替换→标点→数字→感叹号限额）之后追加中英自动空格；零 LLM 机械层纯函数，输出仍走 pending/ready 草稿

### Added（wake-lock 写正文防休眠）

- **Rust 电源管理命令**：`acquire_wake_lock` / `release_wake_lock`（`SetThreadExecutionState`，`Win32_System_Power` feature；非 Windows 目标 no-op 返回 false）；TS 封装 `src/lib/writing-wake-lock.ts`（`acquireWakeLock` / `releaseWakeLock` / `withWakeLock` try-finally 安全封装，任务抛错也释放）

### Notes

- notes-only release：安装包资产保持 **v2.4.6**，v2.4.11 为源码 tip（`smith/master`）
- Track A（机械门控）PASS；Track L9（书稿里程碑）N/A（纯应用发版）；Track B 分维诊断未触及
- 门控：`tsc --noEmit` 0 错误；`cargo test` 129 passed；vitest 8497 passed / 0 failed
- 路线图背景：A 覆盖 B 约 42-47%，Phase 1 为速赢补短（v2.4.11 notes-only），Phase 2 高价值纵深（v2.5.0 installer rebuild）待后续

## [2.4.10] - 2026-08-18

### Summary（UI↔后端契合联合审计 9 项修复）

基于双模型（deepseek-v4-pro + GLM-5.2）联合审计的 8 项 findings + 2 项规划阶段新风险，经 analyze→plan→execute→review 四阶段闭环交付的 9 项修复（26 文件，+469/−1313）。安全加固 + UI 弹性 + 死代码清理。

### Fixed（安全 — apiKey 明文持久化）

- **持久化边界加密接线（HIGH）**：project-store 6 对 `save*/load*`（llm/providers/search/embedding/multimodal/rerank）+ rerank 文件双写接入 AES-GCM 加密；运行时内存保持**明文**，仅持久化边界加密；加密失败**显式抛出**（无静默明文回退，`safeEncryptApiKey` 契约）；解密失败返回空串（跨设备用户重输）
- **一次性明文迁移**：新增 `migratePlaintextApiKeys()`，启动时检查**未解密的原始存储值**（非解密后内存值——后者永远看起来像明文会导致每次启动误重写），幂等短路；在 `initializeApp` 末尾调用；加写不删、可重入
- **备份指纹泄露（R-FINGERPRINT）**：备份导出排除 `qmai_fallback_fingerprint`，导入保护该键不被覆盖/写入

### Fixed（UI 弹性与 UX）

- **根 ErrorBoundary**：`main.tsx` 用 `<ErrorBoundary>` 包裹 `<App/>`，兜住 chrome 层（WelcomeScreen/sidebar/ActivityPanel）在 ContentArea 边界之外的崩溃
- **拆书任务持久化（R-INTERRUPTED-TASK）**：新建 `task-persistence.ts`（`loadTaskSummaries` + 500ms 防抖 `attachTaskPersistence`）；`book-analysis-store` 新增 `hydrateTasks` action；启动恢复时 running/paused → `error: "应用重启，任务已中断"`
- **CreateProjectDialog 初始化失败反馈**：异步初始化 reject → `alert("项目创建后初始化失败：…")`，不再静默
- **备份取消通道**：真实中断而非仅警告——Rust `AtomicBool` + `cancel_backup` 命令 + TS `cancelBackup()` + UI 取消按钮；逐文件/逐项目检查点；取消时先 `drop(zip)` 释放 Windows 文件句柄再 `remove_file`（否则句柄占用导致删除失败留残缺 zip）

### Removed（死代码清理 — 8 个孤儿 IPC + 关联 Rust 死代码）

- 删除未声明模块 `book_analysis.rs`（136 行）；删除 `workflow-extraction-engine.ts(+spec)`
- 移除 8 个无前端调用的孤儿命令：`vector_upsert/search/delete/count`、`hybrid_search`、`extract_pdf_images_cmd`、`extract_office_images_cmd`、`get_file_change_queue`，及关联 Rust 死助手函数/结构体/测试
- **保留**（F-DEAD-005）：`vector_legacy_row_count`/`vector_drop_legacy`、所有 `*_chunks`/`extract_and_save_*` 变体、`get_process_memory`（bench 用）；47 个活跃 IPC 契约语义不变

### Notes

- notes-only release：安装包资产保持 **v2.4.6**，v2.4.10 为源码 tip（`smith/master`）
- Track A（机械门控）PASS；Track L9（书稿里程碑）N/A（纯应用发版，不附书稿宣称）；Track B 分维诊断未触及
- 门控：`tsc --noEmit` 0 错误；`cargo test` 123 passed；聚焦 vitest 全绿；联合复核（deepseek + GLM）3 项 CHANGES-REQUESTED 全部修订
- 联合复核裁决记录：plaintext-on-disk 严重度采信 GLM 的 HIGH（已落盘事实）；ErrorBoundary 覆盖度采信 deepseek 的 MEDIUM（chrome 层缺口）；取消通道采信 deepseek 的真实中断方案

## [2.4.9] - 2026-08-17

### Added（测试覆盖率 100% 里程碑 — 全口径 statements/branches/functions/lines 达 100%）

- **覆盖率阈值固化**：`vite.config.ts` 设置四维阈值 **100/100/100/100**，由 Vitest coverage gate 持续机器校验；提交前跑 `npx vitest run src --coverage` 须全绿
- **测试套件扩充**：新增约 268 个 `.spec.ts`/`.spec.tsx` 文件覆盖既有未测模块；全量套件从 ~1009 增至 **8484 用例**（8484 passed | 2 skipped，EXIT=0）
- **不可达分支账本**：`docs/unreachable-branch-ledger.md` 记录所有经验证为「可证明不可达/死代码/v8 伪分支」的 `/* v8 ignore */` 注释位点与判定依据，作为覆盖率口径真源
- **版本同步工具**：`scripts/bump-version.mjs` 统一同步三处版本号（package.json / src-tauri/tauri.conf.json / src-tauri/Cargo.toml）

### Changed

- README version badge → **2.4.9**，新增 coverage 100% 徽标与质量门槛说明

### Fixed（根因修复 — 评审发现的既有 bug）

- `src/lib/text-chunker.ts` 段落循环条件修复：旧条件 `!lines[i].startsWith("|")` 在独立的单行 `|` 输入下陷入无限循环（空原子不断推入且 `i` 不前进）；新条件 `!(lines[i].startsWith("|") && lines[i+1]?.startsWith("|"))` 仅在真正的多行表格起始处中断，附带回归用例（lone-`|` 段落 + 单行表格完整性）
- `src/components/sources/source-sidebar.tsx` 轮询刷新修复：旧代码在 React 19 deferred updater 下 `completed.length` 始终为空 → `setExtractedPaths` 刷新为死代码；重构为闭包同步读取 + functional updater（`pendingDeletions` 合并 prev 态），消除 stale-closure clobber 竞态

### Notes

- notes-only release：安装包资产保持 **v2.4.6**，v2.4.9 为源码 tip（`smith/master`）
- 覆盖率测量口径：排除 `src/main.tsx`、`src/i18n/index.ts`、`src/config/help-links.ts`、`src/types/**`、`src/test-helpers/**`、specs/d.ts、`src/lib/novel/vendor/**`、`src/lib/novel/__fixtures__/**`
- 执行会话：`maestro-test-coverage-100-20260815-172608`（analyze→plan→execute→review→verify 五步全 terminal，已 seal）

## [2.4.8] - 2026-08-15

### Added（remaining-gaps 四波收口 — 18 项改进点全部落地）

- **W1 P0 能力收口**：R06 四维反查生产接线——`buildRelatedChaptersContext` 接入 context-engine 主装配（additive `pack.relatedChapters` 字段 + `relatedChaptersEnabled` 灰度开关默认开），并经 FIELD_CONFIGS 渲染进入生成 prompt；伏笔台账逾期 finding（threshold=5）接入调度管线
- **W2 P1 机械层补全**：de-ai 流派 8→14（女频现言/无限流/种田/职场商战/异能末世/轻小说二次元 + 同构基线）+ 结构化规则矩阵 24→28 满格（7 类别 × 4 严重度，critical/high 硬规则语义不变）；replacement-dict 扩充（DELETE_ON_SIGHT 35 / PHRASE 40 / WORD 40 / COLLOQUIAL 28，+36 条同表扩展）+ 白名单豁免/self-conflict 回归 9 用例
- **W3 P2 工程/UX 收口**：R12 组合根抽取（App.tsx 启动编排 → `src/lib/composition-root.ts`）；R16 债看板 UI（chase_debt/伏笔逾期/情绪债务三分类聚合 + i18n zh/en）；R17 章节版本 diff（snapshot-viewer 接 MonacoDiffEditor 只读对比）
- **W4 性能残留**：graph-adapter WIKILINK_RE 模块级预编译（消除每次调用重复编译）；community-summary 自写信号量限流并行（maxConcurrency=3，不引新依赖）；export 章节/快照 Promise.all 并行（写盘保序）；dimension-review 评估确认 6 维并行已落地
- **E2E 基建**：Playwright e2e（app.spec.ts）+ ci.yml 前端检查（typecheck/unit/e2e 可选）+ vite/playwright 配置

### Changed

- 21 个 TS 未使用/类型错误修复（facts-store/format-normalizer/related-chapters 等 7 文件，零运行时行为变更）
- 运行时测量基线刷新（ipc/lancedb/llm/memory/search/startup）

### Notes

- notes-only release：安装包资产保持 **v2.4.6**，v2.4.8 为源码 tip（`smith/master`）
- 收口文档：`docs/qmai-codex-delivery/20-roadmap-w3w4-shou-kou.md`（18 项改进点落地对照 + 数据负债台账）

## [2.4.7] - 2026-08-15

### Added (roadmap 3-session 执行管线 — 质量门控 + 连续性约束 + 检索智能)
- **S1 P1 机械层硬化**：normalizeText 零宽剥离 + 48 CJK 同形字还原 + TIER1 补 14 词（humanizer-zh 吸收）；replacement-dict + format-normalizer（成对引号/省略号/年份月日/感叹号≤5）；vectorstore hybrid_search（mem0 加性融合：语义+BM25+entity，rrf_fuse 降级）；facts-store（graphiti 时间窗 Fact 契约 + 文件真源 + 取代链）；de-ai-rules 双层结构化（7类×4级 + 8 流派基线）
- **S2 P0 连续性深化**：related-chapters 四维反查（伏笔/出场/状态/关系，recentWindow=10，maxResults=5）+ 伏笔逾期 finding 接线；novel-session-status chase_debt 契约（防重复计息，additive-optional 回读兼容）；story-thread-arcs Quillica 6 态状态机合并进 continuity 引擎（非双轨）；measurement-fingerprint 契约确认（跨 pack 叙事拒绝）
- **S3 P2 质量**：gate-v2-scoring（0.2/0.3/0.5 加权 + reading_power hook*0.4+coolpoint*0.3+micropayoff*0.3，P2 参考永不覆盖 P0）；i18n parity 测试 + 修复 194 个翻译缺口（zh +140 / en +54）；进程内伪端点契约测试（REV-CE-003 critical 短路，零真实 HTTP）
- EPIC-005 persona 侧车（人物认知错误 UX + 侧边栏 UI）

### Changed
- README version badge → **2.4.7**
- docs-site download / build pages → 2.4.7 (notes-only: installer 资产仍指向 2.4.6)

### Removed (repo hygiene)
- 本地构建产物 / 缓存（dist/、*.tsbuildinfo、临时脚本）
- 过期 harvest-staging 报告归档到 archives/

### Notes
- notes-only release：安装包资产保持 v2.4.6，v2.4.7 为源码 tip（与 v2.4.6 先例一致）
- 产品远程保持 smith only

## [2.4.6+docs-cleanup] - 2026-08-10

### Changed
- README version badge + install note → **2.4.6** (tip vs installer clarified)
- docs-site download / build pages → 2.4.6 asset names and highlights

### Removed (repo hygiene)
- Accidental tracked junk: `tr master`, `remote-changelog.ts`, `验证修复.js`, `去AI味Skill规则.md`, `PHASE_2.4_PROGRESS_REPORT.md`

### Notes
- Local-only cleanup: `dist/`, `*.tsbuildinfo`, hub one-off `_fix*` scripts (not product git)
- Installer assets remain **v2.4.6**; residual source tip may advance without new tag until next asset rebuild
- Product remote remains `smith` only

## [2.4.6+remaining] - 2026-08-10

### Added (remaining checklist K/U/D/M/P)
- Knowledge promote Wave B/C/rewrite candidates (specs)
- `review-job-lifecycle` advances status.review_job on six-dim runs
- Review UI: `ReviewJobStatusStrip` + Evidence export button
- Main-path `layeredRecall: default` + sectionCharBudget on chat/deep-chapter
- `deep-chapter-wallclock-bridge` from stage_metrics; StageMetricEntry stage widened
- M1 ADR: memory-op stays VIEW rehearsal (no dual store)

### Notes
- Memory floor D1 entity pages for book 8人 live under manuscript tree (not product git)
- embedding p95 smoke remains honest local proxy

## [2.4.6+s1-s8] - 2026-08-10

### Added (S1–S8 post-wave stack)
- L0–L3 memory map docs + creation/dev dual-track discipline (harvest-staging)
- Layered recall modes + per-section char budget on `contextPackToPrompt`
- L1 `MemoryAtomKind` classification on `memory-op` / planAddOpsFromCanonFacts
- Live Wave C hooks: dual-pass + statistical signature at pre_six_dim_review
- `review-job-ui` presentation model; `evidence-chain-export` review export entry
- `deep-chapter-wallclock` stage aggregation + `scripts/smoke-embedding-p95.mjs`
- Claude CLI settings copy: model channel (not Claude Code IDE writing)

### Notes
- All new diagnostics remain `productHardGate: false`
- thril/origin/main-rewrite remain rejected

## [2.4.6+wave-c] - 2026-08-10

### Added (Wave C KPI stack — Track B soft)
- `de-ai-percentile` soft FPR-oriented percentile bands + Chinese FPR proxy self-test
- `de-ai-dual-pass` score + remediation notes (no manuscript auto-rewrite)
- `evidence-chain` ConStory-style export from continuity/CED findings (not accept blocker)
- `statistical-ai-signature` Binoculars-inspired classProb+lexical proxy (experimental)
- Skill hooks: `createDeAiDualPassHook`, `createStatisticalAiSignatureHook`

### Notes
- thril/origin/main-rewrite remain rejected product boundaries
- All Wave C scorers declare `productHardGate: false`

## [2.4.6+wave-b] - 2026-08-10

### Added (Wave B KPI stack)
- `memory-op` ADD/UPDATE/DELETE/NOOP over TemporalFact VIEW + ingest plan rehearsal
- Persisted community summaries loaded into `ContextPack.communitySummaries` (token-capped)
- Minimal write/review split (`write-review-split`) + `status.review_job` (review never blocks write)

### Notes
- Memory ops do not create a second fact store (ANL-013 C4)
- Community pack field is compressible / optional; embedding search path unchanged

## [2.4.6+kpi] - 2026-08-10

### Added (Wave A module KPI stack)
- `ced-report` soft Consistency Error Density report + skill hook (not product hard gate)
- Temporal `invalidateFact` / `queryFactsAt` + audit one-liner
- `scripts/smoke-retrieval-p95.mjs` local FS pack-assembly p95 harness

### Notes
- CED logs in continuity preflight; never thril hard gate
- p95 smoke is disk proxy latency, not LanceDB embedding SLA

## [2.4.6] - 2026-08-10

### Added
- Full vendored avoid-ai-writing detector (`patterns.cjs`) + `analyzeAvoidAiPatterns` (Track B soft)
- Headless multi-chapter formal LLM extract script (`scripts/formal-llm-chapter-extract.mjs`)
- Tip-aligned installer rebuild (NSIS + portable) for mid-loop source

### Notes
- thril still not a product hard gate
- Formal extract does not rewrite draft.md; seed snapshots backed up under `.novel/snapshots/_backup-seed-*`

## [2.4.5+midloop] - 2026-08-10

### Added
- Literary gold scale (thril/pull, humanGoldFloor 9) + six-dim review inject (Track B only)
- Novel skill hooks (`pre_six_dim_review`, `pre_write_prompt`)
- Temporal facts soft-gap audit + measurement fingerprint + literary-experiment protocol helpers
- Headless scripts: production context-pack export (character-states + snapshot facts), gold seed/verify, thril smoke
- Track B avoid-ai mechanical slop skill hook (`createAvoidAiMechanicalSlopHook` → six-dim pre-review soft inject)
- `assertThrilProgressClaimAllowed` narrative guard for cross-pack thril curves

### Changed
- Review center: measurement fingerprint presentation; Track A/B copy remains non-hard-gate for thril
- Fallback character states prefer `.novel/character-states.json` before wiki entity pages

### Notes
- **Not** a thril/overall≥9 product hard gate
- Installer assets for tag v2.4.5 are already on GitHub; this tip is **source mid-loop** without a new NSIS rebuild unless tagged later
- Formal LLM chapter ingest remains optional: heuristic seed snapshots kept until app final+ingest or headless DI harness
- Gold-pack thril N=5 median 6.7 (Track B observe; not product blocker)

## [2.4.4] - 2026-08-02

### Added
- 角色光环 (Character Aura) 完整模块系统
  - `character-aura-builtin.ts` - 内置角色光环数据
  - `character-aura-context.ts` - 上下文管理
  - `character-aura-document.ts` - 文档处理
  - `character-aura-markdown.ts` - Markdown 渲染
  - `character-aura-research.ts` - 研究功能
  - `character-aura-store.ts` - 状态存储
  - `character-aura-types.ts` - 类型定义
- 聊天面板新增 hooks
  - `use-chat-llm-resolver.ts` - LLM 解析器
  - `use-chat-scroll.ts` - 滚动控制
  - `use-exemplar-state.ts` - 示例状态管理
- 图谱组件新增 hooks
  - `use-graph-data.ts` - 图谱数据管理
  - `use-graph-layout.ts` - 布局算法
  - `use-graph-node-editing.ts` - 节点编辑
- 新增情感密度检查脚本 `scripts/check-emotion-density.mjs`
- 新增临时文件清理脚本 `scripts/cleanup-temp.ps1`

### Changed
- 优化聊天面板组件性能
- 更新知识树组件
- 改进 Claude CLI 传输层
- 优化 LLM 客户端和提供者配置
- 更新构建配置 (vite.config.ts, tsconfig.app.json)

### Removed
- 删除临时 TypeScript 文件 (temp-*.ts)
- 删除参考文件 (*-reference.ts)
- 清理日志文件 (*.log, tsc-errors.txt)
- 删除测试报告 (test-mocks-*.json)
- 删除备份目录 (src/lib/__backups__/)

### Fixed
- 修复级联取消模式以正确传播 LLM 调用信号
- 移除 LGPL opencc-js 依赖，实现原生 MIT 解决方案
- 修复 wiki-store.spec.ts 类型错误

## [2.4.3] - 2026-07-31

### Added
- 性能基准测试套件 (6 个文件，21 项指标)
- IPC 延迟基准测试
- LanceDB 基准测试
- LLM 延迟基准测试
- 内存使用基准测试
- 搜索性能基准测试
- 启动时间基准测试

### Changed
- GitHub 仓库重命名：niko-hub → niko-buddy
- 完成 Niko Buddy 品牌重命名 (32 个文件)
- 设置和存储模块品牌更新 (10 个文件)
- 反馈部分许可证头部和文档注释更新

### Fixed
- ISS-20260731-001: agent-tools applyFileEdit 添加 isSafeIngestPath 守卫
- 解决所有 44 个 TypeScript 错误并重建便携安装程序
- 修复命名冲突问题 (QMAI → Niko Buddy)

### Security
- PAT-G2 twin mirror 安全补丁

## [2.4.2] - 2026-07-28

### Added
- RPC2-TASK-006/007/008: Finding 对比入口 + Draft-first 状态机 + 门控回检
- RPC2-TASK-005: de-ai-preview-dialog 替换为 Monaco diff 面板入口
- RPC2-TASK-004: 封装 MonacoDiffEditor 组件与单测
- RPC2-TASK-003: 抽出 generateReviewRewriteEdits 可复用 helper
- RPC2-TASK-002: 新增 diff.ts LCS 纯函数与单测
- RPC2-TASK-001: 添加 Monaco 依赖与 worker 配置

### Changed
- 重构审查流程以支持 Draft-first 模式
- 优化门控回检机制

## [2.4.1] - 2026-07-25

### Fixed
- 修复章节摄入流程中的多个 bug
- 优化上下文数据源性能
- 改进深度章节生成提示词

## [2.4.0] - 2026-07-20

### Added
- 深度章节生成功能
- 角色光环研究模块
- 社区摘要功能
- 事实快照系统

### Changed
- 重构小说主链代码结构
- 优化上下文装配流程
- 改进审查门控机制

---

## 版本历史说明

- **v2.4.x**: Niko Buddy 品牌升级系列
- **v2.3.x**: QMAI 核心功能完善系列
- **v2.2.x**: 性能优化和稳定性改进系列
- **v2.1.x**: 小说写作主链功能系列
- **v2.0.x**: Tauri 2 架构升级系列

[2.7.4]: https://github.com/Smith-106/niko-buddy/compare/v2.7.3...v2.7.4
[2.7.3]: https://github.com/Smith-106/niko-buddy/compare/v2.7.2...v2.7.3
[2.7.2]: https://github.com/Smith-106/niko-buddy/compare/v2.7.1...v2.7.2
[2.7.1]: https://github.com/Smith-106/niko-buddy/compare/v2.7.0...v2.7.1
[2.7.0]: https://github.com/Smith-106/niko-buddy/compare/v2.6.13...v2.7.0
[2.6.13]: https://github.com/Smith-106/niko-buddy/compare/v2.6.12...v2.6.13
[2.6.12]: https://github.com/Smith-106/niko-buddy/compare/v2.6.11...v2.6.12
[2.6.11]: https://github.com/Smith-106/niko-buddy/compare/v2.6.10...v2.6.11
[2.6.10]: https://github.com/Smith-106/niko-buddy/compare/v2.6.9...v2.6.10
[2.6.9]: https://github.com/Smith-106/niko-buddy/compare/v2.6.8...v2.6.9
[2.6.8]: https://github.com/Smith-106/niko-buddy/compare/v2.6.7...v2.6.8
[2.6.7]: https://github.com/Smith-106/niko-buddy/compare/v2.6.6...v2.6.7
[2.6.6]: https://github.com/Smith-106/niko-buddy/compare/v2.6.5...v2.6.6
[2.6.5]: https://github.com/Smith-106/niko-buddy/compare/v2.6.4...v2.6.5
[2.6.4]: https://github.com/Smith-106/niko-buddy/compare/v2.6.3...v2.6.4
[2.6.3]: https://github.com/Smith-106/niko-buddy/compare/v2.6.2...v2.6.3
[2.6.2]: https://github.com/Smith-106/niko-buddy/compare/v2.6.1...v2.6.2
[2.6.1]: https://github.com/Smith-106/niko-buddy/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/Smith-106/niko-buddy/compare/v2.5.1...v2.6.0
[2.5.1]: https://github.com/Smith-106/niko-buddy/compare/v2.5.0...v2.5.1
[2.5.0]: https://github.com/Smith-106/niko-buddy/releases/tag/v2.5.0
[2.4.11]: https://github.com/Smith-106/niko-buddy/compare/v2.4.10...v2.4.11
[2.4.10]: https://github.com/Smith-106/niko-buddy/compare/v2.4.9...v2.4.10
[2.4.9]: https://github.com/Smith-106/niko-buddy/compare/v2.4.8...v2.4.9
[2.4.8]: https://github.com/Smith-106/niko-buddy/compare/v2.4.7...v2.4.8
[2.4.7]: https://github.com/Smith-106/niko-buddy/compare/v2.4.6...v2.4.7
[2.4.6]: https://github.com/Smith-106/niko-buddy/releases/tag/v2.4.6
[2.4.5]: https://github.com/Smith-106/niko-buddy/releases/tag/v2.4.5
[2.4.4]: https://github.com/Smith-106/niko-buddy/compare/v2.4.3...v2.4.4
[2.4.3]: https://github.com/Smith-106/niko-buddy/compare/v2.4.2...v2.4.3
[2.4.2]: https://github.com/Smith-106/niko-buddy/compare/v2.4.1...v2.4.2
[2.4.1]: https://github.com/Smith-106/niko-buddy/compare/v2.4.0...v2.4.1
[2.4.0]: https://github.com/Smith-106/niko-buddy/releases/tag/v2.4.0
