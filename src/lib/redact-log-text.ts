// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 零依赖叶子日志脱敏模块（STD-002 / AUD-P01 / CWE-532）。
 *
 * 专供 `@/lib/utils` 与 `@/lib/mcp/state-bridge-bootstrap` 共享 8 步幂等脱敏管线，
 * 严禁引入任何静态或动态依赖，确保冷启动引导路径不拉起 `clsx`、`tailwind-merge`
 * 或 `@tauri-apps/*` 等重模块。
 */

const REDACTED_PLACEHOLDER_RE = /^(?:\[REDACTED\]|\*{3})$/
const AUTH_SCHEME_PREFIX_RE = /^([ \t]*(?:Bearer|Basic|Digest|Token|ApiKey)[ \t]+)(.+)$/i

/** 对单个请求头值执行脱敏，保留合法鉴权方案前缀与既有占位符。 */
function redactHeaderValue(rawValue: string, allowScheme: boolean): string {
  const trimmed = rawValue.trim()
  if (!trimmed || REDACTED_PLACEHOLDER_RE.test(trimmed)) return rawValue
  if (allowScheme) {
    const schemeMatch = AUTH_SCHEME_PREFIX_RE.exec(rawValue)
    if (schemeMatch) {
      const [, prefix, credential] = schemeMatch
      if (REDACTED_PLACEHOLDER_RE.test(credential.trim())) return rawValue
      return `${prefix}***`
    }
  }
  return "***"
}

/**
 * 诊断文本 8 步幂等凭据脱敏：覆盖转义/非转义 JSON 与明文 Authorization/x-api-key 头、
 * Bearer 令牌、主流服务商 API Key、URL 用户凭据与敏感查询参数，同时保留 `[REDACTED]`
 * 占位符与 JSON 结构分隔符。
 */
export function redactLogText(raw: string): string {
  if (!raw) return raw
  return raw
    .replace(
      /(\\(?:["']))((?:proxy-)?authorization|x-api-key)\1([ \t]*:[ \t]*)(\\(?:["']))((?:(?!\4)[^\r\n])*)\4/gi,
      (_m, qKey: string, key: string, sep: string, qVal: string, val: string) =>
        `${qKey}${key}${qKey}${sep}${qVal}${redactHeaderValue(val, /authorization$/i.test(key))}${qVal}`,
    )
    .replace(
      /(?:(?<!\\)(["']))?\b((?:proxy-)?authorization|x-api-key)\1(\s*:\s*)(?<!\\)(["'])((?:\\.|(?!\4)[^\\\r\n])*)\4/gi,
      (_m, qKey: string | undefined, key: string, sep: string, qVal: string, val: string) => {
        const kq = qKey ?? ""
        return `${kq}${key}${kq}${sep}${qVal}${redactHeaderValue(val, /authorization$/i.test(key))}${qVal}`
      },
    )
    .replace(
      /\b((?:proxy-)?authorization)([ \t]*:[ \t]*)((?:(?:Bearer|Basic|Digest|Token|ApiKey)[ \t]+)?(?:\[REDACTED\](?=$|[\r\n\s,;"'}\])\\])|[^\r\n\s,;"'}\])\\]+))/gi,
      (_m, key: string, sep: string, val: string) => `${key}${sep}${redactHeaderValue(val, true)}`,
    )
    .replace(
      /\b(x-api-key)([ \t]*:[ \t]*)(\[REDACTED\](?=$|[\r\n\s,;"'}\])\\])|[^\r\n\s,;"'}\])\\]+)/gi,
      (_m, key: string, sep: string, val: string) => `${key}${sep}${redactHeaderValue(val, false)}`,
    )
    .replace(
      /\b(Bearer[ \t]+)(?!\[REDACTED\](?:$|[\r\n\s,;"'}\])\\]))(?!\*\*\*(?:$|[\r\n\s,;"'}\])\\]))[A-Za-z0-9._~+/=-]+/gi,
      "$1***",
    )
    .replace(
      /\b(sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{16,})/g,
      "***",
    )
    .replace(/(https?:\/\/)(?!\[REDACTED\]@)(?!\*\*\*@)([^/\s@"'`}\]?,;#]+)@/gi, "$1***@")
    .replace(
      /([?&](?:api_?key|x-api-key|key|token|access_token|secret|password|auth|authorization)=)(?!\[REDACTED\](?:$|[&#\s"'`,;}\])\\]))(?!\*\*\*(?:$|[&#\s"'`,;}\])\\]))[^&#\s"'`,;}\])\\]+/gi,
      "$1***",
    )
}
