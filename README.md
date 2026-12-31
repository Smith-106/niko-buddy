# Niko Buddy

面向长篇小说创作的**本地优先桌面写作工作室**。基于 Tauri 2、React 19、TypeScript、Rust 与 LanceDB 构建，聚焦解决长篇连载中的四个核心工程问题：**跨百章记忆断层、世界观与角色设定漂移、批量 AI 腔失控、以及外部写作 Agent 缺乏安全协同边界**。

[![Version](https://img.shields.io/badge/version-2.54.0-blue)](https://github.com/Smith-106/niko-buddy/releases)
[![License: GPL-3.0-only](https://img.shields.io/badge/license-GPL--3.0--only-green)](LICENSE)
[![Platform: Windows x64](https://img.shields.io/badge/platform-Windows%20x64-lightgrey)](https://github.com/Smith-106/niko-buddy/releases)

[安装与下载](#安装与下载) · [核心架构与安全边界](#核心架构与安全边界) · [核心能力全景](#核心能力全景) · [外部 Agent 协同（MCP）](#外部-agent-协同本机-mcp-控制面) · [本地开发](#本地开发与常用校验命令) · [文档导航](#文档导航) · [在线文档站](https://smith-106.github.io/niko-buddy/)

---

## 核心架构与安全边界

Niko Buddy 将长篇写作流程工程化为可校验、可回滚、可审计的本地状态机，避免大模型输出直接污染正式书稿与长期记忆：

- **Draft-first 草稿先审后采**：所有 AI 生成与改写内容默认先进入 `pending` / `ready` 草稿态（见 `src/lib/novel/chapter/draft-manager.ts`），只有经人工显式确认 `accept` 后，才按 `draft` → `confirming` → `saving` → `saved` 原子状态机写入正式正文并触发记忆入库；写入失败或崩溃时自动回滚至 `draft`，确保正式书稿与记忆不发生半写入撕裂。
- **固定门控优先级**：质量与一致性裁决严格遵循 **`Consistency (P0) > Anti-AI (P1) > Quality (P2)`**（见 `src/lib/novel/chapter/deep-chapter-decision-gates.ts`）。机械检测始终先于语义检测执行，`Quality` 文学评分永远不能覆盖 `Consistency` 事实或连贯性失败。
- **单一运行时真源与单写手保护**：项目目录内的 `.novel/status.json`（见 `src/lib/novel/novel-session-status.ts`）是章节、草稿、审校与任务状态的唯一运行时真源，配合锁机制与 CAS 重试；`.novel/**/*.json` 状态与投影账本受单写手白名单与 Rust 64 分片路径原子写入守护。
- **记忆重建防清零保护（`preserveManualOverlay`）**：在章节记忆重放与投影重建链路中（见 `src/lib/novel/chapter/chapter-ingest.ts`），角色状态、伏笔追踪、资源台账与支线看板均挂载 `preserveManualOverlay`，确保离线重建时不会抹除作者手工或外部 Agent 维护的增量条目。
- **本地优先与纵深隐私防线**：书稿、大纲、设定与向量/全文索引（LanceDB 与 SQLite FTS5）全部存储在本地磁盘，无官方云端书稿托管。API Key 优先保存在操作系统原生凭据库（`src-tauri/src/credential_vault.rs`），出站请求统一经 Rust DNS 固定代理 `src-tauri/src/commands/safe_http.rs` 防护 SSRF，并支持物理阻断非回环出站请求的纯本地离线模式（Air-Gap，详见 [PRIVACY.md](PRIVACY.md)）。

---

## 核心能力全景

| 能力域 | 核心特性与工程实现 |
| :--- | :--- |
| **导演开书与大纲规划** | 多阶段导演编排流水线、题材库与卷级峰谷图、大纲与场景细纲（Scene Beats）、多视角叙事网格（Multi-POV Mesh）、故事指南针与完本检查清单、多 Agent 故事沙盘推演与起名工作台（`src/lib/novel/director/index.ts`）。 |
| **长篇记忆与 LanceDB 正典图谱（Canon）** | 基于 Rust `src-tauri/src/canon/` 的本地 LanceDB 向量存储 + SQLite FTS5 全文检索 + 双时态（Bitemporal）图谱遍历，内置本地混合语义/BM25 重排（亦可选接外部 `/v1/rerank` Cross-Encoder）；支持社区摘要、实体改名拓扑传播、断点续跑暂存式记忆重建与时光机原子快照回滚（`src/lib/novel/memory/index.ts`）。 |
| **叙事台账与事实核验** | 角色档案与认知隔离状态、情绪弧线与情绪账本熔断、伏笔债务分级追踪与清理、支线看板、跨章资源双轨账本与数值事实核验，防止人物遗忘、战力/资产前后矛盾与暗线长期失联。 |
| **拆书分析与 24 维文风指纹学习引擎** | 支持单书六维/结构/文风拆解与 2–10 本拆书的横向对比学习矩阵（Benchmark Matrix，见 `src/lib/novel/book-analysis/benchmark-matrix.ts`），提取 24 维文风指纹与商业结构 P25 / Median / P75 包络线，融合为脱敏赛道级文风宪法，并在写后自动定位 Top 3 漂移维度生成下一章微修正约束；同时提供原笔指纹漂移检测与分层去 AI 味规则引擎（`src/lib/novel/de-ai/index.ts`）。 |
| **长篇质量门禁与健康巡检** | 六维审校与最小返工定位、反矫枉过正检测、段落节奏与文本卫生门控（`src/lib/novel/review/index.ts`）；提供全书 5 项长篇健康风险只读巡检（严重超期伏笔、超期追读债、超期支线、情绪账本熔断、Canon 正史库机械一致性，见 `src/lib/novel/book-optimization/longform-health.ts`），并支持 TXT / Word / EPUB / PDF 多格式导出。 |

---

## 外部 Agent 协同（本机 MCP 控制面）

Niko Buddy 内置基于 Rust `axum` 的**本机 Streamable HTTP MCP 服务端**（`src-tauri/src/mcp_server/`），用于让 Claude Code、Antigravity CLI 等外部写作与审校 Agent 在受控边界内协同工作，同时内置 Antigravity ACP 嵌入式会话支持：

- **仅回环监听与可配端口**：固定绑定 `127.0.0.1`（无 `0.0.0.0` 分支），默认端口 `45871`，支持在设置页或通过 `mcp-server-port.json` 在 `1024–65535` 范围内事务式热切换。
- **130 个编译期类型化工具**：工具集合在编译期静态注册，不开放动态脚本注入通道；支持点号与下划线双线格式（兼容严格 `[A-Za-z0-9_-]+` 工具名校验器）以及 `Compact` 精简曝光模式（通过 `tools.describe` 与 `tools.invoke` 按需惰性调用长尾工具）。
- **4 档正交 Profile 隔离（`ToolProfile`）**：按会话在 `initialize` 时冻结，与权限域取交集，杜绝审写越权：
  - `WriterSub`（默认订阅写作档）：Project 下 107 工具、Full 下 116 工具；隐藏内部 API LLM 管线与 `draft.record_review`，保留零 LLM 上下文打包、机械门控与 Draft-first 写作流。
  - `Reviewer`（独立审校档）：71 个只读工具 + `draft.record_review`（共 72 工具），严格禁止正文、规划、导出与项目切换写入，专用于独立上下文复核。
  - `Architect`（架构规划档）：聚焦开书、世界观、大纲、场景细纲、角色与健康诊断（Read 64 / Project 94 / Full 98 工具），不含章节草稿写入与整书导出。
  - `FullLegacy`（全量兼容档）：显式声明后开放全部 130 个工具。
- **5 档运行时热切换权限域（`SessionScope`）**：支持 `read`、`settings`、`project`、`auto`（设置 + 项目动作，仍严守 Draft-first）与 `full`（需显式二次确认，强制保留自动快照与不可关闭审计日志）。权限域刻意采用非全序设计（`project` 与 `settings` 互不蕴含）；运行中切换权限域**原地热生效并同步全部在线会话**，无需重启监听或踢断客户端，向低权限降级时立即收回旧的逐会话高权限。
- **高并发韧性与鉴权隔离**：4 档独立 244-bit Bearer Token 常时间比对、60 秒运行中轮换宽限窗、Rust 原生系统剪贴板直写令牌（45 秒自动清空且零暴露给 WebView）。**已鉴权本机回环 MCP / Web Clipper 请求零限流**，滑动窗口与指数退避严格隔离至未鉴权/错误令牌流量防爆破；配合 **256 活跃会话 LRU 池**（30 分钟空闲 TTL），稳定支撑多进程 Writer / Reviewer 成对高并发协同。
- **官方启动契约**：支持通过 CLI 参数（`--mcp-port` / `--mcp-autostart` / `--mcp-scope`）或对应环境变量接入自动化与无人值守流程。

---

## 安装与下载

<!-- release-sync:current:start -->
## v2.54.0（2026-12-31 同步，当前主干版本）

**当前主干版本（2026-12-31 同步）**：版本号以 `package.json` / `src-tauri/tauri.conf.json` / `src-tauri/Cargo.toml` 为唯一真源；实际可下载安装包请前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 获取（若 `v2.54.0` tag Release 尚待签发，请直接下载列表中的最新已发布版本，避免访问未创建标签造成 404）。官方仅交付 Windows x64 资产（Windows x64 `niko-buddy_2.54.0_windows_X64.exe` / 便携版 `niko-buddy_2.54.0_windows_X64_portable.zip`，配 `latest.json`、`SHA256SUMS.txt` 与 CycloneDX SBOM）；当前阶段接受未附带商业 Windows Authenticode 签名的开源发行（首次安装可能触发 SmartScreen 提示），应用内自动更新与供应链完整性固定由 Tauri Updater Ed25519 签名（`.sig`）、`SHA256SUMS.txt`、CycloneDX SBOM 与 SLSA 溯源证明保障。

- 交付卷级工业运维四件套（Issue #219）：为 draft.accept 新增 dryRun 预检与持久化异步后台任务（通过 ops.read(job_status) 轮询与恢复）；为 workflow.settle_arc 新增零截断卷交接包（.novel/handoffs/vol-NN-handoff.{json,md} + SHA-256）并在写前准备包中自动作为 L1 锚点注入；在 Rust MCP 层落地带 TTL / max_calls / tool_allowlist / forbid_force 的受限 Full 租约与到期自动降级；新增全局 maxResponseChars / detailLevel 合法 JSON 响应预算信封。
- 交付运行时确定性护栏四件套（Issue #220）：新增单写者 .novel/account-state.json 多账户小数余额与跨章槽位/冷却护栏并接入 gate.check_mechanical；为 Wave C spoilerGuards 扩展 requireAt / aliases / excludePattern / volume 分片与 secrecy-locks.json 严格 Schema 告警；在机械门接入模糊复读、RPG 属性面板倾倒、元指令泄漏与现代题材时代词预设包；统一权威正文字数/对话占比/句长 P95 口径。
- 清零全仓 npm audit 高危漏洞（根仓 js-yaml 与 analytics-worker ws/miniflare/wrangler）并同步 THIRD-PARTY-NOTICES.txt；清理零引用重复文件 patterns.cjs（#218 安全清理）；通过纯单测补强将全仓 TS 覆盖率基线单调收紧至 96.81% / 92.82% / 98.02% / 97.76%（#221）。
- 修复最大化窗口与 130% 界面缩放下的多视图布局失真：为伏笔树与人物关系 ReactFlow 画布补齐随字号缩放的节点间距、ResizeObserver 自动重适配与视口高度弹性拉伸，为 8 类全屏工作台补齐超宽屏居中上限，并加宽左侧导航栏避免文案截断。
- 新增改动范围分层门禁（npm run verify:changed）、Issue 自动分诊装箱脚本（npm run issues:triage）与结构化 Bug/RFC Issue 模板，并完整汇总交付 v2.53 系列全量长篇能力。
<!-- release-sync:current:end -->

### 平台支持与交付说明

| 平台 | 发布状态 | 交付说明 |
| :--- | :--- | :--- |
| **Windows x64** | **官方支持** | 提供 NSIS 安装包（`niko-buddy_<version>_windows_X64.exe`）与整目录便携版（`niko-buddy_<version>_windows_X64_portable.zip`），附带 Tauri Updater Ed25519 `.sig`、`latest.json`、`SHA256SUMS.txt`、CycloneDX 1.5 SBOM（`niko-buddy_<version>_sbom.cdx.json`）与 SLSA 构建溯源证明。 |
| **macOS** | `planned` | 暂未签发官方预编译安装包，如需使用请参考本地开发章节自行源码构建。 |
| **Linux** | `planned` | 暂未签发官方预编译安装包，如需使用请安装 Tauri 2（WebKitGTK / OpenSSL 等）系统依赖后自行源码构建。 |

> **Windows SmartScreen 与完整性校验说明**：当前阶段官方发行未附带商业 Windows Authenticode 证书，首次运行安装包或便携版时 Windows SmartScreen 可能提示“未知发布者”。请在运行前核对 Release 页面的 `SHA256SUMS.txt` 与 SLSA 构建溯源证明；应用内自动更新固定通过 Tauri Updater Ed25519 `.sig` 公钥验签，详见 [RELEASING.md](RELEASING.md) 与 [下载文档](docs-site/src/content/docs/download.md)。

---

## 本地开发与常用校验命令

### 环境要求

- **Node.js**：`>= 23.6`（见 `package.json` `engines.node`）
- **Rust**：`stable` 工具链（含 `clippy` 组件）
- **系统依赖**：Tauri 2 桌面端构建依赖及 `protoc`（Windows 需 MSVC Build Tools 与 WebView2 Runtime）

### 快速启动

```bash
git clone https://github.com/Smith-106/niko-buddy.git
cd niko-buddy
npm install

# 仅启动 Vite 前端开发服务器（http://localhost:2420）
npm run dev

# 启动 Tauri 2 桌面开发模式
npm run tauri dev
```

### 常用开发、测试与构建命令

| 命令 | 用途说明 |
| :--- | :--- |
| `npm run verify:fast` | 编码内环快速自检（温缓存 `<45s`：增量 `typecheck` + `lint` + `consistency`） |
| `npm run typecheck:force` | 全量 TypeScript 类型检查（`tsc --build --force`，提交与 CI 唯一口径） |
| `npm run lint` | ESLint 零告警检查与前端分层模块边界检查（`eslint-plugin-boundaries`） |
| `npm run consistency` | 前后端 IPC 契约、版本单一真源、单写手白名单、文档锚点与诚实宣称机械门禁 |
| `npm run test:mocks` | 全量前端与领域层单元测试（Vitest Mock 套件 + 角色光环校验） |
| `npm run test:cargo` | Rust 桌面核心、Canon 图谱与 MCP 服务端全量单元测试 |
| `npm run doctor` | 本地开发环境与工作区健康诊断 |
| `npm run tauri build` | 构建当前平台桌面发布安装包 |

完整提交前门禁清单与模块边界规则请见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 技术栈与目录概览

- **前端与写作编排**：React 19、TypeScript 5.7、Vite 8、Tailwind CSS 4、Zustand、Milkdown、ECharts、Sigma / Graphology、React Flow
- **桌面与存储核心**：Tauri 2、Rust 2021、LanceDB、SQLite FTS5（`rusqlite`）、`petgraph`、`axum`、`reqwest`（`rustls-tls`）、`keyring`、`pdfium-render`

```text
.
├── src/                      # React 前端与长篇写作领域核心（src/lib/novel/* 窄子桶分层）
├── src-tauri/                # Rust 桌面运行时、安全代理、Canon 图谱、时光机与本机 MCP 服务端
├── scripts/                  # 一致性门禁、契约代码生成、发布校验与 SBOM/溯源脚本
├── docs/                     # 工程架构、ADR 决策日志与阶段验收证据
└── docs-site/                # Astro + Starlight 用户文档站源码
```

---

## 文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 前端分层边界、Rust 子系统拓扑、写入不变量与质量门禁总览 |
| [docs/README.md](docs/README.md) | 工程治理、ADR 架构决策、规格设计与评测证据索引 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 开发环境要求、核心开发纪律、完整门禁命令与提交规范 |
| [SECURITY.md](SECURITY.md) | 受支持版本周期、安全架构边界与私下漏洞报告渠道 |
| [PRIVACY.md](PRIVACY.md) | 本地优先存储边界、凭据加密降级、第三方云端外发同意与 Air-Gap 离线说明 |
| [RELEASING.md](RELEASING.md) | 版本策略、发布节奏硬检、Windows x64 资产命名、SBOM/SLSA 与紧急回滚 SOP |
| [CHANGELOG.md](CHANGELOG.md) | 按版本整理的完整历史变更记录 |
| [docs-site/README.md](docs-site/README.md) | 产品官网与作者向用户文档站（Astro + Starlight）说明 |

---

## 开源许可证

本项目整体依据 **GNU General Public License v3.0（`GPL-3.0-only`）** 发布，详见 [LICENSE](LICENSE)。

> 说明：自 fork 提交 `1fcac3ac` 起由 `Smith-106` 新增的部分原创源文件带有 `SPDX-License-Identifier: MIT` 头；依据 MIT 与 GPL-3.0 的单向兼容性，Niko Buddy 组合作品整体仍遵循 `GPL-3.0-only` 协议分发。上游开源组件与版权归属见 [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt)。
