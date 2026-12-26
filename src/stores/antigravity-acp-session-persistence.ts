// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * 轻量级 ACP 角色槽位 `sessionId` 持久化（仅浏览器/WebView `localStorage` 客户端指针缓存）。
 *
 * 安全与隐私红线：
 * - 永不持久化对话正文（transcript）、thought、stderrLogs、permission rawParams 或任何 Bearer/OAuth 凭据。
 * - 永不写入 `.novel/` 目录（严格遵守 `.novel/status.json` 单一真源边界）。
 * - `reviewer` 槽位强制锁定 `mcpProfile = "reviewer"`；`architect` 强制锁定 `"architect"`；
 *   `writer` 槽位永不跨重启自动保留 `"full-legacy"` 提权（收敛回 `"writer-sub"`）。
 */

import {
  ACP_ROLE_SLOTS,
  isAcpRoleSlotId,
  type AcpRoleSlotId,
  type McpToolProfile,
} from "@/lib/antigravity-acp-client"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"

export const ACP_SLOT_SESSIONS_STORAGE_KEY = "niko-buddy:acp-slot-sessions:v1"
const ACP_SLOT_MODEL_PREFS_STORAGE_KEY = "niko-buddy:acp-slot-model-prefs:v1"
const ACP_BLIND_REVIEW_MODE_STORAGE_KEY = "niko-buddy:acp-blind-review-mode:v1"

export type AcpEffortLevel = "low" | "medium" | "high" | "xhigh"
const VALID_EFFORT_LEVELS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh"])
const MAX_MODEL_ID_CHARS = 128

export interface PersistedAcpSlotModelPref {
  slot: AcpRoleSlotId
  model?: string
  effort?: AcpEffortLevel
  updatedAt: number
}

export type PersistedWorkspaceSlotModelPrefs = Partial<
  Record<AcpRoleSlotId, PersistedAcpSlotModelPref>
>
const MAX_PERSISTED_WORKSPACES = 20
const MAX_PERSISTED_HISTORY_PER_SLOT = 8
const PERSISTED_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MAX_SESSION_ID_CHARS = 256
const MAX_CWD_CHARS = 1024
const VALID_MCP_PROFILES: ReadonlySet<McpToolProfile> = new Set([
  "writer-sub",
  "reviewer",
  "architect",
  "full-legacy",
])

export interface PersistedAcpSlotSession {
  slot: AcpRoleSlotId
  sessionId: string
  cwd: string
  attachLocalMcp: boolean
  mcpProfile: McpToolProfile | null
  /** 可选脱敏恢复指针：最近一次 context.prepare_write 的 ID（不含正文/凭据）。 */
  lastPrepareId?: string
  /** 可选脱敏恢复指针：最近一次活跃章节编号提示（不含正文/凭据）。 */
  lastChapterHint?: string
  updatedAt: number
}

export interface PersistedWorkspaceAcpSessions {
  slots: Partial<Record<AcpRoleSlotId, PersistedAcpSlotSession>>
  history: Record<AcpRoleSlotId, PersistedAcpSlotSession[]>
  updatedAt: number
}

interface PersistedAcpStorageEnvelope {
  version: 1
  workspaces: Record<string, PersistedWorkspaceAcpSessions>
}

export interface HydratedWorkspaceAcpSessions {
  slots: Partial<Record<AcpRoleSlotId, PersistedAcpSlotSession>>
  history: Record<AcpRoleSlotId, PersistedAcpSlotSession[]>
}

function createEmptyHistoryMap(): Record<AcpRoleSlotId, PersistedAcpSlotSession[]> {
  return {
    writer: [],
    reviewer: [],
    architect: [],
  }
}

export function normalizePersistedWorkspaceKey(workspacePath: string): string {
  const normalized = normalizePath(workspacePath.trim()).replace(/\/+$/, "")
  return normalized.toLowerCase()
}

function sanitizePersistedProfile(
  slot: AcpRoleSlotId,
  profile: unknown,
): McpToolProfile | null {
  if (slot === "reviewer") return "reviewer"
  if (slot === "architect") return "architect"
  if (typeof profile !== "string" || !VALID_MCP_PROFILES.has(profile as McpToolProfile)) {
    return "writer-sub"
  }
  // Never auto-persist full-legacy privilege escalation across app restarts.
  if (profile === "full-legacy") return "writer-sub"
  return profile as McpToolProfile
}

function sanitizeSessionId(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_SESSION_ID_CHARS) return null
  if (/[\r\n\0]/.test(trimmed)) return null
  if (/\bbearer\s+/i.test(trimmed)) return null
  return trimmed
}

