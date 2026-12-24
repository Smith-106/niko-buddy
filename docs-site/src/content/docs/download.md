---
title: 下载安装
description: 下载并安装 Niko Buddy 桌面端（Windows 安装版与便携版）
---

# 下载安装

## 获取最新版本

<!-- release-sync:latest:start -->
**v2.51.0**（2026-12-24 同步 —— **当前主干版本；以 GitHub Releases 实际已签发版本为准**）

- 前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 获取实际已发布构建资产（Windows x64；若 `v2.51.0` 对应 tag Release 尚未在 GitHub 创建，请直接下载最新已签发版本，以免遇到 404）：
  - Windows x64 安装包：`niko-buddy_2.51.0_windows_X64.exe`（配 Tauri Updater Ed25519 签名 `niko-buddy_2.51.0_windows_X64.exe.sig`）
  - Windows x64 便携版：`niko-buddy_2.51.0_windows_X64_portable.zip`
  - 校验与供应链：`latest.json`、`SHA256SUMS.txt`、`niko-buddy_2.51.0_sbom.cdx.json`
  - Authenticode 签名说明：官方当前采用开源未签名 Windows x64 发行模式（暂不附带商业 Windows Authenticode 证书，首次安装可能弹出 SmartScreen 提示）；应用内自动更新固定由 Ed25519 `.sig` 校验，请结合 `SHA256SUMS.txt` 与 SLSA 溯源核对完整性

### v2.51.0 更新要点

- 完成 AGY 订阅写作三模式全栈升级与 MCP 105 工具韧性底座：新增 7 项打包检索、快照暂存与 Track L9 诊断工具，支持 compact 精简模式、60 秒令牌轮换宽限窗、分桶限流与 StateBridge 纪元快速失败。
- 交付 Stage 0-2 长篇记忆、检索、反 AI 与卷级峰谷升级并补接三项高价值 UI：记忆中心与知识树删除血缘预览、可断点续跑的暂存式记忆重建入口，以及机械门控报告中的反矫枉过正信息提示。
- 修复 PDFium 原始句柄绑定顺序以恢复生产态乱码探针与 OCR 兜底，根治纯 Rust PDF CMap 内容流扫描死循环缺陷，并为 PDF 读取与解压补齐严格资源上限。
- 升级 es-toolkit、css-select 与 domutils 清零高危依赖漏洞（零新增豁免），加固 MCP 审计日志防注入、Antigravity 配置过期头清理与 StateBridge 卸载监听器回收。
- 在不放松任何质量基线的前提下补齐 Rust 与 TypeScript 跨模块覆盖率单测，完成纯 Windows x64 开源发行清单、安全支持周期与工程文档同步。
<!-- release-sync:latest:end -->

> 想查阅自 v2.4.0 起的详细工程变更、测试统计与发布语义？请移步 [完整工程发行记录](/niko-buddy/changelog-engineering/) 或 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases)。

## 选择适合你的版本

| 版本形态 | 适合人群 | 特点 |
|----------|----------|------|
| **Windows 安装包（`.exe`）** | 日常主力写作 | 向导式安装、创建桌面与开始菜单快捷方式、支持应用内自动检测并一键升级 |
| **Windows 便携版（`_portable.zip`）** | U 盘随身携带 / 免安装环境 | 解压即用，自带完整运行依赖与内置技能手册，不写入系统安装目录 |

<!-- release-sync:assets:start -->
## Windows 安装包

当前主干版本为 **v2.51.0**（2026-12-24 同步）。请前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 下载对应安装包（若 `v2.51.0` tag Release 尚未签发，请先选用最新已发布版本，避免直接访问未创建标签的 404 链接）。

预期资产文件名：`niko-buddy_2.51.0_windows_X64.exe`，下载后双击运行 NSIS 安装程序即可。当前阶段官方安装包以开源未签名（无商业 Windows Authenticode 证书）模式发行，首次运行 Windows SmartScreen 可能弹出“未知发布者”提示，请先核对发布页 `SHA256SUMS.txt` 与 SLSA 构建溯源后再点击“更多信息 → 仍要运行”。

## 便携版

预期资产文件名：`niko-buddy_2.51.0_windows_X64_portable.zip`（整目录便携压缩包，解压后运行 `niko-buddy.exe` 即可，内含 `pdfium.dll` 与 `skills/`，适合 U 盘随身携带或免安装场景。），同样请通过 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 下载最新已签发版本对应资产。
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
