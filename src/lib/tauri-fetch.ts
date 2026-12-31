// SPDX-License-Identifier: GPL-3.0-only
/**
 * Shared HTTP helpers routed through the Rust `safe_http_fetch` IPC command.
 *
 * Third-party LLM/search/embedding endpoints often lack browser-friendly
 * CORS headers. Routing requests through the Rust-backed `safe_http_fetch`
 * client sidesteps these restrictions on every desktop platform while
 * enforcing DNS-pinned SSRF and egress guards.
 *
 * In non-Tauri environments (vitest, SSR, Storybook) the module falls
 * back to `globalThis.fetch` so imports never crash at load time.
 */

export interface SafeHttpVaultAuth {
  vaultKey: string
  headerName: string
  valuePrefix?: string
}

export interface SafeHttpRequestInit extends RequestInit {
  vaultAuth?: SafeHttpVaultAuth
  connectTimeoutMs?: number
  /** 兼容既有传输层传入的 connectTimeout（毫秒）字段。 */
  connectTimeout?: number
}

export type SafeHttpFetchFn = (
  input: RequestInfo | URL,
  init?: SafeHttpRequestInit,
) => Promise<Response>

let cachedFetchPromise: Promise<SafeHttpFetchFn> | null = null
/** 非 Tauri 浏览器回退路径的 Air-Gap 内存守卫状态（与 Rust 侧 safe_http 保持一致）。 */
let browserAirGapMode = false

/** True when no browser `window` is available (Node, vitest, SSR). */
const isNodeRuntime = typeof window === "undefined"

/** True when the Tauri runtime bridge is present in the webview. */
const hasTauriBridge = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window

/** True when the Tauri IPC invoke function is live (real desktop runtime or IPC mock). */
const hasRustSafeHttpBridge = (): boolean =>
  typeof window !== "undefined" &&
  typeof (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__
    ?.invoke === "function"

type RustSafeHttpStreamEvent =
  | {
      event: "headers"
      status: number
      statusText: string
      finalUrl: string
      headers: [string, string][]
    }
  | { event: "chunk"; dataBase64: string }
  | { event: "end" }
  | { event: "error"; message: string }

let rustSafeHttpSeq = 0

function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return ""
  let binary = ""
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0)
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

async function encodeRequestBodyBase64(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<string | undefined> {
  const body = init?.body
  if (body === undefined || body === null) {
    if (input instanceof Request && input.body !== null) {
      const buf = await input.clone().arrayBuffer()
      return buf.byteLength > 0 ? bytesToBase64(new Uint8Array(buf)) : undefined
    }
    return undefined
  }
  if (typeof body === "string") {
    return bytesToBase64(new TextEncoder().encode(body))
  }
  if (body instanceof Uint8Array) {
    return bytesToBase64(body)
  }
  if (body instanceof ArrayBuffer) {
    return bytesToBase64(new Uint8Array(body))
  }
  if (ArrayBuffer.isView(body)) {
    return bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  }
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return bytesToBase64(new TextEncoder().encode(body.toString()))
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    const buf = await body.arrayBuffer()
    return bytesToBase64(new Uint8Array(buf))
  }
  return bytesToBase64(new TextEncoder().encode(String(body)))
}

const SAFE_HTTP_VAULT_AUTH_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "x-auth-token",
])
const SAFE_HTTP_VAULT_TOKEN_PREFIX = "vault::"

function resolveSafeHttpConnectTimeoutMs(init?: SafeHttpRequestInit): number | undefined {
  const raw = init?.connectTimeoutMs ?? init?.connectTimeout
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined
}

/**
 * 桌面端零明文密钥注权提取：
 * - 若调用方已显式提供 `vaultAuth`，直接沿用并移除同名占位鉴权头；
 * - 若请求头中携带 `vault::llm-key:...` 指针，自动提升为结构化 `vaultAuth` 句柄并清除该头；
 * - 对本地 Ollama 或未配置 `vaultKey` 的端点保持零阻断原样透传。
 */
function extractSafeHttpVaultAuthFromHeaders(
  headers: [string, string][],
  explicitVaultAuth?: SafeHttpVaultAuth,
): { headers: [string, string][]; vaultAuth?: SafeHttpVaultAuth } {
  if (explicitVaultAuth) {
    const targetLower = explicitVaultAuth.headerName.trim().toLowerCase()
    const filtered = headers.filter(([name]) => name.trim().toLowerCase() !== targetLower)
    return { headers: filtered, vaultAuth: explicitVaultAuth }
  }
  for (let i = 0; i < headers.length; i += 1) {
    const [rawName, rawVal] = headers[i]!
    const lowerName = rawName.trim().toLowerCase()
    if (!SAFE_HTTP_VAULT_AUTH_HEADERS.has(lowerName)) continue
    const tokenIdx = rawVal.indexOf(SAFE_HTTP_VAULT_TOKEN_PREFIX)
    if (tokenIdx < 0) continue
    const prefix = rawVal.slice(0, tokenIdx)
    const keyCandidate = rawVal.slice(tokenIdx + SAFE_HTTP_VAULT_TOKEN_PREFIX.length).trim()
    if (!keyCandidate.startsWith("llm-key:") || /\s/.test(keyCandidate) || keyCandidate.includes(SAFE_HTTP_VAULT_TOKEN_PREFIX)) {
      continue
    }
    const vaultAuth: SafeHttpVaultAuth = {
      vaultKey: keyCandidate,
      headerName: rawName.trim(),
      ...(prefix.length > 0 ? { valuePrefix: prefix } : {}),
    }
    const remaining = headers.filter(([name]) => name.trim().toLowerCase() !== lowerName)
    return { headers: remaining, vaultAuth }
  }
  return { headers, vaultAuth: undefined }
}

