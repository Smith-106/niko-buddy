export const DEFAULT_ALLOWED_ORIGINS = [
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
] as const

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

/** 恒定时间 UTF-8 字符串比较，避免密钥长度或前缀泄露时序信号。 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const aBytes = utf8Encoder.encode(a)
  const bBytes = utf8Encoder.encode(b)
  const maxLen = Math.max(aBytes.length, bBytes.length)
  let diff = aBytes.length ^ bBytes.length
  for (let i = 0; i < maxLen; i += 1) {
    const left = aBytes[i] ?? 0
    const right = bBytes[i] ?? 0
    diff |= left ^ right
  }
  return diff === 0
}

/** 解析 HTTP Basic Authorization 头部；格式非法或 Base64 无效时返回 null。 */
export function parseBasicAuth(
  header: string | null,
): { user: string; pass: string } | null {
  if (!header) return null
  const match = /^Basic\s+(\S+)$/i.exec(header.trim())
  if (!match) return null

  try {
    const binary = atob(match[1])
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
    const decoded = utf8Decoder.decode(bytes)
    const sep = decoded.indexOf(":")
    if (sep < 0) return null
    return {
      user: decoded.slice(0, sep),
      pass: decoded.slice(sep + 1),
    }
  } catch {
    return null
  }
}

/** 校验标准 RFC 4122 UUID（v1-v5）。 */
export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value)
}

/** 使用服务端密钥胡椒粉对 IP 执行 HMAC-SHA256；未配置密钥或缺少 IP 时 fail-closed 返回 null。 */
export async function hmacIp(ip: string | null, pepper: string | undefined): Promise<string | null> {
  if (!pepper?.trim() || !ip?.trim()) return null

  const key = await crypto.subtle.importKey(
    "raw",
    utf8Encoder.encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const signature = await crypto.subtle.sign("HMAC", key, utf8Encoder.encode(ip.trim()))
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

/** 合并默认 Tauri Origin 白名单与环境变量追加的逗号分隔 Origin 列表。 */
export function buildAllowedOrigins(extraCsv?: string): string[] {
  const merged = new Set<string>(DEFAULT_ALLOWED_ORIGINS)
  if (!extraCsv) return Array.from(merged)
  for (const part of extraCsv.split(",")) {
    const trimmed = part.trim()
    if (trimmed) merged.add(trimmed)
  }
  return Array.from(merged)
}

/** 根据请求 Origin 与白名单生成 CORS 响应头；未命中白名单时不下发 ACAO。 */
export function corsHeadersFor(
  origin: string | null,
  allowlist: readonly string[] = DEFAULT_ALLOWED_ORIGINS,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    Vary: "Origin",
  }
  if (origin && allowlist.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin
  }
  return headers
}

/** 校验写操作请求是否严格来自同源页面（防御 Basic 凭据 CSRF，严格 AND 校验）。 */
export function isSameOriginRequest(
  requestOrigin: string | null,
  secFetchSite: string | null,
  expectedOrigin: string,
): boolean {
  return (
    secFetchSite?.trim().toLowerCase() === "same-origin" &&
    requestOrigin === expectedOrigin
  )
}

interface BucketEntry {
  tokens: number
  lastRefillMs: number
}

const DEFAULT_STALE_TTL_MS = 300_000

/** 单 Worker Isolate 内存级令牌桶限流（10k-key LRU + 过期清理；尽力而为，生产需配合 Cloudflare Rate Limiting）。 */
export class TokenBucket {
  private readonly buckets = new Map<string, BucketEntry>()
  private readonly refillPerMs: number

  constructor(
    private readonly capacity: number,
    refillPerSecond: number,
    private readonly maxKeys = 10_000,
    private readonly staleTtlMs = DEFAULT_STALE_TTL_MS,
  ) {
    this.refillPerMs = refillPerSecond / 1000
  }

  get size(): number {
    return this.buckets.size
  }

  clear(): void {
    this.buckets.clear()
  }

  private pruneStale(nowMs: number): void {
    for (const [key, entry] of this.buckets) {
      if (nowMs - entry.lastRefillMs >= this.staleTtlMs) {
        this.buckets.delete(key)
      }
    }
  }

  allow(key: string, nowMs = Date.now()): boolean {
    const existing = this.buckets.get(key)
    if (!existing) {
      if (this.buckets.size >= this.maxKeys) {
        this.pruneStale(nowMs)
      }
      while (this.buckets.size >= this.maxKeys) {
        const oldestKey = this.buckets.keys().next().value
        if (oldestKey === undefined) break
        this.buckets.delete(oldestKey)
      }
      if (this.capacity < 1) return false
      this.buckets.set(key, {
        tokens: this.capacity - 1,
        lastRefillMs: nowMs,
      })
      return true
    }

    const elapsedMs = Math.max(0, nowMs - existing.lastRefillMs)
    const replenished = Math.min(
      this.capacity,
      existing.tokens + elapsedMs * this.refillPerMs,
    )
    // LRU 刷新：将最近访问键移至 Map 尾部。
    this.buckets.delete(key)
    if (replenished < 1) {
      this.buckets.set(key, {
        tokens: replenished,
        lastRefillMs: nowMs,
      })
      return false
    }

    this.buckets.set(key, {
      tokens: replenished - 1,
      lastRefillMs: nowMs,
    })
    return true
  }
}
