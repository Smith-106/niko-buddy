---
title: 工程发行记录
description: Niko Buddy 各版本完整工程变更、质量门禁与技术演进记录
---

# 工程发行记录

本页归档 Niko Buddy 各版本的工程向详细变更记录（涵盖架构重构、质量门禁、测试与发布语义）。若你是小说作者，想快速了解如何下载、安装和升级，请直接前往 [下载安装](/niko-buddy/download/)。

> **当前稳定版 v2.52.2（2026-12-26）**：开放外部控制服务端级 `auto`（全流程编排）与 `full`（完整写入，带二次确认、自动快照与不可关闭审计日志）权限域，运行中切换权限原地热生效且不断开客户端，修复 Windows 生产冒烟 PowerShell 轮询测量抖动，并完整汇总交付 `v2.52.0` / `v2.52.1` 全部能力（已鉴权本地 MCP/Clipper 零限流、256 LRU 会话池、七波企业级加固、Antigravity ACP 全方位升级、UI 可配本地 MCP 端口、112 项外部控制工具、移除 Monaco 与 Rust 原生剪贴板直写令牌），维持纯 Windows x64 未签名开源交付（Ed25519 `.sig` + `SHA256SUMS.txt` + CycloneDX SBOM + SLSA 溯源）。完整逐项变更详见仓库 `CHANGELOG.md` 与 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases)。

## v2.52.2（2026-12-26，stable）

- **服务端级 5 档权限域与运行中原地热切**：开放 `auto`（合并 `settings` + `project`，严守 Draft-first）与 `full`（内联二次确认、强制快照与审计日志、`full-legacy` Profile 隔离），并在 `mcp_server_start` 与 `--mcp-scope` / `NIKO_BUDDY_MCP_SCOPE` 中全量放行；运行中切换权限域走原地热更新并同步全部在线会话（零重启、零断连，降级立即收回逐会话高权限）。
- **Windows 生产冒烟探针精确化**：将 `scripts/tauri-desktop-smoke.mjs` 原生窗口探测重构为单常驻 PowerShell 进程内 50ms 轮询，消除每轮冷启子进程的测量抖动并维持 `15000ms` 冷启动预算不变；完整汇总交付 `v2.52.0` / `v2.52.1` 全量能力。

## v2.52.1（2026-12-26，stable）

- **已鉴权本地回环 MCP / Clipper 零限流**：`verify_mcp_http_guards_traced` 与 `verify_clipper_guards` 先做常时间 Bearer Token 鉴权，合法本地回环请求彻底取消滑动窗口限流，根治多进程并发 `niko-buddy-writer` + `niko-buddy-reviewer` 撞上 HTTP `429` 的问题；未鉴权与错误令牌（401）仍保留独立滑动窗口与指数退避防暴力破解保护。
- **会话池 LRU 扩容至 256**：将 `MAX_SESSIONS` 从 `64` 扩至 `256`（满额按 `last_call_at` LRU 自动淘汰闲置会话、永不返 429），并完整汇总 `v2.52.0` 全部特性与零降阈双栈覆盖率闭环。

## v2.52.0（2026-12-26，stable）

- **七波企业级加固与 Antigravity ACP 全方位升级**：新增 `session/set_mode`、`session/list`、`session/fork`、`antigravity_acp_ecosystem_info`、多模态图片与 `@file` 上下文附件、附加工作区目录与沙箱启动选项；同步清理旧版 Monaco 编辑器依赖，并将 MCP Bearer Token 复制切换至 Rust 原生 OS 剪贴板直写（零 WebView 暴露 + 45 秒哈希校验自动清空）。
- **UI 可配本地 MCP 端口、跨客户端 429 隔离与外部控制四支柱（112 项工具）**：支持在 UI 与 `mcp.set_port` / `mcp.sync_client_config` 中事务式修改回环端口（`1024..=65535`，持久化 `mcp-server-port.json`）；将 MCP `auth_backoff` 429 冷却按客户端隔离以消除子进程退出占槽连坐；开放 18 个 `settings.set` 可写键、官方 CLI/Env 启动契约（fail-closed 拒绝 `full` / `auto`）以及 `ui.navigate` 设置分类深链直达。
- **契约同步与零降阈双栈覆盖率闭环**：同步 211 条 Tauri IPC 命令与 173 个 Serde DTO 契约，在不放松任何覆盖率、体积、死代码或 `panic_guard` 棘轮基线的前提下补齐 ACP、MCP 原生只读卸载、写盘审计与同步目标重试边界的 Linux/Windows 双栈测试，14/14 主干 CI 全绿。

