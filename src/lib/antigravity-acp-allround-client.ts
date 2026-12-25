// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * All-round ACP v1 client extensions: multimodal prompt attachments, tool diff
 * extraction, live `usage_update` parsing, mode control (`session/set_mode`),
 * native session browsing (`session/list`), conversation forking (`session/fork`),
 * and read-only native `agy` ecosystem inspection.
 */

import {
  invokeTyped,
  type AcpNativeEcosystemInfo as GeneratedAcpNativeEcosystemInfo,
  type AcpNativeMcpServer as GeneratedAcpNativeMcpServer,
  type AcpNativePlugin as GeneratedAcpNativePlugin,
  type AcpPromptFileContext as GeneratedAcpPromptFileContext,
  type AcpPromptImageAttachment as GeneratedAcpPromptImageAttachment,
  type AcpRemoteSessionSummary as GeneratedAcpRemoteSessionSummary,
  type AcpSessionResult as GeneratedAcpSessionResult,
} from "@/lib/tauri-ipc-contracts.generated"
import {
  ensureCloudAiConsentForProvider,
  needsCloudAiConsentCheckForProvider,
} from "./privacy-consent"
import type {
  AcpExtraMcpServerSpec,
  AcpRoleSlotId,
  AcpSessionResult,
  McpToolProfile,
} from "./antigravity-acp-client"

const ALLROUND_ROLE_SLOTS = new Set<string>(["writer", "reviewer", "architect"])
const ALLROUND_TOOL_PROFILES = new Set<string>([
  "writer-sub",
  "reviewer",
  "architect",
  "full-legacy",
])

export type AcpPromptImageAttachment = GeneratedAcpPromptImageAttachment
export type AcpPromptFileContext = GeneratedAcpPromptFileContext
export type AcpRemoteSessionSummary = GeneratedAcpRemoteSessionSummary
export type AcpNativeMcpServer = GeneratedAcpNativeMcpServer
export type AcpNativePlugin = GeneratedAcpNativePlugin
export type AcpNativeEcosystemInfo = GeneratedAcpNativeEcosystemInfo

export interface AcpToolCallDiff {
  path: string
  oldText: string | null
  newText: string | null
}

const DIFF_PREVIEW_MAX_CHARS = 2400
const SECRET_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}\b/gi
const SECRET_KEY_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g

const REVIEWER_ALLOWED_MODES = new Set([
  "default",
  "plan",
  "read-only",
  "readonly",
  "review",
  "ask",
  "inspect",
])

/**
 * Check whether an ACP mode ID is forbidden on the read-only `Reviewer` slot.
 * Mirrors Rust `validate_slot_mode_change` fail-closed whitelist.
 */
export function isReviewerForbiddenMode(modeId: string): boolean {
  const normalized = modeId.trim().toLowerCase()
  if (!normalized) return true
  return !REVIEWER_ALLOWED_MODES.has(normalized)
}

function redactDiffText(raw: string): string {
  const redacted = raw
    .replace(SECRET_BEARER_RE, "Bearer [REDACTED]")
    .replace(SECRET_KEY_RE, "[REDACTED]")
  if (redacted.length <= DIFF_PREVIEW_MAX_CHARS) return redacted
  return `${redacted.slice(0, DIFF_PREVIEW_MAX_CHARS)}\n…`
}