function collectRequestHeaders(
  input: RequestInfo | URL,
  init?: RequestInit,
): [string, string][] {
  const source = init?.headers ?? (input instanceof Request ? input.headers : undefined)
  if (!source) return []
  const merged = new Headers(source)
  const pairs: [string, string][] = []
  merged.forEach((value, key) => {
    pairs.push([key, value])
  })
  return pairs
}

function createAbortError(message = "The operation was aborted."): Error {
  const err = new Error(message)
  err.name = "AbortError"
  return err
}

/**
 * Create a Fetch-compatible wrapper backed by Rust `safe_http_fetch` (DNS-pinned SSRF guard +
 * streaming IPC Channel + `safe_http_cancel` abort propagation).
 */
function buildSafeHttpHeadersResponse(
  evt: Extract<RustSafeHttpStreamEvent, { event: "headers" }>,
  requestUrl: string,
  state: {
    pendingChunks: Uint8Array[]
    getPendingError: () => Error | null
    getPendingEnd: () => boolean
    setStreamController: (c: ReadableStreamDefaultController<Uint8Array>) => void
    markStreamClosed: () => void
    onCancel: () => void
  },
): Response {
  const respHeaders = new Headers()
  for (const [k, v] of evt.headers) {
    try {
      respHeaders.append(k, v)
    } catch (err) {
      console.warn("[tauri-fetch] ignored non-standard response header:", k, err)
    }
  }
  const nullBodyStatus = evt.status === 204 || evt.status === 205 || evt.status === 304
  const bodyStream = nullBodyStatus
    ? null
    : new ReadableStream<Uint8Array>({
        start(controller) {
          state.setStreamController(controller)
          for (const chunk of state.pendingChunks.splice(0, state.pendingChunks.length)) {
            controller.enqueue(chunk)
          }
          const err = state.getPendingError()
          if (err) {
            state.markStreamClosed()
            controller.error(err)
          } else if (state.getPendingEnd()) {
            state.markStreamClosed()
            controller.close()
          }
        },
        cancel() {
          state.markStreamClosed()
          state.onCancel()
        },
      })
  const response = new Response(bodyStream, {
    status: evt.status,
    statusText: evt.statusText,
    headers: respHeaders,
  })
  if (evt.finalUrl) {
    try {
      Object.defineProperty(response, "url", { value: evt.finalUrl, configurable: true })
      const finalHref = new URL(evt.finalUrl).href
      const reqHref = new URL(requestUrl).href
      if (finalHref !== reqHref) {
        Object.defineProperty(response, "redirected", { value: true, configurable: true })
      }
    } catch (err) {
      console.warn("[tauri-fetch] failed to attach finalUrl metadata:", err)
    }
  }
  return response
}

function isRedirectUrlMismatch(requestUrl: string, finalUrl: string): boolean {
  if (!finalUrl) return false
  try {
    const reqParsed = new URL(requestUrl)
    const finalParsed = new URL(finalUrl)
    return finalParsed.origin !== reqParsed.origin || finalParsed.href !== reqParsed.href
  } catch (err) {
    console.warn("[tauri-fetch] failed to parse finalUrl for redirect check:", err)
    return true
  }
}

interface RustSafeHttpStreamSession {
  settledHeader: boolean
  streamClosed: boolean
  streamController: ReadableStreamDefaultController<Uint8Array> | null
  readonly pendingChunks: Uint8Array[]
  pendingEnd: boolean
  pendingError: Error | null
}

