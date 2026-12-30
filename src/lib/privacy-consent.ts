// SPDX-License-Identifier: GPL-3.0-only

import { isTauri } from "@/lib/platform"
import { getRustAirGapMode, setRustAirGapMode } from "@/lib/tauri-fetch"
import { logger, safeStorageGet, toErrorMessage } from "@/lib/utils"

const CLOUD_AI_CONSENT_STORAGE_KEY = "niko.privacy.cloudAiConsent.v1"
const CLOUD_AI_CONSENT_VERSION = "2026-04-v1"

export interface CloudAiConsentRecord {
  version: string
  granted: true
  grantedAt: string
  lastEndpointHost?: string
}

export interface CloudAiConsentPromptRequest {
  endpointHost: string
  endpointUrl: string
}

export type CloudAiConsentPromptHandler = (
  req: CloudAiConsentPromptRequest,
) => Promise<boolean>

type CloudAiConsentListener = (record: CloudAiConsentRecord | null) => void

/**
 * 用户拒绝首次第三方云端 AI 书稿外发知情同意时抛出的确定性错误。
 * 非网络错误，调用方不得将其作为瞬态故障重试。
 */
export class CloudAiConsentDeclinedError extends Error {
  readonly endpointHost: string

  constructor(endpointHost: string, message?: string) {
    super(
      message ??
        `已取消向第三方云端端点（${endpointHost || "unknown"}）发送书稿上下文。您可以在「设置 → 数据管理 → 隐私与本地数据声明」重新授权，或改用本地模型。`,
    )
    this.name = "CloudAiConsentDeclinedError"
    this.endpointHost = endpointHost
  }
}

const DEFAULT_CONSENT_HOST_WAIT_MS = 5_000

interface ConsentHandlerWaiter {
  resolve: (handler: CloudAiConsentPromptHandler | null) => void
  timer: ReturnType<typeof setTimeout>
}

const listeners = new Set<CloudAiConsentListener>()
let memoryFallbackRecord: CloudAiConsentRecord | null = null
let activePromptHandler: CloudAiConsentPromptHandler | null = null
let inFlightConsentPrompt: Promise<boolean> | null = null
let hostMounted = false
let hostFailed = false
const handlerWaiters = new Set<ConsentHandlerWaiter>()

function settleHandlerWaiters(handler: CloudAiConsentPromptHandler | null): void {
  for (const waiter of [...handlerWaiters]) {
    handlerWaiters.delete(waiter)
    clearTimeout(waiter.timer)
    waiter.resolve(handler)
  }
}

function getConsentStorage(): Storage | null {
  try {
    const scoped = typeof window !== "undefined" ? window.localStorage : undefined
    return scoped ?? (globalThis as { localStorage?: Storage }).localStorage ?? null
  } catch (err) {
    logger.warn("privacy-consent", "localStorage is unavailable", {
      error: toErrorMessage(err),
    })
    return null
  }
}

function parseIpv4OctetsStrict(host: string): [number, number, number, number] | null {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(host)) {
    return null
  }
  const parts = host.split(".").map((segment) => Number.parseInt(segment, 10))
  if (parts.some((n) => !Number.isSafeInteger(n) || n < 0 || n > 255)) {
    return null
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!]
}

function isLocalOrPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [o0, o1] = octets
  return (
    o0 === 0 ||
    o0 === 127 ||
    o0 === 10 ||
    (o0 === 172 && o1 >= 16 && o1 <= 31) ||
    (o0 === 192 && o1 === 168)
  )
}

function isLocalOrPrivateIpv6(unbracketedHost: string): boolean {
  const normalized = unbracketedHost.toLowerCase()
  if (
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1" ||
    normalized === "::" ||
    normalized === "0:0:0:0:0:0:0:0"
  ) {
    return true
  }
  if (normalized.startsWith("::ffff:")) {
    const tail = normalized.slice("::ffff:".length)
    const dotted = parseIpv4OctetsStrict(tail)
    if (dotted) return isLocalOrPrivateIpv4(dotted)
    const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16)
      const lo = Number.parseInt(hexMatch[2]!, 16)
      return isLocalOrPrivateIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff])
    }
  }
  return false
}

/**
 * 判断目标 URL 是否指向公网第三方云端 AI 端点。
 * 本机回环（localhost / 127.x / [::1] / 0.0.0.0）、mDNS（*.local）与 RFC 1918 私网
 * （10.* / 172.16-31.* / 192.168.*）视为本地/内网端点，返回 `false`（免弹窗）。
 */
