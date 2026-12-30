// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * MCP 控制面 IPC wrapper（ExternalControlSection → Rust mcp_server）。
 *
 * 遵循 `src/commands/exemplar.ts` 既定边界：每条 Rust IPC 命令暴露为独立强类型函数，
 * 并在函数体内使用静态字面量 `invoke("...")`，以便一致性与 IPC 契约扫描器静态核对。
 */
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import type { McpToolProfile } from "@/lib/antigravity-acp-client"

/** 外部控制面已连接客户端会话快照（与 `src-tauri/src/mcp_server/mod.rs` 对齐）。 */
export interface McpSession {
  id: string
  scope: string
  /** 该会话在 `initialize` 握手中冻结的工具曝光 Profile（默认 `writer-sub`）。 */
  profile?: McpToolProfile | string
  connected_at: number
  last_call_at: number
  calls: number
  /** 是否被用户逐会话授予了完整写入（full）。 */
  full_granted: boolean
  /** 是否被用户逐会话授予了自动编排（auto = settings + project，不含直写正文）。 */
  auto_granted: boolean
  /** 客户端在 MCP `initialize` 握手中上报的 `clientInfo.name`（可选）。 */
  client_name?: string | null
  /** 客户端在 MCP `initialize` 握手中上报的 `clientInfo.version`（可选）。 */
  client_version?: string | null
  /** 该会话当前绑定的项目根路径（可选）。 */
  bound_project_path?: string | null
  /** 项目绑定代际（每次有效打开或切换项目递增 1，初始为 0）。 */
  project_generation?: number
}

/**
 * 服务端授予外部 Agent 的权限域（`read` / `settings` / `project` / `auto` / `full`，见 Rust `SessionScope::satisfies`）。
 */
export type McpScope = "read" | "settings" | "project" | "auto" | "full"

export interface McpServerStatus {
  running: boolean
  port: number | null
  tool_count: number
  tools: string[]
  sessions: McpSession[]
  endpoint: string
  scope: McpScope
}

export interface McpTokenStatus {
  configured: boolean
  prefix: string
  maskedPreview: string
  fingerprint: string
  length: number
  /** 按 ToolProfile 拆分的脱敏状态映射（可选，单层结构，绝不含明文 token）。 */
  profiles?: Record<string, McpTokenStatus>
}

export interface AntigravityMcpConfigWriteResult {
  configPath: string
  serverName: string
  endpoint: string
  profile: string
  tokenStatus: McpTokenStatus
}

export interface AntigravityMcpConfigInspection {
  exists: boolean
  configPath: string
  hasSingleEntry: boolean
  hasWriterEntry: boolean
  hasReviewerEntry: boolean
  isDualProfile: boolean
  compact?: boolean
}

/** 与 Rust `ProjectAntigravityMcpConfigWriteResult`（`#[serde(flatten)]` 展平 `config`）严格对齐。 */
export interface ProjectAntigravityMcpConfigWriteResult extends AntigravityMcpConfigWriteResult {
  projectPath: string
  gitignorePath: string
  gitignoreUpdated: boolean
  registered: boolean
}

export interface McpAutostartConfigDto {
  enabled: boolean
  scope: string
  allowedScopes: string[]
  warning?: string
}

export interface McpAuthDiagnosticEvent {
  timestamp: string
  status: number
  outcome: string
  bucket: string
  tokenFingerprint: string
  userAgent: string
  retryAfterSecs: number
}

export interface McpAuthDiagnosticsSnapshot {
  activeBackoffBuckets: number
  maxRetryAfterSecs: number
  /** 当前运行中的活跃会话数（Issue #54 诊断增强）。 */
  activeSessionCount?: number
  /** 最近一次拒绝/异常请求的状态与原因摘要（Issue #54 诊断增强）。 */
  lastRejectedReason?: string | null
  events: McpAuthDiagnosticEvent[]
}

export interface McpClearBackoffResult {
  clearedBuckets: number
  clearedEvents: number
}