function handleRustSafeHttpEvent(params: {
  readonly evt: RustSafeHttpStreamEvent
  readonly session: RustSafeHttpStreamSession
  readonly url: string
  readonly redirectMode: RequestRedirect | undefined
  readonly cancelRemote: (reason: string) => void
  readonly cleanupAbort: () => void
  readonly failRequest: (err: Error) => void
  readonly resolveResponse: (resp: Response) => void
}): void {
  const { evt, session, url, redirectMode, cancelRemote, cleanupAbort, failRequest, resolveResponse } =
    params
  if (evt.event === "headers") {
    if (session.settledHeader) return
    if (redirectMode === "error") {
      const isRedirectStatus = evt.status >= 300 && evt.status < 400 && evt.status !== 304
      if (isRedirectStatus || isRedirectUrlMismatch(url, evt.finalUrl)) {
        cancelRemote("redirect block")
        failRequest(
          new Error(`[SEC-02] Redirect blocked by redirect='error' policy (HTTP ${evt.status}).`),
        )
        return
      }
    }
    session.settledHeader = true
    resolveResponse(
      buildSafeHttpHeadersResponse(evt, url, {
        pendingChunks: session.pendingChunks,
        getPendingError: () => session.pendingError,
        getPendingEnd: () => session.pendingEnd,
        setStreamController: (c) => {
          session.streamController = c
        },
        markStreamClosed: () => {
          session.streamClosed = true
        },
        onCancel: () => {
          cleanupAbort()
          cancelRemote("stream cancel")
        },
      }),
    )
    return
  }

  if (evt.event === "chunk") {
    if (session.streamClosed) return
    const bytes = base64ToBytes(evt.dataBase64)
    if (session.streamController) session.streamController.enqueue(bytes)
    else session.pendingChunks.push(bytes)
    return
  }

  if (evt.event === "end") {
    cleanupAbort()
    if (session.streamClosed) return
    session.streamClosed = true
    if (session.streamController) {
      try {
        session.streamController.close()
      } catch (closeErr) {
        console.warn("[tauri-fetch] streamController.close ignored on already-closed stream:", closeErr)
      }
    } else {
      session.pendingEnd = true
    }
    return
  }

  if (evt.event === "error") {
    failRequest(new Error(evt.message || "network error"))
  }
}

export function createRustSafeHttpFetch(): SafeHttpFetchFn {
  return async (input: RequestInfo | URL, init?: SafeHttpRequestInit): Promise<Response> => {
    assertSafeUrl(input as string | URL | Request)
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    if (signal?.aborted) {
      throw createAbortError()
    }

    const { Channel } = await import("@tauri-apps/api/core")
    const { invokeTyped } = await import("@/lib/tauri-ipc-contracts.generated")
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : undefined)
    const rawHeaders = collectRequestHeaders(input, init)
    const { headers, vaultAuth } = extractSafeHttpVaultAuthFromHeaders(rawHeaders, init?.vaultAuth)
    const bodyBase64 = await encodeRequestBodyBase64(input, init)
    const connectTimeoutMs = resolveSafeHttpConnectTimeoutMs(init)
    const requestId = `safe-http-${Date.now()}-${++rustSafeHttpSeq}`

    return await new Promise<Response>((resolveResponse, rejectResponse) => {
      const session: RustSafeHttpStreamSession = {
        settledHeader: false,
        streamClosed: false,
        streamController: null,
        pendingChunks: [],
        pendingEnd: false,
        pendingError: null,
      }

      const cancelRemote = (reason: string): void => {
        void invokeTyped("safe_http_cancel", { requestId }).catch((cancelErr) => {
          console.warn(`[tauri-fetch] safe_http_cancel failed on ${reason}:`, cancelErr)
          return false
        })
      }

      const cleanupAbort = (): void => {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort)
        }
      }

      const failRequest = (err: Error): void => {
        cleanupAbort()
        if (!session.settledHeader) {
          session.settledHeader = true
          rejectResponse(err)
          return
        }
        if (session.streamClosed) return
        session.streamClosed = true
        if (session.streamController) {
          try {
            session.streamController.error(err)
          } catch (streamErr) {
            console.warn("[tauri-fetch] streamController.error ignored on already-closed stream:", streamErr)
          }
        } else {
          session.pendingError = err
        }
      }

      const onAbort = signal
        ? () => {
            cancelRemote("abort")
            failRequest(createAbortError())
          }
        : undefined
      if (signal && onAbort) {
        signal.addEventListener("abort", onAbort, { once: true })
      }

      const channel = new Channel<RustSafeHttpStreamEvent>()
      channel.onmessage = (evt) => {
        handleRustSafeHttpEvent({
          evt,
          session,
          url,
          redirectMode,
          cancelRemote,
          cleanupAbort,
          failRequest,
          resolveResponse,
        })
      }

      void invokeTyped("safe_http_fetch", {
        req: {
          requestId,
          url,
          method,
          headers,
          ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
          ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
          ...(vaultAuth !== undefined ? { vaultAuth } : {}),
          ...(redirectMode !== undefined ? { redirect: redirectMode } : {}),
        },
        onEvent: channel,
      }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        if (/AbortError/i.test(msg)) {
          console.warn("[tauri-fetch] safe_http_fetch aborted:", msg)
          failRequest(createAbortError(msg))
        } else {
          console.warn("[tauri-fetch] safe_http_fetch failed:", msg)
          failRequest(err instanceof Error ? err : new Error(msg))
        }
      })
    })
  }
}