## v2.51.0（2026-12-24，stable）

- **AGY 写作三模式与 MCP 105 工具韧性升级**：新增 7 项元工具、打包检索、快照暂存与 Track L9 诊断工具，工具面扩展至 105 项并支持 `?compact=1`；Rust MCP 后端补齐 60 秒 Bearer Token 轮换宽限窗、按路由/槽位分桶限流、审计日志控制字符清洗与 Antigravity 配置过期请求头清理，前端补齐 `StateBridge` 纪元快速失败与卸载监听器清理、主控步骤缓存及 ACP 草稿/暂存面板交互。
- **Stage 0–2 引擎升级与三项高价值 UI 补接**：覆盖文档解析与 ACP/MCP 纵深防线（Stage 0A）、LLM 流韧性与双时态 Fail-Closed（Stage 0B）、检索重排/记忆巩固/漏斗诊断（Stage 1A）、审阅定位归一化与 PDF CMap/Map-Reduce（Stage 1B）、暂存重建与 `chunk_kg_refs` 血缘（Stage 2A）以及卷级爽点峰谷图/分阶段红线/画布无障碍优化（Stage 2B）；记忆中心与知识树删除血缘预览、可断点续跑暂存记忆重建与机械门控反矫枉过正提示已接入正式 UI（其余 Stage 1A/2A 引擎模块作为受测底层 API 就绪）。
- **供应链安全清零与 PDF 生产缺陷修复**：升级 `es-toolkit` / `css-select` / `domutils` 清零高危审计通告（零新增豁免）；修复 `pdfium()` 原始句柄绑定顺序恢复生产态乱码探针、根治纯 Rust PDF CMap 内容流 `>>` / `)` 死循环缺陷并实施文件与解压预算上限；拆分 `character-aura-data` 与 `mermaid-vendor` 守住包体预算，在不放松基线的前提下补强 Linux/Windows 双栈覆盖率。

## v2.50.7 – v2.50.0（2026-12-22 – 12-23，stable）

- **质量闭环与开源合规里程碑（`v2.50.0`）**：上线 Track L9 有界多轮自动抬分闭环、反 AI 真实语料嵌入式索引 `block` 档硬挡、Rust MCP Web Clipper、37 维审阅接线、全站中英双语/GPLv3 声明与 SPDX 许可头守卫，并落地阶段性未签名纯 Windows x64 开源发行流水线。
- **CI 全绿与发行流水线收口补丁链（`v2.50.1` – `v2.50.7`）**：连续修复跨平台 `.ps1` 守卫、搜索缓存 FIFO 单项淘汰、`exemplar_commands` 串行隔离、Unix/Linux Rust 覆盖率余量、TS 四维覆盖率棘轮与 `build.yml` PowerShell 弯引号解析问题，闭合全部 14 项 `Release CI Gate`。

## v2.49.0（2026-12-22，stable）

- **架构模块化与契约代码生成（承接 `rc.1`–`rc.5`）**：将 `src/lib/novel/` 重组为 `chapter/`、`context/`、`review/`、`canon/`、`pipeline/`、`kernel/` 等域子目录并配套 `docs/ARCHITECTURE.md`；新增 `scripts/gen-tauri-ipc-types.mjs` 自动生成并校验 187 条 Tauri IPC 命令与 160 个 DTO 强类型契约；`ProviderRegistry` 注册全部 11 个内置 LLM Provider，Rust 侧引入 `CanonBackend` trait 解耦 LanceDB 直连。
- **路线 B 回流、51 篇网文技法库与质量门升级**：选择性回流 ACP 词法分析、纯 Rust DOCX 导出、`fs_scope` 边界守卫与 Milkdown/Mermaid 加固；将 51 篇 `web-novel-craft` 写作手册完整接入运行时技能库与只读 MCP 检索；新增类型感知 ESLint、圈复杂度棘轮、死导出守卫、Rust 死代码守卫、包体预算门与冷启动基准门；默认开启 `dualKbRoutingEnabled` 与 `usefulnessRerankEnabled`，补齐 Rust `safe_http_fetch` SSRF 防线与 Ed25519 Skill Bundle 签名。
- **Rust 双平台覆盖率收紧与纯 Windows x64 收敛**：推进全域 Rust 覆盖率补强（Linux 三维 `>= 98%`，Windows 实测 `97.89% / 98.83% / 97.36%`）；按决策收敛至纯 Windows x64 签名发布（NSIS 安装包、`.sig`、便携 ZIP、`latest.json`、`SHA256SUMS.txt`、CycloneDX 1.5 SBOM），同步修复 agy 1.6.1 下划线 MCP 工具名兼容、实机代理/路由问题与推理模型审稿边界误判。