function sanitizeCwd(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_CWD_CHARS) return null
  if (/[\r\n\0]/.test(trimmed)) return null
  return trimmed
}

function sanitizeOptionalPrepareId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 96) return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,95}$/.test(trimmed)) return undefined
  if (/\bbearer\b/i.test(trimmed)) return undefined
  return trimmed
}

function sanitizeOptionalChapterHint(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64) return undefined
  if (/[\r\n\0]/.test(trimmed)) return undefined
  if (/\b(?:bearer|basic|x-api-key)\b|\b(?:sk-ant-|sk-|aiza|gh[pousr]_|ya29\.)/i.test(trimmed)) return undefined
  return trimmed
}

function sanitizePersistedEntry(
  raw: unknown,
  expectedSlot?: AcpRoleSlotId,
  nowMs = Date.now(),
): PersistedAcpSlotSession | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const slotCandidate = expectedSlot ?? obj.slot
  if (!isAcpRoleSlotId(slotCandidate)) return null
  const sessionId = sanitizeSessionId(obj.sessionId)
  const cwd = sanitizeCwd(obj.cwd)
  if (!sessionId || !cwd) return null
  const updatedAt =
    typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
      ? obj.updatedAt
      : nowMs
  if (nowMs - updatedAt > PERSISTED_SESSION_TTL_MS) return null
  const lastPrepareId = sanitizeOptionalPrepareId(obj.lastPrepareId)
  const lastChapterHint = sanitizeOptionalChapterHint(obj.lastChapterHint)
  return {
    slot: slotCandidate,
    sessionId,
    cwd,
    attachLocalMcp: Boolean(obj.attachLocalMcp),
    mcpProfile: sanitizePersistedProfile(slotCandidate, obj.mcpProfile),
    ...(lastPrepareId ? { lastPrepareId } : {}),
    ...(lastChapterHint ? { lastChapterHint } : {}),
    updatedAt,
  }
}

function getSafeStorage(): Storage | null {
  try {
    if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) return null
    return globalThis.localStorage ?? null
  } catch (err) {
    logger.warn("acp-session-persistence", "localStorage unavailable", {
      error: toErrorMessage(err),
    })
    return null
  }
}

function readEnvelope(nowMs = Date.now()): PersistedAcpStorageEnvelope {
  const empty: PersistedAcpStorageEnvelope = { version: 1, workspaces: {} }
  const storage = getSafeStorage()
  if (!storage) return empty
  try {
    const raw = storage.getItem(ACP_SLOT_SESSIONS_STORAGE_KEY)
    if (!raw) return empty
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty
    const root = parsed as Record<string, unknown>
    if (root.version !== 1 || !root.workspaces || typeof root.workspaces !== "object") {
      return empty
    }
    const rawWorkspaces = root.workspaces as Record<string, unknown>
    const cleanWorkspaces: Record<string, PersistedWorkspaceAcpSessions> = {}

    for (const [key, wsVal] of Object.entries(rawWorkspaces)) {
      if (!key.trim() || !wsVal || typeof wsVal !== "object" || Array.isArray(wsVal)) continue
      const wsObj = wsVal as Record<string, unknown>
      const rawSlots =
        wsObj.slots && typeof wsObj.slots === "object" && !Array.isArray(wsObj.slots)
          ? (wsObj.slots as Record<string, unknown>)
          : {}
      const rawHistory =
        wsObj.history && typeof wsObj.history === "object" && !Array.isArray(wsObj.history)
          ? (wsObj.history as Record<string, unknown>)
          : {}

      const slots: Partial<Record<AcpRoleSlotId, PersistedAcpSlotSession>> = {}
      const history = createEmptyHistoryMap()
      let maxUpdated = 0

      for (const slot of ACP_ROLE_SLOTS) {
        const entry = sanitizePersistedEntry(rawSlots[slot], slot, nowMs)
        if (entry) {
          slots[slot] = entry
          if (entry.updatedAt > maxUpdated) maxUpdated = entry.updatedAt
        }
        const rawList = Array.isArray(rawHistory[slot]) ? (rawHistory[slot] as unknown[]) : []
        const seen = new Set<string>()
        for (const item of rawList) {
          const clean = sanitizePersistedEntry(item, slot, nowMs)
          if (!clean || seen.has(clean.sessionId)) continue
          seen.add(clean.sessionId)
          history[slot].push(clean)
          if (clean.updatedAt > maxUpdated) maxUpdated = clean.updatedAt
          if (history[slot].length >= MAX_PERSISTED_HISTORY_PER_SLOT) break
        }
      }

      if (maxUpdated > 0) {
        cleanWorkspaces[key] = {
          slots,
          history,
          updatedAt: maxUpdated,
        }
      }
    }

    return { version: 1, workspaces: cleanWorkspaces }
  } catch (err) {
    logger.warn("acp-session-persistence", "failed to parse persisted ACP slot sessions", {
      error: toErrorMessage(err),
    })
    return empty
  }
}