// ---------------------------------------------------------------------------
// SEC-02 (ISS-20260724-006): URL validation guard for outbound HTTP requests.
// Prevents SSRF / local-network probing by rejecting:
//   - non-HTTP(S) protocols (file://, ftp://, etc.)
//   - public plain-HTTP (http://) traffic; http:// is allowed only for
//     explicit local endpoints (LL-1): loopback, RFC 1918 private networks
//     and mDNS *.local hosts used by Ollama / LM Studio / cursor-cli proxy
//   - private / link-local / reserved addresses over https://
// The Rust `safe_http_fetch` DNS-pinned SSRF guard enforces the same egress
// policy natively (`tauri-plugin-http` is intentionally removed from
// `src-tauri/capabilities/default.json`); this runtime guard is the frontend
// pre-check boundary.
// ---------------------------------------------------------------------------

const CLOUD_METADATA_HOST_PATTERNS = [
  /^(?:.*\.)?metadata\.local$/i,
  /^metadata\.google\.internal$/i,
  /^metadata\.goog$/i,
  /^metadata\.azure\.com$/i,
  /^metadata\.tencentyun\.com$/i,
  /^instance-data(?:\.ec2\.internal)?$/i,
]

const RESERVED_DOMAIN_PATTERNS = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.localdomain$/i,
  /\.internal$/i,
  ...CLOUD_METADATA_HOST_PATTERNS,
]

function parseIpv4Part(token: string): number | null {
  if (!token) return null
  let radix = 10
  if (/^0x[0-9a-f]+$/i.test(token)) {
    radix = 16
  } else if (/^0[0-7]+$/.test(token)) {
    radix = 8
  } else if (!/^(?:0|[1-9][0-9]*)$/.test(token)) {
    return null
  }
  const value = Number.parseInt(token, radix)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * 解析标准点分四段与非规范单整数/短段/八进制/十六进制 IPv4，返回 4 字节数组；
 * 若非数字型 IPv4 主机名则返回 null（交由 IPv6 / 域名分支判定）。
 */
function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split(".")
  if (parts.length < 1 || parts.length > 4) return null
  const values: number[] = []
  for (const part of parts) {
    const parsed = parseIpv4Part(part)
    if (parsed === null) return null
    values.push(parsed)
  }

  const last = values[values.length - 1]!
  if (values.length === 1) {
    if (last > 0xffff_ffff) return null
    return [(last >>> 24) & 0xff, (last >>> 16) & 0xff, (last >>> 8) & 0xff, last & 0xff]
  }
  for (let i = 0; i < values.length - 1; i += 1) {
    if (values[i]! > 0xff) return null
  }
  if (values.length === 2) {
    if (last > 0xff_ffff) return null
    return [values[0]!, (last >>> 16) & 0xff, (last >>> 8) & 0xff, last & 0xff]
  }
  if (values.length === 3) {
    if (last > 0xffff) return null
    return [values[0]!, values[1]!, (last >>> 8) & 0xff, last & 0xff]
  }
  if (last > 0xff) return null
  return [values[0]!, values[1]!, values[2]!, last]
}

/** 与 Rust `commands::web_fetch::is_blocked_v4` 保持 1:1 语义一致。 */
function isBlockedIpv4(octets: [number, number, number, number]): boolean {
  const [o0, o1, o2] = octets
  return (
    // 0.0.0.0/8 ("this network")
    o0 === 0 ||
    // 10.0.0.0/8 RFC 1918
    o0 === 10 ||
    // 100.64.0.0/10 CGNAT
    (o0 === 100 && (o1 & 0b1100_0000) === 64) ||
    // 127.0.0.0/8 Loopback
    o0 === 127 ||
    // 169.254.0.0/16 Link-Local / Cloud Metadata
    (o0 === 169 && o1 === 254) ||
    // 172.16.0.0/12 RFC 1918
    (o0 === 172 && o1 >= 16 && o1 <= 31) ||
    // 192.0.0.0/24 IETF Protocol Assignments
    (o0 === 192 && o1 === 0 && o2 === 0) ||
    // 192.0.2.0/24 TEST-NET-1 Documentation
    (o0 === 192 && o1 === 0 && o2 === 2) ||
    // 192.168.0.0/16 RFC 1918
    (o0 === 192 && o1 === 168) ||
    // 198.18.0.0/15 Benchmarking
    (o0 === 198 && (o1 === 18 || o1 === 19)) ||
    // 198.51.100.0/24 TEST-NET-2 Documentation
    (o0 === 198 && o1 === 51 && o2 === 100) ||
    // 203.0.113.0/24 TEST-NET-3 Documentation
    (o0 === 203 && o1 === 0 && o2 === 113) ||
    // 224.0.0.0/4 Multicast + 240.0.0.0/4 Reserved + 255.255.255.255 Broadcast
    o0 >= 224
  )
}

