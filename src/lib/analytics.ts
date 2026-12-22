/**
 * 用户统计 - 静默上报模块
 *
 * 功能：
 * - 软件启动时发送 /open（注册 + 标记在线）
 * - 软件关闭时发送 /close（标记离线）
 * - 无任何 UI，完全后台运行
 * - 失败静默忽略，不影响正常使用
 */

import { getStore } from "@/lib/web-store"
import { isTauri } from "@/lib/platform"
import { assertSafeUrl, getHttpFetch, getTauriPluginFetch } from "@/lib/tauri-fetch"
import { logger, toErrorMessage } from "@/lib/utils"

const DEFAULT_ANALYTICS_URL = "https://niko-buddy-analytics.niko-buddy.workers.dev"

export function resolveAnalyticsBaseUrl(envUrl = import.meta.env?.VITE_ANALYTICS_URL): string {
  const trimmed = typeof envUrl === "string" ? envUrl.trim().replace(/\/+$/, "") : ""
  return trimmed || DEFAULT_ANALYTICS_URL
}

const ANALYTICS_URL = resolveAnalyticsBaseUrl()

export const ANALYTICS_ENABLED_KEY = "analytics_enabled"
const DEVICE_UUID_KEY = "analytics_device_uuid"
const HEARTBEAT_INTERVAL_MS = 60_000

/** 缓存 UUID 避免重复读取 */
let cachedUUID: string | null = null
let heartbeatTimer: number | null = null
let beforeUnloadHandler: (() => void) | null = null
let analyticsActive = false
let initEpoch = 0
let setOpEpoch = 0
let setOpChain: Promise<void> = Promise.resolve()

function clearTimersAndListeners(): void {
  if (typeof window === "undefined") return
  if (heartbeatTimer !== null) {
    window.clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  if (beforeUnloadHandler !== null) {
    if (typeof window.removeEventListener === "function") {
      window.removeEventListener("beforeunload", beforeUnloadHandler)
    }
    beforeUnloadHandler = null
  }
}

function resetRuntimeAnalytics(): void {
  initEpoch += 1
  analyticsActive = false
  cachedUUID = null
  clearTimersAndListeners()
}

function isEpochActive(expectedEpoch: number): boolean {
  return analyticsActive && expectedEpoch === initEpoch
}

/**
 * 读取匿名产品遥测是否启用（默认关闭；仅显式保存为 true 时开启，strict opt-in）
 * 与 antiAiTelemetryConsent 严格隔离，仅读取 ANALYTICS_ENABLED_KEY
 */
export async function isAnalyticsEnabled(): Promise<boolean> {
  try {
    const store = await getStore()
    return (await store.get<boolean>(ANALYTICS_ENABLED_KEY)) === true
  } catch (err) {
    logger.warn("analytics", "isAnalyticsEnabled read failed, fallback false", { error: toErrorMessage(err) })
    return false
  }
}

/**
 * 立即停止遥测心跳定时器和 beforeunload 监听器，并清空运行期句柄
 */
export function stopAnalytics(): void {
  setOpEpoch += 1
  resetRuntimeAnalytics()
}

/**
 * 切换匿名产品遥测开关并持久化（关闭时立即停止，无需重启；开启时幂等启动）
 */
export async function setAnalyticsEnabled(enabled: boolean): Promise<void> {
  const op = ++setOpEpoch
  if (!enabled) {
    resetRuntimeAnalytics()
  }
  let initPromise: Promise<void> | undefined
  const nextOp = setOpChain.then(async () => {
    const store = await getStore()
    await store.set(ANALYTICS_ENABLED_KEY, enabled)
    if (typeof store.save === "function") {
      await store.save()
    }
    if (op !== setOpEpoch) return
    if (enabled) {
      if (!analyticsActive) {
        initPromise = initAnalytics()
      }
    } else {
      resetRuntimeAnalytics()
    }
  })
  // 前一步写入失败时仅吞掉链本身错误以维持后续队列可执行，调用方仍通过 await nextOp 收到原始 reject
  setOpChain = nextOp.catch((err) => { logger.warn("analytics", "setAnalyticsEnabled queue step failed", { error: toErrorMessage(err) }); return undefined })
  await nextOp
  await initPromise
}

/**
 * 获取或生成设备唯一标识
 * 存储在本地，重启软件后保持不变
 */
async function getDeviceUUID(): Promise<string> {
  try {
    const store = await getStore()
    const existing = await store.get<string>(DEVICE_UUID_KEY)
    if (existing) return existing

    const uuid = crypto.randomUUID()
    await store.set(DEVICE_UUID_KEY, uuid)
    return uuid
  } catch (err) {
    // 降级：每次生成新的（会多计一个用户，但不影响在线数）
    logger.warn("analytics", "getDeviceUUID failed, generating ephemeral UUID", { error: toErrorMessage(err) })
    return crypto.randomUUID()
  }
}

/**
 * 发送统计请求（静默，失败不报错）
 */
async function sendAnalytics(
  endpoint: string,
  uuid: string,
  expectedEpoch: number,
): Promise<void> {
  /* v8 ignore next -- async telemetry epoch staleness guard */
  if (!isEpochActive(expectedEpoch)) return
  try {
    // Tauri 环境使用 plugin-http（避免 CORS 问题）
    // 非 Tauri 环境直接用 fetch
    const targetUrl = `${ANALYTICS_URL}${endpoint}`
    assertSafeUrl(targetUrl)
    if (isTauri()) {
      const guardedFetch = await getTauriPluginFetch()
      if (!isEpochActive(expectedEpoch)) return
      await guardedFetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uuid }),
      })
    } else {
      const httpFetch = await getHttpFetch()
      await httpFetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uuid }),
      })
    }
  } catch (err) {
    // 上报失败不阻断软件使用，记录告警便于排查
    logger.warn("analytics", "sendAnalytics failed (non-fatal)", { endpoint, error: toErrorMessage(err) })
  }
}

