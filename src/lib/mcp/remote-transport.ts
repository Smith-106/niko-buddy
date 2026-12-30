/**
 * 远程 MCP 传输客户端（F-005）。
 *
 * 三层职责，边界明确：
 * 1. **门禁**：默认 stdio；http/sse 必须 `allow_http = true` 才允许设置（本地先挡，
 *    Rust 侧 `mcp_transport_set_mode` 再挡一次）；
 * 2. **命令**：4 条 IPC 包装；
 * 3. **先审后入库**：远程取回的载荷先跑两个既有审计器（注入行审计 +
 *    来源信任审计，见下方 import），两者都放行才把内容交给调用方去走入库命令。
 *    任一不放行则原地拦截，
 *    并保留 `mcp.remote.audit.blocked` 提示所需的结论。
 */

import {
  invokeTyped,
  type RemotePayload as GeneratedRemotePayload,
  type RemoteSession as GeneratedRemoteSession,
  type TransportConfig as GeneratedTransportConfig,
} from "@/lib/tauri-ipc-contracts.generated"

import { auditRetrievedChunk, type InjectionAuditVerdict } from "@/lib/novel/governance"
import { toErrorMessage } from "@/lib/utils"

export const TRANSPORT_MODES = ["stdio", "http", "sse"] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];
/** 默认传输：本地 stdio。 */
export const DEFAULT_TRANSPORT_MODE: TransportMode = "stdio";
/** opt-in 字段名（前端/Rust 用同一个词）。 */
export const ALLOW_HTTP_FLAG = "allow_http";
export const ALLOW_LOOPBACK_FLAG = "allow_loopback";
export const ALLOW_PLAINTEXT_HTTP_FLAG = "allow_plaintext_http";
/** 后端 `MCP_AUDIT_BLOCKED` 前缀。 */
export const AUDIT_BLOCKED_PREFIX = "MCP_AUDIT_BLOCKED";

export interface ServerTransportOverride {
  transport?: TransportMode;
  allow_http?: boolean;
  allow_loopback?: boolean;
  allow_plaintext_http?: boolean;
  endpoint?: string;
}

export interface TransportConfig {
  transport: TransportMode;
  allow_http: boolean;
  allow_loopback?: boolean;
  allow_plaintext_http?: boolean;
  servers?: Record<string, ServerTransportOverride>;
}

export interface RemoteSession {
  server_id: string;
  transport: TransportMode;
  endpoint: string;
  credential_present: boolean;
  opt_in: boolean;
  session_id?: string | null;
  protocol_version?: string | null;
  last_event_id?: string | null;
}

export interface RemotePayload {
  server_id: string;
  transport: TransportMode;
  body: string;
  /** 恒为 true：未经审计不得入库。 */
  audit_pending: boolean;
  origin: string;
}

/** 默认配置：stdio + 未 opt-in。 */
export function defaultTransportConfig(): TransportConfig {
  return { transport: DEFAULT_TRANSPORT_MODE, allow_http: false };
}

export function isRemoteMode(mode: string): boolean {
  return mode === "http" || mode === "sse";
}

export function normalizeTransport(value: string): TransportMode | null {
  const lowered = value.trim().toLowerCase();
  return (TRANSPORT_MODES as readonly string[]).includes(lowered)
    ? (lowered as TransportMode)
    : null;
}

/**
 * opt-in 门（纯函数，UI 的勾选框状态与后端门禁共用同一判据）：
 * 只有 stdio 免 opt-in；未知模式一律视为需要。
 */
export function mayEnableTransport(mode: string, allowHttp: boolean): boolean {
  const normalized = normalizeTransport(mode);
  if (normalized === null) return false;
  return normalized === "stdio" || allowHttp;
}

export function requireOptIn(mode: string, allowHttp: boolean): TransportConfig | null {
  return mayEnableTransport(mode, allowHttp)
    ? { transport: normalizeTransport(mode) as TransportMode, allow_http: allowHttp }
    : null;
}

function toTransportMode(raw: string): TransportMode {
  return normalizeTransport(raw) ?? DEFAULT_TRANSPORT_MODE
}