## v2.48.2 / v2.48.1 / v2.48.0（2026-12-18，stable）

- **Antigravity ACP 驾驶舱 10 维定向加固**：落地 Rust + TS 双端 Draft-first 路径硬守卫（22 条跨语言对抗向量，高危写盘永久禁 `allow_always`）、非敏感会话持久化与零丢失续聊、单轮上下文仪表、`/compact` 命令栏、上下文侧栏、草稿三轨审校记分卡与 `reviewer[RO]` + `architect` 并行双审合流。
- **MCP Steward 全域工具对等与双热池 Prompt Cache 协同**：Rust MCP 后端与前端 `steward-bridge.ts` 补齐 42 项全域 Steward 工具及 K-11 参考包只读检索；修复 K-01 ~ K-07 缓存击穿漏洞，落地热池 B 共享正典块 `ProjectCanonPool`、Anthropic Per-block TTL（`1h`/`5m`）、OpenAI `24h` 缓存保持、零正文句柄主控编排（`receipt_only`）、盲审物理隔离与 6 项 CI Byte-Exact Prefix Ratchet。
- **补丁收口（`v2.48.1` / `v2.48.2`）**：跟踪多章缓存测试辅助、补强 Rust Steward 42 工具分支与 TS 双栈覆盖率（`S=99.22% / B=97.08% / F=99.61% / L=99.56%`），对齐 Windows 真机桌面烟测断言并消除批量去 AI 味取消单测时序竞态。

## v2.47.1 / v2.47.0（2026-12-16 – 12-17，stable）

- **开源合规收口与安全纵深（`v2.47.0`）**：确立 `QMAI/` 为唯一公开 `GPL-3.0-only` 主干（ADR-005）并接入 `sca-licenses` / `cargo-deny` CI 门禁；`AcpRoleSlot::Writer` 默认锁定最小权限 `writer-sub`；新增全局日志凭据脱敏、主控手术刀草稿工具（`list_drafts` / `read_draft` / `diff_draft` / `patch_draft`）、Writer Depth Profiles 开箱方案、Track L9 跨模型 Pairwise 校准引擎、离线不可逆反 AI 校准统计索引与建项工艺预设选择器，并清理半接线死代码与剥离 `eval` 辅助至 `src/test-helpers/eval/`。
- **工程缺陷清零与开箱体验修复（`v2.47.1`）**：清零 DEF-01 ~ DEF-09，修复窗口关闭 ACL 与双确认弹窗冲突、默认 PDF 导出切换 TrueType 字体实现真子集化、上线编辑器 `/` Slash 命令与草稿内联 Hunk Diff 局部采纳、打通 6 大工作室快捷抽屉、`paper-ink` 五主题 WCAG 2.1 AA 零违例、升级 `vite` 清零高危依赖漏洞，并清除 `e2e/` 全部 21 处硬等待。

## v2.46.0（2026-12-13，stable）

- **全站空置与留白 UI 修复及布局原语升级**：系统审计全站 62 个视图，新增 `EditorialEmptyState` 与 `EditorialStudioBody` 共享布局原语，修复全部 48 个空置与留白界面在 `100%–130%` 字体缩放下的横向槽宽与纵向填充问题；容器断点全量切换像素断点并锁定三栏侧栏轨宽，消除 CSS Containment 容器自查询死规则并恢复整页 `<h1>` 语义地标。

## v2.45.0（2026-12-13，stable）

- **主控总管家六大工具域与后台作业中枢**：落地规划、世界、创作、角色、审改影响与运维六大工具域（维持 22 工具上限按需装配与分级权限）；支持主控直调沙箱 `export_book`、项目生命周期管理、回收站域恢复及受控 Antigravity 子智能体委派；新增后台作业中枢与主控作业条跟踪长任务进度。

## v2.44.0 / v2.43.0（2026-12-10 – 12-11，stable）

