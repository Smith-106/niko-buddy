# Niko Buddy 隐私与本地数据声明 / Privacy & Local Data Notice

生效日期 / Effective Date: 2026-04

本文档说明 Niko Buddy（桌面端与 Web 前端）如何存储本地书稿数据、保护 API 密钥以及在您主动启用外部能力时控制网络传输边界。

This document describes how Niko Buddy stores manuscript data locally, protects API keys and credentials, and enforces network transmission boundaries when you opt in to external services.

---

## 简体中文

### 1. 本地优先存储边界

- **本地数据存储**：您的书稿正文、大纲、角色设定、世界观条目、`.novel/` 项目运行状态与本地向量/全文索引（LanceDB 与 SQLite FTS5）均存储在您本机所选的项目目录与应用本地数据目录中。
- **无云端书稿托管**：Niko Buddy 不运营云端书稿托管服务器，不会自动将您的书稿、大纲或角色设定同步或上传至 Niko Buddy 官方服务器。
- **独立项目所有权**：所有项目文件均以本地可读文件与本地数据库形态保存，即使停止使用 Niko Buddy，您仍可通过本机文件系统直接访问、备份或迁移全部内容。

### 2. API 密钥与凭据保护

- **操作系统原生凭据库优先**：桌面端优先将 LLM、Embedding、Rerank、搜索及同步目标的 API 密钥/凭据存入操作系统原生安全存储：
  - Windows：Windows Credential Manager
  - macOS：macOS Keychain
  - Linux：Linux Secret Service
  应用配置文件中仅保存非敏感引用标识（如 `vault::` / `credential_ref`），不将明文密钥写入项目文件。
- **凭据库不可用时的降级加密**：若运行环境中操作系统凭据库不可用而发生降级，Windows 平台采用系统 DPAPI（Data Protection API）进行本机用户态加密保护，其他平台采用带本地安装随机盐值的设备绑定 AES-256-GCM 加密（`enc::v2::`）。界面同时会显示可见降级提示并支持一键重试迁回系统凭据库。
- **绝不上传官方服务器**：您配置的任何 API 密钥、令牌或应用锁口令均绝不会上传至 Niko Buddy 官方服务器。

### 3. 第三方云端 AI 服务传输边界

- **显式知情同意门禁**：仅当您主动配置公网第三方 LLM、Embedding、Rerank 或外部搜索服务端点，并在首次外发前在弹窗中明确同意后，当前写作、检索或审查操作所需的提示词与相关书稿片段才会发出。连接本机回环或局域网本地模型（如 `localhost`、`127.0.0.1`、`[::1]`、`*.local` 或 RFC 1918 私网地址上的 Ollama / LM Studio）不会触发云端外发同意弹窗。
- **本机直连、不经中转**：所有第三方云端 AI 请求均由您的本机经桌面端 Rust 安全 HTTP 传输层（`safe_http_fetch`）直连至您自行配置的第三方服务商接口，不经过 Niko Buddy 官方服务器中转。
- **服务商数据与训练政策**：第三方服务商如何处理、保留您发送的文本以及是否将其用于模型训练，完全受您所选服务商自身的隐私政策与服务条款约束，请在配置前自行核对。
- **离线 / 纯本地断网模式（Air-Gap）**：在「设置 → 向量检索/Embedding模型」中开启离线模式后，桌面端 Rust 传输层（`safe_http_fetch`）将物理阻断一切非本机回环的出站 HTTP/HTTPS 请求，仅放行本机回环地址（如本地 Ollama / LM Studio），同时语义搜索自动降级为本地关键词匹配。

### 4. 反馈与可选匿名统计

- **可选匿名产品活跃统计（默认关闭）**：匿名活跃统计为严格可选启用（strict opt-in），默认关闭。仅当您显式开启后，客户端才会向统计端点发送本地随机生成的匿名设备 UUID 与启停/心跳事件；**绝不收集任何书稿正文、章节标题、角色设定、本地文件路径或 API 密钥**。随时关闭即立即停止发送。
- **主动提交的应用内反馈**：应用内「问题反馈」不会在后台静默触发，仅当您主动填写并点击提交时，发送您输入的反馈类型、反馈正文、可选联系方式、应用版本号与浏览器 User-Agent，不会自动附带任何书稿内容或凭据。

### 5. 本地控制面与浏览器扩展安全

- **仅监听本机回环**：内置 MCP 控制面与 Web Clipper 端点仅绑定监听 `127.0.0.1` 回环地址（不绑定 `0.0.0.0`），外部客户端必须位于同一台本机设备。
- **鉴权与作用域隔离**：MCP 与 Web Clipper 请求均受独立 Bearer Token 鉴权、受控来源/浏览器扩展白名单、Host 校验、请求体上限与工作区路径白名单（`trustedRoots` / `FsScope`）保护，缺失或错误令牌一律按 fail-closed 拒绝。

### 6. 您的控制权

