/**
 * P1-2 用户授权脱敏诊断包构建器（Fail-Closed）。
 *
 * 硬安全边界：
 * 1. 显式授权强制门禁：必须显式传入 `userAuthorized === true`，否则立即抛错拒绝。
 * 2. 凭据与 PII 彻底脱敏：遮蔽各类 API Key（`sk-*`、`AIza*`、`ghp_*`、`Bearer *`、
 *    `x-api-key`、`token=`）、Authorization 请求头及系统用户家目录路径（`<USER_HOME>`）。
 * 3. 正文与隐私零泄露：严格剔除章节正文、草稿全文、用户提示词与模型原始文本，
 *    仅保留元数据、健康摘要、可选耗时指标与确定性 SHA-256 摘要，且不触碰磁盘。
 */

import type { PipelineTimingSummary } from "../pipeline/pipeline-concurrency"

export const NOVEL_DIAGNOSTIC_BUNDLE_SCHEMA = "niko-buddy/novel-diagnostic-bundle@1" as const

export class DiagnosticBundleAuthorizationError extends Error {
  readonly code = "USER_AUTHORIZATION_REQUIRED"

  constructor(message = "构建或导出诊断包必须经过用户显式授权 (userAuthorized === true)") {
    super(message)
    this.name = "DiagnosticBundleAuthorizationError"
  }
}

const EXCLUDED_PROSE_CATEGORIES = [
  "raw_chapter_prose",
  "draft_body_content",
  "user_prompts_and_messages",
  "api_keys_and_tokens",
  "os_user_home_paths",
]

const SECRET_KEY_RE =
  /^(?:.*(?:api[-_]?key|apikey|token|secret|password|passwd|credential|authorization|cookie|private[-_]?key).*|x-api-key)$/i

const PROSE_KEY_RE =
  /^(?:content|finalContent|draftContent|rawProse|rawChapterProse|chapterProse|chapterText|novelText|manuscript|prose|body|chapterBody|draftBody|taskBrief|userRequest|prompt|messages|outline|soulDoc|previousChapterEnding|recentSummaries|excerpt|sceneText|chapters|drafts)$/i

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

/**
 * 纯 TS 同步 SHA-256（FIPS 180-4），确保浏览器与 Node 环境行为逐字节一致。
 */
export function computeSha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  const h = new Uint32Array(SHA256_INIT)
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, hh] = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!]
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (hh + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      hh = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h[0] = (h[0]! + a) >>> 0
    h[1] = (h[1]! + b) >>> 0
    h[2] = (h[2]! + c) >>> 0
    h[3] = (h[3]! + d) >>> 0
    h[4] = (h[4]! + e) >>> 0
    h[5] = (h[5]! + f) >>> 0
    h[6] = (h[6]! + g) >>> 0
    h[7] = (h[7]! + hh) >>> 0
  }

  let hex = ""
  for (let i = 0; i < 8; i++) hex += h[i]!.toString(16).padStart(8, "0")
  return hex
}

function stableCanonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map((item) => stableCanonicalJson(item)).join(",")}]`
  const rec = value as Record<string, unknown>
  const entries = Object.keys(rec)
    .sort()
    .filter((k) => rec[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableCanonicalJson(rec[k])}`)
  return `{${entries.join(",")}}`
}

/**
 * 对单个字符串执行全量凭据与用户路径脱敏，并返回脱敏结果及命中的敏感模式次数。
 */