function parseDottedDecimalIpv4(token: string): [number, number, number, number] | null {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(token)) return null
  const octets = token.split(".").map((n) => Number.parseInt(n, 10))
  if (octets.some((n) => !Number.isSafeInteger(n) || n < 0 || n > 255)) return null
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function parseHextets(part: string, allowIpv4: boolean): number[] | null {
  if (!part) return []
  const chunks = part.split(":")
  const hextets: number[] = []
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!
    if (!chunk) return null
    if (chunk.includes(".")) {
      if (!allowIpv4 || i !== chunks.length - 1) return null
      const v4 = parseDottedDecimalIpv4(chunk)
      if (!v4) return null
      hextets.push(((v4[0] << 8) | v4[1]) & 0xffff, ((v4[2] << 8) | v4[3]) & 0xffff)
    } else if (/^[0-9a-f]{1,4}$/i.test(chunk)) {
      hextets.push(Number.parseInt(chunk, 16))
    } else {
      return null
    }
  }
  return hextets
}

function parseIpv6Segments(rawHost: string): number[] | null {
  const withoutBrackets =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost
  const zoneIdx = withoutBrackets.indexOf("%")
  const addr = zoneIdx >= 0 ? withoutBrackets.slice(0, zoneIdx) : withoutBrackets
  if (!addr.includes(":")) return null

  const compressionIdx = addr.indexOf("::")
  if (compressionIdx >= 0) {
    if (addr.indexOf("::", compressionIdx + 2) >= 0) return null
    const left = parseHextets(addr.slice(0, compressionIdx), false)
    const right = parseHextets(addr.slice(compressionIdx + 2), true)
    if (!left || !right) return null
    const zeros = 8 - (left.length + right.length)
    if (zeros < 1) return null
    return [...left, ...new Array<number>(zeros).fill(0), ...right]
  }

  const segments = parseHextets(addr, true)
  return segments && segments.length === 8 ? segments : null
}

function matchesHextetPrefix(segments: readonly number[], prefix: readonly number[]): boolean {
  return prefix.every((val, idx) => segments[idx] === val)
}

const BLOCKED_IPV6_EXACT_PREFIXES: ReadonlyArray<readonly number[]> = [
  [0, 0, 0, 0, 0, 0, 0, 1], // ::1 loopback
  [0, 0, 0, 0, 0, 0, 0, 0], // :: unspecified
  [0, 0, 0, 0, 0, 0xffff], // ::ffff:0:0/96 IPv4-mapped
  [0, 0, 0, 0, 0, 0], // ::/96 IPv4-compatible
  [0, 0, 0, 0, 0xffff, 0], // ::ffff:0:0:0/96 IPv4-translated / SIIT (RFC 2765)
  [0x2001, 0x0db8], // 2001:db8::/32 Documentation
  [0x0064, 0xff9b, 0, 0, 0, 0], // 64:ff9b::/96 NAT64 well-known (RFC 6052)
  [0x0064, 0xff9b, 0x0001], // 64:ff9b:1::/48 NAT64 local-use (RFC 8215)
  [0x2002], // 2002::/16 6to4 (RFC 3056)
  [0x2001, 0x0000], // 2001:0000::/32 Teredo (RFC 4380)
  [0x0100, 0, 0, 0], // 100::/64 Discard-only (RFC 6666)
]

const BLOCKED_IPV6_FIRST_HEXTET_MASKS: ReadonlyArray<readonly [number, number]> = [
  [0xff00, 0xff00], // ff00::/8 Multicast
  [0xfe00, 0xfc00], // fc00::/7 Unique Local (ULA)
  [0xffc0, 0xfe80], // fe80::/10 Link-Local Unicast
  [0xffc0, 0xfec0], // fec0::/10 Deprecated Site-Local
]

/** 与 Rust `commands::web_fetch::is_blocked_v6` 保持 1:1 语义一致。 */
function isBlockedIpv6(segments: number[]): boolean {
  const s0 = segments[0] ?? 0
  if (BLOCKED_IPV6_FIRST_HEXTET_MASKS.some(([mask, target]) => (s0 & mask) === target)) {
    return true
  }
  return BLOCKED_IPV6_EXACT_PREFIXES.some((prefix) => matchesHextetPrefix(segments, prefix))
}

export function isPrivateOrReservedHostname(hostname: string): boolean {
  const normalized = hostname.trim().replace(/\.+$/, "")
  if (!normalized) return true

  if (RESERVED_DOMAIN_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return true
  }

  if (normalized.startsWith("[") || normalized.includes(":")) {
    const v6 = parseIpv6Segments(normalized)
    // 无法解析的方括号/冒号主机名按 fail-closed 拦截
    return v6 === null ? true : isBlockedIpv6(v6)
  }

  const v4 = parseIpv4Octets(normalized)
  if (v4 !== null) {
    return isBlockedIpv4(v4)
  }

  return false
}

/**
 * Loopback + RFC 1918 + mDNS hosts that may be used as explicit local
 * plain-http endpoints (LL-1). Public http:// must stay blocked.
 *
 * LL-1 工程取舍说明：Ollama、LM Studio 及局域网自建网关普遍未配置 TLS 证书，
 * 故前端 `assertSafeUrl` 与 Rust `safe_http_fetch` 对环回及 RFC1918 / `*.local`
 * 保留显式本地明文 HTTP 放行；同时重定向守卫严禁从公网 `https://` Origin 借由
 * 3xx 跳转至任何内网/环回 HTTP 地址，并继续封锁一切 `https://` 私网/链路本地/云元数据端点。
 */