function writeEnvelope(envelope: PersistedAcpStorageEnvelope): void {
  const storage = getSafeStorage()
  if (!storage) return
  try {
    const entries = Object.entries(envelope.workspaces).sort(
      (a, b) => b[1].updatedAt - a[1].updatedAt,
    )
    const pruned: Record<string, PersistedWorkspaceAcpSessions> = {}
    for (const [k, v] of entries.slice(0, MAX_PERSISTED_WORKSPACES)) {
      pruned[k] = v
    }
    if (Object.keys(pruned).length === 0) {
      storage.removeItem(ACP_SLOT_SESSIONS_STORAGE_KEY)
      return
    }
    storage.setItem(
      ACP_SLOT_SESSIONS_STORAGE_KEY,
      JSON.stringify({ version: 1, workspaces: pruned } satisfies PersistedAcpStorageEnvelope),
    )
  } catch (err) {
    logger.warn("acp-session-persistence", "failed to write persisted ACP slot sessions", {
      error: toErrorMessage(err),
    })
  }
}

export function loadPersistedAcpSlotSessions(
  workspacePath: string,
  nowMs = Date.now(),
): HydratedWorkspaceAcpSessions {
  const key = normalizePersistedWorkspaceKey(workspacePath)
  if (!key) {
    return { slots: {}, history: createEmptyHistoryMap() }
  }
  const envelope = readEnvelope(nowMs)
  const ws = envelope.workspaces[key]
  if (!ws) {
    return { slots: {}, history: createEmptyHistoryMap() }
  }
  return {
    slots: { ...ws.slots },
    history: {
      writer: [...ws.history.writer],
      reviewer: [...ws.history.reviewer],
      architect: [...ws.history.architect],
    },
  }
}

export function savePersistedAcpSlotSession(
  workspacePath: string,
  input: Omit<PersistedAcpSlotSession, "updatedAt"> & { updatedAt?: number },
): void {
  const key = normalizePersistedWorkspaceKey(workspacePath || input.cwd)
  if (!key) return
  const nowMs = input.updatedAt ?? Date.now()
  const entry = sanitizePersistedEntry({ ...input, updatedAt: nowMs }, input.slot, nowMs)
  if (!entry) return

  const envelope = readEnvelope(nowMs)
  const existing = envelope.workspaces[key] ?? {
    slots: {},
    history: createEmptyHistoryMap(),
    updatedAt: nowMs,
  }
  const prevSlot = existing.slots[entry.slot]
  const mergedEntry: PersistedAcpSlotSession =
    prevSlot && prevSlot.sessionId === entry.sessionId
      ? {
          ...entry,
          ...(entry.lastPrepareId ?? prevSlot.lastPrepareId
            ? { lastPrepareId: entry.lastPrepareId ?? prevSlot.lastPrepareId }
            : {}),
          ...(entry.lastChapterHint ?? prevSlot.lastChapterHint
            ? { lastChapterHint: entry.lastChapterHint ?? prevSlot.lastChapterHint }
            : {}),
        }
      : entry
  const prevHistory = existing.history[entry.slot] ?? []
  const nextHistory = [
    mergedEntry,
    ...prevHistory.filter((item) => item.sessionId !== mergedEntry.sessionId),
  ].slice(0, MAX_PERSISTED_HISTORY_PER_SLOT)

  envelope.workspaces[key] = {
    slots: {
      ...existing.slots,
      [entry.slot]: mergedEntry,
    },
    history: {
      ...existing.history,
      [entry.slot]: nextHistory,
    },
    updatedAt: Math.max(existing.updatedAt, mergedEntry.updatedAt),
  }
  writeEnvelope(envelope)
}

export function removePersistedAcpSlotSession(
  workspacePath: string,
  slot: AcpRoleSlotId,
): void {
  const key = normalizePersistedWorkspaceKey(workspacePath)
  if (!key) return
  const envelope = readEnvelope()
  const existing = envelope.workspaces[key]
  if (!existing) return
  const nextSlots = { ...existing.slots }
  delete nextSlots[slot]
  const hasAnySlot = ACP_ROLE_SLOTS.some((s) => Boolean(nextSlots[s]))
  const hasAnyHistory = ACP_ROLE_SLOTS.some((s) => (existing.history[s]?.length ?? 0) > 0)
  if (!hasAnySlot && !hasAnyHistory) {
    delete envelope.workspaces[key]
  } else {
    envelope.workspaces[key] = {
      ...existing,
      slots: nextSlots,
    }
  }
  writeEnvelope(envelope)
}

