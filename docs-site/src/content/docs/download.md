---
title: 下载安装
description: 下载并安装 Niko Buddy 桌面端（Windows 安装版与便携版）
---

# 下载安装

## 获取最新版本

<!-- release-sync:latest:start -->
**v2.52.0**（2026-12-26 同步 —— **当前主干版本；以 GitHub Releases 实际已签发版本为准**）

- 前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 获取实际已发布构建资产（Windows x64；若 `v2.52.0` 对应 tag Release 尚未在 GitHub 创建，请直接下载最新已签发版本，以免遇到 404）：
  - Windows x64 安装包：`niko-buddy_2.52.0_windows_X64.exe`（配 Tauri Updater Ed25519 签名 `niko-buddy_2.52.0_windows_X64.exe.sig`）
  - Windows x64 便携版：`niko-buddy_2.52.0_windows_X64_portable.zip`
  - 校验与供应链：`latest.json`、`SHA256SUMS.txt`、`niko-buddy_2.52.0_sbom.cdx.json`
  - Authenticode 签名说明：官方当前采用开源未签名 Windows x64 发行模式（暂不附带商业 Windows Authenticode 证书，首次安装可能弹出 SmartScreen 提示）；应用内自动更新固定由 Ed25519 `.sig` 校验，请结合 `SHA256SUMS.txt` 与 SLSA 溯源核对完整性

### v2.52.0 更新要点

- 完成七波企业级稳定性加固与 Antigravity ACP 全方位升级，新增 session/set_mode、session/list、session/fork、原生 agy 生态探测、多模态图片与 @file 上下文附件、附加工作区目录及沙箱启动选项。
- 支持在设置界面直接修改本地回环 MCP 监听端口（1024-65535，默认 45871，经 mcp-server-port.json 持久化并支持事务式热切换），并将 MCP auth_backoff 429 冷却按客户端隔离，避免子进程退出占槽连坐其他会话。
- 将 MCP 工具面扩展至 112 项并落地外部 Agent 正式控制四支柱：基于 mcp-server-port.json 的 mcp.set_port 与 mcp.sync_client_config、18 个可写 settings.set 设置键、官方 CLI 与环境变量启动契约（--mcp-port / --mcp-autostart / --mcp-scope，fail-closed 拒绝 full/auto）及 ui.navigate 设置分类直达。
- 移除旧版 Monaco 编辑器依赖以缩减包体与内存占用，并将 MCP Bearer Token 复制改为 Rust 原生操作系统剪贴板直写，零暴露给 WebView 且带 45 秒哈希校验自动清空。
- 在不放松任何质量棘轮的前提下补齐 ACP、MCP、同步目标与快照写入路径的 Rust/TS 覆盖率单测，同步 211 条 Tauri IPC 命令与 173 个 DTO 契约，并更新纯 Windows x64 开源发行清单与安全支持周期。
<!-- release-sync:latest:end -->

> 想查阅自 v2.4.0 起的详细工程变更、测试统计与发布语义？请移步 [完整工程发行记录](/niko-buddy/changelog-engineering/) 或 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases)。

## 选择适合你的版本

| 版本形态 | 适合人群 | 特点 |
|----------|----------|------|
| **Windows 安装包（`.exe`）** | 日常主力写作 | 向导式安装、创建桌面与开始菜单快捷方式、支持应用内自动检测并一键升级 |
| **Windows 便携版（`_portable.zip`）** | U 盘随身携带 / 免安装环境 | 解压即用，自带完整运行依赖与内置技能手册，不写入系统安装目录 |

<!-- release-sync:assets:start -->
## Windows 安装包

当前主干版本为 **v2.52.0**（2026-12-26 同步）。请前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 下载对应安装包（若 `v2.52.0` tag Release 尚未签发，请先选用最新已发布版本，避免直接访问未创建标签的 404 链接）。

预期资产文件名：`niko-buddy_2.52.0_windows_X64.exe`，下载后双击运行 NSIS 安装程序即可。当前阶段官方安装包以开源未签名（无商业 Windows Authenticode 证书）模式发行，首次运行 Windows SmartScreen 可能弹出“未知发布者”提示，请先核对发布页 `SHA256SUMS.txt` 与 SLSA 构建溯源后再点击“更多信息 → 仍要运行”。

## 便携版

预期资产文件名：`niko-buddy_2.52.0_windows_X64_portable.zip`（整目录便携压缩包，解压后运行 `niko-buddy.exe` 即可，内含 `pdfium.dll` 与 `skills/`，适合 U 盘随身携带或免安装场景。），同样请通过 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 下载最新已签发版本对应资产。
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
