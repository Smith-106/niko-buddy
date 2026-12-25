#!/usr/bin/env node
/**
 * verify-fast.mjs — 并行化编码内环快速检查（温缓存 <45s SLA：typecheck + lint + consistency）
 *
 * 将三条互不写入的只读静态检查并行运行，墙钟耗时从串行 ~75s 降至 max(typecheck, lint, consistency)。
 * 任意子项非 0 即 fail-closed 返回非 0 退出码。
 */
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const IS_WIN = process.platform === "win32"

const TASKS = [
  {
    name: "typecheck:incremental",
    cmd: "npx",
    args: [
      "tsc",
      "-p",
      "tsconfig.app.json",
      "--incremental",
      "--noEmit",
      "--tsBuildInfoFile",
      ".tmp/tsconfig.app.tsbuildinfo",
      "--pretty",
    ],
    then: {
      cmd: "npx",
      args: [
        "tsc",
        "-p",
        "tsconfig.node.json",
        "--incremental",
        "--noEmit",
        "--tsBuildInfoFile",
        ".tmp/tsconfig.node.tsbuildinfo",
        "--pretty",
      ],
    },
  },
  {
    name: "lint:cached",
    cmd: "npx",
    args: ["eslint", ".", "--cache", "--cache-location", ".tmp/.eslintcache", "--max-warnings=0"],
    then: { cmd: "node", args: ["scripts/check-boundaries.mjs"] },
  },
  { name: "consistency", cmd: "npm", args: ["run", "consistency"] },
  { name: "complexity-ratchet", cmd: "node", args: ["scripts/check-complexity-ratchet.mjs"] },
]

function buildTaskEnv() {
  const existing = process.env.NODE_OPTIONS ?? ""
  if (existing.includes("--max-old-space-size")) return process.env
  return {
    ...process.env,
    NODE_OPTIONS: [existing, "--max-old-space-size=8192"].filter(Boolean).join(" "),
  }
}

function execStep(cmd, args) {
  return new Promise((resolveStep) => {
    const bin = IS_WIN ? "cmd.exe" : cmd
    const binArgs = IS_WIN ? ["/d", "/s", "/c", cmd, ...args] : args
    const child = spawn(bin, binArgs, {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildTaskEnv(),
    })
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8")
    })
    child.on("close", (code, signal) => {
      resolveStep({ exitCode: code ?? 1, signal: signal ?? null, stdout, stderr })
    })
    child.on("error", (err) => {
      resolveStep({ exitCode: 1, signal: null, stdout, stderr: `${stderr}\n${err.message}` })
    })
  })
}

async function runTask(task) {
  const startMs = Date.now()
  const first = await execStep(task.cmd, task.args)
  if (first.exitCode !== 0 || !task.then) {
    return { ...first, name: task.name, durationMs: Date.now() - startMs }
  }
  const second = await execStep(task.then.cmd, task.then.args)
  return {
    name: task.name,
    exitCode: second.exitCode,
    signal: second.signal,
    durationMs: Date.now() - startMs,
    stdout: `${first.stdout}\n${second.stdout}`,
    stderr: `${first.stderr}\n${second.stderr}`,
  }
}

const totalStartMs = Date.now()
const results = await Promise.all(TASKS.map(runTask))
const totalSec = ((Date.now() - totalStartMs) / 1000).toFixed(2)
const failed = results.filter((r) => r.exitCode !== 0)

for (const res of results) {
  const sec = (res.durationMs / 1000).toFixed(2)
  const status = res.exitCode === 0 ? "PASS" : "FAIL"
  console.log(`[verify:fast] ${status} ${res.name} (${sec}s)`)
  if (res.exitCode !== 0) {
    if (res.stdout.trim()) console.error(res.stdout.trim())
    if (res.stderr.trim()) console.error(res.stderr.trim())
  }
}

console.log(
  `[verify:fast] RESULT: ${results.length - failed.length}/${results.length} passed in ${totalSec}s`,
)
process.exit(failed.length === 0 ? 0 : 1)