const STRICT_LOOPBACK_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/,
  /^\[::1\]$/,
]

const LOCAL_LAN_IP_PATTERNS = [
  /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/,
  /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/,
  /^192\.168\.\d{1,3}\.\d{1,3}$/,
]

function isCloudMetadataHostname(normalizedHost: string): boolean {
  return CLOUD_METADATA_HOST_PATTERNS.some((pattern) => pattern.test(normalizedHost))
}

function isStrictLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().replace(/\.+$/, "").toLowerCase()
  return STRICT_LOOPBACK_HOST_PATTERNS.some((pattern) => pattern.test(normalized))
}

function isLocalHttpHostname(hostname: string): boolean {
  const normalized = hostname.trim().replace(/\.+$/, "").toLowerCase()
  if (!normalized || isCloudMetadataHostname(normalized)) {
    return false
  }
  if (isStrictLoopbackHostname(normalized)) {
    return true
  }
  if (normalized.endsWith(".local")) {
    const prefix = normalized.slice(0, -".local".length)
    return (
      prefix.length > 0 &&
      !prefix.startsWith(".") &&
      !prefix.endsWith(".") &&
      prefix !== "metadata" &&
      !prefix.endsWith(".metadata")
    )
  }
  return LOCAL_LAN_IP_PATTERNS.some((pattern) => pattern.test(normalized))
}

function assertBrowserAirGapAllowed(url: URL): void {
  if (!browserAirGapMode) return
  if (isStrictLoopbackHostname(url.hostname)) return
  throw new Error(
    `[SEC-02][AIR-GAP] Blocked outbound request to ${url.protocol}//${url.host} while Air-Gap mode is enabled.`,
  )
}

/**
 * Legacy test escape hatch (vitest integration helpers).
 *
 * @deprecated Since LL-1 local http endpoints (loopback / RFC 1918 / *.local)
 * pass unconditionally, so this toggle no longer changes guard behavior. It is
 * retained as a no-op so existing suites (e.g. j06-j09-real-transport.spec.ts)
 * keep importing it without edits.
 */
export function setAllowHttpLoopbackForTests(_enabled: boolean): void {
  void _enabled
}

/**
 * Validate an outbound URL before allowing the fetch to proceed.
 * Throws a descriptive Error if the URL is unsafe.
 */
export function assertSafeUrl(raw: string | URL | Request): void {
  let url: URL
  try {
    url = new URL(typeof raw === "string" ? raw : raw instanceof URL ? raw.href : raw.url)
  } catch {
    throw new Error(`[SEC-02] Invalid URL: ${String(raw).slice(0, 120)}`)
  }

  const hostname = url.hostname

  if (url.username || url.password) {
    throw new Error(
      `[SEC-02] Blocked URL with embedded credentials (userinfo): ${url.protocol}//${url.host}.`,
    )
  }

  // LL-1: explicit local endpoints may use plain http:// (Ollama, LM Studio,
  // cursor-cli proxy, LAN gateways). Public http:// remains blocked below.
  if (url.protocol === "http:" && isLocalHttpHostname(hostname)) {
    return
  }

  // Everything else must be HTTPS (rejects public http://, file://, ftp://, …)
  if (url.protocol !== "https:") {
    throw new Error(
      `[SEC-02] Blocked non-HTTPS request to ${url.protocol}//${url.host}. `
      + "Only https: is allowed (http: is permitted only for loopback/private-network endpoints).",
    )
  }

  // Reject private / loopback / link-local / metadata addresses
  if (isPrivateOrReservedHostname(hostname)) {
    throw new Error(
      `[SEC-02] Blocked request to private/reserved address: ${hostname}. SSRF prevention.`,
    )
  }
}

const MAX_REDIRECT_HOPS = 5
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])
/** 跨源 3xx 重定向时必须剥离的凭据头（防跨站令牌/会话泄露，ADR-005 DEC-R4 回流） */
const CROSS_ORIGIN_STRIPPED_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "x-auth-token",
] as const

function isLocalHttpUrl(url: URL): boolean {
  return url.protocol === "http:" && isLocalHttpHostname(url.hostname)
}

function resolveParsedUrl(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input
  const raw = typeof input === "string" ? input : input.url
  return new URL(raw)
}

