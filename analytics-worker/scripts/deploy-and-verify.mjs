#!/usr/bin/env node
/**
 * analytics-worker 一键部署与现网健康验收脚本：
 * 1. 自动清理进程环境变量中的 socks5:// / socks5h:// 代理，避免 undici EnvHttpProxyAgent 崩溃 wrangler。
 * 2. 检查 Cloudflare 登录态（wrangler whoami），缺少凭据时给出清晰指引。
 * 3. 非 --check-only 模式下执行 wrangler deploy，随后轮询验证 GET /health（及可选 --smoke-feedback）。
 */

import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const WORKER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const DEFAULT_ENDPOINT = "https://niko-buddy-analytics.niko-buddy.workers.dev"
const PROXY_ENV_KEYS = [
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
]

function parseArgs(argv) {
  let checkOnly = false
  let smokeFeedback = false
  let skipWhoami = false
  let endpoint = DEFAULT_ENDPOINT

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--check-only") {
      checkOnly = true
    } else if (arg === "--smoke-feedback") {
      smokeFeedback = true
    } else if (arg === "--skip-whoami") {
      skipWhoami = true
    } else if (arg === "--url") {
      const next = argv[i + 1]
      if (!next || next.startsWith("-")) {
        throw new Error("--url 需要提供有效的目标地址")
      }
      let parsed
      try {
        parsed = new URL(next)
      } catch {
        throw new Error(`--url 不是合法的 URL: ${next}`)
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`--url 仅支持 http/https 协议，当前为: ${parsed.protocol}`)
      }
      endpoint = next.replace(/\/+$/, "")
      i += 1
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "用法: node scripts/deploy-and-verify.mjs [选项]",
          "",
          "选项:",
          "  --check-only      仅检查凭据与现网 /health（不执行部署）",
          "  --smoke-feedback  在 /health 通过后额外验证 POST /feedback 路由与 JSON 响应",
          "  --skip-whoami     跳过 wrangler whoami 检查",
          `  --url <endpoint>  覆盖目标域名（默认: ${DEFAULT_ENDPOINT}）`,
        ].join("\n"),
      )
      process.exit(0)
    } else {
      throw new Error(`未知参数: ${arg}`)
    }
  }

  return { checkOnly, smokeFeedback, skipWhoami, endpoint }
}

/** 剥离 socks5:// / socks5h:// 代理变量，保留合法 http(s):// 代理。 */
function buildSanitizedEnv(baseEnv = process.env) {
  const env = { ...baseEnv }
  const stripped = []

  for (const key of PROXY_ENV_KEYS) {
    const val = env[key]
    if (typeof val === "string" && /^socks5h?:\/\//i.test(val.trim())) {
      delete env[key]
      stripped.push(key)
    }
  }

  if (stripped.length > 0) {
    console.log(`[deploy-and-verify] 已清理不兼容 wrangler/undici 的 SOCKS5 代理变量: ${stripped.join(", ")}`)
  }
  return env
}

function runWrangler(args, env) {
  const localBin = resolve(WORKER_ROOT, "node_modules/wrangler/bin/wrangler.js")
  if (existsSync(localBin)) {
    return spawnSync(process.execPath, [localBin, ...args], {
      cwd: WORKER_ROOT,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
  }
  const cmd = process.platform === "win32" ? "npx.cmd" : "npx"
  return spawnSync(cmd, ["--no-install", "wrangler", ...args], {
    cwd: WORKER_ROOT,
    env,
    encoding: "utf8",
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  })
}

async function sleep(ms) {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

async function probeHealthWithRetry(endpoint, { maxAttempts = 5, intervalMs = 3000 } = {}) {
  const target = `${endpoint}/health`
  let lastError = ""

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(target, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10000),
      })
      const text = await response.text()
      let payload = null
      try {
        payload = JSON.parse(text)
      } catch {
        payload = null
      }

      if (response.ok && payload?.ok === true && payload?.service === "niko-buddy-analytics") {
        return payload
      }
      lastError = `HTTP ${response.status}: ${text.slice(0, 200)}`
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }

    if (attempt < maxAttempts) {
      console.log(`[deploy-and-verify] /health 第 ${attempt}/${maxAttempts} 次探测未就绪（${lastError}），${intervalMs / 1000}s 后重试...`)
      await sleep(intervalMs)
    }
  }

  throw new Error(`/health 探测失败 (${target}): ${lastError}`)
}

async function smokeTestFeedbackRoute(endpoint) {
  // 发送空 message 触发确定性 400 校验，避免向生产 D1 写入脏测试记录。
  const target = `${endpoint}/feedback`
  const response = await fetch(target, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "" }),
    signal: AbortSignal.timeout(10000),
  })
  const payload = await response.json().catch(() => null)
  if (response.status !== 400 || typeof payload?.error !== "string") {
    throw new Error(`/feedback 路由冒烟异常 (期望 HTTP 400 JSON error，实得 HTTP ${response.status}: ${JSON.stringify(payload)})`)
  }
  console.log(`[deploy-and-verify] POST /feedback 路由校验通过 (HTTP 400 JSON 校验生效)`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const sanitizedEnv = buildSanitizedEnv()

  if (!options.skipWhoami) {
    const whoami = runWrangler(["whoami"], sanitizedEnv)
    const whoamiText = `${whoami.stdout ?? ""}\n${whoami.stderr ?? ""}`.trim()
    const notLoggedIn = /not authenticated|please run\s+[`'"]?wrangler login/i.test(whoamiText)
    const loggedInBanner = /logged in with|Account Name|Account ID/i.test(whoamiText)
    const hasAuth = whoami.status === 0 && !notLoggedIn && loggedInBanner
    if (!hasAuth) {
      const hint = "请先在 analytics-worker 目录运行 `npx wrangler login`，或设置 `CLOUDFLARE_API_TOKEN` 环境变量。"
      if (!options.checkOnly) {
        console.error(`[deploy-and-verify] Cloudflare 凭据不可用（未登录或 Token 无效）。\n${hint}`)
        process.exit(1)
      }
      console.warn(`[deploy-and-verify] [warn] wrangler whoami 未登录（${hint}），继续探测现网端点...`)
    } else {
      console.log("[deploy-and-verify] Cloudflare 凭据有效。")
    }
  }

  if (!options.checkOnly) {
    console.log("[deploy-and-verify] 开始部署 niko-buddy-analytics...")
    const deploy = runWrangler(["deploy"], sanitizedEnv)
    if (deploy.stdout) process.stdout.write(deploy.stdout)
    if (deploy.stderr) process.stderr.write(deploy.stderr)
    if (deploy.status !== 0) {
      throw new Error(`wrangler deploy 失败 (exit ${deploy.status ?? "unknown"})`)
    }
  }

  const health = await probeHealthWithRetry(options.endpoint, {
    maxAttempts: options.checkOnly ? 2 : 5,
    intervalMs: 3000,
  })
  console.log(`[deploy-and-verify] GET /health 通过:`, JSON.stringify(health))

  if (options.smokeFeedback) {
    await smokeTestFeedbackRoute(options.endpoint)
  }
}

main().catch((err) => {
  console.error(`[deploy-and-verify] ERROR: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