export function redactDiagnosticString(input: string): { value: string; redactions: number } {
  let out = input
  let redactions = 0
  const apply = (re: RegExp, replacer: string | ((...args: string[]) => string)) => {
    out = out.replace(re, (...args: string[]) => {
      redactions += 1
      return typeof replacer === "function" ? replacer(...args) : replacer
    })
  }

  // Authorization / Bearer 凭据（兼容单双引号键值对、Bearer 与 Basic/Digest 等方案）
  apply(
    /(["']?)\b(authorization)\1(\s*[:=]\s*)(["'])\s*Bearer\s+(?!\[REDACTED\])(?:\\.|(?!\4)[^\\\r\n])+\4/gi,
    (_m, qKey, k, sep, qVal) => `${qKey}${k}${qKey}${sep}${qVal}Bearer [REDACTED]${qVal}`,
  )
  apply(
    /(["']?)\b(authorization)\1(\s*[:=]\s*)Bearer\s+(?!\[REDACTED\])[^\s"'`,;\]]+/gi,
    (_m, qKey, k, sep) => `${qKey}${k}${qKey}${sep}Bearer [REDACTED]`,
  )
  apply(
    /(["']?)\b(authorization)\1(\s*[:=]\s*)(["'])(?!\s*Bearer\b)(?!\s*\[REDACTED\]\s*\4)(?:\\.|(?!\4)[^\\\r\n])+\4/gi,
    (_m, qKey, k, sep, qVal) => `${qKey}${k}${qKey}${sep}${qVal}[REDACTED]${qVal}`,
  )
  apply(
    /(["']?)\b(authorization)\1(\s*[:=]\s*)(?!Bearer\b)(?!\[REDACTED\])(?!["'])(?:(?:Basic|Digest|Token|Signature)\s+)?[^\s"'`,;\]]+/gi,
    (_m, qKey, k, sep) => `${qKey}${k}${qKey}${sep}[REDACTED]`,
  )
  apply(/\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/-]{4,}=*/gi, "Bearer [REDACTED]")

  // 常见键值对凭据与 HTTP header（兼容带引号 JSON/KV、转义引号 JSON 及未加引号形式）
  apply(
    /\\(["'])\b(authorization|x-api-key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|api[-_]?key|apikey|client[-_]?secret|private[-_]?key|secret[-_]?key|token|secret|password|passwd|credential)\\\1(\s*[:=]\s*)\\(["'])(?!\[REDACTED\]\\\4)(?:(?!\\\4)[^\r\n])+\\\4/gi,
    (_m, qKey, k, sep, qVal) => `\\${qKey}${k}\\${qKey}${sep}\\${qVal}[REDACTED]\\${qVal}`,
  )
  apply(
    /(["']?)\b(x-api-key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|api[-_]?key|apikey|client[-_]?secret|private[-_]?key|secret[-_]?key|token|secret|password|passwd|credential)\1(\s*[:=]\s*)(["'])(?!\[REDACTED\]\4)(?:\\.|(?!\4)[^\\\r\n])+\4/gi,
    (_m, qKey, k, sep, qVal) => `${qKey}${k}${qKey}${sep}${qVal}[REDACTED]${qVal}`,
  )
  apply(
    /(["']?)\b(x-api-key)\1\s*[:=]\s*(?!\[REDACTED\])(?!["'])[^\s"'`,;&\]]+/gi,
    (_m, qKey, k) => `${qKey}${k}${qKey}=[REDACTED]`,
  )
  apply(
    /(["']?)\b(access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|api[-_]?key|apikey|client[-_]?secret|private[-_]?key|secret[-_]?key|token|secret|password|passwd|credential)\1(\s*[:=]\s*)(?!\[REDACTED\])(?!["'])[^\s"'`,;&\]]+/gi,
    (_m, qKey, k, sep) => `${qKey}${k}${qKey}${sep}[REDACTED]`,
  )

  // 已知云/代码/模型平台前缀密钥（sk-*, AIza*, ghp_*, gho_*, github_pat_*, eyJ* JWT）
  apply(/\bsk-[A-Za-z0-9_-]{6,}\b/g, "[REDACTED_KEY]")
  apply(/\bAIza[0-9A-Za-z_-]{10,}\b/g, "[REDACTED_KEY]")
  apply(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, "[REDACTED_KEY]")
  apply(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, "[REDACTED_KEY]")
  apply(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?\b/g, "[REDACTED_JWT]")

  // OS 用户家目录脱敏：支持含空格用户名，在 / \ 换行或闭合引号前截断
  const userSegSpaced = String.raw`[^\s\\\/\r\n"'\x60:;,()[\]{}<>|*?]+(?: +[^\s\\\/\r\n"'\x60:;,()[\]{}<>|*?]+)*`
  const userSegExact = String.raw`[^\r\n\\\/"'\x60:;,()[\]{}<>|*?]+`
  apply(new RegExp(String.raw`[A-Za-z]:\\{1,2}Users\\{1,2}${userSegSpaced}(?=[\\/])`, "gi"), "<USER_HOME>")
  apply(new RegExp(String.raw`[A-Za-z]:\/Users\/${userSegSpaced}(?=\/)`, "gi"), "<USER_HOME>")
  apply(new RegExp(String.raw`\/(?:Users|home)\/${userSegSpaced}(?=\/)`, "g"), "<USER_HOME>")
  apply(
    new RegExp(String.raw`(["'])(?:[A-Za-z]:\\{1,2}Users\\{1,2}${userSegExact}|[A-Za-z]:\/Users\/${userSegExact})\1`, "gi"),
    (_m, q) => `${q}<USER_HOME>${q}`,
  )
  apply(new RegExp(String.raw`(["'])\/(?:Users|home)\/${userSegExact}\1`, "g"), (_m, q) => `${q}<USER_HOME>${q}`)
  apply(
    new RegExp(String.raw`^(?:[A-Za-z]:\\{1,2}Users\\{1,2}${userSegExact}|[A-Za-z]:\/Users\/${userSegExact})$`, "gi"),
    "<USER_HOME>",
  )
  apply(new RegExp(String.raw`^\/(?:Users|home)\/${userSegExact}$`, "g"), "<USER_HOME>")
  apply(/[A-Za-z]:\\{1,2}Users\\{1,2}[^\\\s"'`]+/gi, "<USER_HOME>")
  apply(/[A-Za-z]:\/Users\/[^\/\s"'`]+/gi, "<USER_HOME>")
  apply(/\/(?:Users|home)\/[^\/\s"'`]+/g, "<USER_HOME>")

  return { value: out, redactions }
}

function redactRecursive(value: unknown, counter: { count: number }, depth = 0): unknown {
  if (depth > 16) return "[MAX_DEPTH_OMITTED]"
  if (typeof value === "string") {
    const scrubbed = redactDiagnosticString(value)
    counter.count += scrubbed.redactions
    return scrubbed.value
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, counter, depth + 1))
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(key) || PROSE_KEY_RE.test(key)) {
        counter.count += 1
        continue
      }
      out[key] = redactRecursive(val, counter, depth + 1)
    }
    return out
  }
  return String(value)
}

export interface BuildRedactedDiagnosticBundleInput {
  userAuthorized: boolean
  generatedAt?: string
  doctorExtras?: Record<string, unknown>
  startupTimings?: PipelineTimingSummary | null
  configSummary?: Record<string, unknown>
  snapshotSummary?: Record<string, unknown>
}

export interface RedactedDiagnosticBundlePayload {
  doctorExtras?: Record<string, unknown>
  startupTimings?: PipelineTimingSummary | null
  configSummary?: Record<string, unknown>
  snapshotSummary?: Record<string, unknown>
  metadata: {
    payloadSha256: string
    payloadBytes: number
    excludedCategories: string[]
  }
}

export interface RedactedDiagnosticBundle {
  schemaVersion: typeof NOVEL_DIAGNOSTIC_BUNDLE_SCHEMA
  generatedAt: string
  authorizedByUser: true
  redactedFieldsCount: number
  payload: RedactedDiagnosticBundlePayload
}

const ALLOWED_INPUT_KEYS = new Set([
  "userAuthorized",
  "generatedAt",
  "doctorExtras",
  "startupTimings",
  "configSummary",
  "snapshotSummary",
])

/**
 * 构建用户显式授权的脱敏诊断包（纯函数、零磁盘 IO、fail-closed 鉴权）。
 */
export function buildRedactedDiagnosticBundle(
  input: BuildRedactedDiagnosticBundleInput,
): RedactedDiagnosticBundle {
  if (!input || input.userAuthorized !== true) {
    throw new DiagnosticBundleAuthorizationError()
  }

  const counter = { count: 0 }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_INPUT_KEYS.has(key) && (SECRET_KEY_RE.test(key) || PROSE_KEY_RE.test(key))) {
      counter.count += 1
    }
  }

  const corePayload: Omit<RedactedDiagnosticBundlePayload, "metadata"> = {
    ...(input.doctorExtras !== undefined
      ? { doctorExtras: redactRecursive(input.doctorExtras, counter) as Record<string, unknown> }
      : {}),
    ...(input.startupTimings !== undefined
      ? {
          startupTimings: input.startupTimings
            ? (redactRecursive(input.startupTimings, counter) as PipelineTimingSummary)
            : null,
        }
      : {}),
    ...(input.configSummary !== undefined
      ? { configSummary: redactRecursive(input.configSummary, counter) as Record<string, unknown> }
      : {}),
    ...(input.snapshotSummary !== undefined
      ? { snapshotSummary: redactRecursive(input.snapshotSummary, counter) as Record<string, unknown> }
      : {}),
  }

  const canonical = stableCanonicalJson(corePayload)
  const payloadBytes = new TextEncoder().encode(canonical).byteLength
  const payloadSha256 = computeSha256HexSync(canonical)

  return {
    schemaVersion: NOVEL_DIAGNOSTIC_BUNDLE_SCHEMA,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    authorizedByUser: true,
    redactedFieldsCount: counter.count,
    payload: {
      ...corePayload,
      metadata: {
        payloadSha256,
        payloadBytes,
        excludedCategories: [...EXCLUDED_PROSE_CATEGORIES],
      },
    },
  }
}