function buildNextRedirectInit(
  status: number,
  currentInput: RequestInfo | URL,
  currentInit: RequestInit | undefined,
  isCrossOrigin: boolean,
): RequestInit | undefined {
  const prevMethod = (
    currentInit?.method ??
    (currentInput instanceof Request ? currentInput.method : "GET")
  ).toUpperCase()
  const shouldDowngradeToGet =
    status === 303 || ((status === 301 || status === 302) && prevMethod === "POST")

  const sourceHeaders =
    currentInit?.headers ??
    (currentInput instanceof Request ? currentInput.headers : undefined)
  let cleanedHeaders: Headers | undefined
  if (sourceHeaders) {
    const candidate = new Headers(sourceHeaders)
    let hasAnyHeader = false
    candidate.forEach(() => {
      hasAnyHeader = true
    })
    if (hasAnyHeader) {
      if (isCrossOrigin) {
        for (const headerName of CROSS_ORIGIN_STRIPPED_HEADERS) {
          candidate.delete(headerName)
        }
      }
      if (shouldDowngradeToGet) {
        candidate.delete("content-type")
        candidate.delete("content-length")
      }
      cleanedHeaders = candidate
    }
  }

  if (!shouldDowngradeToGet) {
    if (currentInit) {
      const nextInit: RequestInit = { ...currentInit, method: prevMethod }
      if (cleanedHeaders) nextInit.headers = cleanedHeaders
      return nextInit
    }
    if (currentInput instanceof Request) {
      return cleanedHeaders
        ? { method: prevMethod, headers: cleanedHeaders }
        : { method: prevMethod }
    }
    return undefined
  }

  const nextInit: RequestInit = { ...(currentInit ?? {}), method: "GET" }
  delete nextInit.body
  if (cleanedHeaders) {
    nextInit.headers = cleanedHeaders
  }
  return nextInit
}

async function fetchWithSafeRedirects(
  innerFetch: typeof globalThis.fetch,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  disablePluginRedirects: boolean,
): Promise<Response> {
  let currentInput: RequestInfo | URL = input
  let currentInit: RequestInit | undefined = init
  let currentUrl = resolveParsedUrl(input)
  const rejectRedirects =
    (init?.redirect ?? (input instanceof Request ? input.redirect : undefined)) === "error"

  for (let hop = 0; ; hop += 1) {
    const hopInit = disablePluginRedirects
      ? ({ ...(currentInit ?? {}), maxRedirections: 0 } as RequestInit)
      : ({ ...(currentInit ?? {}), redirect: "manual" } as RequestInit)
    const res = await innerFetch(currentInput, hopInit)
    if (res.type === "opaqueredirect") {
      throw new Error(
        "[SEC-02] Blocked opaque redirect response from fetch(redirect='manual'): target Location cannot be verified against SSRF policy.",
      )
    }
    const isRedirect3xx = res.status >= 300 && res.status < 400 && res.status !== 304
    if (rejectRedirects && (isRedirect3xx || res.redirected || isRedirectUrlMismatch(currentUrl.href, res.url))) {
      throw new Error(
        `[SEC-02] Redirect blocked by redirect='error' policy (HTTP ${res.status}).`,
      )
    }
    if (!REDIRECT_STATUS_CODES.has(res.status)) {
      return res
    }
    const location = res.headers?.get("location")
    if (!location) {
      return res
    }
    if (hop >= MAX_REDIRECT_HOPS) {
      throw new Error(`[SEC-02] Too many redirects (max ${MAX_REDIRECT_HOPS}).`)
    }

    let nextUrl: URL
    try {
      nextUrl = new URL(location, currentUrl.href)
    } catch {
      throw new Error(`[SEC-02] Invalid redirect Location: ${location.slice(0, 120)}`)
    }
    assertSafeUrl(nextUrl)
    assertBrowserAirGapAllowed(nextUrl)
    if (!isLocalHttpUrl(currentUrl) && isLocalHttpHostname(nextUrl.hostname)) {
      throw new Error(
        `[SEC-02] Blocked redirect from public origin to local/private address: ${nextUrl.hostname}. SSRF prevention.`,
      )
    }

    const isCrossOrigin = nextUrl.origin !== currentUrl.origin
    currentInit = buildNextRedirectInit(res.status, currentInput, currentInit, isCrossOrigin)
    currentInput = nextUrl.href
    currentUrl = nextUrl
  }
}

function stripVaultAuthInit(init?: SafeHttpRequestInit): RequestInit | undefined {
  if (!init || (!("vaultAuth" in init) && !("connectTimeoutMs" in init) && !("connectTimeout" in init))) {
    return init
  }
  const rest: SafeHttpRequestInit = { ...init }
  delete rest.vaultAuth
  delete rest.connectTimeoutMs
  delete rest.connectTimeout
  return rest
}

/**
 * Wrap a fetch implementation with the SEC-02 URL validation & safe redirect guard.
 * Every outbound hop is checked before being forwarded.
 */
export function withUrlGuard(
  innerFetch: typeof globalThis.fetch,
  disablePluginRedirects = false,
): SafeHttpFetchFn {
  return (input: RequestInfo | URL, init?: SafeHttpRequestInit) => {
    assertSafeUrl(input as string | URL | Request)
    assertBrowserAirGapAllowed(resolveParsedUrl(input))
    return fetchWithSafeRedirects(innerFetch, input, stripVaultAuthInit(init), disablePluginRedirects)
  }
}