function normalizeServerOverrides(
  servers: GeneratedTransportConfig["servers"],
): Record<string, ServerTransportOverride> | undefined {
  if (!servers) return undefined
  const out: Record<string, ServerTransportOverride> = {}
  for (const [id, entry] of Object.entries(servers)) {
    const mode = entry.transport ? normalizeTransport(entry.transport) : null
    out[id] = {
      ...(mode ? { transport: mode } : {}),
      ...(typeof entry.allow_http === "boolean" ? { allow_http: entry.allow_http } : {}),
      ...(typeof entry.allow_loopback === "boolean" ? { allow_loopback: entry.allow_loopback } : {}),
      ...(typeof entry.allow_plaintext_http === "boolean"
        ? { allow_plaintext_http: entry.allow_plaintext_http }
        : {}),
      ...(typeof entry.endpoint === "string" ? { endpoint: entry.endpoint } : {}),
    }
  }
  return out
}

function normalizeTransportConfig(raw: GeneratedTransportConfig): TransportConfig {
  const servers = normalizeServerOverrides(raw.servers)
  return {
    transport: toTransportMode(raw.transport),
    allow_http: raw.allow_http,
    ...(typeof raw.allow_loopback === "boolean" ? { allow_loopback: raw.allow_loopback } : {}),
    ...(typeof raw.allow_plaintext_http === "boolean"
      ? { allow_plaintext_http: raw.allow_plaintext_http }
      : {}),
    ...(servers ? { servers } : {}),
  }
}

function normalizeRemoteSession(raw: GeneratedRemoteSession): RemoteSession {
  if (!raw || typeof raw.transport !== "string") {
    return raw as RemoteSession
  }
  return {
    ...raw,
    transport: toTransportMode(raw.transport),
  }
}

function normalizeRemotePayload(raw: GeneratedRemotePayload): RemotePayload {
  if (!raw || typeof raw.transport !== "string") {
    return raw as RemotePayload
  }
  return {
    ...raw,
    transport: toTransportMode(raw.transport),
  }
}

// ── 命令包装 ────────────────────────────────────────────────────────────────

/** 读取当前已持久化的传输模式与 opt-in 状态。 */
export async function getTransportMode(projectPath: string): Promise<TransportConfig> {
  return normalizeTransportConfig(await invokeTyped("mcp_transport_get_mode", { projectPath }));
}

/** 设置传输模式；远程模式未 opt-in 时本地直接拒绝（不打扰后端）。 */
export async function setTransportMode(
  projectPath: string,
  transport: string,
  allowHttp: boolean,
  options?: { allowLoopback?: boolean; allowPlaintextHttp?: boolean },
): Promise<TransportConfig> {
  const config = requireOptIn(transport, allowHttp);
  if (config === null) {
    throw new Error(
      `${ALLOW_HTTP_FLAG} must be true before enabling remote transport '${transport}'`,
    );
  }
  const payload: {
    projectPath: string;
    transport: string;
    allowHttp: boolean;
    allowLoopback?: boolean;
    allowPlaintextHttp?: boolean;
  } = {
    projectPath,
    transport: config.transport,
    allowHttp,
  };
  if (options?.allowLoopback !== undefined) {
    payload.allowLoopback = options.allowLoopback;
  }
  if (options?.allowPlaintextHttp !== undefined) {
    payload.allowPlaintextHttp = options.allowPlaintextHttp;
  }
  return normalizeTransportConfig(await invokeTyped("mcp_transport_set_mode", payload));
}