export interface FormalCommitGuardResult {
  fileSnapshotId: string | null
  timelineSnapshotId: string
  copiedStateFiles: string[]
  auditRecorded: boolean
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isMcpTokenStatusInternal(value: unknown, allowProfiles: boolean): value is McpTokenStatus {
  if (!isPlainRecord(value)) return false
  const obj = value as Partial<McpTokenStatus>
  if (
    typeof obj.configured !== "boolean" ||
    typeof obj.prefix !== "string" ||
    typeof obj.maskedPreview !== "string" ||
    typeof obj.fingerprint !== "string" ||
    typeof obj.length !== "number"
  ) {
    return false
  }
  if (obj.profiles === undefined) return true
  if (!allowProfiles || !isPlainRecord(obj.profiles)) return false
  for (const [key, entry] of Object.entries(obj.profiles)) {
    if (!key.trim() || !isMcpTokenStatusInternal(entry, false)) return false
  }
  return true
}

export function isMcpTokenStatus(value: unknown): value is McpTokenStatus {
  return isMcpTokenStatusInternal(value, true)
}

function isAntigravityMcpConfigInspection(
  value: unknown,
): value is AntigravityMcpConfigInspection {
  if (!isPlainRecord(value)) return false
  const obj = value as Partial<AntigravityMcpConfigInspection>
  return (
    typeof obj.exists === "boolean" &&
    typeof obj.configPath === "string" &&
    typeof obj.hasSingleEntry === "boolean" &&
    typeof obj.hasWriterEntry === "boolean" &&
    typeof obj.hasReviewerEntry === "boolean" &&
    typeof obj.isDualProfile === "boolean"
  )
}

/** 查询当前 MCP 服务运行态与已连接会话。 */
export async function getMcpServerStatus(): Promise<McpServerStatus> {
  return (await invokeTyped("mcp_server_status")) as unknown as McpServerStatus
}

/** 查询当前 Bearer Token 脱敏状态（不含明文）。 */
export async function getMcpServerTokenStatus(): Promise<McpTokenStatus> {
  return (await invokeTyped("mcp_server_token_status")) as unknown as McpTokenStatus
}

/** 由 Rust 后端将指定档位 Bearer Token 直接写入系统剪贴板（绝不经 WebView 暴露明文，仅返回更新后的脱敏状态）。 */
export async function copyMcpServerToken(
  profile: McpToolProfile = "writer-sub",
): Promise<McpTokenStatus> {
  return (await invokeTyped("mcp_server_copy_token", { profile })) as unknown as McpTokenStatus
}

/** 以指定权限域启动（或按新权限域重启）本地 MCP 监听。 */
export async function startMcpServer(scope: McpScope): Promise<number> {
  return invokeTyped("mcp_server_start", { scope })
}

/** 停止本地 MCP 控制面服务并释放端口。 */
export async function stopMcpServer(): Promise<void> {
  return invokeTyped("mcp_server_stop")
}

/** 修改并持久化本地回环 MCP 监听端口（1024–65535）；运行中修改会事务性重启并同步配置。 */
export async function setMcpServerPort(port: number): Promise<McpServerStatus> {
  return (await invokeTyped("mcp_server_set_port", { port })) as unknown as McpServerStatus
}

/** 轮换 Bearer Token（旧值立即失效，仅返回脱敏状态）。 */
export async function rotateMcpServerToken(): Promise<McpTokenStatus> {
  return (await invokeTyped("mcp_server_rotate_token")) as unknown as McpTokenStatus
}

/** 由 Rust 后端从凭据库读取 token 并原子写入 `~/.gemini/config/mcp_config.json`。 */
export async function writeAntigravityMcpConfig(
  profile: string,
  options?: { dualProfile?: boolean; compact?: boolean },
): Promise<AntigravityMcpConfigWriteResult> {
  const payload: { profile: string; dualProfile?: boolean; compact?: boolean } = { profile }
  if (options?.dualProfile === true) {
    payload.dualProfile = true
  }
  if (typeof options?.compact === "boolean") {
    payload.compact = options.compact
  }
  return (await invokeTyped(
    "mcp_server_write_antigravity_config",
    payload,
  )) as unknown as AntigravityMcpConfigWriteResult
}

/** 只读探测全局 `~/.gemini/config/mcp_config.json` 是否已启用双配置隔离（不含明文 Token）。 */
export async function inspectAntigravityMcpConfig(): Promise<AntigravityMcpConfigInspection | null> {
  const res = (await invokeTyped(
    "mcp_server_inspect_antigravity_config",
  )) as unknown
  return isAntigravityMcpConfigInspection(res) ? res : null
}

/** 写入项目级隔离配置 `<book_root>/.agents/plugins/nb-local/mcp_config.json` 并自动维护 `.gitignore`。 */
export async function writeProjectAntigravityMcpConfig(
  projectPath: string,
  profile: string,
  options?: { dualProfile?: boolean; compact?: boolean },
): Promise<ProjectAntigravityMcpConfigWriteResult> {
  const payload: {
    projectPath: string
    profile?: string | null
    dualProfile?: boolean | null
    compact?: boolean | null
  } = { projectPath, profile }
  if (options?.dualProfile === true) {
    payload.dualProfile = true
  }
  if (typeof options?.compact === "boolean") {
    payload.compact = options.compact
  }
  return (await invokeTyped(
    "mcp_server_write_project_antigravity_config",
    payload,
  )) as unknown as ProjectAntigravityMcpConfigWriteResult
}

/** 读取本地 MCP 启动时自动恢复配置（fail-closed：仅限 `read` / `project`）。 */
export async function getMcpAutostartConfig(): Promise<McpAutostartConfigDto> {
  return (await invokeTyped("mcp_server_get_autostart_config")) as unknown as McpAutostartConfigDto
}

/** 保存本地 MCP 启动时自动恢复配置（服务端硬拒绝 `full` / `auto` / `settings`）。 */
export async function setMcpAutostartConfig(
  enabled: boolean,
  scope: "read" | "project",
): Promise<McpAutostartConfigDto> {
  return (await invokeTyped("mcp_server_set_autostart_config", {
    enabled,
    scope,
  })) as unknown as McpAutostartConfigDto
}

/** 查询最近 20 条脱敏 401/403/429 拒登/异常请求诊断事件与活跃退避桶状态。 */
export async function getMcpAuthDiagnostics(): Promise<McpAuthDiagnosticsSnapshot> {
  return (await invokeTyped(
    "mcp_server_get_auth_diagnostics",
  )) as unknown as McpAuthDiagnosticsSnapshot
}

/** 一键清空所有本地 MCP 鉴权退避桶与诊断事件缓冲区。 */
export async function clearMcpAuthBackoff(): Promise<McpClearBackoffResult> {
  return (await invokeTyped("mcp_server_clear_auth_backoff")) as unknown as McpClearBackoffResult
}

/** 正式提交写前强制落盘时光机快照与不可关闭审计行。 */
export async function recordFormalCommitGuard(input: {
  projectPath: string
  chapterNumber: number
  targetRelPath?: string
  tool?: string
  reason?: string
  expectedSha256?: string
}): Promise<FormalCommitGuardResult> {
  return (await invokeTyped("mcp_record_formal_commit_guard", {
    projectPath: input.projectPath,
    chapterNumber: input.chapterNumber,
    targetRelPath: input.targetRelPath ?? null,
    tool: input.tool ?? null,
    reason: input.reason ?? null,
    expectedSha256: input.expectedSha256 ?? null,
  })) as unknown as FormalCommitGuardResult
}

/** 逐会话授予完整写入权限（full）。 */
export async function grantMcpSessionFull(sessionId: string): Promise<void> {
  return invokeTyped("mcp_session_grant_full", { sessionId })
}

/** 逐会话吊销完整写入权限（full）。 */
export async function revokeMcpSessionFull(sessionId: string): Promise<void> {
  return invokeTyped("mcp_session_revoke_full", { sessionId })
}

/** 逐会话授予自动编排权限（auto）。 */
export async function grantMcpSessionAuto(sessionId: string): Promise<void> {
  return invokeTyped("mcp_session_grant_auto", { sessionId })
}

/** 逐会话吊销自动编排权限（auto）。 */
export async function revokeMcpSessionAuto(sessionId: string): Promise<void> {
  return invokeTyped("mcp_session_revoke_auto", { sessionId })
}

/** 查询受信任工作区根目录白名单。 */
export async function getTrustedWorkspaceRoots(): Promise<string[]> {
  return invokeTyped("trusted_workspace_roots_get")
}

/** 新增受信任工作区根目录并返回更新后的列表（由 Rust 侧执行规范化与安全校验）。 */
export async function addTrustedWorkspaceRoot(path: string): Promise<string[]> {
  return invokeTyped("trusted_workspace_roots_add", { path })
}

/** 移除受信任工作区根目录并返回更新后的列表。 */
export async function removeTrustedWorkspaceRoot(path: string): Promise<string[]> {
  return invokeTyped("trusted_workspace_roots_remove", { path })
}

/** 校验目标工作区路径是否受信任（位于受信任根目录内或其安全子目录）。 */
export async function isWorkspaceTrusted(path: string): Promise<boolean> {
  return invokeTyped("trusted_workspace_is_trusted", { path })
}

/** 查询 Web Clipper 最小权限专属 Bearer Token 脱敏状态（不含明文）。 */
export async function getClipperTokenStatus(): Promise<McpTokenStatus> {
  return (await invokeTyped("mcp_clipper_token_status")) as unknown as McpTokenStatus
}

/** 轮换 Web Clipper 专属 Bearer Token（保留短宽限期，仅返回脱敏状态）。 */
export async function rotateClipperToken(): Promise<McpTokenStatus> {
  return (await invokeTyped("mcp_clipper_rotate_token")) as unknown as McpTokenStatus
}

/** 仅在用户显式点击“复制”时读取一次性 Web Clipper 专属配对令牌（不用于常规展示）。 */
export async function getClipperPairingToken(): Promise<string> {
  return invokeTyped("mcp_clipper_get_pairing_token")
}

/** 查询已授权访问 `/clipper/*` 的浏览器扩展 ID 白名单。 */
export async function getClipperAllowedExtensions(): Promise<string[]> {
  return invokeTyped("mcp_clipper_allowed_extensions_get")
}

/** 向 Web Clipper CORS 白名单添加浏览器扩展 ID，返回最新白名单。 */
export async function addClipperAllowedExtension(extensionId: string): Promise<string[]> {
  return invokeTyped("mcp_clipper_allowed_extensions_add", { extensionId })
}

/** 从 Web Clipper CORS 白名单移除浏览器扩展 ID，返回最新白名单。 */
export async function removeClipperAllowedExtension(extensionId: string): Promise<string[]> {
  return invokeTyped("mcp_clipper_allowed_extensions_remove", { extensionId })
}
