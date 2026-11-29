#!/usr/bin/env node
/**
 * 幂等解析或自动初始化 Cloudflare D1 数据库 `qmai-analytics-db`：
 * 1. 查询当前 Cloudflare 账户下已有的 D1 列表（`wrangler d1 list --json`）。
 * 2. 若未找到 `qmai-analytics-db`，执行 `wrangler d1 create qmai-analytics-db` 后重新查询其 uuid。
 * 3. 基于 `wrangler.toml` 生成同目录临时配置 `.wrangler.deploy.toml`（写入真实 database_id）。
 * 4. 打印 `RESOLVED_D1_DATABASE_ID=<uuid>`，若存在 GITHUB_OUTPUT 则写入 `database_id=<uuid>`。
 */

import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const WORKER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const TARGET_DB_NAME = "qmai-analytics-db"
const TEMP_CONFIG_NAME = ".wrangler.deploy.toml"
const PROXY_ENV_KEYS = [
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
]

function buildSanitizedEnv(baseEnv = process.env) {
  const env = { ...baseEnv }
  for (const key of PROXY_ENV_KEYS) {
    const val = env[key]
    if (typeof val === "string" && /^socks5h?:\/\//i.test(val.trim())) {
      delete env[key]
    }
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

function extractJsonArray(stdoutText) {
  const trimmed = String(stdoutText ?? "").trim()
  if (!trimmed) {
    throw new Error("wrangler d1 list --json 未返回 stdout 输出")
  }
  try {
    const direct = JSON.parse(trimmed)
    if (Array.isArray(direct)) return direct
  } catch {
    // 尝试剥离前置非 JSON 提示行后再次解析
  }
  const start = trimmed.indexOf("[")
  const end = trimmed.lastIndexOf("]")
  if (start < 0 || end <= start) {
    throw new Error(`无法从 wrangler d1 list --json 输出提取 JSON 数组：${trimmed.slice(0, 300)}`)
  }
  const parsed = JSON.parse(trimmed.slice(start, end + 1))
  if (!Array.isArray(parsed)) {
    throw new Error("解析后的 D1 列表不是数组")
  }
  return parsed
}

function listD1Databases(env) {
  const res = runWrangler(["d1", "list", "--json"], env)
  if (res.error) {
    throw res.error
  }
  if (res.status !== 0) {
    const detail = `${res.stderr ?? ""}\n${res.stdout ?? ""}`.trim()
    throw new Error(`wrangler d1 list --json 失败 (exit ${res.status}): ${detail}`)
  }
  return extractJsonArray(res.stdout)
}

function findAnalyticsDb(list) {
  return list.find((db) => db && db.name === TARGET_DB_NAME && typeof db.uuid === "string" && db.uuid.trim().length > 0)
}

function main() {
  const env = buildSanitizedEnv()
  let databases = listD1Databases(env)
  let target = findAnalyticsDb(databases)

  if (!target) {
    console.log(`[ensure-d1-config] 当前账户未找到 ${TARGET_DB_NAME}，正在自动创建...`)
    const created = runWrangler(["d1", "create", TARGET_DB_NAME], env)
    if (created.stdout) process.stdout.write(created.stdout)
    if (created.stderr) process.stderr.write(created.stderr)
    if (created.error) throw created.error
    if (created.status !== 0) {
      throw new Error(`wrangler d1 create ${TARGET_DB_NAME} 失败 (exit ${created.status})`)
    }
    databases = listD1Databases(env)
    target = findAnalyticsDb(databases)
    if (!target) {
      throw new Error(`已执行创建但仍未在 d1 list 中找到 ${TARGET_DB_NAME}`)
    }
  } else {
    console.log(`[ensure-d1-config] 复用账户内已有 D1 数据库 ${TARGET_DB_NAME}`)
  }

  const databaseId = target.uuid.trim()
  const rawToml = readFileSync(resolve(WORKER_ROOT, "wrangler.toml"), "utf8")
  const replaced = rawToml.replace(/(database_id\s*=\s*")[^"]*(")/, `$1${databaseId}$2`)
  if (!replaced.includes(`database_id = "${databaseId}"`)) {
    throw new Error("替换 wrangler.toml 中的 database_id 失败，请检查 wrangler.toml 格式")
  }

  const tempConfigPath = resolve(WORKER_ROOT, TEMP_CONFIG_NAME)
  writeFileSync(tempConfigPath, replaced, "utf8")

  console.log(`RESOLVED_D1_DATABASE_ID=${databaseId}`)
  console.log(`[ensure-d1-config] 已写入临时部署配置: ${TEMP_CONFIG_NAME}`)

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `database_id=${databaseId}\n`, "utf8")
  }
}

try {
  main()
} catch (err) {
  console.error(`[ensure-d1-config] ERROR: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