function asObj(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function parseSingleDiffBlock(candidate: unknown): AcpToolCallDiff | undefined {
  const rec = asObj(candidate)
  if (!rec || rec.type !== "diff") return undefined
  const rawPath =
    typeof rec.path === "string" && rec.path.trim()
      ? rec.path.trim()
      : typeof rec.filePath === "string" && rec.filePath.trim()
        ? rec.filePath.trim()
        : ""
  if (!rawPath) return undefined
  const oldText = typeof rec.oldText === "string" ? redactDiffText(rec.oldText) : null
  const newText = typeof rec.newText === "string" ? redactDiffText(rec.newText) : null
  if (oldText === null && newText === null) return undefined
  return { path: rawPath, oldText, newText }
}

/** Extract the first ACP `diff` content block from a `tool_call` / `tool_call_update` payload. */
export function extractToolCallDiff(update: Record<string, unknown>): AcpToolCallDiff | undefined {
  const sources: unknown[] = []
  if (Array.isArray(update.content)) {
    sources.push(...update.content)
  } else if (update.content) {
    sources.push(update.content)
  }
  if (update.rawOutput) {
    sources.push(update.rawOutput)
  }
  for (const item of sources) {
    const parsed = parseSingleDiffBlock(item)
    if (parsed) return parsed
  }
  return undefined
}

/** Parse ACP `usage_update` notifications (`{ used, size }`) into live context window telemetry. */
export function parseAcpUsageUpdate(
  update: Record<string, unknown>,
): { type: "usage_update"; used: number; size: number } | null {
  const rawUsed = update.used ?? update.usedTokens
  const rawSize = update.size ?? update.windowSize ?? update.contextWindowSize ?? update.maxTokens
  if (
    typeof rawUsed !== "number" ||
    !Number.isFinite(rawUsed) ||
    rawUsed < 0 ||
    typeof rawSize !== "number" ||
    !Number.isFinite(rawSize) ||
    rawSize <= 0
  ) {
    return null
  }
  return {
    type: "usage_update",
    used: Math.floor(rawUsed),
    size: Math.floor(rawSize),
  }
}

function normalizeForkSessionResult(raw: GeneratedAcpSessionResult): AcpSessionResult {
  if (!raw || typeof raw !== "object") {
    return raw as unknown as AcpSessionResult
  }
  const { slot, localMcpProfile, localMcpSkipReason, ...rest } = raw
  const out: AcpSessionResult = { ...rest }
  if (slot !== undefined && typeof slot === "string" && ALLROUND_ROLE_SLOTS.has(slot)) {
    out.slot = slot as AcpRoleSlotId
  }
  if (localMcpProfile !== undefined) {
    out.localMcpProfile =
      typeof localMcpProfile === "string" && ALLROUND_TOOL_PROFILES.has(localMcpProfile)
        ? (localMcpProfile as McpToolProfile)
        : null
  }
  if (
    localMcpSkipReason === "http_mcp_disabled" ||
    localMcpSkipReason === "agent_unsupported" ||
    localMcpSkipReason === "mcp_server_not_running"
  ) {
    out.localMcpSkipReason = localMcpSkipReason
  } else if (localMcpSkipReason !== undefined) {
    out.localMcpSkipReason = null
  }
  return out
}

async function guardAcpAllroundConsent(): Promise<void> {
  if (needsCloudAiConsentCheckForProvider("antigravity-acp")) {
    await ensureCloudAiConsentForProvider("antigravity-acp")
  }
}

export async function setAntigravityAcpMode(
  sessionId: string,
  modeId: string,
  slot?: AcpRoleSlotId,
): Promise<unknown> {
  await guardAcpAllroundConsent()
  return invokeTyped("antigravity_acp_set_mode", {
    sessionId,
    modeId,
    ...(slot !== undefined ? { slot } : {}),
  })
}

export async function listAntigravityAcpSessions(
  cwd: string,
  slot?: AcpRoleSlotId,
): Promise<AcpRemoteSessionSummary[]> {
  await guardAcpAllroundConsent()
  return invokeTyped("antigravity_acp_list_sessions", {
    cwd,
    ...(slot !== undefined ? { slot } : {}),
  })
}

export async function forkAntigravityAcpSession(params: {
  sessionId: string
  cwd: string
  attachLocalMcp?: boolean
  mcpProfile?: McpToolProfile | null
  slot?: AcpRoleSlotId
  allowFullLegacy?: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  additionalDirs?: string[]
}): Promise<AcpSessionResult> {
  await guardAcpAllroundConsent()
  const payload = {
    sessionId: params.sessionId,
    cwd: params.cwd,
    attachLocalMcp: params.attachLocalMcp ?? false,
    ...(params.mcpProfile !== undefined ? { mcpProfile: params.mcpProfile } : {}),
    ...(params.slot !== undefined ? { slot: params.slot } : {}),
    ...(params.allowFullLegacy === true ? { allowFullLegacy: true } : {}),
    ...(params.extraMcpServers && params.extraMcpServers.length > 0
      ? { extraMcpServers: params.extraMcpServers }
      : {}),
    ...(params.additionalDirs && params.additionalDirs.length > 0
      ? { additionalDirs: params.additionalDirs }
      : {}),
  }
  return normalizeForkSessionResult(await invokeTyped("antigravity_acp_fork_session", payload))
}

export async function getAntigravityAcpEcosystemInfo(): Promise<AcpNativeEcosystemInfo> {
  const raw = await invokeTyped("antigravity_acp_ecosystem_info", {})
  if (!raw || typeof raw !== "object") {
    return { available: false, mcpServers: [], plugins: [], agents: [] }
  }
  return {
    available: Boolean(raw.available),
    ...(raw.cliVersion !== undefined ? { cliVersion: raw.cliVersion } : {}),
    mcpServers: Array.isArray(raw.mcpServers) ? raw.mcpServers : [],
    plugins: Array.isArray(raw.plugins) ? raw.plugins : [],
    agents: Array.isArray(raw.agents) ? raw.agents : [],
  }
}
