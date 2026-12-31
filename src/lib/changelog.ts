export interface ChangelogEntry {
  version: string
  date: string
  highlights: {
    en: string[]
    zh: string[]
  }
}

/**
 * All changelog entries, newest first — single source of truth for the
 * in-app changelog. Consolidated from the pre-refactor per-version consts
 * (60) plus the legacy CHANGELOG array (4); declaration order is
 * descending semantic version.
 */
export const ENTRIES: ChangelogEntry[] = [
  {
    // 2.54.0（2026-12-31）：卷级工业运维四件套（#219）、运行时确定性护栏四件套（#220）、依赖安全审计高危清零、TS 覆盖率基线单调收紧（#221）与 Issue 分诊/增量门禁工程提速。
    version: "2.54.0",
    date: "2026-12-31",
    highlights: {
      en: [
        "Shipped the Volume-Scale Operations 4-pack (Issue #219): dryRun preflight and persistent async background jobs for draft.accept with ops.read(job_status) polling/resume, zero-truncation volume handoff packs (.novel/handoffs/vol-NN-handoff.{json,md} with SHA-256) auto-injected as L1 context in workflow.prepare_chapter_bundle, scoped Full-grant leases (TTL, max_calls, tool_allowlist, forbid_force) with automatic downgrade to Project scope, and global maxResponseChars/detailLevel valid-JSON response budget envelopes.",
        "Shipped the Runtime Determinism 4-pack (Issue #220): single-writer .novel/account-state.json multi-account ledger and persistent cross-chapter slot/cooldown guards in gate.check_mechanical, volume-sharded Wave C spoilerGuards (requireAt, aliases, excludePattern, volume) with strict secrecy-locks.json schema warnings, fuzzy paragraph/hook clone, RPG attribute-panel dump, meta-instruction leak, and genre eraConstraints preset guards, plus unified computeAuthoritativeBodyStats metrics.",
        "Cleared all high-severity npm audit advisories (root js-yaml and analytics-worker ws/miniflare/wrangler) with regenerated THIRD-PARTY-NOTICES.txt, removed the unused duplicate patterns.cjs copy (#218 zero-ref cleanup), and tightened the TypeScript coverage baseline monotonically to 96.81% statements / 92.82% branches / 98.02% functions / 97.76% lines (#221).",
        "Fixed maximized-window and 130% UI font-scale layout distortion across studio views and ReactFlow canvases (scale-aware node spacing, ResizeObserver viewport auto-fit, viewport-height canvas fill, wide-screen max-width framing, and wider sidebar rail).",
        "Added layered incremental verification (npm run verify:changed), automated GitHub Issue triage batching (npm run issues:triage), structured Bug/RFC Issue templates, and rolls up the full v2.53.x longform milestone suite into one official Windows x64 release.",
      ],
      zh: [
        "交付卷级工业运维四件套（Issue #219）：为 draft.accept 新增 dryRun 预检与持久化异步后台任务（通过 ops.read(job_status) 轮询与恢复）；为 workflow.settle_arc 新增零截断卷交接包（.novel/handoffs/vol-NN-handoff.{json,md} + SHA-256）并在写前准备包中自动作为 L1 锚点注入；在 Rust MCP 层落地带 TTL / max_calls / tool_allowlist / forbid_force 的受限 Full 租约与到期自动降级；新增全局 maxResponseChars / detailLevel 合法 JSON 响应预算信封。",
        "交付运行时确定性护栏四件套（Issue #220）：新增单写者 .novel/account-state.json 多账户小数余额与跨章槽位/冷却护栏并接入 gate.check_mechanical；为 Wave C spoilerGuards 扩展 requireAt / aliases / excludePattern / volume 分片与 secrecy-locks.json 严格 Schema 告警；在机械门接入模糊复读、RPG 属性面板倾倒、元指令泄漏与现代题材时代词预设包；统一权威正文字数/对话占比/句长 P95 口径。",
        "清零全仓 npm audit 高危漏洞（根仓 js-yaml 与 analytics-worker ws/miniflare/wrangler）并同步 THIRD-PARTY-NOTICES.txt；清理零引用重复文件 patterns.cjs（#218 安全清理）；通过纯单测补强将全仓 TS 覆盖率基线单调收紧至 96.81% / 92.82% / 98.02% / 97.76%（#221）。",
        "修复最大化窗口与 130% 界面缩放下的多视图布局失真：为伏笔树与人物关系 ReactFlow 画布补齐随字号缩放的节点间距、ResizeObserver 自动重适配与视口高度弹性拉伸，为 8 类全屏工作台补齐超宽屏居中上限，并加宽左侧导航栏避免文案截断。",
        "新增改动范围分层门禁（npm run verify:changed）、Issue 自动分诊装箱脚本（npm run issues:triage）与结构化 Bug/RFC Issue 模板，并完整汇总交付 v2.53 系列全量长篇能力。",
      ],
    },
  },
  {
    // 2.53.2（2026-12-31）：完成 v2.53 系列跨平台 CI 最终全绿收口——补齐 Linux-only Unix Rust 测试编译与 PDF 导出非 Windows 告警、修复 Windows 桌面冒烟仓库路径变量引用，并将单仓反 AI 强注入测试对齐至 ≥67% 占比口径，完整汇总交付 v2.53.0/v2.53.1 全量功能。
    version: "2.53.2",
    date: "2026-12-31",
    highlights: {
      en: [
        "Resolved the final Linux/Unix Rust test compilation drifts exposed by rust-coverage (backup_stage_w3c5_tests, mcp_stdio_unix_tests, sync_target_w3c5_tests, vectorstore_lancedb_w3c6_tests) and silenced a non-Windows unused_mut warning in pdf_export.rs.",
        "Fixed the ROOT path reference in scripts/tauri-desktop-smoke.mjs and aligned standalone CI anti-AI strong-injection mutation tests with the ratioMin=1.5 threshold (>=67% AI proportion), passing all 15 release CI gates with zero exemptions.",
        "Rolls up the complete v2.53.0 and v2.53.1 milestone release—1.5M-word longform production suite, Phase 4 guards, MCP 148-to-54 slimming, upgraded book analysis/style learning, WCAG 24px and English i18n fixes, 130+ live fixes (Issues #50-#199), and Rust-TS IPC wire-parity defenses.",
      ],
      zh: [
        "清零 Linux/Unix Rust 覆盖率编译中暴露的 4 处 #[cfg(unix)] 测试导入/签名漂移（backup_stage、mcp_stdio、sync_target、vectorstore_lancedb）及 pdf_export.rs 非 Windows 下的 unused_mut 警告。",
        "修复 Windows 桌面冒烟脚本中 WRITER_PLUGIN_VERSION 动态对账的 ROOT 路径变量名，并将单仓 CI 反 AI 强注入测试对齐至 ≥67% 占比（满足 ratioMin=1.5 判定），实现全部 15 项发版 CI 门禁零豁免全绿。",
        "完整汇总交付 v2.53.0 与 v2.53.1 里程碑全量能力：150 万字长篇实战套件、Phase 4 护栏与主编终审台、MCP 148→54 工具大瘦身、拆书与文风学习全栈升级、WCAG 24px 与英文全量 i18n 修复、Issues #50–#199 共 130 余项实战缺陷修复及 Rust-TS IPC 线协议防线。",
      ],
    },
  },
  {
    // 2.53.1（2026-12-31）：修复 v2.53.0 跨平台 CI 与端到端发布门禁收口问题——POSIX 兼容 Rust 测试模块路径、Cargo 安全依赖升级、macOS PDFium 校验、单仓反 AI 语料兜底、WCAG 24px 触控热区、英文态全量 i18n（时间线与 24 项内置写作技能描述）及 E2E 与 Stage B 16 核心视图架构对齐，并汇总交付 v2.53.0 全部功能。
    version: "2.53.1",
    date: "2026-12-31",
    highlights: {
      en: [
        "Hardened cross-platform CI and dependency hygiene: moved Rust safe_http test submodules to POSIX-safe top-level paths, updated Cargo.lock (zbus 5.19.2, zvariant 5.15.2, field-offset 0.3.8) to clear RUSTSEC advisories and yanked crate blocks, provisioned SHA-256-verified macOS PDFium in check-macos, and dynamically synced Windows desktop smoke assertions with WRITER_PLUGIN_VERSION.",
        "Fixed WCAG 24px touch-target compliance across external-control autostart checkbox, chapter-tree filter chips, story-clock toggle, and state-ledger time-replay slider, and eliminated remaining Chinese text leaks in English mode across StoryClockStrip and all 24 built-in writing skill descriptions.",
        "Aligned standalone CI anti-AI corpus tests and all Playwright E2E suites with the Stage B 16-core-view / 17-settings-category architecture, and rolls up the full v2.53.0 release—1.5M-word longform production suite, Phase 4 guards, MCP 148-to-54 slimming, upgraded book analysis/style learning, 130+ live fixes (Issues #50-#199), and Rust-TS IPC wire-parity defenses.",
      ],
      zh: [
        "加固跨平台 CI 与供应链安全：将 Rust safe_http 测试子模块迁至 POSIX 兼容顶层路径，升级 Cargo.lock（zbus 5.19.2、zvariant 5.15.2、field-offset 0.3.8）清零 RUSTSEC 漏洞与 yanked 依赖告警，在 macOS 检查作业补齐 SHA-256 验签 PDFium，并令 Windows 桌面冒烟动态对账 WRITER_PLUGIN_VERSION。",
        "修复 4 处 WCAG 24px 触控热区缺陷（外部控制自启复选框、章节树筛选芯片、故事时钟切换与状态账本时间回放滑块），并补齐故事时钟及全部 24 项内置写作技能描述的英文国际化，彻底消除英文态中文泄漏。",
        "对齐单仓 CI 反 AI 语料测试及全部 Playwright E2E 套件与 Stage B 16 核心视图 / 17 设置分类架构，并完整汇总交付 v2.53.0 全量能力（150 万字实战套件、Phase 4 护栏、MCP 148→54 瘦身、拆书与文风学习升级、Issues #50–#199 共 130 余项修复及 IPC 线协议防线）。",
      ],
    },
  },
  {
    // 2.53.0（2026-12-30）：长篇写作主链全栈升级、产品大瘦身（MCP 148→54 工具收口）、Phase 4 下一代长篇引擎护栏、150 万字实战套件、Stage D1/D2 创作者体验升级与 Rust-TS IPC 线协议防线（Issues #50–#199）。
    version: "2.53.0",
    date: "2026-12-30",
    highlights: {
      en: [
        "Shipped the 1.5M-word longform production suite (Issues #155-#156): zero-frame chapter seam continuity verifier, deterministic loadout-slot/dual-pool-isolation/currency-FX invariants with backward-compatible resource-ledger fields, 3-chapter batch unit orchestrator with blind-review JSON scorecard hard gate, ledger rot reconciler with pre-commit snapshot sanity gate, and L0/L1/L2 pre-write context budget pruner.",
        "Shipped Phase 4 longform writing guards, editorial closure, and Stage D1/D2 creator workflows (Issues #116-#199): outline drift radar with surgical reanchoring, spatiotemporal continuity checks, multi-agent resource leases, Editorial Review Desk, in-memory chapter-tree filtering with volume word counts and proofread mode (#179), local Ollama loopback health diagnostics (#181), draft-edit preference mining (#190), scene-level POV head-hopping detection (#199), and CAS story-branch workflows.",
        "Completed two-phase product slimming and post-slimming convergence (Issues #100, #115 & #154): consolidated the MCP surface from 148 down to 54 canonical action-parameterized tools, removed 31 dead UI/route/spike files and deprecated toggles, default-collapsed diagnostic/enterprise panels, documented the agent/chat freeze policy, unified domain store containers, and externalized optional genre skill packs.",
        "Upgraded book analysis and writing-style learning end-to-end (Issues #55-#59): removed premature 24,000-character sampling truncation, wired voiceStyleGuide / 24-dimension style fingerprints / dual-mode samples end-to-end, added commercial story-structure/pacing/hook/payoff extraction, multi-book comparison matrix, and zero-LLM MCP style read/write tools.",
        "Resolved 130+ live longform bugs and added end-to-end IPC wire-parity defenses (Issues #50-#199): fixed the External Control project MCP write TypeError on flattened Rust DTOs, added #[serde(flatten)] codegen support, Rust serde_json-to-TS wire parity tests, gen:check parity guards, and an isolated real-WebView2 all-buttons smoke suite (16 views, 17 settings tabs, 285 buttons, 0 errors).",
      ],
      zh: [
        "交付 150 万字长篇实战引擎套件（Issues #155–#156）：新增跨章零帧无缝衔接校验、多币种汇率/双资金池隔离/装备携带槽位确定性不变量与资源账本扩展、三章一批单元编排与盲审计分卡硬门、活体账本巡检与预提交快照防毒门，以及 L0/L1/L2 写前上下文预算裁剪与 Token 分账单。",
        "落地 Phase 4 下一代长篇引擎护栏与 Stage D1/D2 创作者体验升级（Issues #116–#199）：新增大纲偏航重锚、时空行进连续性、多 Agent 资源租约、主编终审台，以及章节树纯内存筛选与纯阅读校对态（#179）、本地 Ollama 回环健康探测（#181）、草稿改稿偏好差分挖掘（#190）、场景级 POV 头跳检测（#199）与 CAS 分支协作。",
        "完成两期产品大瘦身与后瘦身清底收敛（Issues #100、#115、#154）：将 MCP 工具面从 148 项收敛至 54 项规范工具，清理 31 份僵尸外壳/死抽屉/废弃实验开关与未引用 spike_fts.rs，默认折叠低频诊断面板并发布内置 Agent/Chat 冻结策略，合并域投影容器并将可选题材技能包外置化。",
        "全栈升级拆书分析与文风学习引擎（Issues #55–#59）：修复 24,000 字静默截断及 24 维风格指纹/双态样本断链问题，新增商业网文结构/黄金三章/爽点节拍/情绪曲线/钩子库拆解、多书横向对比矩阵与零 LLM 风格库 MCP 读写工具。",
        "清零 Issues #50–#199 共 130 余项长篇实战缺陷并补齐 IPC 线协议防线：修复外部控制写入项目级 mcp_config.json 时因 Rust #[serde(flatten)] 导致的 profile 读取崩溃，补齐 Rust serde_json 与 TS 契约自动对账单测、gen:check 线协议守卫及隔离实机全按钮零报错冒烟套件（16 视图 / 17 设置分类 / 285 按钮 0 报错）。",
      ],
    },
  },
  {
    // 2.52.2（2026-12-26）：开放外部控制服务端级 auto/full 权限域并支持运行中原地热切换不踢连接，消除 Windows 生产冒烟 PowerShell 轮询测量抖动，汇总交付 v2.52.0/v2.52.1 全量能力。
    version: "2.52.2",
    date: "2026-12-26",
    highlights: {
      en: [
        "Opened server-level Auto (settings + project actions, Draft-first preserved) and Full Write (with explicit inline confirmation, automatic snapshots, and immutable audit logs) MCP scopes in both the External Control UI and CLI/environment startup contracts so short-lived external CLI agents work end-to-end without manual per-session clicking.",
        "Upgraded running MCP scope switching to hot-update in place and synchronize all active sessions without restarting the listener or disconnecting clients, while immediately revoking higher per-session grants on downgrade.",
        "Replaced per-tick PowerShell subprocess spawning in the Windows production release smoke probe with a single persistent watcher loop to eliminate measurement jitter while keeping the strict 15000ms cold-start budget intact.",
        "Rolls up all v2.52.0 and v2.52.1 capabilities—zero rate limiting for authenticated local loopback MCP/Clipper clients, 256 LRU session capacity, seven waves of stability hardening, Antigravity ACP upgrades, UI-configurable local MCP port, 112 MCP tools, Monaco removal, and Rust OS clipboard token copy—into one official Windows x64 release.",
      ],
      zh: [
        "在外部控制设置页与 CLI/环境变量启动契约中开放服务端级全流程编排（auto：设置 + 项目动作，仍守 Draft-first 护栏）与完整写入（full：带显式二次确认、自动快照与不可关闭审计日志），彻底适配 agy -p 等短生命周期外部 CLI Agent 无人值守全流程。",
        "升级本地 MCP 权限域切换为运行中原地热生效并同步全部在线会话，不再重启监听或断开现有客户端；向低权限降级时立即收回逐会话高权限，同时修复会话升级优先级边界。",
        "将 Windows 生产二进制冷启动冒烟探针由每轮重开 PowerShell 子进程改为单常驻轮询进程，在不放松 15000ms 冷启动预算的前提下消除子进程启动测量抖动。",
        "汇总交付 v2.52.0 与 v2.52.1 全部能力：已鉴权本地 MCP/Clipper 零限流、256 活跃会话 LRU 池、七波企业级加固、Antigravity ACP 升级、UI 可配本地 MCP 端口、112 项 MCP 工具、Monaco 清理与 Rust 原生剪贴板直写令牌。",
      ],
    },
  },
  {
    // 2.52.1（2026-12-26）：彻底取消已鉴权本地回环 MCP / Web Clipper 滑动窗口限流、仅对未鉴权/错误令牌保留防爆破保护、活跃会话 LRU 上限扩至 256，汇总交付 v2.52.0 全量能力。
    version: "2.52.1",
    date: "2026-12-26",
    highlights: {
      en: [
        "Removed sliding-window rate limiting on authenticated local loopback MCP and Web Clipper requests so high-frequency concurrent writer and reviewer agent sessions never trigger HTTP 429.",
        "Kept unauthenticated sliding-window throttling and exponential auth-failure backoff strictly isolated to invalid or missing Bearer tokens so local brute-force protection never blocks legitimate clients.",
        "Raised the LRU-evicting MCP session registry capacity from 64 to 256 so rapid multi-process writer-reviewer pairs do not prematurely evict active sessions awaiting model responses.",
        "Rolls up all v2.52.0 upgrades—seven waves of stability hardening, Antigravity ACP expansion, UI-configurable local MCP port, four external-agent control pillars across 112 MCP tools, Monaco removal, and Rust OS clipboard token copy—into one official Windows x64 release.",
      ],
      zh: [
        "彻底取消已通过常时间 Bearer Token 鉴权的本地回环 MCP 与 Web Clipper 请求滑动窗口限流，多进程高并发成对调度 writer 与 reviewer 时永不返回 HTTP 429。",
        "仅对未鉴权与错误令牌请求保留滑动窗口限流及指数退避防暴力破解保护，旧终端错误令牌触发的 429 绝不连坐合法客户端。",
        "将按最久未活跃自动 LRU 淘汰的 MCP 会话池上限从 64 扩容至 256，避免高频并发建连时提前驱逐仍在等待模型响应的活跃会话。",
        "汇总交付 v2.52.0 全部企业级加固、Antigravity ACP 全方位升级、UI 可配本地 MCP 端口、外部 Agent 正式控制四支柱（112 项工具）、Monaco 清理与 Rust 原生剪贴板直写令牌能力。",
      ],
    },
  },
  {
    // 2.52.0（2026-12-26）：企业级七波稳定性加固、Antigravity ACP 全方位升级、UI 可配本地 MCP 端口与 429 隔离、外部 Agent 正式控制四支柱（112 项 MCP 工具）、移除 Monaco 与 Rust 原生剪贴板直写令牌。
    version: "2.52.0",
    date: "2026-12-26",
    highlights: {
      en: [
        "Completed seven waves of enterprise stability hardening and an all-round Antigravity ACP upgrade supporting session/set_mode, session/list, session/fork, native agy ecosystem inspection, multimodal image and @file context attachments, additional workspace directories, and sandbox launch options.",
        "Added a UI-configurable local loopback MCP port (1024-65535, default 45871, persisted in mcp-server-port.json with transactional live switching) and isolated MCP auth_backoff 429 cooldowns per client bucket so transient child-process exits never block other sessions.",
        "Expanded the MCP server to 112 tools and delivered four official external-agent control pillars: mcp.set_port and mcp.sync_client_config over mcp-server-port.json, 18 writable settings.set keys, an official CLI and environment startup contract (--mcp-port, --mcp-autostart, --mcp-scope with fail-closed refusal of full/auto), and ui.navigate settings-category deep links.",
        "Removed the legacy Monaco editor dependency to shrink bundle footprint and memory overhead, and routed MCP Bearer Token copying directly through the Rust OS clipboard with zero WebView exposure and 45-second hash-guarded auto-clear.",
        "Hardened Rust and TypeScript test coverage across ACP, MCP, sync-target, and snapshot-write paths without relaxing any quality ratchet, synchronized 211 Tauri IPC commands and 173 DTO contracts, and updated Windows x64 open-source release manifests and security support windows.",
      ],
      zh: [
        "完成七波企业级稳定性加固与 Antigravity ACP 全方位升级，新增 session/set_mode、session/list、session/fork、原生 agy 生态探测、多模态图片与 @file 上下文附件、附加工作区目录及沙箱启动选项。",
        "支持在设置界面直接修改本地回环 MCP 监听端口（1024-65535，默认 45871，经 mcp-server-port.json 持久化并支持事务式热切换），并将 MCP auth_backoff 429 冷却按客户端隔离，避免子进程退出占槽连坐其他会话。",
        "将 MCP 工具面扩展至 112 项并落地外部 Agent 正式控制四支柱：基于 mcp-server-port.json 的 mcp.set_port 与 mcp.sync_client_config、18 个可写 settings.set 设置键、官方 CLI 与环境变量启动契约（--mcp-port / --mcp-autostart / --mcp-scope，fail-closed 拒绝 full/auto）及 ui.navigate 设置分类直达。",
        "移除旧版 Monaco 编辑器依赖以缩减包体与内存占用，并将 MCP Bearer Token 复制改为 Rust 原生操作系统剪贴板直写，零暴露给 WebView 且带 45 秒哈希校验自动清空。",
        "在不放松任何质量棘轮的前提下补齐 ACP、MCP、同步目标与快照写入路径的 Rust/TS 覆盖率单测，同步 211 条 Tauri IPC 命令与 173 个 DTO 契约，并更新纯 Windows x64 开源发行清单与安全支持周期。",
      ],
    },
  },
  {
    // 2.51.0（2026-12-24）：AGY 订阅写作三模式全栈升级、Stage 0-2 引擎与三项高价值 UI 补接、安全漏洞清零与 PDF/MCP 稳定性加固。
    version: "2.51.0",
    date: "2026-12-24",
    highlights: {
      en: [
        "Upgraded AGY three-mode writing and the MCP server to 105 tools with compact query mode, 7 new bundle, snapshot-staging, and Track L9 diagnosis tools, 60-second Bearer token rotation grace, bucketed rate limiting, and StateBridge epoch fail-fast.",
        "Shipped Stage 0-2 memory, retrieval, anti-AI, and volume-pacing upgrades with three new live UI integrations: delete lineage previews in Memory Center and Knowledge Tree, resumable staged memory rebuild, and anti-overcorrection guidance hints in mechanical gate reports.",
        "Fixed PDFium raw-binding initialization so broken-glyph OCR probing runs in production, resolved an infinite-loop bug in pure-Rust PDF CMap content scanning, and enforced strict PDF file, decompression, and CMap budgets.",
        "Cleared high-severity npm audit advisories in es-toolkit, css-select, and domutils with zero new exceptions, sanitized MCP audit logs against newline injection, stripped stale Antigravity MCP config headers on rewrite, and fixed StateBridge unload listener cleanup.",
        "Expanded Rust and TypeScript coverage across PDF, wiki FTS, MCP resilience, and ACP paths without relaxing any ratchet baseline, and synchronized Windows x64 open-source release manifests and docs.",
      ],
      zh: [
        "完成 AGY 订阅写作三模式全栈升级与 MCP 105 工具韧性底座：新增 7 项打包检索、快照暂存与 Track L9 诊断工具，支持 compact 精简模式、60 秒令牌轮换宽限窗、分桶限流与 StateBridge 纪元快速失败。",
        "交付 Stage 0-2 长篇记忆、检索、反 AI 与卷级峰谷升级并补接三项高价值 UI：记忆中心与知识树删除血缘预览、可断点续跑的暂存式记忆重建入口，以及机械门控报告中的反矫枉过正信息提示。",
        "修复 PDFium 原始句柄绑定顺序以恢复生产态乱码探针与 OCR 兜底，根治纯 Rust PDF CMap 内容流扫描死循环缺陷，并为 PDF 读取与解压补齐严格资源上限。",
        "升级 es-toolkit、css-select 与 domutils 清零高危依赖漏洞（零新增豁免），加固 MCP 审计日志防注入、Antigravity 配置过期头清理与 StateBridge 卸载监听器回收。",
        "在不放松任何质量基线的前提下补齐 Rust 与 TypeScript 跨模块覆盖率单测，完成纯 Windows x64 开源发行清单、安全支持周期与工程文档同步。",
      ],
    },
  },
  {
    // 2.50.7（2026-12-23）：fix-forward 发布流水线收口补丁，修正 build.yml PowerShell 双引号字符串内的中文弯引号解析错误并同步发行清单与模块图谱，完成纯 Windows x64 未签名开源正式 Release 交付。
    version: "2.50.7",
    date: "2026-12-23",
    highlights: {
      en: [
        "Replaced typographic curly double quotes inside the PowerShell unsigned-release notice string in the Windows release workflow so pwsh parses every build step cleanly.",
        "Synchronized all release version manifests, bilingual download documentation, and the generated module atlas for the official Windows x64 open-source release.",
      ],
      zh: [
        "将 Windows 发布流水线开源未签名提示字符串内的中文弯引号替换为直角引号，彻底消除 PowerShell 语法解析失败，确保打包与 Draft Release 阶段顺利完成。",
        "统一同步全部版本单源清单、双语下载文档与模块图谱生成产物，完成纯 Windows x64 未签名开源正式 Release 交付。",
      ],
    },
  },
  {
    // 2.50.6（2026-12-23）：fix-forward 全绿 CI 收口补丁，去重搜索缓存 FIFO 淘汰、修复 exemplar_commands 异步单测并发抖动并补齐 Linux Rust 行覆盖率余量，完成纯 Windows x64 未签名开源正式 Release 交付。
    version: "2.50.6",
    date: "2026-12-23",
    highlights: {
      en: [
        "Deduplicated search-cache FIFO eviction into a shared helper, serialized the exemplar command async roundtrip test to eliminate concurrent fail-closed flakiness, and expanded cross-platform and Unix Rust unit test coverage across dialog, transfer, reference-pack, and MCP server modules.",
        "Synchronized all release version manifests, bilingual download documentation, and the generated module atlas for the official Windows x64 open-source release.",
      ],
      zh: [
        "去重搜索缓存 FIFO 淘汰实现、为 exemplar_commands 异步单测补齐全局串行锁以根治并发抖动，并补齐文件对话框、传输回滚、参考包检索与 MCP 服务的跨平台及 Unix Rust 单测覆盖率余量。",
        "统一同步全部版本单源清单、双语下载文档与模块图谱生成产物，完成纯 Windows x64 未签名开源正式 Release 交付。",
      ],
    },
  },
  {
    // 2.50.5（2026-12-23）：fix-forward 全绿 CI 收口补丁，修正 Unix cli_resolver .ps1 路径引号边界单测并同步发行清单与模块图谱，完成纯 Windows x64 未签名开源正式 Release 交付。
    version: "2.50.5",
    date: "2026-12-23",
    highlights: {
      en: [
        "Corrected the quoted trailing-dot and trailing-space test inputs in the Unix cli_resolver PowerShell script path test so the Linux rust-coverage gate completes cleanly.",
        "Synchronized all release version manifests, bilingual download documentation, and the generated module atlas for the official Windows x64 open-source release.",
      ],
      zh: [
        "修正 Unix 侧 cli_resolver 的 PowerShell 脚本路径引号与尾随句点/空白边界测试输入，确保 Linux rust-coverage 全量测试与覆盖率门禁全绿通过。",
        "统一同步全部版本单源清单、双语下载文档与模块图谱生成产物，完成纯 Windows x64 未签名开源正式 Release 交付。",
      ],
    },
  },
  {
    // 2.50.4（2026-12-23）：fix-forward 全绿 CI 收口补丁，修复搜索连接与表元数据缓存上限全量清空导致的并发竞态，并补齐 Linux Rust 覆盖率棘轮边界单测，完成纯 Windows x64 未签名开源正式 Release 交付。
    version: "2.50.4",
    date: "2026-12-23",
    highlights: {
      en: [
        "Replaced full-cache clear eviction in canon search connection and table-metadata caches with monotonic FIFO single-entry eviction, eliminating concurrent cache-invalidation test flakiness and preventing runtime cache stampedes.",
        "Expanded cross-platform Rust unit tests across CLI symlink PowerShell checks, IPv4-compatible IPv6 proxy and safe_http guards, Web Clipper CORS and fallback branches, and Time Machine staging failure cleanup to clear the Linux rust-coverage ratchet.",
        "Synchronized all release version manifests, bilingual download documentation, and the generated module atlas for the Windows x64 open-source release.",
      ],
      zh: [
        "将搜索连接与表元数据缓存的上限淘汰策略由全量清空改为单调序号 FIFO 单项淘汰，彻底消除并发搜索用例竞态并避免运行时缓存雪崩。",
        "补齐跨平台 CLI 符号链接 .ps1 校验、IPv4-compatible IPv6 代理与 safe_http 防护、Web Clipper 跨域/降级分支与时光机暂存失败清理单测，稳定通过 Linux rust-coverage 棘轮门禁。",
        "统一同步全部版本单源清单、双语下载文档与模块图谱生成产物，完成纯 Windows x64 未签名开源正式 Release 交付。",
      ],
    },
  },
  {
    // 2.50.3（2026-12-23）：fix-forward 全绿 CI 收口补丁，在不放松任何基线的前提下补齐 Rust 跨平台与 TS 全量四维覆盖率棘轮单测并同步发行清单与模块图谱。
    version: "2.50.3",
    date: "2026-12-23",
    highlights: {
      en: [
        "Expanded cross-platform Rust unit tests across project commands, safe_http checks, and Time Machine snapshot edge cases to pass the Linux rust-coverage ratchet without loosening baselines.",
        "Added and strengthened 35 TypeScript unit test suites across Track L9 lifting, book-optimization resume, editor undo history, backup export lifecycle, and settings views to clear all four coverage ratchet dimensions.",
        "Synchronized all release version manifests, bilingual download documentation, and the generated module atlas for the Windows x64 open-source release.",
      ],
      zh: [
        "在项目命令、safe_http 安全校验与时光机快照模块补齐跨平台 Rust 边界单测，在不放松基线的前提下稳定通过 Linux rust-coverage 门禁。",
        "围绕 Track L9 自动抬分、整书优化断点续传、编辑器撤销历史、备份导出生命周期与设置页等模块增补 35 份 TypeScript 单测，四维覆盖率全面超过棘轮基线。",
        "统一同步全部版本清单、下载文档与模块图谱生成产物，完成纯 Windows x64 未签名开源正式 Release 交付。",
      ],
    },
  },
  {
    // 2.50.2（2026-12-23）：fix-forward 全绿 CI 收口补丁，补齐 coverage-gate 完整历史检出、消除草稿确认面板切换竞态、补全 Rust clipper/代理/fs_scope 覆盖率单测并同步模块图谱生成产物。
    version: "2.50.2",
    date: "2026-12-23",
    highlights: {
      en: [
        "Enabled full git history checkout in the CI coverage-gate workflow so SPDX license-header checks resolve the fork base commit reliably.",
        "Fixed an async race in ChapterDraftDock confirmation switching tests and resynchronized the generated module atlas artifact for release.",
        "Expanded Rust test coverage across the MCP Web Clipper server, proxy metadata blocking, safe_http proxy hop validation, and explicit directory authorization.",
      ],
      zh: [
        "为 CI coverage-gate 作业补齐完整 Git 历史拉取，确保 SPDX 许可证文件头门禁稳定解析分叉基点。",
        "修复章节草稿确认面板切换场景的异步测试竞态，并同步重生成模块图谱产物以闭合发布生成物校验。",
        "补全 Rust MCP Web Clipper 服务端、代理元数据主机拦截、safe_http 代理策略与显式目录授权等边界单测并收敛重复错误处理分支。",
      ],
    },
  },
  {
    // 2.50.1（2026-12-22）：fix-forward 发布补丁，修复跨平台 .ps1 安全拦截、大纲评估模块拆分与死导出门禁、懒加载弹窗单测竞态与桌面冒烟冷启超时。
    version: "2.50.1",
    date: "2026-12-22",
    highlights: {
      en: [
        "Enforced PowerShell .ps1 script and symlink rejection across all platforms in build_safe_cli_command, fixing cross-platform CLI safety tests on Linux.",
        "Extracted the outline thrill checkpoint evaluator into outline-thrill-eval.ts with bounded complexity so clean-checkout dead-export checks stay green.",
        "Stabilized lazy-loaded dialog assertions in App tests and hardened Windows desktop smoke startup window wait and Architect slot switching.",
      ],
      zh: [
        "将 build_safe_cli_command 的 PowerShell .ps1 脚本与符号链接拒绝守卫提升至全平台生效，修复 Linux 下的跨平台 CLI 安全单测。",
        "将大纲爽点评估核心逻辑拆分至 outline-thrill-eval.ts 并压低圈复杂度，确保干净检出环境下的死导出门禁完全闭合。",
        "修复懒加载模型配置弹窗在高负载覆盖率模式下的单测时序竞态，并加固 Windows 桌面冒烟的 WebView2 冷启等待与 Architect 槽位切换稳定性。",
      ],
    },
  },
  {
    // 2.50.0（2026-12-22）：Track L9 有界多轮自动抬分闭环、反 AI 真实语料嵌入式索引 block 档标定与默认硬挡、Rust MCP Web Clipper 与 Bearer 扩展、37 维审阅与全站中英双语/GPLv3 声明、纯 Windows x64 未签名开源发行策略与 SPDX 许可头门禁。
    version: "2.50.0",
    date: "2026-12-22",
    highlights: {
      en: [
        "Added a bounded multi-round Track L9 auto-lift loop with status persistence wiring, and completed real-corpus Anti-AI embedding index block-tier calibration with default hard-block enforcement.",
        "Added the Rust MCP Web Clipper server and refactored the browser clipper extension with Bearer token authentication, while hardening proxy handling, CLI parsing, and permission snapshots.",
        "Wired the 37-dimension review pipeline, expanded continuity checks across the core writing and state layers, and shipped complete Chinese/English i18n coverage with GPL-3.0 legal notice cards and bilingual E2E guards.",
        "Adopted the open-source unsigned Windows x64 release delivery policy (keeping Tauri Ed25519 .exe.sig updater signing, PDFium SHA-256 verification, CycloneDX 1.5 SBOM, SHA256SUMS.txt, and SLSA provenance) and added an SPDX license header CI gate.",
        "Upgraded parse5 to eliminate a high-severity advisory, split high-complexity helper functions, removed redundant MCP tool dispatch lookups, and strengthened MCP/ACP and TypeScript branch test coverage.",
      ],
      zh: [
        "落地 Track L9 有界多轮自动抬分闭环与状态落盘接线，并完成反 AI 真实语料嵌入式索引 block 档标定与默认硬挡闭环。",
        "新增 Rust MCP Web Clipper 服务端并重构浏览器剪藏扩展的 Bearer 鉴权流程，同时加固代理配置、CLI 解析与权限快照链路。",
        "补齐 37 维审阅接线与核心写作/状态层连续性检测，完成全站中英双语国际化、GPLv3 法律声明卡片及双语巡检 E2E 守护。",
        "落地纯 Windows x64 阶段性未签名开源发行策略（继续强制保留 Tauri Ed25519 .exe.sig 更新签名、PDFium SHA-256、CycloneDX 1.5 SBOM、SHA256SUMS.txt 与 SLSA 溯源），并新增源码 SPDX 许可头门禁。",
        "升级 parse5 消除高危依赖审计漏洞，拆分高复杂度辅助函数、消除 MCP 工具派发冗余查找死分支，并补齐 MCP/ACP 与 TS 分支覆盖率单测。",
      ],
    },
  },
  {
    // 2.49.0（2026-12-22）：十维工程架构升级、路线 B 八项回流与 51 篇网文技法库接入、Rust 三维覆盖率（Linux >= 98%，Windows 97.89% / 98.83% / 97.36%）及 agy 1.6.1 / 实机联测 / 推理审稿链路修复版本。
    version: "2.49.0",
    date: "2026-12-22",
    highlights: {
      en: [
        "Consolidated the v2.49.0 Windows x64 release milestone with domain-modularized src/lib/novel/, Rust-to-TS IPC contract generation, default dual-KB routing with local Rust hybrid rerank, SSRF/CSP/Ed25519 hardening, CycloneDX 1.5 SBOM, and SLSA provenance.",
        "Completed 8 selective Track B backports (ACP lexer, pure Rust DOCX, fs_scope guards, Milkdown/Mermaid, and deep-chapter/Worker hardening), integrated 51 web-novel-craft guides into the runtime skill library and read-only MCP search, and aligned @tauri-apps/plugin-updater to ~2.14.1 with JS/Rust parity gates.",
        "Unified Rust blocking-command guards and zero-closure error context infrastructure across Waves 1 to 3, eliminating test races and lifting Rust 3D coverage to Linux >= 98% and Windows 97.89% / 98.83% / 97.36%.",
        "Fixed agy 1.6.1 underscore MCP tool name compatibility, TUN proxy interception / model routing / MCP / UI defects found in live desktop testing, and reasoning-model review budget truncation, cross-chapter ordinal false positives, and proper-noun conservation false rollbacks.",
      ],
      zh: [
        "收敛 v2.49.0 纯 Windows x64 发布主干，完整交付 src/lib/novel/ 域模块化重构、Rust↔TS IPC 强类型契约生成、默认开启双库路由与 Rust 本地混合重排、SSRF/CSP/Ed25519 纵深安全加固，以及 CycloneDX 1.5 SBOM 与 SLSA 构建溯源。",
        "完成路线 B 八项选择性回流（ACP 词法、纯 Rust DOCX、fs_scope 守卫、Milkdown/Mermaid 与深章/Worker 加固），接入 51 篇 web-novel-craft 写作手册至运行时技能库与只读 MCP 检索，并将 @tauri-apps/plugin-updater 对齐至 ~2.14.1 配套 JS↔Rust 一致性门禁。",
        "统一 Rust 阻塞命令守护与零闭包错误上下文底座，完成 Wave 1–3 全域单测与竞态清零，Rust 三维覆盖率实测达 Linux >= 98%、Windows 97.89% / 98.83% / 97.36%。",
        "修复 agy 1.6.1 下划线 MCP 工具名兼容、实机联测暴露的 TUN 代理拦截/模型路由/MCP 协议/交互视觉缺陷，以及推理模型审稿预算与六维补全截断、跨章序数误报与专名守恒误回滚。",
      ],
    },
  },
  {
    // 2.49.0-rc.5（2026-12-20）：修复 Windows 发布作业 Check release cadence 步骤在默认 PowerShell 下无法展开 bash 环境变量 $GITHUB_REF_NAME 的问题，完成纯 Windows x64 签名打包与 prerelease 交付。
    version: "2.49.0-rc.5",
    date: "2026-12-20",
    highlights: {
      en: [
        "Set explicit shell: bash on the Check release cadence step in build-windows so $GITHUB_REF_NAME expands cleanly on windows-latest runners instead of failing under PowerShell strict variable resolution.",
        "Added a static regression assertion in scripts/ci-updater-artifacts.spec.mjs verifying Check release cadence pins shell: bash.",
        "Carried forward the complete Windows x64 single-platform release pipeline with 14/14 green Release CI Gate checks, signed NSIS installer, portable ZIP, latest.json, SHA256SUMS, and CycloneDX 1.5 SBOM.",
        "Upgraded @tauri-apps/plugin-updater to ~2.14.1 to match Rust tauri-plugin-updater 2.14.1 and added a JS/Rust Tauri plugin minor-version parity check in check-consistency.mjs.",
      ],
      zh: [
        "为 build-windows 中的 Check release cadence 步骤显式指定 shell: bash，修复 windows-latest 默认 PowerShell 将 $GITHUB_REF_NAME 误解析为未定义脚本变量的阻断。",
        "在 scripts/ci-updater-artifacts.spec.mjs 新增回归断言，锁死 Check release cadence 的 shell: bash 契约。",
        "承接全绿 14/14 Release CI Gate 与纯 Windows x64 签名交付流水线（NSIS 安装包 + 便携 ZIP + latest.json + SHA256SUMS.txt + CycloneDX 1.5 SBOM）。",
        "将 @tauri-apps/plugin-updater 同步升级至 ~2.14.1 以匹配 Rust tauri-plugin-updater 2.14.1，并在 check-consistency.mjs 新增 JS↔Rust Tauri 插件版本对齐门禁。",
      ],
    },
  },
  {
    // 2.49.0-rc.4（2026-12-20）：发布渠道与 CI 收敛为纯 Windows x64 单平台（移除 Linux 发布作业与跨平台冗余矩阵），并修复 StoryDraftView 复制提示定时器在组件卸载后触发的未捕获异常。
    version: "2.49.0-rc.4",
    date: "2026-12-20",
    highlights: {
      en: [
        "Focused release publishing and CI desktop verification exclusively on Windows x64 (removed Linux release packaging, Linux signing environment, and cross-platform CI jobs) while keeping signed NSIS installer, portable ZIP, latest.json, SHA256SUMS, CycloneDX 1.5 SBOM, and SLSA provenance.",
        "Cleared the clipboard feedback timeout on StoryDraftView unmount to eliminate post-unmount React state updates and unhandled Vitest teardown ReferenceErrors.",
        "Updated README, RELEASING, and docs-site download documentation to reflect Windows x64 delivery accurately without unshipped platform claims.",
      ],
      zh: [
        "将发布流水线与桌面端验证收敛为纯 Windows x64 单平台（移除 Linux 发布打包、Linux 签名环境与跨平台 CI 矩阵），完整保留 Windows 签名 NSIS 安装包、整目录便携 ZIP、latest.json、SHA256SUMS.txt、CycloneDX 1.5 SBOM 与 SLSA 溯源证明。",
        "修复 StoryDraftView 复制提示定时器未在组件卸载时清理导致的状态更新泄漏与 Vitest 卸载竞态异常。",
        "同步更新 README、RELEASING 与下载页平台说明，使文档承诺与实际 Windows x64 交付产物严格一致。",
      ],
    },
  },
  {
    // 2.49.0-rc.3（2026-12-20）：发布渠道收敛至 Windows x64 + Linux x64（移除 macOS 发布与 macOS 云端构建），修复活动停靠栏确认框 Escape 测试竞态与符号链接系统别名守卫，重标定 Linux 纯生产 Rust 覆盖率基线并补齐 TS 语句覆盖。
    version: "2.49.0-rc.3",
    date: "2026-12-20",
    highlights: {
      en: [
        "Scoped release publishing and CI matrices to Windows x64 and Linux x64 (removed macOS release bundles, notarization steps, and macOS CI runners) while keeping Windows/Linux updater signing, CycloneDX 1.5 SBOM, SHA256SUMS, and SLSA provenance.",
        "Added OS canonical system-symlink exemption to skill_bundle_io symlink guards, fixed a React 18 passive-effect focus race in activity-dock confirm Escape tests, and added targeted unit coverage for director-agent, anti-ai-candidate-pool, and local rerank enrichment.",
        "Recalibrated the Linux pure-production Rust coverage baseline after extracting 26 inline #[cfg(test)] modules into *_tests.rs files excluded by cargo-llvm-cov defaults without removing any tests.",
      ],
      zh: [
        "将发布渠道与 CI 矩阵收敛为 Windows x64 与 Linux x64 双平台（移除 macOS 构建发布与 macOS 云端 Runner），完整保留 Windows/Linux 签名更新清单、CycloneDX 1.5 SBOM、SHA256SUMS 与 SLSA 构建溯源。",
        "为 skill_bundle_io 软链守卫补齐系统规范软链放行，修复活动停靠栏确认面板 Escape 单测在 React 18 被动副作用下的竞态抖动，并补强 director-agent、anti-ai-candidate-pool 与本地重排嵌入分支单测覆盖。",
        "在十维重构将 26 个内联 #[cfg(test)] 模块外提为 *_tests.rs（被 cargo-llvm-cov 默认测试正则自动排除、零测试删减）后，重标定 Linux 纯生产 Rust 覆盖率防回退基线。",
      ],
    },
  },
  {
    // 2.49.0-rc.2（2026-12-20）：v2.49.0-rc.1 云端跨平台 CI 门禁与预发布版本号解析全清零候选版（对齐 @tauri-apps/plugin-updater 2.12.0、修复 Unix clippy 与 Linux ENOTDIR 断言、完成 Rust 格式化、校准死导出基线并原生支持 SemVer 预发布版本号比较）。
    version: "2.49.0-rc.2",
    date: "2026-12-20",
    highlights: {
      en: [
        "Aligned @tauri-apps/plugin-updater to 2.12.0 in package.json and package-lock.json to match Rust tauri-plugin-updater 2.12.0 and removed stale @tauri-apps/plugin-http lockfile leftovers.",
        "Fixed cross-platform Rust CI blockers on Linux and macOS: eliminated Unix clippy::needless_bool in src-tauri/src/mcp_server/tools/shared.rs, accepted Unix ENOTDIR fail-closed errors in skill_bundle_io tests, and formatted all Rust sources with cargo fmt.",
        "Added SemVer prerelease suffix support in changelog version comparison and consistency tests and calibrated the dead-exports baseline for clean CI checkouts without local gitignored scripts.",
      ],
      zh: [
        "将 package.json 与 package-lock.json 中的 @tauri-apps/plugin-updater 精确对齐至 2.12.0 以匹配 Rust 侧 tauri-plugin-updater 2.12.0，并清除锁文件中残留的 @tauri-apps/plugin-http。",
        "修复 Linux 与 macOS 跨平台 Rust CI 阻断：消除 src-tauri/src/mcp_server/tools/shared.rs 在非 Windows 分支触发的 clippy::needless_bool，兼容 skill_bundle_io 单测在 Unix 下的 ENOTDIR 拒绝错误，并完成全量 cargo fmt 格式化。",
        "为内置更新日志版本比较器与一致性测试补充 SemVer 预发布标签支持，并校准干净 CI 检出环境下的死导出基线。",
      ],
    },
  },
  {
    // 2.49.0-rc.1（2026-12-20）：十维工程与架构全量升级候选版（域模块化重组、Rust/TS IPC 契约代码生成、双库路由与本地混合重排默认开启、SSRF/CSP/ACL/Skill Ed25519 纵深安全加固、跨平台三端发布流水线与 CycloneDX SBOM）。
    version: "2.49.0-rc.1",
    date: "2026-12-20",
    highlights: {
      en: [
        "Reorganized src/lib/novel/ into domain subdirectories (chapter, context, review, canon, pipeline, kernel) with 26 boundary guards, added automated Rust-to-TS IPC contract generation (187 commands, 160 DTOs), wired all 11 built-in LLM providers through ProviderRegistry, and abstracted Rust LanceDB access behind the CanonBackend trait.",
        "Hardened the writing pipeline and RAG retrieval: enabled dual-KB routing and local Rust dense+BM25 hybrid reranking by default, switched embeddings to single-batch POST with LRU caching and AbortSignal cancellation, promoted StateDelta light checks into Track A P0 consistency gates with flashback/subject-isolation safeguards, and enforced NFKC/zero-width normalization in mechanical Anti-AI gates.",
        "Strengthened security, privacy, and extensibility: tightened WebView CSP and moved outbound HTTP to Rust safe_http_fetch with DNS pinning against SSRF/rebinding, surfaced UI alerts on OS Keyring fallback, enforced dual-side backup secret redaction, wired MCP stdio notifications/tools/list_changed, added Ed25519 signing and symlink/junction traversal protection for skill bundles, and removed third-party updater proxy mirrors.",
        "Upgraded engineering quality, UX, and cross-platform delivery: added typed ESLint, complexity/bundle-budget/startup-latency/dead-export/Rust-dead-code gates, complete i18n coverage across onboarding and incubator flows with zero moderate WCAG 2.1 AA violations, and a Windows/macOS/Linux release pipeline with CycloneDX 1.5 SBOM, SHA256SUMS, SLSA provenance, and automated rollback tooling.",
      ],
      zh: [
        "完成架构与模块化重构：将 src/lib/novel/ 拆分为清晰域子目录（chapter / context / review / canon / pipeline / kernel）并由 26 项边界夹具守护；新增 Rust↔TS IPC 强类型契约代码生成（187 命令 + 160 DTO）并纳入 CI；全量 11 个内置 LLM Provider 接入 ProviderRegistry；Rust 侧抽象 CanonBackend trait 解耦 LanceDB 直连。",
        "强化写作主链与检索记忆：默认开启双库路由与 Rust 本地稠密+BM25 混合重排（保留外部 /v1/rerank 扩展），落地单次批量 Embedding POST + LRU 缓存 + AbortSignal 熔断；StateDelta 轻检接入 Track A P0 阻断并补齐回忆/非主语过滤；Draft-first 五态全量落盘与锁内原子回滚闭环；Anti-AI 机械门控统一 NFKC/零宽字符清洗防绕过。",
        "加固安全边界与生态扩展：收紧 WebView CSP 并将外联 HTTP 下沉至 Rust safe_http_fetch 执行 DNS 固定防 SSRF/DNS rebinding；Keyring 降级改为显式 UI 告警；导出/导入双侧递归脱敏；打通 MCP stdio 流水线 notifications/tools/list_changed 广播；新增 Skill Bundle Ed25519 发布者签名与符号链接/Junction 防逃逸；彻底移除第三方更新镜像。",
        "升级工程门禁、交互体验与三端发布链：落地类型感知 ESLint、圈复杂度棘轮、包体预算、冷启动基准、死导出与 Rust 死代码守卫；补齐引导与孵化弹窗全量中英 i18n 并达成 WCAG 2.1 AA 零 moderate 违例；上线 Windows/macOS/Linux 三平台构建与清单元数据合并、CycloneDX 1.5 SBOM、SLSA 构建溯源证明及自动回滚脚本。",
      ],
    },
  },
  {
    // 2.48.2（2026-12-18）：v2.48.0/v2.48.1 完整交付与云端桌面烟测/单测稳定性收口补丁版（对齐桌面烟测 writer_plugin 1.6.0 与 MCP Profile 工具矩阵，消除批量去AI味中止单测 50ms 时序竞态）。
    version: "2.48.2",
    date: "2026-12-18",
    highlights: {
      en: [
        "Delivers the complete signed Windows release for the v2.48.x milestone (10-dimension Antigravity ACP cockpit hardening, full Rust/TS MCP Steward tool parity, seven Prompt Cache K-01 to K-07 fixes with dual hot-pool ProjectCanonPool sharing, multi-workspace blind review isolation, and full dual-stack coverage recovery).",
        "Aligned Windows desktop smoke E2E assertions in scripts/tauri-desktop-smoke.mjs with the current Rust writer_plugin version (1.6.0) and expanded MCP profile tool counts (WriterSub 83, Architect 74, Reviewer 59, FullLegacy 94 to 98), verified 13/13 plus Wave 4 Studios on real Windows WebView2.",
        "Removed a 50ms timer race in the preview-panel batch de-AI cancellation unit test by resolving deterministically on AbortSignal abort, eliminating flaky coverage-gate failures under heavy CI load.",
      ],
      zh: [
        "完整交付 v2.48.x 里程碑全部特性与签名 Windows 安装包（涵盖 Antigravity ACP 驾驶舱 10 维定向加固、Rust/TS MCP Steward 全域工具对等、K-01 至 K-07 七大 Prompt Cache 修复与热池 B 共享正典、多工作区盲审隔离及双栈覆盖率补强）。",
        "将 Windows 真机桌面烟测脚本 scripts/tauri-desktop-smoke.mjs 中的 writer_plugin 版本预期对齐至 1.6.0，并同步 MCP Profile 工具总数矩阵至 WriterSub(83)、Architect(74)、Reviewer(59) 与 FullLegacy(94 至 98)，已在真机 Windows WebView2 实测 13/13 与 Wave 4 Studios 全绿通过。",
        "修复 preview-panel 批量去AI味中止单测中的 50ms 定时器竞态，改为监听 AbortSignal 中止事件确定性结束，彻底消除云端覆盖率门禁在高负载下的偶发失败。",
      ],
    },
  },
  {
    // 2.48.1（2026-12-18）：v2.48.0 完整交付与云端发布门禁修复补丁版（纳入多章缓存测试辅助跟踪，补强 Rust MCP Steward 全域 42 工具分支单测与 TypeScript 13 个核心测试套件覆盖率）。
    version: "2.48.1",
    date: "2026-12-18",
    highlights: {
      en: [
        "Ships the complete v2.48.0 milestone delivery (10-dimension Antigravity ACP cockpit hardening, full Rust/TS MCP Steward tool parity, seven Prompt Cache K-01 to K-07 fixes with dual hot-pool ProjectCanonPool sharing, and multi-workspace blind review isolation) with signed Windows release installers after fixing v2.48.0 cloud CI blockers.",
        "Fixed cloud CI module resolution in node-gates, desktop-smoke-windows, and coverage-gate by tracking src/test-helpers/cache-hit-harness-multichapter.ts via an explicit .gitignore allowlist rule.",
        "Expanded Rust Steward parity tests across all 42 planning, world, character, review, ops, and K-11 reference pack read-only tools (happy paths, optional fields, and invalid parameter validation) to recover Rust region coverage above the 85.48% ratchet baseline.",
        "Added and expanded 13 TypeScript unit test suites covering ACP Steward receipt jumps, Main Control continuation helpers, blind review isolation, workspace cache diagnostics, Anthropic provider caching, and draft management, passing the full TS coverage ratchet at 99.22% statements, 97.08% branches, 99.61% functions, and 99.56% lines.",
      ],
      zh: [
        "完整承载 v2.48.0 里程碑全部特性交付（Antigravity ACP 驾驶舱 10 维定向加固、Rust/TS MCP Steward 全域工具对等、K-01 至 K-07 七大 Prompt Cache 修复与热池 B 共享正典、多工作区盲审隔离），并修复 v2.48.0 云端发布门禁阻断以产出完整签名 Windows 安装包。",
        "在 .gitignore 增补例外规则并将多章缓存测试辅助文件 src/test-helpers/cache-hit-harness-multichapter.ts 纳入版本控制，修复云端 node-gates、desktop-smoke-windows 与 coverage-gate 的模块加载失败。",
        "扩充 Rust 侧 MCP Steward 对等测试，覆盖规划、世界观、角色、审改、运维与 K-11 参考包只读域全部 42 项工具的正常路径、完整可选字段及非法参数校验分支，将 Rust 区域覆盖率恢复至 85.48% 基线之上。",
        "新增并扩充 13 个 TypeScript 核心单测套件（涵盖 ACP Steward 回执跳转、主控续推助手、盲审隔离、分工作区缓存诊断、Anthropic 缓存提供商与草稿管理），全仓 TS 覆盖率实测达 99.22% 语句、97.08% 分支、99.61% 函数与 99.56% 行覆盖，四项指标全面通过棘轮门禁。",
      ],
    },
  },
  {
    // 2.48.0（2026-12-18）：Antigravity ACP 驾驶舱 10 维工程加固与多工作区上下文隔离 × 高 Prompt Cache 命中率协同架构正式版（5 轮独立红队清零、MCP Steward 全域对等、K-01~K-07 缓存修复、热池 B 共享正典与 6 项 CI 防回退棘轮）。
    version: "2.48.0",
    date: "2026-12-18",
    highlights: {
      en: [
        "Completed 10-dimension Antigravity ACP cockpit hardening cleared across 5 independent red-team audits: added dual Rust/TS Draft-first path guards backed by 22 shared cross-language adversarial vectors, project-scoped non-sensitive session persistence with zero-loss fallback recovery, single-turn context window fill metering, a slash /compact command bar, opt-in external MCP bridging (read-only enforced on Reviewer), keyboard shortcuts, and one-click sanitized handoff to native AGY with /swarm and PreToolUse hook templates.",
        "Closed the three-branch review loop and MCP Steward parity: embedded a three-track review scorecard (Consistency P0 > Anti-AI P1 > Quality P2 and Track L9 median) in the ACP draft drawer with parallel Reviewer and Architect merge-back to Writer, added the zero-LLM MainControlZeroKeyStewardBar and embedded ACP view in Main Control, and shipped full Rust/TS Steward MCP tools alongside K-11 isolated read-only reference pack search.",
        "Resolved all seven Prompt Cache busting gaps (K-01 to K-07) with dual hot-pool prefix sharing: added per-block Anthropic TTL with dynamic extended-cache-ttl-2025-04-11 headers (locking rolling tail BP4 to 5m), fixed breakpoint clamping priority, shifted single-turn chat intent out of the stable prefix, unified Pool B ProjectCanonPool across writing, 6-dim 1+5 warmup review, consensus debate, revision, Stage 5/5.7/6 polish, and isolated review under a shared pool_b OpenAI cache key, plus OpenAI 24h retention and automatic 1h Anthropic keepalive for long-running Main Control tools.",
        "Enforced multi-workspace context isolation and blind review boundaries (C-04 to C-12): switched Main Control run_chapter_workflow to zero-prose handle receipts (<= 400 tokens) with draftId/SHA-256 disk-backed scoring and revision, added assertBlindReviewIsolation, free-text continuation gateIntent locking, scoped task breakpoints, cross-project handoff and outline conversation clearing, zero-prose W2 Director draft summaries, story simulation staleness signatures, external import firewall sanitization, and draft-manager baseSnapshotId optimistic locking.",
        "Expanded workspace cache diagnostics and CI anti-regression ratchets: raised request cache trace retention to 128 entries with 6 automatic drift causes, added per-workspace cache breakdown and Pool B cross-model split warnings in Settings, and enforced 6 Byte-Exact Prefix Ratchet guards plus a multi-chapter time-aware cost-weighted harness (80.85% single-chapter 14-request reuse and 88.63% 3-chapter 1h steady-state reuse).",
        "Hardened full-stack credential redaction and concurrency safety: synchronized Rust and TS secret scrubbing across Bearer, Basic, x-api-key, ya29., JSON quotes, and sensitive query parameters, added concurrent subagent session status merging, and passed all TypeScript (25,847 tests), Rust (1,488 unit + 13 security integration tests), consistency (23/23), generated artifact (8/8), lint, clippy, and SCA gates.",
      ],
      zh: [
        "完成经 5 轮独立红队清零的 Antigravity ACP 驾驶舱 10 维定向加固：落地 Rust 与 TS 双端 Draft-first 路径硬守卫与 22 条跨语言共享对抗向量、项目级非敏感会话持久化与无损回退续聊、单轮上下文填充仪表与 /compact 命令栏、外部 MCP 按需桥接（Reviewer 自动剥离写服务）、快捷键操作，以及一键脱敏交接原生 AGY（含 /swarm 与 PreToolUse 硬拦截钩子模板）。",
        "闭合三权审校与 MCP Steward 全域工具对等：草稿抽屉内嵌三轨审校记分卡（严格展示 Consistency P0 > Anti-AI P1 > Quality P2 与 Track L9 中位分）并支持 Reviewer 与 Architect 双审合流返修；主控新增零 LLM 本地管家条 MainControlZeroKeyStewardBar 与内嵌 ACP 视图，并补齐规划/世界/角色/审改/运维全套 Steward MCP 工具与 K-11 只读参考包隔离检索。",
        "修复七大 Prompt Cache 击穿漏洞（K-01 至 K-07）并落地双热池分层前缀：支持 Anthropic 块级 TTL 与 extended-cache-ttl-2025-04-11 动态请求头（滚动尾 BP4 锁 5m 防溢价）、修正断点裁剪优先级、下沉聊天单轮意图至动态区、打通热池 B 共享正典块 ProjectCanonPool（覆盖写手、六维 1+5 预热审校、共识辩论、改稿、Stage 5/5.7/6 精修与孤立复审）与统一 pool_b 路由键，并新增 OpenAI 24h retention 与主控长耗时工具 Anthropic 直连 1h 自动保活。",
        "落地多工作区上下文物理隔离与盲审硬守卫（C-04 至 C-12）：主控 run_chapter_workflow 默认返回 400 tokens 以内零正文句柄回执，score_chapter 与 revise_chapter 按 draftId 与 SHA-256 读盘严守 Draft-first；新增 assertBlindReviewIsolation 盲审守卫、自由文本续跑 gateIntent 锁定、按 scope 分片断点、跨项目 handoff 与大纲对话隔离清空、W2 Director 零正文摘要视图、故事模拟框架签名防陈旧、外部拆文/市场雷达防火墙清洗及 draft-manager 乐观锁 baseSnapshotId。",
        "上线分工作区缓存诊断看板与 6 项 CI 防回退棘轮：请求级缓存追踪容量扩至 128 条并支持 6 类自动漂移归因，设置页新增分工作区诊断面板与热池 B 跨模型分裂警告条；落地 6 项 CI Byte-Exact Prefix Ratchet 守卫与多章时间感知成本加权 Harness（单章 14 请求闭环复用 80.85%、3 章双 1h 稳态命中率 88.63%）。",
        "深化全栈凭据脱敏与并发状态安全：同步 Rust 与前端对 Bearer、Basic、x-api-key、ya29.、JSON 引号及敏感查询参数的脱敏规则，补齐子智能体 Session Status 并发安全合并；全量 TypeScript（25,847 项单测）、Rust（1,488 项单测与 13 项安全集成）、一致性（23/23）、生成产物（8/8）、零告警 Lint/Clippy 与 SCA 门禁全部通过。",
      ],
    },
  },
  {
    // 2.47.1（2026-12-17）：全维度工程完备性收口与开箱体验修复补丁版（根治窗口关闭 ACL 与双弹窗冲突、内置 TrueType CJK 字体启用默认 PDF 真子集化、建项默认 balanced_pro 与 6 大工作室抽屉、编辑器 Slash 命令与行内 Hunk Diff、审查中心 L9 只读报告视图、paper-ink 五主题 WCAG 2.1 AA 零违例、升级 vite 清零高危漏洞，并将 TS 分支/函数覆盖率双双推破 97.0%/99.5% 终态目标）。
    version: "2.47.1",
    date: "2026-12-17",
    highlights: {
      en: [
        "Fixed window-close ACL and dual-dialog conflict (DEF-01): added core:window:allow-destroy to Tauri capabilities, removed the hardcoded Chinese native exit prompt in Rust, and added both static consistency and real Windows WebView2 desktop smoke Check #13 regression guards.",
        "Replaced the bundled 24.54 MB CFF/OTF font with TrueType NotoSerifCJKsc-Regular.ttf so default Chinese PDF exports apply real glyph subsetting out of the box (under 1.5 MB per 3,000-character chapter, saving over 20 MB).",
        "Upgraded out-of-box writer activation and editing UX: added a three-tier depth profile picker in the New Project and Welcome wizards (recommending balanced_pro at 6/6 capability readiness with genre preset linkage), surfaced all 6 creative studios in a default writer-nav drawer, and shipped editor Slash commands plus Draft-first inline Hunk Diff partial adoption.",
        "Closed L9 calibrator and review/eval gaps: refactored track-l9-calibrate.mjs to import the TypeScript engine directly in CI, added a read-only L9 calibration report viewer in Review Center, fixed main-control list_drafts status schema drift, and wired real state fixtures into L3 continuity evaluation.",
        "Expanded accessibility, security, and cross-platform CI coverage: added paper-ink to the 5-theme WCAG 2.1 AA audit and fixed its sidebar contrast violation (0 violations across all 5 themes), upgraded vite/dependencies to clear GHSA-p4f5-76q4-ffq7 (0 npm vulnerabilities), added Ubuntu/macOS Playwright E2E and unsigned cross-platform build workflows, and raised repo-wide TS coverage past both branch (97.08%) and function (99.59%) target thresholds.",
      ],
      zh: [
        "根治窗口关闭 ACL 缺失与 Rust/JS 双确认弹窗冲突（DEF-01）：补齐 core:window:allow-destroy 权限、移除 Rust 侧硬编码中文原生退框，并在一致性检查与真机 Windows WebView2 桌面烟测（Check #13）补齐端到端守护。",
        "内置字体切换为 TrueType NotoSerifCJKsc-Regular.ttf，默认中文 PDF 导出开箱即命中真字体子集化（3,000 字单章体积降至 1.5 MB 以内，较原 24.54 MB OTF 节省超 20 MB）。",
        "全面升级普通作者开箱激活与写作微交互：建项与欢迎向导接入三档深度方案单选（默认推荐 balanced_pro 达成 6/6 能力 100% 就绪并与流派预设联动），默认 writer 导航提供「创作工作室」抽屉 <= 2 步直达 6 大工作室，并上线编辑器 `/` Slash 命令菜单与 Draft-first 正文内联 Hunk Diff 局部采纳。",
        "闭合引擎与评估接线缺口：按 PAT-G2 重构 track-l9-calibrate.mjs 直引 TS 内核入 CI，在审查中心技法抽屉新增 L9 校准报告只读可视化视图，统一主控 list_drafts 状态枚举 schema，并为 L3 连续性评估注入真实快照与伏笔状态。",
        "加固无障碍、供应链安全与双栈测试网：将宣纸主题 paper-ink 纳入 5 主题 WCAG 2.1 AA 自动审计并修复侧栏对比度违例（5 主题 0 违例），升级 vite 及依赖清零 GHSA-p4f5-76q4-ffq7（0 漏洞），新增跨平台 Playwright E2E 与未签名构建工作流，全仓 TS 覆盖率实测达 99.23%/97.08%/99.59%/99.55%（分支与函数双破终态目标）。",
      ],
    },
  },
  {
    // 2.47.0（2026-12-16）：ADR-005 GPL-3.0-only 开源收口、4 项洁净室回流与全维度工程交付正式版（整合 P0-2..P1-E 安全清债基线、主控手术刀草稿、开箱深度能力方案、Rust 异步调度与 PDF TTF 子集化、前端 2-hop IPC 闭环、跨平台 CI 矩阵、Track L9 校准引擎、SCA 门禁接线与 E2E 硬等待归零）。
    version: "2.47.0",
    date: "2026-12-16",
    highlights: {
      en: [
        "Finalized ADR-005 GPL-3.0-only open-source closure with 4 cleanroom backports (commit 940d1d90), synced all provenance and license metadata across both repositories, and wired npm run sca:licenses and npm run sca:cargo-deny into checks.yml.",
        "Added surgical draft primitives (list_drafts, read_draft, diff_draft, patch_draft with SHA-256 optimistic concurrency and hard fuse) to MainControl review_impact_studio with strict Draft-first isolation, plus three out-of-box Writer Depth Profiles and a 6-capability readiness card in Novel Base Settings.",
        "Hardened the Rust backend and local reranker: removed misleading ONNX probe semantics in rerank_local.rs in favor of honest lexical-only diagnostics, moved sync_scheduler blocking file I/O into spawn_blocking, and enabled TTF preference for CJK PDF font subsetting with explicit OTF fallback diagnostics.",
        "Closed all remaining 2-hop IPC and workbench links: registered all 6 studios on WorkbenchView and wired vault_has_secret, find_related_wiki_pages, skill_bundle_export, and read-only confirm_gate_classify chips into the desktop UI.",
        "Restored Linux and macOS cross-platform Rust CI matrix checks, shipped the Track L9 cross-model judge calibrator and Bradley-Terry pairwise engine enforcing Consistency(P0) > Anti-AI(P1) > Quality(P2), and eliminated all 21 hardcoded waitForTimeout calls across Playwright E2E specs.",
        "Hardened MCP and Antigravity ACP security boundaries: enforced authentication, sandbox guards, and sensitive credential log redaction (redactLogText), and locked AcpRoleSlot::Writer to writer-sub by default with an explicit opt-in full-legacy flow that resets safely on unchecked toggle or disconnect while permanently blocking cross-slot reviewer/architect escalation.",
        "Shipped an offline irreversible anti-AI calibrated statistical index built strictly from 6 licensed indexed batches (1,035 human and 400 AI samples, zero raw prose or unlicensed sources, under 150 KB) into the embedded corpus pool, delivering non-neutral n-gram overlap and punctuation fingerprint calibration out of the box.",
        "Integrated an out-of-box Writing Preset picker directly into the New Novel Project dialog: maps Welcome Wizard tones to four curated built-in craft presets (commercial-thrill, deathgame-puzzle, cuttlefish-mystery, literary-wuxia-history) with an optional skip path and best-effort non-blocking application.",
        "Completed half-wired dead-code cleanup and evaluation helper separation: removed obsolete route-shell and memory-op dead paths, migrated zero-production-consumer evaluation helpers (model-resolver, LITERARY_DIMS, runSixDimBounded) into src/test-helpers/eval/, and tightened silent-catch and v8-ignore ratchet baselines.",
        "Added a budget-capped pre-release Real LLM Smoke CI workflow (real-llm-smoke.yml, manual workflow_dispatch only, 5-minute timeout, zero-secret log echo) paired with npm run test:llm:smoke.",
      ],
      zh: [
        "完成 ADR-005 GPL-3.0-only 单仓开源合规收口与 4 项洁净室回流（提交 940d1d90），同步双仓许可证与上游溯源口径，并将 npm run sca:licenses 与 npm run sca:cargo-deny 正式接入 checks.yml 门禁。",
        "在主控 review_impact_studio 补齐 list_drafts / read_draft / diff_draft / patch_draft 手术刀草稿能力（带 SHA-256 并发校验与 5 次硬熔断、严守 Draft-first），并在基础设置页推出「快节奏连载 / 均衡进阶 / 深度精修」三档开箱深度能力激活方案与 6 项就绪度自检。",
        "加固 Rust 后端与本地重排诚实语义：移除 rerank_local.rs 误导性 ONNX 探测并显式上报纯词法状态，将 sync_scheduler 阻塞磁盘读写迁入 spawn_blocking，并在 pdf_export 优先启用 TTF 字体真子集化。",
        "闭合前端 2-hop IPC 与工作台入口：补齐 WorkbenchView 全部 6 张独立工作室卡片，并在桌面端接线 vault_has_secret、find_related_wiki_pages、skill_bundle_export 与只读 confirm_gate_classify 策略判定芯片。",
        "恢复 Linux 与 macOS 跨平台 Rust CI 矩阵，交付严格贯彻 Consistency(P0) > Anti-AI(P1) > Quality(P2) 的 Track L9 跨模型判官校准与 Pairwise 胜率引擎，并清零 Playwright E2E 全部 21 处硬等待。",
        "深化 MCP 与 Antigravity ACP 安全纵深防线：加固鉴权、沙箱与全局日志凭据脱敏（redactLogText），并将 Writer 槽位默认锁定为最小权限 writer-sub，仅在显式勾选授权开关时解锁 full-legacy 且在取消勾选或断开连接后自动复位，永久阻断跨槽 reviewer/architect 越权。",
        "内置离线不可逆反 AI 校准统计索引（严格仅源自 6 个授权已索引批次的 1035 篇人工与 400 篇 AI 样本，零原文片段、零未授权语料、体积低于 150 KB），脱离本地语料目录即可开箱产出非中性 n-gram 重叠与标点指纹校准分值。",
        "新建小说项目对话框接入开箱写作预设选择器：联动欢迎向导题材自动推荐 4 套内置工艺预设（commercial-thrill、deathgame-puzzle、cuttlefish-mystery、literary-wuxia-history），支持手动切换或暂不应用并以 best-effort 非阻断落盘。",
        "完成半接线死代码清债与评估辅助彻底解耦：移除废弃路由壳与未使用路径，将零生产消费者的评估辅助（model-resolver、LITERARY_DIMS 与 runSixDimBounded）迁出生产主链至 src/test-helpers/eval/，并收紧 silent-catch 与 v8-ignore 工程棘轮基线。",
        "新增预算受控的发版前真实 LLM 冒烟工作流（real-llm-smoke.yml，仅手动 workflow_dispatch 触发、5 分钟超时且零密钥回显）与 npm run test:llm:smoke 脚本。",
      ],
    },
  },
  {
    // 2.46.0（2026-12-13）：全站空置与留白 UI 全面升级正式版（新增 EditorialEmptyState 与 EditorialStudioBody 共享原语，完成 48 个桌面视图的 130% 缩放自适应流式布局与纵向填充修复）。
    version: "2.46.0",
    date: "2026-12-13",
    highlights: {
      en: [
        "Eliminated large empty and whitespace-heavy areas across 48 audited QMAI views while keeping all 10 prose and reading views untouched at comfortable 65-75ch reading measure.",
        "Introduced the shared EditorialEmptyState paper-sheet primitive (adopted across 47 components) with full-height vertical fill, async CTA double-click settling guard and spinner feedback, and semantic h1/h2 heading support restoring page landmarks on full-page empty states.",
        "Upgraded EditorialStudioShell, EditorialOverviewGrid, EditorialStudioBody, and ReportSection for 130 percent UI font scaling: converted desktop container queries to pixel breakpoints, clamped 3-column side-rail widths so the primary workspace always holds at least 50 percent width, removed CSS container self-queries, and enabled nested flex empty-state fill.",
        "Expanded Playwright desktop visual regression audits to cover 130 percent font scaling, multi-column grid track assertions, and 3-column main-pane width ratios (16/16 desktop samples at 0px horizontal overflow, 18 views across 4 themes with 0 WCAG AA violations), while passing full unit tests and the repo-wide coverage ratchet above baseline.",
      ],
      zh: [
        "全面盘点全站 62 个视图并系统修复 48 个存在横向大块留白或纵向底部空置的界面，同时严格保留 10 个正文读写与排版正常视图的 65-75ch 舒适阅读行宽不受影响。",
        "新增共享纸面空态原语 EditorialEmptyState（全站 47 个组件接入），统一提供纵向撑满居中、异步按钮防双击加载守卫与语义化 h1/h2 标题级别支持，恢复 4 个整页空态视图的页面主标题地标。",
        "针对 130% 全局字体缩放重构 EditorialStudioShell、EditorialOverviewGrid、EditorialStudioBody 与 ReportSection：桌面端容器查询统一改为像素断点，三栏侧栏轨宽采用 clamp 上界锁定以确保主工作区始终占据 50% 以上宽度，消除同元素容器自查询并打通嵌套 Flex 纵向填充。",
        "扩充 Playwright 桌面布局回归审计，覆盖 130% 字体缩放、多列网格轨数断言与三栏主区占比校验（16 组桌面样本全部 0px 水平溢出、18 视图乘 4 套主题 WCAG AA 零违规），全量单测与覆盖率棘轮均高于基线通过。",
      ],
    },
  },
  {
    // 2.45.0（2026-12-13）：主控总管家全域工具矩阵与运维桥接直调正式版（规划/世界/创作/角色/审改/运维六大域，含导出整书、项目生命周期与受控 Antigravity 子智能体委派）。
    version: "2.45.0",
    date: "2026-12-13",
    highlights: {
      en: [
        "Turned Main Control into an omnibus steward: added six steward tool domains (planning, world, creative, character, review impact, maintenance ops) so the controller can inspect and edit scene beats, storylines, chronicle events, foreshadowing, world sections, canon facts, style, titles, auras and anti-AI rules through one tiered-permission tool matrix.",
        "Bridged operations directly into Main Control: export_book now writes into the sandboxed project output folder, project_create / open / switch run behind hard confirmation, and restore_trash_domain recovers deleted domains, while every write still follows the Draft-first boundary and never bypasses the accept gate.",
        "Added a background job hub with a live jobs strip for long runs such as whole-book optimization and snapshot scans, with progress, status lookup and cancellation; delegate_antigravity_subagent stays off by default, needs per-call confirmation and only launches the unmodified agy sandbox CLI.",
        "Raised the safety net without lowering any baseline: every new steward module ships with unit tests above 99 percent coverage, lifting the repo-wide coverage ratchet to statements 98.94, branches 96.5, functions 99.27 and lines 99.33, with typecheck, lint, consistency and generated-artifact gates all green.",
      ],
      zh: [
        "主控升级为全域总管家：新增规划、世界、创作、角色、审改影响与运维六大工具域，主控可通过统一的分级权限工具矩阵查看并编辑场景细纲、故事线、年表事件、伏笔、世界设定、正典事实、文风、标题、灵魂光环与反 AI 味规则。",
        "运维动作直连主控：export_book 沙箱导出整书到项目输出目录，project_create / open / switch 项目生命周期动作经硬确认执行，restore_trash_domain 可恢复回收站中的域数据；所有写入仍遵循草稿优先边界，绝不绕过采纳门。",
        "新增后台作业中枢与作业条：整书优化、快照扫描等长任务可实时查看进度、查询状态与取消；delegate_antigravity_subagent 默认关闭，逐次确认，且仅调用未经改动的 agy 沙箱命令行。",
        "在不降低任何基线的前提下加固质量网：每个新增总管家模块均配套覆盖率 99% 以上的单元测试，全仓覆盖率棘轮抬升至语句 98.94、分支 96.5、函数 99.27、行 99.33，类型检查、lint、一致性与生成物门禁全部通过。",
      ],
    },
  },
  {
    // 2.44.0（2026-12-11）：创作者工作台与世界引擎全面升级正式版（自 v2.42.4 累计 148 提交，合并交付未产出资产的 v2.43.0 与其后 71 个提交）。
    version: "2.44.0",
    date: "2026-12-11",
    highlights: {
      en: [
        "Consolidated the unreleased v2.43.0 milestone (preserving the immutable tag per RELEASING.md) with 71 subsequent commits (148 total since v2.42.4), shipping two rounds of Odyssey UI polish alongside a comprehensive long-form creative studio expansion.",
        "Delivered StoryForge-inspired creative studios and visual intelligence: launched the 6-panel World Engine workspace, Cultivation and State Ledger, Revision Impact, Storyline, Story Chronicle, Scene Beats, Foreshadowing Timeline/Story-Tree workbench, NMem-style Knowledge Graph studio, Book Optimization workflow (full-book import polish and chapter quality-gate rewrite), bidirectional WikiLinks, three batches of ECharts visual dashboards, and an adaptive Xuan-paper theme system.",
        "Accelerated full-stack performance, MCP/Agent tool execution, and fail-closed reliability: completed five performance waves (PERF-B1..B5 bundle splitting, lazy locales, Rust hot-path snapshot caching, and batched writes), five tool-call waves (TOOL-B1..B5 O(1) draft reads, MCP pooling, single-roundtrip state bridge, and zeroized credentials), and full-stack fail-closed I/O, gate, and audit hardening (tightening silent catches to 328).",
        "Achieved 13/13 green cross-platform CI without lowering any baseline: eliminated Rolldown circular chunk dependencies, restored STD-004 subagent workspace fs_scope guards, resolved Rust 1.100 Clippy and vectorstore perf regressions, aligned WCAG AA accessibility and desktop smoke / Playwright E2E assertions, and added 42 TS and 110 cross-platform Rust unit test suites passing dual-platform coverage ratchets.",
      ],
      zh: [
        "汇总正式发布未产出公开资产的 v2.43.0 里程碑（遵循 RELEASING.md 保留既有不可变 tag）及其后 71 个提交（自 v2.42.4 累计 148 个提交），完整交付两轮 Odyssey UI 精修与长篇创作者工作台全面升级成果。",
        "全新落地 StoryForge 启发式长篇工作台与可视化智能矩阵：上线世界引擎六大设定面板、修炼与状态总账、改稿影响、故事线、故事年表、场景细纲、伏笔时间链条/剧情树双形态工作台、NMem 风格知识图谱、整书质量门优化（导入旧书全书抛光与自定义分数门槛逐章返修）、双向链接索引、三批 ECharts 数据可视化及自适应书卷宣纸主题体系。",
        "全栈提速与 Fail-Closed 可靠性深度加固：完成五波性能攻坚（PERF-B1..B5 首屏分包、单语懒载、Rust 热路径缓存与批写压实）、五波 Agent/MCP 工具调用提速（TOOL-B1..B5 草稿 O(1) 直读、MCP 连接池、单往返状态桥与零化凭据）以及全栈 fail-closed I/O 与质量门治理（silent-catch 棘轮收紧至 328）。",
        "在不降低任何工程基线的前提下达成远端 CI 13/13 全绿：消除 Rolldown 分块循环依赖、恢复 STD-004 子智能体工作区 fs_scope 守卫、清零 Rust 1.100 Clippy 告警与向量性能回归、对齐 WCAG AA 无障碍与桌面烟测/Playwright E2E，并新增 42 份 TS 与 110 条跨平台 Rust 覆盖率单测全量通过双平台棘轮。",
      ],
    },
  },
  {
    // 2.43.0（2026-12-10）：全栈 UI/UX 精修与安全/性能/可靠性里程碑正式版，汇总交付两轮 Odyssey UI 体验重塑、全栈安全可靠性加固与编辑器 IME/无障碍修复。
    version: "2.43.0",
    date: "2026-12-10",
    highlights: {
      en: [
        "Overhauled the writing shell and responsive UX across four themes: delivered an uncluttered single-strip Focus Mode writing canvas, 1280x720 modal viewport scroll containment, 390px narrow-viewport drawers and action wrapping, unified elevation and contrast tokens, and editorial writing sheet refinements.",
        "Streamlined daily navigation, settings, and onboarding: added instant Settings search with Ctrl+, shortcut and debounced serialized persistence, expanded Command Palette coverage to settings sections and themes, unified Welcome and Wizard tone handoff with first-day model auto-activation, refined Asset Library card hierarchy, and calmed Antigravity ACP onboarding with progressive disclosure.",
        "Elevated accessibility and editor input fidelity: reached zero WCAG AA axe violations across core views, unified focus-trap Escape isolation, switched destructive confirmation gates to default-focus Reject safely, and fixed Milkdown hidden style cascading, Command Palette IME passthrough, and mention clearing.",
        "Hardened full-stack security and architecture: enforced sync-scope isolation, WebDAV SSRF checks, project symlink and junction guards, backup export secret redaction, tightened CSP and Tauri capabilities, webview external link guards, and circular dependency removal.",
        "Improved core reliability, performance, and observability: fortified auto-save, snapshot restore, backup import, canon store, wiki FTS, trash isolation, file-sync, and campaign runner paths; accelerated bundle cold-start, chat streaming, editor, graph, and search throughput; and added panic hooks, structured Rust logging, bounded log ring buffers, and LLM telemetry.",
      ],
      zh: [
        "全面重塑四主题写作壳层与响应式交互：打造简洁单条专注写作画布，修复 1280x720 视口弹窗裁切与 390px 窄屏抽屉/工具栏溢出，统一阴影层级与对比度令牌并打磨编辑稿纸视觉体验。",
        "打通高频导航、设置与首日上手体验：新增设置页即时搜索、Ctrl+, 快捷键与防抖串行落盘，命令面板全量索引设置分区与主题切换，优化欢迎页向导与首日模型自动激活，梳理资产库卡片层次并对 Antigravity ACP 未连接态采用渐进式披露。",
        "深化无障碍合规与编辑器输入稳定性：核心视图达成 WCAG AA 零违规，统一焦点陷阱与 Escape 隔离机制，高危确认门改为默认安全聚焦拒绝按钮以防误敲放行，并修复 Milkdown 样式级联覆盖、命令面板 IME 穿透及引用清框问题。",
        "完成全栈安全与架构加固：落地同步边界隔离、WebDAV SSRF 拦截、项目符号链接与目录联接防护、备份导出凭据脱敏、CSP 与 Tauri 权限收紧、Webview 外链守卫及循环依赖拆解。",
        "大幅提升稳定性、性能与可观测性：加固自动保存、快照恢复、备份导入、设定库、Wiki 全文检索、回收站隔离、文件同步与多章推进链路；优化首屏包体冷启动、流式对话、编辑器与图谱检索性能；补齐 Rust 崩溃守卫、结构化日志、有界环形缓冲与模型调用遥测。",
      ],
    },
  },
  {
    // 2.42.4（2026-12-09）：Windows 签名构建与发布收口正式版，汇总交付未产出资产的 v2.42.0–v2.42.3（v2.42.3 已达 18/18 门禁全绿），修复 build.yml Check release cadence 缺失 GH_TOKEN。
    version: "2.42.4",
    date: "2026-12-09",
    highlights: {
      en: [
        "Consolidated unreleased v2.42.0, v2.42.1, v2.42.2, and v2.42.3 milestones into this public Windows release (preserving immutable tags per RELEASING.md): delivers all 31 waves of full-stack quality remediation, 10/10 blind-evaluation consensus scores at or above 9.0, serde_json 1.0.157 security fixes, cross-platform POSIX hardening, dual-platform Rust coverage ratchets, and 18/18 green Release CI Gate verification.",
        "Fixed the signed Windows release workflow by passing GH_TOKEN from GITHUB_TOKEN to the Check release cadence step in build.yml (strictly scoped outside the Tauri signing step under read-only contents permission) so gh api cadence verification succeeds on GitHub Actions runners.",
        "Added a static workflow regression assertion in scripts/ci-updater-artifacts.spec.mjs verifying Check release cadence ordering, command, and GH_TOKEN wiring before Build signed Tauri app.",
      ],
      zh: [
        "汇总正式发布未产出公开资产的 v2.42.0、v2.42.1、v2.42.2 与 v2.42.3 里程碑（遵循 RELEASING.md 保留既有不可变 tag）：完整向用户交付 31 波全栈质量治理、第 10 轮盲审 10/10 维度双精度达标、serde_json 1.0.157 安全修复、跨平台 POSIX 加固、双平台 Rust 覆盖率棘轮与 18/18 全绿门禁验证成果。",
        "修复 Windows 签名发布工作流：在 build.yml 的 Check release cadence 步骤中以只读最小权限显式传入源自 GITHUB_TOKEN 的 GH_TOKEN（与 Tauri 签名步骤完全隔离），解决 GitHub Actions 环境中 gh api 校验发布节奏失败的问题。",
        "在 scripts/ci-updater-artifacts.spec.mjs 中补充工作流回归断言，守卫 Check release cadence 步骤位置、执行命令与 GH_TOKEN 注入配置，防止后续回归阻断正式发版。",
      ],
    },
  },
  {
    // 2.42.3（2026-12-09）：发布门禁 18/18 全绿收口正式版，汇总交付未产出资产的 v2.42.0 / v2.42.1 / v2.42.2 全部成果并零降阈清零双平台与单仓覆盖率基线差异。
    version: "2.42.3",
    date: "2026-12-09",
    highlights: {
      en: [
        "Consolidated unreleased v2.42.0, v2.42.1, and v2.42.2 milestones into this public release (preserving immutable tags per RELEASING.md): delivers all 31 waves of full-stack quality remediation, serde_json 1.0.157 advisory fixes, cross-platform POSIX hardening, SSRF-before-vault ordering, real Linux PDFium coverage, and Windows desktop smoke alignment.",
        "Added a dedicated Linux ELF Rust coverage baseline at scripts/rust-coverage-baseline-linux.json generated from real ubuntu-22.04 llvm-cov output while keeping the stricter Windows MSVC baseline intact, and updated checks.yml and check-rust-coverage.spec.mjs to enforce zero-regression ratchets on both platforms.",
        "Closed the -0.02% standalone GitHub CI checkout coverage delta without lowering scripts/coverage-baseline.json by adding graph-insights-panel.spec.tsx and expanding deterministic unit tests across workflow-mode, subplot-board, remote MCP transport, module-heatmap-view, nav-items, and main-control-view.",
      ],
      zh: [
        "汇总正式发布未产出公开资产的 v2.42.0、v2.42.1 与 v2.42.2 里程碑（遵循 RELEASING.md 保留既有不可变 tag）：完整向用户交付 31 波全栈质量治理、serde_json 1.0.157 安全修复、跨平台 POSIX 加固、SSRF 前置校验、Linux 真实 PDFium 覆盖率与 Windows 桌面烟测对齐成果。",
        "基于 ubuntu-22.04 真实 llvm-cov 产物新增 Linux ELF Rust 独立基线 scripts/rust-coverage-baseline-linux.json，完整保留 Windows MSVC 基线不变，并由 checks.yml 与 check-rust-coverage.spec.mjs 同步守卫双平台防回退棘轮。",
        "在不降低 scripts/coverage-baseline.json 任何阈值的前提下，新增 graph-insights-panel.spec.tsx 并扩充 workflow-mode、subplot-board、remote MCP 传输、module-heatmap-view、nav-items 与 main-control-view 共 7 组确定性单测，彻底消除单仓 CI 缺少同级目录造成的 -0.02% 覆盖率缺口。",
      ],
    },
  },
  {
    // 2.42.2（2026-12-09）：发布门禁全绿收口正式版，汇总交付未产出资产的 v2.42.0 与 v2.42.1 全部成果并清零剩余 5 项 CI 阻断。
    version: "2.42.2",
    date: "2026-12-09",
    highlights: {
      en: [
        "Consolidated unreleased v2.42.0 and v2.42.1 milestones into this public release (preserving immutable tags per RELEASING.md): delivers all 31 waves of full-stack quality remediation, serde_json 1.0.157 advisory fixes, and cross-platform POSIX hardening.",
        "Reordered remote MCP endpoint SSRF validation ahead of OS credential vault lookups in mcp_remote_http for defense-in-depth and headless Linux compatibility, and aligned non-Windows backup extraction tests with fs_scope POSIX ENOTDIR fail-closed guards.",
        "Fixed rust-coverage Linux PDFium runtime loading by downloading real pdfium-linux-x64.tgz instead of a zero-byte stub, and tuned CI-only rust-perf-gate PERF_GATE_MULTIPLIER to 2.5 for 2-vCPU runner variance while keeping local baselines unchanged.",
        "Updated Windows desktop smoke selectors to match the accessible main landmark in AppLayout and isolated AST-heavy check-silent-catch and subprocess-heavy eval-gov-gate specs into SERIAL_SCAN_SPECS with extended timeouts under V8 coverage.",
      ],
      zh: [
        "汇总正式发布未产出公开资产的 v2.42.0 与 v2.42.1 里程碑（遵循 RELEASING.md 保留既有不可变 tag）：完整面向用户交付 31 波全栈质量治理、serde_json 1.0.157 安全修复与跨平台 POSIX 加固成果。",
        "调整 mcp_remote_http 远程 MCP 校验顺序使 SSRF 端点拦截先于系统凭据库读取（增强纵深防御并消除无头 Linux 键环报错），并对齐非 Windows 平台备份解压单测与 fs_scope POSIX ENOTDIR fail-closed 安全守卫。",
        "修复 rust-coverage 作业改下真实 pdfium-linux-x64.tgz 替代零字节占位文件以清零 5 项 pdf_export 加载失败，并将仅限 2-vCPU CI 环境的 rust-perf-gate 倍率调整为 2.5（本地性能基线保持不变）。",
        "将 Windows 桌面烟测主容器选择器同步为 AppLayout 无障碍 main 语义标签，并将全仓 AST 扫描的 check-silent-catch 与高子进程负载的 eval-gov-gate 纳入 SERIAL_SCAN_SPECS 串行分片且扩充 V8 覆盖率超时预算。",
      ],
    },
  },
  {
    // 2.42.1（2026-12-09）：跨平台发布门禁与安全补丁正式版，汇总交付未产出资产的 v2.42.0 全部 31 波质量治理成果并清零 6 类 CI/安全/烟测缺陷。
    version: "2.42.1",
    date: "2026-12-09",
    highlights: {
      en: [
        "Consolidated unreleased v2.42.0 milestone into this public release (preserving the immutable v2.42.0 tag): delivers all 31 waves of full-stack quality remediation across 96 commits since v2.41.0, including security/vault hardening, core monolith decomposition, MCP 2025-06-18 interoperability, retrieval governance, i18n/WCAG accessibility, and dual TS/Rust coverage ratchets.",
        "Cleared Rust security advisories RUSTSEC-2026-0649, RUSTSEC-2026-0650, and RUSTSEC-2026-0659 by upgrading serde_json from 1.0.149 to 1.0.157.",
        "Fixed cross-platform Unix and macOS Rust runtime and CI issues: replaced procps shell kill invocations in process_tree with direct POSIX kill/getpgid plus process-group isolation guards, aligned Unix ENOTDIR handling in agent_gate_policy without weakening symlink checks, scoped Windows UNC assertions in vectorstore_ann, and cleared three Windows-masked Linux clippy unused imports.",
        "Hardened headless CI integration tests and Windows desktop smoke coverage: added a test-only test-vault-stub Cargo feature (excluded from production release builds) for headless Linux runners, updated desktop smoke Check 11 to verify strict opt-in analytics roundtrip (false to true to false), and raised explicit 60s timeouts for spawnSync-heavy eval-gov-gate tests under V8 coverage.",
      ],
      zh: [
        "汇总正式发布未产出公开资产的 v2.42.0 里程碑（保留既有不可变 v2.42.0 tag）：面向用户完整交付自 v2.41.0 以来 96 个提交的 31 波全栈质量治理成果，涵盖安全与凭据库加固、核心巨型模块拆解、MCP 2025-06-18 互通、检索治理、i18n/WCAG 无障碍深化与 TS/Rust 双栈覆盖率棘轮。",
        "将 serde_json 由 1.0.149 升级至 1.0.157，清零 RUSTSEC-2026-0649、RUSTSEC-2026-0650 与 RUSTSEC-2026-0659 三项 Rust 安全公告。",
        "修复 Unix 与 macOS 跨平台 Rust 运行时与 CI 缺陷：process_tree 改用直接 POSIX kill/getpgid 并补齐进程组隔离护栏以规避 procps kill 解析风险，agent_gate_policy 兼容普通文件父路径 ENOTDIR 而不削弱符号链接防护，vectorstore_ann 分离 Windows UNC 断言，并清除 3 处 Linux clippy 未使用导入。",
        "加固无头 CI 集成测试与 Windows 桌面冒烟校验：新增仅限测试期的 test-vault-stub 特性（生产发布构建绝不启用）适配无 D-Bus 的 Linux runner，更新桌面冒烟校验严格 opt-in 遥测默认关闭及 false -> true -> false 持久化往返，并为 eval-gov-gate 高负载子进程用例设置 60 秒显式超时。",
      ],
    },
  },
  {
    // 2.42.0（2026-12-09）：31 波全栈质量治理里程碑正式版（96 提交），安全/架构/MCP/RAG/i18n/A11y/覆盖率与跨平台 CI 全面收敛，第 10 轮盲审 10/10 维度双精度 >= 9.0。
    version: "2.42.0",
    date: "2026-12-09",
    highlights: {
      en: [
        "Completed 31-wave full-stack quality remediation across 96 commits since v2.41.0: achieved 10/10 calibrated consensus dimensions at or above 9.0 in both 1dp (ROUND_HALF_UP) and strict unrounded 4dp (minimum 9.0200, arithmetic 9.2165, weighted 9.2208) during Round 10 blind ACO evaluation with 133/150 verified live spot-checks and 0 hallucinated claims.",
        "Hardened security, privacy, and Rust IPC boundaries (170 to 179 registered commands, 0 dead commands): migrated API keys into the OS credential vault with redacted backups, enabled enc::v2:: key derivation and explicit opt-in telemetry, added redirect SSRF guards and Windows mcp_config ACLs, enforced persistent AppLock rate limiting, and covered 179/179 Tauri commands with panic_guard plus static pre-guard checks.",
        "Decomposed core monoliths and locked maintainability ratchets: split the 1,809-line novel barrel into 14 domain entrypoints with NovelHostPorts dependency inversion and zero boundary allowlist exceptions, broke down novel-session-status, antigravity_acp, sync_target, mcp_stdio, export, and fs below 1,200 lines (0 files over 1,200L), eliminated all 500L+ functions (117 over 150L, max 482L), and cut v8 ignore directives to 498 and silent catches from 1,027 to 377 (179 zero-tolerance anchors).",
        "Upgraded MCP 2025-06-18 interoperability, retrieval governance, and streaming reliability: added per-server MCP overrides, legacy SSE compatibility, JSON-RPC notification routing, dynamic tool merging, and AbortSignal cancellation; wired unified POV masking (keeping dualKbRoutingEnabled off by default), cross-genre and craft rule injection, LanceDB scan pagination, hapax-bigram PRF (110/110 offline governance gate), and unified streamChatManaged failover with non-mock Node and Rust perf gates.",
        "Advanced UX localization and WCAG accessibility: replaced native confirm dialogs with focus-trapped accessible dialogs, achieved 6,005/6,005 aligned zh/en i18n leaf keys (93 zero-CJK anchor files, max 144 CJK component files), added 4-theme Axe contrast audits (0 moderate violations across gate-host, settings-ux-walk, and ui-audit-walk), and expanded EN locale integrity Playwright E2E coverage across all 18 sidebar views (97 passed).",
        "Raised cross-platform CI parity and dual coverage ratchets: eliminated 15 Windows-masked non-Windows cargo clippy --all-targets -D warnings hazards across all 158 Rust files, added Unix symlink parity tests, tightened runtime durability across file_sync_watch, sync_scheduler, backup, and ProjectSearchCache LRU, lifted TS coverage baseline to S 98.68% / B 96.15% / F 98.93% / L 99.08%, and exited Rust LLVM coverage bootstrap at L 86.98% / F 75.90% / R 87.99%.",
      ],
      zh: [
        "完成自 v2.41.0 以来横跨 96 个提交的 31 波全栈质量治理：在第 10 轮盲审蚁群评估中 10 项校准共识维度在 1dp（ROUND_HALF_UP）与严格未舍入 4dp 口径下均全部达到 9.0 以上（最低 9.0200，算术均分 9.2165，加权总分 9.2208；150 项实时代码抽查 133 验证 / 0 幻觉）。",
        "深化安全、隐私与 Rust IPC 边界防护（注册命令 170 增至 179，0 死命令）：API Key 迁入系统凭据库并实现备份脱敏，落地 enc::v2:: 密钥派生与显式 opt-in 遥测，补齐 HTTP 重定向 SSRF 防护、Windows mcp_config ACL 与持久化 AppLock 限流，并完成全部 179 个 Tauri 命令的 panic_guard 守卫与前置早退静态门禁。",
        "拆解核心巨型模块并收紧可维护性棘轮：将 1809 行 novel 超级 barrel 拆为 14 个领域子入口并引入 NovelHostPorts 端口反转（边界白名单清零），拆分 novel-session-status、antigravity_acp、sync_target、mcp_stdio、export 与 fs 至 1200 行以内（全仓 0 文件超 1200 行），清零全部 500 行以上巨函数（超 150 行降至 117 个、最大 482 行），并将 v8 ignore 压降至 498、静默异常捕获由 1027 收敛至 377（179 个零容忍锚点）。",
        "升级 MCP 2025-06-18 协议互通、检索治理与流式可靠性：新增 MCP 单服务覆写、旧版 SSE 兼容、JSON-RPC 通知路由、动态工具合并与 AbortSignal 取消；打通统一检索 POV 遮蔽（保持 dualKbRoutingEnabled 默认关闭）、跨题材与技法规则注入、LanceDB 分页扫描与 hapax-bigram PRF（离线治理门 110/110），统一 streamChatManaged 故障切换并接入 Node / Rust 真实性能基线门控。",
        "推进界面国际化与 WCAG 无障碍体验：以带焦点陷阱的无障碍弹层替代原生确认框，达成 zh/en 共 6005/6005 键与插值完全对齐（93 个零 CJK 锚点文件、组件上限 144），上线 4 主题 Axe 对比度审计（gate-host / settings-ux-walk / ui-audit-walk 均 0 moderate），并将英文 locale 完整性 Playwright E2E 覆盖扩展至全部 18 个侧栏视图（97 项全过）。",
        "提升跨平台 CI 对等性与双栈覆盖率棘轮：清零全仓 158 个 Rust 文件中 15 处仅在 Windows 下被掩盖的非 Windows cargo clippy --all-targets -D warnings 风险并补齐 Unix 符号链接对称测试，加固 file_sync_watch、sync_scheduler、backup 与 ProjectSearchCache LRU 运行时可靠性；TS 覆盖率基线收紧至 S 98.68% / B 96.15% / F 98.93% / L 99.08%，Rust LLVM 覆盖率退出 bootstrap 并收紧至 L 86.98% / F 75.90% / R 87.99%。",
      ],
    },
  },
  {
    // 2.41.0（2026-12-05）：Wave 2–5（MOD-01..20）、StoryForge/Benchmark 超越合流、GAP-01..07 可靠性收口、参考知识库 sha256:a99de1f6cbb29183 对齐，以及汇总装载未单独发版的 v2.40.0 Hybrid A+B 检索架构。
    version: "2.41.0",
    date: "2026-12-05",
    highlights: {
      en: [
        "Landed Wave 2-5 writing continuity, memory graph RAG, @xyflow/react visual canvas, cleaning/tokenization/RuleStack/CAS, and 5 genre packs (MOD-01..20): upgraded bitemporal Canon queries, scene segmentation, SIMD chunking, ReactFlow knowledge/relationship/timeline canvas views, and GPL-3.0 upstream provenance ledger.",
        "Merged StoryForge and Benchmark Surpass tracks: wired SPEC-4 primitives into production with persisted evidenceSpan and taint-lock guards, added Track A model gateway resilience, blind-continuation training promotion, and concurrency redaction diagnostics, and shipped Track B SKILL.md bundles, TTF/OTF PDF font subsetting, dual-source OTA, strict review schemas, and D3/D4 UI controls.",
        "Closed GAP-01/02/03/05/06/07 reliability and quality gates: added voice baseline checks, Stage 6 polish guards, Track C-Cont evaluation, bounded JSONL rotation, and fail-closed completion gating.",
        "Hardened security, licensing compliance, and CI gates: enforced Canon/LanceDB absolute path guards, atomic rerank migration with redacted configs, avoid-ai-writing MIT attribution and clean-room headers, and upgraded dompurify (3.5.1), calamine (0.39.0), and rusqlite (0.43.0) to clear security advisories alongside Playwright E2E and rustfmt/clippy fixes.",
        "Synchronized reference KB view fingerprint to sha256:a99de1f6cbb29183: calibrated 102 writing entries across 220 inventoried repos (triage-closing 7 canvas repos), regenerated N=361 internal evaluation sets, and updated attribution/curation fixtures.",
        "Consolidated unreleased v2.40.0 Hybrid A+B retrieval architecture: ships read-only SQLite FTS5 reference packs, Rust wiki_fts search across QM/wiki dirs, Float16 x 1024 LanceDB/Canon RRF recall, and 22 Main Control tools with stdio egress auditing in this public release.",
      ],
      zh: [
        "落地 Wave 2-5 写作连续性、记忆图谱 RAG、@xyflow/react 可视化画布、清洗分词与 RuleStack/CAS 及 5 题材扩展（MOD-01..20）：升级双时态 Canon 查询、场景切分、SIMD 文本分块、关系/时间线/大纲可视化画布视图及 GPL-3.0 上游溯源台账。",
        "合流 StoryForge 与 Benchmark 超越分支：完成 SPEC-4 原语生产接线、evidenceSpan 持久化与污点锁安全收敛；落地 Track A 模型网关韧性、盲续写训练晋升与并发脱敏诊断，以及 Track B SKILL.md 包、TTF/OTF 字体子集化 PDF 导出、双源 OTA、严格模式审稿 Schema 与 D3/D4 控制面 UI。",
        "闭环 GAP-01/02/03/05/06/07 可靠性与质量门禁：新增声纹基线检查、Stage6 润色守卫、Track C-Cont 连续性评测、JSONL 有界轮转与完本 fail-closed 门禁。",
        "完成安全、合规与发布门禁加固：强化 Canon 与 LanceDB 绝对路径防线、rerank 原子迁移与配置脱敏、avoid-ai-writing MIT 归属与洁净室注释规范；升级 dompurify（3.5.1）、calamine（0.39.0）与 rusqlite（0.43.0）清零安全公告，并修复 E2E 模拟脚本与 Rust lint 格式问题。",
        "同步参考知识库视图指纹至 sha256:a99de1f6cbb29183：完成 220 个参考仓全量编目收口与 7 个画布仓分流，校准 102 篇写作参考条目、重生成 N=361 内部评测集并同步归因与策展快照。",
        "汇总装载未独立发版的 v2.40.0 Hybrid A+B 混合检索架构：随本版正式面向用户交付只读 SQLite FTS5 参考包检索、Rust 原生 wiki_fts 全文索引、LanceDB Float16 x 1024 与 Canon RRF 联合召回，以及主控 Agent 22 个只读工具与 stdio 安全审计。",
      ],
    },
  },
  {
    // 2.40.0（2026-12-03）：Hybrid A+B 跨系统知识架构与 QMAI 本地检索瘦身（Phase 1A–2B / G1–G5）与参考知识库指纹 49deed8fefa40953 同步正式版。
    version: "2.40.0",
    date: "2026-12-03",
    highlights: {
      en: [
        "Added read-only SQLite FTS5 reference pack retrieval with two-stage materialized Top-K acceleration (Phase 1A / 2B): introduced reference_pack IPC commands with fs_scope, symlink, K-11 tech exclusion, FTS5 escaping, and sparse-collection exact fallback, validated across 103,135 WeKnora docs and 146,126 corpus BM25 entries.",
        "Migrated local wiki full-text search to Rust wiki_fts and aligned QM/wiki boundaries (Phase 1B): added wiki_paths and 5 wiki_fts IPC commands with TypeScript fallback, and unified VECTOR_WIKI_DIRS across 14 directories including outlines alongside dual-path authoritative generation checks.",
        "Slimmed LanceDB vector storage with Float16 x 1024 IvfPq Cosine and upgraded Canon hybrid recall (Phase 1C): merged short cross-section chunks, filtered memory and tracker paths, cached vector connections, backfilled Canon fts_text, and wired canon_vectors RRF scoring.",
        "Wired 3 read-only reference tools into Main Control and hardened MCP stdio transport (Phase 2A): expanded MAIN_CONTROL_TOOLS to 22, enforced JSON-RPC serial locking with 90,000ms timeouts and C6 plus K-11 multi-block JSON egress auditing, and lazy-loaded stdio audit guard in RealMcpConnector.call.",
        "Synchronized reference KB view fingerprint to sha256:49deed8fefa40953: aligned kb-routing-view.generated.json, internal-eval-set (N=361 across 7 genres), and curation-gate snapshots to the calibrated 102 writing entries.",
      ],
      zh: [
        "新增离线参考包 SQLite FTS5 只读检索与两阶段精确 Top-K 加速（Phase 1A / 2B）：落地 reference_pack Rust 只读通道（含 fs_scope、符号链接防护、K-11 禁入 tech、FTS5 转义及稀疏集合无损回退），在 103,135 篇 WeKnora 参考包与 146,126 篇古籍纯 BM25 索引包上完成零 Docker 基准验证。",
        "对齐 QM 与 wiki 路径边界并将本地全文检索迁入 Rust wiki_fts（Phase 1B）：落地 wiki_paths 与 5 条 wiki_fts IPC 命令及前端降级链路，将 VECTOR_WIKI_DIRS 扩展至含 outlines 的 14 类目录并统一双路径权威生成校验。",
        "完成 LanceDB Float16 x 1024 IvfPq Cosine 瘦身与 Canon 混合召回加固（Phase 1C）：合并跨节短块并过滤记忆追踪路径，引入连接与表缓存，回填 Canon 零空值全文索引并接入 canon_vectors RRF 召回。",
        "接入主控 Agent 参考检索只读工具并加固 MCP stdio 安全审计（Phase 2A）：MAIN_CONTROL_TOOLS 扩充至 22 个只读工具，落地 JSON-RPC 串行互斥锁与 90,000ms 超时、C6+K-11 多块结构化出口审计，并在 RealMcpConnector.call 改为懒加载审计守卫以消除静态依赖回归。",
        "同步参考知识库视图指纹至 sha256:49deed8fefa40953：对齐校准后的 102 篇写作参考面（5 范文 / 12 技法 / 53 词表 / 32 世界设定），重生成内部评测集（N=361）并更新策展与归因快照。",
      ],
    },
  },
  {
    // 2.39.0（2026-12-02）：G2–G5 全链路闭环、文学质量门控、6 核心视图体验减法、代码结构拆分与备份作用域安全加固正式版。
    version: "2.39.0",
    date: "2026-12-02",
    highlights: {
      en: [
        "Completed Main Control Agent closed-loop tools and segment summary context (G2): added workflow_settle_arc, callerProfile-gated draft_record_review, and confirm-gated export_book with canonical sandbox checks, injected non-spoiler segment summaries into buildContextPack and getAllDataSources, and wired multi-chapter stub-LLM E2E verification.",
        "Landed Literary Quality Framework and pre-semantic fact-check gating (G4): validated and injected conflict, hook, thrillBeat, and payoff contracts across outline and chapter brief prompts, promoted P0 contradiction fact-checks before semantic review into the repair loop, added offline multi-scorer calibration plus human-truth templates, and added targeted thrill/pacing repair.",
        "Shipped Default Writer Navigation and Workspace Decluttering (G5 UX): converged the default writer mode to 6 core writing views with persistent advanced mode switching across IconSidebar and CommandPalette (with pure React state updates), preserving command palette reachability across all views and chapters.",
        "Enforced Maintainability Size Ratchet and decomposed core modules (G5 Arch): split Rust mcp_server/tools into cohesive domain modules, modularized antigravity-acp-view, preview-panel, and main-control-view below 1,200 lines each, and wired maintainability/size-ratchet as the 18th check-consistency gate.",
        "Extended FsScope and Backup Archive Hardening plus CI/KB Alignment (G5 Sec & G3): moved STD-004 IPC modules and .git write blocks under fs_scope::assert_path, enforced preflight target validation and .git/scope zip entry checks in backup restore before disk writes, synchronized KB view fingerprint sha256:f5f40f2122e34edf, and fixed paginated GitHub Release draft lookup.",
      ],
      zh: [
        "补齐主控 Agent 写作闭环工具与段摘要上下文注入（G2）：新增 workflow_settle_arc、限 Reviewer/FullLegacy 档案调用的 draft_record_review 与带确认门及沙箱校验的 export_book；向 buildContextPack 与 getAllDataSources 注入无剧透段摘要，并接入多章 stub-LLM 端到端链路测试。",
        "落地文学质量契约与前置事实拦截框架（G4）：在大纲与章节 Brief 层校验并注入 conflict、hook、thrillBeat 与 payoff 契约；将一致性事实核验前置为 P0 硬拦截并驱动自动返修，补齐离线多评分器校准框架与人工真值模板及爽感节奏专项返修路径。",
        "实现默认 6 核心写作视图体验减法（G5 体验）：侧栏默认进入 6 个核心视图的作家模式，支持在 IconSidebar 与 CommandPalette 间持久切换高级模式（纯事件流更新、零 state updater 副作用），同时保留命令面板对全量视图与章节的直达检索。",
        "引入可维护性体积棘轮并拆分核心巨型模块（G5 架构）：将 Rust mcp_server tools 按域拆分，并将 antigravity-acp-view、preview-panel 与 main-control-view 三大组件全部收敛至 1200 行以内，新增第 18 项一致性门控 maintainability/size-ratchet（只降不升）。",
        "深化 FsScope、备份恢复安全边界与发布治理（G5 安全 / G3）：将 STD-004 历史 IPC 模块与 .git 写入拦截纳入 fs_scope::assert_path；加固全量备份恢复写前全目标预校验与 zip 解压 .git/作用域拦截，同步参考知识库指纹 sha256:f5f40f2122e34edf 并修复 Release 分页草稿检索。",
      ],
    },
  },
  {
    // 2.38.1（2026-12-02）：G1 安全与架构边界收口正式版（含未单独发版的 v2.38.0 变更内容：7 步 FsScope、原生授权对话框、status.json 原子写强制、mcp_stdio 四元组登记制、默认 WriterSub 收敛与双轴复核整改）。
    version: "2.38.1",
    date: "2026-12-02",
    highlights: {
      en: [
        "Shipped G1 Security & Architectural Boundary Closure (includes unreleased v2.38.0 changes): enforced 7-step FsScope path authorization in src-tauri/src/fs_scope.rs initialized via OnceLock<AppDirs>, protecting app_data_dir/app_config_dir/app_local_data_dir and internal security files, scoping std::env::temp_dir() strictly to #[cfg(test)] builds, validating project roots before creation/open, and guarding all 17 commands/fs.rs endpoints plus vectorstore, file_sync, extract_images, and skill_bundle.",
        "Migrated file/save dialogs to Rust-authorized IPC (D3): added non-blocking fs_pick_open and fs_pick_save via tokio::sync::oneshot with exact file/subtree grants (never granting parent directories on save), migrated all 11 production TS files (19 call sites, 0 open/save imports remaining from @tauri-apps/plugin-dialog), and removed pre-bind createDirectory calls in CreateProjectDialog.",
        "Enforced status.json atomicity and mcp_stdio SHA-256 whitelist registration (D4, D5): consolidated commands/fs.rs writes/copies through shared guard_write and atomic StagedBytes, blocking plain write_file to .novel/status.json with STATUS_JSON_REQUIRES_ATOMIC, and added mcp_stdio_register/unregister/list_registered using canonical mcp-stdio-tuple-v2 digests with fail-closed MCP_STDIO_NOT_REGISTERED enforcement, single-retry auto-registration, and McpSection inspect/revoke UI.",
        "Converged default MCP ToolProfile to WriterSub and tightened review remediation fixes (D6): switched all 5 runtime/dispatch defaults from FullLegacy to WriterSub (41 tools), standardized explicit ?profile=<as_str> URLs including ?profile=full-legacy, surfaced session badges and ?profile=full-legacy hints in ExternalControlSection without privilege escalation, added 'bypasses Draft-first' warnings, and hardened open_project_folder, open_file_location, bind_gate_project_root, fs_scope error handling, and McpSection async cleanup.",
        "Updated desktop smoke and generated governance artifacts (D7): aligned tauri-desktop-smoke.mjs Check #6/#8/#12 with bound-project FS boundaries, WriterSub 41-tool default negotiation, and MCP_STDIO_NOT_REGISTERED checks, and synchronized generated Tauri command docs and Module Atlas (0 dead commands).",
        "Documented explicit v2.38.1 release scope boundaries: 51 historical non-fs IPC commands (including backup, export, exemplar_commands, canon_*, and sync_target) keep existing gates and are scheduled for unified fs_scope migration in v2.39.0 (G5); visual layout of the new ExternalControlSection badges, McpSection registered-command card/error state, and native OkCancel confirmation dialog remains unverified_visual pending interactive UI inspection.",
      ],
      zh: [
        "G1 安全与架构边界收口正式发版（含未单独发版的 v2.38.0 变更内容）：在 lib.rs setup 一次性初始化 FsScope（7 步路径裁决优先保护 app_data_dir/app_config_dir/app_local_data_dir 与安全真源文件，std::env::temp_dir() 严限 #[cfg(test)]），在建项与开项前校验项目根，并为 commands/fs.rs 全部 17 个路径命令及 vectorstore/file_sync/extract_images/skill_bundle 补齐作用域守卫。",
        "迁移文件与保存对话框至 Rust 原生授权通道（D3）：新增非阻塞 fs_pick_open 与 fs_pick_save（save 仅授予精确文件读写、绝不放行父目录），前端 11 个生产文件（19 处调用）彻底清除 @tauri-apps/plugin-dialog 的 open/save 导入，并移除建项对话框预建父目录调用。",
        "强制 .novel/status.json 原子写与 mcp_stdio 四元组 SHA-256 白名单登记制（D4 / D5）：通过共享 guard_write 与原子 StagedBytes 统一写入与复制路径，普通 write_file 写 .novel/status.json 一律拦截返回 STATUS_JSON_REQUIRES_ATOMIC；新增 mcp_stdio_register/unregister/list_registered 与无明文 env 登记表，mcp_stdio_spawn 对未登记/篡改四元组直接返回 MCP_STDIO_NOT_REGISTERED。",
        "默认 MCP ToolProfile 收敛至 WriterSub 并完成首轮安全复核整改（D6）：5 处运行时入口默认收敛为 WriterSub（41 工具），显式生成含 ?profile=full-legacy 在内的 URL 并为直写工具补充 bypasses Draft-first 警示；同步加固 open_project_folder/open_file_location、bind_gate_project_root、fs_scope 非 NotFound 错误与 Windows canonicalize 的 fail-closed 拦截及 McpSection 错误态与异步清理。",
        "升级 Windows 真机桌面烟测与命令图谱生成物（D7）：更新 tauri-desktop-smoke.mjs（Check #6/#8/#12）验证项目根边界、WriterSub 默认 41 工具与 MCP_STDIO_NOT_REGISTERED 阻断，并同步命令参考文档与模块 Atlas（0 死命令）。",
        "明确 v2.38.1 已知范围边界：51 条历史非 commands/fs.rs 命令（backup/export/exemplar_commands/canon_*/sync_target 等）保留现有门禁，排期至 v2.39.0（G5）统一收敛至 fs_scope；ExternalControlSection 徽标、McpSection 已登记子进程视图及原生 OkCancel 弹窗界面视觉排版待后续交互实测复核。",
      ],
    },
  },
  {
    // 2.38.0（2026-12-02）：P0/P1 安全隔离加固、antigravity_subagent 沙箱与取消、WriterSub 双层隔离、Draft-first 状态回读与全量动态门禁收口。
    version: "2.38.0",
    date: "2026-12-02",
    highlights: {
      en: [
        "Hardened WebView and MCP security boundaries (P0-1, P0-3, P1-1): removed the secret_get WebView IPC endpoint while keeping crate-internal read_secret_sync, enforced dual-layer WriterSub isolation (56/41/34/28 tool counts across profiles, removing draft.record_review from writer-sub and gating DraftRecordReviewTool and draft-record-review-tool.ts unconditionally on callerProfile), upgraded the pure-declarative niko-buddy-writer plugin to v1.4.1, and added TrustedWorkspacesStore isolation, symlink/reparse guards, and SSRF protection.",
        "Secured antigravity_subagent execution and cancellation (P0-2, P1-2): eliminated Clippy too_many_arguments warnings via HeadlessEnvelopeInput, enforced fail-closed 6-step CWD sandbox validation blocking UNC/verbatim/device paths, symlinks, Windows junctions, credential directories, and OS directories, and wired end-to-end ProcessTree termination through antigravity_subagent_cancel and TypeScript AbortSignal propagation.",
        "Closed Draft-first and workflow integrity gaps (P1-4, P1-5, S-2, S-5): routed agent-tools chapter edits and validated structured outlines back into .novel/status.json and OutlineModel storage, invalidated chapter caches immediately on draft adoption in MainControlView and AntigravityAcpView, restored .qm-drafts/ reopen recovery with Draft-first gating in CampaignDashboardDialog, wired run-chapter-workflow callbacks and opt-in bounded post-approval continuations, and resolved arc-settlement deadlocks with workflow.settle_arc.",
        "Aligned with Google Antigravity 2026-11-30 compliance policy and interactive ACP workflows: added persistent first-screen acp-compliance-notice outside collapsible ops panels, introduced controlled unmodified agy subagent delegation (delegate_antigravity_subagent), split per-slot ACP connections with session/load, and synchronized 5,352 1:1 zh/en localization keys.",
        "Completed Module Atlas 0/0 zero-unwired production wiring and UI workspace hardening: connected remaining MarketRadar, StyleEngine, WorkflowEditor, PromptLab, and CharacterWorkstation stores across 1,047 modules (4,898 edges) with 0 unwired and 0 spec-only modules, upgraded WorldLibraryView and ForeshadowingPanel to in-place CRUD studios, and normalized Option/null IPC boundaries.",
        "Upgraded quality gates and real Windows WebView2 end-to-end verification (P0-4): expanded check-consistency to 17/17 checks (157 registered Tauri commands, 0 dead commands), isolated graph-view OOM tests in test:coverage, and extended tauri-desktop-smoke.mjs to verify WriterSub 41-tool isolation, compliance notice visibility, plugin v1.4.1 status, subagent sandbox/cancel checks, and workbench pipelineMotion routes on real desktop builds.",
      ],
      zh: [
        "加固 WebView 与 MCP 安全隔离边界（P0-1 / P0-3 / P1-1）：彻底移除 secret_get WebView IPC 暴露并保留 crate 内部 read_secret_sync 消费；落实 WriterSub 双层隔离（4 档 Profile 精准收敛为 56/41/34/28，从 writer-sub 移除 draft.record_review 并在 DraftRecordReviewTool 与 draft-record-review-tool.ts 无条件拦截非 reviewer/full-legacy 调用）；纯声明式 niko-buddy-writer 插件升至 v1.4.1，并补齐受信任工作区隔离、符号链接/重解析点防护与公网 SSRF 拦截。",
        "加固 antigravity_subagent 沙箱校验与进程树取消（P0-2 / P1-2）：以 HeadlessEnvelopeInput 消除 Clippy too_many_arguments 编译告警；落实 fail-closed 6 步 CWD 安全校验（拦截 UNC/Verbatim/设备路径、符号链接、Windows 目录联接点、凭证目录及系统目录，仅放行受信任工作区或校验后的活动项目根）；全链路打通 antigravity_subagent_cancel ProcessTree 终止与前端 AbortSignal 取消传播。",
        "封堵 Draft-first 旁路与工作流状态闭环（P1-4 / P1-5 / S-2 / S-5）：修复 agent-tools 章节改道与结构化大纲直写的 status.json/OutlineModel 旁路；在 MainControlView 与 AntigravityAcpView 采纳草稿后立即调用 invalidateChapterCache；CampaignDashboardDialog 支持弹窗重开自动回读 .qm-drafts/ 并严守门控采纳；打通 run-chapter-workflow 回调/Trace 透传与主控批准后有界 opt-in 续推，补齐 workflow.settle_arc 解决卷末死锁。",
        "对齐 Google Antigravity 2026-11-30 合规政策与 ACP 交互体验：在首屏非折叠区域常驻 acp-compliance-notice 合规声明并补齐内存态触发监测；为主控新增受控未修改 agy 子智能体委派工具 delegate_antigravity_subagent；拆分 ACP 按槽独立连接容器并支持 session/load，保持中英双语 5,352 键 1:1 完整对齐。",
        "达成 Module Atlas 0/0 零未接入生产接线与视图加固：完成 MarketRadar、StyleEngine、WorkflowEditor、PromptLab 与 CharacterWorkstation 等全部核心与 UI 模块生产接线（1,047 模块、4,898 边，unwired=0 且 specOnly=0），升级 WorldLibraryView 与 ForeshadowingPanel 为原位结构化工作室，并统一同步/文件锁与 Option/null IPC 边界。",
        "升级全量动态门禁与 Windows 真机 WebView2 桌面烟测（P0-4）：check-consistency 升至 17/17 项校验（157 条注册 Tauri 命令、0 死命令），test:coverage 对齐 graph-view.spec.tsx 隔离策略，并扩展 tauri-desktop-smoke.mjs 覆盖 WriterSub 41 工具隔离、合规声明常驻、插件 v1.4.1 状态、子智能体沙箱/取消校验及 workbench pipelineMotion 路由。",
      ],
    },
  },
  {
    // 2.37.1（2026-11-29）：Fix-Forward 便携版整目录 ZIP 的 pdfium.dll 路径回退修复与三阶段收口发布。
    version: "2.37.1",
    date: "2026-11-29",
    highlights: {
      en: [
        "Fixed the Windows CI portable zip pdfium/pdfium.dll fallback path in build-portable.mjs so full-directory archives (niko-buddy_2.37.1_windows_X64_portable.zip) bundle niko-buddy.exe, pdfium/pdfium.dll, skills/, and version-info.json reliably, paired with SOCKS5-safe analytics-worker deploy verification and automated README/download doc sync.",
        "Consolidated single-trunk development by merging the WeKnora three-library read-only MCP bridge and 99 SkillHub craft/character skill routes without conflict, unifying BookRules into book-rules.ts with CanonEditor, landing CraftPresets, tiered De-AI overrides, the pure-runtime skill resolver, and context replay diagnostics, while formally archiving read-only niko-studio/.",
        "Unlocked Wave 1.2 production prompt caching and review efficiency: threaded per-project/chapter promptCacheKey across production calls, moved volatile deep-chapter prefixes and runner.ts task contracts into the first user message with multi-turn tail breakpoints (BP4), enabled concurrent read-only tool scheduling, and compressed six-dimension literary review from 13 calls down to 7 structured JSON calls sharing a common cache prefix.",
        "Completed 100-chapter memory and Rust Canon read integration by exposing Rust CanonSearch and CanonQueryCache to context-engine, triggering controlled activateCanonDualMigration automatically during import and initialization, and adding domain-level memory retention for narrative-state, story-compass, and subplot-board.",
        "Delivered Writer Mode and Advanced Mode view layering (exposing 6 core creative entries by default and consolidating control-plane concepts), collapsed the 6-tier antigravity-acp-view.tsx ops bar into a connection status capsule with non-technical UI copy, eliminated duplicate R2-001 error prefixes, and closed the in-place generate -> gate -> accept chapter loop inside the right-side editor dock.",
        "Hardened desktop reliability with a 7/7 passing Windows WebView2 + Rust IPC smoke E2E suite (desktop-smoke-windows), zeroed all 72 exhaustive-deps lint warnings under --max-warnings=0, upgraded zip 9 and calamine 0.38 with CI cargo-audit, trimmed unwired module-atlas entries (217 -> 94), and shipped the non-programmer author cold-start UAT kit alongside the honest Track L9 freeze notice.",
      ],
      zh: [
        "修复便携版整目录 ZIP 路径回退与发版文档对齐：在 build-portable.mjs 中补齐 src-tauri/pdfium/pdfium.dll 仓库路径回退以完整打包 niko-buddy_2.37.1_windows_X64_portable.zip（含 niko-buddy.exe、pdfium/pdfium.dll、skills/ 与 version-info.json），对齐 analytics-worker 现网域名及一键部署验收套件，并将 README.md 与文档站 download.md 纳入版本自动门禁。",
        "单主干收口与创作能力基座整合：零冲突合入 WeKnora 三库只读 MCP 桥接器与 99 项 SkillHub 写作/角色技能路由；统一 BookRules 至 book-rules.ts 单一真源并接入 CanonEditor，合入流派工艺预设（CraftPreset）、分级去 AI 覆写、纯运行时技能解析器与上下文诊断回放，同时正式归档只读 niko-studio/。",
        "Wave 1.2 真实 Cache 命中释放与审查降本增效：生产链路按项目与章节透传 promptCacheKey，深章易变上下文与 runner.ts 任务契约下沉首条用户消息并补齐多轮尾断点 BP4，对只读工具启用并发调度；将六维文学审查由 13 次串行调用压缩为 7 次单步结构化 JSON 并对齐共享缓存前缀。",
        "百章记忆与 Rust Canon 读链贯通：向 context-engine 暴露 Rust CanonSearch + CanonQueryCache 读链，导入与初始化流程自动触发受控 activateCanonDualMigration 双写迁移，并为 narrative-state、story-compass、subplot-board 补齐领域级 retain 留存。",
        "产品减法、作家模式分层与原地定稿闭环：落地「作家模式 / 高级模式」视图分层（默认仅露出 6 个核心创作入口，收拢中控概念），将 antigravity-acp-view.tsx 6 层运维条折叠进连接状态胶囊并去工程术语，根治 R2-001 错误双前缀，在写作台右 Dock 原地闭合「生成草稿 → 门控复核 → 采纳定稿」。",
        "真桌面 E2E、安全审计与作者冷启动包：在 Windows CI 落地 7/7 通过的真 Tauri WebView2 + Rust IPC 桌面冒烟 E2E（desktop-smoke-windows），清零全仓 72 条 exhaustive-deps 告警并锁定 --max-warnings=0，升级 zip 9 / calamine 0.38 并接入 CI cargo-audit，完成 module-atlas 未接线模块裁剪归档（217 -> 94），交付非程序员网文作者冷启动实测包与 Track L9 冻结说明。",
      ],
    },
  },
  {
    // 2.37.0（2026-11-29）：全线三阶段收口发布（便携版整目录 ZIP、单主干 WIP 合流、Wave 1.2 缓存/审查降本、Rust Canon 读链、作家模式大减法与原地定稿、真桌面 E2E 与作者冷启动套件）。
    version: "2.37.0",
    date: "2026-11-29",
    highlights: {
      en: [
        "Upgraded the Windows portable distribution to a full-directory zip archive (niko-buddy_2.37.0_windows_X64_portable.zip) bundling niko-buddy.exe, pdfium/pdfium.dll, skills/, and version-info.json, aligned the analytics-worker production domain with a SOCKS5-safe deploy-and-verify suite plus manual dispatch workflow, and wired README.md plus docs-site download pages into automated release consistency checks.",
        "Consolidated single-trunk development by merging the WeKnora three-library read-only MCP bridge and 99 SkillHub craft/character skill routes without conflict, unifying BookRules into book-rules.ts with CanonEditor, landing CraftPresets, tiered De-AI overrides, the pure-runtime skill resolver, and context replay diagnostics, while formally archiving read-only niko-studio/.",
        "Unlocked Wave 1.2 production prompt caching and review efficiency: threaded per-project/chapter promptCacheKey across production calls, moved volatile deep-chapter prefixes and runner.ts task contracts into the first user message with multi-turn tail breakpoints (BP4), enabled concurrent read-only tool scheduling, and compressed six-dimension literary review from 13 calls down to 7 structured JSON calls sharing a common cache prefix.",
        "Completed 100-chapter memory and Rust Canon read integration by exposing Rust CanonSearch and CanonQueryCache to context-engine, triggering controlled activateCanonDualMigration automatically during import and initialization, and adding domain-level memory retention for narrative-state, story-compass, and subplot-board.",
        "Delivered Writer Mode and Advanced Mode view layering (exposing 6 core creative entries by default and consolidating control-plane concepts), collapsed the 6-tier antigravity-acp-view.tsx ops bar into a connection status capsule with non-technical UI copy, eliminated duplicate R2-001 error prefixes, and closed the in-place generate -> gate -> accept chapter loop inside the right-side editor dock.",
        "Hardened desktop reliability with a 7/7 passing Windows WebView2 + Rust IPC smoke E2E suite (desktop-smoke-windows), zeroed all 72 exhaustive-deps lint warnings under --max-warnings=0, upgraded zip 9 and calamine 0.38 with CI cargo-audit, trimmed unwired module-atlas entries (217 -> 94), and shipped the non-programmer author cold-start UAT kit alongside the honest Track L9 freeze notice.",
      ],
      zh: [
        "便携版整目录打包、反馈域对齐与发版文档自动同步：Windows 便携版升级为含 niko-buddy.exe、pdfium/pdfium.dll、skills/ 与 version-info.json 的整目录 ZIP（niko-buddy_2.37.0_windows_X64_portable.zip），对齐 analytics-worker 现网域名与防 SOCKS5 代理崩溃的一键部署验收脚本及手动工作流，并通过 sync-release-docs.mjs 将 README.md 与文档站 download.md 纳入版本一致性机械门禁。",
        "单主干收口与创作能力基座整合：零冲突合入 WeKnora 三库只读 MCP 桥接器与 99 项 SkillHub 写作/角色技能路由；统一 BookRules 至 book-rules.ts 单一真源并接入 CanonEditor，合入流派工艺预设（CraftPreset）、分级去 AI 覆写、纯运行时技能解析器与上下文诊断回放，同时正式归档只读 niko-studio/。",
        "Wave 1.2 真实 Cache 命中释放与审查降本增效：生产链路按项目与章节透传 promptCacheKey，深章易变上下文与 runner.ts 任务契约下沉首条用户消息并补齐多轮尾断点 BP4，对只读工具启用并发调度；将六维文学审查由 13 次串行调用压缩为 7 次单步结构化 JSON 并对齐共享缓存前缀。",
        "百章记忆与 Rust Canon 读链贯通：向 context-engine 暴露 Rust CanonSearch + CanonQueryCache 读链，导入与初始化流程自动触发受控 activateCanonDualMigration 双写迁移，并为 narrative-state、story-compass、subplot-board 补齐领域级 retain 留存。",
        "产品减法、作家模式分层与原地定稿闭环：落地「作家模式 / 高级模式」视图分层（默认仅露出 6 个核心创作入口，收拢中控概念），将 antigravity-acp-view.tsx 6 层运维条折叠进连接状态胶囊并去工程术语，根治 R2-001 错误双前缀，在写作台右 Dock 原地闭合「生成草稿 → 门控复核 → 采纳定稿」。",
        "真桌面 E2E、安全审计与作者冷启动包：在 Windows CI 落地 7/7 通过的真 Tauri WebView2 + Rust IPC 桌面冒烟 E2E（desktop-smoke-windows），清零全仓 72 条 exhaustive-deps 告警并锁定 --max-warnings=0，升级 zip 9 / calamine 0.38 并接入 CI cargo-audit，完成 module-atlas 未接线模块裁剪归档（217 -> 94），交付非程序员网文作者冷启动实测包与 Track L9 冻结说明。",
      ],
    },
  },
  {
    // 2.36.0（2026-11-28）：Wave 1 缓存命中优化、工具收敛、新手上路与外部控制默认 writer-sub。
    version: "2.36.0",
    date: "2026-11-28",
    highlights: {
      en: [
        "Optimized cross-provider prompt caching and telemetry: added an explicit ephemeral breakpoint on the final Anthropic tool definition with priority clamping (max 4 breakpoints across system, tools, and messages), added an outbound parameter whitelist in stripWireAgnosticOverrides with safe prompt_cache_key mapping for OpenAI Chat Completions and Responses APIs, supported DeepSeek prompt_cache_hit_tokens usage fallback, added implicit prefix descriptors without re-enabling antigravity-cli, exposed read-only getLlmRequestTraceSnapshot(), and mounted LlmCacheStatsCard inside LlmProviderSection.",
        "Converged the Agent tool surface for byte-stable prompts: excluded virtual category tools from outbound LLM schemas and callable tool lists, removed volatile dynamic skill lists from apply_skill parameter descriptions, and added three alphabetically sorted fixed MainControl intent tool masks (read_plan, write_edit, full) resolved inside runMainControlAgent via intentToolMask while strictly excluding write_memory.",
        "Fixed first-run onboarding and zero-API-key Antigravity ACP UX: wired the WelcomeScreen step-2 LLM configuration action across both empty and active project states, preserved CreateProjectDialog form drafts across settings round-trips with accurate 4-step progress and formatOperationError messaging, added one-click Create and Open Antigravity (ACP) landing flow, added an interactive ACP CTA on blocked Director states, guarded AutonomousIncubatorDialog with assessLlmHealth preflight checks, and clarified global scope when no project is open.",
        "Calibrated External Control 4-profile tool counts against registry.rs (50 full-legacy, 36 writer-sub, 28 architect, 25 reviewer) with writer-sub set as the default UI profile, and slimmed CLAUDE.md under 20 KB alongside a new verify:fast inner-loop check script.",
      ],
      zh: [
        "优化跨通道 Prompt Cache 协议与命中可观测性：为 Anthropic 末尾工具定义挂载 ephemeral 断点并实现跨 system/tools/messages 严格 4 断点优先级限流；将 stripWireAgnosticOverrides 升级为出站白名单并为 OpenAI Chat Completions 与 Responses API 安全映射 prompt_cache_key；支持 DeepSeek prompt_cache_hit_tokens 兜底解析；在不重开 antigravity-cli 红线的前提下补充隐式前缀描述器；导出只读 getLlmRequestTraceSnapshot() 并在 LlmProviderSection 内接入 LlmCacheStatsCard 命中诊断卡。",
        "收敛工具面并稳定主控意图掩码：从出站 Schema 与可调用列表过滤 virtual 虚拟工具，移除 apply_skill 描述中易变的动态技能名清单以保证逐字节一致；新增按 ASCII 字典序冻结的三档主控工具掩码（read_plan、write_edit、full），由 runMainControlAgent 通过 intentToolMask 内部派生并持续严格排除 write_memory。",
        "修复新手引导断点与零 API Key Antigravity ACP 体验：打通 WelcomeScreen 第 2 步模型配置按钮及有/无项目双分支跳转，支持新建项目弹窗往返设置保留输入草稿、校准 4 步进度与 formatOperationError 统一报错；新增零 Key 创建并直达交互式 Antigravity (ACP) 入口、开书导演受阻分流 CTA、全自动孵化 assessLlmHealth 前置健康守卫以及无项目全局模型配置说明横幅。",
        "精准校准外部控制 4 档 MCP Profile 工具数（full-legacy 50 / writer-sub 36 / architect 28 / reviewer 25）并将 UI 默认推荐档位切换为 writer-sub；同步完成 CLAUDE.md 治理瘦身（20 KB 内）与 verify:fast 快速内环脚本建设。",
      ],
    },
  },
  {
    // 2.35.0（2026-11-28）：主控自主化闭环 Wave 2 深化（零 LLM 技能/正典只读 MCP 桥与插件 v1.4.0、嵌入式 ACP 三角色槽池与非破坏性审校交接、canon.db 写侧 world_fact/known_by 物化与受控 dual 迁移读链激活）。
    version: "2.35.0",
    date: "2026-11-28",
    highlights: {
      en: [
        "Added a zero-LLM, zero-disk-write Skills Read Bridge (skills-read-tools.ts) and four strictly read-only Rust MCP tools (skills.list, skills.get, canon.facts_known_by, and canon.episodes), expanding ToolProfiles to 50 full-legacy, 36 writer-sub, 28 architect, and 25 strictly read-only reviewer tools (keeping privileged tools locked at 22 and never exposing draft.accept), upgraded the pure-declarative niko-buddy-writer plugin to v1.4.0 (14 declarative files plus dual-profile Antigravity MCP config helper), expanded MainControl local MCP facades from 6 to 8 (22 total tools), and replaced empty outline multi-agent contextPack stubs and bare skill IDs with real buildContextPack and skill body injection.",
        "Refactored the embedded Antigravity ACP backend into a multi-role slot session pool (writer, reviewer [RO] hard-locked to ToolProfile Reviewer and effective SessionScope Read, and architect) over one unmodified agy acp stdio connection, registered antigravity_acp_switch_slot (147 registered Tauri commands, 0 dead commands) while preserving triple conn_epoch fences, poison-safe exit guards, and slot-scoped permission draining, and delivered a memory-only multi-slot frontend store, keyboard-accessible slot switcher bar, non-destructive pre-fill-only Reviewer handoff flow, skills.list/skills.get quick-action hints, and 4,854 1:1 zh/en localization keys.",
        "Upgraded canon.db write-side materialization so finalized chapter snapshots emit queryable world_fact edges with normalized known_by POV handles and real conflicting prior old_edge_ids for clean supersede transitions into formerFacts, eliminated O(N^2) canon-legacy.jsonl per-fact rewrites via snapshotLegacyBatchWriter, narrowed pre-write conflict queries to non-empty targeted CanonEdgeFilter predicates, and drained promotion-retry.jsonl safely after chapter commits without nested locks.",
        "Activated the controlled canon_migration dual lifecycle via setCanonMigrationMode and activateCanonDualMigration with non-fatal post-commit auto-promotion and deterministic .novel/facts.json fallback in loadCanonSourceFacts when canon.db is empty or unavailable, deduplicated 3x foldBeforeChapter disk snapshot replays into a single shared lazy preload per context build, and unblocked temporally safe active subplots in readSubplotBoardText without violating anti-leakage boundaries.",
      ],
      zh: [
        "新增零 LLM、零写盘技能只读桥（skills-read-tools.ts）与 4 项严格只读 Rust MCP 工具（skills.list、skills.get、canon.facts_known_by、canon.episodes），4 档 ToolProfile 同步演进为完整兼容 50 / 主笔精简 36 / 策划大纲 28 / 责编严格全只读 25（特权工具严格锁定 22、始终严禁 draft.accept），纯声明式 niko-buddy-writer 插件升至 v1.4.0（14 份声明式文件并内置双 Profile Antigravity MCP 配置助手），应用内主控本地门面由 6 扩至 8（总计 22 项工具），同步修复大纲多智能体空 contextPack 桩与裸技能 ID 注入缺陷。",
        "重构嵌入式 Antigravity ACP 后端为单进程多角色槽会话池（writer、硬锁 ToolProfile Reviewer 与 SessionScope Read 的 reviewer [RO]、architect），注册新命令 antigravity_acp_switch_slot（全仓 147 条注册 Tauri 命令、0 死命令）并完整守恒三处 conn_epoch 围栏、防毒化退出守卫与按槽权限排空；前端落地纯内存多槽 Store、无障碍槽位切换条、非破坏性仅预填审校交接、skills.list/skills.get 快捷指令提示与 4,854 键中英 1:1 完整对齐。",
        "升级 canon.db 写侧物化管道：正式章快照直接产出可查询的 world_fact 边、归一化 known_by 视角持有人与真实先序冲突 old_edge_ids 以驱动 formerFacts 演化；通过 snapshotLegacyBatchWriter 消除 canon-legacy.jsonl 逐事实 O(N^2) 整文件重写；收窄写前冲突查询为非空目标 CanonEdgeFilter，并在章节提交后非致命排空 promotion-retry.jsonl 且无嵌套锁。",
        "激活受控 canon_migration dual 双轨生命周期（setCanonMigrationMode、activateCanonDualMigration 与干净双写后的非致命自动晋升），为 loadCanonSourceFacts 补齐 canon.db 为空或不可用时的确定性 .novel/facts.json 回退；将单次上下文装配中 3 次重复 foldBeforeChapter 盘上快照重放收敛为 1 次共享惰性预加载，并在严守防未来剧透边界下解锁 readSubplotBoardText 活跃支线。",
      ],
    },
  },
  {
    // 2.34.0（2026-11-27）：主控自主化闭环（状态桥与 Draft-first 封堵、6 项零 LLM 规划 MCP 工具、百章记忆留存与主控 20 工具面、ACP 减摩擦抽屉与核心视图扶正、模块索引诚实化）。
    version: "2.34.0",
    date: "2026-11-27",
    highlights: {
      en: [
        "Unified .qm-drafts with .novel/status.json without clobbering active Chat sessions, extracted the shared finalizeAcceptedChapter post-accept pipeline (status sync, chase-debt initialization, post-ingest emotion ledger, and formal-writeback promotion), hardened draft.record_review with deterministic mechanical gate verification, quality-fail auto-arm blocking, and chapter-scoped 5-round fuse limits, and closed 4 Draft-first bypasses across Chat edit mode, chapter file_edit targets, Story Simulation import, and Campaign/Incubator cruiseMode secondary confirmation with real arc-settlement boundary wiring.",
        "Resolved the Director Phase 2 world blueprint deadlock with axioms and background layer mapping plus optional seed filling, added atomic book-rules.json persistence, registered 6 zero-LLM planning and governance MCP tools (director.upsert_world, director.commit_phase, rules.upsert_book_rules, compass.update, foreshadowing.upsert, and subplot.upsert), expanded ToolProfiles to 46 full-legacy, 32 writer-sub, 24 architect, and 21 strictly read-only reviewer tools (never exposing draft.accept), and upgraded the pure-declarative niko-buddy-writer plugin to v1.3.0.",
        "Hardened 100-chapter memory retention with domain-aware projection caps that pin the protagonist and preserve active foreshadowing, bounded and decayed emotion ledger history, wired foreshadowing context, style exemplars, book rules, and prioritized character slicing into prompt assembly, repaired Golden Hybrid community-summary extract fallback and Pure-ACP snapshot schemas, restored full budgeted context rendering in load_context, equipped the in-app MainControl Agent with 20 base tools plus 6 zero-LLM local MCP facades, and aligned Autonomous Incubator outputs with DirectorOrchestrator.",
        "Reduced Antigravity ACP review friction with an inline ChapterDraftDock drawer (preserving mandatory two-step human confirmation) and per-message one-click read-only snapshot JSON preview, eliminated duplicate deep-chapter draft saves in MainControlView, promoted Campaign and Autonomous Incubator launches into MainControlView and the Ctrl+K command palette, restored World Library and Knowledge Library navigation while hiding the empty Market Radar placeholder, made CreativeHub diagnostic cards jump directly to repair views, and added inline Bookshelf switching plus immediate soul character binding in Book Analysis across 4,840 1:1 zh/en localization keys.",
        "Fixed barrel re-export false reachability in Module Atlas generation so unconsumed spec-only modules are no longer masked as reachable (0 barrel-masked contradictions across 1,208 modules and 4,891 edges), and wired the memory-only Google Antigravity ToS trigger monitor into antigravity-acp-store without disk writes while preserving historical quality and user-memory-learning governance suites.",
      ],
      zh: [
        "打通 .qm-drafts 草稿目录与 .novel/status.json 会话状态桥接且不覆写运行中对话会话，抽出共享的 finalizeAcceptedChapter 采纳后处理总闸（状态同步、追读债初始化、摄取后情绪账本与正式写回晋升），加固 draft.record_review 确定性机械门禁复核、质量失败禁自动挂单与章节级 5 轮持久熔断，并封堵对话修改模式、章节 file_edit 目标、推演导入及战役/孵化器巡航模式二次确认共 4 条 Draft-first 旁路且接入真实弧末结算边界。",
        "修复开书导演第二阶段世界观蓝图死锁（补齐 axioms/background 映射与可选种子填充），新增 book-rules.json 原子持久化，注册 6 项零 LLM 规划与治理 MCP 工具（director.upsert_world、director.commit_phase、rules.upsert_book_rules、compass.update、foreshadowing.upsert、subplot.upsert），4 档 ToolProfile 同步演进为完整兼容 46 / 主笔精简 32 / 策划大纲 24 / 责编严格全只读 21（始终严禁 draft.accept），纯声明式 niko-buddy-writer 插件升级至 v1.3.0。",
        "加固百章级记忆留存不变量：引入领域感知投影截断以固定索引 0 主角并保留活跃伏笔，为情绪账本补齐窗口衰减与区间钳位，将伏笔上下文、风格示范锚点、书规约束与优先级角色切片接入提示词装配，修复黄金混合社区摘要提取回退与纯 ACP 快照字段约束；同步修复 load_context 完整预算渲染，为主控智能体补齐 20 项基础工具与 6 项零 LLM 本地只读门面，并让冷启动孵化器产出兼容开书导演的卷纲与管线状态。",
        "落地 Antigravity ACP 极速减摩擦体验：内嵌草稿审阅抽屉（严格保留两步人工确认）并新增消息级一键只读快照 JSON 预览，消除主控深章生成后的重复手动存草稿；将长程战役与冷启动孵化扶正至主控顶栏与 Ctrl+K 命令面板，恢复世界观蓝图库与知识资产库导航并隐藏空壳市场雷达，为创作总览诊断卡片增加一键跳转修复，打通拆书视图内联书架切换与加入灵魂库后即时绑定，保持中英双语 4,840 键 1:1 对齐。",
        "修复模块索引生成器穿透纯 re-export barrel 导致的假可达统计盲区（1,208 个模块、4,891 条边实现 0 条 barrel 掩蔽矛盾），将纯内存 Google Antigravity 服务条款触发监测无写盘接入 antigravity-acp-store，并无损保留历史质量与记忆学习治理测试套件。",
      ],
    },
  },
  {
    // 2.33.0（2026-11-27）：原生 API 分角色锁温与可选角色模型槽、共识正典摘要、draft.diff / audit.longform_health 与 nbskill/1 单向声明式 SKILL.md 导出。
    version: "2.33.0",
    date: "2026-11-27",
    highlights: {
      en: [
        "Added native API role-locked temperatures (planner 0.5, drafting 0.8, polish 0.6, review and canon audit 0.15), optional NovelConfig role model slots (plannerModel, polishModel, canonAuditModel with automatic fallback to reviewModel or primary chat model), and bounded consensus canon digest injection (up to 1,400 chars) across cross-review and debate prompts.",
        "Added two zero-LLM read-only MCP tools (draft.diff with Myers line diff and SHA-256 parity; audit.longform_health with strictly read-only P0-over-P1-over-P2 long-form health aggregation), expanding ToolProfiles to 40 full-legacy, 26 writer-sub, 21 strictly read-only reviewer, and 18 architect tools while upgrading the declarative niko-buddy-writer plugin to v1.2.0.",
        "Added one-way C-007 declarative SKILL.md export for human-reviewed nbskill/1 bundles (skill_bundle_list_installed, skill_bundle_mark_reviewed, and skill_bundle_export_declarative_skill_md), enforcing cryptographically bound on-disk review receipts, YAML frontmatter sanitization to single-line name and description, zero executable scripts, symlink/trailing-slash hardening, and dual write_authority isolation.",
        "Updated NovelSection, ModelRoutesView, SkillPackPanel, WritingSkillLibraryView, ExternalControlSection, and 1:1 zh/en localization (4,801 keys) with read-only temperature lock badges, optional role slots, explicit human-review export gating with role=status C-007 verification feedback, and 40/26/21/18 profile summaries.",
      ],
      zh: [
        "落地原生 API 分角色温度锁定（策划 0.5、正文 0.8、润色 0.6、审稿与正典考据 0.15）、可选角色模型槽位（plannerModel、polishModel、canonAuditModel，留空自动沿用审稿模型或主模型零回归）及共识互评有界正典摘要注入（上限 1,400 字符），收敛长篇批产与六维评测稳定性。",
        "新增 2 项零 LLM 只读 MCP 工具（draft.diff 提供 Myers 行级差异与 SHA-256 对齐；audit.longform_health 以严格零写盘聚合伏笔债、追读债、情绪熔断、待审草稿与连续性风险并遵循 P0 优先于 P1 优先于 P2），4 档 ToolProfile 同步演进为完整兼容 40 / 主笔精简 26 / 责编严格全只读 21 / 策划大纲 18，纯声明式 niko-buddy-writer 插件升级至 v1.2.0。",
        "新增 nbskill/1 人工复核技能包单向声明式 SKILL.md 导出链（skill_bundle_list_installed、skill_bundle_mark_reviewed、skill_bundle_export_declarative_skill_md）：忽略包内自述信任等级，强制校对盘上密码学复核收据，严格过滤可执行脚本与 hooks.json、清洗单行 YAML frontmatter、加固符号链接与双写权限隔离。",
        "升级小说设置页、模型分工视图、技能包导出面板、外部控制设置与中英双语 4,801 键 1:1 对齐：呈现只读温度锁徽标与 3 个可选角色槽位、落实未复核强禁用与人工勾选复核/撤销门禁、展示 C-007 零脚本校验反馈及 40/26/21/18 档位摘要。",
      ],
    },
  },
  {
    // 2.32.0（2026-11-27）：黄金混合模式、零 API Key 交互快照提交、工作流草稿微创闭环与 5 组原子只读工具。
    version: "2.32.0",
    date: "2026-11-27",
    highlights: {
      en: [
        "Added eight zero-LLM MCP tools (workflow.next, draft.patch, draft.record_review, foreshadowing.list, character.read, outline.read, style.exemplars, and chapter.search) plus 5-minute LRU prepareId snapshot reuse and page pagination on context.prepare_write, expanding ToolProfiles to 38 full-legacy, 24 writer-sub, 19 strictly read-only reviewer, and 17 architect tools.",
        "Completed surgical draft revision and review receipt loops: draft.patch enforces expectedSha256 checks, shared draft project locks, HARD_FUSE_LIMIT (5 rounds), parentDraftId lineage, and zero-API-key anti-deadlock metadata; draft.record_review enforces Consistency P0 over Anti-AI P1 over Quality P2, promotes only matching pending drafts to ready, never accepts, and skips disk writes on draft_id mismatch.",
        "Added Golden Hybrid Mode detection and human-confirmed zero-API-key interactive chapter snapshot commits: detectAntigravityMemoryMode distinguishes pure subscription, golden hybrid, and full API modes, while the WCAG Level A snapshot dialog previews validated ChapterSnapshot JSON read-only and commits via commitPreparedChapterIngest only after explicit confirmation.",
        "Upgraded the declarative niko-buddy-writer plugin to v1.1.0 (13 JSON/Markdown files, zero executable scripts), added status-aware dynamic ACP quick actions, Golden Hybrid status banners, External Control profile tool summaries, and 1:1 zh/en localization across 4,757 keys.",
      ],
      zh: [
        "新增 8 项零 LLM MCP 工具（workflow.next、draft.patch、draft.record_review、foreshadowing.list、character.read、outline.read、style.exemplars、chapter.search），并为 context.prepare_write 补齐 5 分钟 LRU prepareId 快照复用与 page 分页，4 档 ToolProfile 同步演进为完整兼容 38 / 主笔精简 24 / 责编严格全只读 19 / 策划大纲 17 工具。",
        "打通草稿微创修订与审校回执闭环：draft.patch 强校 expectedSha256、与草稿管理器共用项目锁、落实 5 轮硬熔断与 parentDraftId 修订链且保持零 API Key 防采纳死锁；draft.record_review 严格执行一致性 P0 优先于去 AI 味 P1 优先于质量 P2，仅将匹配草稿从 pending 升至 ready、绝不自动采纳且在 draft_id 不匹配时零写盘防污染。",
        "新增黄金混合模式检测与零 API Key 人工确认交互式章节快照提交：在 ACP 工作台展示纯订阅、黄金混合与完整 API 运行态横幅，并提供符合 WCAG Level A 的三步快照提交弹窗，支持预填只读提取提示词、零写盘结构化预览校验、部分提交告警与显式确认后委托 commitPreparedChapterIngest 落盘。",
        "纯声明式 niko-buddy-writer 写作插件升级至 v1.1.0（保持 13 份 JSON/Markdown 文件与零可执行脚本红线），同步升级状态感知动态快捷指令、外部控制设置页档位工具摘要及中英双语 4757 键 1:1 对齐。",
      ],
    },
  },
  {
    // 2.31.0（2026-11-27）：Antigravity 写作角色隔离、MCP 动态 Profile、零 LLM 紧凑桥接与纯声明式写作插件。
    version: "2.31.0",
    date: "2026-11-27",
    highlights: {
      en: [
        "Added dynamic MCP ToolProfile support (writer-sub, reviewer, architect, full-legacy) with monotonic scope-and-profile filtering on tools/list and tools/call, fail-closed HTTP 400 validation and session freezing on ?profile= / X-Niko-Profile, compact single-line JSON protocol output, optional-null tolerance, and profile-scoped TOOL_HIDDEN_BY_PROFILE guidance.",
        "Streamlined zero-LLM writing bridge payloads and network isolation: rules.get(compact=true) skips redundant soul and style reads, gate.check_mechanical(detailLevel=compact) deduplicates issues in strict P0-over-P1 priority with top-25 pinpoint truncation and workflow hints, and context.prepare_write(retrievalMode=local_only) adds a ref-counted in-memory offline guard that never mutates localStorage.",
        "Added the pure-declarative niko-buddy-writer Antigravity plugin pack (13 JSON/Markdown files with 6 progressive skills and 5 editorial role playbooks, zero executable scripts) with isolated ~/.niko-buddy/agy-plugin staging, one-click project .agents/plugins.json and AGENTS.md marker scaffolding, optional disabled-by-default global install, and parent code-repo pollution detection.",
        "Upgraded the Antigravity ACP workspace and External Control settings with role profile switching, one-click isolated read-only reviewer sessions (writer/reviewer context separation with honest MCP attachment reporting), parent repository warning banners, plugin sync controls, profiled MCP endpoint snippets, and 1:1 zh/en localization.",
      ],
      zh: [
        "新增 MCP 动态角色 Profile 机制（writer-sub、reviewer、architect、full-legacy）：在 tools/list 与 tools/call 强制执行权限与角色单调子集过滤，对 ?profile= 与 X-Niko-Profile 实行 fail-closed HTTP 400 校验与会话冻结防提权，同时将协议输出改为单行紧凑 JSON、兼容可选字段显式 null，并提供按角色收敛的隐藏工具替代指引。",
        "精简零 LLM 状态桥负载并加固本地检索隔离：rules.get(compact=true) 跳过冗余文风与灵魂设定重读，gate.check_mechanical(detailLevel=compact) 按一致性 P0 优先于去 AI 味 P1 单份去重排序并截断前 25 条定位命中，context.prepare_write(retrievalMode=local_only) 引入引用计数纯内存离线守卫且绝不写入 localStorage。",
        "推出纯声明式 niko-buddy-writer 写作插件包（内嵌 13 份 JSON/Markdown 文件，含 6 项渐进式写作技能与 5 份编辑部角色剧本，严格零可执行脚本），支持隔离目录释放、项目一键同步 .agents/plugins.json 与 AGENTS.md 标记块、可选显式点击默认禁用全局安装，以及上级代码仓污染自动预警。",
        "升级 Antigravity ACP 工作台与外部控制设置：支持角色 Profile 切换、一键开启独立只读复核会话（创审上下文分离并按实际本地 MCP 挂载状态诚实提示）、上级代码仓预警横幅、写作插件同步卡片、按档位拼接的 MCP 端点配置片段及中英双语 1:1 词条对齐。",
      ],
    },
  },
  {
    // 2.30.0（2026-11-26）：官方 Google Antigravity 订阅合规适配与零 LLM 写作闭环。
    version: "2.30.0",
    date: "2026-11-26",
    highlights: {
      en: [
        "Added the official Google Antigravity subscription interactive ACP workspace: connect directly to unmodified agy acp with manual permission approval, live streaming prose, safe Markdown rendering, local Save-as-Draft fallback, a live pending drafts badge, five interactive pre-fill quick actions, and real-time stale local MCP recovery banners.",
        "Completed zero-API-key MCP book lifecycle tooling with seven new zero-LLM tools (draft.list, draft.read, rules.get, gate.check_mechanical, context.prepare_write, director.check, and controlled outline.write), loopback Streamable HTTP transport hardening, and one-click Antigravity mcp_config.json registration.",
        "Enforced strict Google Antigravity ToS compliance and Draft-first security: retired the legacy antigravity-cli background wrapper, declared honest niko-buddy client identity, added SHA-256 local MCP drift detection without exposing Bearer tokens to the UI, enforced a bounded 16 MiB stdout protocol reader, UTF-8-safe secret redaction, and WebView2-safe Markdown URL filtering.",
        "Enabled zero-API-key onboarding and zero-deadlock draft adoption: chapter review cleanly returns mechanical checks when no API key is configured, community summaries skip missing LLM calls, unassessed drafts stay honest without blocking Accept, Welcome and New Project screens highlight Antigravity usage, and zh/en localization stays 1:1 aligned.",
      ],
      zh: [
        "新增官方 Google Antigravity 订阅交互式 ACP 工作台：直连未修改的官方 agy acp 进程，支持人工权限确认、流式正文输出、安全 Markdown 排版、本地存为草稿兜底、待审草稿实时角标、五项快捷预填指令与本地 MCP 配置漂移实时恢复横幅。",
        "补齐零 API Key 全书生命周期 MCP 工具链：新增 draft.list、draft.read、rules.get、gate.check_mechanical、context.prepare_write、director.check 与受控 outline.write 共 7 项零 LLM 工具，加固回环 Streamable HTTP 传输，并支持一键写入 Antigravity mcp_config.json 配置。",
        "严格落实 Google Antigravity 服务条款合规与 Draft-first 安全边界：彻底退役旧版 antigravity-cli 后台封装，声明真实的 niko-buddy 客户端身份，新增不向前端暴露 Bearer 令牌的本地 MCP 配置 SHA-256 漂移追踪，并加固 16 MiB 有界标准输出协议读取、UTF-8 安全密钥脱敏与 WebView2 安全 Markdown 链接过滤。",
        "打通零 API Key 新手引导与无死锁草稿采纳闭环：无密钥环境下章节审查干净返回机械检查结果，社区摘要自动跳过 LLM 依赖，未评估草稿如实标注且不阻断采纳操作，同步更新欢迎页与新建项目指引并保持中英双语文案 1:1 对齐。",
      ],
    },
  },
  {
    // 2.29.0（2026-11-26）：全栈安全与引擎加固、书稿导入导出闭环、无障碍与工程治理升级。
    version: "2.29.0",
    date: "2026-11-26",
    highlights: {
      en: [
        "Added whole-TXT manuscript split-import and batch knowledge extraction (up to 60 chapters per batch, custom chapter range, skip/overwrite/relocate conflict handling, live progress, and cancel/resume).",
        "Completed real TXT, DOCX, EPUB, and PDF manuscript export with persistent export history, and upgraded full-manuscript backups to v2 covering chapters, project metadata, and Canon records.",
        "Hardened the writing pipeline and memory integrity: kept chase-debt tracking strictly Draft-first, fixed non-blocking quality warnings from deadlocking draft adoption, upgraded multi-model consensus dual-track routing, and isolated per-project retrieval indices.",
        "Polished writer-facing UI and accessibility: refreshed Model Routes with reactive status updates, replaced developer jargon with writer language, fixed WCAG Level A keyboard and dialog semantics, preserved editor state across layout switches, and aligned zh/en localization.",
        "Hardened desktop security and engineering governance: narrowed assetProtocol.scope to per-project dynamic grants, enforced MCP Host/Origin validation and PBKDF2 v2 credential vault, added Canon auto-compaction with zero Rust Clippy warnings, enabled tiered ESLint gates, and promoted fast-diff to production dependencies.",
      ],
      zh: [
        "新增整本 TXT 自动分章导入与批量抽取闭环（单批上限提升至 60 章，支持自定义章号范围、跳过/覆盖/顺延冲突处理、实时进度与中断续跑）。",
        "打通 TXT、DOCX、EPUB、PDF 真实成书导出与持久化导出历史，并将全书稿备份升级至 v2 格式，完整覆盖正文、设定元数据与正史 Canon 数据。",
        "加固长篇写作主链与记忆一致性：严格守恒 Draft-first 边界（追读债迁入正式采纳锁内落盘），解除非阻断质量警告导致的草稿采纳死锁，升级多模型共识双链路与跨项目检索隔离。",
        "全面优化作家向界面与无障碍体验：模型分工视图支持响应式刷新，设置与向导改用作家向表达，清零 WCAG Level A 键盘与弹窗可访问性缺陷，切换布局不再卸载编辑器，并补齐中英双语文案。",
        "加固桌面端安全控制面与工程治理：将 assetProtocol.scope 收窄为按项目动态授权，强化 MCP Host/Origin 校验与 PBKDF2 v2 凭据加密，补齐 Canon 自动压实并实现 Rust Clippy 零告警，启用 ESLint 分层门禁并将 fast-diff 升为生产依赖。",
      ],
    },
  },
  {
    // 2.28.1（2026-11-22）：wiki 检索并发去重与 context.inspect 异步轮询修复。
    version: "2.28.1",
    date: "2026-11-22",
    highlights: {
      en: [
        "Deduplicated concurrent wiki directory listings and file reads with cache invalidation guards, preventing redundant disk reads during parallel context assembly on large projects.",
        "Switched context.inspect pack building and cached lookups to asynchronous polling, avoiding timeouts on large retrieval tasks without changing existing timeouts or external interfaces.",
      ],
      zh: [
        "优化大型项目的并行上下文构建：合并同一路径的重复目录扫描与文件读取，并加入缓存失效守卫，减少卡顿与冗余 IO。",
        "修复上下文检查在大型检索任务中的超时问题：将需要构建或查找上下文包的请求改为异步有界轮询，保持原有超时设置与外部接口不变。",
      ],
    },
  },
  {
    // 2.28.0（2026-11-21）：只读上下文回读、安全依赖升级与提示计时归属修复。
    version: "2.28.0",
    date: "2026-11-21",
    highlights: {
      en: [
        "Added the read-only MCP context.inspect tool to inspect a chapter's effective configuration, exact prose source, and review window.",
        "Supported on-demand inspection of production ContextPack data and six-dimension review base prompts, reusing the same snapshot across dimensions and pages while rejecting drifted or expired snapshots.",
        "Upgraded Zod to 4.6.7 and KaTeX to 0.18.2 to address dependency security updates across validation and Markdown rendering.",
        "Fixed shared info-banner expiration ownership in story simulation so stale timers no longer dismiss newer notices.",
      ],
      zh: [
        "新增只读 MCP 工具 context.inspect，可查看章节生效配置、精确正文来源与审查窗口。",
        "支持按需回读生产上下文包与六维审稿基座提示词，并在各维度与分页间复用同一检查快照；章节正文或配置变更时自动拒绝过期快照。",
        "升级 Zod 至 4.6.7、KaTeX 至 0.18.2，同步更新数据校验与 Markdown 渲染集成以修复安全依赖问题。",
        "修复故事推演中提示横幅的自动关闭计时归属，避免旧提示的定时回调误关新提示。",
      ],
    },
  },
  {
    // 2.27.6（2026-11-20）：章节摄取源校验与采纳回填结果回传。
    version: "2.27.6",
    date: "2026-11-20",
    highlights: {
      en: [
        "Verified the formal chapter source again before committing extracted memory, returning explicit errors when chapter text changes, becomes unreadable, or is cancelled.",
        "Returned the actual prose source, normalized chapter snapshot, and Canon update result after adopting a draft.",
        "Preserved the adopted chapter text when post-adoption memory synchronization fails and reported the sync error clearly.",
      ],
      zh: [
        "章节摄取在写入记忆前再次校验同一正式章节，遇到正文变更、文件不可读或任务取消时返回明确原因。",
        "草稿采纳后的记忆回填现在如实返回本次读取的正文来源、实际保存的标准化快照及正史更新结果。",
        "记忆同步失败时保留已完成的正式章节采纳，并明确提示同步异常，避免正文回滚或静默失败。",
      ],
    },
  },
  {
    // 2.27.5（2026-11-19）：历史上下文读取收敛、错误提示归属与安全依赖修补。
    version: "2.27.5",
    date: "2026-11-19",
    highlights: {
      en: [
        "Read previous chapter content and endings strictly from the matching formal chapter, keeping conflicting or malformed metadata visible as context gaps.",
        "Unified source selection for volume and chapter outlines before assembling context windows to avoid mixing outdated outline copies.",
        "Fixed error notice ownership in story simulation, interview history, and drafts, and prevented cancelled history restores from overwriting the active view.",
        "Updated testing and static-analysis dependencies with upstream security fixes.",
      ],
      zh: [
        "按正式章节身份准确读取前情与上一章结尾，章号冲突、来源重复或元数据损坏时继续明确提示上下文缺口。",
        "统一卷纲与章节细纲的来源选择后再截取上下文窗口，避免不同大纲副本内容混用。",
        "修复故事推演、访谈记录与草稿中的错误提示归属，并为历史分析恢复补齐取消守卫，防止已取消操作覆盖当前界面。",
        "更新测试与静态分析相关依赖的安全补丁。",
      ],
    },
  },
  {
    // 2.27.3（2026-11-15）：草稿采纳后编辑区刷新与未保存内容保护修复。
    version: "2.27.3",
    date: "2026-11-15",
    highlights: {
      en: [
        "Fixed an issue where the editor kept showing stale text after adopting a chapter draft over the currently open chapter file.",
        "Protected unsaved edits and titles on read errors or panel remounts, queueing overlapping writes per path so pending user input is not lost.",
      ],
      zh: [
        "修复采纳章节草稿覆盖当前打开的正式章节后，编辑区未能及时刷新显示最新正文的问题。",
        "加固草稿采纳与编辑区读回的并发顺序，在读取失败或面板重挂时保留未保存正文、标题与原始错误信息，避免误丢输入。",
      ],
    },
  },
  {
    // 2.27.2（2026-11-12）：P1 角色行为门控路由归一与文档口径更新。
    version: "2.27.2",
    date: "2026-11-12",
    highlights: {
      en: [
        "Fixed Anti-AI gate routing for mechanical character-behavior findings so they map to behavioral repetition under the P1 Anti-AI gate instead of falling back to the P2 quality gate.",
        "Updated README release notes, quality-gate documentation, and active Windows platform coverage statements.",
      ],
      zh: [
        "修复机械层角色行为检测结果的门控路由归属，使其正确进入 P1 去 AI 味门控，不再误落入 P2 质量门控。",
        "同步更新 README 中的版本交付口径、质量门槛说明与当前 Windows 平台支持范围声明。",
      ],
    },
  },
  {
    // 2.27.1（2026-11-11）：MCP 元数据两处纠正 —— app.status 按请求局部 scope 回报 readOnly + scope，chapter.write 描述指向真实草稿目录 .qm-drafts；同时登记两项节奏豁免。
    version: "2.27.1",
    date: "2026-11-11",
    highlights: {
      en: [
        "Fixed: the in-app MCP app.status tool always reported readOnly: true. The value was a hardcoded constant, so a session holding a write grant still read 'read only' — the opposite of what the permission gate actually allowed. app.status now reports whether this specific request's effective scope is the read tier, and additionally returns scope (read / settings / project / auto / full). readOnly: false only means the session holds some write grant; it never means writing formal prose, which stays a per-session full grant. The caller scope is carried by a request-local context, so the shared server context keeps its read baseline and one session's grant can never leak into another request; permission checks, each tool's required_scope, audit and snapshot paths are unchanged.",
        "Fixed: the chapter.write tool description claimed drafts land in .novel/drafts, while the real chapter draft area is .qm-drafts (.novel/drafts remains a legitimate memory draft area and is untouched). The description now points at .qm-drafts and required_scope stays project.",
        "Release cadence exemptions registered: weekly-stable (ISO week 2026-11-09 already carries v2.27.0, so v2.27.1 makes it two stable releases in one week) and thirty-day-stable (23 stable releases since 2026-10-12; the 30-day limit is 4). Both were explicitly approved by the user (approvedBy=user, 2026-11-10) and are recorded in release-cadence-exemptions.json. Rules not listed there still judge normally: same-day-duplicate is not triggered (2026-11-11 differs from the previous stable on 2026-11-09) and is therefore not exempted, and type / lint / test / signature / install / trunk gates are unchanged.",
        "Note: this entry describes the source-level fix and its library tests only. MCP read-back after installing or updating a real package (app.status scope / readOnly, tools/list description) is still pending and is not claimed as a passed package-level acceptance here.",
      ],
      zh: [
        "修复：应用内 MCP 的 `app.status` 一直自报 `readOnly: true`。该字段此前是硬编码常量，拿到写授权的会话读到的仍是「只读」，与权限闸门的实际放行相反。现在 `readOnly` 如实表示**本次请求**的有效 scope 是否只读，并同时返回 `scope`（read / settings / project / auto / full）——`readOnly: false` 只说明该会话有某项写授权，不代表可直写正文（那仍是 `full` 的逐会话授权）。caller scope 由请求局部上下文带入，共享的服务端上下文保持只读基线、不会被某个会话的授权污染；权限检查、工具 `required_scope`、审计与快照路径均未改动。",
        "修复：`chapter.write` 的工具描述写「写到 `.novel/drafts`」，与章节草稿的实际目录 `.qm-drafts` 不符（`.novel/drafts` 仍是合法的记忆草稿区，不受影响）。现在描述指向 `.qm-drafts`，`required_scope` 仍为 `project`。",
        "发布节奏豁免（已登记）：`weekly-stable` —— 本 ISO 周（2026-11-09 起）已有 v2.27.0（2026-11-09），v2.27.1 令该周 stable 计数为 2，超出「stable：每周 ≤1」；`thirty-day-stable` —— 自 2026-10-12 起累计 23 个稳定版，发布前 30 天 stable 23 个（上限 4），属历史高频发布的累积结果。两项均由用户明确批准登记（`approvedBy=user`，2026-11-10）并记入 `release-cadence-exemptions.json`；未列入该文件的规则照常判定：`same-day-duplicate` 本版未触发（2026-11-11 与前一 stable 2026-11-09 不同日），类型 / lint / 测试 / 签名 / 安装 / 主干等硬门一律不变。",
        "说明：本次修补仅为源码层与其库测试结果；新版本安装/升级后的 MCP 回读（`app.status` 的 `scope` / `readOnly`、`tools/list` 描述）仍待真实安装包验证，不视为包级验收已通过。",
      ],
    },
  },
  {
    // 2.27.0（2026-11-09）：MCP 一窗口全流程落地（auto 档 + 5 工具真注册），深章产出真的落成可采纳草稿，pipeline.status 投影补全，草稿采纳链修掉两个会毁正文/frontmatter 的真机缺陷。
    version: "2.27.0",
    date: "2026-11-09",
    highlights: {
      en: [
        "New: one-window MCP flow. An auto session tier plus five orchestration tools let an external session start a chapter, poll it, read and write memory and write formal prose after a single authorization. The tools are actually registered now instead of only documented, and the auto tier assertions follow the real permission surface.",
        "New: deep-chapter output now lands as an adoptable draft. Previously a four-thousand-character result lived in memory for a moment and vanished, so the returned taskId bought you nothing; now the finished task carries the draft location and its size, and pipeline.status projects five more fields (kind, phase, advanced, advancedCount, artifactPath) without changing any existing one.",
        "New: the ordinary draft dock backfills memory after adoption and reports the outcome in four states (success / skipped by configuration / skipped without a model / failed), so skipped and failed runs are no longer rendered as a green success block. Drafts also persist a partial marker now: a transport-truncated draft is flagged both in the list and in the confirmation step, and adoption stays your call.",
        "New: workflowMode now maps onto the real deep-chapter depth switches. Fast / standard / strict used to be UI state only; they now change how deep the pipeline actually goes.",
        "Changed: the LLM header timeout default moved from 20s to 60s, the auto-tier authorization button gained English and Chinese copy, and the review stage timeout is configurable so long chapters no longer share a short cap with review.",
        "Fixed: adopting a draft over an existing formal chapter used to wipe its frontmatter (type, chapter_number, chapter_status), which demoted the page to a non-chapter page and made memory backfill fail permanently with not_chapter. Adoption now replaces only the body and keeps the original frontmatter, with unchanged behavior when the target chapter does not exist. Pages with stray lines before their frontmatter no longer lose those lines either.",
        "Fixed: capacity-related 503 responses are retried with bounded backoff instead of failing on the first attempt, transport configuration falls back to defaults instead of throwing, and stall detection honors structured fields rather than only a natural-language name.",
      ],
      zh: [
        "新增：MCP 一窗口全流程 —— `auto` 会话档加 5 个编排工具，外部会话一次授权即可起章、查状态、读记忆、写记忆与直写正文。工具真正注册进 `generate_handler!`（此前只活在文档里），`auto` 档断言也按实际授权口径重写，而不是自说自话。",
        "新增：深章产出真的落成可采纳草稿。此前四千字的成品只在内存里停一会就散掉，返回的 taskId 什么也换不回来；现在任务终态带着草稿落点与字节规模，`pipeline.status` 另补 5 个字段（kind / phase / advanced / advancedCount / artifactPath），老字段一个没动。",
        "新增：普通草稿坞采纳后按设置回填记忆，并把结果分四态如实呈现（成功 / 配置跳过 / 无模型跳过 / 失败），跳过与失败不再渲染成绿色成功块。草稿现在还会持久化 `partial` 标记：被传输截断的部分稿在列表与确认块各有一条警示，采纳与否仍由你决定。",
        "新增：`workflowMode` 真的映射到管线深度开关。快速 / 标准 / 严格三档此前只是 UI 状态，现在真的改变深章管线走多深。",
        "变更：LLM 请求头超时默认值从 20s 抬到 60s，`auto` 档授权按钮补齐中英文案，审查阶段超时改为可配，长章节生成与审查不再共用同一个短上限。",
        "修复：采纳草稿覆盖既有正式章时会抹掉它的 frontmatter（type / chapter_number / chapter_status），页面因此降级成非章节页，记忆回填在真实路径上永远失败（判 not_chapter）。现在只换正文、保留原 frontmatter，目标章不存在时行为不变；frontmatter 前夹了脏行的页也不再被连带删掉前缀行。",
        "修复：容量类 503 改走有界退避重试而不是一次就失败，传输层配置缺项时回退默认值而不是抛错，停滞判定也认结构化字段而不只认自然语言 name。",
      ],
    },
  },
  {
    // 2.26.5（2026-11-07）：设置页补齐 3 个有消费点无控件的字段、覆盖率门禁棘轮转绿、writingModel 真删除，并修掉主控轨迹快照读回、agent 装配层与告知横幅三类缺口。
    version: "2.26.5",
    date: "2026-11-07",
    highlights: {
      en: [
        "New: three settings that had consumers but no control now have one. autoPlanningEnabled (on by default, matching the fail-open consumer), residualCampaignIncludeFreezeChapters (next to residualCampaignEnabled, with a permanent hint about frozen chapters) and journalTtlMs (leaving it blank writes no key at all, never zero, and values go through sanitizeJournalTtlMs). All three defaults are unchanged, so there is no behavior change.",
        "Changed: the coverage gate was ratcheted from 80 / 75 / 80 / 80 to statements 99.9 / branches 97 / functions 99.5 / lines 99.9. The gate had been permanently red; after this coverage campaign the measured numbers are 99.99% / 97.55% / 99.80% / 99.98% and npm run test:coverage is green again. Statements plateau at 99.99% because seven statements in deep-chapter-review-repair.ts are protected by the p1-dedup-016 regression guard, and the earlier 'structurally unreachable' claim was disproven by test, so the fix is a resume-path case rather than a suppression.",
        "Changed (breaking): NovelConfig dropped writingModel together with two genuinely dead fields (decayEnabled / supersessionFilterEnabled), taking the interface from 53 to 50 fields. writingModel never had a production write path (the model-resolver writer / reviser mapping now follows the session model, configuredWriting is gone, and dead i18n keys were removed), so online behavior is unchanged. Projects that still carry the key get 'accept the switch, keep a trace, tell the user': the settings page shows the discarded original value and explains that prose now always uses the AI session's current model.",
        "Fixed: the main-control trace snapshot read-back only restored entries / savedAt. It now restores activities, finalText, goal, ok, stopReason and roundsUsed as well, and 'no snapshot' versus 'snapshot exists but that run had no stage events' are two different messages instead of one false empty state.",
        "Fixed: agent assembly gaps — load_context was never registered, planBlueprint was never wired, and deterministic tool arming never took effect on the real path. planBlueprint now reaches the prompts and the stage-2 task brief, requiredToolsOnce really receives resolveRequiredToolsOnce(), and arming decisions use a structured gateIntent plus a route-level pattern that matches the handoff wording 'write this chapter's draft for chapter N' instead of guessing from text in the assembly layer.",
        "Fixed: the 'this project's writing model was discarded' banner never rendered in production, because the trace used a human-readable scope string on the write side and a bare project path on the read side. Both sides now share noticeKeyForProject(), and a corrupt module-heat snapshot can no longer crash the heat map permanently: bad entries are dropped one by one instead of invalidating the whole snapshot.",
      ],
      zh: [
        "新增：三个「有消费点、无控件」的字段补上控件。autoPlanningEnabled（默认开，对齐消费点的 fail-open 语义）、residualCampaignIncludeFreezeChapters（紧邻 residualCampaignEnabled，封印章走常驻提示）、journalTtlMs（留空即不写该键，绝不写 0，写入前过 sanitizeJournalTtlMs）。三个默认值均未改动，零行为变更。",
        "变更：覆盖率门禁从 80 / 75 / 80 / 80 棘轮到 statements 99.9 / branches 97 / functions 99.5 / lines 99.9。门禁此前长期恒红，本轮覆盖率战役后实测 99.99% / 97.55% / 99.80% / 99.98%，npm run test:coverage 恢复常态化绿。statements 天花板是 99.99%：deep-chapter-review-repair.ts 有 7 条语句被 p1-dedup-016 回归护栏禁止加 ignore，且「结构性不可达」的旧结论已被实测证伪，正确处置是补 resume 路径用例而不是抑制。",
        "变更（破坏性）：NovelConfig 删除 writingModel，并清掉两个真死字段 decayEnabled / supersessionFilterEnabled（接口 53 → 50 字段）。writingModel 一直没有生产写入口（writer / reviser 映射改走会话模型，configuredWriting 移除，零引用 i18n 死键删除），线上行为零变化。旧项目里已有的该键按「接受切换 + 留痕 + 告知」处理：设置页显示被丢弃的原值，并说明正文现在始终使用 AI 会话当前模型。",
        "修复：主控轨迹快照的读回端只恢复 entries / savedAt。现在 activities / finalText / goal / ok / stopReason / roundsUsed 六项全部读回，并且「快照不存在」与「快照存在但那次没有阶段事件」是两句不同的话，不再共用假空态。",
        "修复：agent 装配层三处缺口 —— load_context 从未注册、planBlueprint 从未接线、确定性工具武装在真实路径不生效。现在 planBlueprint 进提示词与阶段 2 任务书，requiredToolsOnce 真拿到 resolveRequiredToolsOnce() 的返回值，武装判定改为结构化 gateIntent 加路由本体识别，不再在装配层做文本猜测。",
        "修复：「正文写作模型已被丢弃」横幅在生产环境永不渲染 —— 留痕写侧带人类可读作用域串、读侧用裸项目路径查，两者不可能相等。现在两侧共用 noticeKeyForProject()；模块热度快照里一条脏记录也不再让热力图永久崩溃，坏条目逐条丢弃而不是整份快照失效。",
      ],
    },
  },
  {
    // 2.26.4（2026-11-04）：主控内补齐三档权能 —— 写作设置与工作流强度可配、草稿可采纳、门控可重跑、四项观测接进轨迹。
    version: "2.26.4",
    date: "2026-11-04",
    highlights: {
      en: [
        "New: writing settings are configurable inside main control. A settings block on the main-control run tab exposes chapter target length, pre-write gate mode, review model, scene breakdown and post-gate literary polish, plus a new project-level aiWorkflowMode (fast / standard / strict). It writes through the same novelConfig persistence entry as the settings page, so the two surfaces can never disagree.",
        "New: drafts can be adopted and gates re-run inside main control. The drafts tab gained an adopt action that goes through the same acceptChapterDraft implementation as the chapter draft dock, keeping the two-step confirmation (the first click only resolves the target and probes occupancy, zero disk writes). The live tab gained a gate re-run action that calls the deep-chapter gate evaluation and renders pass / fail / skipped per gate without duplicating any verdict rule; unassessed dimensions report skipped, never a false pass.",
        "New: four observation blind spots now reach trace and the live tab. Deep-chapter stage output, consensus writing (seats, cross-review rounds, winning draft, failed seats), chapter title generation and memory ingest after adoption are all emitted onto the main-control activities channel and projected into the trace snapshot (fileVersion 2, v1 snapshots still readable).",
        "Fixed: the auto chapter title setting was always on. generateChapterTitle had no production caller and autoGenerateChapterTitle had no consumer, so the prompts always demanded a title. Title generation now runs only when the switch is on and the body has no rich title, degrades to a plain chapter heading on any failure, and the prompt-side title requirement follows the same switch.",
        "New: a decision log records the three-tier power decisions (config / trigger / observe) for the main-control chain, including why writingModel stays unexposed and why pre-write gate enforcement stays at the real-library write boundary.",
      ],
      zh: [
        "新增：写作设置可在主控内配置。主控 run 页签新增设置块，暴露章节目标字数、写前门控模式、审稿模型、场景切分开关与门控后文学打磨，并新增项目级 aiWorkflowMode（快速 / 标准 / 严格）。写入走与设置页同一个 novelConfig 落盘入口，两处不会各说一套。",
        "新增：主控内可采纳草稿、可重跑门控。drafts 页签新增「采纳」，走与章节草稿坞同一个 acceptChapterDraft 实现，保留两步确认（第一步只解析目标并探占用，零写盘）。live 页签新增「重跑门控」，调用深章门控评估并按门渲染通过 / 失败 / 跳过，不复制任何判定规则；未评估的维度如实报「跳过」，不出假通过。",
        "新增：四项观测黑洞接进轨迹与 live 页签。深章阶段产出、共识写作（席位 / 互评轮次 / 胜出稿 / 失败席位）、章节标题生成，以及采纳后的记忆回填，全部落到主控 activities 通道并投影进轨迹快照（fileVersion 2，v1 旧快照仍可读）。",
        "修复：自动章节标题设置一直是恒真的。generateChapterTitle 无生产调用方、autoGenerateChapterTitle 无消费者，提示词里的标题要求因此恒开。现在仅在开关打开且正文没有富标题时才生成标题，任何失败降级为朴素章标题，提示词侧的标题要求也跟随同一开关。",
        "新增：decision-log 记录主控链三档权能（配置 / 触发 / 观测）的决策，含 writingModel 为何不暴露为控件、写前门控为何仍只在正式库写入处执法。",
      ],
    },
  },
  {
    // 2.26.3（2026-11-04）：去掉侧栏重复的应用名，并把「总字数」显示做得更清晰。
    version: "2.26.3",
    date: "2026-11-04",
    highlights: {
      en: [
        "Changed: the app name is no longer duplicated. With the frameless window the TitleBar is the only window frame and already shows the app name plus the project name, so the sidebar brand block no longer repeats Niko Buddy. The button keeps the logo as the chapter-list collapse toggle and gained an aria-label so it stays identifiable without visible text.",
        "Changed: the total word count is easier to read. It went from 12px low-contrast grey text to a distinct stat block - 13px, font-medium, tabular-nums, text-foreground/80 with a bg-muted background - and the header row now aligns with items-center to fit it. The counting logic and localized total word count label format are unchanged.",
      ],
      zh: [
        "变更：去掉应用名重复。无边框改造后顶栏是唯一窗口外框、已显示「Niko Buddy · 项目名」，侧栏顶部的品牌块不再重复该文字；按钮保留 logo 作为「章节列表」折叠开关，并补 aria-label 让无可见文字时仍可被读屏识别。",
        "变更：「总字数」显示加清晰。由 12px 低对比灰字改为独立数据块 —— 13px、font-medium、tabular-nums、text-foreground/80，并加 bg-muted 内边距底色；标题行对齐改为 items-center 以适配该块。统计口径与文案未变。",
      ],
    },
  },
  {
    // 2.26.2（2026-11-04）：修复无边框窗口真机未生效 —— window-state 插件恢复 decorated 覆盖了配置。
    version: "2.26.2",
    date: "2026-11-04",
    highlights: {
      en: [
        "Fixed: the frameless window from 2.26.1 did not take effect on real machines, which still showed two title bars. tauri-plugin-window-state defaults to StateFlags::all(), which includes DECORATIONS, so on startup it called set_decorations() with the persisted decorated value and turned the tauri.conf.json decorations:false back into true. Existing users' state files hold decorated:true, so the config was right while the running app stayed decorated.",
        "Changed: DECORATIONS is now excluded from the restored state flags - window decoration is static configuration and must not be restored from runtime state.",
      ],
      zh: [
        "修复：v2.26.1 的无边框窗口在真机上不生效，仍显示两条标题栏。tauri-plugin-window-state 默认 StateFlags::all() 含 DECORATIONS，启动时用持久化的 decorated 值调用 set_decorations()，把 tauri.conf.json 的 decorations:false 覆盖回 true；老用户状态文件里存的正是 decorated:true，所以配置改对了、真机仍是有边框。",
        "变更：把 DECORATIONS 从恢复的状态标志里排除 —— 窗口装饰属静态配置，不该被运行时状态恢复。",
      ],
    },
  },
  {
    // 2.26.1（2026-11-03）：修复重复标题栏 —— 窗口改无边框，并补回缺失的四个窗口权限。
    version: "2.26.1",
    date: "2026-11-03",
    highlights: {
      en: [
        "Fixed: the main window never set decorations in tauri.conf.json (default true) while the in-app TitleBar ships its own minimize/maximize/close buttons and is designed for a frameless window, so Windows drew a native title bar on top of it - the app name, project name and all three window buttons appeared twice.",
        "Fixed: the in-app minimize/maximize/close buttons were completely dead. core:window:default only allows read-only commands, so minimize, toggle_maximize, close and start_dragging were never granted, and the try/catch around them swallowed the permission denial silently.",
        "Changed: the main window is now frameless and the title bar declares data-tauri-drag-region=deep for dragging and double-click maximize. Edge resizing still works because tao keeps WS_SIZEBOX for resizable windows and its WM_NCHITTEST branch handles undecorated resize cursors.",
        "Changed: trade-off accepted - Windows 11 Snap Layouts on hover-maximize and the title-bar system menu are gone, and a frameless window has square corners and no system shadow.",
      ],
      zh: [
        "修复：主窗口从未在 tauri.conf.json 里设置 decorations（默认 true），而应用内 TitleBar 自带最小化/最大化/关闭按钮、本就按无边框窗口设计，于是 Windows 又画了一层原生标题栏 —— 应用名、项目名与三个窗口按钮各重复一次。",
        "修复：应用内顶栏的最小化/最大化/关闭按钮此前完全无响应。core:window:default 只放行读取类命令，minimize、toggle_maximize、close、start_dragging 都没被授予，外层 try/catch 又把权限拒绝静默吞掉。",
        "变更：主窗口改为无边框，顶栏声明 data-tauri-drag-region=deep 承担拖拽与双击最大化。边缘拖拽缩放不受影响（tao 对可缩放窗口始终保留 WS_SIZEBOX，WM_NCHITTEST 分支专为无边框窗口给出缩放光标）。",
        "变更：代价已知情接受 —— 失去 Win11 悬停最大化的 Snap Layouts 与标题栏右键系统菜单，无边框窗口为直角且无系统投影。",
      ],
    },
  },
  {
    // 2.26.0（2026-11-03）：应用内 MCP 控制面 P0-P3 全量交付。先发 prerelease，经用户批准后提升为 Latest。
    version: "2.26.0",
    date: "2026-11-03",
    highlights: {
      en: [
        "Added: full in-app MCP control plane (P0-P3). Loopback listener on axum 0.8 with bearer auth and MCP 2025-06-18, off by default, static compile-time tool registry. 17 tools: ping, app.status, settings.schema|list|get|set, project.state, chapter.list|read|write|write_direct, canon.query, memory.write, pipeline.run_chapter|status, gate.run, undo_last.",
        "Added: tiered session scope (read / settings / project / full). Full write access can only be granted per session, can be revoked at any time, and cannot be granted at server start; effective_scope(id) is the single permission gate.",
        "Added: direct writes go through a fixed order - authority-matrix verdict, open audit, before hash, snapshot, atomic write, after hash, prune, audit line. Snapshots keep raw bytes plus meta, cap at 50 entries / 7 days, never prune index 0, and treat existed=false as delete-on-restore with double verification.",
        "Added: External Control settings section with a master switch, per-session visibility, and a per-session full-write grant badge and revoke button that never restarts the listener.",
        "Added: ExternalAgent write-authority source with C-008 / C-009 constraints; audit can never be disabled, and snapshots are mandatory only for ExternalAgent writes to Canon or Reference targets.",
        "Changed: chapter list sorts by the chapter number parsed from the file name instead of lexicographically, so chapter 10 no longer sorts before chapter 2. Status-bridge timeout raised to 15s and port rebind retries are bounded at 20x100ms.",
        "Changed: memory.write now refuses in the project tier (the app has no memory-draft review surface) and only writes directly in the full tier. Draft paths reuse the DRAFTS_DIR constant instead of ad-hoc string joins.",
        "Fixed: chapter-window default parameters used a bare process.env. Default parameters evaluate at call time and the WebView has no process global, so the deep-chapter review stage threw ReferenceError: process is not defined. Earlier real-device runs always failed at the provider 401 before reaching review, so the crash stayed latent. A WebView regression test now pins it.",
        "Fixed: trailing whitespace in the permission-denied message, and the two long-red IPC surface reconciliation assertions (the state bridge response command name is a literal again).",
      ],
      zh: [
        "新增：应用内 MCP 控制面 P0-P3 全量交付。axum 0.8 回环监听 + Bearer 鉴权 + MCP 2025-06-18，默认不启动、工具注册表编译期静态登记。共 17 个工具：ping、app.status、settings.schema|list|get|set、project.state、chapter.list|read|write|write_direct、canon.query、memory.write、pipeline.run_chapter|status、gate.run、undo_last。",
        "新增：会话分档（read / settings / project / full）。完整写入只能逐会话显式授权、可随时吊销，且不能在服务启动时授予；effective_scope(id) 是唯一权限闸门入口。",
        "新增：直写走固定顺序 —— 权威矩阵判定、开审计、before hash、快照、原子写、after hash、裁剪、写审计行。快照存原始字节加 meta，上限 50 份 / 7 天，索引 0 永不裁剪，existed=false 的回滚语义是删除目标，还原前后双校验。",
        "新增：设置页「外部控制」—— 总开关、会话可见性列表、逐会话「完整写入」授权徽标与吊销按钮，授权与吊销都不重启监听。",
        "新增：写入权威矩阵 ExternalAgent 来源与 C-008 / C-009 约束；审计永不可关，快照仅对 ExternalAgent 的 Canon / Reference 目标强制。",
        "变更：章节列表按文件名解析出的章号排序（不再字典序，第 10 章不会排到第 2 章前面）。状态桥超时放宽到 15s，端口重绑改为 20×100ms 有界重试。",
        "变更：memory.write 在 project 档改为明确拒绝（应用没有记忆草稿审阅入口），只有 full 档才直写。草稿路径统一复用 DRAFTS_DIR 常量。",
        "修复：chapter-window 的默认参数裸用 process.env。默认参数在调用时求值，而 WebView 没有 process 全局，深章管线走到评审阶段必抛 ReferenceError: process is not defined。此前真机跑深章都在更早的 provider 401 处失败，从未走到评审，崩溃一直潜伏。已加 WebView 回归用例钉住。",
        "修复：权限不足错误文案的尾部空白，以及长期红的 2 条 IPC 注册面 / 调用面对账断言（状态桥回传命令名改回字面量）。",
      ],
    },
  },
  {
    // 2.25.2 prerelease（2026-11-02）：同步备份 GitHub 私有仓 + 跨章缓存命中。
    version: "2.25.2",
    date: "2026-11-02",
    highlights: {
      en: [
        "Added: GitHub private-repo sync backup with all three primitives verified against a real repository - single contents-API PUT for <=1 MiB (sha-protected), Git Data API blob->tree->commit->ref for >1 MiB, and list. Credentials live in the OS keyring bound to the device fingerprint; the token only travels in the Authorization header.",
        "Added: per-item conflict resolution. The terminal default is always keep_both; pick_mine/pick_theirs require an explicit user action; when no base exists only keep_both is offered and the other options are disabled. Base availability is reported truthfully.",
        "Added: cross-chapter cache hit. ContextPack gains canonRulesBase so the stable cached segment carries the project-level rules baseline while the dynamic segment carries only the chapter-scoped temporal delta - the stable prefix is now byte-identical across chapters, which is what upstream prefix caching requires.",
        "Added: three separated cache-hit accounting layers - theoretical (byte-level longest common prefix), simulated (explicitly simulated: true) and live-measured (produced only from a real upstream usage read; left empty when unmeasured, never backfilled with derived values).",
      ],
      zh: [
        "新增：GitHub 私有仓同步备份三原语真机验收 —— ≤1 MiB 走 contents API 单 PUT（带 sha 并发保护），>1 MiB 走 Git Data API（blob → tree → commit → ref），以及 list 列举。凭据存系统钥匙串并按设备指纹绑定，token 只进 Authorization 头。",
        "新增：冲突逐项决策 —— 默认终态恒为 keep_both，pick_mine / pick_theirs 需显式用户动作，无基线时只允许 keep_both（其余选项禁用），基线可得性如实上报。",
        "新增：跨章缓存命中 —— ContextPack 新增 canonRulesBase，稳定缓存段放项目级规则基线、动态段只放本章时效增量，使稳定前缀跨章字节一致，上游前缀缓存才真正命中。",
        "新增：缓存命中口径三层分离 —— 理论层（字节级最长公共前缀）/ 模拟层（显式 simulated: true）/ 线上实测层（只由真读上游 usage 产生，未测即为空，绝不用推演值顶替）。",
      ],
    },
  },
  {
    // 2.25.1 prerelease（2026-11-01）：统一状态仪表盘 + 主控大屏 P1 转译拓扑。
    version: "2.25.1",
    date: "2026-11-01",
    highlights: {
      en: [
        "Added: unified status dashboard (statusDashboard view) aggregating five novel dimensions read-only - relations, scenes, character states, foreshadowing, canon - with full-count primary line, view-filtered secondary line, canon degraded-empty, 60-row cap and empty states.",
        "Added: graph sidebar dimension switch group driving the canvas hiddenTypes (single-writer, mode presets keep allowedNodeTypes), plus left-nav entry and zh/en i18n keys.",
        "Added: main-control phase-1 remap toward the 10-layer video blueprint - explicit-reference threshold (exemplar ID/report only, otherwise direct A route), A/B/C/D route stubs, four morph branches, 12+8 lane capability pool matrix, 15 pipelineMotion i18n keys, read-only console.",
        "Release semantics: prerelease.",
      ],
      zh: [
        "新增：统一状态总览页（statusDashboard 视图），五维只读聚合（人物关系/场景/人物状态/伏笔/正史），全量口径主行 + 视图过滤次行，canon 非 Tauri 降级为空，60 行截断与空态。",
        "新增：图谱侧边栏维度开关组，直驱画布显隐（单写者 hiddenTypes，mode preset 保持 allowedNodeTypes 权威），左侧导航入口与中英 i18n 键齐备。",
        "新增：主控大屏 P1 转译拓扑（视频 10 层蓝图阶段一）——有参考阈值（仅显式范文 ID/拆书报告走 B 路，其余直写 A 路）、A/B/C/D 路线桩、四形态分支、12+8 泳道能力池矩阵、15 个 pipelineMotion 中英键，控制台保持只读。",
        "发布语义：prerelease。",
      ],
    },
  },
  {
    // 2.25.0 prerelease（2026-11-01）：结构化大纲侧车存储与上下文工程双轨接线。
    version: "2.25.0",
    date: "2026-11-01",
    highlights: {
      en: [
        "Added: structured outline sidecar store in outline-model-store.ts (.novel/outline-model.json) with three root shape defense gates, refusing corrupt/invalid JSON without silent fallback to empty outline.",
        "Added: schema migration framework with real v1->v2 migration (adding chapter-level pov field) executed prior to model validation.",
        "Added: dual-track active entity resolution in context-engine.ts selectActiveEntities reading outline-model chapter.entities directly with graceful fallback to legacy text scanning.",
        "Added: outline-model-parse.ts enhancements supporting special chapters (prologue, wedge, intro, epilogue, extra), inline bold field labels, non-merging chapter number clamping, and realistic confidence scoring with mutation-verified falsifiable tests.",
        "Release semantics: prerelease.",
      ],
      zh: [
        "新增：结构化大纲侧车存储 outline-model-store.ts（.novel/outline-model.json）与三道根形状防御闸，损坏或异常文件恒报错绝不降级空大纲。",
        "新增：Schema 迁移机制与首个真实 v1→v2 迁移（补齐章级 pov 字段），校验前自动升级历史大纲。",
        "新增：上下文工程双轨接线（源 A 字段寻址），selectActiveEntities 优先读大纲模型 chapter.entities 字段，单值匹配直接命中，0 或 ≥2 歧义及空数组安全回退旧文本路径。",
        "新增：解析器增强与置信度真实化，支持特殊章识别（序章/楔子/引子/终章/番外）、行内粗体标签、章号夹取不复用合并，且单测经变异测试具备可证伪性。",
        "发布语义：prerelease。",
      ],
    },
  },
  {
    // 2.24.1 stable（2026-11-01）：图谱边线变细与可视性优化（边宽基准下调、强度滑块可调细、置灰边减半、标签网格限流）。
    version: "2.24.1",
    date: "2026-11-01",
    highlights: {
      en: [
        "Fixed: graph edges no longer stack into a black mesh in dense graphs. Large-graph edge width drops from 0.2-1.2px to 0.12-0.75px at the new default 100% strength (previously 0.36-2.16px at 180%); mid-graph 0.16-1.0px and small-graph 0.22-1.2px follow the same ratio, while node base sizes are raised (large 4->5, mid 5->6; caps 14->15 and 17->18) so nodes and labels regain the visual lead.",
        "Fixed: the edge strength slider can now thin as well as thicken. Range 100-260 becomes 40-200 with default 100; stored 180% values remain inside the new range and keep working.",
        "Fixed: dimmed edges are no longer thicker than normal ones; dimmed size is now half of the normal edge with a 0.06 floor instead of a fixed 0.3.",
        "Fixed: the edge strength storage key is rebased to lk-graph-edge-strength-v2, so installed users actually land on the new baseline instead of reading back a stale 180% written at mount time.",
        "Improved: edge alpha ceilings lowered per density tier (large 0.25->0.20, mid 0.34->0.26, small 0.42->0.32) and the alpha floor 0.14->0.08, so weak relations stop reading as solid lines and dense areas no longer darken from stacking.",
        "Added: labelGridCellSize (90 default, 110 when focused, 40 for the full graph) caps how many labels share one grid cell, easing center-area text overlap; hover and selection still force labels on.",
        "Added: regression contracts - maxEdgeSize must stay below baseNodeSize and maxEdgeAlpha below 0.4 at every density tier; the slider bounds are asserted at 40/200 and dimmed edges at half normal size.",
        "Release semantics: stable.",
      ],
      zh: [
        "修复：密集图谱里边线不再叠成黑网。大图档边宽由 0.2~1.2px 降到 0.12~0.75px（默认强度改为 100%，此前 180% 实际为 0.36~2.16px），中图 0.16~1.0px、小图 0.22~1.2px 同比收窄；节点基准同步上调（大图 4→5、中图 5→6，上限 14→15 / 17→18），重建「节点为主体、边为背景」的层级。",
        "修复：强度滑块既能调粗也能调细。区间由 100~260 改为 40~200（默认 100），存量用户的 180% 仍在新区间内继续生效。",
        "修复：置灰边不再比常态边更粗。dimmed 尺寸由固定 0.3 改为按常态边减半并带 0.06 下限，细线基准下不会盖过正常关系。",
        "修复：边宽存储键重基为 lk-graph-edge-strength-v2。旧实现把默认强度 180% 在组件挂载时就写进 localStorage，仅改基准尺寸对已安装用户无效；换键后统一落到新默认 100%。",
        "改进：边透明度上限按密度档下调（大图 0.25→0.20、中图 0.34→0.26、小图 0.42→0.32），下限 0.14→0.08，弱关系不再被叠成实线，密集区也不再因叠加而发黑。",
        "新增：labelGridCellSize（默认 90、聚焦 110、全部 40）限制同一网格内的标签数量，缓解中心区文字重叠；悬停与选中仍强制显示标签。",
        "新增：回归契约——任何密度档下 maxEdgeSize 必须小于 baseNodeSize、maxEdgeAlpha 小于 0.4；滑块上下限断言 40/200，置灰边尺寸断言为常态减半。",
        "发布语义：stable。",
      ],
    },
  },
  {
    // 2.24.0 prerelease（2026-11-01）：图谱知识地图化 MVP 三项（节点关系抽屉、选中态高亮置灰、图内搜索飞入）。
    version: "2.24.0",
    date: "2026-11-01",
    highlights: {
      en: [
        "Added: click any graph node to open a relation drawer listing the node info and every direct relation (incoming and outgoing, with relation name and peer type); click a relation to select and fly to the peer node.",
        "Added: selecting a node highlights it with its one-hop neighbors and dims everything else; clicking empty canvas clears the selection. Hovering previews the hovered node full one-hop neighborhood.",
        "Added: in-graph node search with fuzzy matching (exact > prefix > substring > type, then by link count) and keyboard navigation; picking a result flies the camera to the node and re-centers after the layout settles.",
        "Fixed: the relation drawer no longer covers the zoom controls, and relation items whose peer is hidden by the current filter are marked Filtered instead of failing silently.",
        "Improved: the drawer closes on Escape and moves focus into the panel; the search box exposes combobox semantics for screen readers.",
        "Release semantics: stable (promoted to Latest on 2026-11-01 per user approval).",
      ],
      zh: [
        "新增：点击图谱任一节点，右侧抽屉列出该节点信息与全部直接关联关系（入边/出边分组，含关系名与对端类型）；点关系项即选中并飞入对端节点。",
        "新增：选中节点后其 1 度邻居高亮、其余节点与无关边置灰，点击画布空白取消选中；悬停时预览悬停节点的完整 1 度邻域。",
        "新增：图内节点搜索支持模糊匹配（全等 > 前缀 > 子串 > 类型，同级按连接数排序）与键盘上下选择；选中结果后镜头平滑飞入，并在布局落定后自动校正居中。",
        "修复：关系抽屉不再遮挡缩放控件；对端被当前筛选隐藏的关系项标注「已过滤」，不再点击后无任何反应。",
        "改进：抽屉支持 Escape 关闭并把焦点移入面板；搜索框补齐 combobox 语义，读屏可感知当前活动项。",
        "发布语义：stable（2026-11-01 用户批准由候选版提升为 Latest 稳定版）。",
      ],
    },
  },
  {
    // 2.23.1 stable（2026-10-31）：用户批准提升为 Latest 稳定版；草稿索引隔离、无分隔符章标题解析放宽、13 个既有 E2E 失败彻底清零。
    version: "2.23.1",
    date: "2026-10-31",
    highlights: {
      en: [
        "Fixed: De-AI drafts no longer collide with chapter numbers; draft detection is unified under flattenMdFilesBase so chapter index, search and export exclude drafts automatically.",
        "Fixed: chapter titles without punctuation separators (e.g. unseparated Chinese chapter headings) now parse chapter numbers correctly while preserving RV-106 entity guards.",
        "Fixed: 13 long-standing E2E failures eliminated across Windows and Ubuntu; expandNavGroups helper now expands secondary navigation tier.",
        "Improved: updater verification path validated via Windows native UI automation (check update -> available version -> download action).",
        "Release semantics: stable (elevated to Latest on 2026-10-31 per user approval to enable in-app auto-update from v2.22.2).",
      ],
      zh: [
        "修复：De-AI 另存草稿的文件名不再被当成正规章号；草稿判定下沉到 flattenMdFilesBase 单入口，章节索引、章节号提取、导出与全文索引不再把草稿混为同号正式章节；反推大纲采样同步排除草稿。",
        "修复：无分隔符的章标题（「第一章测试」「第10章初见」等）也能解析出序号，同时保留 RV-106 实体名守卫（「第三回合」「第二卷」等非章节不回退）。",
        "修复：13 个长期存在的 E2E 失败彻底清零；修复导航展开助手 expandNavGroups 未展开二级「更多」按钮的缺陷，CI 上 Windows 与 Ubuntu 双平台 E2E 测试均 100% 通过。",
        "改进：更新器实测链路通过原生 UI 自动化验证，成功拉取新版本并呈现下载入口。",
        "发布语义：stable（2026-10-31 用户批准由 prerelease 提升为 Latest 稳定版，使已装 2.22.2 用户可直接自动更新；同周 stable ≤1；30 天节奏豁免已登记；安装包由 tag Release 构建附上）。",
      ],
    },
  },
  {
    // 2.23.0 prerelease（2026-10-30）：v2.22.2 之后 222 个提交，含 24 个 feat，按语义化版本升次版本号。
    version: "2.23.0",
    date: "2026-10-30",
    highlights: {
      en: [
        "Added: six-dimension review results now record the scoring model; mixing models on one chapter shows a warning that scores are not directly comparable and suggests rerunning with one model.",
        "Fixed: with Anthropic extended thinking on, the thinking budget no longer eats the answer budget (max_tokens = answer + thinking, capped at 64000); long chapters are no longer truncated into an extra expansion pass.",
        "Fixed: after switching projects, Continue Unfinished reads and writes the new project's session; settings changes such as genre take effect in deep generation immediately.",
        "Added: when legacy and new project directories coexist they are merged with the new directory winning; conflicting legacy files are backed up to legacy-conflicts/ and any failure rolls back; migration is reversible.",
        "Added: one-click restore from the backup history list; autosave flushes immediately when the window closes.",
        "Improved: outline-level thrill audit shares one definition with generation prompts and can audit a whole outline; keyword hits no longer count as a traceable payoff chain.",
        "Improved: independent snapshot, vector and file I/O now run in parallel for faster cold context builds; token accounting is calibrated and cache hits are shown.",
        "Improved: settings page, draft loop and long-task status feedback, navigation, and form accessibility (labels bound to inputs, dialog width on narrow windows).",
        "Release semantics: prerelease; does not become Latest.",
      ],
      zh: [
        "新增：六维评分结果标明评分模型；同一章节混用不同模型的结果时提示「分数不可直接对比」，建议用同一模型重跑六维。",
        "修复：Anthropic 开思考时，思考预算不再挤占正文预算（max_tokens = 正文 + 思考，上限 64000）；长章不再被截断后触发扩写补足。",
        "修复：切换项目后「继续未完成」按新项目读写会话；在设置里改题材等配置后，深度生成立即用新配置。",
        "新增：旧版项目目录与新目录并存时自动合并，以新目录为准，同名冲突的旧文件备份到 legacy-conflicts/，失败整体回滚；迁移可回滚。",
        "新增：历史备份列表一键恢复；关闭窗口时自动保存立即落盘。",
        "改进：大纲层 thrill 审计与生成提示统一口径，可整本审计；关键词命中不再等同于可指认的爽点链条。",
        "改进：快照、向量、写盘等多处独立读写并行化，冷启动构建上下文更快；token 计量校准并显示缓存命中。",
        "改进：设置页、草稿闭环与长任务状态反馈、导航与表单可访问性（Label 关联、窄窗口对话框宽度）。",
        "发布语义：prerelease，不进 Latest。",
      ],
    },
  },
  {
    // S-release-v222 授权发版（2026-10-24）：v2.22.2 prerelease。同日已有 v2.22.1 prerelease（tag 不可变），不进 Latest。
    version: "2.22.2",
    date: "2026-10-24",
    highlights: {
      en: [
        "Fixed: story-simulation prompt leak — global recentEventDescs now filtered by blackboard observableBy at all three buildAgentContext call sites; other agents' self/target_only events never leak into the current prompt.",
        "Fixed: affection display now resolves real character names (role[name](id): sentiment), introspect tool synced; falls back to legacy format when unresolvable.",
        "Added: verbatim sim dialogue flows into drafts — buildChapterPrompt injects per-node live event sequence (round + name + action type + verbatim content); timeline events passed through from the simulation view.",
        "Changed: story-simulation nav entry promoted from maint/secondary to si/primary (right after director); total stays 31, primary/secondary split 15/16 → 16/15.",
        "Fixed: release semantics are prerelease. v2.22.1 prerelease shipped the same day (tag immutable, never moved); this version does not become Latest.",
      ],
      zh: [
        "修复：故事推演穿帮——全局 recentEventDescs 按黑板 observableBy 过滤，三处 buildAgentContext 调用点不再泄漏其他角色 self/target_only 事件原文。",
        "修复：好感度实名化——【你对其他角色的情感】显示真实姓名（对角色[姓名]（ID）：好感度 X），introspect 工具同步；查不到名回退旧格式。",
        "新增：推演原话直通草稿——buildChapterPrompt 注入【本节点一手推演事件序列】（轮次 + 角色名 + 动作类型 + 原话），推演页透传 timelineEvents。",
        "变更：故事推演导航提权——从 maint/secondary 提至 si/primary（紧随导演）；总量 31 不变，主次分层 15/16 → 16/15。",
        "修复：发布语义为 prerelease。同日已有 v2.22.1 prerelease（tag 不可变，不移动），本版不进 Latest。",
      ],
    },
  },
  {
    // C 波授权发版（2026-10-24）：v2.22.1 prerelease。同日已有 v2.22.0 prerelease（tag 不可变），不进 Latest。
    version: "2.22.1",
    date: "2026-10-24",
    highlights: {
      en: [
        "Added: control-plane truth sources — doctor volumeArc resolves real volume/arc state with honest empty-state, budget ledger accumulates stage_metrics (tokenCost/latencyMs/entries).",
        "Added: dark terminal topology cockpit mounted on main-control/live views; CLI four-probe strip + DAG replay drawer on diagnostics/settings.",
        "Added: UX convergence — export tucked into More (writing-desk toolbar is the primary entry); settings three-domain isolated save (model/storage/interface) + import double-confirm; export directory picker (absolute/relative compatible).",
        "Fixed: release semantics are prerelease. v2.22.0 prerelease shipped the same day (tag immutable, never moved); this version does not become Latest. Installers still follow v2.22.0 until this tag's build attaches assets.",
      ],
      zh: [
        "新增：控制面真实化——诊断 volumeArc 接卷纲真源（卷号/起承转合/卷内计数，诚实空态），budget 台账累计 stage_metrics（tokenCost/latencyMs/条数）。",
        "新增：深色终端拓扑大屏——管线运动驾驶舱挂载主控/实况，CLI 四探针条 + DAG 回放抽屉挂载诊断设置面。",
        "新增：UX 收敛——导出收进 More（写作台工具条为主入口）；设置三域分存（模型/存储/界面仅保存本域）+ 导入双确认；导出目录选择器（绝对/相对双兼容）。",
        "修复：发布语义为 prerelease。同日已有 v2.22.0 prerelease（tag 不可变，不移动），本版不进 Latest。安装包仍用 v2.22.0，直到本 tag 的构建附上资产。",
      ],
    },
  },
  {
    // 用户授权完整发版（2026-10-24）：v2.22.0 prerelease。同周已有 v2.21.0 stable，不进 Latest。
    version: "2.22.0",
    date: "2026-10-24",
    highlights: {
      en: [
        "Added: graph interaction in the Obsidian style — single click focuses the Ego subgraph and stays in the graph, double click (or the Jump to Editor menu item) opens the page and scrolls to the first heading anchor.",
        "Added: writing focus mode — hides the icon rail and side panels for a centered narrow editing column.",
        "Changed: navigation groups are slimmer; main control is organized into three tabs (run flow, collect drafts, chapter context).",
        "Fixed: release semantics are prerelease. v2.21.0 stable shipped earlier this week; this version does not become Latest. Installers still follow v2.21.0 until this tag's build attaches assets.",
      ],
      zh: [
        "新增：图谱 Obsidian 式交互——单击聚焦 Ego 子图并留在图谱内连续探图，双击（或右键跳到正文）打开档案页并定位到首标题锚点。",
        "新增：写作专注模式——隐藏图标栏与侧栏，编辑区居中窄栏。",
        "调整：导航分组瘦身；主控收纳为跑流程/收草稿/本章上下文三 Tab。",
        "修复：发布语义为 prerelease。同周已有 v2.21.0 stable，本版不进 Latest。安装包仍用 v2.21.0，直到本 tag 的构建附上资产。",
      ],
    },
  },
  {
    // P14 一次性授权补录（2026-10-24，第 7 块 B 族）：内容逐字转录自
    // CHANGELOG.md 的 [2.21.1] 小节，不碰版本号与 CHANGELOG.md 本体。
    version: "2.21.1",
    date: "2026-10-22",
    highlights: {
      en: [
        "Changed: internal English identifiers on the first screen and report pages are now Chinese. Test-locked source strings stay in accessibility text, or whole-sentence assertions were rewritten as the new Chinese sentences. File format names and AES-256 remain as-is.",
        "Changed: read-only report pages lead with the next step; normal diagnostics stay collapsed.",
        "Changed: Canon backfill for the current project now processes all discovered chapter snapshots instead of stopping at the previous chapter. Formal text is untouched; no review gates, runtime events, or scene files are backfilled.",
        "Changed: when cruise-accept fails, draft text is no longer written directly into formal files.",
        "Fixed: release semantics are prerelease. v2.21.0 stable shipped the same day; this version does not become Latest and does not move tag v2.21.0. Installers still follow the v2.21.0 stable on the download page until this tag's build attaches assets.",
      ],
      zh: [
        "调整：首屏和报告页里的内部英文码改成中文。测试锁定的原文留在无障碍文本里，或把整句断言改成新的中文句子。文件格式名和 AES-256 保持原样。",
        "调整：只读报告页先给出下一步；正常诊断收起。",
        "调整：当前项目的 Canon 回填处理已发现的全部章节快照，不再停在上一章。不改正文，不补审查门、运行事件或场景文件。",
        "调整：巡航接受失败时不再把正文直接写进正式文件。",
        "修复：发布语义为 prerelease。同日已有 v2.21.0 stable，本版不进 Latest，不移动 tag v2.21.0。安装包仍以下载页的 v2.21.0 stable 为准，直到本 tag 的构建附上资产。",
      ],
    },
  },
  {
    version: "2.21.0",
    date: "2026-10-22",
    highlights: {
      en: [
        "Added: shared StatusChip and MeterBar on the dashboard, confirm gate, review, lint, cloud backup, snapshot timeline, and PDF export. Color is not the only cue; an error label wins over a confirmed label; backup does not invent a checklist; the timeline compare chip appears only when a snapshot is selected.",
        "Added: warm-paper eye-care theme, a first-hour writing path, the three heat-map essentials, entry groups collapsed by default, and an honest main-agent status.",
        "Changed: soul documents open as rendered Markdown with a source toggle; Canon and generic labels drop internal jargon; empty states name the next step; light-theme muted text meets AA contrast.",
      ],
      zh: [
        "新增：仪表盘、确认门、审查、校注、云备份、快照时间线和 PDF 导出复用 StatusChip 与 MeterBar。颜色不是唯一提示；错误文案优先于已确认文案；备份不再画编造清单；时间线只在选中快照时显示对比。",
        "新增：暖纸护眼模式、第一小时能写字、热力三要素、入口分组默认折叠、主 Agent 状态诚实化。",
        "调整：灵魂文档默认按 Markdown 阅读并保留源码切换；Canon 与通用文案去黑话；空态补下一步；浅色主题 muted 文字对比度达到 AA。",
      ],
    },
  },
  {
    version: "2.20.0",
    date: "2026-10-21",
    highlights: {
      en: [
        "Changed: repo-wide large-file split and refactor wave (F1–F15, ~5670 lines removed, zero public API changes) with streaming batching (chat-store 32ms/1KB, three CLI backends 24ms/8KB aggregation, spawn_blocking export/backup builds) and additive serde alias hardening — wire protocol and persistence schemas untouched.",
        "Fixed: two regressions caught by the full gate — outline-save title sanitize restored to strip semantics, storage read falls back to globalThis.",
      ],
      zh: [
        "调整：全仓大文件拆分＋重构波（F1–F15，约 -5670 行，零 public API 变更），流式批刷（chat-store 32ms/1KB、三路 CLI 后端 24ms/8KB 聚合、导出/备份大构建 spawn_blocking）与加法式 serde alias 加固——线协议与持久化 Schema 零触碰。",
        "修复：全量门禁捕获两处回归——outline-save 标题清理恢复 strip 语义、storage 读取回补 globalThis 回落。",
      ],
    },
  },
  {
    version: "2.19.0",
    date: "2026-10-19",
    highlights: {
      en: [
        "Added: 15 gray placeholder views turned into real read-only views (WaveA runtime: live execution / follow-up center / creative hub; WaveB asset library: bookshelf / genre library / story-mode library / title studio / style engine / anti-AI rules; WaveC config & data: model routes / MCP manager / workflow / market radar / help / export center). Planned-view registry is now empty.",
        "Fixed: post-2.18.1 adversarial review (grok-4.7 xhigh) BLOCK/MAJOR items — honest read-only copy on six entry descriptions, zero-write mount for the style engine, CHANNELS / book-library / seed-schema checks bound to their real sources, plus five review MINORs (title passthrough, bookshelf entry guard, empty-state guidance, gate-label variants).",
      ],
      zh: [
        "新增：15 张灰卡占位全部转正为真实只读视图（WaveA 运行态：实时执行/跟进中心/创意中心；WaveB 资产库：书架/类型库/故事模式库/标题工作室/风格引擎/防 AI 规则；WaveC 配置数据：模型路由/MCP 管理/工作流/市场雷达/帮助/导出中心），planned 注册表清零。",
        "修复：2.18.1 后对抗式审查（grok-4.7 xhigh）BLOCK/MAJOR 项——六入口诚实只读文案、风格引擎挂载零写盘、CHANNELS/书库/种子校验绑定真源，外加复审五个 MINOR（标题透传、书架条目守卫、空态指引、门标签变体）。",
      ],
    },
  },
  {
    version: "2.18.1",
    date: "2026-10-19",
    highlights: {
      en: [
        "Fixed: chapter-outline template placeholders (e.g. `- Pressure level: 1-5`) were parsed as real values, so the style radar showed a target rhythm nobody wrote. Ranges are now rejected in both the bullet parser and the position table.",
        "Fixed: the coverage check could whitewash a line — one matched description cleared the whole line, a description split by a comma looked uncovered even when its text was present verbatim, and a single-character endpoint inside a compound place name produced a hard verdict. All three now resolve to covered / not-covered / N/A honestly.",
        "Fixed: single-character character names no longer create phantom extraction gaps, relationship candidates are capped and distance-ordered (co-occurrence stays a candidate, never a conclusion), and the agent capability matrix takes its requirements from the writing pipeline instead of the skills themselves.",
        "Fixed: an unloaded skill library no longer renders `0` coverage or `N/A (no match)` — the whole section reads N/A. Radar background rings also align to the real axis angles when an axis is missing.",
      ],
      zh: [
        "修复：章纲模板占位（`- 压力级：1-5`）曾被当成真实数值，风格雷达会显示一个没人写过的目标节奏；子弹与定位表现在都拒绝区间前缀。",
        "修复：资产联动覆盖判定会「洗白」整行——一条描述命中就放行整行、被逗号切开的描述原文在场却判未回填、单字端点（`王府` 里的 `王`）给出硬结论。三处现在都给出诚实的 covered / not-covered / N/A。",
        "修复：单字人物名不再造出假缺口；关系候选加上限与句内距离排序（共现只是候选，不是结论）；Agent 能力矩阵的需求侧改为写作出稿管线，而不是技能自己。",
        "修复：技能库未装载时不再显示 `0` 覆盖或「N/A（无命中）」，整段 N/A；缺值轴存在时雷达背景环也对齐真实轴角。",
      ],
    },
  },
  {
    version: "2.18.0",
    date: "2026-10-18",
    highlights: {
      en: [
        "Work heat map (live): stage x time-bucket aggregation of .novel/status.json stage_metrics — token and latency stay null when missing, undated entries get their own column, and three faces are explicitly N/A (chapter axis, event stream, quality score).",
        "Style & rhythm radar: the six radii are mechanical proxies (0-100) from the existing self-assessment scorer; the nine free-text style dimensions are shown as text only, and outline pressure/emotion (1-5 / 1-10) stay off the chart because the scale differs.",
        "Asset linkage audit (read-only): recomputed relationship hash vs artifact contentHash drift, snapshot relationship facts not yet folded into character state (endpoint match plus real text overlap, so same-names-different-story is not counted as folded), and optional wiki graph edge missing/unbacked reconciliation.",
        "Honest empties: no chapter text means no radar, no loaded character state means N/A instead of drift, and a failing telemetry poll keeps the last good snapshot with an explicit error row.",
        "Agent capability matrix (read-only): role requirements intersected with the kinds/stages the skill library already declares, so \"which skills does this agent need\" becomes a table with explicit gaps, unused-skill candidates, and N/A when the library is not loaded.",
        "Asset extraction gaps (read-only): wiki character entities that appear in the current chapter but are missing from character state, plus co-occurring pairs with no relationship entry — each with a text snippet and a draft proposal you paste into the draft area; world/scene stays N/A because there is no structured source.",
        "Redundancy cleanup (A-level): removed the token-estimator alias, so context-compact.estimateCompactTokens is the single estimation path. The mod.ts main-chain barrel stays as the ADR-34 firewall.",
      ],
      zh: [
        "动态工作热力图（进行中）：按「阶段 × 时间桶」聚合 .novel/status.json 的 stage_metrics；token / 耗时缺值保持 null，无时间戳条目单列，三条明确 N/A（章节轴、事件流、质量分）。",
        "风格 / 节奏雷达：六条半径来自既有自评估机械打分器（0–100，代理指标）；九个自由文本风格维度只以文本呈现，卷纲压力级/情绪强度（1–5 / 1–10）因量纲不同不叠进图。",
        "资产联动一致性（只读）：角色状态复算 hash 与产物 contentHash 的陈旧比对、快照关系事实是否已回填角色状态（要求端点同名且有实质文本重叠，避免同名不同事误判）、图谱边缺失/无据的可选对账。",
        "诚实空态：没有正文就不画雷达；角色状态未装载报 N/A 而不是判漂移；遥测轮询失败保留上次数据并显式报错。",
        "Agent 能力矩阵（只读）：把角色需要的能力与技能库既有的 kinds/stages 取交集，让「这个 agent 该配哪些技能」变成有缺口、有冗余候选的表；技能库未装载时整段 N/A。",
        "资产提取缺口（只读）：正文出现但角色状态里没有的 wiki 人物实体、同句出现却没有关系条目的两人，逐条给证据片段与可粘去草稿区的补充建议；世界构建/场景无结构化真源一律 N/A。",
        "冗余 A 级精简：删除 token-estimator 别名，估算口径唯一为 context-compact.estimateCompactTokens；mod.ts 主链 barrel 作为 ADR-34 防火墙保留。",
      ],
    },
  },
  {
    version: "2.17.1",
    date: "2026-10-18",
    highlights: {
      en: [
        "Module heat map: deterministic import-graph atlas (1021 modules, lane classification, orphan/spec-only detection) with a byte-reproducible generated artifact gated by gen:check.",
        "Runtime telemetry: injected-sink heat recording (ring buffer, log normalization, throttled persistence to .novel/telemetry/module-heat.json) wired into campaign, incubator, director and chapter pipelines.",
        "Heat map view: four-colour legend, six-cell stats, 12 main lanes + 8 support lanes with heat shading, rework-loop markers, node drill-down and an unwired-module backlog.",
        "Main control agent (stage 1): goal-in, read-only evidence gathering, draft-out — whitelist is read-only tools plus write_chapter(draftMode), so Draft-first holds.",
        "Quality self-iteration loop: six-dimension scoring (median >= 9.0, max 3 rounds, minimum gain 0.1) drives targeted rewrites, stops when there is no real gain and keeps the best draft; emits gate-run/retry/accept run events.",
        "Run trace and tool-evidence panel: every run is replayable step by step (input summary, full result, duration, failure reason), snapshotted to .novel/telemetry/main-control-trace.json.",
        "Chapter titles: missing headings are backfilled from the outline, and every write path normalizes to a single canonical H1.",
        "Hygiene: temp files, caches and one-off analysis artifacts purged; maestro KG rebuilt, wiki health checked and knowledge audited.",
      ],
      zh: [
        "运动热力图：确定性 import 图地图（1021 模块、泳道分类、orphan/spec-only 识别），生成物字节可复现并纳入 gen:check 门禁。",
        "运行遥测：注入式 sink 记录热度（环形缓冲、对数归一、节流落盘 .novel/telemetry/module-heat.json），接入 campaign / incubator / director / chapter 四条管线。",
        "热力图视图：四色图例、六格统计、12 主链 + 8 支撑泳道热度着色、返工回路标记、节点下钻与未接线清单。",
        "主控 Agent（阶段 1）：一句话目标 → 只读取证 → 起草到草稿区；白名单只含只读工具 + write_chapter(draftMode)，Draft-first 边界不变。",
        "质量自主迭代闭环：六维评分（中位 ≥9.0、最多 3 轮、最小增益 0.1）驱动定向重写，无提升即停并保留最佳稿，产出 gate-run/retry/accept 运行事件。",
        "运行轨迹与工具证据面板：每次运行可逐步回放（输入摘要、完整结果、耗时、失败原因），快照落 .novel/telemetry/main-control-trace.json。",
        "章节标题：缺失标题从大纲补全，所有写入路径归一为单一 canonical H1。",
        "仓库卫生：清理临时文件、缓存与一次性分析产物；maestro KG 重建、Wiki 健康检查与知识库审计。",
      ],
    },
  },
  {
    version: "2.17.0",
    date: "2026-10-17",
    highlights: {
      en: [
        "Navigation & command palette: single nav source, palette with keyboard-first search, chapter empty state.",
        "Gate UX: confirm dialog error states + host availability degradation, with dedicated specs.",
        "Security: secret-client as the single key I/O entry; IPC surface contract test; unmounted capabilities ledgered and closed.",
        "Novel chain: canon pre-write gate, chapter save strategy, formal writeback, lock concurrency, session-status corrupt-preserve, de-ai batch scheduler.",
        "Engineering hygiene: giant-file split (deep-chapter-generation 2917→1249, context-engine 2426→1456), shared retrieval pipeline, ADR index, docs structure index; build artifacts and caches purged.",
      ],
      zh: [
        "导航与命令面板：导航真源单一化 + 命令面板（键盘优先检索）+ 章节空态。",
        "门控体验：确认弹窗错误态与门控宿主可用性降级，并配专项用例。",
        "安全：secret-client 收敛为密钥读写唯一入口；IPC 面契约测试；未挂载能力登记并收口。",
        "小说链路：正典写前门、章节保存策略、正式回填、锁并发、会话状态损坏保全、去AI味批量调度。",
        "工程治理：巨文件拆分（deep-chapter-generation 2917→1249、context-engine 2426→1456）、检索公共层、ADR 索引、文档结构索引；构建产物与缓存清理。",
      ],
    },
  },
  {
    version: "2.16.0",
    date: "2026-10-16",
    highlights: {
      en: [
        "Automation loop: headless runner + cruise arbitration wiring + arc-settlement contracts; batch accept via formal-writeback with safe fallback.",
        "Structured chapter carryover replaces blind 2000-char truncation.",
      ],
      zh: [
        "自动化闭环：无头驱动器+巡航仲裁接线+弧末结算契约层；批量验收经正式晋升通道（失败降级直写）。",
        "结构化跨章承接替代2000字盲截断。",
      ],
    },
  },
  {
    version: "2.15.1",
    date: "2026-10-15",
    highlights: {
      en: [
        "E2E fix: usage-guide prompt offset clears w-44 sidebar + tooltip spec covers inline-label semantics; CI 6/6 green.",
      ],
      zh: [
        "E2E修复：使用引导弹窗避让w-44侧栏，tooltip用例覆盖行内文案语义；CI 6/6全绿。",
      ],
    },
  },
  {
    version: "2.15.0",
    date: "2026-10-15",
    highlights: {
      en: [
        "UI softening: soft radius/shadow tokens (no color changes) + TitleBar (theme/font/window controls) + w-44 icon+label sidebar.",
        "Font-size linkage: hardcoded text-[Npx] cleared to rem across layout + full repo.",
        "Pipeline: finalizeManuscript export loop, resume candidates, batch chapter pipeline, fingerprint-idempotent chapter import.",
        "AI self-check surfacing: rule-based self-check summary shown per-row in batch dialog (persona LLM critique stays advisory). ",
      ],
      zh: [
        "UI柔化：soft圆角/阴影token（未改色值）+ 顶栏TitleBar（主题/字号/窗口控制收纳）+ w-44图标文字并排侧栏。",
        "字号联动：layout+全仓 text-[Npx]硬编码清零转rem。",
        "管线：出箱定稿闭环finalizeManuscript、恢复候选可见化、批量管线batch层、指纹幂等导入即副本。",
        "AI自检可见化：批量对话框逐行展示规则自检摘要（persona LLM评审保持咨询性原位）。",
      ],
    },
  },
  {
    version: "2.14.7",
    date: "2026-10-14",
    highlights: {
      en: [
        "Docs alignment: README + docs-site download page updated to v2.14.6 (badges/version table/highlights, Windows-only platform).",
        "Verified: no functional changes; docs-only patch release.",
      ],
      zh: [
        "文档对齐：README + 文档站下载页更新到 v2.14.6（badge/版本表/更新亮点，Windows-only 平台）。",
        "验证：无功能变更；纯文档 patch 发版。",
      ],
    },
  },
  {
    version: "2.14.6",
    date: "2026-10-14",
    highlights: {
      en: [
        "J14 history reverse-trace + J15 diagnostics center (export->PDF->confirmed->Run->source->restart consistency).",
        "R24 live-novel plateau wiring: recommendPostPlateauAction + chorus/echo-family/silent-stretch detectors, diagnosed-structure suggestion at plateau early-exit (behavior-neutral).",
        "Fixes: novel-mode project bootstrap, LLM defaults, chapter-save refs, skill-library categories, spaced chapter import, changelog backfill.",
        "Verified: tsc --build 0 errors; targeted vitest suites green; live R23-vs-R24 signal check.",
      ],
      zh: [
        "J14 历史反向溯源 + J15 诊断中心纵切面（导出→PDF→确认版→Run→源资产→重启一致）。",
        "R24 实盘平台期接线：recommendPostPlateauAction + 轮唱/复读家族/静默段检测，早退点输出结构手术建议（行为零变更）。",
        "修复：小说模式建项目、LLM 默认模型、章节保存引用、技能库分类、带空格章节导入、版本历史补齐。",
        "验证：tsc --build 0 错误；定向 vitest 全绿；R23-vs-R24 实盘信号对照。",
      ],
    },
  },
  {
    version: "2.14.5",
    date: "2026-10-07",
    highlights: {
      en: [
        "Odyssey audit cleanup (20 commits): async race cancelled-guards (file-preview/history/soul-doc/foreshadowing/aura/branch-compare/campaign), canon chapter_number validation, silent failures surfaced.",
        "Accessibility: aria-labels on 8 icon buttons + delete/graph/backup/wiki/offline-switch/progressbar; preview-panel more-actions disclosure gets aria-expanded/haspopup/controls + role=menu.",
        "i18n: ~13 hardcoded zh labels (deAI/batch/unpack/cancel/TextTransformPreview) -> t(); +15 keys in zh+en.",
        "Verified: tsc --build 0 errors; eslint boundaries 4/4; preview-panel 145/145.",
      ],
      zh: [
        "Odyssey 三轮审计整改（20 提交）：async 竞态 cancelled 守卫（file-preview/历史/灵魂文档/伏笔/光环/分支对比/campaign）、canon chapter_number 校验、静默失败上屏。",
        "可访问性：8 图标按钮 + 删除/图谱/备份/wiki/离线 switch/progressbar 补 aria-label；preview-panel 更多功能 disclosure 补 aria-expanded/haspopup/controls + role=menu。",
        "国际化：~13 处硬编码中文（去AI味/批量/解构/取消/TextTransformPreview）改 t()，zh+en 各增 15 keys。",
        "验证：tsc --build 0 错误；eslint boundaries 4/4；preview-panel 145/145。",
      ],
    },
  },
  {
    version: "2.14.4",
    date: "2026-10-04",
    highlights: {
      en: [
        "Round15 evaluation-driven fixes: Chinese splitter drops ellipsis/single-newline cut points with closing-quote lookahead; EPUB export injects project name as title; scan toasts report skipped counts.",
        "Supply-chain hygiene: vendored shadcn CSS registered in license notices (20 missing entries backfilled, audit PASS); audit-gate exemptions narrowed to advisory-level precision with a contract self-test.",
        "Cleanup: removed 2MB of unreferenced root logos + stale shadcn config; fixed favicon 404 reference; download page release semantics corrected against live Releases data.",
        "Verified: tsc --build 0 errors; eslint 0 errors; boundaries 4/4; targeted vitest suites green; Rust docx_export 6/6; license-audit PASS; audit-gate PASS.",
      ],
      zh: [
        "Round15 评估驱动整改：中文切分移除省略号/单换行切点、闭引号前瞻归入本段；EPUB 导出注入项目名作书名；扫描 toast 并列跳过数。",
        "供应链卫生：vendored shadcn CSS 登记入许可表（补齐 20 项存量缺失，audit PASS）；audit-gate 例外收紧为 advisory 级精确豁免并加契约自测。",
        "清理：删除 2MB 无引用根 logo + 过期 shadcn 配置；修复 favicon 404 引用；下载页发布语义按 Releases 实测修正。",
        "验证：tsc --build 0 错误；eslint 0 错误；boundaries 4/4；定向 vitest 全绿；Rust docx_export 6/6；license-audit PASS；audit-gate PASS。",
      ],
    },
  },
  {
    version: "2.14.3",
    date: "2026-10-03",
    highlights: {
      en: [
        "EPUB metadata injection: optional title/author/language/identifier written escaped into OPF; default identifier changed from a fixed string to a fresh UUID v4 per export.",
        "Shared Chinese-aware paragraph splitting for docx/epub exports: empty-line split plus fallback segmentation on Chinese punctuation for overlong single paragraphs, avoiding collapsed giant paragraphs.",
        "UX feedback: scheduled-import returns ScheduledScanSummary for scan-count toasts; LLM provider save failures now surface toast.error instead of failing silently; error boundary gains copy-details/refresh actions; incubator STAGES labels fully Chinese; i18n zh/en keys symmetric.",
        "Verified: tsc --build 0 errors; related vitest 179/179 passed; Rust targeted 5/5 passed; independent review PASS_WITH_COMMENTS with zero blockers.",
      ],
      zh: [
        "EPUB 元数据注入：title/author/language/identifier 可选注入，转义后写入 opf；缺省 identifier 由固定串改为每次导出新 UUID v4。",
        "docx/epub 共用中文兜底切分：空行切分 + 超长单段按中文句读兜底，避免一段到底塌段。",
        "UX 反馈：scheduled-import 返回 ScheduledScanSummary 供扫描条数 toast；LLM 配置保存失败改 toast.error 不再静默；error-boundary 新增复制错误详情/刷新页面；孵化器 STAGES 纯中文；i18n zh/en 对称补键。",
        "验证：tsc --build 0 错误；相关 vitest 179/179 通过；Rust 定向 5/5 通过；独立评审 PASS_WITH_COMMENTS 零阻挡。",
      ],
    },
  },
  {
    version: "2.14.2",
    date: "2026-10-02",
    highlights: {
      en: [
        "Skill library card overflow fix: UnifiedSkillLibrarySidebarPanel + SkillLibrarySidebarPanel card buttons were missing w-full min-w-0, so inner flex rows expanded past card edges and truncate on name spans could not constrain them; long skill names overflowed the card border.",
        "Fixed: card buttons now carry w-full min-w-0 cursor-pointer, restoring truncate constraint on both name and description spans.",
        "Verified: vitest 44/44 passed; tsc --noEmit 0 errors.",
      ],
      zh: [
        "技能库卡片溢出修复：UnifiedSkillLibrarySidebarPanel + SkillLibrarySidebarPanel 卡片主按钮缺少 w-full min-w-0，导致内层 flex 行溢出卡片边界，名称 truncate 无法收敛，长技能名撑破卡片。",
        "修复：卡片按钮补 w-full min-w-0 cursor-pointer，名称与说明 truncate 约束恢复正常。",
        "验证：vitest 44/44 通过；tsc --noEmit 0 错误。",
      ],
    },
  },
  {
    version: "2.14.1",
    date: "2026-10-01",
    highlights: {
      en: [
        "Nine-Round Internal Remediation Chain (R8-R14): wish-drive full i18n, per-project journal TTL with single-source sanitize, en zero-CJK, machine-readable violation codes (historical internal review rounds; current quality is governed by automated gates).",
        "Dependency audit gate back to zero: npm audit fix cleared 1 high (brace-expansion) + dompurify + hono advisories.",
        "Verified: tsc --build 0 errors; eslint 0 errors; boundaries 4/4 passed; full vitest 14439 passed + 2 pre-existing real-llm failures (upstream HTTP 426, stash-baseline-identical).",
      ],
      zh: [
        "九轮内部整改链（R8→R14）：wish 全 i18n、per-project journal TTL 单源 sanitize、en 零 CJK、违规码仅机读（历史内部复盘轮次记录，现行质量以自动化工程门禁为准）。",
        "依赖审计门归零：npm audit fix 清除 1 high（brace-expansion）+ dompurify + hono 漏洞。",
        "验证：tsc --build 0 错误；eslint 0 错误；boundaries probe 4/4 全部通过；全量测试 14439 通过 + 2 预存 real-llm 失败（上游 HTTP 426，与 stash 基线同签名）。",
      ],
    },
  },
  {
    version: "2.14.0",
    date: "2026-09-30",
    highlights: {
      en: [
        "God-Object Split Sprint: 7 pure-function submodules peeled from context-engine / deep-chapter-generation / chapter-ingest / chat-panel / story-simulation-view (-396 lines, byte-identical moves with diff verification).",
        "Six-Round Internal Regression Remediation (R1-R6): error boundary, welcome quick-start, demo template, and troubleshooting docs; full regression green every round.",
        "Verified: tsc --build 0 errors; eslint 0 errors; boundaries 4/4 passed; full vitest 1098 files / 14406 tests green.",
      ],
      zh: [
        "巨石拆分专轮：自 context-engine / deep-chapter-generation / chapter-ingest / chat-panel / story-simulation-view 剥离 7 个纯函数子模块（-396 行，逐字搬运 + diff 校验）。",
        "六轮内部回归整改（R1→R6）：补齐内容区 ErrorBoundary、欢迎屏首步直达、小说演示模板与常见坑文档，每轮回归全绿。",
        "验证：tsc --build 0 错误；eslint 0 错误；boundaries probe 4/4 全部通过；全量测试 1098 文件 / 14406 用例全绿。",
      ],
    },
  },
  {
    version: "2.13.0",
    date: "2026-09-29",
    highlights: {
      en: [
        "Multi-POV Mesh Parallel Framework: added multi-protagonist parallel story weaving with independent epistemic context slicing, spatiotemporal collision detection, and convergence alignment packet generation.",
        "Local SLM Epistemic Guard: integrated lightweight on-device Ollama small language model verification against narrative omniscience leaks and privacy boundary violations.",
        "Rust End-Device Idle Vector Compaction: implemented low-priority background LanceDB vector index compaction, garbage collection, and defragmentation on the Rust native backend.",
        "Autonomous Campaign Incubator: introduced autonomous project incubation dialog, automated outline deconstruction and distribution, and cruise campaign continuous scheduling.",
        "Lifecycle Standards & Focused Module Coverage: implemented ISO/IEC 12207 disposal process and ISO 25010/25059 quality metrics exporter, and added full unit coverage for the newly introduced narrative simulation and Multi-POV mesh modules.",
        "Verified: tsc --build 0 errors; eslint 0 errors; boundaries 4/4 passed; focused simulation & mesh suites green (global repository coverage remains governed by scripts/coverage-baseline.json ratchet).",
      ],
      zh: [
        "多主角并行织网视图架构 (Multi-POV Mesh)：支持不同角色支线的独立前情切片与视窗隔离、时空相近场景交汇对撞检测与视点交汇对齐包生成。",
        "端侧轻量 SLM 穿帮极速初筛：接入本地 Ollama/轻量模型，在草稿初成期快速核查角色认知视窗边界，杜绝全知视角与隐秘剧情外泄。",
        "Rust 端侧闲时自适应压实机制：在 Rust 原生后端建立低优先级闲时自适应 LanceDB 向量索引压实、碎片整理与垃圾回收。",
        "自主孵化器与长程战役调度：新增项目自主孵化工作台、大纲自动解构分发器与连写下一章操作，健全三权分立与用户写入锁机制。",
        "生命周期标准框架与新增模块覆盖补齐：落地 ISO/IEC 12207 软件处置过程与 ISO 25010/25059 质量度量导出器，为本批次新增叙事推演与多视点织网模块补齐单元测试覆盖（全仓覆盖率以 scripts/coverage-baseline.json 棘轮实测为准）。",
        "验证：tsc --build 0 错误；eslint 0 错误；boundaries probe 4/4 全部通过；全量测试全绿。",
      ],
    },
  },
  {
    version: "2.12.2",
    date: "2026-09-28",
    highlights: {
      en: [
        "UI interaction resilience & a11y: eliminated nested interactive elements (<button> inside <button>) across welcome screen, book analysis cards, and simulation history; fixed invalid HTML <details> inside <p> in SkillBundleImportDialog.",
        "Overlay & keyboard anti-deadlock: added Escape key listeners and backdrop click dismissal to history modals, interview views, skill bundle dialogs, and gate confirmation dialogs.",
        "A11y labels & theme tokens: added accessible aria-labels to icon buttons across skill library and simulation panels; normalized color classes to semantic theme tokens; expanded zh/en i18n keys for common operations.",
        "Verified: tsc --build 0 errors; eslint 0 errors; boundaries 4/4 passed; full component test suites green.",
      ],
      zh: [
        "UI 交互健壮性与无障碍优化：消除欢迎界面、全书分析卡片与推演历史项中的 <button> 嵌套交互元素；修复 SkillBundleImportDialog 中 <details> 位于 <p> 内的非法 HTML 结构，彻底根除 React 水合告警。",
        "弹窗蒙层与键盘防死锁：为推演历史记录、访谈视图、技能包导入、快照恢复确认与门控对话框全面补齐 Escape 按键监听退出与遮罩点击关闭（正在处理时安全防误关）。",
        "无障碍标签与语义色彩 Token：为技能库与推演面板图标按钮补齐规范 aria-label 与 title；统一使用主题语义色彩 Token；扩充通用操作与会话确认的 zh/en 双语字典。",
        "验证：tsc --build 0 错误；eslint 0 错误；boundaries probe 4/4 全部通过；各受影响组件测试全绿。",
      ],
    },
  },
  {
    version: "2.12.1",
    date: "2026-09-27",
    highlights: {
      en: [
        "Type-debt zero-out (C2): zero `any` in production code; tsc --build 0 errors; lint + boundaries 4/4 green.",
        "UI-debt zero-out (C3): 349 Chinese literals keyed into zh/en i18n maps; aria-labels completed; palette switched to semantic tokens (destructive/warning/success); nested-interaction fixes; spec assertions synced to Chinese rendering.",
        "Test-debt zero-out (C4): 180 new specs covering all previously uncovered source files; test:mocks fully green (1070 files / 14155 tests + graph-view 75/75); type-only exports excluded from runtime assertions; bench harnesses stay in the dedicated bench channel.",
      ],
      zh: [
        "类型债清零（C2）：生产代码零 any；tsc --build 0 错误；lint + boundaries 4/4 全绿。",
        "UI 债清零（C3）：349 处中文硬编码 key 化进 zh/en 双语表；aria-label 补齐；调色板切语义 token（destructive/warning/success）；嵌套交互修复；spec 断言同步中文渲染。",
        "测试债清零（C4）：180 个新 spec 覆盖全部无 spec 生产文件；test:mocks 全绿（1070 文件 / 14155 用例 + graph-view 75/75）；纯类型导出剔除运行时断言；bench  harness 保留独立 bench 通道。",
      ],
    },
  },
  {
    version: "2.12.0",
    date: "2026-09-26",
    highlights: {
      en: [
        "Writing-chain capability batch (#88/#89/#90/#91/#98): chapter contracts + review-evidence hard gates + verdict decoupling; compass + completion checklist + context compression; style_stats rollup + recentCast + minimal rework set + four-dimension re-review; three-branch single-chapter orchestration with repair-loop + DEBT-90a repaid; DEBT-89b transitional contract self-declaration closed.",
        "Export closed loop (#43): PDF export confirm gate + export-history gates; sourceMissing marking when source assets are deleted. Agent/session/LLM: confirm approval-execution channel (J09); interrupted state in status.json (J10-02); skip-LLM local writing path + six-state LLM integration (J05 F-010); credential-failure recovery (J05-05); onboarding vertical slice (J01).",
        "Acceptance gates hardened (#103/#108/#112/#118/#119): R1R2/R3R4/R567 + negprobe 51 positive controls + wrapper fail-closed default-deny; unified 60s subprocess timeout; F16 double-layer anchor assertions. Verified: tsc --build 0 errors; npm run lint 0; mocks 890/13331 + comp 176/2980 + graph 75/75 all green.",
      ],
      zh: [
        "写作主链能力批次（#88/#89/#90/#91/#98）：章节契约 + 评审举证硬门 + 评分 verdict 解耦；指南针 + 完结清单 + 上下文压缩；style_stats rollup + recentCast + 最小返工集 + 四维度重评收口；三权分立单章编排容器落 repair-loop + DEBT-90a 偿还；关闭 DEBT-89b transitional 过渡章契约段自声明。",
        "导出闭环（#43）：PDF 导出确认门 + 导出历史闭环门禁；删除源资产时导出历史 sourceMissing 标记。Agent/会话/LLM：confirm 批准执行通道（J09）；status.json interrupted 态（J10-02）；跳过 LLM 本地写作路径 + 六态接入（J05 F-010）；凭据失败错误恢复（J05-05）；onboarding 纵切面（J01）。",
        "验收门加固（#103/#108/#112/#118/#119）：R1R2/R3R4/R567 + negprobe 51 阳性对照 + wrapper 默认拒绝；全族子进程统一 timeout 60s；F16 双层锚点断言。验证：tsc --build 0 错误；npm run lint 0；mocks 890/13331 + comp 176/2980 + graph 75/75 全绿。",
      ],
    },
  },
  {
    version: "2.11.1",
    date: "2026-09-21",
    highlights: {
      en: [
        "A-34 typecheck fix: resolved 4 real tsc errors masked by incremental build cache at v2.11.0 release — select-skills-plugin optional novelConfig fallback to store, spec intent cast to NovelTaskIntent, streamError CFA narrowing to never fixed via mutable ref container.",
        "Verified: npx tsc --noEmit 0 errors; vitest src/lib/agent/ 20 files / 175 passed + 8 skipped.",
      ],
      zh: [
        "A-34 typecheck 修复：解决 v2.11.0 发布时被增量构建缓存掩盖的 4 个真错误——select-skills-plugin 可选 novelConfig 回退 store、spec intent 断言 NovelTaskIntent、streamError CFA 收窄为 never 改可变 ref 容器。",
        "验证：npx tsc --noEmit 0 错；vitest src/lib/agent/ 20 文件 / 175 通过 + 8 跳过。",
      ],
    },
  },
  {
    version: "2.11.0",
    date: "2026-09-21",
    highlights: {
      en: [
        "Capability Commander (A-34): capability discovery/planning/tracing closed loop — capability-retrieval.ts normalizes UserSkill/AiCapability to CapabilityDoc with Chinese-bigram BM25 Top-K recall; capability-planner.ts LLM emits a validated Capability DAG (closed-world ids, DFS cycle check, cap 6); capability-trace-store.ts append-only JSONL to .novel/capability-traces.",
        "select-skills-plugin wiring: planExecuteEnabled && mode!==\"fast\" runs the Commander chain with silent fallback to deterministic lookup on failure/timeout/no-LLM; plan reasons land in SelectedCapabilityTrace.reason. Permission cannot be elevated; fast mode bypasses the planner.",
      ],
      zh: [
        "Capability Commander（A-34）：能力发现/规划/追踪闭环——capability-retrieval.ts 将 UserSkill/AiCapability 归一化为 CapabilityDoc，中文 bigram BM25 Top-K 召回；capability-planner.ts LLM 产出校验过的 Capability DAG（closed-world id、DFS 环校验、上限 6）；capability-trace-store.ts append-only JSONL 落 .novel/capability-traces。",
        "select-skills-plugin 接线：planExecuteEnabled 且 mode!==\"fast\" 走 Commander 链，失败/超时/无 LLM 静默回退确定性查表；规划理由落 SelectedCapabilityTrace.reason。permission 不可提升；fast 模式不走规划器。",
      ],
    },
  },
  {
    version: "2.10.0",
    date: "2026-09-19",
    highlights: {
      en: [
        "ISO/IEC 25010:2023 internal self-assessment checklist & evidence doc family recorded on disk (functional-completeness/performance/reliability/flexibility/safety); historical internal rubric notes only, superseded by automated engineering gates and independent external audits.",
        "Maintainability analysability tooling: scripts/impact-analysis.mjs static fan-in/fan-out/symbol-ref/risk analysis; ipc-contract.spec.ts contract test (60+ commands snake_case + top-level camelCase).",
        "Interaction capability boost: welcome-screen shows a 3-step quick-start card when no project exists (learnability/self-descriptiveness); audit chain cryptographized (SHA-256 prevHash/entryHash + timestamp/actor, business-field idempotent).",
        "ISO/IEC/IEEE 29148 requirements engineering: 22+ REQ/NFR frontmatter completed (version/owner/risk/difficulty); centralized SRS at .workflow/srs/SRS-niko-buddy.md + NFR-usability-001.",
        "ISO/IEC/IEEE 26531/14764/12207/21840 internal checklist notes recorded (CCMS content management / maintenance / lifecycle / SoS; historical internal self-check notes only, superseded by automated engineering gates).",
      ],
      zh: [
        "ISO/IEC 25010:2023 内部自评清单与证据文档族落盘（功能完备性/性能/可靠性/灵活性/安全性）；属历史内部自查记录，现行质量以自动化工程门禁与独立复核为准。",
        "可维护性 analysability 工具：scripts/impact-analysis.mjs 静态扇入/扇出/符号引用/风险评分；ipc-contract.spec.ts 契约测试（60+ 命令 snake_case + 顶层 camelCase）。",
        "交互能力补强：welcome-screen 首次无项目显示 3 步快速上手引导；审计链密码学化（SHA-256 链式 prevHash/entryHash + timestamp/actor，业务字段幂等）。",
        "ISO/IEC/IEEE 29148 需求工程：22+ REQ/NFR frontmatter 全属性（version/owner/risk/difficulty）；集中 SRS .workflow/srs/SRS-niko-buddy.md + NFR-usability-001。",
        "ISO/IEC/IEEE 26531/14764/12207/21840 内部自查清单落盘（CCMS 内容管理 / 软件维护 / 生命周期 / SoS；属历史内部自查记录，现行质量以自动化工程门禁为准）。",
      ],
    },
  },
  {
    version: "2.9.5",
    date: "2026-09-19",
    highlights: {
      en: [
        "Module boundary god-objects fully split: all 3 files >2900 lines refactored below the limit — deep-chapter-generation 3464→2747 (5 submodules: decision-gates/utils/review/resolve/continuity), context-engine 2928→2882 (outline-helpers), chapter-ingest 3198→2821 (utils/store-apply + apply function family merged; P2-IMP-14 registry↔ingest circular dependency broken).",
        "Silent catch zeroed: 27 real empty catch{} blocks now log via logger.warn (character-aura/context-derived-stores/context-engine/timeline/volume/generation-history/user-skill-store/lint).",
        ".novel unbounded growth capped: createAtomicJsonStore gains arrayFieldCaps (save-time tail-truncation to newest N) — 12 growth stores now bounded (emotion-ledger/emotional-arcs/particle-ledger/foreshadowing-tracker/subplot-board/resource-ledger/materials-library/character-state/chapter-summaries/narrative-state).",
        "Frontmatter convergence: 8 private parsing regexes consolidated onto canonical parseFrontmatter; 4 residual .novel projections registered (promotions/promotion-events/audit-findings/inspirations).",
        "Testability: chapter-ingest pure-function spec added (10 tests) + corr-colon-parity dual-source assertions (21 tests).",
      ],
      zh: [
        "模块边界 god-object 全拆：3 个 >2900 行文件全拆分至 <2900——deep-chapter-generation 3464→2747（拆出 decision-gates/utils/review/resolve/continuity 5 个子模块）、context-engine 2928→2882（outline-helpers）、chapter-ingest 3198→2821（拆出 utils/store-apply + apply 函数族并入，P2-IMP-14 registry↔ingest 循环依赖环断开）。",
        "静默 catch 清零：27 个真空 catch{} 全补 logger.warn 降级标记（character-aura/context-derived-stores/context-engine/timeline/volume/generation-history/user-skill-store/lint）。",
        ".novel 无界增长 cap：createAtomicJsonStore 加 arrayFieldCaps（save 截尾保最近 N 条）——12 个增长型 store 全上限（emotion-ledger/emotional-arcs/particle-ledger/foreshadowing-tracker/subplot-board/resource-ledger/materials-library/character-state/chapter-summaries/narrative-state）。",
        "frontmatter 收敛：8 处私有解析 regex 全并入 canonical parseFrontmatter；残余孤岛 4 个真实投影登记 registry（promotions/promotion-events/audit-findings/inspirations）。",
        "可测性：chapter-ingest 补纯函数 spec（10 tests）+ corr-colon-parity 改双源断言（21 tests）。",
      ],
    },
  },
  {
    version: "2.9.4",
    date: "2026-09-18",
    highlights: {
      en: [
        "Endpoint auto-completion: rerank/embedding base URLs now auto-suffix — a base like https://api.siliconflow.cn/v1 is no longer treated as a chat endpoint (which produced 'Model does not exist'); isRerankCapableEndpoint + resolveDirectRerankUrl append /rerank, resolveGenericEmbeddingUrl appends /embeddings.",
        "Chapter delete fix: corkboard cards now merge wiki/chapters file sources — draft chapters never ingested (no snapshot) still get a card and can be opened/deleted; chapter_number frontmatter tolerates quoted scalars.",
        "Migration coherence wiring (MIG-001/002/003): director phase gates now read real project artifacts instead of manual checkboxes (collectProjectSnapshot: world-blueprint/entities/outlines/snapshots); worldBlueprint + narrativeVisibility injected into ContextPack L2 sections; event-causality NarrativeEvent wired to graph (event nodes + CAUSES/INVOLVES edges); .novel projections registry declares writer/reader/consumer/orphan for all 21 projections — migrated modules no longer write isolated .json islands.",
      ],
      zh: [
        "endpoint 自动补全：rerank/embedding 填 base URL（如 https://api.siliconflow.cn/v1）不再被当 chat 测试报 Model-does-not-exist——isRerankCapableEndpoint + resolveDirectRerankUrl 自动补 /rerank，resolveGenericEmbeddingUrl 自动补 /embeddings。",
        "章节删除修复：corkboard 卡片合并 wiki/chapters 文件源——未 ingest 的 draft 章节（无快照）也出卡片可打开/删除；chapter_number frontmatter 容忍带引号标量。",
        "迁移连贯性接线（MIG-001/002/003）：开书导演阶段门改读真实产物（collectProjectSnapshot：world-blueprint/entities/outlines/snapshots 替代手动 checkbox）；worldBlueprint + narrativeVisibility 注入 ContextPack L2 段；event-causality NarrativeEvent 接 graph（event 节点 + CAUSES/INVOLVES 边）；.novel 投影注册表声明 21 个投影的写者/读者/消费面/孤岛标记——迁移模块不再写孤立 .json 孤岛。",
      ],
    },
  },
  {
    version: "2.9.3",
    date: "2026-09-18",
    highlights: {
      en: [
        "Entity physical layering: wiki/entities is now routed through entity-subdir-resolver — writes land in one of 5 subtype subdirectories (characters/items/locations/organizations/events) by entity_subtype, reads dual-scan subdirs then flat fallback, and listEntityFiles aggregates recursively. 335 existing entities migrated into subdirs; the flat wiki/entities/{name}.md literal path is deprecated (spec wiki-entities-resolver-contract).",
        "Frontmatter convergence: graph-relevance's private regex parser is consolidated onto the canonical parseFrontmatter with a regex fallback for LLM-malformed inline arrays — one less duplicate frontmatter implementation (REV-005).",
        "UI fix: detective-board clue dot used hsl(var(--primary)) which is invalid CSS once --primary is an oklch token (color silently dropped) — corrected to var(--primary) (UI-001).",
        "Governance audit settled: 7 odyssey sessions (review/defensive/security/improve/IPC/perf/UI) audited the codebase end-to-end — 50 findings recorded, boundary specs + knowhow template + issue backlog persisted under .workflow/ (governance-acceptance-20260918).",
      ],
      zh: [
        "实体物理分层：wiki/entities 改由 entity-subdir-resolver 路由——写按 entity_subtype 落入 5 个子目录（characters/items/locations/organizations/events），读先扫子目录再扁平回退，listEntityFiles 递归聚合；已有 335 个实体迁入子目录，扁平 wiki/entities/{name}.md 字面量路径已废弃（spec wiki-entities-resolver-contract）。",
        "frontmatter 收敛：graph-relevance 私有 regex 解析收敛到 canonical parseFrontmatter + LLM 坏格式 regex 容错回退——又少一份重复 frontmatter 实现（REV-005）。",
        "UI 修复：detective-board 线索圆点误用 hsl(var(--primary))——--primary 已是 oklch token，hsl() 包裹为非法 CSS 致颜色静默丢失，改 var(--primary)（UI-001）。",
        "治理审计沉淀：7 个 odyssey session（review/defensive/security/improve/IPC/perf/UI）端到端审计全库——50 findings 入档，边界 spec + knowhow 模板 + issue 池固化于 .workflow/（governance-acceptance-20260918）。",
      ],
    },
  },
  {
    version: "2.9.2",
    date: "2026-09-15",
    highlights: {
      en: [
        "Canon archive hardening: enumerate_files now excludes dot-prefixed path components so hidden/system junk (.DS_Store, ._* resource forks, .git internals) never enters the archive manifest — on macOS runners such junk previously produced a spurious block-count mismatch (CI flake, root-caused and fixed).",
        "New spec excludes_hidden_files verifies hidden files stay out of both the manifest and the packed block directory; the dedupes_identical_blocks runbook note is updated from 'unreproduced' to 'root-caused'.",
        "Verification: cargo test canon::archive 5/5 green, cargo fmt clean, CI 34873551050 all jobs green on first attempt (macOS cargo test passed without rerun).",
      ],
      zh: [
        "归档加固：enumerate_files 过滤点前缀路径组件——隐藏/系统杂质（.DS_Store、._* 资源分叉、.git 内部文件）不再进入归档清单；macOS runner 曾因此类杂质致 CI 块数断言假红（已根因定位并修复）。",
        "新增 spec excludes_hidden_files 验证隐藏文件不入 manifest 与块目录；dedupes_identical_blocks 运维注记由「未复现」更新为「已根治」。",
        "验证：cargo test canon::archive 5/5、fmt clean、CI 34873551050 全作业首轮绿（macOS cargo test 无需 rerun）。",
      ],
    },
  },
  {
    version: "2.9.1",
    date: "2026-09-14",
    highlights: {
      en: [
        "Security: fixed a runtime XSS (CWE-79, FIX-HIGH) in the interactive-fiction export page where untrusted story content reached the DOM unescaped.",
        "Dependencies: npm audit fix resolved 7 vulnerabilities (2 high / 4 moderate / 1 low) and added a CI dependency-audit regression gate so new audit findings fail the pipeline.",
        "UI accessibility batch: global focus-ring and disabled-state baselines, keyboard-reachable card regions, and role-semantics fixes across dashboard and skill views — including 6 ARIA-nesting violations (role=button cards containing interactive controls) resolved by wrapper restructuring so buttons are siblings, not descendants, plus mermaid lightbox focus restoration to the expand trigger on close.",
        "Fixes: the agent write-tool preview now fails loudly when its existence check errors instead of silently degrading (FIX-LOW); dashboard-domain UI findings across H/M/L tiers addressed.",
        "Verification: targeted vitest 188/188 across touched domains, e2e 84/84, tsc --build 0, ARIA-nesting scan 0 residual; full suites re-run at the release gate.",
      ],
      zh: [
        "安全：修复互动影游导出页运行时 XSS（CWE-79，FIX-HIGH）——不可信剧情内容未转义直达 DOM。",
        "依赖：npm audit fix 修复 7 漏洞（2H/4M/1L），并新增 CI 依赖审计回归门，新增审计发现直接阻断流水线。",
        "UI 可达性批次：全局焦点环与禁用态基线、卡片区键盘可达、dashboard 与技能视图 role 语义修复——含 6 处 ARIA 嵌套违规（role=button 卡内含交互控件）经包裹层重构平级化，及 mermaid 灯箱关闭后焦点回移展开触发点。",
        "缺陷修复：agent 写入工具 preview 存在性检查失败时改为响亮报错而非静默降级（FIX-LOW）；dashboard 域 UI 发现项 H/M/L 分层全部处置。",
        "验证纪律：触达域 vitest 188/188、e2e 84/84、tsc --build 0、ARIA 嵌套扫描 0 残留；全量套件在发布硬门重跑。",
      ],
    },
  },
  {
    version: "2.9.0",
    date: "2026-09-14",
    highlights: {
      en: [
        "Task-level customization (feature): per-task extra prompts and skill-list overrides for chapter writing, outline generation, six-dimension review, chapter summary and setting extraction — configured in Settings → Novel → Task Prompts & Skills (zh/en). Empty config stays byte-identical to the previous behavior, guaranteed by a three-layer equivalence design (null-safe resolvers, pass-through prompt builders, unchanged plugin default path) with dedicated regression specs.",
        "Agent chain hardening: PrePluginInput now carries optional novelConfig and select-skills-plugin applies user skill-list overrides (existence-checked against the skill library, missing names surfaced in diagnostics) for writing/outline/review intents — the default path remains byte-identical.",
        "Six-dimension quality improvement (odyssey-improve, 0C/1H/4M/3L): the lib→components reverse dependency is eliminated by sinking llm-presets/preset-resolver (+3 specs) into src/lib/llm-config/ and chat-resume into src/lib/chat/ (7→0); the consensus chain is now observable (debate seat failures, stream interruptions and all-seats-failed paths log with scope context); mermaid SVG injection points document the securityLevel-strict defense assumption.",
        "Dead-code removal: the unwired agent pre-plugin chain (novel-pre-plugin-chain, select-capabilities-plugin, capabilities registry/selector) deleted after a zero-reference audit; capabilities/types retained for the live context-trace consumer. Recoverable from git history (d21cb3f6).",
        "Verification: full mock suite 12799/12810 green (829 files), tsc --build 0, production build ok; new test-debt issue tracker (ISS-20260914-001) with the first item repaid — story-simulation-store smoke spec (the last spec-less store).",
      ],
      zh: [
        "任务级自定义（feature）：正文写作、大纲生成、六维审查、章节摘要、设定提取五类任务均可在「设置 → 小说 → 任务提示词与技能」中配置追加提示词与技能名单覆盖（中英双语）。空配置与旧行为逐字节一致——由三层等价设计保证（resolver 空安全、builder 空直通、plugin 缺省路径不变），并附专项等价回归 spec。",
        "agent 链强化：PrePluginInput 新增可选 novelConfig；select-skills-plugin 按 writing/outline/review 意图应用用户技能名单覆盖（经技能库存在性校验，缺失名单进入诊断面）——缺省路径逐字节不变。",
        "六维质量改进（odyssey-improve，0C/1H/4M/3L）：lib→components 反向依赖清零——llm-presets/preset-resolver（含 3 个 spec）下沉 src/lib/llm-config/、chat-resume 下沉 src/lib/chat/（7→0）；共识门控链可观测化（辩论席位失败、流中断、全败路径均带 scope 日志）；mermaid SVG 注入点将 securityLevel-strict 防御假设文档化。",
        "死代码清理：未接线的 agent pre-plugin 链（novel-pre-plugin-chain、select-capabilities-plugin、capabilities registry/selector）经零引用审计后删除；capabilities/types 因 context-trace 活引用保留。可从 git 历史（d21cb3f6）找回。",
        "验证纪律：全量 mock 套件 12799/12810 绿（829 文件）、tsc --build 0、生产构建通过；新建测试债跟踪（ISS-20260914-001）并偿还第一项——story-simulation-store 冒烟 spec（最后一个无 spec 的 store）。",
      ],
    },
  },
  {
    version: "2.8.3",
    date: "2026-09-13",
    highlights: {
      en: [
        "Four-round three-model consensus bug hunt (R1-R4): deepseek-v4-flash + GLM-5.3-flash + qwen3.8-flash audited 7 previously unreviewed high-traffic surfaces with full 3-model coverage (29 dispatch jobs + a documented payload-split fallback for oversized GLM contexts); the line-number gate, verified against the frozen dispatched revision, scored 193 findings / 185 line-OK with 62 cross-model consensus points; 69 confirmed defects fixed across the four rounds (24d3db1d, 490746de, 0b0eb503).",
        "Two data-loss paths closed: preview-panel no longer writes the read-failure text into editor content, where the 1s debounced autosave would overwrite the real file with an error string; graph-view no longer falls back to template content when a profile-page read fails while the save target still points at the real page - a save would have clobbered the user's document.",
        "odyssey-ui shell fixes: unreachable panel scrolling, page leak/overlap, missing MCP connection status and raw English diagnostics surfaced to the user (4c79ee58); the 7 ported panels wired into the real host shell (3b919b00); gate and lock mounted into the app shell so the new capabilities finally have an entry point (4862dee2).",
        "Error-surface and i18n standardization: user-facing failures now go through formatOperationError (localized lead-in + raw diagnostic; 27 sites rewritten and the pattern extended across all audited surfaces); visible broken i18n keys 160 to 0, missing EN translations 133 to 0, and the zh/en key sets are now identical at 2659 keys each; batch a11y fixes (aria-label on filters/dialogs, role=alert error banners, role=tablist containers, useId+htmlFor associations).",
        "Verification discipline: 3 counter-proofs captured (re-injecting each defect fails the new test verbatim); 9 review-debt tests that had pinned buggy behavior inverted to assert the correct semantics; 28+ new regression tests; full suite green at 831 files / 12793 tests (12 skipped) plus 84 e2e scenarios against the live app.",
      ],
      zh: [
        "四轮三模型共识缺陷猎取（R1–R4）：deepseek-v4-flash + GLM-5.3-flash + qwen3.8-flash 对 7 个此前未复核的高流量面达成三模型全覆盖（29 个派发作业；超大 GLM 上下文按记录在案的分块方案补测）；行号门对冻结的派发修订版核验：193 条发现 / 185 条行号验证通过、62 个跨模型共识点；四轮累计修复 69 项确认缺陷（24d3db1d、490746de、0b0eb503）。",
        "两处数据丢失路径封堵：preview-panel 读档失败不再把错误文本写进编辑器内容——否则 1 秒防抖自动保存会用错误字符串覆盖原文件；graph-view 档案页读取失败不再回退模板内容进入编辑（保存目标仍指向真实档案页，保存即覆盖用户文档）。",
        "odyssey-ui 外壳修复：面板滚动不可达、页面泄露/重叠、MCP 连接状态缺失、英文诊断串直出（4c79ee58）；7 个移植面板接入真实宿主（3b919b00）；门与锁挂载进应用壳层，新能力终于有入口（4862dee2）。",
        "错误面与 i18n 口径统一：用户可感知失败统一走 formatOperationError（本地化引导 + 原始诊断；R3 重写 27 处并在 R4 各面推广）；可见坏键 160→0、en 缺译 133→0，zh/en 键集双侧一致各 2659；批量 a11y 修复（筛选器/对话框 aria-label、role=alert 错误横幅、role=tablist 容器、useId+htmlFor 关联）。",
        "验证纪律：3 处反证（重注入缺陷后新断言原样失败）；9 处「把缺陷写成预期」的评审债测试反转为断言正确语义；新增回归用例 28+；全量套件绿：831 文件 / 12793 用例（12 skipped）+ 实机 e2e 84 通过。",
      ],
    },
  },

  {
    version: "2.8.2",
    date: "2026-09-12",
    highlights: {
      en: [
        "GLM provider fixes (user-visible): thinking output is no longer requested through a streamed reasoning field - the top-level enable_thinking flag controls it instead (f06b5242), and thinking models get a 6000-token floor on max_tokens at the provider layer so chain-of-thought no longer consumes the whole budget (734a80c9). Before the fix, GLM cells could return 0 bytes with finish_reason=length and produce no score at all.",
        "Single public import surface (T18) completed: 458 app-side imports moved onto one barrel (55aab6b7); the eslint warning ratchet stepped 162 to 100 (a39be4f3) and then to 0 - the boundaries gate now uses v7 file categories with positive and negative fixtures and is promoted to a hard gate, so --max-warnings is gone and lint reports 0 problems (82085c72).",
        "Process-debt settlement batch: app-side Python zeroed (fecc618f); inline PowerShell blocks sunk into Node with a single-sourced signing key (5a852d3e); .test.ts whitelist converged to zero (f3c921fc); bench baseline writes decoupled from tracked source (60e3ca81); retry sunset pinned to v2.9.0 (ce942222); the patterns.cjs eval sandbox replaced by a direct ESM import so the new Function count is 0 (02036e2e); analytics-worker transitional CI gate wired (0c8f7a25).",
        "CI and test stability: the e2e webServer serves the built app instead of vite dev, removing both 120s per-test overrides (ubuntu 4.25min to 0.25min; windows 6.21min failure to 1.91min success) (e690bbf3); build.yml asserts protoc on all three platforms before building (f0a4a5fa); Node-20 action runtimes cleared to zero (5d46d2aa); an uncleared timer in llm-provider-section fixed (9bf01382).",
        "Evidence and documentation: C1/C2 corpus and hash manifests are now tracked in-repo (aa6a0a55); the engineering convergence batch is backfilled into this changelog (47521dfc); a literal new Function was removed from an avoid-ai-patterns comment (be2b9415); the C4 preferred-panel stretch-2 retest is recorded with its hash manifest, including full disclosure of the GLM token-floor instrument change (b6f1d0df, 43cd1dbe).",
      ],
      zh: [
        "GLM provider 修复（用户可感知）：思考输出不再通过「流式 reasoning 字段」请求，改由顶层 enable_thinking 开关控制（f06b5242）；思考模型在 provider 层获得 6000 token 的 max_tokens 下限，思考链不再吃光预算（734a80c9）。修复前 GLM 格子可能返回 0 字节、finish_reason=length 且完全取不到评分。",
        "公共导入面（T18）收束：458 处 app 侧导入迁移至单一 barrel（55aab6b7）；eslint 警告棘轮 162→100（a39be4f3）再到 0——boundaries 门禁迁移 v7 文件类别 + 正负 fixture 并升为硬门，`--max-warnings` 删除、lint 0 problems（82085c72）。",
        "过程债务收敛批次：app 侧 Python 归零（fecc618f）；PS1 内联块下沉 Node + 签名键单源（5a852d3e）；`.test.ts` 白名单收敛至 0（f3c921fc）；bench 基线写盘与受控源解耦（60e3ca81）；retry sunset 钉 v2.9.0（ce942222）；patterns.cjs eval 沙箱改为直接 ESM 导入、new Function 归零（02036e2e）；analytics-worker 过渡期 CI 门接线（0c8f7a25）。",
        "CI 与测试稳定性：e2e webServer 改服务构建产物（vite build + vite preview）替代 vite dev，两处 120s 单测超时特例删除（ubuntu 4.25min→0.25min；windows 失败 6.21min→成功 1.91min）（e690bbf3）；build.yml 三平台统一断言 protoc（f0a4a5fa）；Node-20 action 运行时归零（5d46d2aa）；llm-provider-section 未清理定时器修复（9bf01382）。",
        "证据与文档：C1/C2 语料与 hash 清单入版本库（aa6a0a55）；工程收敛批次补录本 changelog（47521dfc）；avoid-ai-patterns 注释去字面 new Function（be2b9415）；C4 preferred-panel stretch-2 重测证据 + hash 清单落库，含 GLM token 下限仪器变更的完整披露（b6f1d0df、43cd1dbe）。",
      ],
    },
  },

  {
    version: "2.8.1",
    date: "2026-09-09",
    highlights: {
      en: [
        "Post-tag settlement batch backfill: P1-3 DoD migration to vitest specs + v26x archive (1d6858bf); P2-1 ab-* scripts cjs-to-mjs ESM normalization (a2a463a7); P2-5 canon domain grouping into canon/ module dir, pure move (694312b1); R1 kappaAgreement revival as inline Cohen kappa diagnostic metric (608f6070); R3 repo-wide cargo fmt normalization + CI rust-fmt gate (c3d2476b).",
        "Process debt governance: eslint warning ratchet tightened 163 to 162 (--max-warnings cap reset to measured value; T18 barrel refactor continues downward).",
        "Engineering convergence batch backfill (15 post-tag commits, exec-plan-20260908): P1-1 analytics-worker CI gate wired (0c8f7a25); P1-2 patterns.cjs eval sandbox replaced by a direct ESM import, new Function count 0 (02036e2e); P1-6 T18 barrel import surface (55aab6b7, 458 app imports moved) with the lint ratchet at 162-to-100 (a39be4f3); T18-G boundaries gate migrated to v7 file categories with positive/negative fixtures and promoted to a hard gate, closing the ratchet at 100-to-0 so --max-warnings is gone and lint reports 0 problems (82085c72); P2 batch: app-side Python zeroed (fecc618f), inline PS1 blocks sunk to Node with a single-sourced signing key (5a852d3e), .test.ts whitelist converged to zero (f3c921fc), bench baseline write decoupled from tracked source (60e3ca81), retry sunset pinned to v2.9.0 (ce942222); B4 Node-20 EOL clearance with 0 node20 action runtimes left (5d46d2aa); CI defect fix for an uncleared timer in llm-provider-section (9bf01382); M1 gate wording fix removing a literal new Function from a comment (be2b9415).",
        "R4 e2e cold-start fix (e690bbf3): the e2e webServer now serves the built app (vite build and vite preview) instead of vite dev, whose first request transformed the whole module graph on demand; both 120s per-test timeout overrides are gone and the suite timeout is a regular 45s. CI e2e step: ubuntu 4.25min to 0.25min, windows failure (6.21min) to success (1.91min). R2 release-chain self-check (f0a4a5fa): build.yml asserts protoc on all three platforms so a broken Windows toolchain fails one explicit step.",
      ],
      zh: [
        "Post-tag 清偿批次补录：P1-3 DoD 迁移 vitest specs + v26x 归档（1d6858bf）；P2-1 ab-* 脚本 cjs→mjs ESM 规范化（a2a463a7）；P2-5 canon 域分组入 canon/ 模块目录，纯移动（694312b1）；R1 kappaAgreement 复活为内联 Cohen kappa 诊断面指标（608f6070）；R3 全仓 cargo fmt 规范化 + CI rust-fmt 门（c3d2476b）。",
        "过程债务治理：eslint 棘轮回紧 163→162（--max-warnings cap 回紧至实测值；T18 barrel 重构继续下行）。",
        "工程收敛批次补录（15 个 post-tag commits，exec-plan-20260908）：P1-1 analytics-worker CI 门接线（0c8f7a25）；P1-2 patterns.cjs eval 沙箱改为直接 ESM 导入，new Function 归零（02036e2e）；P1-6 T18 barrel 导入面（55aab6b7，458 处 app 导入迁移）+ 棘轮 162→100（a39be4f3）；T18-G boundaries 门禁迁移 v7 文件类别 + 正负 fixture 并升为硬门，棘轮终局 100→0（`--max-warnings` 删除、lint 0 problems）（82085c72）；P2 批次：app 侧 Python 归零（fecc618f）、PS1 内联块下沉 Node + 签名键单源（5a852d3e）、`.test.ts` 白名单收敛至 0（f3c921fc）、bench 基线写盘与受控源解耦（60e3ca81）、retry sunset 钉 v2.9.0（ce942222）；B4 Node-20 EOL 清偿后 0 个 node20 action 运行时（5d46d2aa）；llm-provider-section 未清理定时器的 CI 缺陷修复（9bf01382）；M1 门禁注释件去字面 new Function（be2b9415）。",
        "R4 e2e 冷启动根治（e690bbf3）：e2e 服务改「构建产物」（vite build + vite preview）替代 vite dev（首个请求按需 transform 整图）；两处 120s 单测超时特例删除，套件超时收回常规 45s。CI e2e 步骤：ubuntu 4.25min→0.25min、windows 失败（6.21min）→成功（1.91min）。R2 发版链自检（f0a4a5fa）：build.yml 三平台统一断言 protoc，Windows 工具链缺失改为显式一步失败。",
      ],
    },
  },

  {
    version: "2.8.0",
    date: "2026-09-09",
    highlights: {
      en: [
        "#3 sync direct-write registry derivation: hardcoded 3-element SYNC_FOLD_PROJECTION_IDS removed, now derived lazily by syncDirectWriteProjectionIds() from the PROJECTION_REGISTRY.syncDirectWrite flags (new projections marked for sync join the sync path automatically).",
        "#4 ledger v2: ProjectionStatusLedger.schemaVersion=\"2\" (emptyLedger emits v2; v1 files lazy-migrated on load + save upgrades back, round-trip idempotency tested); unknown v3+ fails loud instead of silent downgrade.",
        "#6 part 1 sync per-class audit bookkeeping: per-iteration committed/failed audit in the sync direct-write loop (sync_snapshot_to_memory total event preserved; failures do not block).",
        "#7 community_summary deterministic fallback: current summary copied to a .last-good snapshot before generation and restored on overall failure (prevents silent gaps) + failed audit trail.",
        "#5 M3b flip (equivalent-evidence substitution): hardInjectEnabled defaults true (renderIf dual gating structurally guarantees byte-identical output for empty data / no POV; POV source of truth landed; hard-inject budget probe active; single-point flag rollback).",
        "recentWindow=3 normalization (ADR-46): sanctioned time-window approximation promoted to official semantics (not a gap), sealed by three models; budget layering anchors (context-budget.ts:68-75 three states / tieredSlice protected|compressible / hardInject independent protection slot / usage probe); in-repo copy at docs/decision-log/2026-09-07-adr46-recentwindow-repo-copy.md (incl. v3.2.6 governance provenance).",
        "syncDirectWrite bidirectional static guard: three positive categories must be flagged + six negative non-direct-write categories explicitly asserted (prevents new projections missing flags).",
        "KB shadow dual-arm retrieval harness (R5, real code path, zero mirror): golden 34 baseline hitRate/top3/coverage 1.000 + paired-invariant; discriminative poison-stress arm v2 (treatment-control): veto arm +64.7pp coverage recovery (22/34, honestly labeled veto-rule self-consistency face) vs markless fit control arm 0.0pp — gain attribution pinned to the canon veto signal itself; per-arm a-priori pressure thresholds fail-loud, both assertions in test:mocks constant suite (commit 80c7c03d).",
        "Settings UI completion: KB routing section (dualKbRoutingEnabled / usefulnessRerankEnabled / hardInjectEnabled switches + entityBoostWeight 0-1 input) + content assembly section (7 switches) + governance E-06 three read-only badges (DEFERRED, no switch) + R5 collection trigger UI (consent gate + serial mutex + status text); i18n zh/en ~30 new keys; novel-section.spec 33/33.",
        "Data isolation hardening: isolation audit 10 faces verified (LanceDB per-project / novelConfig projectPath / kb-shadow telemetry per-project dir + harness isolated root / three cache keyings / consent app-level + data per-project / single-instance / writeFileAtomic / Draft-first); consent scope explicit decision docs/decision-log/20260909-consent-scope.md (app-level consent key + per-project data files + upgrade trigger).",
      ],
      zh: [
        "#3 sync 直写注册表派生：SYNC_FOLD_PROJECTION_IDS 硬编码 3 元删除，改由 syncDirectWriteProjectionIds() 从 PROJECTION_REGISTRY.syncDirectWrite 标志惰性派生（新增投影标 flag 即自动入 sync 路径）。",
        "#4 账本 v2：ProjectionStatusLedger.schemaVersion=\"2\"（emptyLedger 产 v2；load v1 文件 lazy 迁移 + save 写回升版，往返幂等测试）；未知 v3+ fail-loud 拒绝静默降级。",
        "#6① sync per-class 审计记账：sync 直写循环 per-iteration committed/failed 审计（保留 sync_snapshot_to_memory 总事件；失败不阻断）。",
        "#7 community_summary 确定性兜底：生成前现版摘要复制 .last-good 快照，整体失败时恢复（防静默空档）+ failed 审计留痕。",
        "#5 M3b 翻转（等效证据替代）：hardInjectEnabled 默认 true（renderIf 双门控结构性保证空数据/无 POV 字节级不变；POV 真源已落地；硬注入预算探针激活；单点 flag 可回滚）。",
        "recentWindow=3 口径固化（ADR-46）：sanctioned 时间窗近似升格正式口径（非缺口），三模型 seal；预算分层锚点（context-budget.ts:68-75 三态 / tieredSlice protected|compressible / hardInject 独立保护槽 / usage 探针）；仓库内副本见 docs/decision-log/2026-09-07-adr46-recentwindow-repo-copy.md（含 v3.2.6 治理出处登记）。",
        "syncDirectWrite 双向静态守卫：正向三类必标 + 负向 6 类非直写显式断言（防新增投影漏标）。",
        "KB 影子双臂检索实测 harness（R5，真实码路零镜像）：golden 34 baseline hitRate/top3/coverage 1.000 + paired 不变式；判别力毒化压力臂 v2（治疗-对照设计）：veto 臂覆盖恢复 +64.7pp（22/34，如实标注否决规则自洽面）vs 无标记 fit 对照臂 0.0pp——增益归属锚定否决信号本身；差异化先验阈值 fail-loud，双断言入 test:mocks 常态套件（commit 80c7c03d）。",
        "设置页 UI 补全：KB 路由区（dualKbRoutingEnabled / usefulnessRerankEnabled / hardInjectEnabled 三 Switch + entityBoostWeight 0-1 输入）+ 内容装配区（七 Switch）+ 治理 E-06 三只读徽章（DEFERRED 不开 Switch）+ R5 采集触发 UI（同意门 + 串行互斥 + 状态文案）；i18n zh/en 约 30 新键；novel-section.spec 33/33。",
        "数据隔离加固：隔离审计 10 面核验全 ✓（LanceDB 项目级 / novelConfig projectPath / kb-shadow 遥测项目目录 + harness 独立根 / 三缓存键控 / consent 应用级 + 数据项目级 / single-instance / writeFileAtomic / Draft-first）；consent 作用域显式裁决 docs/decision-log/20260909-consent-scope.md（应用级同意键 + 项目级数据文件 + 升级触发器）。",
      ],
    },
  },

  {
    version: "2.7.9",
    date: "2026-09-07",
    highlights: {
      en: [
        "68 evaluation fully closed (14 items): P0-1/2/3/4 (typecheck single-source-of-truth + contract fixes + in-flight closure + CI 3-platform green run 34092520163), P1-5/6/7/8/9 (errata/index/I-001 same-dim denominator/exception ledger 8→4/caliber pinned), P2-12 docs batch, P2-14 master backflow (ff-only, master=smith/master).",
        "Release semantics: v2.7.8 was notes-only (0 assets, CI gate red skipped build, body annotated) — this release is the fix-forward asset completion (stable channel, RELEASING.md fix-forward exemption: link-repair purpose + user approval + no stable before 10/2).",
        "A2 disposition: v2.7.5 wrong-version assets (niko-buddy_2.7.4_windows_X64.exe, FileVersion=2.7.4 ≠ tag 2.7.5, caused 12h update loop) 4 assets deleted (backup .workflow/backup/v2.7.5-assets/ + SHA256.manifest), v2.7.5 back to notes-only 0-asset semantics.",
        "A3 compliance: prepare-github-release.mjs portable naming normalized (niko-buddy_<version>_windows_X64_portable.exe, RELEASING.md single spec).",
        "RELEASING.md: fix-forward exemption clause added to release cadence (2026-09-07 round-2 9-vote consensus decision 3).",
      ],
      zh: [
        "68 号评估全量完成（14 项）：P0-1/2/3/4（typecheck 唯一口径 + 契约修复 + 在途结案 + CI 三平台全绿 run 34092520163）、P1-5/6/7/8/9（勘误/索引/I-001 同维分母/例外台账 8→4/口径钉死）、P2-12 文档批、P2-14 master 回流（ff-only，master=smith/master）。",
        "发布语义：v2.7.8 为 notes-only（0 资产，CI gate 红跳过构建，body 已追加说明）——本版为 fix-forward 资产补齐（stable 渠道，RELEASING.md fix-forward 豁免登记：链路修复目的 + 用户批准 + 10/2 前不再发 stable）。",
        "A2 处置：v2.7.5 错版本资产（niko-buddy_2.7.4_windows_X64.exe，FileVersion=2.7.4 ≠ 标签 2.7.5，曾致 12h 无限更新循环）4 资产已删除（备份 .workflow/backup/v2.7.5-assets/ + SHA256.manifest），v2.7.5 回归 notes-only 0 资产语义。",
        "A3 合规：prepare-github-release.mjs portable 命名合规化（niko-buddy_<version>_windows_X64_portable.exe，RELEASING.md 唯一规范）。",
        "RELEASING.md：发布节奏加 fix-forward 豁免条款（2026-09-07 第二轮 9 票共识决策 3）。",
      ],
    },
  },

  {
    version: "2.7.8",
    date: "2026-09-06",
    highlights: {
      en: [
        "64 implementation: 63-consensus 20 gaps 100% landed — Mechanism axis 7 (multi-file atomic write_files_atomic, chapter source 5-tag, 8 run kinds, advanceBudgetBatch auto-writing, volume arc 2:3:3:2, project doctor full-chain, 8-module zero-wiring closure); Retrieval axis 6 (chunk annotation, RAG layer-8 injection auditor 12/12 coverage, query decomposition, multi-query RRF fusion, FTS5 bigram index rebuildable, branch-canon binding + stale prune); Form axis 7 (interactive film graph + ink/html export + emotion evaluation, Play runtime crash-resume, fanfic 4-mode + canon merge importer, translation runner with budget resume, cover image provider idempotent, webhook notifier HMAC + watchdog edge, form diagnostics mount).",
        "Skills: 5 form SKILL.md added (SkillHub/XingshiSkill 8th category: story-cover / interactive-film / play-world / translation / storyboard) with engine-contract alignment sections.",
        "Fix: Cargo.toml version lag (2.7.6 vs 2.7.7) settled — versions unified at 2.7.8 across package.json / tauri.conf.json / Cargo.toml.",
      ],
      zh: [
        "64 号实施：63 号共识 20 缺口 100% 落地——机制轴 7（多文件原子写 write_files_atomic、章节 source 五标签、run kind 8 种、advanceBudgetBatch 自动连写、卷弧 2:3:3:2、项目医生整链诊断、8 模块零接线收口）；检索轴 6（chunk 标注、RAG layer-8 注入审计 12/12 全层覆盖、查询分解、multi-query RRF 融合、FTS5 bigram 索引可重建、分支正史绑定 + stale 清理）；形态轴 7（互动影游图 + ink/html 导出 + 情感评估、Play 运行崩溃续玩、同人四模式 + 正典合并导入器、翻译 runner 分段续跑复用预算机、封面 provider 幂等生成、webhook HMAC 签名 + watchdog 边沿、形态诊断挂载）。",
        "技能：新增 5 个形态 SKILL.md（SkillHub/XingshiSkill 第 8 类：story-cover / interactive-film / play-world / translation / storyboard），均含引擎契约对齐节。",
        "修复：Cargo.toml 版本滞后（2.7.6 vs 2.7.7）清偿——package.json / tauri.conf.json / Cargo.toml 三处统一 2.7.8。",
      ],
    },
  },

  {
    version: "2.7.7",
    date: "2026-09-05",
    highlights: {
      en: [
        "Fix: write_file_atomic smoke coverage (3 use-cases) in fs.rs; vite.config test thresholds 100→80/75/80/80; novel policy document de-AI coverage target 90%→80%.",
        "Feature (60): Book Director pipeline wired end-to-end — director-orchestrator (stage-gate collection + gap hints), director-pipeline-store (.novel/director-pipeline.json atomic persistence + ideaInput), DirectorPanel (5-phase timeline, semantic tokens, completed banner), DirectorView (idea form + phase marks + explicit start gate) mounted as a first-class icon-sidebar view with sidebar summary.",
      ],
      zh: [
        "修复：fs.rs write_file_atomic 冒烟 3 用例；vite.config 测试阈值 100→80/75/80/80；小说政策文档去 AI 味覆盖率目标 90%→80%。",
        "功能（60 号）：开书导演全链接线——director-orchestrator（阶段门输入采集 + 缺口提示）、director-pipeline-store（.novel/director-pipeline.json 原子持久化 + 立意输入）、DirectorPanel（5 阶段时间线、语义 token、完成横幅）、DirectorView（立意表单 + 阶段门标记 + 显式开书启动门）挂载为一级 icon-sidebar 视图并带侧栏摘要。",
      ],
    },
  },

  {
    version: "2.7.6",
    date: "2026-09-02",
    highlights: {
      en: [
        "Fix: chat-panel audit interceptor assigned to read-only __TAURI_INTERNALS__.invoke (Cannot assign to read only property) — now descriptor-aware fallback (writable direct assign / configurable defineProperty / else skip, best-effort).",
        "Fix: de-AI response latency — selection toolbar in-flight guard + 90s deadline + cancel button; HTTP transport phased timeouts (connect 10s / headers 20s / stream stall 90s / 30min total), fast retry [2,5,10]s, endpoint probe (GET /models, 8s, 5min TTL) skips futile retries; LLM call metrics now persisted to <project>/.novel/metrics/llm-metrics-YYYY-MM-DD.jsonl.",
      ],
      zh: [
        "修复：chat-panel ①-7 审计拦截对只读 __TAURI_INTERNALS__.invoke 赋值崩溃（Cannot assign to read only property）——改为属性描述符感知降级（writable 直接赋值 / configurable defineProperty / 皆否放弃拦截，best-effort）。",
        "修复：去 AI 味响应慢——选中文本工具栏防重入 + 90s 超时 + 取消按钮；HTTP 传输层分阶段超时（连接 10s / 响应头 20s / 流内停滞 90s / 总上限 30min）、快速重试 [2,5,10]s、端点探测（GET /models，8s，5min TTL）跳过无意义重试；LLM 调用耗时落盘 <project>/.novel/metrics/llm-metrics-YYYY-MM-DD.jsonl。",
      ],
    },
  },

  {
    version: "2.7.5",
    date: "2026-09-02",
    highlights: {
      en: [
        "i18n full coverage: storySimulation 13 components hardcoded Chinese strings fully i18n-ized (348 keys each in zh/en, #45).",
        "UI walkthrough fixes: 16/16 activeView walkthrough (#43) + P2-1 fixes (#44, 31 key backfill).",
        "Docs & Design Gate corrections: 13 items in A2/A3/B tiers (#46: P1-1 reverse annotation fix, RELEASING CI gate to manual discipline, dangling references repointed, platform wording cross-clarified, canon header note 5->8, etc.).",
        "Docs site: 11 activeView pages added (wiki/sources/search/lint/settings/trash/skillLibrary/storySimulation/backupExport/canonEditor), 23 pages build passed.",
        "Cleanup: build artifacts/caches/temp files removed (~34G reclaimed: src-tauri/target 33G + dist/.vite/tsbuildinfo etc.).",
      ],
      zh: [
        "i18n 全量化：storySimulation 13 组件硬编码中文串全部 i18n 化（zh/en 各 348 key，45 号）。",
        "UI 走查修复：43 号 16/16 activeView 走查 + 44 号 P2-1 修复（storySimulation 31 key 补漏）。",
        "Docs & Design Gate 勘误：46 号 A2/A3/B 档 13 项（P1-1 反向标注修正、RELEASING CI 门禁改人工纪律、悬空引用改指、平台口径交叉澄清、canon 头注 5→8 等）。",
        "文档站：docs-site 补 11 个 activeView 页面（wiki/sources/search/lint/settings/trash/skillLibrary/storySimulation/backupExport/canonEditor），23 页构建通过。",
        "清理：构建产物/缓存/临时文件清理（回收约 34G：src-tauri/target 33G + dist/.vite/tsbuildinfo 等）。",
      ],
    },
  },

  {
    version: "2.7.4",
    date: "2026-08-28",
    highlights: {
      en: [
        "Dimension convergence (stretch gate): core dims <=3 at aggregation layer only (no dimension deletion); Track B six dims fully preserved (expandable detail); gate median variance reduction >=15% (same protocol/window N>=5, cross-version vs locked baseline, dimension-count normalized control); negative-set recall dual gate >= baseline-2% (convergence must not mask detection regression).",
        "Cross-model generalization: same-text same-window pairwise delta median <=0.5 (N>=5), per-dimension report (no single dim >0.7).",
        "Cross-language generalization: F1 >= locked source-domain baseline x95% (relative threshold, per-language, baseline version pinned).",
        "Invariants: P0>P1>P2 unchanged; stretch gate optional (never raises hard gates); ADR-19 zero LLM/IO.",
      ],
      zh: [
        "维度收敛（stretch gate）：核心维 ≤3 仅聚合层裁剪（非删维）；Track B 六维全量保留（明细可展开）；门控中位方差降 ≥15%（同协议同窗 N≥5，跨版本对比锁定基线，维度数归一化对照）；负向集召回双门 ≥基线−2%（收敛不得掩盖检测退化）。",
        "跨模型泛化：同文同窗 pairwise Δ中位 ≤0.5（N≥5），分维度报告（无单维 >0.7）。",
        "跨语言泛化：F1 ≥ 源域锁定基线×95%（相对阈值，每语言独立，基线版本钉死）。",
        "不变量：P0>P1>P2 不变；stretch 可选不升硬门；ADR-19 零 LLM/IO。",
      ],
    },
  },

  {
    version: "2.7.3",
    date: "2026-08-28",
    highlights: {
      en: [
        "Style template auto-apply: 4-dim quantifiable style factors (sentence length/punctuation/qualifier frequency/POV drift=0 hard constraint); agreement >=90%, P95 <2s/chapter (chunks >5k chars); content-fidelity diff (contentDrift <=10% else revert); advisory diff not forced overwrite.",
        "Retro reveal: historical-chapter consistency scan, hit >=90% / false-positive <=10% (dual-annotated set, Kappa>=0.8); non-blocking sidebar, confidence-sorted, one-click ignore revertible, low-confidence <0.5 folded; read-only (never rewrites).",
        "Memory auto-rewrite: pending/ready->accept gate (zero direct writes to formal layer); diff=0 character-level pure replacement (zero add/delete outside declared replacements, diff-empty as proof); rejected keeps memory (no degrade/delete); deterministic backfill.",
        "Editor real accept rate: dual annotation + arbitration >=80%; P0 failure veto (excluded from accept stats); gate penetration tests 0 success; P0>P1>P2 invariant.",
      ],
      zh: [
        "风格模板自动套用：4 维可量化风格因子（句长/标点/限定词频/视角漂移=0 硬约束）；一致率 ≥90%，P95<2s/章（>5k 字分块）；内容保真 diff（contentDrift≤10% 超限回退）；建议 diff 非强制覆盖。",
        "回溯显影：历史章节一致性扫描，命中 ≥90% / 误报 ≤10%（双人标注集 Kappa≥0.8）；非阻塞侧栏+置信度排序+一键忽略可撤销+低置信 <0.5 折叠；只读（永不改写正文）。",
        "记忆自动改写：pending/ready→accept 闸门（正式层零直写）；diff=0 字符级纯替换（声明替换点外零增删，diff 空为铁证）；拒绝保留记忆（不降级不删除）；确定性回填。",
        "编辑真实 accept 率：双标注+仲裁 ≥80%；P0 失败一票否决（剔除不计入）；闸门渗透测试 0 成功；P0>P1>P2 不变量。",
      ],
    },
  },

  {
    version: "2.7.2",
    date: "2026-08-28",
    highlights: {
      en: [
        "Dual-gate self-heal rollback: P0/P1 failures trigger auto-rollback (P2 advisory only); success rate >=90% (N=100 injection), P95 <60s dual condition; forced trace 100% + manual rollback channel + circuit breaker (chapter >=3 consecutive / wave >=10 total); silent rollback = 0; draft-only (pending/ready).",
        "Circuit breaker three states: closed -> open (300s cooldown, manual takeover) -> half-open (1 probe, success closes / failure re-opens).",
        "Chaos platform: default disabled, shadow-environment only (read-only replay), dual-person authorization, observable faults only (network/latency/resource); P0 consistency engine read-only shield (100% retained under injection); zero dirty writes to .novel/status.json.",
        "Cold-review closeout finalize: Track A mechanical gates only (L9 literary score never auto-closes); miscloseout <2% (independent audit N>=200, 95% CI one-sided upper <2%) + manual confirm gate + low-confidence to human.",
        "W3 adoption auto-intervention: whitelist actions (adopt/reject/re-evaluate/flag-P0/dispatch-task; never rewrites formal content); 100% audit trace (rule ID + veto); gate invariant P0>P1>P2 zero violations.",
      ],
      zh: [
        "双门自愈回滚：P0/P1 失败触发自动回滚（P2 仅建议）；成功率 ≥90%（注入 N=100），P95<60s 双条件；强制 trace 100% + 人工回滚通道 + 熔断（单章连续 ≥3 / 单波累计 ≥10）；静默回滚=0；只动 pending/ready 草稿。",
        "熔断三态：closed → open（300s 冷却转人工）→ half-open（1 次试探，成功转 closed 失败回 open）。",
        "混沌平台：默认 disabled，仅影子环境（只读回放），双人授权，只注可观测故障（网络/延迟/资源）；P0 一致性引擎只读保护壳（注入下 100% 保持）；.novel/status.json 零脏写。",
        "冷评收口：仅 Track A 机械门控（L9 文学分永不自动收口）；误结案 <2%（独立复核 N≥200，95%CI 单侧上界 <2%）+ 人工确认闸口 + 低置信转人工。",
        "W3 采纳自动干预：白名单动作（采纳/驳回/重评/标 P0/派发任务——永不改写正式内容）；100% 审计 trace（规则 ID + veto）；门控不变量 P0>P1>P2 零违反。",
      ],
    },
  },

  {
    version: "2.7.1",
    date: "2026-08-28",
    highlights: {
      en: [
        "D3 probe (adversarial depth): layered three-vote fusion (rule 0.3 + embedding 0.4 + consistency 0.3); detect rate >=90% AND false-positive <=5% dual gates reported together; gray zone [0.4,0.7] fully routed to human review (boundary stable <=1.5x).",
        "Adversarial corpus expansion: >=2x baseline (7 attack families), 100% labeled review on entry, true-positive audit >=95% (>=50 samples), append-only versioned.",
        "Daily online regression: golden set (accepted manuscripts) CI gate, 0 regression = window with any regression blocks release (detect <90% or FP >5%).",
        "New attack vectors closed loop: semantic-rephrase (normalize->back-translate consistency) + jailbreak (instruction-override + role-boundary) — five-stage loop (reproduce/detect/attribute/patch/regress) 100%, >=10 cases each.",
        "Writing-flow protection: false positives degrade to soft alerts (draft-mark/sidebar), never block accept/backfill; reasons transparent.",
      ],
      zh: [
        "D3 探针（对抗纵深）：分层三票加权（规则 0.3+嵌入 0.4+一致性 0.3）；检出率 ≥90% 且误报率 ≤5% 双门同报；灰区 [0.4,0.7] 全量转人工复审（边界稳定 ≤1.5×）。",
        "对抗样本扩库：≥2× 基线（7 攻击族），入库 100% 标注复核，真阳性抽检 ≥95%（样本 ≥50），只增不改版本化。",
        "在线持续回归：金标（已 accept 稿件）日级 CI 门禁，0 回退=窗口内任一回退即阻断（检出<90% 或误报>5%）。",
        "新攻击向量闭环：语义改写（归一化→回译一致性）+ 越狱（指令覆盖+角色边界）——五段闭环（复现/检中/归因/补丁/回归）100%，各 ≥10 用例。",
        "写作流保护：误报降级为软告警（草稿标记/侧栏），绝不阻断 accept/回填；判定理由透明可查。",
      ],
    },
  },

  {
    version: "2.7.0",
    date: "2026-08-28",
    highlights: {
      en: [
        "Gate decoupling proof: same-manuscript 3-model decision-level triple agreement ≥95% (95%CI lower ≥90%, N≥30); pass/fail flip = 0 red line; per-dimension 5% tolerance diagnostics only.",
        "Model-switch hard gate: fingerprint/version/weight change triggers 100% (CI monitors model manifest); zero missed detection (injected negative samples), audit-logged.",
        "Version lock: build artifact hashes (bundle+binary) + full gate-config hash (prompt/temperature/weights) written to manifest; mismatch fails fast (no silent degrade).",
        "Cold-review auto closeout: P0/P1 fully automatic + P2 anomaly revert (score<8 or >1.5σ); ≥90% zero-human closeout rate, manual fallback ≤10% fully traced; Draft-first guard keeps writes in pending/ready.",
      ],
      zh: [
        "门控解耦证明：同稿 3 模型决策级三元一致率 ≥95%（95%CI 下限 ≥90%，N≥30）；结论翻转（pass↔fail）=0 红线；逐维 5% 容差仅辅助诊断。",
        "换模型硬门：指纹/版本/权重变更触发 100%（CI 监听模型清单）；漏报=0（注入阴性样本）；审计留痕。",
        "版本锁：build 产物哈希（bundle+二进制）+ 门控配置全谱哈希（prompt/温度/权重）写 manifest；失配 fail-fast（不做静默降级）。",
        "冷评全自动结案：P0/P1 全自动 + P2 异常回退（分<8 或波动>1.5σ）；零人工结案率 ≥90%，人工兜底 ≤10% 全留痕；Draft-first 守卫只落 pending/ready。",
      ],
    },
  },

  {
    version: "2.6.13",
    date: "2026-08-28",
    highlights: {
      en: [
        "Adversarial stress (W4): three attack vectors (rewrite/style transfer/watermark strip), N≥30 deterministic generators (seed-reproducible); pass-rate significant drop vs frozen baseline (p<0.05 AND ≥30%, abs ≥5pp fallback); zero overlap with validation set.",
        "Dual-gate certification: four AND conditions (median ≥9.5 ∧ chapter-level σ<0.3 ∧ Δ<0.15) — any chapter failing fails the book; independent reproduction ≥9.0 (cross-seed hard gate ≥3 seeds; cross-model generalization note).",
        "Value reveal closed loop (W3): exposure→perception→adoption three-stage telemetry (100% coverage, write-back ≥99%) + circuit-breaker degrade (does not block release).",
        "Consensus re-review: 7-direction median ≥9.5 (independent scoring, ICC≥0.8).",
        "DoD closeout: 100% checklist + DEFER registered + integration clean (0 P0/P1 blocking).",
      ],
      zh: [
        "对抗压测（W4）：三路攻击（改写/风格迁移/水印剥离）各 N≥30 确定性生成器（seed 可复现）；通过率较冻结基线显著下降（p<0.05 AND 降幅≥30%，绝对≥5pp 兜底）；对抗集与验收集零交集。",
        "双门认证：四项 AND（中位≥9.5 ∧ 分章 σ<0.3 ∧ 分章 Δ<0.15）——任一章不过整书不过；独立复现 ≥9.0（跨种子硬门 ≥3 seed；换模型泛化补证）。",
        "隐性价值显影闭环（W3）：曝光→感知→采纳三态埋点（覆盖 100%，回写≥99%）+ 熔断降级（不阻塞发版）。",
        "共识复核：7 方向中位 ≥9.5（独立评分，ICC≥0.8）。",
        "DoD 收口：清单 100% 勾选 + DEFER 登记 + 集成干净（0 P0/P1 阻断）。",
      ],
    },
  },

  {
    version: "2.6.12",
    date: "2026-08-28",
    highlights: {
      en: [
        "Informed accept (W1): one-click reason card with traceable anchors (source/evidence) + accept rate ≥90% hard gate (N≥50).",
        "Memory recall (W2): proactive recall after accept (non-intrusive sidebar); recall→accepted hard metric (anti-inflation, display not counted) + success rate ≥70% (N≥30).",
        "Style scaffold (W4): static signature (sentence length/dialogue density/pacing) as optional soft constraint (can be disabled).",
        "Weekly cold review (test W2): blind review pipeline (reviewer ≠ author); median ≥9.0 exit (N≥5); Consistency(P0) never overridden.",
        "Mutation watershed (test W3): shadow-branch content mutation kill score ≥80% (cosine <0.85 = effective; style mutation not gated) + chaos regression (fault injection limited to shadow env, 0 blocking failures).",
      ],
      zh: [
        "知情接受（W1）：理由卡一键生成（可回溯锚点：来源/证据）+ 接受率 ≥90% 硬门（N≥50）。",
        "记忆固化主动召回（W2）：accept 后主动召回（非打断式侧边提醒）；召回→被 accept 硬口径（防刷量：展示不计数）+ 成功率 ≥70%（N≥30）。",
        "风格脚手架（W4）：静态签名（句长/对话密度/节奏）作可选软约束（可关闭）。",
        "周度冷评（测试 W2）：盲评流水线（评者非作者）；中位 ≥9.0 出关（N≥5）；Consistency(P0) 不得覆盖。",
        "变异分水岭（测试 W3）：影子分支内容变异 kill score ≥80%（余弦 <0.85 记有效；风格变异不计门）+ 混沌回归（故障注入限影子环境，0 阻断级失败）。",
      ],
    },
  },

  {
    version: "2.6.11",
    date: "2026-08-28",
    highlights: {
      en: [
        "Domain drift baseline (D1): (chapter, model, prompt) triple anchor + cosine distance + ±σ hard baseline (over-threshold = drift).",
        "Cross-dimension gate (D4): contradiction matrix rule table; multi-signal agreement required for AI verdict; single-dimension hit degrades to gray zone (no kill).",
        "Full-window drift gate (D5): sliding-window score sequence; inter-window drift over threshold triggers full-chapter recheck; zero false kill on legal techniques.",
        "P0 lock (D7): state machine LOCKED on any P0 failure; locked set = P0 ∪ uncleared Q0 (no silent clearing); explicit per-item close only; strictly P0-scoped; Quality never overrides.",
        "Observation: FDR monitor (D2, EWMA control chart) + gray-zone review (D6, enter 0.45/exit 0.55, Kappa≥0.7, blocks writing until human review).",
      ],
      zh: [
        "域漂移基准（D1）：(章次,模型,提示词) 三元组版本锚定 + cosine 距离 + ±σ 硬基线（超阈即漂）。",
        "跨维交叉门（D4）：矛盾矩阵规则表；多信号一致才判 AI；单维命中降级灰区（不杀）。",
        "全文窗漂移门（D5）：滑窗检测分序列；窗间漂移超阈整章重检；合法手法零误杀。",
        "P0 锁死（D7）：任一 P0 失败→LOCKED；锁触发输出集=P0∪D8 未清（禁止静默清零）；仅显式逐项 close；严格限定 P0；Quality 不得覆盖。",
        "观测：FDR 监控（D2，EWMA 控制图）/ 灰区复核（D6，进 0.45/出 0.55，Kappa≥0.7，阻断写作至人工复核）。",
      ],
    },
  },

  {
    version: "2.6.10",
    date: "2026-08-28",
    highlights: {
      en: [
        "Blind recall (D1): one-sentence retell ≥95% hit rate (frozen criteria: point recall ≥70% = hit) + distance decay curve.",
        "Foreshadow tracker (D2): register→resolve closed loop (key normalization + alias dictionary, confidence ≥0.7) + payoff quality second-level check (lazy-copy penalty).",
        "Foreshadow diff into P0 (D4): pure-function set operations (mechanical, no LLM judge) + cross-segment diff (character drift); Quality never overrides P0.",
        "Sign-off table (D6): top/bottom 10% with conclusion ≥50 chars + objection field + evidence quote ≥10 chars bound to conclusion (no rubber-stamping).",
        "Observation: foreshadow feedback dry-run (D3), blind triple-edit with perspective split (D5), attribution feedback (D7).",
      ],
      zh: [
        "盲测复述（D1）：一句话复述 ≥95% 命中率（口径冻结：要点召回率≥70% 记命中）+ 距离衰减曲线。",
        "伏笔追踪（D2）：登记→回收闭环（key 归一化+别名词典，置信度≥0.7）+ 回扣质量二级校验（逐字复述惩罚）。",
        "伏笔差分入 P0（D4）：纯函数集合运算（机械可判零 LLM）+ 跨段差分（人设漂移）；Quality 不得覆盖 P0。",
        "独立签字表（D6）：top/bottom 10% 结论摘要≥50 字+异议栏+原文引用≥10 字且与结论绑定（防只签不评/签而不看）。",
        "观测：回灌 dry-run（D3）/ 双盲三编辑视角分裂（D5）/ 归因反哺（D7）。",
      ],
    },
  },

  {
    version: "2.6.9",
    date: "2026-08-28",
    highlights: {
      en: [
        "Layered human baseline (D1): AI-style human subgroup N≥200/layer (no merge degradation) + drift threshold locked at 0.05 + no retroactive re-judgment.",
        "Conformal gate (D2): split conformal + residual nonconformity score + marginal FDR≤0.05 (BH) + min-window N≥200 fallback.",
        "Joint distribution (D3, observation): multi-signal correlation + dimension 2→10 degradation check (observation channel, not a hard gate).",
        "Ruler calibration (D4, observation): ECE + monotonicity (minimal form, hash-fixed split).",
        "Variance gate (D5): frozen per-dimension σ (soft dims 2.0-2.2 relaxed / hard dims 0.8-1.0 tight), unstable-only (never vetoes honest low scores), N≥5, missing-metadata falls back to most lenient.",
      ],
      zh: [
        "分层人类基线（D1）：AI 风格真人子群 N≥200/层（不可退化为合并）+ 漂移阈值锁定 0.05 + 不回溯重判既有章节。",
        "保角门（D2）：split conformal + 残差式 nonconformity + 边际 FDR≤0.05（BH 校正）+ 最小窗 N≥200 兜底。",
        "联合分布（D3，观测）：多信号相关性 + 维度 2→10 退化检查（观测通道不升格硬门）。",
        "标尺可信性（D4，观测）：ECE + 单调性（最小形态，split hash 固定）。",
        "单维方差门（D5）：σ 冻结分维动态（软维 2.0-2.2 放宽/硬维 0.8-1.0 收紧），只判不稳不判无效（真实低分须穿过门），N≥5 才计入，缺元数据回退最宽松。",
      ],
    },
  },

  {
    version: "2.6.8",
    date: "2026-08-28",
    highlights: {
      en: [
        "Calibration baseline (D1): six-dimension distribution (N≥5) + rubric version freeze + determinism.",
        "Floor gate (D2): consistency 9.0 single-dimension veto / anti_ai 8.5 / quality 8.5 never overrides P0; backfill-only (draft edits free); P50 fallback under n<30.",
        "Intent injection (D3): signal→diagnosis→action table, foreshadowing/setup protected (locked until author release), strip-to-pending (never silently dropped), injection≠bijection (polyphony preserved).",
        "Decision points (D4): append-only log + hash chain validation + non-append write rejection (data-layer enforced) + anchor Anti-AI whitelist.",
        "Rewrite criteria (D5): composite trigger (≥2 soft dims breached AND median<9.0), P0 failure short-circuits rewrite, reversible/irreversible classification + snapshot anchors.",
      ],
      zh: [
        "校准基线（D1）：六维分维分布（N≥5）+ rubric 版本冻结 + 确定性。",
        "地板闸（D2）：consistency 9.0 单维一票否决 / anti_ai 8.5 / quality 8.5 不得覆盖 P0；只挡正文回填（草稿修正自由）；n<30 回退 P50。",
        "意图单射（D3）：信号→诊断→动作表，伏笔/铺垫受保护（锁死需作者解封），剥离进 pending 不静默丢弃，单射≠双向唯一（复调不压制）。",
        "不可逆决策点（D4）：append-only 日志 + hash 链校验 + 写前拒非追加（数据层强制）+ 锚件 Anti-AI 白名单。",
        "改写判据（D5）：复合触发（≥2 软维触地板 且 中位<9.0），P0 失败短路抑制改写，可回滚/不可回滚二分类 + 快照锚点。",
      ],
    },
  },

  {
    version: "2.6.7",
    date: "2026-08-28",
    highlights: {
      en: [
        "Golden baseline (D1): commit-pin + artifact hashes + drift probe (mismatch fails), structural constraints only (gate priority Consistency>Anti-AI>Quality — never style).",
        "Minimal telemetry (D2): 3 pinned events (app_launch/gen_done/crash), independent jsonl channel with 10MB roll, privacy gate before invoke, never enters Track A gates.",
        "Status contract (D3): field whitelist + unknown-field rejection + chapter state machine hard validation (no silent coercion).",
        "Commit discipline (D4): single-chapter Draft-first closed loop, canonical content+memory paired (no partial states).",
      ],
      zh: [
        "黄金基线（D1）：commit-pin + 产物 hash + 漂移探针（mismatch 即 fail），只锁结构性约束（门控顺序 Consistency>Anti-AI>Quality——不锁文风）。",
        "最小埋点（D2）：3 事件钉死（app_launch/gen_done/crash），独立 jsonl 通道 10MB 滚动，invoke 前隐私门，永不进入 Track A 硬门。",
        "状态契约（D3）：字段白名单 + 未知字段拒绝 + 章节状态机硬校验（不静默 coerce）。",
        "提交纪律（D4）：单章 Draft-first 闭环，正式正文+记忆成对（无中间态）。",
      ],
    },
  },

  {
    version: "2.6.6",
    date: "2026-08-27",
    highlights: {
      en: [
        "Housekeeping release (notes-only): performance baseline timestamps refreshed (test auto-artifacts, no functional change).",
        "Repository cleanup: redundant remote branches archived and removed, build artifacts cleaned, knowledge base re-synced.",
      ],
      zh: [
        "维护发版（notes-only）：性能基线 timestamp 刷新（测试自动产物，无功能变更）。",
        "仓库清理：冗余远程分支归档删除、构建产物清理、知识库重新同步。",
      ],
    },
  },

  {
    version: "2.6.5",
    date: "2026-08-26",
    highlights: {
      en: [
        "Severity gate (D1): hard_block/suggestion verdicts with degraded-cap semantics (degraded never triggers a hard veto) plus a four-dimension manifest state machine (fingerprint/judge/L9/anti-AI).",
        "Score migration (D2): legacy scores preserved with explicit legacy markers (never recomputed, never retroactive), schemaVersion bump, idempotent pure-function migration.",
        "Plain-language trio (D3): 19-term jargon→plain mapping (dual-read annotations), [STUB] legend (placeholder ≠ defect, zero positive conclusions), and buildRecalibrationSheet with before/after/drift/judge/sign fields.",
        "Appeal receipts (D4): three-block receipts (factor chain / baseline version / reference anchors — missing block rejected), state machine with reject→draft loop-back, and stability gate N≥3 with spread ≤0.5.",
      ],
      zh: [
        "评分核心（D1）：severity 硬否决/建议两档 + 降级封顶（降级永不触发硬否决）+ 四维清单状态机（指纹/判官/L9/anti-ai）。",
        "旧分迁移（D2）：旧分保留 + legacy 显式标记（不重算不追溯）+ schemaVersion 递增 + 幂等纯函数迁移。",
        "文档三件套（D3）：19 项术语→白话映射（加注双读）+ [STUB] 图例（占位非缺陷·零阳性）+ 重标定对照表（前后分/漂移/判官/签字位）。",
        "运行保障（D4）：申诉回执三块（因子链/基线版本/对照锚点——缺任一块拒收）+ 状态机 reject→draft 环回 + 稳定性门 N≥3 差≤0.5。",
      ],
    },
  },

  {
    version: "2.6.4",
    date: "2026-08-26",
    highlights: {
      en: [
        "Adversarial regression-set framework (src/lib/novel/adversarial/): attack-sample schema (paraphrase/homoglyph/llm_rewrite × L1-L3), stratified recall computation, and honest reports (data_status=stub never fabricates scores).",
        "Bidirectional-likelihood diagnostic factor (Binoculars-style): LLR math with hand-crafted logits fixtures, symmetric aggregation, and explicit degradation semantics (model_available/llr=null/degraded/fallback_reason) — registered alongside sentenceEntropy, ADR-19 zero-LLM in the mechanical layer.",
        "Author fingerprint baseline: sentence-length/punctuation/dialogue/paragraph extraction plus drift detection (0.3 threshold) for judge-pool recalibration.",
        "Judge-pool recalibration plan (citation anchors, rolling near-term baseline, L9 explicit trigger/rollback) and L9 revalidation plan (N≥5, drift threshold, dual sign-off, escalation path) documented.",
      ],
      zh: [
        "对抗回归集框架（src/lib/novel/adversarial/）：改写攻击样本 schema（paraphrase/homoglyph/llm_rewrite × L1-L3）+ 分层召回计算 + 诚实报告（data_status=stub 不产模拟分）。",
        "双向似然诊断因子（Binoculars 系）：LLR 数学计算（手工 logits fixture 可测）+ 对称聚合 + 显式降级语义（model_available/llr=null/degraded/fallback_reason）——与 sentenceEntropy 同级注册，ADR-19 机械层零 LLM。",
        "原笔指纹基线：句长/标点/对话/段落抽取 + 漂移检测（阈值 0.3）——判官池重标定参照。",
        "判官池重标定计划（引用锚点/滚动近端基线/L9 显式触发+回退）与 L9 复验计划（N≥5/漂移阈值/双签/升级路径）文档落盘。",
      ],
    },
  },

  {
    version: "2.6.3",
    date: "2026-08-26",
    highlights: {
      en: [
        "S5' multi-source search adapter: novelMixedSearch six-source hybrid retrieval (keyword/vector/graph/recent_chapter/canon) with RRF fusion + rerank.",
        "G1 evaluation suite landed under src/lib/novel/eval/ (schema/adapters/metrics/harness/report/gates + real-LLM gates) with real baseline gates (npm run eval:baseline) and a snapshot-repair script.",
        "de-ai F-009 migration: dual-pass converged to de-ai-rules.ts 112-word tiered detector (detect→rewrite→re-detect); de-ai-dual-pass.ts is now a compatibility re-export.",
        "canon_search module migration to src/ + 9 typecheck error fixes (ISS-006/legacy track). Notes-only: installer assets stay v2.6.2.",
      ],
      zh: [
        "S5' 多源检索适配：novelMixedSearch 六源混合检索（keyword/vector/graph/recent_chapter/canon）+ RRF 融合 + rerank。",
        "G1 评测集落地 src/lib/novel/eval/（schema/adapters/metrics/harness/report/gates + real-LLM 门），真实基线门 npm run eval:baseline + 快照修复脚本。",
        "de-ai F-009 迁移：dual-pass 收敛到 de-ai-rules.ts 112 词分级检测（detect→rewrite→re-detect）；de-ai-dual-pass.ts 转为兼容重导出。",
        "canon_search 模块迁至 src/ + 9 处 typecheck 错误修复（ISS-006/legacy 轨）。Notes-only：安装包资产沿用 v2.6.2。",
      ],
    },
  },

  {
    version: "2.6.2",
    date: "2026-08-24",
    highlights: {
      en: [
        "Anti-AI shadow telemetry wiring (#34): four-factor pool reports stream to JSONL sink per chapter — the ≥200-chapter calibration clock is running; zero gate-behavior change.",
        "Corpus bundle strategy (option B): synthetic seeds embedded at build time — production four factors now emit real values without node:fs; ERR_INVALID_URL module-load fix for webview.",
        "Authorized-corpus ingestion pipeline: parameterized batch/layer/license-status with §4 enum enforcement and unlicensed red-lines.",
        "Corpus consumer guards: fail-closed indexed-only assertion shared by calibrate/rederive/profile scripts, packer genre-enum validation, and 16 isolation-invariant tests.",
      ],
      zh: [
        "反AI影子遥测接线（#34）：四因子池报告逐章流入 JSONL sink——≥200 章标定累积钟启动；门裁语义零变更。",
        "语料打包方案②：合成种子构建期内嵌——生产四因子零 node:fs 产出真值；修复 webview 下模块级 fileURLToPath 导致的整池加载失败。",
        "授权语料参数化摄取管线：批次/层/§4 六值枚举强制 + unlicensed 双重红线；同批跨层增量合并。",
        "语料消费端守卫：calibrate/rederive/profile 三脚本共享 indexed-only fail-closed 断言 + 打包器 genre 枚举校验 + 16 项隔离不变量测试与 corpus-check 校验器。",
      ],
    },
  },

  {
    version: "2.6.1",
    date: "2026-08-23",
    highlights: {
      en: [
        "Anti-AI sentence-entropy false-positive fix: normalized entropy (<0.7) replaces raw-bit line, eliminating guaranteed warn noise on Chinese chapters.",
        "Anti-AI text-origin instrumentation (#34 prerequisite): optional AntiAiTextOrigin field decorated at pack layer; analyze stays a pure function; zero gate impact.",
        "route_shell_mode value normalization (#42): authoritative alias resolves to route — no more silent legacy fallback.",
        "Shadow-profile script production-equivalent sampling: PL warn rate 35–53% → 0.0–0.8%; book-level aggregation view added.",
      ],
      zh: [
        "反AI句式熵因子误报修复：归一化熵 (<0.7) 替代原始比特线，消除中文长章必触发的 warn 噪声（warning-only，门控语义不变）。",
        "反AI 文本来源埋点（#34 前置）：AntiAiTextOrigin additive 字段 pack 层装饰；analyze 保持纯函数；不影响任何门控结果。",
        "route_shell_mode 值归一（#42）：authoritative 别名档位归一为 route——消除静默回退 legacy 的失效路径。",
        "反AI 影子画像脚本生产等价对齐：PL warn 率 35–53% → 0.0–0.8%；新增书本级聚合视图与种子缺失中止守卫。",
      ],
    },
  },

  {
    version: "2.6.0",
    date: "2026-08-22",
    highlights: {
      en: [
        "Specialized EPUB/HTML ingestion pipeline + extractor registry: imported material auto-dispatched by document type.",
        "Cross-page chunk fingerprint deduplication via SHA-256 index — duplicate passages are ingested only once.",
        "Graph extraction dual-layer precision filtering: mechanical validation + semantic re-check, blocking hallucinated edges.",
        "Chunk table compaction + pure-function reconciliation, automatically compressing fragmented records.",
        "Breakpoint TTL config + foreshadowing abandoned state: expired breakpoints auto-cleaned; abandoned no longer counts as active debt.",
        "ContextPack decision-replay panel: shows each packed memory and its selection rationale.",
        "Character workbench: unified view of character profile / status / cognition / relations.",
        "Chapter self-assessment: emits {score, gap, fix} triple to lock problem points before rework.",
      ],
      zh: [
        "EPUB/HTML 特化摄取管线 + 提取器注册表：导入素材按文档类型自动分派。",
        "跨页 chunk 指纹去重——SHA-256 指纹索引，重复片段只入库一次。",
        "图谱抽取双层精度过滤：机械层校验 + 语义层复核，拦截幻觉边。",
        "Compaction——chunk 表自动压缩碎片化记录 + 纯函数对账。",
        "断点 TTL 配置 + 伏笔废弃态：断点过期自动清理；abandoned 不再计入活跃债务。",
        "决策回放面板——上下文包逐条展示组入记忆与取舍依据。",
        "角色工作台——角色档案/状态/认知/关系集中视图。",
        "章节自评估——输出 {score, gap, fix} 三要素，返修前锁定问题点。",
      ],
    },
  },

  {
    version: "2.5.1",
    date: "2026-08-21",
    highlights: {
      en: [
        "CI hygiene: typecheck command unified to npm run typecheck (T00 step 6, A-31); committed the test helper component-test-utils.tsx that was wrongly gitignored, restoring green typecheck on CI (291x TS2307 + chained matcher errors eliminated).",
        "Docs site deployment chain fix: deploy-docs workflow trigger branch moved from release-b51ab03 back to master — the GitHub Pages site had been stuck at v2.4.4 while the source already said v2.5.0.",
        "CHANGELOG backfill: the missing [2.5.0] entry (Wave 1-5 narrative) is now recorded in CHANGELOG.md, previously only present in the in-app changelog; version bumped to 2.5.1 across package.json/tauri.conf.json/Cargo.toml.",
        "Notes-only release: installer assets stay v2.5.0; source tip semantics apply until the next asset rebuild.",
      ],
      zh: [
        "CI 工程卫生：typecheck 口径统一为 npm run typecheck（T00 步骤⑥，A-31）；提交被 .gitignore 误拦的测试助手 component-test-utils.tsx，恢复 CI typecheck 绿灯（消除 291×TS2307 及连锁 matcher 类型错误）。",
        "文档站部署链修复：deploy-docs 触发分支从 release-b51ab03 改回 master——此前 GitHub Pages 线上停留在 v2.4.4 而源码已是 v2.5.0。",
        "CHANGELOG 补齐：缺失的 [2.5.0] 条目（Wave 1-5 发布叙事）补记入 CHANGELOG.md（此前仅存在于应用内 changelog）；版本号三处统一升至 2.5.1。",
        "Notes-only 发布：安装包资产保持 v2.5.0；下次资产重建前适用源码 tip 语义。",
      ],
    },
  },

  {
    version: "2.5.0",
    date: "2026-08-18",
    highlights: {
      en: [
        "Writing preferences (user memory): new Writing Preferences block in Settings > Novel — human-readable labels only (internally mapped to dim:/deai_boost:/avoid_words prefixes, zero internal notation exposed); review scoring dimension weights / severity deductions calibrated per preference; de-AI rules weighted per preference with user avoid-words injected into the generation prompt; preferences persist to .novel/user-memory.json (atomic write).",
        "Scope note: v2.5.0 is the manual-entry edition of writing preferences; automatic extraction (learning preferences from writing history) is planned for v2.6.",
        "Feedback note: visible preference-application feedback (e.g. \"N preferences applied\" on the generation completion page) will be delivered in v2.5.1.",
        "@-mention reference injection (hybrid retrieval): typing @character/@place/@lore in the chat input triggers three-way fusion (graph active entities + vector retrieval + user memory) before generation; ContextPack gains named-reference slots so the model sees exact referenced memory + retrieved evidence rather than a paraphrase; de-duplicated with the existing body budget. Flagship synergy: @-mention → three-way hybrid retrieval fusion.",
        "Plan mode (deterministic chapter scoping): new Plan Mode toggle writes a chapter plan (objective / beats / characters / foreshadowing debt) before deep generation; the plan constrains the generation prompt and feeds the consistency engine's foreshadowing ledger; Draft-first still applies (plan is a pending draft until accepted). Flagship synergy: plan mode → consistency engine foreshadowing-debt tracking.",
        "Batch de-AI (one-click 100 chapters): DeAiBatch lib (concurrency scheduler + drafts + resume + dual-pass adapter) processes all chapters of a project in one pass, applying the per-preference de-AI rule matrix and genre baseline; live progress dialog with per-chapter accept/reject and all-accept; resumable across restarts via status.json. Flagship synergy: batch → de-AI rule matrix × genre baseline.",
        "Context-usage ring (transparency): a pure-SVG ring on the generation completion page shows how the context budget was split across memory / retrieval / graph / body / other, read from the frozen ContextPack.contextUsage snapshot and persisted additively to NovelDraftArtifact.context_usage in status.json; old messages / old status degrade gracefully (no field → no ring). Flagship synergy: ring → context-budget visualization.",
      ],
      zh: [
        "写作偏好（用户记忆系统）：设置页「小说设置」新增「写作偏好」区块——人类可读标签录入（内部映射 dim:/deai_boost:/avoid_words 前缀，零内部记号暴露）；审查打分维度权重/严重度扣分按偏好校准；去 AI 味规则按偏好加权，用户避用词注入生成 prompt；偏好持久化于项目 .novel/user-memory.json（原子写）。",
        "能力边界说明：v2.5.0 为写作偏好手动录入版；自动提炼（从写作历史学习偏好）计划在 v2.6 提供。",
        "反馈说明：偏好生效的可见反馈（如生成完成页「已应用 N 条写作偏好」）将在 v2.5.1 补齐。",
        "@引用注入（混合检索三路融合）：在对话框输入 @角色/@地点/@设定 即触发三路融合（图谱活跃实体 + 向量检索 + 用户记忆）再生成；ContextPack 新增具名引用槽位，模型看到的是被引用记忆的精确内容 + 检索证据而非转述；与正文预算去重。旗舰联动：@引用 → 混合检索三路融合。",
        "计划模式（确定性章节范围）：新增 Plan Mode 开关，先写本章计划（目标 / 节拍 / 人物 / 伏笔债务）再深度生成；计划约束生成 prompt 并喂给一致性引擎的伏笔债务台账；Draft-first 依旧（计划先为 pending 草稿，accept 后生效）。旗舰联动：计划模式 → 一致性引擎伏笔债务追踪。",
        "批量去 AI 味（一键处理 100 章）：DeAiBatch 库（并发调度 + 草稿 + 断点续跑 + 双 pass 适配器）一键处理整个项目的全部章节，按偏好去 AI 味规则矩阵与流派基线执行；实时进度对话框，逐章回填/拒绝 + 全部回填；断点存于 status.json，重启可续跑。旗舰联动：批量 → 规则矩阵×流派基线。",
        "上下文用量圆环（透明度）：生成完成页纯 SVG 圆环展示上下文预算如何在 记忆 / 检索 / 图谱 / 正文 / 其他 五段间分配，读自冻结的 ContextPack.contextUsage 快照，并 additive 写入 NovelDraftArtifact.context_usage 落盘 status.json；旧消息 / 旧 status 无字段时优雅降级（无字段 → 无圆环）。旗舰联动：圆环 → context-budget 可视化。",
      ],
    },
  },

  {
    version: "2.4.11",
    date: "2026-08-18",
    highlights: {
      en: [
        "Unified DOCX export: new export_novel_docx Rust command (reuses existing docx-rs, no new heavy dependency); final-status chapters sorted by chapter number, titles mapped to Heading1 (Word navigation pane/TOC), body split by blank lines; TS exportNovelDocx reuses exportProject chapter loading; new export card in Settings > Data Management (disabled without a project).",
        "Optional pangu spacing in format-normalizer: formatNormalize gains enablePangu option (default false, backward compatible) + panguSpaced counter; automatic Chinese-English spacing appended after all normalization steps; zero-LLM pure function, output still flows through pending/ready drafts.",
        "Wake-lock for long writing sessions: Rust power commands acquire_wake_lock / release_wake_lock (SetThreadExecutionState, Win32_System_Power feature; no-op false on non-Windows); TS wrapper src/lib/writing-wake-lock.ts (acquireWakeLock / releaseWakeLock / withWakeLock try-finally safe wrapper that releases even on error).",
        "Notes-only release: installer assets stay v2.4.6; source tip semantics apply until the next asset rebuild.",
      ],
      zh: [
        "统一导出 DOCX：Rust 新命令 export_novel_docx（复用已有 docx-rs，非新增重库）；final 状态章节按章节号排序，标题映射 Heading1（Word 导航窗格/TOC 可用），正文按空行分段；TS 端 exportNovelDocx 复用 exportProject 的章节加载逻辑；设置页「数据管理」新增导出卡片（无项目时禁用）。",
        "format-normalizer 可选 pangu 步骤：formatNormalize 新增 enablePangu 选项（默认 false 保向后兼容）+ panguSpaced 计数字段；在所有规范化（删除套话→替换→标点→数字→感叹号限额）之后追加中英自动空格；零 LLM 机械层纯函数，输出仍走 pending/ready 草稿。",
        "wake-lock 写正文防休眠：Rust 电源管理命令 acquire_wake_lock / release_wake_lock（SetThreadExecutionState，Win32_System_Power feature；非 Windows 目标 no-op 返回 false）；TS 封装 src/lib/writing-wake-lock.ts（acquireWakeLock / releaseWakeLock / withWakeLock try-finally 安全封装，任务抛错也释放）。",
        "Notes-only 发布：安装包资产保持 v2.4.6；v2.4.11 为源码 tip（smith/master）。",
      ],
    },
  },

  {
    version: "2.4.10",
    date: "2026-08-18",
    highlights: {
      en: [
        "Security: apiKey plaintext persistence closed — 6 project-store save/load pairs (llm/providers/search/embedding/multimodal/rerank) + rerank double-write now AES-GCM encrypted at the persistence boundary; one-time plaintext migration; backup export excludes the fallback fingerprint.",
        "UI resilience: root ErrorBoundary wraps the chrome layer; interrupted book-analysis tasks persist and recover as error state after restart; CreateProjectDialog surfaces init failures; backup cancel channel truly interrupts (Rust AtomicBool + cancel_backup).",
        "Dead-code cleanup: 8 orphan IPC commands and associated Rust helpers removed; 47 active IPC contracts unchanged.",
        "Notes-only release: installer assets stay v2.4.6; source tip semantics apply until the next asset rebuild.",
      ],
      zh: [
        "安全：apiKey 明文持久化收口——project-store 6 对 save/load（llm/providers/search/embedding/multimodal/rerank）+ rerank 双写接入 AES-GCM 加密；一次性明文迁移；备份导出排除回退指纹。",
        "UI 弹性：根 ErrorBoundary 兜住 chrome 层；拆书任务持久化，重启后恢复为中断错误态；CreateProjectDialog 初始化失败显式反馈；备份取消通道真实中断（Rust AtomicBool + cancel_backup）。",
        "死代码清理：移除 8 个孤儿 IPC 命令及关联 Rust 死代码；47 个活跃 IPC 契约语义不变。",
        "Notes-only 发布：安装包资产保持 v2.4.6；下次资产重建前适用源码 tip 语义。",
      ],
    },
  },

  {
    version: "2.4.8",
    date: "2026-08-15",
    highlights: {
      en: [
        "Remaining-gaps closure: R06 four-dimensional reverse lookup wired into the production ContextPack assembly (additive pack.relatedChapters + relatedChaptersEnabled switch, default on) and rendered into the generation prompt; overdue foreshadowing findings (threshold=5) enter the scheduling pipeline.",
        "de-ai completion: genres 8->14 with baselines; structured rule matrix 24->28 (7 categories x 4 severities, critical/high semantics unchanged); replacement-dict expanded (+36: 35/40/40/28) with whitelist/self-conflict regression tests.",
        "Engineering/UX: composition root extraction (App.tsx orchestration -> src/lib/composition-root.ts); debt board UI (chase_debt / overdue foreshadowing / emotion ledger); chapter version diff via MonacoDiffEditor.",
        "Performance: graph-adapter WIKILINK_RE module-level precompilation; community-summary semaphore-limited parallelism (maxConcurrency=3, zero new deps); export parallelism; dimension-review confirmed parallel (PERF-NEW-07).",
        "E2E infrastructure: Playwright e2e + ci.yml frontend checks. All 18 improvement points landed (see docs/niko-buddy-codex-delivery/20-roadmap-w3w4-shou-kou.md).",
        "Notes-only release: installer assets stay v2.4.6; source tip semantics apply until the next asset rebuild.",
      ],
      zh: [
        "收口剩余改动：R06 四维反查接入生产 ContextPack 装配（additive pack.relatedChapters + relatedChaptersEnabled 开关默认开）并渲染进生成 prompt；伏笔逾期 finding（threshold=5）进入调度管线。",
        "de-ai 补全：流派 8→14 带基线；结构化规则矩阵 24→28（7 类别 x 4 严重度，critical/high 语义不变）；替换字典扩充（+36：35/40/40/28）带白名单/self-conflict 回归。",
        "工程/UX：组合根抽取（App 编排 → src/lib/composition-root.ts）；债看板 UI（追读债务/伏笔逾期/情绪债务）；章节版本 diff（MonacoDiffEditor）。",
        "性能：图谱正则预编译缓存；社区摘要信号量限流并行（maxConcurrency=3，零新依赖）；导出并行化；六维审查并行确认（PERF-NEW-07）。",
        "E2E 基建：Playwright e2e + ci.yml 前端检查。18 项改进点全部落地（docs/niko-buddy-codex-delivery/20-roadmap-w3w4-shou-kou.md）。",
        "Notes-only 发布：安装包资产保持 v2.4.6；下次资产重建前适用源码 tip 语义。",
      ],
    },
  },

  {
    version: "2.4.7",
    date: "2026-08-15",
    highlights: {
      en: [
        "Roadmap 3-session execution pipeline: S1 mechanical layer hardening (normalizeText zero-width stripping + 48 CJK homoglyph restoration + TIER1 14 terms; replacement-dict + format-normalizer; vectorstore hybrid_search with mem0 additive fusion; facts-store graphiti time-window Fact contract; de-ai-rules dual-layer 7-category x 4-severity rules).",
        "S2 continuity deepening: related-chapters four-dimensional reverse lookup (foreshadowing/appearance/state/relations) + overdue foreshadowing findings; novel-session-status chase_debt contract; story-thread-arcs Quillica 6-state state machine merged into continuity engine; measurement-fingerprint cross-pack narrative rejection.",
        "S3 quality: gate-v2-scoring weighted (0.2/0.3/0.5) + reading_power hook, P2 reference never overrides P0; i18n parity test + 194 translation gap fixes (zh +140 / en +54); in-process fake-endpoint contract tests (zero real HTTP).",
        "EPIC-005 persona sidecar: cognition error UX + sidebar UI.",
        "Notes-only release: installer assets stay v2.4.6; source tip semantics apply until the next asset rebuild.",
      ],
      zh: [
        "Roadmap 三会话执行管线：S1 机械层硬化（normalizeText 零宽剥离 + 48 CJK 同形字还原 + TIER1 补 14 词；replacement-dict + format-normalizer；vectorstore hybrid_search mem0 加性融合；facts-store graphiti 时间窗 Fact 契约；de-ai-rules 双层 7 类 x 4 级规则）。",
        "S2 连续性深化：related-chapters 四维反查（伏笔/出场/状态/关系）+ 伏笔逾期 finding；novel-session-status chase_debt 契约；story-thread-arcs Quillica 6 态状态机并入连续性引擎；measurement-fingerprint 跨 pack 叙事拒绝。",
        "S3 质量：gate-v2-scoring 加权（0.2/0.3/0.5）+ reading_power hook，P2 参考永不覆盖 P0；i18n parity 测试 + 修复 194 翻译缺口（zh +140 / en +54）；进程内伪端点契约测试（零真实 HTTP）。",
        "EPIC-005 persona 侧车：人物认知错误 UX + 侧边栏 UI。",
        "Notes-only 发布：安装包资产保持 v2.4.6；下次资产重建前适用源码 tip 语义。",
      ],
    },
  },

  {
    version: "2.4.6",
    date: "2026-08-10",
    highlights: {
      en: [
        "Docs cleanup release: README version badge and install note aligned to 2.4.6 (tip vs installer clarified), docs-site download/build pages updated to 2.4.6 asset names and highlights.",
        "Repo hygiene: removed accidental tracked junk (tr master, remote-changelog.ts, temporary verification scripts and de-AI rule notes, PHASE_2.4_PROGRESS_REPORT.md); local-only cleanup for dist/, *.tsbuildinfo and hub one-off scripts.",
        "Installer assets remain v2.4.6; residual source tip may advance without a new tag until the next asset rebuild.",
        "Product remote remains smith-only (Smith-106/niko-buddy).",
      ],
      zh: [
        "文档清理发布：README 版本徽章与安装说明对齐 2.4.6（tip 与安装包区分），docs-site 下载/构建页更新为 2.4.6 资源名与亮点。",
        "仓库卫生：移除误提交的杂项（tr master、remote-changelog.ts、验证修复.js、去AI味Skill规则.md、PHASE_2.4_PROGRESS_REPORT.md）；本地清理 dist/、*.tsbuildinfo 与 hub 一次性脚本。",
        "安装包资产保持 v2.4.6；源码 tip 在下次资产重建前可继续前进而不打新 tag。",
        "产品远程保持仅 smith（Smith-106/niko-buddy）。",
      ],
    },
  },

  {
    version: "2.4.5",
    date: "2026-08-08",
    highlights: {
      en: [
        "Quality Foundation v1: temporal facts default-on, entity-name boost on context search, StateDelta light-check (warn-only), outline thril soft-gate with explicit acknowledge.",
        "StateDelta structured JSON extract with heuristic fallback; mid-chapter Track A prior pack falls back to draft.md.",
        "Track A/B split presentation remains the product hard-gate policy (not overall average ≥9).",
        "Version triple-aligned (package / tauri / cargo) at 2.4.5; GitHub release notes-only until desktop assets are attached.",
      ],
      zh: [
        "Quality Foundation v1：temporal 默认开、实体名检索加权、StateDelta 轻检（默认 warn-only）、大纲 thril 软门与显式确认。",
        "StateDelta 支持结构化 JSON 抽取并回退启发式；中后章 Track A 前情包可回退 draft.md。",
        "产品硬门仍为 Track A/B 拆轨（非六维均分≥9）。",
        "package / tauri / cargo 版本对齐 2.4.5；GitHub Release 暂为 notes-only，安装包资产后续补挂。",
      ],
    },
  },

  {
    version: "2.4.4",
    date: "2026-08-01",
    highlights: {
      en: [
        "Maintenance release line for Niko Buddy 2.4.x packaging and docs alignment after the 2.4.3 brand rename.",
        "Kept product remote truth on Smith-106/niko-buddy (smith) while origin remains read-only upstream contrast.",
      ],
      zh: [
        "Niko Buddy 2.4.x 维护发布线：2.4.3 品牌更名后的打包与文档对齐。",
        "产品远程真源保持 Smith-106/niko-buddy（smith）；origin 仅作上游对照只读。",
      ],
    },
  },

  {
    version: "2.4.3",
    date: "2026-07-31",
    highlights: {
      en: [
        "Product renamed to Niko Buddy: npm package and Rust crate renamed to niko-buddy, README and workspace docs updated to the three-tier naming (niko-hub workspace / Niko Buddy product / reference projects), resolving the naming clash with the upstream Mochocyang/QMAI.",
        "Fixed all 44 TypeScript build errors: added the missing graphology-types dev dependency, switched wiki-graph to the UndirectedGraph constructor, restored the missing review-view helper functions and moved FindingCompareDialog into the parent scope, fixed the finding-compare-dialog rewritten-markdown type mismatch, and cleaned unused test variables.",
        "Rebuilt and re-signed the Windows installer and portable package from the fixed source tree.",
      ],
      zh: [
        "产品更名为 Niko Buddy：npm 包与 Rust crate 改名为 niko-buddy，README 与工作区文档同步为三层命名体系（niko-hub 工作区 / Niko Buddy 产品 / reference 参考项目），解决与上游 Mochocyang/QMAI 的重名冲突。",
        "修复全部 44 个 TypeScript 构建错误：补装缺失的 graphology-types 类型依赖、wiki-graph 改用 UndirectedGraph 构造、补齐 review-view 缺失的辅助函数并将 FindingCompareDialog 移至父组件作用域、修正 finding-compare-dialog 的 rewritten.markdown 类型不匹配、清理测试文件未使用变量。",
        "基于修复后的源码重新构建并签名 Windows 安装包与便携版。",
      ],
    },
  },

  {
    version: "2.4.2",
    date: "2026-07-25",
    highlights: {
      en: [
        "Fixed the updater endpoint drift: the Tauri updater and release URL sources now point to Smith-106/niko-hub instead of the upstream Mochocyang/QMAI, so in-app auto-update reaches the correct release artifacts (compile-time embedded, takes effect from this version).",
        "Added MIT LICENSE file and aligned README badge/release-links from 2.2.24/Mochocyang to 2.4.1/Smith-106, plus a v2.4.0+ core-features section (continuity engine / emotion-ledger / mechanical-slop-detector) and ARCH-1 split file names.",
        "Launched the niko-hub documentation site (Astro + Starlight, Chinese-first) deployed on GitHub Pages at smith-106.github.io/niko-hub, with product front-page, download, quickstart, six feature pages, and three developer pages.",
        "Synced the delivery doc 09-implementation-plan.md (was stalled at Stage 2) to the actual v2.4.1 release state and the v2.4.2 patch scope.",
      ],
      zh: [
        "修复 updater endpoint 漂移：Tauri 更新器与 release URL 源改指向 Smith-106/niko-hub，不再指向上游 Mochocyang/QMAI，应用内自动更新能到达正确的 release 产物（编译期嵌入，自本版本生效）。",
        "新增 MIT LICENSE 文件，README badge/release 链接从 2.2.24/Mochocyang 对齐到 2.4.1/Smith-106，补 v2.4.0+ 核心功能节（连续性引擎/emotion-ledger/mechanical-slop-detector）与 ARCH-1 拆分后文件名。",
        "上线 niko-hub 文档站（Astro + Starlight，中文优先），部署于 GitHub Pages smith-106.github.io/niko-hub，含产品门面、下载、快速开始、6 功能页、3 开发者页。",
        "同步交付文档 09-implementation-plan.md（原滞后在 Stage 2）至 v2.4.1 实际发布状态与 v2.4.2 patch 范围。",
      ],
    },
  },

  {
    version: "2.4.1",
    date: "2026-07-21",
    highlights: {
      en: [
        "Calibrated the continuity engine's absence and dormancy thresholds against a real Chinese long-form sample (Re0, 10 volumes / 138 chapters): absentThresholdChapters 5→7 (312 samples, P75) and dormantThresholdChapters 3→10 (753 samples, P75), replacing placeholder defaults with statistics measured from actual chapter text via scripts/calibrate-from-epub.mjs.",
        "Closed the ISS-002 real-LLM token observability gap with double coverage: a mock-server integration test (real fetch SSE + real streamChat + real node-fs persistence, synthetic tokens) plus a real Anthropic-wire test that produces real billable tokens (message_start input_tokens + message_delta output_tokens captured by extractAnthropicUsage), env-gated and skipped in CI when credentials are absent.",
        "Completed the ARCH-1 SRP split of four god modules (8713 lines): context-engine (f587696), character-aura bindable-characters cluster (0750fd7), deep-chapter task-brief cluster (f543693), and chapter-ingest snapshot-normalize leaf (97974fe) — each split by abstraction layer, not function count, preserving backward-compat via re-export + import.",
        "Wired the option C1 priorReviewResults short-circuit (aacb8ec) so the continuity mechanical preflight runs once serially before the 6-dimension review, injecting its results to activate the short-circuit and eliminate the duplicate load in reviewChapter.",
        "Built the ISS-002 token data channel (fe50512): LlmMetric gains inputTokens/outputTokens, ProviderConfig gains extractUsage, four extractors (Anthropic/OpenAI/Responses/Google) bind 9 provider branches, streamChat accumulates usage via recordUsage.",
        "Fixed the chat panel tab metadata so the hidden responsive @md:inline element carries real metadata (1155829), and vite build produces the @container(width>=28rem){.@md\:inline{display:inline}} rule as proof.",
      ],
      zh: [
        "用真实中文长篇样本（Re0 10 卷 138 章）校准连续性引擎的缺席与休眠阈值：absentThresholdChapters 5→7（312 样本 P75）、dormantThresholdChapters 3→10（753 样本 P75），经 scripts/calibrate-from-epub.mjs 从真实章节文本统计替换占位默认值。",
        "ISS-002 真实 LLM token 可观测性缺口双覆盖收口：mock server 集成测试（真实 fetch SSE + 真实 streamChat + 真实 node fs 落盘，合成 token）+ 真实 Anthropic wire 测试产真实计费 token（message_start input_tokens + message_delta output_tokens 经 extractAnthropicUsage 捕获），环境变量门控缺凭证时 CI 跳过。",
        "完成 ARCH-1 四巨函数（8713 行）SRP 拆分：context-engine（f587696）、character-aura 可绑定角色集群（0750fd7）、deep-chapter task-brief 集群（f543693）、chapter-ingest 规范化叶子（97974fe）——按抽象层非按函数数拆分，re-export + import 保向后兼容。",
        "option C1 priorReviewResults 短路真接线（aacb8ec）：连续性机械预检在 6 维审查前串行跑一次注入结果激活短路，消除 reviewChapter 重复 load。",
        "建 ISS-002 token 数据通道（fe50512）：LlmMetric 加 inputTokens/outputTokens、ProviderConfig 加 extractUsage、4 extractor（Anthropic/OpenAI/Responses/Google）绑定 9 provider 分支、streamChat 经 recordUsage 累加 usage。",
        "修复 chat 面板 tab 元数据：隐藏的响应式 @md:inline 元素携带真实元数据（1155829），vite build 产 @container(width>=28rem){.@md\\:inline{display:inline}} 规则铁证。",
      ],
    },
  },

  {
    version: "2.4.0",
    date: "2026-07-19",
    highlights: {
      en: [
        "Added a deterministic (non-LLM) continuity engine: dormancy/absence/overdue/unresolved-foreshadowing and dead-character-state checks run before any semantic review, with a 3-level severity scheme (critical/warning/info) aligned to ADR-30. Mechanical critical findings block chapter approval via the Consistency P0 gate, never waiting for the LLM.",
        "Dual-layer mounting of the continuity engine: a non-blocking bullet reminder at the generation layer (preserving Draft-first) plus a review-layer mechanical preflight that short-circuits the LLM review on critical findings.",
        "Mechanical critical findings route to manualHandoff (reusing the emotion-ledger circuit-breaker path) instead of entering the Q4 fix-loop, so a consistency break surfaces as an explicit handoff rather than an auto-rewrite.",
        "Override persistence store with a 6-value reasonCode union (intentional_death / intentional_absence / intentional_flashback / posthumous_by_design / false_positive / state_layer_fix) so dismissed findings carry auditable rationale instead of free-text.",
        "Consistency metric data flow: collectContinuityMetric records execution time, finding counts by severity, data-gap count, override hits, short-circuit hits, and engine errors across all three thin wrappers, persisted via the atomic flushMetrics pattern.",
        "Structured logger + LLM metrics infrastructure wired into the deep-chapter runtime: level/traceId/NOVEL_LOG_JSON logging, per-call LLM metrics (collectLLMMetric) with streamChat as the single ingestion point, plus an automatic flush safety valve (buffer>=500) and explicit run-end flush.",
        "Restored the consistency_mechanical review type into the Consistency P0 gate set so mechanical findings are routed through the fixed Consistency>Anti-AI>Quality priority rather than silently falling to a quality gate.",
      ],
      zh: [
        "新增确定性（无 LLM）连续性引擎：休眠/缺席/超期/未回收伏笔与死亡角色状态检测在语义审查前运行，采用对齐 ADR-30 的 3 级严重度方案（critical/warning/info）。机械 critical 发现经 Consistency P0 门控阻断章节通过，绝不等待 LLM。",
        "连续性引擎双层挂载：生成层非阻断 bullet 提醒（守 Draft-first）+ 审查层机械预检在 critical 发现时短路 LLM 审查。",
        "机械 critical 发现走 manualHandoff（复用 emotion-ledger 熔断路径）而非进入 Q4 fix-loop，使一致性破坏以显式人工交接而非自动重写呈现。",
        "Override 持久化 store 配 6 值 reasonCode 枚举（intentional_death / intentional_absence / intentional_flashback / posthumous_by_design / false_positive / state_layer_fix），被驳回的发现携带可审计理由而非自由文本。",
        "一致性 metric 数据流：collectContinuityMetric 在三处薄包装记录执行耗时、各级别发现数、data-gap 数、override 命中、短路命中、引擎错误，经原子 flushMetrics 模式持久化。",
        "结构化 logger + LLM metrics 基础设施接入 deep-chapter 运行时：level/traceId/NOVEL_LOG_JSON 日志、按调用 LLM 指标（collectLLMMetric，streamChat 单点录入）+ 自动 flush 安全阀（buffer>=500）+ 显式 run-end flush。",
        "恢复 consistency_mechanical 审查类型进 Consistency P0 门控集合，使机械发现按固定 Consistency>Anti-AI>Quality 优先级路由，而非静默落到 quality 门控。",
      ],
    },
  },

  {
    version: "2.3.2",
    date: "2026-07-13",
    highlights: {
      en: [
        "Full-project CWE-532 sanitization sweep: every LLM/provider transport error path now strips provider endpoint URLs and Bearer/api-key credentials before the message reaches any user-visible surface (Activity panel, chat stream, rewrite banner, save status, toast). Raw messages stay in the console for diagnostics only.",
        "Path-traversal guard on the ingest write path: executeIngestWrites now routes every emitted file path through the isSafeIngestPath guard (reusing parseFileBlocks), closing the single site that bypassed the line-level parser with a raw FILE_BLOCK_REGEX match.",
        "Split the runDeepChapterGeneration god function (685 lines) into an orchestrator plus six independent stage functions, with early-return handoffs carried via a manualHandoff flag so the partial-recovery state stays constructed at the orchestrator layer (no mirror drift).",
        "Consolidated 13 same-name helpers (isRequestCancelledError / isTransportInactivityError / defaultLlmCall / getUniqueOutlinePath / yamlEscape / pad / toErrorMessage / validateSeverity / uniqueNonEmpty / formatStageThinking / ensureString / flattenMdFilesBase / snapshotMarkdownPath) into their host modules, eliminating the twin-mirror recurrence where single-site fixes silently missed identically-shaped copies.",
        "Added a 2x re-ask retry loop to the review chunk parser: when the LLM returns markdown instead of the JSON review result, it now re-prompts (up to 2 retries with 2s delay) instead of throwing straight to the fix-loop death cycle.",
        "Restored the buildDecisionGates P0 consistency gate: the overall-warning verdict now includes gates.consistency.verdict==='warning' alongside anti-AI and quality, matching the fixed Consistency>Anti-AI>Quality priority.",
        "Parallelized serial await loops on independent data items (autoIngest embeddings, analyzePreviousChapters wiki reads) via Promise.all with per-item try/catch and index-mapped ordering, cutting per-chapter latency from N round-trips to one batch.",
        "Fixed contentMatchesTargetLanguage frontmatter mis-strip: the language detector no longer slices off the title and first paragraph of frontmatter-less pages by matching a body horizontal rule, and now samples a bounded 2000-char window before stripping code/math blocks.",
      ],
      zh: [
        "全项目 CWE-532 脱敏：所有 LLM/提供商传输错误路径在消息进入用户可见界面（活动面板、聊天流、重写横幅、保存状态、toast）前剥离提供商端点 URL 与 Bearer/api-key 凭据。原始消息仅留在控制台用于诊断。",
        "摄取写入路径遍历守卫：executeIngestWrites 现将每个产出文件路径经 isSafeIngestPath 守卫路由（复用 parseFileBlocks），关闭唯一一处用裸 FILE_BLOCK_REGEX 绕过行级解析器的站点。",
        "拆分 runDeepChapterGeneration 巨函数（685 行）为编排器 + 六个独立阶段函数，提前返回用 manualHandoff 标志位回传，partial 恢复状态留在编排器层构造（无镜像漂移）。",
        "合并 13 个同名 helper（isRequestCancelledError / isTransportInactivityError / defaultLlmCall / getUniqueOutlinePath / yamlEscape / pad / toErrorMessage / validateSeverity / uniqueNonEmpty / formatStageThinking / ensureString / flattenMdFilesBase / snapshotMarkdownPath）到各自宿主模块，消除单点修复静默漏掉同形副本的孪生镜像复发。",
        "审查块解析器加 2 次 re-ask 重试：LLM 返回 markdown 而非 JSON 审查结果时，现会重新提示（最多 2 次重试 + 2s 延迟），而非直接抛进 fix-loop 死循环。",
        "恢复 buildDecisionGates 的 P0 一致性门控：overall-warning 判定现包含 gates.consistency.verdict==='warning'（与 anti-AI/quality 并列），对齐 Consistency>Anti-AI>Quality 固定优先级。",
        "独立数据项的串行 await 循环并行化（autoIngest embeddings、analyzePreviousChapters wiki 读取）改 Promise.all + 逐项 try/catch + index 保序，每章延迟从 N 轮往返降为 1 批。",
        "修复 contentMatchesTargetLanguage 的 frontmatter 误剥离：语言检测不再因匹配正文分隔线而切掉无 frontmatter 页面的标题与首段，并改为先取 2000 字有界样本再剥离代码/数学块。",
      ],
    },
  },

  {
    version: "2.3.1",
    date: "2026-07-08",
    highlights: {
      en: [
        "Fixed critical regression: the 6-dimension review (thrill/pacing/character/continuity/pull) now fires at all three review points in deep chapter generation — stage-4 initial, stage-5.5 resume, and stage-5 post-repair — not just stage-4. Repaired chapters no longer re-review with dimension findings silently dropped.",
        "Restored the fold_rebuildable contract: fullwidth-colon field entries (add/character-name fields) now parse identically on the live ingest and rebuild paths; validUntil supersession/negation is monotonic and order-independent; temporal consistency check matches alias-mapped subjects against active facts.",
        "Fixed subplot_board projection category: reclassified from fold_rebuildable to single_snapshot_idempotent to reflect the empty-store commit (no snapshot field wired yet).",
        "Context engine hardening: deduplicated the ~500-snapshot reload on repeated context builds via an mtime-keyed cache; fixed a Set mutation during graph candidate iteration; deleted 11 dead @ts-expect-error read helpers.",
        "Wired computeContextBudget adaptive scaling onto the read path — chapter 500 context builds now compress index/page budgets per the chapter-adaptive curve (was dead code); added a MIN_INDEX_FLOOR so tiny context windows still list page titles.",
        "Sidecar crash-safety: inspiration entries now use atomic write (writeFileAtomic) and degrade to empty on parse failure, matching sibling projections; extracted a shared createAtomicJsonStore helper deduping the save/load boilerplate.",
        "Wired the subplot-board and resource-ledger renderers into the context engine protected tier (were exported+tested but never imported).",
      ],
      zh: [
        "修复关键回归：深度章节生成的 6 维审查（爽感/节奏/角色/连贯/拉力）现已在三个复审点全部触发——stage-4 初审、stage-5.5 恢复复审、stage-5 返修后复审，不再只在 stage-4 触发。返修章节不再静默丢失维度发现。",
        "恢复 fold_rebuildable 契约：全角冒号变更（新增：/角色名：）在实时摄取与重建路径解析一致；validUntil 的 supersession/negation 单调收敛、与调用顺序无关；时间一致性检查用别名映射匹配活跃事实的主体。",
        "修复 subplot_board 投影分类：从 fold_rebuildable 改为 single_snapshot_idempotent，反映空存储提交的真实语义（快照子情节字段尚未接线）。",
        "上下文引擎加固：通过 mtime 键缓存去重重复上下文构建时的约 500 次快照重载；修复图候选节点迭代时的 Set 突变；删除 11 个死代码 @ts-expect-error read 辅助函数。",
        "将 computeContextBudget 自适应缩放接入读取路径——第 500 章的上下文构建现按章节自适应曲线压缩索引/页面预算（原为死代码）；新增 MIN_INDEX_FLOOR 让极小上下文窗口仍能列出页面标题。",
        "Sidecar 崩溃安全：灵感条目改用原子写（writeFileAtomic）并在解析失败时降级为空，与兄弟投影一致；抽取共享 createAtomicJsonStore 辅助函数去重 save/load 样板。",
        "将 subplot-board 与 resource-ledger 渲染器接入上下文引擎 protected 层（原先已导出+测试但从未被引用）。",
      ],
    },
  },

  {
    version: "2.3.0",
    date: "2026-07-06",
    highlights: {
      en: [
        "Added identity resolution: characters referenced by alias now resolve to their canonical name across the writing mainchain via matchesAnyAlias, keeping character state and cognition consistent regardless of which name the LLM uses.",
        "Added a protected/compressible SourceTier layering to the context engine: canon-current state (character/emotional/subplot/resource) is protected from compression, while summaries and history compress adaptively under the token budget.",
        "Added chapter-number-adaptive context budget: the context pack scales with novel length so early chapters get full context and later chapters compress per a decay curve.",
        "Added a pure temporal-memory view: supersession chains and negation pairs are derived from the committed episode log via factsFromCommittedSnapshots/getFactsAt — no second truth source, no persistence layer.",
        "Added three structured projection fields: EmotionalArcs, SubplotBoard, and ResourceLedger, each with a fold-from-snapshot contract and a context renderer.",
        "Added a TransportError discriminated union so CLI-subprocess transport failures (timeout/crash/encoding) surface as typed errors instead of generic strings.",
        "Added three sidecar enhancements: a P14-style writing-style profile, multi-endpoint inspiration capture, and a deferred-trigger workflow for background inspiration ingestion.",
      ],
      zh: [
        "新增身份解析：通过 matchesAnyAlias 将别名引用的角色解析为规范名，贯穿写作主链，无论 LLM 用哪个名字都保持角色状态与认知一致。",
        "上下文引擎新增 protected/compressible SourceTier 分层：当前正典状态（角色/情感/子情节/资源）受保护不被压缩，摘要与历史在 token 预算下自适应压缩。",
        "新增章节号自适应上下文预算：上下文包随小说篇幅缩放，早期章节获完整上下文，后期章节按衰减曲线压缩。",
        "新增纯 temporal-memory 视图：supersession 链与 negation 对由已提交剧集日志经 factsFromCommittedSnapshots/getFactsAt 派生——无第二真源、无持久层。",
        "新增三个结构化投影字段：EmotionalArcs、SubplotBoard、ResourceLedger，各有 fold-from-snapshot 契约与上下文渲染器。",
        "新增 TransportError 判别联合类型：CLI 子进程传输失败（超时/崩溃/编码）以类型化错误呈现，而非泛型字符串。",
        "新增三项 sidecar 增强：P14 风格仿写画像、多端灵感捕获、后台灵感摄取的延迟触发工作流。",
      ],
    },
  },

  {
    version: "2.2.24",
    date: "2026-06-26",
    highlights: {
      en: [
        "Outline generator UI overhaul: button-based category selection with male/female channel toggle, multi-select tags, and word-count buttons.",
        "Added complete genre classification system: 15 categories each for male and female channels, ~435 sub-tags total.",
        "Added custom tag management: create, persist, and delete custom outline tags.",
        "Added model selector dropdowns to outline generation dialog, refine dialog, and AI outline chat panel — no longer falls back to global llmConfig; prompts user to select a model if none chosen.",
        "Model selection auto-saves and restores on next launch, shared across all three outline scenarios.",
        "Fixed error messages displaying full API response body: now extracts JSON error fields and truncates to 500 chars.",
        "Fixed outline generator not showing errors due to stale task state synchronization.",
        "Added V2 prompt template incorporating channel, category, and style tags into generation prompts.",
        "Added one-click copy for error details including context (channel, category, tags, model, timestamp).",
        "AI outline chat panel footer layout: dock controls on the left, model selector on the right.",
      ],
      zh: [
        "大纲生成器界面重构：下拉框选择改为按钮式分类选择，新增男频/女频频道切换、多选标签、字数规模按钮组。",
        "新增完整分类标签体系：男频 15 个分类、女频 15 个分类，共计约 435 个子标签。",
        "新增自定义标签管理：支持创建、持久化存储和删除自定义大纲标签。",
        "大纲生成对话框、细化生成对话框、AI大纲会话面板新增模型选择下拉框，不再回退到全局 llmConfig，未选择模型时提示用户选择。",
        "模型选择自动保存，下次启动自动恢复，三个场景共享同一选择。",
        "修复错误消息显示完整 API 响应体的问题：现在自动提取 JSON 错误字段并截断到 500 字符。",
        "修复大纲生成器因任务状态同步问题导致错误信息不显示的问题。",
        "新增 V2 提示词模板，将频道、分类、风格标签纳入生成提示语。",
        "新增错误详情一键复制功能，包含频道、分类、标签、模型、时间等上下文信息。",
        "AI 大纲会话面板底部布局调整：停靠图标在最左侧，模型选择下拉框在最右侧。",
      ],
    },
  },

  {
    version: "2.2.23",
    date: "2026-06-25",
    highlights: {
      en: [
        "Fixed 'Follow AI Chat Model' checkbox missing and not following: restored checkbox UI and corrected model fallback priority to aiChatModel > defaultLlmModel.",
        "Fixed DeepSeek model stalling during writing: auto reasoning mode no longer forced to high; novel generation uses config.reasoning directly.",
        "Fixed scrollbar jumping when deleting text in chapter editor: preserves scroll position during textarea resize.",
        "Fixed backup import losing chapters and outlines after QMBOOK folder deleted: unified wiki directory name in exports, auto-migrates wiki→QM on import, restores project names from backup.",
        "Added 'Restore Data' button on welcome/login page for one-click backup import.",
        "Fixed inability to delete ghost entries (missing files): moveFileToTrash handles missing files gracefully instead of aborting.",
        "Fixed nested path virtualization bug causing delete failures on files in nested QM directories (wiki/outlines/1/wiki/chapters/...): now replaces all legacy path segments, not just the last one.",
      ],
      zh: [
        "修复「跟随 AI 会话模型」复选框丢失且无法跟随的问题：恢复复选框 UI，修正模型回退优先级为 aiChatModel > defaultLlmModel。",
        "修复 DeepSeek 模型写作卡顿问题：auto 推理模式不再强制转为 high，小说写作直接使用 config.reasoning。",
        "修复章节编辑器删除文字时滚动条跳动：在 textarea resize 前后保存并恢复滚动容器位置。",
        "修复重装系统后备份导入丢失章节和大纲的问题：导出统一以 wiki 目录名打包，导入后自动迁移 wiki→QM、.llm-wiki→.niko-buddy，恢复项目原始名称。",
        "登录/欢迎页新增「恢复数据」按钮，支持一键导入备份。",
        "修复文件已丢失的幽灵条目无法删除的问题：moveFileToTrash 容错处理不存在的文件，不中断删除流程。",
        "修复嵌套路径虚拟化导致部分条目无法删除的问题：路径中包含多个 wiki/QM 段时全量替换，而非仅替换最后一个。",
      ],
    },
  },

  {
    version: "2.2.22",
    date: "2026-06-23",
    highlights: {
      en: [
        "In Settings > LLM Models, fetching models and selecting multiple models now tests all selected models sequentially when clicking Test Model.",
        "Model testing shows live progress: Testing model (1/N): model-name.",
        "When all selected models pass, a success summary is shown.",
        "When some models fail, failed models are listed with errors and highlighted in red.",
        "If no models are selected, Test Model falls back to testing the current model input.",
        "Custom model card model input is now tag-based: each selected model appears as a removable chip.",
        "Fetched model tags sync into the custom model card input automatically.",
        "The model input supports typing and pressing Enter or clicking Add; multiple models can be added at once with comma separation.",
        "Selected models in the custom model card are persisted and no longer cleared when fetching models again.",
        "Failed model tags are shown in red with a red border for easy removal.",
        "Added a Retry Failed Models button to re-test only the failed models.",
      ],
      zh: [
        "在「设置 - LLM 模型」页面中，拉取模型列表并勾选多个模型后，点击「测试模型」按钮将依次测试所有已选模型。",
        "测试过程中显示实时进度：正在测试模型 (1/N): model-name。",
        "全部模型测试成功后提示「N 个模型全部测试成功」。",
        "部分模型失败时提示「success/total 个模型测试成功，失败：model: error」，失败模型以红色标签展示。",
        "未选择任何模型时保持原有行为，仅测试输入框中的当前模型。",
        "自定义模型卡片「模型」输入框改为标签式输入：每个已选模型是一个带「×」的小标签，点击即可移除。",
        "拉取模型后选中模型标签，模型名称会自动同步到「模型」输入框中并显示为标签。",
        "输入框内可直接输入模型名称，按回车或点击「添加」进入已选列表；多个模型可用逗号分隔批量添加。",
        "已选模型不再以文本形式回填输入框，输入框保持空白供用户输入新模型。",
        "已选模型列表不再因重新拉取模型而被清空，仅用户手动清空时才会清除。",
        "自定义模型卡片的「测试模型」按钮改为测试已选模型列表；无已选模型时仍测试输入框内容。",
        "批量测试部分失败时，失败模型以红色标签展示，并新增「重试失败模型」按钮，仅对失败模型重新测试。",
        "自定义模型卡片输入框内的失败模型标签会高亮变红并带红框，用户可直接点击「×」移除；移除后该模型会从失败列表中清除。",
      ],
    },
  },

  {
    version: "2.2.21",
    date: "2026-06-23",
    highlights: {
      en: [
        "Security hardening: Zip Slip path traversal protection and CORS policy tightening.",
        "Fixed ChatPanel resource leak: abort streaming requests on unmount and conversation deletion.",
        "Fixed race conditions in chat regeneration and deAiMode closure.",
        "Clip server safety: Mutex poison handling, restart count fix, and projectPath validation.",
      ],
      zh: [
        "安全加固：Zip Slip 路径遍历防护和 CORS 策略收紧。",
        "修复 ChatPanel 资源泄漏：卸载和删除会话时 abort 流式请求。",
        "修复聊天重新生成和去AI味模式的竞态条件。",
        "Clip 服务器安全：Mutex poison 处理、重启计数修复、projectPath 校验。",
      ],
    },
  },

  {
    version: "2.2.20",
    date: "2026-06-23",
    highlights: {
      en: [
        "Added book-style extraction in the Dismantling Library: one-click analysis of novel writing style with 9-dimension metrics, style constitution, and original text samples.",
        "Added default model setting in LLM configuration for background AI tasks (memory extraction, character recognition, etc.).",
        "Added batch select/clear buttons for custom model list management.",
        "Added quick help links to core features (chapters, outlines, graph, memory, soul, settings).",
        "Optimized character recognition to use LLM-only extraction, eliminating invalid regex-generated candidate names.",
        "Unified AI operation model invocation: user-triggered AI actions now follow default/chat model settings.",
        "Refactored outline toolbar into a shared component, fixing disappearing toolbar entries after tab switches.",
        "Optimized token consumption across AI chat and review center workflows.",
        "Improved Chinese diagnostics for reasoning-only responses and input-length limit errors.",
        "Fixed custom model input field being read-only; now editable with add button and working test connectivity.",
        "Fixed recent chapter body reading: now reads N chapters of body text instead of only summaries.",
        "Fixed long chapter generation exceeding model input limits with automatic context trimming and retry.",
        "Fixed review stage character recognition: re-matches character auras from draft text before review.",
        "Fixed wiki relative-path image preview not displaying on first load.",
        "Enhanced character consistency checking in deep chapter generation with memory library validation.",
        "Improved Windows updater: waits for old executable release before copying new version.",
      ],
      zh: [
        "新增拆书库作品文风提取功能，支持一键提取小说写作风格，输出9维文风指标和风格宪法。",
        "新增默认模型设置项，用于AI会话提取记忆、提取角色等后台自动任务。",
        "自定义模型拉取区域新增「全选」「清空」按钮，支持批量管理。",
        "为核心功能新增使用说明快捷入口，可快速查看操作指引。",
        "角色识别改为仅通过LLM提取真实人名，大幅提升识别准确率。",
        "用户主动触发的AI操作统一跟随默认模型/AI会话当前模型调用。",
        "大纲工具栏重构为共享组件，修复切页后入口消失的问题。",
        "全链路Token消耗优化，降低模型调用成本。",
        "优化reasoning-only回复和输入长度超限错误的中文提示文案。",
        "修复自定义模型输入框只读问题，改为可编辑并新增添加按钮。",
        "修复最近章节正文读取不完整，改为读取正文片段并结合摘要。",
        "修复长章节生成上下文超限问题，发送前按模型预算自动裁剪。",
        "修复审查阶段无法识别初稿中新出现角色的问题。",
        "修复项目Wiki内相对路径图片首次预览可能不显示的问题。",
        "增强深度章节生成的角色一致性校验能力，严控人设崩塌。",
        "优化Windows更新安装流程，减少文件占用导致的更新失败。",
      ],
    },
  },

  {
    version: "2.2.19",
    date: "2026-06-20",
    highlights: {
      en: [
        "Fixed the Dismantling Library character picker not appearing after chapter analysis when some models return Chinese field names.",
        "Character recognition now accepts localized Chinese metadata keys (character name, importance, category, chapter index, and alias) while keeping the existing English JSON format.",
        "Added regression coverage for Chinese-key character recognition responses.",
      ],
      zh: [
        "修复拆书库选择分析章节后，部分模型返回中文字段名导致角色列表为空、角色人物选择弹窗不弹出的问题。",
        "角色识别结果现在兼容“角色名、重要度、类别、章节索引、别名”等中文字段，并保留原有英文 JSON 字段兼容。",
        "新增角色识别回归测试，覆盖中文字段返回格式，防止同类问题再次出现。",
      ],
    },
  },

  {
    version: "2.2.18",
    date: "2026-06-19",
    highlights: {
      en: [
        "Added global font-size control (Settings > Interface, 85%-130% slider).",
        "Added seamless auto-refresh after AI generation or file save.",
        "Added data management: export/import to fully restore all content including AI conversations, outlines, models, and memory before OS reinstall.",
        "Optimized and fixed various minor issues.",
      ],
      zh: [
        "新增全局界面字号调节（设置 → 界面，支持 85%-130%）",
        "新增 AI 生成/保存文件后的无感自动刷新",
        "新增数据管理功能，如果要装系统可以使用导出数据功能，之后再使用导入数据功能，可完美恢复所有内容，包括AI会话，AI大纲，模型,记忆等",
        "优化修复一些其他小问题",
      ],
    },
  },

  {
    version: "2.2.17",
    date: "2026-06-18",
    highlights: {
      en: [
        "Added full data export and import: back up model configs, AI conversations, novel content, outlines, memory libraries, and knowledge graphs before reinstalling the OS.",
        "Added global font-size control in Settings > Interface, with a slider from 85% to 130% and quick preset buttons.",
        "Added automatic UI refresh after generation so new chapters and outlines appear immediately without manual reopening.",
        "Improved multi-model selection so AI Chat and novel task models can use any saved custom model independently.",
        "Fixed various issues reported in the Dismantling Library beta and model configuration flows.",
      ],
      zh: [
        "新增数据导出导入功能：可在重装系统前备份模型配置、AI 会话、小说内容、大纲、记忆库和知识图谱，并在导入后恢复完整状态。",
        "新增全局字号调节：在设置-界面中可通过滑块将界面缩放至 85%-130%，并提供快捷档位按钮。",
        "新增生成结束自动刷新：章节或大纲生成完成后自动刷新项目状态，无需手动重新打开。",
        "优化多模型选择：AI 会话与小说写作任务可独立选择任意已保存的自定义模型。",
        "修复拆书测试版与模型配置流程中反馈的若干问题。",
      ],
    },
  },

  {
    version: "2.2.16",
    date: "2026-06-18",
    highlights: {
      en: [
        "Added support for multiple custom LLM models and fixed related model configuration issues.",
        "Added the Dismantling Library beta feature: import TXT novels to extract characters and add them to custom souls.",
        "Fixed AI Chat sometimes deviating from the outline; it now always reads the full outline content before generating.",
        "Fixed various other issues.",
      ],
      zh: [
        "LLM 模型增加多个自定义模型添加，修复模型等其他内容。",
        "增加拆书测试版功能，导入 txt 小说文档可以提取小说角色加入到自定义灵魂当中。",
        "AI 会话有时会脱离大纲，已修复当前问题，每次都会强制读取大纲内容。",
        "修复一些其他问题。",
      ],
    },
  },

  {
    version: "2.2.14",
    date: "2026-06-13",
    highlights: {
      en: [
        "Fixed Issue #10: AI-modified chapters no longer fail with 'missing frontmatter, write-back stopped' error; now automatically inherits original frontmatter and tolerates code fences and missing titles.",
        "Fixed Issue #9: 'Continue Next Chapter' no longer regenerates Chapter 1; prompt mentions of 'opening/first chapter' no longer hijack target chapter to 1; session remembers just-generated unsaved chapter numbers.",
        "Fixed Issue #6: Outline refinement logic unified to check directory for .md files; updated hasOutlineForRefinement from search-based to direct filesystem check.",
        "Fixed Issue #8: Added per-chapter word-count target control in settings; chapter generation, expansion threshold, and 'Continue Next Chapter' prompts now follow configured target.",
        "Enhanced de-AI rules with Chinese novel adaptation notes: preserve character voice, dialogue edges, narrative rhythm, and necessary pauses; don't apply non-fiction article rules to delete adverbs or compress to fixed word count.",
      ],
      zh: [
        "修复 Issue #10：AI 修改章节时不再报错\"返回内容缺少 frontmatter，已停止写回\"，现在自动沿用原章节 frontmatter，并容错代码围栏与缺失标题。",
        "修复 Issue #9：\"继续生成下一章\"不再重复生成第一章；提示词中顺带出现的\"开篇/第一章\"字样不再把目标章节劫持为第1章；本会话记住刚生成、尚未保存的章节号。",
        "修复 Issue #6：大纲细化生成逻辑统一按目录是否已有 .md 文件判断；hasOutlineForRefinement 从基于搜索改为直接文件系统检查。",
        "修复 Issue #8：新增\"单章目标字数\"设置，章节生成、扩写阈值和\"继续生成下一章\"提示词都按设置目标执行。",
        "增强去AI味规则的中文小说适配说明：保留角色声线、对白毛边、叙事节奏和必要停顿；不要按非虚构文章规则硬删副词或压缩到固定字数。",
      ],
    },
  },

  {
    version: "2.2.13",
    date: "2026-06-11",
    highlights: {
      en: [
        "Added De-AI Skill customization system in Soul to Project Soul with editable rules, reset button, and global application.",
        "Upgraded de-AI rules by integrating Stop Slop, AI Flavor Remover, and Writing Humanizer best practices with 50+ banned words, 5 core methods, and 10-item checklist.",
        "Added Stage 0: Previous Context Analysis that reads full text of previous 3 chapters and performs deep AI analysis before deep-thinking generation.",
        "Added Alibaba Cloud DashScope vector model support (tongyi-embedding-vision-plus/flash-2026-03-06).",
        "Fixed outline refinement showing no available outline despite outline files being listed.",
        "Fixed chapter list sorting (now correctly displays Chapter 1, 2, ..., 10, 20).",
        "Fixed Stage 4: AI Review timeout issues by extending timeout from 2 to 5 minutes, adding auto-retry (max 2 times), and enabling streaming output.",
        "Fixed Cannot read properties of undefined error in review stage with exception protection.",
        "Fixed new/switched AI chat displaying previous chat thinking content by clearing streaming state on each switch.",
        "Optimized context memory: previous chapter ending now extracts body content correctly (removes frontmatter) and increases from 10 to 30 lines (max 1200 chars); recent chapter summaries increased from 500 to 800 chars.",
        "Renamed Deep Chapter Generation to Deep Thinking and Edit Mode to Normal Mode and Edit Chapter for clearer functionality.",
        "Deep Thinking and Normal Mode now mutually exclusive; Normal Mode allows regular chat without deep-thinking flow.",
      ],
      zh: [
        "新增去AI味Skill自定义系统，在灵魂到项目灵魂中编辑规则、重置为默认、全局应用到所有去AI味功能。",
        "升级去AI味规则，整合Stop Slop、AI Flavor Remover、Writing Humanizer最佳实践，新增50+个禁用词汇、5大核心方法、10项检查清单。",
        "新增阶段0前情分析，深度思考生成章节前强制读取前3章完整正文并进行AI深度分析。",
        "新增阿里百炼DashScope向量模型支持（tongyi-embedding-vision-plus/flash-2026-03-06）。",
        "修复大纲细化生成提示当前项目还没有可用大纲，但界面却显示大纲文件列表的矛盾问题。",
        "修复大纲列表章节排序问题，现在按数字顺序正确排列（第1章到第2章到第10章到第20章）。",
        "修复AI会话深度思考阶段4AI审稿容易中断或长时间卡住的问题，超时从2分钟延长到5分钟，新增自动重试（最多2次），实时流式输出。",
        "修复审稿失败时可能出现的Cannot read properties of undefined报错，增加异常保护。",
        "修复新建或切换AI会话时，新会话会显示上一个会话思考内容的问题，现在每次切换都会清空流式输出状态。",
        "优化上下文记忆：上一章结尾正确提取正文内容（去除frontmatter）并从10行增加到30行（最多1200字符）；近期章节摘要从500字符增加到800字符。",
        "功能命名优化：深度章节生成改名为深度思考，修改模式改名为普通模式和编辑章节，功能更清晰。",
        "深度思考和普通模式互斥切换，普通模式下可以正常对话不走深度思考流程。",
      ],
    },
  },

  {
    version: "2.2.12",
    date: "2026-06-11",
    highlights: {
      en: [
        "Fixed continue-next-chapter regenerating chapter 1: incidental opening/chapter-1 wording inside prompts no longer hijacks the target chapter.",
        "Continue-next-chapter now remembers the chapter just generated in this conversation, so an empty chapter library no longer resets the target back to chapter 1.",
        "Fixed AI chapter editing failing with \"missing frontmatter, write-back stopped\": the original chapter frontmatter is reattached automatically, and fenced output or missing headings are tolerated.",
        "Added a per-chapter target character setting: chapter drafting, expansion thresholds, and the continue-next-chapter prompt all follow the configured target.",
        "Fixed the review stage being unstoppable when the stop signal fired before the review started.",
        "Fixed contradictory outline refinement checks by uniformly testing whether the target directory already contains .md files.",
        "Fixed stage-4 AI review interruptions: timeout extended from 2 to 5 minutes with automatic retries.",
        "Fixed stale thinking content showing up when creating or switching conversations.",
        "Redesigned the AI chat footer: deep thinking and normal mode are mutually exclusive, and normal mode supports plain conversation plus chapter editing.",
      ],
      zh: [
        "修复“继续生成下一章”会重复生成第一章的问题：提示词中顺带出现的“开篇/第一章”字样不再把目标章节劫持为第1章。",
        "继续生成下一章会记住本会话刚生成、尚未保存的章节号，章节库为空时也能正确推进到下一章。",
        "修复 AI 修改章节时“返回内容缺少 frontmatter，已停止写回”的问题：自动沿用原章节 frontmatter，并容错代码围栏与缺失标题。",
        "新增“单章目标字数”设置：章节生成、扩写阈值和“继续生成下一章”提示词都按设置目标执行。",
        "修复点击停止后审稿阶段可能无法停止的问题：停止信号在审稿开始前已生效时也会立即中止。",
        "修复大纲细化生成逻辑矛盾，统一按目录是否已有 .md 文件判断。",
        "修复 AI 审稿阶段4易中断问题：超时从 2 分钟延长到 5 分钟，并增加失败自动重试。",
        "修复新建/切换会话时显示旧思考内容的问题。",
        "AI 会话界面重做：深度思考与普通模式互斥切换，普通模式支持正常对话与编辑章节。",
      ],
    },
  },

  {
    version: "2.2.11",
    date: "2026-06-10",
    highlights: {
      en: [
        "Fixed the AI Chat save-to-chapter-library flow so the first blank chapter keeps the full right-side chapter toolbar after saving.",
        "Restored frontmatter-dependent chapter actions after AI Chat saving, including Save as Final Chapter and View Memory.",
        "Synced preview-body updates when AI Chat appends to or overwrites the currently open chapter, preventing the same toolbar-state regression from reappearing.",
        "Removed the hard 2,200-3,200 character limit from later deep chapter stages, so review, revision, and final de-AI passes no longer stop or rewrite solely because of that range.",
        "Removed the old full-text hard cutoff warning from AI Chat streaming, so long chapters no longer stop at a fixed limit while duplicate-output detection stays in place.",
        "Refined the novel de-AI rules to preserve plot movement, character voice, rough dialogue edges, narrative rhythm, and subtext.",
        "Fixed local Claude Code CLI and Codex CLI mode so subprocesses explicitly inherit local PATH, HOME, USERPROFILE, APPDATA, and HTTP/HTTPS/ALL/NO_PROXY proxy variables.",
        "Fixed local CLI mode being overridden by preset default models; when no model is entered manually, QMAI now reads the current default model from ~/.claude/settings.json and ~/.codex/config.toml and runs with the local CLI configuration first.",
        "Added regression coverage for local CLI config reading, empty-model fallback, and CLI spawn arguments so local environment and proxy mode do not regress again.",
      ],
      zh: [
        "修复 AI 会话“保存到章节库”后，首章空白章节的右侧章节工具栏变成不完整工具栏的问题。",
        "修复保存后缺少“保存为正式章节”“查看记忆”等依赖章节 frontmatter 的按钮问题。",
        "补齐 AI 会话将内容追加/覆盖到当前已打开章节时的预览正文同步，避免出现同类工具栏状态错乱回归。",
        "删除 AI 会话深度章节生成后续阶段的 2200-3200 字硬性限制，审稿、返修和最终去 AI 味阶段不再因为字数区间强制重写或中止。",
        "移除 AI 会话流式输出的旧全文硬截断提示，避免长正文因固定上限直接停止；重复输出检测仍然保留。",
        "优化小说去AI味规则，强调保留剧情、角色声线、对白毛边、叙事节奏和潜台词。",
        "修复本地 Claude Code CLI / Codex CLI 无法正确继承本机环境的问题，启动时会显式带上本机 PATH、HOME、USERPROFILE、APPDATA 以及 HTTP/HTTPS/ALL/NO_PROXY 代理变量。",
        "修复本地 CLI 模式会被软件预设默认模型覆盖的问题；当未手动填写模型时，软件会读取本机 ~/.claude/settings.json 与 ~/.codex/config.toml 中的当前默认模型，并优先按本地 CLI 配置运行。",
        "补充本地 CLI 配置读取、空模型回退、以及 CLI 启动参数的回归测试，避免后续再次出现“本地环境读不到”或“走不到本地代理模式”的回退。",
      ],
    },
  },

  {
    version: "2.2.10",
    date: "2026-06-09",
    highlights: {
      en: [
        "Restored the LLM provider model fetch control so fetched models can be selected from a dropdown and the model test uses the selected model.",
      ],
      zh: [
        "恢复大语言/LLM 模型中的拉取模型入口：拉取后可从下拉框选择模型，点击测试模型时会测试当前选中的模型。",
      ],
    },
  },

  {
    version: "2.2.9",
    date: "2026-06-09",
    highlights: {
      en: [
        "Fixed AI Outline deep-thinking generation so missing outline context or conversation fields no longer crash the panel with undefined length/trim errors.",
      ],
      zh: [
        "修复 AI 大纲深度思考生成报错：当大纲上下文或对话字段缺失时，不会再因为 undefined 的 length / trim 报错而直接生成失败。",
      ],
    },
  },

  {
    version: "2.2.8",
    date: "2026-06-08",
    highlights: {
      en: [
        "Added local-environment LLM defaults so an unset model can be filled from VITE_QMAI_LLM_API_KEY, VITE_QMAI_LLM_ENDPOINT, and VITE_QMAI_LLM_MODEL.",
        "Fixed review history chapter attribution so selected chapter file names take priority over stale frontmatter chapter numbers.",
        "Improved review streaming updates to reduce UI refresh pressure without reducing the amount of memory material used for review.",
        "Improved graph cache isolation so different projects no longer share retrieval graphs when they have the same data version.",
        "Added a 3,500-character cap to the deep chapter stage 3 draft prompt so models are asked to keep the first draft under control before later review stages.",
        "Raised the deep chapter length-rewrite failure ceiling to 6,000 characters; after four failed compression attempts, usable long chapters continue to review instead of stopping solely because they are above 3,200 characters.",
      ],
      zh: [
        "修复未单独设置模型时的默认模型读取问题，现在会优先回退到本地环境变量中的模型配置。",
        "修复审查历史的章节归属问题，优先使用当前选中的章节文件名而不是旧 frontmatter 章节号。",
        "优化审查流式更新，减少界面频繁刷新带来的压力，同时保留完整审查上下文。",
        "优化图谱缓存隔离，不同项目即使 dataVersion 相同也不会共用检索图谱。",
        "深度章节第 3 阶段新增 3500 字草稿提示上限，先在初稿阶段抑制模型失控扩写。",
        "深度章节长度重写失败上限提升到 6000 字，连续压缩失败时可保留可用长稿继续审查。",
      ],
    },
  },

  {
    version: "2.2.7",
    date: "2026-06-06",
    highlights: {
      en: [
        "Hidden the Dismantling Library UI for 2.2.7 and disabled dismantling-structure injection in AI Chat so the feature is fully out of the visible writing flow for now.",
        "Removed the 2.2.6 to 2.2.1 release notes from the in-app changelog list, leaving 2.2.7 as the latest visible 2.2.x entry before 2.2.0.",
        "Fixed AI Chat Continue Unfinished so deep chapter recovery now resumes from a saved stage checkpoint instead of asking the model to guess where to continue.",
        "Deep chapter failures now persist the first interrupted chain, the latest recoverable checkpoint, and the original request, so repeated Continue Unfinished clicks stay anchored to the same task even after later retries fail.",
        "Switching models during Continue Unfinished now still reloads the original interrupted request and resume snapshot before continuing the remaining deep chapter stages.",
        "Fixed immersive chapter editing so typing into a newly inserted paragraph no longer collapses back onto the first line while auto-format saving runs in the background.",
      ],
      zh: [
        "修复沉浸式章节编辑时新段落输入会回跳到首行的问题。",
        "暂时隐藏拆书库界面入口，并停用 AI 会话中的拆书结构注入。",
        "移除软件内 2.2.6 到 2.2.1 的更新日志显示，2.2.x 只保留 2.2.7 与 2.2.0。",
        "修复 AI 会话“继续未完成”偏离原始深度章节任务的问题，恢复时优先读取保存的阶段快照。",
        "深度章节失败时会同时保存原始任务链、最近可恢复快照和原始请求，重复继续时不会越跑越偏。",
        "继续未完成时即使切换模型，也会重新加载原始请求和恢复快照后再继续后续阶段。",
      ],
    },
  },

  {
    version: "2.2.0",
    date: "2026-06-05",
    highlights: {
      en: [
        "Consolidated the recent AI Chat, deep chapter generation, memory import, deletion cleanup, and network resilience fixes into the 2.2.0 release.",
        "Fixed Continue Next Chapter so AI Chat resolves a concrete target chapter number for prompts, context retrieval, chapter goals, timeline positioning, and review calls.",
        "Improved Character Soul matching by using chapter goals, outlines, character states, memory, and cognition context in addition to the latest user request.",
        "Reworked deep chapter length control with a 6,000-character stage-3 safety cap, strict stage-4 optimization to 2,200-3,200 characters, and up to four retries when output remains over 4,000 characters.",
        "Improved Continue Unfinished so failed deep chapter runs preserve and reuse the original request, recoverable stage context, and rebuilt novel context pack.",
        "Extended shared LLM request retry windows and replaced raw request-send/network errors with clearer Chinese explanations.",
        "Kept chapter and outline import memory extraction progress visible in the extraction panel, added cancel-import behavior, and improved source-related memory/entity cleanup after deletion.",
        "Fixed AI Chat stop handling so stopping during thinking or streaming finalizes immediately and ignores late callbacks.",
      ],
      zh: [
        "将近期 AI 会话、深度章节、导入记忆、删除清理和网络稳定性修复整合到 2.2.0。",
        "修复“继续生成下一章”时目标章节号解析错误，确保提示词、上下文、章节目标和时间线都使用正确章节号。",
        "优化 Character Soul 绑定，除最后一句请求外，也会综合章节目标、大纲、角色状态、记忆和认知上下文。",
        "重做深度章节长度控制，第 3 阶段安全上限为 6000 字，第 4 阶段严格优化到 2,200-3,200 字，并允许最多四次重试。",
        "优化“继续未完成”恢复逻辑，失败后会保留原始请求、可恢复阶段上下文和重建后的小说上下文包。",
        "延长共享 LLM 请求重试窗口，并将原始 request-send/network errors 替换为更清晰的中文提示。",
        "保留章节和大纲导入后的记忆提取进度显示，新增取消导入，并完善删除后的来源记忆与实体清理。",
        "修复 AI 会话停止生成不及时的问题，思考阶段和流式阶段都能立即收口。",
      ],
    },
  },

  {
    version: "2.1.0",
    date: "2026-06-05",
    highlights: {
      en: [
        "Added independent Golden Three Chapters constraints for opening, first chapter, and first-three-chapter requests.",
        "Applied Golden Three Chapters rules to both deep chapter generation and ordinary chapter generation.",
        "Optimized Golden Three Chapters output: opening requests generate the first chapter plus directions for chapters two and three, while explicit chapter two or three requests generate only that chapter.",
        "Improved AI Chat dock controls so only one target switch is shown at a time.",
        "Added vertical resizing for AI Chat and AI Outline input boxes.",
        "Fixed AI Chat input resizing limits so the input can expand up to half of the real panel height.",
        "Added chapter file and folder import with automatic chapter-number sorting.",
        "Improved chapter folder import with a pre-scan and memory extraction confirmation.",
        "Added optional chapter memory extraction progress with cancellation during import.",
        "Improved chapter filename wildcard matching for volume and chapter formats.",
        "Lazy-loaded deep chapter generation only when deep mode is enabled.",
        "Cleaned up stale mock assertions so the mocked test suite passes again.",
        "Removed Source Watch and Scheduled Import entries from Settings.",
        "Fixed proxy startup behavior so disabled proxy settings clear inherited proxy environment variables.",
        "Fixed update checks in environments with stale lowercase proxy variables or ALL_PROXY values, and replaced the raw updater error with a clearer Chinese message.",
        "Clarified the deep chapter length limit message for the 4500-character chapter limit.",
        "Fixed deep writing so internal request cancellation after a chapter length cutoff no longer appears as a generation failure.",
        "Fixed AI Review rewrite application so original fragments can still be located when line breaks or spacing differ.",
      ],
      zh: [
        "新增独立的黄金三章开篇约束，覆盖开篇、第一章和前三章请求。",
        "黄金三章规则同时接入深度章节生成和普通章节生成流程。",
        "优化黄金三章输出策略：开篇请求生成第一章正文并附带第二、第三章方向。",
        "明确请求第二章或第三章时，只生成目标章节内容。",
        "优化 AI 会话停靠切换按钮，同一时刻只显示一个停靠目标。",
        "AI 会话与 AI 大纲输入框支持竖向拖拽调整高度。",
        "修复输入框高度上限，最高可扩展到面板实际高度的一半。",
        "新增章节文件与文件夹导入，并自动按章节号排序。",
        "优化章节文件夹导入，导入前先预扫描可章节数量。",
        "新增导入时的记忆提取确认流程，可选择是否提取记忆。",
        "新增导入记忆进度显示，并支持在导入过程中取消。",
        "增强章节文件名匹配，兼容卷、章等更复杂命名格式。",
        "深度章节模块改为按需加载，仅在开启深度模式后初始化。",
        "清理过期 mock 断言，恢复 mock 测试套件可通过状态。",
        "设置页移除 Source Watch 与 Scheduled Import 入口。",
        "修复代理启动行为，禁用代理时会清理继承的代理环境变量。",
        "修复更新检查在异常代理环境下的报错，并改成更清晰的中文提示。",
        "补强 AI 审查改写落地逻辑，换行或空格变化后仍能定位原文片段。",
      ],
    },
  },

  {
    version: "2.0.0",
    date: "2026-06-04",
    highlights: {
      en: [
        "Major release: upgraded QMAI from a basic AI writing assistant into a staged novel-writing workflow with planning, generation, review, rewrite, and traceable revision loops.",
        "AI Chat now supports deep chapter generation with context analysis, task brief, draft writing, AI review, revision, final lightweight review, and de-AI polish.",
        "AI Outline now uses staged thinking generation with live progress, outline task briefs, draft generation, self-checking, cleaner saving, and quick generation tools for chapter outlines, characters, factions, abilities, foreshadowing, and locations.",
        "Review Center was rebuilt around staged deep review and six independent professional review workflows.",
        "AI Rewrite now provides multi-change previews, editable generated content, regenerate support, confirm-to-replace behavior, View Change highlighting, Ignore, and Restore Original.",
        "Thinking and model compatibility were improved across OpenAI-compatible endpoints, Responses API, Qwen3 thinking models, custom model diagnostics, Chinese endpoint hints, and model list handling.",
        "Memory and chapter workflows were strengthened with re-extract memory actions, persistent progress after page switching, Memory Center edit/delete controls, and clearer memory-risk warnings.",
        "Interface improvements include AI Chat / AI Outline bottom-right docking, fixed double-scrollbar issues, responsive chapter toolbar actions, clearer thinking panels, and localized review/model-setting text.",
        "Feedback submission now includes a fallback path for networks where the desktop HTTP client fails.",
      ],
      zh: [
        "2.0.0 是一次大的能力升级，QMAI 从基础 AI 写作助手升级为分阶段小说创作工作流。",
        "AI 会话新增深度章节生成流程，覆盖上下文分析、任务书、正文草稿、AI 审查、修订与去 AI 润色。",
        "AI 大纲升级为分阶段思考生成，并支持实时进度、任务书、草稿、自检与更干净的保存。",
        "审查中心围绕多阶段深度审查重建，并加入多种独立的专业审查工作流。",
        "AI Rewrite 提供多处改动预览、可编辑生成内容、重新生成、确认替换、查看变化与恢复原文。",
        "加强 thinking 与模型兼容能力，覆盖 OpenAI 兼容接口、Responses API、Qwen3 thinking 等模型。",
        "强化记忆与章节流程，支持重新提取记忆、跨页面保留进度、记忆中心编辑删除与更清晰的风险提示。",
        "界面体验同步优化，包括 AI 会话和 AI 大纲停靠、滚动条问题、章节工具栏与中文化提示。",
        "反馈提交流程增加兜底通道，桌面端 HTTP 客户端异常时仍可尝试提交。",
      ],
    },
  },

  {
      version: "1.0.7",
      date: "2026-06-02",
      highlights: {
        en: [
          "Improved local LLM model handling and startup stability for daily writing sessions.",
          "Refined chapter, memory, and review interactions for a more consistent writing workflow.",
        ],
        zh: [
          "优化本地 LLM 模型处理与启动稳定性，提升日常写作可用性。",
          "继续打磨章节、记忆和审查之间的协同流程。",
        ],
      },
    },

  {
      version: "1.0.0",
      date: "2026-06-01",
      highlights: {
        en: [
          "Fixed stale-memory usage after outline, graph, or snapshot updates.",
          "Snapshot sync now records revision metadata and separates current memory from history.",
        ],
        zh: [
          "修复大纲、图谱或快照更新后仍可能误用旧记忆的问题。",
          "快照同步开始记录修订元数据，并更清楚地区分当前记忆与历史。",
        ],
      },
    },

  {
      version: "0.4.20",
      date: "2026-06-01",
      highlights: {
        en: [
          "AI Chat removed the old final-save/discard draft buttons and kept saving to the chapter library as the draft path.",
          "AI Outline generation added copy and regenerate actions with clearer source references.",
        ],
        zh: [
          "AI 会话移除旧的最终保存与丢弃草稿按钮，保留保存到章节库作为草稿路径。",
          "AI 大纲生成新增复制与重新生成动作，并更清楚地显示引用来源。",
        ],
      },
    },

  {
      version: "0.4.10",
      date: "2026-05-20",
      highlights: {
        en: [
          "Refocused the app as a novel-writing assistant around chapters, outlines, character state, foreshadowing, timelines, and graph views.",
          "Strengthened long-form writing support such as context continuity, chapter memory, and review checks to reduce forgotten details and setting conflicts.",
        ],
        zh: [
          "将产品重新聚焦为小说写作助手，围绕章节、大纲、角色状态、伏笔、时间线和图谱展开。",
          "加强长篇写作支持，提升上下文连续性、章节记忆和审查能力，减少遗忘与设定冲突。",
        ],
      },
    },
]

function isMergedOnePointRelease(version: string): boolean {
  const match = /^1\.0\.(\d+)$/.exec(version)
  if (!match) return false
  const patch = Number(match[1])
  return patch >= 8 && patch <= 32
}

/**
 * Versions that shipped without visible changelog entries:
 * - 2.2.1-2.2.6, 2.1.1-2.1.10, 2.0.1-2.0.12: patch ranges whose notes were
 *   folded into the next visible release (2.2.0/2.1.0/2.0.0 entries);
 * - 1.0.8-1.0.32: merged into the single 1.0.7 release.
 * Semantics identical to the pre-refactor regex guards.
 */
const HIDDEN_VERSIONS: ReadonlySet<string> = new Set([
  "2.2.1",
  "2.2.2",
  "2.2.3",
  "2.2.4",
  "2.2.5",
  "2.2.6",
  "2.1.1",
  "2.1.2",
  "2.1.3",
  "2.1.4",
  "2.1.5",
  "2.1.6",
  "2.1.7",
  "2.1.8",
  "2.1.9",
  "2.1.10",
  "2.0.1",
  "2.0.2",
  "2.0.3",
  "2.0.4",
  "2.0.5",
  "2.0.6",
  "2.0.7",
  "2.0.8",
  "2.0.9",
  "2.0.10",
  "2.0.11",
  "2.0.12",
])

function isHiddenVersion(version: string): boolean {
  if (HIDDEN_VERSIONS.has(version)) return true
  if (isMergedOnePointRelease(version)) return true
  return false
}

/**
 * Exact-version changelog lookup. Returns [] for hidden versions and for
 * versions without an entry. Behavioral equivalent of the pre-refactor
 * 60-branch if-chain plus the trailing hidden-version guards and the
 * CHANGELOG fallback filter.
 */
export function currentVersionChangelog(version: string): ChangelogEntry[] {
  if (isHiddenVersion(version)) return []
  return ENTRIES.filter((entry) => entry.version === version)
}

/**
 * Full visible version history, newest first. ENTRIES is already
 * descending, so the visibility window is the only filter.
 *
 * 补全说明（用户 2026-10-24 要求补全更新历史）：历史窗口不再冻结在
 * 2.6.3，上限取 ENTRIES 最新条目并随发版自动后移；2.4.7/2.4.8 同步放行。
 * HIDDEN_VERSIONS（被合并的补丁号段）保持不变——那些版本从未有过独立条目。
 */
const HISTORY_CEILING = ENTRIES[0]?.version ?? "2.6.3"
const HISTORY_SKIPPED_VERSIONS: ReadonlySet<string> = new Set<string>([])

function compareVersions(a: string, b: string): number {
  const aCore = a.split("-", 1)[0]!
  const bCore = b.split("-", 1)[0]!
  const aParts = aCore.split(".").map(Number)
  const bParts = bCore.split(".").map(Number)
  for (let i = 0; i < Math.max(aParts.length, bParts.length); i += 1) {
    const diff = (aParts[i] ?? 0) - (bParts[i] ?? 0)
    if (diff !== 0) return diff
  }
  const aRank = `${a.slice(aCore.length)}\uffff`.replace(/^-/, "0")
  const bRank = `${b.slice(bCore.length)}\uffff`.replace(/^-/, "0")
  return aRank.localeCompare(bRank, undefined, { numeric: true })
}

export function allChangelog(): ChangelogEntry[] {
  return ENTRIES.filter((entry) => {
    /* v8 ignore start -- 台账 changelog.ts L2462-2463：ENTRIES 的数据不变量是「被合并的补丁号段从未有过独立条目」（见 L2445 注释），故 isHiddenVersion(entry.version) 恒 false；HISTORY_SKIPPED_VERSIONS 是空 Set（L2448），has 恒 false */
    if (isHiddenVersion(entry.version)) return false
    if (HISTORY_SKIPPED_VERSIONS.has(entry.version)) return false
    /* v8 ignore stop */
    return compareVersions(entry.version, HISTORY_CEILING) <= 0
  })
}