/** 写入或清除单服务传输覆写；传 `null` 删除该服务覆写条目。 */
export async function setServerTransportOverride(
  projectPath: string,
  serverId: string,
  overrideCfg: ServerTransportOverride | null,
): Promise<TransportConfig> {
  const id = serverId.trim();
  if (!id) {
    throw new Error("serverId must not be empty");
  }
  if (overrideCfg === null) {
    return normalizeTransportConfig(
      await invokeTyped("mcp_transport_set_server_override", {
        projectPath,
        serverId: id,
        overrideCfg: null,
      }),
    );
  }
  const cleaned: ServerTransportOverride = {};
  const rawTransport = overrideCfg.transport?.trim();
  if (rawTransport) {
    const normalized = normalizeTransport(rawTransport);
    if (!normalized) {
      throw new Error(`Unknown transport '${overrideCfg.transport}'`);
    }
    cleaned.transport = normalized;
  }
  if (typeof overrideCfg.allow_http === "boolean") cleaned.allow_http = overrideCfg.allow_http;
  if (typeof overrideCfg.allow_loopback === "boolean") {
    cleaned.allow_loopback = overrideCfg.allow_loopback;
  }
  if (typeof overrideCfg.allow_plaintext_http === "boolean") {
    cleaned.allow_plaintext_http = overrideCfg.allow_plaintext_http;
  }
  const trimmedEndpoint = overrideCfg.endpoint?.trim();
  if (trimmedEndpoint) cleaned.endpoint = trimmedEndpoint;
  return normalizeTransportConfig(
    await invokeTyped("mcp_transport_set_server_override", {
      projectPath,
      serverId: id,
      overrideCfg: cleaned,
    }),
  );
}

export interface ConnectRemoteOptions {
  transport?: Extract<TransportMode, "http" | "sse">;
  endpoint?: string;
}

export async function connectRemote(
  projectPath: string,
  serverId: string,
  options?: ConnectRemoteOptions,
): Promise<RemoteSession> {
  const payload: {
    projectPath: string;
    serverId: string;
    transport?: "http" | "sse";
    endpoint?: string;
  } = { projectPath, serverId };
  if (options?.transport === "http" || options?.transport === "sse") {
    payload.transport = options.transport;
  }
  const endpoint = options?.endpoint?.trim();
  if (endpoint) {
    payload.endpoint = endpoint;
  }
  return normalizeRemoteSession(await invokeTyped("mcp_remote_connect", payload));
}

export async function requestRemote(
  projectPath: string,
  serverId: string,
  payload: string,
  timeoutMs?: number,
): Promise<RemotePayload> {
  return normalizeRemotePayload(
    await invokeTyped("mcp_remote_request", {
      projectPath,
      serverId,
      payload,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }),
  );
}

export async function closeRemote(serverId: string, projectPath?: string): Promise<boolean> {
  const trimmedProject = projectPath?.trim();
  const payload = trimmedProject ? { serverId, projectPath: trimmedProject } : { serverId };
  return invokeTyped("mcp_remote_close", payload);
}

/** 将远程 MCP server 的 Bearer Token 写入 OS Credential Vault（绝不落盘明文）。 */
export async function setRemoteCredential(serverId: string, token: string): Promise<boolean> {
  return invokeTyped("mcp_remote_set_credential", { serverId, token });
}

/** 查询 OS Credential Vault 是否已配置该远程 MCP server 的 Bearer Token。 */
export async function hasRemoteCredential(serverId: string): Promise<boolean> {
  return invokeTyped("mcp_remote_has_credential", { serverId });
}

/** 从 OS Credential Vault 删除该远程 MCP server 的 Bearer Token。 */
export async function deleteRemoteCredential(serverId: string): Promise<boolean> {
  return invokeTyped("mcp_remote_delete_credential", { serverId });
}

// ── 先审后入库 ──────────────────────────────────────────────────────────────

export type RemoteTrustGrade = "blocked" | "reference_only" | "full";

export interface RagTrustInput {
  license?: string;
  adrScore?: number;
  /**
   * 来源标识元数据（例如远程服务域名或资源 URI），仅供调用方审计追踪透传；
   * 本地信任定级 `evaluateRemoteSourceTrust` 仅依据 `license` 白名单与 `adrScore` 区间判定，不基于 `origin` 豁免。
   */
  origin?: string;
}

export interface RagTrustVerdict {
  grade: RemoteTrustGrade;
  action: "allow" | "block";
  reasons: string[];
}

const REMOTE_ALLOWED_LICENSES: Readonly<Record<string, RemoteTrustGrade>> = {
  "CC-BY": "full",
  "CC-BY-4.0": "full",
  CC0: "full",
  "public-domain": "full",
  "公共领域": "full",
  MIT: "reference_only",
  "Apache-2.0": "reference_only",
  Apache: "reference_only",
  BSD: "reference_only",
  "BSD-3-Clause": "reference_only",
};