export function clearPersistedAcpSlotSessions(workspacePath?: string): void {
  const storage = getSafeStorage()
  if (!storage) return
  if (!workspacePath) {
    try {
      storage.removeItem(ACP_SLOT_SESSIONS_STORAGE_KEY)
    } catch (err) {
      logger.warn("acp-session-persistence", "failed to clear persisted ACP slot sessions", {
        error: toErrorMessage(err),
      })
    }
    return
  }
  const key = normalizePersistedWorkspaceKey(workspacePath)
  if (!key) return
  const envelope = readEnvelope()
  if (key in envelope.workspaces) {
    delete envelope.workspaces[key]
    writeEnvelope(envelope)
  }
}

export const ACP_EXTRA_MCP_NAMES_STORAGE_KEY = "niko-buddy:acp-extra-mcp-names:v1"
const MAX_PERSISTED_EXTRA_MCP_NAMES = 8
const SAFE_EXTRA_MCP_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/

function sanitizeExtraMcpNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= MAX_PERSISTED_EXTRA_MCP_NAMES) break
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!SAFE_EXTRA_MCP_NAME_RE.test(trimmed)) continue
    const lower = trimmed.toLowerCase()
    if (
      lower === "niko-buddy" ||
      lower.startsWith("niko-buddy-") ||
      lower.startsWith("niko-buddy_") ||
      seen.has(lower)
    ) {
      continue
    }
    seen.add(lower)
    out.push(trimmed)
  }
  return out
}

/** 读取已持久化的外部生态 MCP 勾选 ID 列表（仅非敏感服务 ID 字符串，绝不落盘 URL/Token/Env）。 */
export function loadPersistedExtraMcpNames(): string[] {
  const storage = getSafeStorage()
  if (!storage) return []
  try {
    const raw = storage.getItem(ACP_EXTRA_MCP_NAMES_STORAGE_KEY)
    if (!raw) return []
    return sanitizeExtraMcpNames(JSON.parse(raw))
  } catch (err) {
    logger.warn("acp-session-persistence", "failed to load persisted extra MCP names", {
      error: toErrorMessage(err),
    })
    return []
  }
}

/** 持久化外部生态 MCP 勾选 ID 列表（仅非敏感服务 ID 字符串）。 */
export function savePersistedExtraMcpNames(names: readonly string[]): void {
  const storage = getSafeStorage()
  if (!storage) return
  try {
    const safe = sanitizeExtraMcpNames([...names])
    if (safe.length === 0) {
      storage.removeItem(ACP_EXTRA_MCP_NAMES_STORAGE_KEY)
    } else {
      storage.setItem(ACP_EXTRA_MCP_NAMES_STORAGE_KEY, JSON.stringify(safe))
    }
  } catch (err) {
    logger.warn("acp-session-persistence", "failed to save persisted extra MCP names", {
      error: toErrorMessage(err),
    })
  }
}

function sanitizePersistedModelId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_MODEL_ID_CHARS) return undefined
  if (/[\r\n\0]/.test(trimmed)) return undefined
  if (/\b(?:bearer|basic|x-api-key)\b|\b(?:sk-ant-|sk-|aiza|gh[pousr]_|ya29\.)/i.test(trimmed)) return undefined
  return trimmed
}

function sanitizePersistedEffort(raw: unknown): AcpEffortLevel | undefined {
  if (typeof raw !== "string") return undefined
  const lower = raw.trim().toLowerCase()
  return VALID_EFFORT_LEVELS.has(lower) ? (lower as AcpEffortLevel) : undefined
}

function sanitizeWorkspaceSlotModelPrefs(wsVal: unknown): PersistedWorkspaceSlotModelPrefs {
  if (!wsVal || typeof wsVal !== "object" || Array.isArray(wsVal)) return {}
  const cleanWs: PersistedWorkspaceSlotModelPrefs = {}
  const wsObj = wsVal as Record<string, unknown>
  for (const slot of ACP_ROLE_SLOTS) {
    const entry = wsObj[slot]
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const model = sanitizePersistedModelId(rec.model)
    const effort = sanitizePersistedEffort(rec.effort)
    if (!model && !effort) continue
    const updatedAt =
      typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
        ? rec.updatedAt
        : Date.now()
    cleanWs[slot] = {
      slot,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      updatedAt,
    }
  }
  return cleanWs
}