- **世界引擎、长篇工作室矩阵与 NMem 风格图谱**：新增世界引擎六大设定面板、修炼与状态总账、场景细纲、改稿影响分析、故事线轨道、故事年表与伏笔脉络工作台；上线整书质量门优化引擎（严守 Draft-first）、全站双向链接索引、三批 ECharts 可视化与 NMem 风格知识图谱工作台。
- **全栈精修、性能提速与 Fail-Closed 加固**：汇总交付 `v2.43.0` UI/UX 精修（专注模式、设置搜索与防抖落盘、命令面板全量索引、WCAG AA 无障碍、Rust `panic_guard` 与环形日志缓冲）与书卷宣纸视觉体系；落地 10 波性能与工具调用提速（`PERF-B1..B5` / `TOOL-B1..B5`）及 `DEC-01..05` 全栈 fail-closed 加固。

## v2.42.4 – v2.42.0（2026-12-09，stable）

- **31 波全栈质量治理与巨型模块拆解**：将 1,809 行 `src/lib/novel/index.ts` 超级 barrel 拆为 14 个领域子入口并实现 `boundaries` 白名单归零；拆分 `novel-session-status.ts`、`antigravity_acp.rs`、`sync_target.rs` 等超大模块，全仓 `> 1200L` 超限文件清零；引入 TS/Rust 双栈覆盖率、AST 静默捕获、`v8 ignore` 与 `panic_guard` 棘轮门禁。
- **MCP `2025-06-18` 互通与安全/跨平台加固**：补齐远程 MCP runtime、SSE 兼容与单服务覆写；API Key 迁入 OS 凭据库并落地 `enc::v2` 与备份脱敏；升级 `serde_json 1.0.157` 清零安全通告并修复 Unix 进程树隔离与 Windows 签名构建作业 `GH_TOKEN` 配置，经 `v2.42.4` 完成正式签名交付。

## v2.41.0 / v2.40.0（2026-12-03 – 12-05，stable）

- **Hybrid A+B 混合检索架构与本地检索瘦身（`v2.40.0`）**：落地零 Docker 离线 SQLite FTS5 只读参考包通道与两阶段精确 Top-K CTE；新增 Rust 原生 `wiki_fts` 全文检索与 `QM/`/`/wiki/` 路径边界模块；完成 LanceDB `Float16 × 1024` + `IvfPq Cosine` 与 Canon RRF 瘦身重建；接入主控 3 个参考检索只读工具及 `stdio` C6+K-11 审计守卫。
- **Wave 2–5 与 StoryForge / Benchmark 超越合流（`v2.41.0`）**：合入 `@xyflow/react` 可视化画布、真双时态 Canon 查询、SIMD 文本分块、声纹基线检查、Stage 6 润色守卫、JSONL 有界轮转与 `GAP-06` 完本 fail-closed 确认门禁；同步参考知识库视图指纹并升级 `dompurify` / `calamine` / `rusqlite` 清零高危漏洞。

## v2.39.0 / v2.38.1（2026-12-02，stable）

- **v2.39.0**：落地主控 Agent 闭环三工具（`workflow_settle_arc` / `draft_record_review` / `export_book`）与防剧透段摘要注入、大纲/Brief 四契约与前置事实拦截、默认 6 核心视图「作家模式」、第 18 项体积棘轮门控，以及 `backup` / `STD-004` 安全作用域收口。
- **v2.38.1**：落地 7 步 `FsScope` 路径作用域与原生 `fs_pick_open` / `fs_pick_save` 授权、`mcp_stdio` 四元组 SHA-256 登记制与默认 `ToolProfile::WriterSub` 收敛、`.novel/status.json` 非原子写硬阻断与全量文件系统边界收敛。

## v2.27.2（2026-11-12 JST，stable）

- **P1 角色行为路由归一**：生产者侧 `character_behavior` 在查 `GATE_MAPPING` 之前归一成规范键 `behavioral_repetition`；raw finding、优先级与阈值均未改动。
- **两项既有交付随包装载**：README 交付口径（提交 `0eaecdb4`）与公开质量门 / 平台声明（提交 `13b37dc5`）。
- 发布语义：**stable**；真实渠道回读 `latest.json` = 2.27.2。

## v2.27.1（2026-11-11，stable）

- **`app.status` 不再恒报只读**：`readOnly` 表示本次请求的有效 scope 是否只读，并同时返回 `scope`（`read` / `settings` / `project` / `auto` / `full`）。
- **`chapter.write` 描述指向真实草稿目录**：章节草稿目录为 `.qm-drafts`（`.novel/drafts` 为记忆草稿区）。
- 发布语义：**stable**；updater 签名（Blake2b-512 / Ed25519 双签）与 2.27.0 → 2.27.1 实机升级已验。

## v2.26.4（2026-11-04，stable）