const REMOTE_GRADE_ORDER: Readonly<Record<RemoteTrustGrade, number>> = {
  blocked: 0,
  reference_only: 1,
  full: 2,
};

/**
 * 评估远程来源的信任等级（fail-closed）：
 * - `license` 缺失或不在白名单中一律判定 `blocked`；
 * - `adrScore` 传入时必须在 `[0, 1]` 有限数值区间内，NaN / Infinity / 越界一律判定 `blocked`；
 * - `origin` 仅作为来源元数据保留于输入契约中，不参与信任降级豁免。
 */
function evaluateRemoteSourceTrust(input: RagTrustInput): RagTrustVerdict {
  const reasons: string[] = [];
  const normalizedLicense =
    typeof input.license === "string" && input.license.trim().length > 0
      ? input.license.trim()
      : undefined;
  const byLicense: RemoteTrustGrade = normalizedLicense
    ? (REMOTE_ALLOWED_LICENSES[normalizedLicense] ?? "blocked")
    : "blocked";
  reasons.push(
    normalizedLicense
      ? `license '${normalizedLicense}' -> ${byLicense}`
      : "no license declared; source cannot be used",
  );

  let byAdr: RemoteTrustGrade = "full";
  if (typeof input.adrScore === "number") {
    if (!Number.isFinite(input.adrScore) || input.adrScore < 0 || input.adrScore > 1) {
      byAdr = "blocked";
    } else if (input.adrScore >= 0.8) {
      byAdr = "full";
    } else if (input.adrScore >= 0.5) {
      byAdr = "reference_only";
    } else {
      byAdr = "blocked";
    }
    reasons.push(`ADR score -> ${byAdr}`);
  }

  const grade: RemoteTrustGrade =
    REMOTE_GRADE_ORDER[byLicense] <= REMOTE_GRADE_ORDER[byAdr] ? byLicense : byAdr;
  return { grade, action: grade === "blocked" ? "block" : "allow", reasons };
}

export interface AuditGateResult {
  /** 两个审计器都放行才为 true。 */
  allowed: boolean;
  injection: InjectionAuditVerdict;
  trust: RagTrustVerdict;
  /** 拦截原因（放行时为空）。 */
  reason: string;
}

/**
 * 远程载荷审计门：注入审计必须 `pass`，来源信任必须 `allow`。
 * `sanitize` 不算放行——被改写过行号的内容不得静默入库。
 */
export function auditRemotePayload(payload: string, trustInput: RagTrustInput): AuditGateResult {
  const injection = auditRetrievedChunk(payload);
  const trust = evaluateRemoteSourceTrust(trustInput);

  const injectionOk = injection.action === "pass";
  const trustOk = trust.action === "allow";
  const reasons: string[] = [];
  if (!injectionOk) {
    reasons.push(`injection: ${injection.action}`);
  }
  if (!trustOk) {
    reasons.push(`trust: ${trust.grade}`);
  }

  return {
    allowed: injectionOk && trustOk,
    injection,
    trust,
    reason: reasons.join("; "),
  };
}

/** 后端拦截错误的判定（供 UI 决定是否展示审计拦截提示）。 */
export function isAuditBlocked(error: unknown): boolean {
  const text = toErrorMessage(error);
  return text.includes(AUDIT_BLOCKED_PREFIX);
}

export interface AuditedRemoteResult {
  allowed: boolean;
  payload: RemotePayload;
  audit: AuditGateResult;
}

/**
 * 取回远程载荷并审计。**不写盘**：放行后由调用方走既有入库命令；
 * 拦截时 `allowed = false` 且调用方不得持有可用于入库的内容。
 */
export async function requestAndAuditRemote(
  projectPath: string,
  serverId: string,
  requestPayload: string,
  trustInput: RagTrustInput,
): Promise<AuditedRemoteResult> {
  const payload = await requestRemote(projectPath, serverId, requestPayload);
  const audit = auditRemotePayload(payload.body, trustInput);
  return {
    allowed: audit.allowed,
    payload: audit.allowed ? payload : { ...payload, body: "" },
    audit,
  };
}
