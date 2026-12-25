---
title: MCP、ACP 与 Web Clipper 联动指南
description: 在安全本地回环架构下连接外部 AI 客户端（MCP）、多角色智能体（ACP）与浏览器剪藏扩展（Web Clipper）
---

# MCP、ACP 与 Web Clipper 联动指南

Niko Buddy 坚持**本地优先与显式授权**原则：应用默认不暴露任何网络监听端口。当你需要借助外部 AI 工具协同创作，或从浏览器一键收集世界观考据资料时，可以通过内置的 **MCP 本地服务**、**ACP 智能体协议**与 **Web Clipper 浏览器扩展**打通安全闭环。

## 1. 本地 MCP 服务器（外部控制）

- **默认关闭、按需开启**：进入「设置 → 外部控制（MCP）」，手动开启本地服务。服务仅绑定本机回环地址 `127.0.0.1`（默认端口 `45871`，可在 UI、公开配置文件或启动参数中调整 `1024–65535`）。
- **官方公开端口、CLI 与环境变量契约**（合规自动化无需篡改私有配置或模拟点击 UI）：
  - **端口优先级**：CLI `--mcp-port <1024-65535>` > 环境变量 `NIKO_BUDDY_MCP_PORT` > 持久化文件 `app_data_dir/mcp-server-port.json`（JSON Schema：`{ "version": 1, "port": 45871 }`）> 默认端口 `45871`；始终仅绑 `127.0.0.1`。
  - **显式自动启动**：支持 `--mcp-autostart` / `NIKO_BUDDY_MCP_AUTOSTART=1` 搭配 `--mcp-scope <read|settings|project>` / `NIKO_BUDDY_MCP_SCOPE`（严格禁止启动时授予 `full` 或 `auto`，且在应用锁锁定时自动跳过）。
  - **官方管理面 MCP 工具**（`?profile=full-legacy` + `settings` 权限域）：
    - `mcp.set_port`：事务性预绑定新端口、持久化 `mcp-server-port.json`、同步 Antigravity 配置并平滑释放旧监听（端口冲突时零中断回滚）。
    - `mcp.sync_client_config`：服务端直读 OS 凭据库并原子同步 `~/.gemini/config/mcp_config.json`（仅返回脱敏指纹，零明文 Token 泄露）。
    - `settings.set`：官方白名单开放 18 项即时生效设置（主题、字号、语言、输出语言、工作流模式、小说模式、模型/预设选择、专注/离线模式、图谱样式等，全量写入 `.novel/audit/external-writes.jsonl` 审计日志，严禁写入任何密钥凭据）。
    - `ui.navigate`：支持按白名单切换 38+ 工作室视图、定位项目文件，并支持 `view="settings"` + `settingsCategory` 直达指定设置分区（如 `external-control`、`llm`、`interface`、`novel`）。
- **Bearer Token 鉴权与四档权限**：
  - `read`：只读查询项目状态、章节、正史与 51 篇写作技能手册（默认推荐）。
  - `settings`：允许读写官方白名单配置项并调用 `mcp.set_port` / `mcp.sync_client_config`。
  - `project`：允许写入草稿区与触发门控/管线（仍受 Draft-first 边界约束）。
  - `full`：仅允许逐会话显式授权，且可随时一键吊销；所有直写操作均带原子快照与 `undo_last` 回滚保护。
- **兼容客户端**：支持标准 MCP `2025-06-18` 协议，可接入 Claude Code、Cursor、Antigravity 等外部 MCP 客户端；全量注册 **112 项工具**（四档可见域：`writer-sub` 95 / `architect` 83 / `reviewer` 69 / `full-legacy` 112）。
- **Compact 紧凑首屏曝光（`?compact=1`）与零 LLM 复合工具**：可在设置页开启 Compact 模式大幅缩减首屏 Schema 体积，并通过 `tools.describe` / `tools.invoke` 按需发现调用；同时内置单往返聚合（`workflow.prepare_chapter_bundle`、`review.audit_bundle`）、零 LLM Track L9 诊断与单调草稿回滚（`review.l9_diagnose`、`draft.rollback_if_regressed`）以及零 API Key 快照暂存（`snapshot.stage_candidate`）工具。
- **60 秒 Token 热轮换宽限与通道隔离**：轮换 Bearer Token 时支持原地热切换与 60 秒平滑宽限窗，避免活跃客户端断连；内嵌 ACP 流量与外部客户端采用独立限流退避桶隔离。

## 2. Antigravity ACP 多角色协同

如果你希望把「大纲策划」「初稿起草」「挑刺审稿」交给不同风格的外部 CLI 智能体分工完成，可在左侧进入 **ACP 智能体**视图进行配置。详细槽位分配、权限边界与运行日志说明请参见 [Antigravity ACP 专页](/niko-buddy/features/antigravity-acp/)。

## 3. Web Clipper 浏览器剪藏扩展

写历史、悬疑、科幻或行业文时，经常需要把网页考据资料收进当前小说项目。仓库 `extension/` 目录提供开源 Chrome / Edge 剪藏扩展，直接复用本地 MCP HTTP 服务的鉴权与安全写入链路（**零未鉴权端口**）：

### 配对步骤

1. 在 Niko Buddy 中打开「设置 → 外部控制（MCP）」，启动本地服务，记下监听端口（默认 `45871`）并复制 **Bearer Token**。
2. 在 Chrome / Edge 打开 `chrome://extensions/`，开启「开发者模式」，点击「加载已解压的扩展程序」并选择 `extension/` 目录。
3. 点击浏览器工具栏的 **Niko Buddy Web Clipper** 图标，首次打开会自动展开「配对设置」面板：
   - 填入本机端口（如 `45871`）与刚刚复制的 Bearer Token；
   - 点击「保存并测试连接」，顶部状态栏变为绿色「已通过鉴权连接本地 Niko Buddy 服务」即完成配对。
4. 浏览任意网页资料时点击扩展图标，选择目标已登记项目并点击「投递到 Niko Buddy」，系统会自动清洗文件名、生成规范 YAML frontmatter，并原子写入该项目下的 `sources/clipped/` 目录。

### 安全保障

- **强制 Bearer Token + 本机回环**：所有 `/clipper/status`、`/clipper/projects`、`/clipper/clip` 请求均复用 `127.0.0.1` 绑定、Origin 校验、速率限制与常量时间 Token 比对。
- **严格目录白名单与防穿越**：仅允许写入已登记合法项目目录下的 `sources/clipped/`；强制拒绝 `..`、斜杠、控制字符与非法路径，并限制单次剪藏体积不超过 2 MiB。
- **开箱即用与查阅路径**：扩展支持中/英文双语一键切换，自动跟随系统浅色 / 暗色主题（`prefers-color-scheme: dark`）。剪藏后的 Markdown 资料落盘于 `<项目目录>/sources/clipped/`，可通过主控 Agent 的 `list_sources` / `read_source_file` 工具检索查阅，或在本地项目目录中直接打开（当前不会在应用侧栏或资产库视图中自动开箱展示）。
