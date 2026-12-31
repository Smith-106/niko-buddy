---
title: 下载安装
description: 下载并安装 Niko Buddy 桌面端（Windows 安装版与便携版）
---

# 下载安装

## 获取最新版本

<!-- release-sync:latest:start -->
**v2.54.0**（2026-12-31 同步 —— **当前主干版本；以 GitHub Releases 实际已签发版本为准**）

- 前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 获取实际已发布构建资产（Windows x64；若 `v2.54.0` 对应 tag Release 尚未在 GitHub 创建，请直接下载最新已签发版本，以免遇到 404）：
  - Windows x64 安装包：`niko-buddy_2.54.0_windows_X64.exe`（配 Tauri Updater Ed25519 签名 `niko-buddy_2.54.0_windows_X64.exe.sig`）
  - Windows x64 便携版：`niko-buddy_2.54.0_windows_X64_portable.zip`
  - 校验与供应链：`latest.json`、`SHA256SUMS.txt`、`niko-buddy_2.54.0_sbom.cdx.json`
  - Authenticode 签名说明：官方当前采用开源未签名 Windows x64 发行模式（暂不附带商业 Windows Authenticode 证书，首次安装可能弹出 SmartScreen 提示）；应用内自动更新固定由 Ed25519 `.sig` 校验，请结合 `SHA256SUMS.txt` 与 SLSA 溯源核对完整性

### v2.54.0 更新要点

- 交付卷级工业运维四件套（Issue #219）：为 draft.accept 新增 dryRun 预检与持久化异步后台任务（通过 ops.read(job_status) 轮询与恢复）；为 workflow.settle_arc 新增零截断卷交接包（.novel/handoffs/vol-NN-handoff.{json,md} + SHA-256）并在写前准备包中自动作为 L1 锚点注入；在 Rust MCP 层落地带 TTL / max_calls / tool_allowlist / forbid_force 的受限 Full 租约与到期自动降级；新增全局 maxResponseChars / detailLevel 合法 JSON 响应预算信封。
- 交付运行时确定性护栏四件套（Issue #220）：新增单写者 .novel/account-state.json 多账户小数余额与跨章槽位/冷却护栏并接入 gate.check_mechanical；为 Wave C spoilerGuards 扩展 requireAt / aliases / excludePattern / volume 分片与 secrecy-locks.json 严格 Schema 告警；在机械门接入模糊复读、RPG 属性面板倾倒、元指令泄漏与现代题材时代词预设包；统一权威正文字数/对话占比/句长 P95 口径。
- 清零全仓 npm audit 高危漏洞（根仓 js-yaml 与 analytics-worker ws/miniflare/wrangler）并同步 THIRD-PARTY-NOTICES.txt；清理零引用重复文件 patterns.cjs（#218 安全清理）；通过纯单测补强将全仓 TS 覆盖率基线单调收紧至 96.81% / 92.82% / 98.02% / 97.76%（#221）。
- 修复最大化窗口与 130% 界面缩放下的多视图布局失真：为伏笔树与人物关系 ReactFlow 画布补齐随字号缩放的节点间距、ResizeObserver 自动重适配与视口高度弹性拉伸，为 8 类全屏工作台补齐超宽屏居中上限，并加宽左侧导航栏避免文案截断。
- 新增改动范围分层门禁（npm run verify:changed）、Issue 自动分诊装箱脚本（npm run issues:triage）与结构化 Bug/RFC Issue 模板，并完整汇总交付 v2.53 系列全量长篇能力。
<!-- release-sync:latest:end -->

> 想查阅自 v2.4.0 起的详细工程变更、测试统计与发布语义？请移步 [完整工程发行记录](/niko-buddy/changelog-engineering/) 或 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases)。

## 选择适合你的版本

| 版本形态 | 适合人群 | 特点 |
|----------|----------|------|
| **Windows 安装包（`.exe`）** | 日常主力写作 | 向导式安装、创建桌面与开始菜单快捷方式、支持应用内自动检测并一键升级 |
| **Windows 便携版（`_portable.zip`）** | U 盘随身携带 / 免安装环境 | 解压即用，自带完整运行依赖与内置技能手册，不写入系统安装目录 |

<!-- release-sync:assets:start -->
## Windows 安装包

当前主干版本为 **v2.54.0**（2026-12-31 同步）。请前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 下载对应安装包（若 `v2.54.0` tag Release 尚未签发，请先选用最新已发布版本，避免直接访问未创建标签的 404 链接）。

预期资产文件名：`niko-buddy_2.54.0_windows_X64.exe`，下载后双击运行 NSIS 安装程序即可。当前阶段官方安装包以开源未签名（无商业 Windows Authenticode 证书）模式发行，首次运行 Windows SmartScreen 可能弹出“未知发布者”提示，请先核对发布页 `SHA256SUMS.txt` 与 SLSA 构建溯源后再点击“更多信息 → 仍要运行”。

## 便携版

预期资产文件名：`niko-buddy_2.54.0_windows_X64_portable.zip`（整目录便携压缩包，解压后运行 `niko-buddy.exe` 即可，内含 `pdfium.dll` 与 `skills/`，适合 U 盘随身携带或免安装场景。），同样请通过 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 下载最新已签发版本对应资产。
<!-- release-sync:assets:end -->

## 系统要求

- **操作系统**：Windows 10 / Windows 11（64 位 x64）
- **磁盘空间**：建议预留至少 500 MB（含本地向量索引与自动备份空间）
- **AI 模型服务**：需在「设置 → 模型」中配置至少一个大语言模型 API（支持 OpenAI 兼容接口、Anthropic、DeepSeek、智谱 GLM、通义千问或本地 Ollama）；不配置模型也可离线使用纯本地写作与设定管理功能

## 首次安装步骤

1. 下载 `.exe` 安装包（推荐）或 `_portable.zip` 便携压缩包。
2. 如需校验完整性，可在 PowerShell 中运行 `Get-FileHash <文件名> -Algorithm SHA256`，与发布页 `SHA256SUMS.txt` 核对一致。
3. 双击安装或解压运行 `niko-buddy.exe`。
4. 首次打开后，按照 [快速开始](/niko-buddy/quickstart/) 新建或导入你的第一部小说项目。

## 自动更新与数据迁移

- **自动更新**：内置 Tauri Updater，启动时自动检测新版本并校验 Ed25519 数字签名，确认后可平滑升级。
- **重装与换机**：在左侧「备份与导出」中支持一键打包导出全项目数据（正文、大纲、角色设定、图谱、记忆与配置），在新电脑导入即可完整恢复。

:::note[旧版本升级提示]
若你正在使用早期的 v2.4.1（2026-07-21）版本，由于旧版更新地址已迁移，请手动下载最新版安装包覆盖安装一次，之后即可正常使用应用内自动更新。
:::