function readSlotModelPrefsEnvelope(): Record<string, PersistedWorkspaceSlotModelPrefs> {
  const storage = getSafeStorage()
  if (!storage) return {}
  try {
    const raw = storage.getItem(ACP_SLOT_MODEL_PREFS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const root = parsed as Record<string, unknown>
    if (root.version !== 1 || !root.workspaces || typeof root.workspaces !== "object") return {}
    const out: Record<string, PersistedWorkspaceSlotModelPrefs> = {}
    for (const [key, wsVal] of Object.entries(root.workspaces as Record<string, unknown>)) {
      if (!key.trim()) continue
      const cleanWs = sanitizeWorkspaceSlotModelPrefs(wsVal)
      if (Object.keys(cleanWs).length > 0) out[key] = cleanWs
    }
    return out
  } catch (err) {
    logger.warn("acp-session-persistence", "failed to load persisted slot model prefs", {
      error: toErrorMessage(err),
    })
    return {}
  }
}

/** 读取指定工作区三个槽位的持久化模型与思考强度偏好。 */
export function loadPersistedAcpSlotModelPrefs(
  workspacePath: string,
): PersistedWorkspaceSlotModelPrefs {
  const key = normalizePersistedWorkspaceKey(workspacePath)
  if (!key) return {}
  return { ...(readSlotModelPrefsEnvelope()[key] ?? {}) }
}

/** 增量持久化单个槽位的模型与/或思考强度偏好（严禁存储 Token 或换行）。 */
export function savePersistedAcpSlotModelPref(
  workspacePath: string,
  slot: AcpRoleSlotId,
  patch: { model?: string | null; effort?: AcpEffortLevel | string | null; updatedAt?: number },
): void {
  const key = normalizePersistedWorkspaceKey(workspacePath)
  const storage = getSafeStorage()
  if (!key || !storage) return
  try {
    const workspaces = readSlotModelPrefsEnvelope()
    const prevWs = workspaces[key] ?? {}
    const prevSlot = prevWs[slot]
    const nextModel =
      patch.model === null
        ? undefined
        : patch.model !== undefined
          ? sanitizePersistedModelId(patch.model)
          : prevSlot?.model
    const nextEffort =
      patch.effort === null
        ? undefined
        : patch.effort !== undefined
          ? sanitizePersistedEffort(patch.effort)
          : prevSlot?.effort
    const nextWs: PersistedWorkspaceSlotModelPrefs = { ...prevWs }
    if (!nextModel && !nextEffort) {
      delete nextWs[slot]
    } else {
      nextWs[slot] = {
        slot,
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextEffort ? { effort: nextEffort } : {}),
        updatedAt: patch.updatedAt ?? Date.now(),
      }
    }
    if (Object.keys(nextWs).length === 0) {
      delete workspaces[key]
    } else {
      workspaces[key] = nextWs
    }
    if (Object.keys(workspaces).length === 0) {
      storage.removeItem(ACP_SLOT_MODEL_PREFS_STORAGE_KEY)
    } else {
      storage.setItem(ACP_SLOT_MODEL_PREFS_STORAGE_KEY, JSON.stringify({ version: 1, workspaces }))
    }
  } catch (err) {
    logger.warn("acp-session-persistence", "failed to save persisted slot model pref", {
      error: toErrorMessage(err),
    })
  }
}

/** 读取审校冷盲审净化包模式开关（默认关闭 `false`，严格显式启用）。 */
export function loadPersistedBlindReviewMode(): boolean {
  const storage = getSafeStorage()
  if (!storage) return false
  try {
    return storage.getItem(ACP_BLIND_REVIEW_MODE_STORAGE_KEY) === "1"
  } catch (err) {
    logger.warn("acp-session-persistence", "failed to load blind review mode", {
      error: toErrorMessage(err),
    })
    return false
  }
}

/** 持久化审校冷盲审净化包模式开关。 */
export function savePersistedBlindReviewMode(enabled: boolean): void {
  const storage = getSafeStorage()
  if (!storage) return
  try {
    if (enabled) {
      storage.setItem(ACP_BLIND_REVIEW_MODE_STORAGE_KEY, "1")
    } else {
      storage.removeItem(ACP_BLIND_REVIEW_MODE_STORAGE_KEY)
    }
  } catch (err) {
    logger.warn("acp-session-persistence", "failed to save blind review mode", {
      error: toErrorMessage(err),
    })
  }
}