export function isCloudAiEndpointUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch (err) {
    logger.warn("privacy-consent", "invalid URL passed to isCloudAiEndpointUrl", {
      error: toErrorMessage(err),
    })
    return false
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false
  }
  const rawHost = parsed.hostname.toLowerCase().replace(/\.+$/, "")
  if (!rawHost) return false
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".localdomain")
  ) {
    return false
  }
  if (host.includes(":")) {
    return !isLocalOrPrivateIpv6(host)
  }
  const v4 = parseIpv4OctetsStrict(host)
  if (v4) {
    return !isLocalOrPrivateIpv4(v4)
  }
  return true
}

function extractSafeEndpointInfo(rawUrl: string): CloudAiConsentPromptRequest {
  try {
    const parsed = new URL(rawUrl.trim())
    const pathPart = parsed.pathname === "/" ? "" : parsed.pathname
    return {
      endpointHost: parsed.host || parsed.hostname,
      endpointUrl: `${parsed.protocol}//${parsed.host}${pathPart}`,
    }
  } catch (err) {
    logger.warn("privacy-consent", "failed to parse endpoint URL for consent prompt", {
      error: toErrorMessage(err),
    })
    return { endpointHost: "", endpointUrl: "" }
  }
}

function parseConsentRecord(raw: string | null): CloudAiConsentRecord | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<CloudAiConsentRecord> | null
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.granted !== true ||
      parsed.version !== CLOUD_AI_CONSENT_VERSION ||
      typeof parsed.grantedAt !== "string" ||
      parsed.grantedAt.trim().length === 0
    ) {
      return null
    }
    const host =
      typeof parsed.lastEndpointHost === "string" && parsed.lastEndpointHost.trim().length > 0
        ? parsed.lastEndpointHost.trim()
        : undefined
    return {
      version: parsed.version,
      granted: true,
      grantedAt: parsed.grantedAt,
      ...(host ? { lastEndpointHost: host } : {}),
    }
  } catch (err) {
    logger.warn("privacy-consent", "corrupted cloud AI consent record ignored", {
      error: toErrorMessage(err),
    })
    return null
  }
}

function notifyConsentListeners(record: CloudAiConsentRecord | null): void {
  for (const listener of [...listeners]) {
    try {
      listener(record)
    } catch (err) {
      logger.warn("privacy-consent", "cloud AI consent listener threw (isolated)", {
        error: toErrorMessage(err),
      })
    }
  }
}

/** 读取已持久化的第三方云端 AI 知情同意记录；未授权、版本不匹配或损坏时返回 `null`。 */
export function getCloudAiConsentRecord(): CloudAiConsentRecord | null {
  const storage = getConsentStorage()
  if (!storage) {
    return memoryFallbackRecord
  }
  return parseConsentRecord(safeStorageGet(CLOUD_AI_CONSENT_STORAGE_KEY))
}

/** 当前用户是否已对本版本隐私声明授予第三方云端 AI 书稿外发同意。 */
export function hasCloudAiConsent(): boolean {
  return getCloudAiConsentRecord() !== null
}

/** 记录并持久化用户对第三方云端 AI 外发的知情同意，同时通知所有订阅者。 */
export function grantCloudAiConsent(endpointHost?: string): CloudAiConsentRecord {
  const normalizedHost = endpointHost?.trim() || undefined
  const record: CloudAiConsentRecord = {
    version: CLOUD_AI_CONSENT_VERSION,
    granted: true,
    grantedAt: new Date().toISOString(),
    ...(normalizedHost ? { lastEndpointHost: normalizedHost } : {}),
  }
  const storage = getConsentStorage()
  if (storage) {
    try {
      storage.setItem(CLOUD_AI_CONSENT_STORAGE_KEY, JSON.stringify(record))
      memoryFallbackRecord = null
    } catch (err) {
      logger.warn("privacy-consent", "failed to persist cloud AI consent record", {
        error: toErrorMessage(err),
      })
      memoryFallbackRecord = record
    }
  } else {
    memoryFallbackRecord = record
  }
  notifyConsentListeners(record)
  return record
}

/** 撤回第三方云端 AI 书稿外发知情同意并通知所有订阅者。 */
export function revokeCloudAiConsent(): void {
  memoryFallbackRecord = null
  const storage = getConsentStorage()
  if (storage) {
    try {
      storage.removeItem(CLOUD_AI_CONSENT_STORAGE_KEY)
    } catch (err) {
      logger.warn("privacy-consent", "failed to remove cloud AI consent record", {
        error: toErrorMessage(err),
      })
    }
  }
  notifyConsentListeners(null)
}