- **主控内可配置写作设置**：run 页签新增章节目标字数、写前门控模式、审稿模型、场景切分开关、门控后文学打磨，以及项目级 `aiWorkflowMode`（快速 / 标准 / 严格）。
- **主控内采纳草稿与重跑门控**：drafts 页签走统一 `acceptChapterDraft` 两步确认；live 页签「重跑门控」以 `buildDecisionGates` 为唯一判定真源。
- **四项观测接入轨迹**：深章阶段产出、共识写作、章节标题生成、采纳后记忆回填落盘至主控轨迹快照（`fileVersion: 2`）。

## v2.26.3（2026-11-04，stable）

- 去掉无边框窗口下侧栏顶部与应用顶栏的品牌名重复；强化「总字数」数据块对比度与数字对齐。

## v2.26.2（2026-11-04，stable）

- 从 `tauri-plugin-window-state` 恢复标志中排除 `DECORATIONS`，修复老用户重启后恢复原生标题栏的问题。

## v2.26.1（2026-11-03，stable）

- 主窗口切换为无边框设计并补齐 `allow-start-dragging` / `allow-minimize` / `allow-toggle-maximize` / `allow-close` 能力声明。

## v2.26.0（2026-11-03，stable）

- **应用内 MCP 服务器**：axum 0.8 回环监听 + `Authorization: Bearer` + MCP `2025-06-18`；默认不启动，由设置页「外部控制」显式开启。
- **17 个工具与四档会话权限**：`read` / `settings` / `project` / `full` 四档，`full` 仅支持逐会话显式授权与随时吊销；直写路径配审计日志与原子快照回滚。
- **WebView 兼容性修复**：消除 `chapter-window` 默认参数对 `process.env` 的直接访问。

## v2.25.2（2026-11-02，stable）

- **同步备份 GitHub 私有仓**：支持 ≤1 MiB contents API 与 >1 MiB Git Data API，凭据存入系统钥匙串并绑定设备指纹。
- **双改逐项裁决**：默认终态 `keep_both`，支持显式选择 `pick_mine` / `pick_theirs`。
- **跨章缓存命中与三层口径分离**：`ContextPack` 引入 `canonRulesBase` 稳定前缀，预算裁剪不截断带 `cacheControl` 的缓存块。

## v2.25.1 / v2.25.0（2026-11-01，prerelease）

- 新增统一状态总览页（`statusDashboard`）、图谱 10 维显隐开关、主控 P1 转译拓扑。
- 引入 `.novel/outline-model.json` 结构化大纲侧车存储、Schema v1→v2 迁移与上下文实体精准路由。

## v2.24.1 / v2.24.0（2026-11-01，stable）

- 图谱边线收细与层级重建、强度滑块 40~200、标签网格限流；新增节点关系抽屉、1 度邻域高亮与图内模糊搜索飞入。

## v2.23.1 / v2.23.0（2026-10-30 – 10-31）

- 统一 `DRAFT_FILENAME_SUFFIX` 隔离草稿索引；放宽中文无分隔符章节标题解析；六维评分标注模型来源；修复 Anthropic 思考预算挤占正文预算问题。

## v2.22.x – v2.20.x（2026-10-21 – 10-24）

- 故事推演按 `observableBy` 隔离角色视角防止穿帮；暖纸护眼模式与语义化状态条；大规模文件拆分（-5670 行）与流式批刷性能优化。

## v2.19.0 – v2.17.0（2026-10-17 – 10-19）

- 15 个灰卡视图全部转正为真实功能页；落地动态工作热力图、风格/节奏雷达、模块运动热力图、主控 Agent 与六维质量自主迭代闭环；导航单一真源与命令面板。

## v2.16.0 – v2.12.0（2026-09-26 – 10-16）

- 无头驱动器、弧末结算、多主角并行织网（Multi-POV Mesh）、端侧轻量 SLM 穿帮初筛、Rust 闲时自适应 LanceDB 压实；三轮全面审计清零类型债、UI 债与测试债；PDF 导出确认门与章节契约硬门。

## v2.10.0 – v2.4.0（2026-07 – 09-19）

- 多文件原子事务 `write_files_atomic`、FTS5 bigram 中文索引、互动影游 / 同人四模式 / 翻译工作台 / 封面生成 / 项目医生、EPUB/HTML 摄取、用户跨会话记忆、`@引用`、计划模式、批量去 AI 味、上下文用量圆环与确定性连续性引擎。

更多源码提交与资产校验文件请访问 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases)。