- **导出与备份**：可随时在「导出中心」导出书稿（TXT / Word / EPUB / PDF），或在「设置 → 数据管理」导出/恢复本地完整备份，或直接通过操作系统文件管理器复制与删除本地项目目录。
- **凭据与访问控制**：可随时在设置中清除已保存的 API 密钥与系统凭据库条目，或在「数据管理」中配置/轮换本地应用锁口令。
- **撤回云端外发授权**：可随时在「设置 → 数据管理 → 隐私与本地数据声明」中查看当前授权时间、一键撤回云端 AI 书稿外发授权，或启用物理断网模式切回纯本地工作流。

---

## English

### 1. Local-First Storage Boundary

- **Local storage by default**: Your manuscripts, outlines, character profiles, worldbuilding notes, `.novel/` runtime state files, and local vector/full-text indexes (LanceDB and SQLite FTS5) are stored directly inside your chosen local project directory and local application data directory.
- **No cloud manuscript hosting**: Niko Buddy does not operate a cloud manuscript hosting server and does not automatically sync or upload your manuscripts, outlines, or notes to Niko Buddy servers.
- **Direct file ownership**: All project data remains accessible on your local filesystem for direct backup, archival, or migration at any time.

### 2. API Key & Credential Protection

- **OS credential vault first**: On desktop, API keys and sync credentials for LLM, Embedding, Rerank, Search, and backup providers are preferentially stored in your operating system's native credential store:
  - Windows: Windows Credential Manager
  - macOS: macOS Keychain
  - Linux: Linux Secret Service
  Configuration files store only non-sensitive references (such as `vault::` / `credential_ref`) rather than plaintext keys inside project files.
- **Encrypted fallback when OS vault is unavailable**: If the OS credential vault is unavailable and fallback storage is required, Windows protects credentials with Windows DPAPI (Data Protection API), and other platforms use device-bound AES-256-GCM encryption (`enc::v2::`) with a locally generated per-install random salt. A visible degradation notice is displayed with a one-click retry to migrate back to the OS vault.
- **Never uploaded to Niko Buddy**: No API key, token, or app-lock passphrase is ever uploaded to Niko Buddy servers.

### 3. Third-Party Cloud AI Transmission Boundary

- **Explicit first-time consent gate**: Prompts and relevant manuscript excerpts are transmitted only when you explicitly configure a public third-party LLM, Embedding, Rerank, or search endpoint and approve the first-time consent dialog. Local loopback and private-network endpoints (`localhost`, `127.0.0.1`, `[::1]`, `*.local`, and RFC 1918 LAN addresses such as Ollama or LM Studio) do not require cloud consent.
- **Direct device-to-provider transport**: Outbound cloud AI requests travel directly from your device through the desktop Rust safe HTTP transport layer (`safe_http_fetch`) to the third-party provider endpoint you configured, without relaying through Niko Buddy servers.
- **Third-party provider terms**: Data retention, logging, and model training practices are governed solely by the third-party provider you choose. Please review your provider's privacy policy and terms before sending content.
- **Offline / Physical Air-Gap Mode**: When Offline mode is enabled in *Settings → Vector Search / Embedding Model*, the desktop Rust transport layer (`safe_http_fetch`) physically blocks all non-loopback outbound HTTP/HTTPS requests while continuing to allow loopback addresses (such as local Ollama or LM Studio), and semantic search degrades to local keyword matching.

### 4. Feedback & Optional Anonymous Telemetry

- **Optional anonymous usage telemetry (off by default)**: Anonymous activity telemetry is strictly opt-in and disabled by default. Only if you explicitly enable it does the client send a locally generated random device UUID with open/heartbeat/close events. **It never collects manuscript text, titles, character data, local file paths, or API keys.** Turning it off immediately stops all telemetry requests.
- **User-initiated feedback**: In-app feedback is never sent automatically. Only when you fill out the feedback form and click submit does it transmit your selected feedback category, message text, optional contact field, app version, and User-Agent—never any manuscript content or credentials.

### 5. Local Control Plane & Extension Security

- **Loopback-only binding**: The built-in MCP server and Web Clipper endpoints bind exclusively to `127.0.0.1` (never `0.0.0.0`), restricting access to processes on the same local machine.
- **Authentication & scoped access**: Both MCP and Web Clipper endpoints enforce independent Bearer Token authentication, controlled origin/extension allowlists, Host validation, payload size limits, and workspace path allowlists (`trustedRoots` / `FsScope`), failing closed whenever authentication is missing or invalid.

### 6. Your Controls

- **Export, backup & deletion**: Export manuscripts anytime from *Export Center* (TXT / Word / EPUB / PDF), create or restore full local backups in *Settings → Data Management*, or copy/delete project directories directly in your file manager.
- **Credential & lock management**: Clear saved API keys and OS credential store entries in Settings at any time, or configure and rotate a local app-lock passphrase in *Data Management*.
- **Consent revocation & Air-Gap**: Inspect your cloud AI consent status and timestamp, revoke consent with one click in *Settings → Data Management → Privacy & Local Data Notice*, or enable physical Air-Gap mode to stay strictly local.