/** 订阅云端 AI 知情同意状态变化，返回取消订阅函数。 */
export function subscribeCloudAiConsent(listener: CloudAiConsentListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 标记前端应用 UI 宿主是否已挂载：宿主挂载但弹窗懒块尚未就绪时须等待并在超时/异常时 fail-closed。 */
export function markCloudAiConsentHostMounted(mounted: boolean): void {
  hostMounted = mounted
  hostFailed = false
  if (!mounted) {
    settleHandlerWaiters(null)
  }
}

/** 标记知情同意弹窗懒块加载或渲染失败，立即唤醒等待方并按 fail-closed 拒绝云端外发。 */
export function markCloudAiConsentHostFailed(): void {
  hostFailed = true
  settleHandlerWaiters(null)
}

/**
 * 等待全局云端 AI 知情同意弹窗处理器注册完成：
 * - 处理器已就绪时立即返回；
 * - 宿主未挂载或已标记崩溃时立即返回 `null`；
 * - 宿主已挂载但懒块仍在加载时最多等待 `timeoutMs`，超时返回 `null`。
 */
function waitForCloudAiConsentHandler(
  timeoutMs = DEFAULT_CONSENT_HOST_WAIT_MS,
): Promise<CloudAiConsentPromptHandler | null> {
  if (activePromptHandler) {
    return Promise.resolve(activePromptHandler)
  }
  if (!hostMounted || hostFailed) {
    return Promise.resolve(null)
  }
  const safeTimeout = Math.max(0, timeoutMs)
  return new Promise<CloudAiConsentPromptHandler | null>((resolve) => {
    const waiter: ConsentHandlerWaiter = {
      resolve,
      timer: setTimeout(() => {
        handlerWaiters.delete(waiter)
        resolve(null)
      }, safeTimeout),
    }
    handlerWaiters.add(waiter)
  })
}

/** 注册全局云端 AI 知情同意交互弹窗处理器，返回清理函数（严格校验句柄防 StrictMode 误清）。 */
export function registerCloudAiConsentPromptHandler(
  handler: CloudAiConsentPromptHandler,
): () => void {
  activePromptHandler = handler
  hostFailed = false
  settleHandlerWaiters(handler)
  return () => {
    if (activePromptHandler === handler) {
      activePromptHandler = null
    }
  }
}

const CLOUD_CLI_PROVIDERS = new Set([
  "claude-code",
  "codex-cli",
  "antigravity-cli",
  "antigravity-acp",
  "antigravity-subagent",
  "cursor-cli",
])

/**
 * 同步判断是否需要挂起执行云端 AI 知情同意检查：
 * 仅当目标 provider 属于云端 CLI 通道、尚未授权且已挂载 UI 宿主或注册弹窗处理器时返回 `true`。
 * 已授权或无头环境返回 `false`，避免在同步 AbortSignal 绑定前引入额外微任务。
 */
export function needsCloudAiConsentCheckForProvider(provider: string): boolean {
  const normalized = provider.trim().toLowerCase()
  if (!CLOUD_CLI_PROVIDERS.has(normalized)) return false
  if (hasCloudAiConsent()) return false
  return activePromptHandler !== null || hostMounted
}

async function requireCloudAiConsent(req: CloudAiConsentPromptRequest): Promise<void> {
  let handler = activePromptHandler
  if (!handler) {
    if (!hostMounted) return
    if (hostFailed) {
      logger.warn("privacy-consent", "cloud AI consent dialog host failed (fail-closed)", {
        endpointHost: req.endpointHost,
      })
      throw new CloudAiConsentDeclinedError(req.endpointHost)
    }
    handler = await waitForCloudAiConsentHandler()
    if (!handler) {
      if (hasCloudAiConsent()) return
      logger.warn("privacy-consent", "cloud AI consent dialog handler unavailable while host mounted (fail-closed)", {
        endpointHost: req.endpointHost,
        hostFailed,
      })
      throw new CloudAiConsentDeclinedError(req.endpointHost)
    }
  }

  if (hasCloudAiConsent()) return
  if (!inFlightConsentPrompt) {
    const resolvedHandler = handler
    inFlightConsentPrompt = Promise.resolve()
      .then(() => resolvedHandler(req))
      .then(Boolean)
      .catch((err) => {
        logger.warn("privacy-consent", "cloud AI consent prompt failed (fail-closed)", {
          endpointHost: req.endpointHost,
          error: toErrorMessage(err),
        })
        return false
      })
      .finally(() => {
        inFlightConsentPrompt = null
      })
  }

  const accepted = await inFlightConsentPrompt
  if (!accepted) {
    throw new CloudAiConsentDeclinedError(req.endpointHost)
  }
  if (!hasCloudAiConsent()) {
    grantCloudAiConsent(req.endpointHost)
  }
}

/**
 * 在发起云端 AI HTTP 请求前校验首次外发知情同意：
 * - 本地/内网端点或已授权时立即放行；
 * - 弹窗处理器已注册时立即发起并发去重（coalesced）弹窗询问；
 * - UI 宿主已挂载但弹窗懒块尚未注册时等待就绪，若超时或加载异常则严格 fail-closed 抛出 `CloudAiConsentDeclinedError`；
 * - 未挂载交互宿主（无头单测/非交互环境）时安全放行，不破坏无头测试。
 */
export async function ensureCloudAiConsentForUrl(url: string): Promise<void> {
  if (!isCloudAiEndpointUrl(url)) return
  if (hasCloudAiConsent()) return
  await requireCloudAiConsent(extractSafeEndpointInfo(url))
}

/**
 * 在发起任意 AI provider（含云端 CLI 通道与本地中转代理）请求前校验首次外发知情同意。
 * `claude-code` / `codex-cli` / `antigravity-cli` / `cursor-cli` 虽经本地子进程或 127.0.0.1 代理通信，
 * 实质上仍将书稿上下文外发至云端模型，必须经过同一 fail-closed 知情同意门禁。
 */
export async function ensureCloudAiConsentForProvider(
  provider: string,
  endpointUrl?: string,
): Promise<void> {
  const normalized = provider.trim().toLowerCase()
  if (CLOUD_CLI_PROVIDERS.has(normalized)) {
    if (hasCloudAiConsent()) return
    await requireCloudAiConsent({
      endpointHost: normalized,
      endpointUrl: endpointUrl?.trim() || `cli://${normalized}`,
    })
    return
  }
  if (endpointUrl) {
    await ensureCloudAiConsentForUrl(endpointUrl)
  }
}

let localAirGapEnabled = false
let lastConfirmedAirGapEnabled = false
let airGapSyncSeq = 0
let airGapSyncChain: Promise<void> = Promise.resolve()

/** 返回前端已知的最近一次离线/物理断网（Air-Gap）同步状态（供 shared 层模块无跨层依赖查询）。 */
export function isLocalAirGapEnabled(): boolean {
  return localAirGapEnabled
}

/**
 * 将离线/纯本地断网模式（Air-Gap）状态同步至桌面端 Rust 物理传输层。
 * 非 Tauri 环境跳过 IPC 并直接更新本地状态；
 * Tauri 环境下按递增序列号串行提交 `setRustAirGapMode`，防止并发 IPC 乱序抵达或旧请求失败回滚覆盖较新状态：
 * - 队列等待期间若已有更新的序列号进入，过期中间请求直接跳过，不再向 Rust 写入过时值；
 * - 若最新请求失败（例如 `NIKO_BUDDY_AIR_GAP` 环境变量锁定），优先通过 `getRustAirGapMode` 回读 Rust 真源，
 *   回读不可用时回滚至最近一次已确认状态 `lastConfirmedAirGapEnabled`，避免使用并发启动前的陈旧快照。
 */
export async function syncAirGapModeToRust(enabled: boolean): Promise<void> {
  const seq = ++airGapSyncSeq
  const nextEnabled = Boolean(enabled)
  if (!isTauri()) {
    localAirGapEnabled = nextEnabled
    lastConfirmedAirGapEnabled = nextEnabled
    return
  }

  const run = async (): Promise<void> => {
    if (seq !== airGapSyncSeq) return
    try {
      const confirmed = await setRustAirGapMode(nextEnabled)
      const effective = typeof confirmed === "boolean" ? confirmed : nextEnabled
      lastConfirmedAirGapEnabled = effective
      if (seq === airGapSyncSeq) {
        localAirGapEnabled = effective
      }
    } catch (err) {
      let rolledBackTo = lastConfirmedAirGapEnabled
      if (seq === airGapSyncSeq) {
        try {
          const rustActual = await getRustAirGapMode()
          if (typeof rustActual === "boolean") {
            rolledBackTo = rustActual
            lastConfirmedAirGapEnabled = rustActual
          }
        } catch (readErr) {
          logger.warn("privacy-consent", "failed to read back air-gap mode from Rust transport", {
            error: toErrorMessage(readErr),
          })
        }
        if (seq === airGapSyncSeq) {
          localAirGapEnabled = rolledBackTo
        }
      }
      logger.warn("privacy-consent", "failed to sync air-gap mode to Rust transport", {
        enabled: nextEnabled,
        rolledBackTo,
        error: toErrorMessage(err),
      })
    }
  }

  const task = airGapSyncChain.then(run, run)
  airGapSyncChain = task
  await task
}