/**
 * Obtain a `fetch` function that routes through the Rust `safe_http_fetch`
 * IPC client when available, falling back to the guarded native fetch.
 *
 * The resolved wrapper promise is cached across repeated calls.
 *
 * All outbound requests are guarded by SEC-02 URL validation
 * (public traffic HTTPS-only + private address rejection; explicit local
 * loopback/RFC 1918 http endpoints allowed per LL-1) to prevent SSRF.
 *
 * @example
 *   const httpFetch = await getHttpFetch()
 *   const res = await httpFetch(url, opts)
 */
export function getHttpFetch(): Promise<SafeHttpFetchFn> {
  if (!cachedFetchPromise) {
    if (isNodeRuntime || !hasTauriBridge()) {
      cachedFetchPromise = Promise.resolve(
        withUrlGuard((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init), false),
      )
    } else if (hasRustSafeHttpBridge()) {
      cachedFetchPromise = Promise.resolve(createRustSafeHttpFetch())
    } else {
      cachedFetchPromise = Promise.resolve(
        withUrlGuard((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init), false),
      )
    }
  }
  return cachedFetchPromise
}

/**
 * Dynamically load the DNS-pinned Rust safe HTTP client wrapped with SSRF/redirect guards.
 * All Tauri desktop outbound HTTP flows exclusively through Rust `safe_http_fetch`
 * (tauri-plugin-http has been removed to eliminate IPC bypasses). Always leaves
 * `cachedFetchPromise` untouched so callers with custom fallback or epoch guards preserve
 * exact propagation semantics.
 */
export async function getTauriPluginFetch(): Promise<SafeHttpFetchFn> {
  if (hasRustSafeHttpBridge()) {
    return createRustSafeHttpFetch()
  }
  const browserFetch = getGuardedBrowserFetch()
  if (browserFetch) {
    return browserFetch
  }
  throw new Error("[SEC-02] Rust safe_http_fetch IPC bridge is unavailable")
}

/** Obtain a dynamically-bound guarded browser fetch (manual redirects, no SSRF bypass). */
export function getGuardedBrowserFetch(): SafeHttpFetchFn | undefined {
  if (typeof globalThis.fetch !== "function") return undefined
  return withUrlGuard((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init), false)
}

/**
 * Synchronize offline/air-gap mode to the Rust `safe_http` physical transport gate.
 * In non-Tauri environments (Web / Vitest), updates the browser fallback air-gap guard
 * and returns the effective state.
 */
export async function setRustAirGapMode(enabled: boolean): Promise<boolean> {
  const next = Boolean(enabled)
  if (!hasRustSafeHttpBridge()) {
    browserAirGapMode = next
    return browserAirGapMode
  }
  const { invokeTyped } = await import("@/lib/tauri-ipc-contracts.generated")
  const confirmed = Boolean(await invokeTyped("set_air_gap_mode", { enabled: next }))
  browserAirGapMode = confirmed
  return confirmed
}

/**
 * Query whether the Rust `safe_http` physical air-gap gate (or browser fallback gate) is active.
 */
export async function getRustAirGapMode(): Promise<boolean> {
  if (!hasRustSafeHttpBridge()) {
    return browserAirGapMode
  }
  const { invokeTyped } = await import("@/lib/tauri-ipc-contracts.generated")
  const confirmed = Boolean(await invokeTyped("get_air_gap_mode"))
  browserAirGapMode = confirmed
  return confirmed
}

/** Clear the cached fetch promise and browser air-gap test state (test helper). */
export function resetHttpFetchForTests(): void {
  cachedFetchPromise = null
  browserAirGapMode = false
}

/**
 * Detect opaque network-level failures across Tauri's webview backends.
 *
 * Each platform reports the same failure class differently:
 *   - macOS/iOS (WebKit):      `Error`  with message "Load failed"
 *   - Windows (Edge WebView2): `TypeError` with message "Failed to fetch"
 *   - Linux (WebKitGTK):       `Error`  with message "Load failed"
 *
 * All of them collapse DNS/TLS/connection-refused/CORS-preflight into
 * a single opaque error. AbortErrors are explicitly excluded.
 */
const FETCH_NETWORK_TYPE_ERROR_RE =
  /failed to fetch|networkerror|network request failed|load failed|fetch failed|internet disconnected|network error|connection refused|econnrefused|econnreset|etimedout/i

export function isFetchNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (err.name === "AbortError") return false
  const message = err.message ?? ""
  // DEF-051: 仅将真正的网络层 TypeError 判为可重试断网，绝不把任意程序员 TypeError（如 undefined 属性读取 / Invalid URL）误判为网络错误。
  if (err.name === "TypeError") {
    return FETCH_NETWORK_TYPE_ERROR_RE.test(message)
  }
  // WebKit (macOS / Linux GTK)
  if (message === "Load failed") return true
  // Chromium mid-stream drop
  if (message === "Failed to fetch") return true
  // Rust safe_http_fetch / reqwest send-stage failure
  if (/error sending request for url/i.test(message)) return true
  if (/network error/i.test(message)) return true
  return false
}