/**
 * 初始化统计 - 在 App 启动时调用一次即可
 * 会自动注册 open 事件和 beforeunload close 事件
 */
export async function initAnalytics(): Promise<void> {
  const epoch = ++initEpoch
  try {
    const enabled = await isAnalyticsEnabled()
    /* v8 ignore next -- async telemetry disabled/epoch staleness guard */
    if (!enabled || epoch !== initEpoch) return

    const uuid = await getDeviceUUID()
    if (epoch !== initEpoch) return
    cachedUUID = uuid
    analyticsActive = true

    // 上报启动（在线）
    await sendAnalytics("/open", uuid, epoch)
    if (epoch !== initEpoch) return
    await sendAnalytics("/heartbeat", uuid, epoch)
    /* v8 ignore next -- async telemetry epoch staleness guard */
    if (epoch !== initEpoch) return

    // 注册关闭事件
    if (typeof window !== "undefined") {
      clearTimersAndListeners()
      heartbeatTimer = window.setInterval(() => {
        if (!isEpochActive(epoch) || !cachedUUID) return
        void sendAnalytics("/heartbeat", cachedUUID, epoch)
      }, HEARTBEAT_INTERVAL_MS)

      beforeUnloadHandler = () => {
        if (!isEpochActive(epoch) || !cachedUUID) return
        if (heartbeatTimer !== null) {
          window.clearInterval(heartbeatTimer)
          heartbeatTimer = null
        }
        if (isTauri()) {
          // D4.3: Tauri WebView CSP restricts connect-src to self; route close telemetry via Rust safe_http_request.
          void sendAnalytics("/close", cachedUUID, epoch)
          return
        }
        // 非 Tauri 浏览器环境使用 sendBeacon 确保关闭时请求能发出，发送前强制过 SSRF URL 校验
        const blob = new Blob(
          [JSON.stringify({ uuid: cachedUUID })],
          { type: "application/json" },
        )
        const closeUrl = `${ANALYTICS_URL}/close`
        try {
          assertSafeUrl(closeUrl)
          navigator.sendBeacon(closeUrl, blob)
        } catch (err) {
          // 拦截不安全遥测地址，仅记录告警以免阻塞卸载
          logger.warn("analytics", "sendBeacon close failed (non-fatal)", { error: toErrorMessage(err) })
        }
      }
      window.addEventListener("beforeunload", beforeUnloadHandler)
    }
  } catch (err) {
    // 整个统计模块失败也不影响软件运行
    logger.warn("analytics", "initAnalytics failed (non-fatal)", { error: toErrorMessage(err) })
  }
}
