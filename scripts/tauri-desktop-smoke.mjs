#!/usr/bin/env node
/**
 * Real Windows Tauri WebView2 + Rust IPC smoke E2E driver (Checks #1-#13 + DESKTOP-E2E-12 Wave 4 Studios).
 *
 * Uses the `mcp-test` Cargo feature (`tauri-plugin-mcp-bridge` WebSocket 9223)
 * with a test-only Tauri config overlay (`scripts/tauri.mcp-test.conf.json`,
 * identifier `com.niko-buddy.smoke-test`) so production release binaries keep
 * zero test-bridge attack surface and host AppData/Credential Manager/env stay
 * completely isolated. Zero LLM API keys and zero external `agy` CLI required.
 */

import { spawn, spawnSync } from "node:child_process"
import assert from "node:assert/strict"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

const ROOT = path.resolve(import.meta.dirname, "..")
const args = process.argv.slice(2)
const shouldBuild = args.includes("--build")
const skipBuild = args.includes("--skip-build")
const releaseProductionMode = args.includes("--release-production")
const portFlagIdx = args.indexOf("--port")
const wsPort = portFlagIdx >= 0 ? Number(args[portFlagIdx + 1]) : 9223
const binaryFlagIdx = args.indexOf("--binary")
const defaultBinary = path.join(
  ROOT,
  "src-tauri",
  "target",
  releaseProductionMode ? "release" : "debug",
  process.platform === "win32" ? "niko-buddy.exe" : "niko-buddy",
)
const binaryPath = binaryFlagIdx >= 0 ? path.resolve(ROOT, args[binaryFlagIdx + 1]) : defaultBinary

const MCP_HTTP_PORT = 45871
const MCP_ENDPOINT = `http://127.0.0.1:${MCP_HTTP_PORT}/mcp`
const SMOKE_IDENTIFIER = "com.niko-buddy.smoke-test"

const HOST_ROAMING_APPDATA = process.env.APPDATA || ""
const HOST_LOCAL_APPDATA = process.env.LOCALAPPDATA || ""
const HOST_USER_HOME = process.env.USERPROFILE || process.env.HOME || ""

const LLM_KEY_ENV_VARS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "DASHSCOPE_API_KEY",
  "SILICONFLOW_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "XAI_API_KEY",
  "MOONSHOT_API_KEY",
]

function log(msg) {
  console.log(`[desktop-smoke] ${msg}`)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizePath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "")
}

function samePath(a, b) {
  return normalizePath(a).toLowerCase() === normalizePath(b).toLowerCase()
}

function killProcessTree(pid) {
  if (!pid) return
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" })
  } else {
    try {
      process.kill(-pid, "SIGKILL")
    } catch {
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // already exited
      }
    }
  }
}

/**
 * Remove any stale Win32 SHGetKnownFolderPath folders belonging exclusively to
 * the isolated smoke identifier (`com.niko-buddy.smoke-test`).
 * Never touches host `com.niko-buddy.app`.
 */
function cleanupHostSmokeDirs() {
  const candidates = []
  if (HOST_ROAMING_APPDATA) {
    candidates.push(path.join(HOST_ROAMING_APPDATA, SMOKE_IDENTIFIER))
  }
  if (HOST_LOCAL_APPDATA) {
    candidates.push(path.join(HOST_LOCAL_APPDATA, SMOKE_IDENTIFIER))
  }
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    } catch {
      // best-effort cleanup
    }
  }
}

/**
 * Probe a localhost TCP port before spawning the desktop binary so any running
 * host Niko Buddy instance triggers an immediate fail-fast error instead of
 * allowing the smoke driver to attach to the wrong process.
 */
async function assertPortAvailable(port, label) {
  await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.once("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        reject(
          new Error(
            `Port 127.0.0.1:${port} (${label}) is already occupied (EADDRINUSE). Refusing to launch desktop smoke against an active host process.`,
          ),
        )
      } else {
        reject(err)
      }
    })
    srv.listen({ host: "127.0.0.1", port }, () => {
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr)
        else resolve()
      })
    })
  })
}

const SCHEMA_SNAPSHOT_PATHS = [
  "src-tauri/gen/schemas/acl-manifests.json",
  "src-tauri/gen/schemas/desktop-schema.json",
  "src-tauri/gen/schemas/windows-schema.json",
].map((rel) => path.join(ROOT, rel))

const MCP_TEST_MARKER_SPECS = [
  { key: "smokeIdentifier", text: SMOKE_IDENTIFIER },
  { key: "mcpBridge", text: "mcp-bridge" },
  { key: "mcpTestCap", text: "mcp-test-cap" },
].map((spec) => ({
  ...spec,
  buffers: [Buffer.from(spec.text, "utf8"), Buffer.from(spec.text, "utf16le")],
}))

/**
 * Stream-scan `binaryPath` in 4 MiB chunks with overlap to confirm that the
 * compiled executable actually embeds `SMOKE_IDENTIFIER` (`com.niko-buddy.smoke-test`)
 * and `mcp-test` (`mcp-bridge` / `mcp-test-cap`) markers instead of being overwritten
 * by an ordinary `cargo test` build.
 */
export function inspectBinaryMcpTestFeatures(filePath) {
  const found = {
    smokeIdentifier: false,
    mcpBridge: false,
    mcpTestCap: false,
  }
  if (!fs.existsSync(filePath)) {
    return {
      exists: false,
      ...found,
      isReady: false,
      missing: [SMOKE_IDENTIFIER, "mcp-bridge"],
    }
  }
  const CHUNK_BYTES = 4 * 1024 * 1024
  const OVERLAP_BYTES = 128
  const buf = Buffer.allocUnsafe(CHUNK_BYTES + OVERLAP_BYTES)
  const fd = fs.openSync(filePath, "r")
  try {
    const size = fs.fstatSync(fd).size
    let offset = 0
    while (offset < size) {
      const toRead = Math.min(CHUNK_BYTES + OVERLAP_BYTES, size - offset)
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset)
      if (bytesRead <= 0) break
      const view = buf.subarray(0, bytesRead)
      for (const spec of MCP_TEST_MARKER_SPECS) {
        if (found[spec.key]) continue
        if (spec.buffers.some((needle) => view.indexOf(needle) !== -1)) {
          found[spec.key] = true
        }
      }
      if (found.smokeIdentifier && found.mcpBridge && found.mcpTestCap) {
        break
      }
      if (offset + bytesRead >= size) break
      offset += CHUNK_BYTES
    }
  } finally {
    fs.closeSync(fd)
  }
  const missing = []
  if (!found.smokeIdentifier) missing.push(SMOKE_IDENTIFIER)
  if (!found.mcpBridge) missing.push("mcp-bridge")
  if (!found.mcpBridge && !found.mcpTestCap) missing.push("mcp-test-cap")
  return {
    exists: true,
    ...found,
    isReady: found.smokeIdentifier && found.mcpBridge,
    missing,
  }
}

/**
 * Verify a shipped production `--release` binary contains ZERO test-bridge
 * symbols (`com.niko-buddy.smoke-test`, `mcp-bridge`, `mcp-test-cap`).
 */
export function assertReleaseBinaryClean(filePath) {
  const inspection = inspectBinaryMcpTestFeatures(filePath)
  if (!inspection.exists) {
    throw new Error(`Production release binary not found at ${filePath}`)
  }
  const leaked = []
  if (inspection.smokeIdentifier) leaked.push(SMOKE_IDENTIFIER)
  if (inspection.mcpBridge) leaked.push("mcp-bridge")
  if (inspection.mcpTestCap) leaked.push("mcp-test-cap")
  if (leaked.length > 0) {
    throw new Error(
      `Production release binary at ${filePath} unexpectedly embeds test-only markers: ${leaked.join(", ")}`,
    )
  }
  return inspection
}

async function runReleaseProductionSmoke() {
  if (shouldBuild) {
    log("building production --release binary (--no-bundle, zero test features)...")
    const tauriArgs = ["tauri", "build", "--no-bundle"]
    const res =
      process.platform === "win32"
        ? spawnSync("cmd.exe", ["/d", "/s", "/c", "npx", ...tauriArgs], { cwd: ROOT, stdio: "inherit" })
        : spawnSync("npx", tauriArgs, { cwd: ROOT, stdio: "inherit" })
    if (res.status !== 0) {
      throw new Error(`production tauri build --no-bundle failed with exit code ${res.status ?? "unknown"}`)
    }
  }
  assertReleaseBinaryClean(binaryPath)
  log(`[PASS] release binary marker audit clean (zero smokeIdentifier/mcp-bridge/mcp-test-cap): ${binaryPath}`)

  await assertPortAvailable(wsPort, "mcp-bridge WebSocket (must stay closed in release)")

  const tempRoot = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "niko-release-smoke-")),
  )
  const webviewDataDir = path.join(tempRoot, "webview2-data")
  const isolatedHome = path.join(tempRoot, "home")
  const isolatedRoaming = path.join(isolatedHome, "AppData", "Roaming")
  const isolatedLocal = path.join(isolatedHome, "AppData", "Local")
  for (const dir of [webviewDataDir, isolatedHome, isolatedRoaming, isolatedLocal]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const childEnv = { ...process.env }
  for (const key of LLM_KEY_ENV_VARS) delete childEnv[key]
  childEnv.WEBVIEW2_USER_DATA_FOLDER = webviewDataDir
  childEnv.APPDATA = isolatedRoaming
  childEnv.LOCALAPPDATA = isolatedLocal
  childEnv.USERPROFILE = isolatedHome
  childEnv.HOME = isolatedHome

  const childState = { exited: false, code: null, signal: null, logs: "" }
  let child = null
  try {
    const releaseLaunchStartedAt = Date.now()
    log(`launching production release binary ${binaryPath} (isolated tempRoot=${tempRoot})...`)
    child = spawn(binaryPath, [], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
      env: childEnv,
    })
    child.stdout?.on("data", (chunk) => {
      childState.logs += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk) => {
      childState.logs += chunk.toString("utf8")
    })
    child.on("exit", (code, signal) => {
      childState.exited = true
      childState.code = code
      childState.signal = signal
    })
    // D6.4 / D7.4: 验证真实生产二进制原生窗口就绪（MainWindowHandle != 0 + 标题含 Niko Buddy）与 WebView2 初始化及冷启动预算
    // 使用单个常驻 PowerShell 进程内 50ms 轮询，消除每 tick 反复冷启 powershell.exe 带来的 400–800ms 测量抖动，保持 15000ms 预算不变。
    const coldStartBudgetMs = Number(process.env.RELEASE_COLD_START_BUDGET_MS ?? 15000)
    let windowReadyMs = null
    if (process.platform === "win32" && child.pid) {
      const psScript = [
        `$targetPid = ${child.pid}`,
        `$deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + ${coldStartBudgetMs + 2000}`,
        `while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $deadline) {`,
        `  $p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue`,
        `  if (-not $p) { Write-Output 'EXITED'; exit 0 }`,
        `  $p.Refresh()`,
        `  if ($p.MainWindowHandle -ne 0 -and $p.MainWindowTitle -match 'Niko Buddy') {`,
        `    Write-Output ('READY|' + $p.MainWindowHandle.ToString() + '|' + $p.MainWindowTitle)`,
        `    exit 0`,
        `  }`,
        `  Start-Sleep -Milliseconds 50`,
        `}`,
        `Write-Output 'TIMEOUT'`,
      ].join("\n")
      const probeResult = await new Promise((resolve, reject) => {
        const ps = spawn("powershell", ["-NoProfile", "-Command", psScript], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        })
        let out = ""
        let err = ""
        const killer = setTimeout(() => {
          killProcessTree(ps.pid)
          reject(
            new Error(
              `Timed out waiting for production release native Win32 window probe (${coldStartBudgetMs + 5000}ms)`,
            ),
          )
        }, coldStartBudgetMs + 5000)
        ps.stdout?.on("data", (chunk) => {
          out += chunk.toString("utf8")
        })
        ps.stderr?.on("data", (chunk) => {
          err += chunk.toString("utf8")
        })
        ps.on("error", (spawnErr) => {
          clearTimeout(killer)
          reject(spawnErr)
        })
        ps.on("close", () => {
          clearTimeout(killer)
          resolve({ line: out.trim(), stderr: err.trim() })
        })
      })
      if (childState.exited || probeResult.line.startsWith("EXITED")) {
        throw new Error(
          `Production release binary exited prematurely (code=${childState.code}, signal=${childState.signal})\nLogs:\n${childState.logs.slice(-1500)}`,
        )
      }
      if (!probeResult.line.startsWith("READY|")) {
        throw new Error(
          `Production release native Win32 window did not become ready within ${coldStartBudgetMs}ms (probe=${probeResult.line || "empty"}, stderr=${probeResult.stderr})\nLogs:\n${childState.logs.slice(-1500)}`,
        )
      }
      windowReadyMs = Date.now() - releaseLaunchStartedAt
      assert.ok(
        windowReadyMs !== null && windowReadyMs <= coldStartBudgetMs,
        `Production release cold-start exceeded budget (${windowReadyMs}ms > ${coldStartBudgetMs}ms)`,
      )
      const webviewEntries = fs.existsSync(webviewDataDir) ? fs.readdirSync(webviewDataDir) : []
      assert.ok(
        webviewEntries.length > 0,
        `Production release WebView2 data dir remained empty (${webviewDataDir})`,
      )
    } else {
      await sleep(4000)
    }
    assert.equal(
      childState.exited,
      false,
      `Production release binary exited prematurely (code=${childState.code}, signal=${childState.signal})\nLogs:\n${childState.logs.slice(-1500)}`,
    )
    assert.doesNotMatch(
      childState.logs,
      /thread '[^']+' panicked|FATAL/i,
      `Production release binary emitted panic/fatal log during startup:\n${childState.logs.slice(-1500)}`,
    )
    await assertPortAvailable(wsPort, "mcp-bridge WebSocket (must stay closed while release binary runs)")
    log(
      `[PASS] production release binary native window ready (${windowReadyMs ?? "non-win32"}ms <= ${coldStartBudgetMs}ms), WebView2 initialized, zero panics, zero mcp-bridge port exposure`,
    )
  } finally {
    killProcessTree(child?.pid)
    await sleep(400)
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      // best-effort temp cleanup
    }
  }
}

function buildMcpTestBinary() {
  log("building debug binary with --features mcp-test and scripts/tauri.mcp-test.conf.json...")
  const schemaSnapshots = SCHEMA_SNAPSHOT_PATHS.map((filePath) => ({
    filePath,
    existed: fs.existsSync(filePath),
    content: fs.existsSync(filePath) ? fs.readFileSync(filePath) : null,
  }))
  const tauriArgs = [
    "tauri",
    "build",
    "--debug",
    "--no-bundle",
    "--features",
    "mcp-test",
    "--config",
    "scripts/tauri.mcp-test.conf.json",
  ]
  try {
    const res =
      process.platform === "win32"
        ? spawnSync("cmd.exe", ["/d", "/s", "/c", "npx", ...tauriArgs], {
            cwd: ROOT,
            stdio: "inherit",
          })
        : spawnSync("npx", tauriArgs, {
            cwd: ROOT,
            stdio: "inherit",
          })
    if (res.status !== 0) {
      throw new Error(`tauri build --features mcp-test failed with exit code ${res.status ?? "unknown"}`)
    }
  } finally {
    // Restore committed schemas so --features mcp-test never dirties src-tauri/gen/schemas/
    for (const snap of schemaSnapshots) {
      if (snap.existed && snap.content !== null) {
        fs.writeFileSync(snap.filePath, snap.content)
      }
    }
  }
}

async function connectWebSocket(url, childState, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    if (childState.exited) {
      throw new Error(
        `App process exited prematurely (code=${childState.code}, signal=${childState.signal}): ${childState.logs.slice(-1500)}`,
      )
    }
    try {
      const ws = await new Promise((resolve, reject) => {
        const socket = new WebSocket(url)
        const timer = setTimeout(() => {
          try {
            socket.close()
          } catch {
            // ignore
          }
          reject(new Error("WebSocket connect attempt timed out"))
        }, 2000)
        socket.addEventListener("open", () => {
          clearTimeout(timer)
          resolve(socket)
        })
        socket.addEventListener("error", () => {
          clearTimeout(timer)
          reject(new Error("WebSocket connect refused"))
        })
      })
      return ws
    } catch (err) {
      lastError = err
      await sleep(500)
    }
  }
  throw new Error(
    `Timed out waiting for mcp-bridge at ${url}: ${lastError?.message ?? "unknown"}\nRecent logs:\n${childState.logs.slice(-1500)}`,
  )
}

function createRpcClient(ws, childState = null) {
  let seq = 0
  const pending = new Map()

  function buildExitedError(command, id) {
    const tail = childState?.logs ? childState.logs.slice(-1500) : ""
    const err = new Error(
      `Tauri process exited before RPC completed (command=${command}, id=${id}, code=${childState?.code}, signal=${childState?.signal})${tail ? `\nRecent logs:\n${tail}` : ""}`,
    )
    err.fatal = true
    return err
  }

  function abortAll(reason) {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer)
      const err = new Error(`${reason} (pending RPC ${entry.command} id=${id})`)
      err.fatal = true
      entry.reject(err)
    }
    pending.clear()
  }

  ws.addEventListener("message", (event) => {
    let payload
    try {
      payload = JSON.parse(String(event.data))
    } catch {
      return
    }
    const entry = pending.get(payload.id)
    if (!entry) return
    pending.delete(payload.id)
    clearTimeout(entry.timer)
    if (!payload.success) {
      entry.reject(new Error(payload.error || `mcp-bridge command ${entry.command} failed`))
    } else {
      entry.resolve(payload.data)
    }
  })

  ws.addEventListener("close", () => {
    abortAll("WebSocket closed before response")
  })

  function callBridge(command, bridgeArgs = {}, timeoutMs = 15000) {
    const id = `smoke-${++seq}`
    if (childState?.exited) {
      return Promise.reject(buildExitedError(command, id))
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`Bridge RPC timeout (${timeoutMs}ms) for ${command}`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer, command })
      ws.send(JSON.stringify({ id, command, args: bridgeArgs }))
    })
  }
  callBridge.abortAll = abortAll
  return callBridge
}

async function waitUntil(fn, description, timeoutMs = 15000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      if (err && err.fatal) throw err
      lastError = err
    }
    await sleep(intervalMs)
  }
  throw new Error(
    `Timed out (${timeoutMs}ms) waiting for: ${description}${lastError ? ` (last error: ${lastError.message || lastError})` : ""}`,
  )
}

async function waitJsonFile(filePath, predicate, description, timeoutMs = 15000) {
  return waitUntil(() => {
    if (!fs.existsSync(filePath)) return null
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"))
      return predicate(parsed) ? parsed : null
    } catch {
      return null
    }
  }, description, timeoutMs)
}

async function mcpPost(url, bearerToken, sessionId, rpcPayload) {
  const headers = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
  }
  if (bearerToken) {
    headers["Authorization"] = `Bearer ${bearerToken}`
  }
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId
  }
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(rpcPayload),
  })
  const text = await res.text()
  let parsed = null
  if (text.trim()) {
    const ctype = (res.headers.get("content-type") || "").toLowerCase()
    if (ctype.includes("text/event-stream")) {
      const dataLines = text
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter(Boolean)
      const lastData = dataLines[dataLines.length - 1]
      if (lastData) {
        parsed = JSON.parse(lastData)
      }
    } else {
      parsed = JSON.parse(text)
    }
  }
  return { status: res.status, headers: res.headers, body: parsed, rawText: text }
}

let rpcMsgId = 1

async function mcpInitSession(profile, bearerToken, clientName) {
  const url = profile ? `${MCP_ENDPOINT}?profile=${encodeURIComponent(profile)}` : MCP_ENDPOINT
  const initRes = await mcpPost(url, bearerToken, null, {
    jsonrpc: "2.0",
    id: rpcMsgId++,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: clientName, version: "1.0.0" },
    },
  })
  assert.equal(initRes.status, 200, `MCP initialize(${profile || "default"}) expected HTTP 200, got ${initRes.status}: ${initRes.rawText}`)
  assert.ok(!initRes.body?.error, `MCP initialize error: ${JSON.stringify(initRes.body)}`)
  const sid = initRes.headers.get("mcp-session-id")
  assert.ok(sid && sid.trim().length > 0, "MCP initialize did not return Mcp-Session-Id header")

  const notifyRes = await mcpPost(url, bearerToken, sid, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  })
  assert.ok(
    notifyRes.status === 200 || notifyRes.status === 202 || notifyRes.status === 204,
    `notifications/initialized returned unexpected HTTP ${notifyRes.status}`,
  )
  return { url, sessionId: sid }
}

async function mcpCallTool(session, toolName, toolArgs = {}, { allowRpcError = false } = {}) {
  const res = await mcpPost(session.url, session.token, session.sessionId, {
    jsonrpc: "2.0",
    id: rpcMsgId++,
    method: "tools/call",
    params: { name: toolName, arguments: toolArgs },
  })
  assert.equal(res.status, 200, `tools/call(${toolName}) HTTP ${res.status}: ${res.rawText}`)
  if (allowRpcError && res.body?.error) {
    return {
      rpcError: res.body.error,
      result: null,
      textContent: typeof res.body.error?.message === "string" ? res.body.error.message : "",
      payload: null,
    }
  }
  assert.ok(!res.body?.error, `tools/call(${toolName}) JSON-RPC error: ${JSON.stringify(res.body?.error)}`)
  const result = res.body?.result
  assert.ok(result && typeof result === "object", `tools/call(${toolName}) missing result: ${res.rawText}`)
  const textContent = Array.isArray(result.content)
    ? result.content.map((c) => (c && typeof c.text === "string" ? c.text : "")).join("\n")
    : ""
  let payload = null
  if (textContent.trim().startsWith("{") || textContent.trim().startsWith("[")) {
    try {
      payload = JSON.parse(textContent)
    } catch {
      payload = null
    }
  }
  return { rpcError: null, result, textContent, payload }
}

async function mcpListTools(session) {
  const res = await mcpPost(session.url, session.token, session.sessionId, {
    jsonrpc: "2.0",
    id: rpcMsgId++,
    method: "tools/list",
    params: {},
  })
  assert.equal(res.status, 200, `tools/list HTTP ${res.status}: ${res.rawText}`)
  assert.ok(!res.body?.error, `tools/list JSON-RPC error: ${JSON.stringify(res.body?.error)}`)
  const tools = res.body?.result?.tools
  assert.ok(Array.isArray(tools), `tools/list missing tools array: ${res.rawText}`)
  return tools
}

function createWebviewDriver(callBridge) {
  async function evalJs(script, timeoutMs = 15000) {
    const res = await callBridge("execute_js", { windowLabel: "main", script }, timeoutMs)
    if (res && typeof res === "object" && res.success === false) {
      throw new Error(`WebView execute_js failed: ${res.error || JSON.stringify(res)}`)
    }
    return res && typeof res === "object" && "data" in res ? res.data : res
  }

  async function invokeFromWebview(cmd, invokeArgs = {}) {
    return evalJs(`
      const invokeFn = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke;
      return await invokeFn(${JSON.stringify(cmd)}, ${JSON.stringify(invokeArgs)});
    `)
  }

  async function installErrorGuard() {
    return evalJs(`
      if (!window.__smokeErrorsInstalled) {
        window.__smokeErrorsInstalled = true;
        window.__smokeErrors = [];
        window.addEventListener("error", (ev) => {
          window.__smokeErrors.push({
            type: "error",
            message: ev?.message || String(ev?.error || "window error"),
          });
        });
        window.addEventListener("unhandledrejection", (ev) => {
          const reason = ev?.reason;
          window.__smokeErrors.push({
            type: "unhandledrejection",
            message: reason?.message || String(reason || "unhandled rejection"),
          });
        });
      }
      return { installed: true, count: window.__smokeErrors.length };
    `)
  }

  async function clickSelector(selector, label = selector, timeoutMs = 15000) {
    return waitUntil(async () => {
      return evalJs(`
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
        el.click();
        return true;
      `)
    }, `click ${label}`, timeoutMs)
  }

  async function setInputValue(selector, value, label = selector, timeoutMs = 15000) {
    return waitUntil(async () => {
      return evalJs(`
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.disabled) return false;
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (!setter) return false;
        setter.call(el, ${JSON.stringify(value)});
        if (el._valueTracker && typeof el._valueTracker.setValue === "function") {
          el._valueTracker.setValue("");
        }
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return el.value === ${JSON.stringify(value)};
      `)
    }, `set input ${label}`, timeoutMs)
  }

  async function setSelectValue(selector, value, label = selector, timeoutMs = 15000) {
    return waitUntil(async () => {
      return evalJs(`
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.tagName !== "SELECT" || el.disabled) return false;
        const targetVal = ${JSON.stringify(value)};
        if (!Array.from(el.options).some((opt) => opt.value === targetVal)) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        if (!setter) return false;
        const prev = el.value;
        setter.call(el, targetVal);
        if (el._valueTracker && typeof el._valueTracker.setValue === "function") {
          el._valueTracker.setValue(prev === targetVal ? "__smoke_force__" : prev);
        }
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return el.value === targetVal;
      `)
    }, `set select ${label}`, timeoutMs)
  }

  async function clickButtonByText(textOrRegex, options = {}, timeoutMs = 15000) {
    const isRegex = textOrRegex instanceof RegExp
    const pattern = isRegex ? textOrRegex.source : String(textOrRegex)
    const flags = isRegex ? textOrRegex.flags.replace(/g/g, "") : ""
    const exact = Boolean(options.exact)
    const rootSelector = options.rootSelector ? String(options.rootSelector) : ""
    const label = options.label || String(textOrRegex)
    return waitUntil(async () => {
      return evalJs(`
        const roots = ${JSON.stringify(rootSelector)}
          ? Array.from(document.querySelectorAll(${JSON.stringify(rootSelector)})).reverse()
          : [document];
        if (roots.length === 0) return false;
        const matcher = ${isRegex}
          ? new RegExp(${JSON.stringify(pattern)}, ${JSON.stringify(flags)})
          : null;
        const target = ${JSON.stringify(pattern)};
        for (const root of roots) {
          const buttons = Array.from(root.querySelectorAll("button"));
          for (const btn of buttons) {
            if (btn.disabled || btn.getAttribute("aria-disabled") === "true") continue;
            const style = window.getComputedStyle(btn);
            if (style.display === "none" || style.visibility === "hidden") continue;
            const rect = btn.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const text = (btn.textContent || "").trim();
            const matched = matcher
              ? matcher.test(text)
              : ${exact}
                ? text === target
                : text.includes(target);
            if (!matched) continue;
            btn.scrollIntoView({ block: "nearest", inline: "nearest" });
            btn.click();
            return true;
          }
        }
        return false;
      `)
    }, `click button ${label}`, timeoutMs)
  }

  async function assertNoSmokeErrors(phaseLabel) {
    const errors = await evalJs(`return Array.isArray(window.__smokeErrors) ? window.__smokeErrors.slice() : []`)
    if (Array.isArray(errors) && errors.length > 0) {
      throw new Error(`Uncaught runtime errors during ${phaseLabel}: ${JSON.stringify(errors)}`)
    }
  }

  async function navigateToView(viewId, timeoutMs = 15000) {
    await waitUntil(async () => {
      return evalJs(`
        const direct = document.querySelector('[data-view=' + ${JSON.stringify(viewId)} + ']');
        if (direct) {
          direct.scrollIntoView({ block: "nearest" });
          direct.click();
          return true;
        }
        const toggle = document.querySelector('[data-testid="nav-mode-toggle"]');
        if (toggle && toggle.getAttribute("aria-pressed") !== "true") {
          toggle.click();
          return false;
        }
        for (const hdr of document.querySelectorAll('div[data-nav-group] > button[aria-expanded="false"]')) {
          hdr.click();
        }
        for (const more of document.querySelectorAll('button[data-testid^="nav-more-"][aria-expanded="false"]')) {
          more.click();
        }
        const afterExpand = document.querySelector('[data-view=' + ${JSON.stringify(viewId)} + ']');
        if (afterExpand) {
          afterExpand.scrollIntoView({ block: "nearest" });
          afterExpand.click();
          return true;
        }
        return false;
      `)
    }, `navigate to sidebar view "${viewId}"`, timeoutMs)
    await waitUntil(async () => {
      return evalJs(`
        const el = document.querySelector('[data-view=' + ${JSON.stringify(viewId)} + ']');
        return Boolean(el && el.getAttribute("aria-current") === "page");
      `)
    }, `activeView === "${viewId}"`, timeoutMs)
  }

  return {
    evalJs,
    invokeFromWebview,
    installErrorGuard,
    clickSelector,
    setInputValue,
    setSelectValue,
    clickButtonByText,
    assertNoSmokeErrors,
    navigateToView,
  }
}

const ERROR_BOUNDARY_DETECT_EXPR = `((rootNode) => {
  const scope = rootNode || document;
  if ((scope.querySelector && scope.querySelector("vite-error-overlay")) || document.querySelector("vite-error-overlay")) {
    return { triggered: true, snippet: "vite-error-overlay" };
  }
  const btnGroups = scope.querySelectorAll ? Array.from(scope.querySelectorAll("div.flex.items-center.gap-2")) : [];
  for (const group of btnGroups) {
    const btnTexts = Array.from(group.querySelectorAll("button")).map((b) => (b.textContent || "").trim());
    const hasZh =
      btnTexts.includes("重试") &&
      (btnTexts.includes("复制错误详情") || btnTexts.includes("已复制")) &&
      btnTexts.includes("刷新页面");
    const hasEn =
      btnTexts.some((t) => /^(Retry|Try again)$/i.test(t)) &&
      btnTexts.some((t) => /^(Copy error details|Copied)$/i.test(t)) &&
      btnTexts.some((t) => /^(Reload page|Refresh page)$/i.test(t));
    if (hasZh || hasEn) {
      const container = group.parentElement || group;
      const titleEl = container.querySelector("p.text-destructive");
      return {
        triggered: true,
        snippet: ((titleEl?.textContent || "") + " | " + (container.innerText || "")).slice(0, 600),
      };
    }
  }
  return { triggered: false, snippet: null };
})`

async function assertViewHealthy(ui, viewId) {
  const viewReport = await ui.evalJs(`
    const contentWrapper = document.querySelector("div.flex.min-h-0.flex-1 > div > main.min-w-0.flex-1");
    const hasContentWrapper = Boolean(contentWrapper);
    const rect = contentWrapper ? contentWrapper.getBoundingClientRect() : { width: 0, height: 0 };
    const eb = (${ERROR_BOUNDARY_DETECT_EXPR})(contentWrapper || document);
    return {
      hasContentWrapper,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      hasErrorBoundary: Boolean(eb?.triggered),
      errorSnippet: eb?.snippet ?? null,
      smokeErrors: Array.isArray(window.__smokeErrors) ? window.__smokeErrors : null,
    };
  `)
  assert.equal(
    viewReport?.hasContentWrapper,
    true,
    `View "${viewId}" missing strict contentWrapper (div.flex.min-h-0.flex-1 > div > main.min-w-0.flex-1): ${JSON.stringify(viewReport)}`,
  )
  assert.ok(
    viewReport && viewReport.width > 0 && viewReport.height > 0,
    `View "${viewId}" rendered degenerate geometry: ${JSON.stringify(viewReport)}`,
  )
  assert.equal(
    viewReport.hasErrorBoundary,
    false,
    `ErrorBoundary triggered on view "${viewId}": ${JSON.stringify(viewReport)}`,
  )
  assert.ok(
    Array.isArray(viewReport.smokeErrors) && viewReport.smokeErrors.length === 0,
    `Uncaught runtime error during view "${viewId}": ${JSON.stringify(viewReport?.smokeErrors)}`,
  )
}

async function runMarketRadarSmoke(ui, bookBPath) {
  await ui.navigateToView("marketRadar")
  await waitUntil(
    () =>
      ui.evalJs(
        'Boolean(document.querySelector(\'[data-testid="market-radar-view"]\') && !document.querySelector(\'[data-testid="market-radar-skeleton"]\'))',
      ),
    "MarketRadarView hydrated",
  )

  await ui.setSelectValue('[data-testid="market-radar-format"]', "markdown", "market-radar-format markdown")
  await ui.setInputValue(
    '[data-testid="market-radar-import-text"]',
    "- 古风悬疑当铺奇谈（热度：92） — 雪夜线索流",
    "market-radar-import-text markdown",
  )
  await ui.clickSelector('[data-testid="market-radar-import-merge"]', "market-radar-import-merge markdown")
  await waitUntil(
    () =>
      ui.evalJs(
        '(document.querySelector(\'[data-testid="market-radar-list"]\')?.innerText || "").includes("古风悬疑当铺奇谈")',
      ),
    "MarketRadar markdown signal merged into UI list",
  )

  await ui.setSelectValue('[data-testid="market-radar-format"]', "json", "market-radar-format json")
  const jsonPayload = JSON.stringify([
    {
      signalId: "smoke-sig-json",
      topic: "群像权谋反转",
      heat: 88,
      sourceRef: "local:smoke-json",
      note: "JSON 本地导入",
    },
  ])
  await ui.setInputValue('[data-testid="market-radar-import-text"]', jsonPayload, "market-radar-import-text json")
  await ui.clickSelector('[data-testid="market-radar-import-merge"]', "market-radar-import-merge json")
  await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="market-radar-signal-smoke-sig-json"]\'))'),
    "MarketRadar JSON signal merged into UI list",
  )

  const initialUseInContext = await ui.evalJs(
    'Boolean(document.querySelector(\'[data-testid="market-radar-use-in-context"]\')?.checked)',
  )
  if (initialUseInContext) {
    await ui.clickSelector('[data-testid="market-radar-use-in-context"]', "market-radar-use-in-context off")
    await waitUntil(
      () => ui.evalJs('document.querySelector(\'[data-testid="market-radar-use-in-context"]\')?.checked === false'),
      "market-radar-use-in-context unchecked",
    )
  }
  await ui.clickSelector('[data-testid="market-radar-use-in-context"]', "market-radar-use-in-context on")
  await waitUntil(
    () => ui.evalJs('document.querySelector(\'[data-testid="market-radar-use-in-context"]\')?.checked === true'),
    "market-radar-use-in-context checked",
  )

  const marketRadarPath = path.join(bookBPath, ".novel", "market-radar.json")
  const persistedMarketRadar = await waitJsonFile(
    marketRadarPath,
    (data) =>
      data?.schemaVersion === 1 &&
      data?.useInContext === true &&
      Array.isArray(data?.signals) &&
      data.signals.some((sig) => String(sig?.topic || "").includes("古风悬疑当铺奇谈")) &&
      data.signals.some((sig) => sig?.signalId === "smoke-sig-json" && sig?.topic === "群像权谋反转") &&
      Array.isArray(data?.artifact?.signals) &&
      data.artifact.signals.length >= 2,
    ".novel/market-radar.json persisted with MD + JSON signals and useInContext=true",
  )
  assert.equal(persistedMarketRadar.schemaVersion, 1)

  await ui.navigateToView("wiki")
  await ui.navigateToView("marketRadar")
  await waitUntil(
    () =>
      ui.evalJs(
        'Boolean(document.querySelector(\'[data-testid="market-radar-signal-smoke-sig-json"]\') && document.querySelector(\'[data-testid="market-radar-use-in-context"]\')?.checked && document.querySelector(\'[data-testid="market-radar-health"]\'))',
      ),
    "MarketRadarView reloaded signals and health from disk after view switch",
  )
  await ui.assertNoSmokeErrors("MarketRadarView")
  log("[PASS] DESKTOP-E2E-12 (1/6) MarketRadarView local MD/JSON import + .novel/market-radar.json persistence")
}

function seedBookAnalysisSmokeFixtures(bookBPath) {
  const bookSmokeDir = path.join(bookBPath, "book-analysis", "book-smoke")
  const bookSmokeChaptersDir = path.join(bookSmokeDir, "chapters")
  fs.mkdirSync(bookSmokeChaptersDir, { recursive: true })
  const nowIso = new Date().toISOString()

  fs.writeFileSync(
    path.join(bookSmokeDir, "metadata.json"),
    JSON.stringify(
      {
        title: "雪夜试炼录",
        totalChapters: 1,
        totalWords: 86,
        sourceType: "file",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      null,
      2,
    ),
    "utf8",
  )
  fs.writeFileSync(
    path.join(bookSmokeChaptersDir, "ch001.md"),
    "---\ntitle: 第1章 雪夜当铺\norder: 1\nwordCount: 86\n---\n\n雪夜如墨，青石长街尽头的老当铺只悬着一盏昏黄灯笼，林砚将半枚青玉佩推过柜台，沈三掀开账册，指尖却在旧墨迹上停住。\n",
    "utf8",
  )
  fs.writeFileSync(
    path.join(bookSmokeDir, "recognized-characters.json"),
    JSON.stringify(
      [
        {
          id: "smoke-char-linyan",
          name: "林砚",
          category: "主角",
          importanceScore: 96,
          appearances: 5,
          chapterIndices: [0],
          aliases: ["阿砚"],
          sourceBook: bookSmokeDir,
        },
        {
          id: "smoke-char-shensan",
          name: "沈三",
          category: "配角",
          importanceScore: 82,
          appearances: 3,
          chapterIndices: [0],
          aliases: ["沈掌柜"],
          sourceBook: bookSmokeDir,
        },
      ],
      null,
      2,
    ),
    "utf8",
  )
}

async function openWorkstationViaPreseededBook(ui) {
  await ui.clickButtonByText("重新提取角色", { exact: true })
  await ui.clickButtonByText("已提取角色", { exact: true })
  await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="character-row-smoke-char-linyan"]\'))'),
    "CharacterSelectionPanel opened with smoke-char-linyan",
  )
  await ui.clickButtonByText(/^(?:返回章节|Back to chapters)$/i, { rootSelector: '[role="dialog"]' })
  await waitUntil(
    () => ui.evalJs('!document.querySelector(\'[data-testid="character-row-smoke-char-linyan"]\')'),
    "CharacterSelectionPanel dismissed back to ChapterSelectionPanel",
  )
  await ui.clickButtonByText("进入角色工作台", { exact: true })
  await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="station-draft-smoke-char-linyan"]\'))'),
    "CharacterWorkstationView opened with smoke-char-linyan tab",
  )
}

async function closeWorkstationAndChapterModal(ui) {
  await ui.clickSelector('[aria-label="关闭角色工作台"]', "close CharacterWorkstationOverlay")
  await waitUntil(
    () => ui.evalJs('!document.querySelector(\'[data-testid="station-draft-smoke-char-linyan"]\')'),
    "CharacterWorkstationOverlay closed",
  )
  await ui.clickButtonByText(/^(?:取消|关闭)$/, { exact: true, rootSelector: '[role="dialog"]' })
  await waitUntil(
    () => ui.evalJs('document.querySelectorAll(\'[role="dialog"]\').length === 0'),
    "ChapterSelectionPanel dialog closed",
  )
}

async function runBookAnalysisAndWorkstationSmoke(ui, bookBPath) {
  seedBookAnalysisSmokeFixtures(bookBPath)
  await ui.navigateToView("bookAnalysis")
  await waitUntil(
    () =>
      ui.evalJs(`
        const hasPanel = Boolean(document.querySelector('[data-testid="book-analysis-dismantling-panel"]'));
        const hasInput = Boolean(document.querySelector('[data-testid="dismantling-project-title-input"]'));
        const hasReextract = Array.from(document.querySelectorAll("button")).some((b) => (b.textContent || "").trim() === "重新提取角色");
        return hasPanel && hasInput && hasReextract;
      `),
    "BookAnalysisView hydrated with pre-seeded book-smoke and Dismantling panel",
  )

  const editedMemory = "开篇以青玉佩器物悬念切入双人试探（已修订）"
  await ui.setInputValue('[data-testid="dismantling-project-title-input"]', "雪夜拆文样本", "dismantling-project-title-input")
  await ui.setInputValue(
    '[data-testid="dismantling-source-text-input"]',
    "第1章 雪夜\n当铺风铃微响。\n\n第2章 暗牌\n旧账浮出水面。",
    "dismantling-source-text-input",
  )
  await ui.clickSelector('[data-testid="dismantling-import-text-btn"]', "dismantling-import-text-btn")

  const dismantlingLibraryPath = path.join(bookBPath, ".niko-buddy", "dismantling", "library.json")
  await waitJsonFile(
    dismantlingLibraryPath,
    (data) =>
      data?.version === 1 &&
      Array.isArray(data?.projects) &&
      data.projects[0]?.title === "雪夜拆文样本" &&
      Array.isArray(data.projects[0]?.chapters) &&
      data.projects[0].chapters.length === 2,
    ".niko-buddy/dismantling/library.json created with 2 chapters",
  )

  await ui.setInputValue(
    '[data-testid="dismantling-markdown-input"]',
    "## 可复用结构记忆\n- 开篇以器物悬念切入双人试探\n- 章末通过反常细节留出暗线钩子",
    "dismantling-markdown-input",
  )
  await ui.clickSelector('[data-testid="dismantling-extract-markdown-btn"]', "dismantling-extract-markdown-btn")
  await ui.clickSelector('[data-testid="dismantling-edit-memory-0"]', "dismantling-edit-memory-0")
  await ui.setInputValue('[data-testid="dismantling-edit-memory-input"]', editedMemory, "dismantling-edit-memory-input")
  await ui.clickSelector('[data-testid="dismantling-save-memory-btn"]', "dismantling-save-memory-btn")
  await waitUntil(
    () =>
      ui.evalJs(
        '(document.querySelector(\'[data-testid="dismantling-directive-preview"]\')?.innerText || "").includes(' +
          JSON.stringify(editedMemory) +
          ")",
      ),
    "dismantling-directive-preview updated with edited structureMemory",
  )

  await waitJsonFile(
    dismantlingLibraryPath,
    (data) =>
      data?.version === 1 &&
      data?.projects?.[0]?.useInChat === true &&
      data?.projects?.[0]?.title === "雪夜拆文样本" &&
      Array.isArray(data?.projects?.[0]?.chapters) &&
      data.projects[0].chapters.length === 2 &&
      Array.isArray(data?.projects?.[0]?.structureMemory) &&
      data.projects[0].structureMemory.includes(editedMemory),
    ".niko-buddy/dismantling/library.json persisted with edited structureMemory and useInChat=true",
  )

  await openWorkstationViaPreseededBook(ui)
  const linyanDraft = "定位：典当行少年掌眼\n欲望：查明青玉佩来历\n缺陷：过分执着旧案"
  const shensanDraft = "定位：城南当铺老掌柜\n欲望：守住旧账秘辛"
  await ui.setInputValue('[data-testid="station-draft-smoke-char-linyan"]', linyanDraft, "station-draft-smoke-char-linyan")
  await ui.clickSelector('[data-testid="workstation-tab-smoke-char-shensan"]', "workstation-tab-smoke-char-shensan")
  const shensanInitialDraft = await waitUntil(
    () =>
      ui.evalJs(`
        const el = document.querySelector('[data-testid="station-draft-smoke-char-shensan"]');
        return el ? { present: true, value: el.value } : null;
      `),
    "station-draft-smoke-char-shensan rendered",
  )
  assert.equal(shensanInitialDraft.value, "", "Expected isolated empty initial draft for smoke-char-shensan")
  await ui.setInputValue('[data-testid="station-draft-smoke-char-shensan"]', shensanDraft, "station-draft-smoke-char-shensan")
  await ui.clickSelector('[data-testid="workstation-tab-smoke-char-linyan"]', "workstation-tab-smoke-char-linyan")
  await waitUntil(
    () =>
      ui.evalJs(
        'document.querySelector(\'[data-testid="station-draft-smoke-char-linyan"]\')?.value === ' +
          JSON.stringify(linyanDraft),
      ),
    "smoke-char-linyan draft retained across tab switch",
  )

  const workstationPath = path.join(bookBPath, ".novel", "character-workstation.json")
  await waitJsonFile(
    workstationPath,
    (data) =>
      data?.entries?.["smoke-char-linyan"]?.draft === linyanDraft &&
      data?.entries?.["smoke-char-shensan"]?.draft === shensanDraft,
    ".novel/character-workstation.json saved drafts for both characters",
  )

  await ui.clickSelector('[data-testid="station-commit-btn-smoke-char-linyan"]', "station-commit-btn-smoke-char-linyan")
  await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="station-commit-confirm-action-smoke-char-linyan"]\'))'),
    "station-commit-confirm-action-smoke-char-linyan visible",
  )
  await ui.clickSelector(
    '[data-testid="station-commit-confirm-action-smoke-char-linyan"]',
    "station-commit-confirm-action-smoke-char-linyan",
  )
  await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="station-commit-notice-smoke-char-linyan"]\'))'),
    "station-commit-notice-smoke-char-linyan visible",
  )
  await waitJsonFile(
    workstationPath,
    (data) => Boolean(data?.entries?.["smoke-char-linyan"]?.committedAt),
    ".novel/character-workstation.json updated with committedAt for smoke-char-linyan",
  )

  const canonicalCharPathWiki = path.join(bookBPath, "wiki", "entities", "characters", "林砚.md")
  const canonicalCharPathQm = path.join(bookBPath, "QM", "entities", "characters", "林砚.md")
  const canonicalMarkdown = await waitUntil(() => {
    const resolvedCharPath = fs.existsSync(canonicalCharPathWiki)
      ? canonicalCharPathWiki
      : fs.existsSync(canonicalCharPathQm)
        ? canonicalCharPathQm
        : null
    if (!resolvedCharPath) return null
    const text = fs.readFileSync(resolvedCharPath, "utf8")
    return text.includes('name: "林砚"') &&
      text.includes('role: "典当行少年掌眼"') &&
      text.includes("- 欲望：查明青玉佩来历") &&
      text.includes("- 缺陷：过分执着旧案")
      ? text
      : null
  }, "wiki|QM/entities/characters/林砚.md committed with canonical frontmatter & traits")
  assert.ok(canonicalMarkdown.includes("林砚"))

  await closeWorkstationAndChapterModal(ui)
  await openWorkstationViaPreseededBook(ui)
  await waitUntil(
    () =>
      ui.evalJs(
        'document.querySelector(\'[data-testid="station-draft-smoke-char-linyan"]\')?.value === ' +
          JSON.stringify(linyanDraft),
      ),
    "CharacterWorkstation reloaded persisted draft from disk after reopen",
  )
  const workstationRect = await waitUntil(
    () =>
      ui.evalJs(`
        const panel = document.querySelector("#character-station-panel");
        const draftEl = document.querySelector('[data-testid="station-draft-smoke-char-linyan"]');
        if (!panel || !draftEl) return null;
        const pRect = panel.getBoundingClientRect();
        const dRect = draftEl.getBoundingClientRect();
        return pRect.width > 0 && pRect.height > 0 && dRect.width > 0 && dRect.height > 0
          ? { panelWidth: Math.round(pRect.width), panelHeight: Math.round(pRect.height), draftWidth: Math.round(dRect.width), draftHeight: Math.round(dRect.height) }
          : null;
      `),
    "CharacterWorkstationView non-zero bounding rect after reload",
  )
  assert.ok(workstationRect.panelWidth > 0 && workstationRect.panelHeight > 0)
  await closeWorkstationAndChapterModal(ui)

  await ui.navigateToView("wiki")
  await ui.navigateToView("bookAnalysis")
  await waitUntil(
    () =>
      ui.evalJs(
        '(document.querySelector(\'[data-testid="dismantling-directive-preview"]\')?.innerText || "").includes(' +
          JSON.stringify(editedMemory) +
          ")",
      ),
    "Dismantling directive reloaded after leaving and re-entering BookAnalysisView",
  )
  await ui.assertNoSmokeErrors("BookAnalysisView + CharacterWorkstationView")
  log("[PASS] DESKTOP-E2E-12 (2/6) BookAnalysisView dismantling + CharacterWorkstation draft/commit persistence")
}

async function runWorkflowEditorSmoke(ui, bookBPath) {
  await ui.navigateToView("workflowEditor")
  await waitUntil(
    () =>
      ui.evalJs(
        'Boolean(document.querySelector(\'[data-testid="workflow-editor-view"]\') && !document.querySelector(\'[data-testid="workflow-loading"]\'))',
      ),
    "WorkflowEditorView hydrated",
  )

  const p0Lock = await ui.evalJs(`
    const cb = document.querySelector('[data-testid="workflow-p0-consistency-checkbox"]');
    return cb ? { checked: Boolean(cb.checked), disabled: Boolean(cb.disabled) } : null;
  `)
  assert.deepEqual(p0Lock, { checked: true, disabled: true }, `Expected P0 consistency lock checked & disabled, got ${JSON.stringify(p0Lock)}`)

  await ui.setSelectValue('[data-testid="workflow-mode-select"]', "strict", "workflow-mode-select")
  await ui.setSelectValue('[data-testid="workflow-stage-consensus"]', "enabled", "workflow-stage-consensus")
  await ui.setSelectValue('[data-testid="workflow-stage-polish"]', "disabled", "workflow-stage-polish")

  const stageDisabledBefore = await ui.evalJs(
    'Boolean(document.querySelector(\'[data-testid="workflow-disable-stage-pre_outline_soft_gate"]\')?.checked)',
  )
  if (!stageDisabledBefore) {
    await ui.clickSelector(
      '[data-testid="workflow-disable-stage-pre_outline_soft_gate"]',
      "workflow-disable-stage-pre_outline_soft_gate",
    )
    await waitUntil(
      () =>
        ui.evalJs(
          'document.querySelector(\'[data-testid="workflow-disable-stage-pre_outline_soft_gate"]\')?.checked === true',
        ),
      "workflow-disable-stage-pre_outline_soft_gate checked",
    )
  }

  await ui.setInputValue(
    '[data-testid="workflow-chapter-extra-instructions"]',
    "保持雪夜冷峻压迫感",
    "workflow-chapter-extra-instructions",
  )
  await ui.clickSelector('[data-testid="workflow-save-config"]', "workflow-save-config")
  await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="workflow-config-status"]\'))'),
    "workflow-config-status visible",
  )

  const workflowConfigPath = path.join(bookBPath, ".novel", "workflow-config.json")
  await waitJsonFile(
    workflowConfigPath,
    (data) =>
      data?.version === 1 &&
      data?.workflowModeOverride === "strict" &&
      data?.stageSettings?.consensusEnabled === true &&
      data?.stageSettings?.literaryPolishAfterGate === false &&
      Array.isArray(data?.disabledSkillStages) &&
      data.disabledSkillStages.includes("pre_outline_soft_gate") &&
      data?.templateOverrides?.chapterExtraInstructions === "保持雪夜冷峻压迫感" &&
      data?.consistencyHardGateLocked === true,
    ".novel/workflow-config.json persisted with strict mode, stage flags, and consistencyHardGateLocked=true",
  )

  await ui.navigateToView("wiki")
  await ui.navigateToView("workflowEditor")
  await waitUntil(
    () =>
      ui.evalJs(`
        if (document.querySelector('[data-testid="workflow-loading"]')) return false;
        const mode = document.querySelector('[data-testid="workflow-mode-select"]')?.value;
        const extra = document.querySelector('[data-testid="workflow-chapter-extra-instructions"]')?.value;
        const cb = document.querySelector('[data-testid="workflow-p0-consistency-checkbox"]');
        return mode === "strict" && extra === "保持雪夜冷峻压迫感" && Boolean(cb?.checked && cb?.disabled);
      `),
    "WorkflowEditorView reloaded strict mode & P0 lock from disk after view switch",
  )
  await ui.assertNoSmokeErrors("WorkflowEditorView")
  log("[PASS] DESKTOP-E2E-12 (3/6) WorkflowEditorView P0 consistency lock + .novel/workflow-config.json persistence")
}

async function runStyleEngineSmoke(ui, bookBPath) {
  await ui.navigateToView("styleEngine")
  await waitUntil(
    () =>
      ui.evalJs(
        'Boolean(document.querySelector(\'[data-testid="style-engine-view"]\') && document.querySelector(\'[data-testid="preset-empty-new-btn"], [data-testid="preset-new-btn"]\'))',
      ),
    "StyleEngineView hydrated",
  )

  await ui.clickSelector('[data-testid="preset-empty-new-btn"], [data-testid="preset-new-btn"]', "new style preset button")
  await waitUntil(() => ui.evalJs('Boolean(document.querySelector(\'[data-testid="preset-form"]\'))'), "preset-form visible")

  await ui.setInputValue('[data-testid="preset-input-name"]', "雪夜冷峻文风", "preset-input-name")
  await ui.setInputValue('[data-testid="preset-input-source-book"]', "雪夜试炼录", "preset-input-source-book")
  await ui.setInputValue('[data-testid="preset-input-constitution"]', "少用修饰语，短句推进，克制留白。", "preset-input-constitution")
  await ui.setInputValue('[data-testid="preset-input-narrative-voice"]', "第三人称限知冷视角", "preset-input-narrative-voice")
  await ui.setInputValue('[data-testid="preset-input-punctuation-style"]', "句读利落，慎用感叹号", "preset-input-punctuation-style")
  await ui.clickSelector('[data-testid="preset-save-btn"]', "preset-save-btn")

  await waitUntil(
    () =>
      ui.evalJs(`
        const preview = document.querySelector('[data-testid="style-preview"]')?.innerText || "";
        const guide = document.querySelector('[data-testid="style-voice-guide-preview"]')?.innerText || "";
        return preview.includes("雪夜冷峻文风") && guide.includes("句读利落，慎用感叹号");
      `),
    "style-preview and style-voice-guide-preview rendered",
  )

  await waitUntil(
    () =>
      ui.evalJs(`
        const items = Array.from(document.querySelectorAll('[data-testid="style-item"]'));
        const target = items.find((item) => (item.innerText || "").includes("雪夜冷峻文风"));
        const sw = target?.querySelector('input[role="switch"]');
        return Boolean(sw && !sw.disabled);
      `),
    "style preset switch ready",
  )
  await ui.evalJs(`
    const items = Array.from(document.querySelectorAll('[data-testid="style-item"]'));
    const target = items.find((item) => (item.innerText || "").includes("雪夜冷峻文风"));
    const sw = target?.querySelector('input[role="switch"]');
    if (sw && sw.getAttribute("aria-checked") !== "true") {
      sw.click();
    }
    return Boolean(sw);
  `)
  await waitUntil(
    () =>
      ui.evalJs(`
        const items = Array.from(document.querySelectorAll('[data-testid="style-item"]'));
        const target = items.find((item) => (item.innerText || "").includes("雪夜冷峻文风"));
        return target?.querySelector('input[role="switch"]')?.getAttribute("aria-checked") === "true";
      `),
    "style preset switch enabled",
  )

  const writingStylePath = path.join(bookBPath, ".niko-buddy", "writing-style.json")
  await waitJsonFile(
    writingStylePath,
    (data) =>
      data?.version === 1 &&
      typeof data?.enabledStyleId === "string" &&
      data.enabledStyleId.length > 0 &&
      Array.isArray(data?.styles) &&
      data.styles.some(
        (s) => s?.id === data.enabledStyleId && s?.name === "雪夜冷峻文风" && s?.sourceBook === "雪夜试炼录",
      ),
    ".niko-buddy/writing-style.json persisted with enabledStyleId",
  )

  // SPEC-W4-06: 补充临时次要预设的 Update (preset-edit-btn) 与 Delete (preset-delete-btn) 往返核验，并保留“雪夜冷峻文风”作切页重载核验
  await ui.clickSelector('[data-testid="preset-new-btn"]', "new temporary secondary preset")
  await waitUntil(() => ui.evalJs('Boolean(document.querySelector(\'[data-testid="preset-form"]\'))'), "secondary preset-form visible")
  await ui.setInputValue('[data-testid="preset-input-name"]', "雪夜临时对照文风", "secondary preset name")
  await ui.setInputValue('[data-testid="preset-input-source-book"]', "对照样本", "secondary preset sourceBook")
  await ui.setInputValue('[data-testid="preset-input-constitution"]', "临时待修订约束", "secondary preset constitution")
  await ui.clickSelector('[data-testid="preset-save-btn"]', "save secondary preset")
  await waitUntil(
    () => ui.evalJs('(document.querySelector(\'[data-testid="style-preview"]\')?.innerText || "").includes("雪夜临时对照文风")'),
    "secondary preset rendered in style-preview",
  )
  await waitJsonFile(
    writingStylePath,
    (data) => Array.isArray(data?.styles) && data.styles.length >= 2 && data.styles.some((s) => s?.name === "雪夜临时对照文风"),
    ".niko-buddy/writing-style.json persisted secondary preset",
  )

  await ui.clickSelector('[data-testid="preset-edit-btn"]', "edit secondary preset")
  await waitUntil(() => ui.evalJs('Boolean(document.querySelector(\'[data-testid="preset-form"]\'))'), "edit preset-form visible")
  await ui.setInputValue('[data-testid="preset-input-name"]', "雪夜临时对照文风·已修订", "updated secondary preset name")
  await ui.setInputValue('[data-testid="preset-input-punctuation-style"]', "修订后标点规范", "updated secondary punctuationStyle")
  await ui.clickSelector('[data-testid="preset-save-btn"]', "save updated secondary preset")
  await waitUntil(
    () =>
      ui.evalJs(`
        const preview = document.querySelector('[data-testid="style-preview"]')?.innerText || "";
        const guide = document.querySelector('[data-testid="style-voice-guide-preview"]')?.innerText || "";
        return preview.includes("雪夜临时对照文风·已修订") && guide.includes("修订后标点规范");
      `),
    "updated secondary preset rendered in style-preview and style-voice-guide-preview",
  )
  await waitJsonFile(
    writingStylePath,
    (data) =>
      Array.isArray(data?.styles) &&
      data.styles.some(
        (s) => s?.name === "雪夜临时对照文风·已修订" && s?.profile?.voiceStyleGuide?.punctuationStyle === "修订后标点规范",
      ),
    ".niko-buddy/writing-style.json persisted updated secondary preset",
  )

  await ui.clickSelector('[data-testid="preset-delete-btn"]', "delete updated secondary preset")
  await waitUntil(
    () =>
      ui.evalJs(`
        const listText = document.querySelector('[data-testid="style-list"]')?.innerText || "";
        const previewText = document.querySelector('[data-testid="style-preview"]')?.innerText || "";
        return !listText.includes("雪夜临时对照文风·已修订") && previewText.includes("雪夜冷峻文风");
      `),
    "updated secondary preset deleted from style-list and 雪夜冷峻文风 restored",
  )
  await waitJsonFile(
    writingStylePath,
    (data) =>
      Array.isArray(data?.styles) &&
      data.styles.length === 1 &&
      data.styles[0]?.id === data?.enabledStyleId &&
      data.styles[0]?.name === "雪夜冷峻文风",
    ".niko-buddy/writing-style.json removed secondary preset and preserved enabled 雪夜冷峻文风",
  )

  await ui.clickSelector('[data-testid="tab-exemplars"]', "tab-exemplars")
  await waitUntil(() => ui.evalJs('Boolean(document.querySelector(\'[data-testid="exemplars-panel"]\'))'), "exemplars-panel visible")
  await ui.clickSelector('[data-testid="exemplar-new-btn"]', "exemplar-new-btn")
  await waitUntil(() => ui.evalJs('Boolean(document.querySelector(\'[data-testid="exemplar-form"]\'))'), "exemplar-form visible")

  await ui.setSelectValue('[data-testid="exemplar-input-mark-type"]', "pacing", "exemplar-input-mark-type")
  await ui.setInputValue('[data-testid="exemplar-input-chapter-id"]', "ch001", "exemplar-input-chapter-id")
  await ui.setInputValue('[data-testid="exemplar-input-text"]', "风雪砸在木窗棂上，他只掀开半页旧账。", "exemplar-input-text")
  await ui.setInputValue('[data-testid="exemplar-input-note"]', "开篇短句定调", "exemplar-input-note")
  await ui.clickSelector('[data-testid="exemplar-save-btn"]', "exemplar-save-btn")

  await waitUntil(
    () =>
      ui.evalJs(
        '(document.querySelector(\'[data-testid="exemplar-list"]\')?.innerText || "").includes("风雪砸在木窗棂上")',
      ),
    "exemplar item rendered in exemplar-list",
  )

  const styleExemplarsPath = path.join(bookBPath, ".novel", "style-exemplars.json")
  await waitJsonFile(
    styleExemplarsPath,
    (data) => {
      const items = Array.isArray(data) ? data : data?.exemplars
      return (
        Array.isArray(items) &&
        items.some(
          (item) =>
            item?.chapterId === "ch001" &&
            item?.markType === "pacing" &&
            item?.text === "风雪砸在木窗棂上，他只掀开半页旧账。" &&
            item?.note === "开篇短句定调",
        )
      )
    },
    ".novel/style-exemplars.json persisted with pacing exemplar",
  )

  await ui.navigateToView("wiki")
  await ui.navigateToView("styleEngine")
  await waitUntil(
    () => ui.evalJs('(document.querySelector(\'[data-testid="style-preview"]\')?.innerText || "").includes("雪夜冷峻文风")'),
    "StyleEngineView reloaded preset from disk",
  )
  await ui.clickSelector('[data-testid="tab-exemplars"]', "tab-exemplars reload check")
  await waitUntil(
    () =>
      ui.evalJs(
        'Array.from(document.querySelectorAll(\'[data-testid="exemplar-item"]\')).some((el) => (el.innerText || "").includes("风雪砸在木窗棂上"))',
      ),
    "StyleEngineView reloaded exemplar from disk",
  )
  await ui.assertNoSmokeErrors("StyleEngineView")
  log("[PASS] DESKTOP-E2E-12 (4/6) StyleEngineView presets (.niko-buddy/writing-style.json) + exemplars (.novel/style-exemplars.json) persistence")
}

async function expandDiagnosticsAuditSection(ui) {
  await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="diagnostics-center"]\') && document.querySelector(\'[data-testid="diagnostics-audit-section"] > summary\'))'),
    "DiagnosticsCenter audit section summary rendered",
  )
  const isAlreadyOpen = await ui.evalJs('Boolean(document.querySelector(\'[data-testid="diagnostics-audit-section"]\')?.open)')
  if (!isAlreadyOpen) {
    await ui.clickSelector('[data-testid="diagnostics-audit-section"] > summary', "expand diagnostics-audit-section")
  }
  await waitUntil(
    () =>
      ui.evalJs(
        'Boolean(document.querySelector(\'[data-testid="diagnostics-audit-section"]\')?.open && document.querySelector(\'[data-testid="prompt-registry-panel"]\'))',
      ),
    "PromptRegistryPanel expanded inside DiagnosticsCenter",
  )
}

async function runPromptRegistrySmoke(ui, bookBPath) {
  await ui.navigateToView("diagnosticsCenter")
  await expandDiagnosticsAuditSection(ui)

  await ui.clickSelector('[data-testid="prompt-override-toggle-outlineGeneration"]', "toggle outlineGeneration override")
  const outlineDefault = await waitUntil(
    () => ui.evalJs('document.querySelector(\'[data-testid="prompt-override-editor-outlineGeneration"]\')?.value || null'),
    "outlineGeneration override editor opened",
  )
  await ui.setInputValue(
    '[data-testid="prompt-override-editor-outlineGeneration"]',
    `${outlineDefault}\n# SMOKE_OUTLINE_GENRE={{genre}}`,
    "prompt-override-editor-outlineGeneration",
  )
  await ui.setInputValue(
    '[data-testid="prompt-override-var-outlineGeneration-genre"]',
    "古风雪夜悬疑",
    "prompt-override-var-outlineGeneration-genre",
  )
  await waitUntil(
    () =>
      ui.evalJs(
        '(document.querySelector(\'[data-testid="prompt-override-preview-outlineGeneration"]\')?.innerText || "").includes("SMOKE_OUTLINE_GENRE=古风雪夜悬疑")',
      ),
    "outlineGeneration live variable interpolation preview updated",
  )
  await ui.clickSelector('[data-testid="prompt-override-save-outlineGeneration"]', "save outlineGeneration override")
  await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="prompt-override-badge-outlineGeneration"]\'))'),
    "outlineGeneration override badge visible",
  )

  const promptOverridesPath = path.join(bookBPath, ".novel", "prompt-overrides.json")
  await waitJsonFile(
    promptOverridesPath,
    (data) =>
      data?.version === 1 &&
      Boolean(data?.overrides?.outlineGeneration?.template?.includes("SMOKE_OUTLINE_GENRE={{genre}}")),
    ".novel/prompt-overrides.json persisted outlineGeneration override",
  )

  await ui.clickSelector('[data-testid="prompt-override-reset-outlineGeneration"]', "reset outlineGeneration override")
  await waitUntil(
    () => ui.evalJs('!document.querySelector(\'[data-testid="prompt-override-badge-outlineGeneration"]\')'),
    "outlineGeneration override badge cleared after reset",
  )
  await waitJsonFile(
    promptOverridesPath,
    (data) => data?.version === 1 && !data?.overrides?.outlineGeneration,
    ".novel/prompt-overrides.json removed outlineGeneration after reset",
  )

  // SPEC-W4-06: 核验 legacy 条目徽标/提示及活跃条目 deepChapterDraft 的保存与持久化
  const hasLegacyBadge = await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="prompt-override-legacy-badge-chapterGeneration"]\'))'),
    "chapterGeneration legacy badge visible",
  )
  assert.ok(hasLegacyBadge)
  await ui.clickSelector('[data-testid="prompt-override-toggle-chapterGeneration"]', "toggle chapterGeneration override")
  await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="prompt-override-legacy-note-chapterGeneration"]\'))'),
    "chapterGeneration legacy note visible",
  )
  const chapterDefault = await waitUntil(
    () => ui.evalJs('document.querySelector(\'[data-testid="prompt-override-editor-chapterGeneration"]\')?.value || null'),
    "chapterGeneration override editor opened",
  )
  await ui.setInputValue(
    '[data-testid="prompt-override-editor-chapterGeneration"]',
    `${chapterDefault}\n# SMOKE_CHAPTER_OVERRIDE: 雪夜节奏控制`,
    "prompt-override-editor-chapterGeneration",
  )
  await waitUntil(
    () =>
      ui.evalJs(
        '(document.querySelector(\'[data-testid="prompt-override-preview-chapterGeneration"]\')?.innerText || "").includes("SMOKE_CHAPTER_OVERRIDE: 雪夜节奏控制")',
      ),
    "chapterGeneration override live preview updated",
  )
  await ui.clickSelector('[data-testid="prompt-override-save-chapterGeneration"]', "save chapterGeneration override")
  await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="prompt-override-badge-chapterGeneration"]\'))'),
    "chapterGeneration override badge visible",
  )

  await ui.clickSelector('[data-testid="prompt-override-toggle-deepChapterDraft"]', "toggle active deepChapterDraft override")
  const deepDraftDefault = await waitUntil(
    () =>
      ui.evalJs(`
        const editor = document.querySelector('[data-testid="prompt-override-editor-deepChapterDraft"]');
        const prefixNote = document.querySelector('[data-testid="prompt-override-prefix-note-deepChapterDraft"]');
        const legacyBadge = document.querySelector('[data-testid="prompt-override-legacy-badge-deepChapterDraft"]');
        return editor && prefixNote && !legacyBadge ? editor.value : null;
      `),
    "active deepChapterDraft editor + prefix note opened without legacy badge",
  )
  await ui.setInputValue(
    '[data-testid="prompt-override-editor-deepChapterDraft"]',
    `${deepDraftDefault}\n# SMOKE_DEEP_DRAFT={{chapterNumber}}`,
    "prompt-override-editor-deepChapterDraft",
  )
  await ui.setInputValue(
    '[data-testid="prompt-override-var-deepChapterDraft-chapterNumber"]',
    "3",
    "prompt-override-var-deepChapterDraft-chapterNumber",
  )
  await waitUntil(
    () =>
      ui.evalJs(
        '(document.querySelector(\'[data-testid="prompt-override-preview-deepChapterDraft"]\')?.innerText || "").includes("SMOKE_DEEP_DRAFT=3")',
      ),
    "deepChapterDraft live variable interpolation preview updated",
  )
  await ui.clickSelector('[data-testid="prompt-override-save-deepChapterDraft"]', "save deepChapterDraft override")
  await waitUntil(
    () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="prompt-override-badge-deepChapterDraft"]\'))'),
    "deepChapterDraft override badge visible",
  )

  await waitJsonFile(
    promptOverridesPath,
    (data) =>
      data?.version === 1 &&
      !data?.overrides?.outlineGeneration &&
      Boolean(data?.overrides?.chapterGeneration?.template?.includes("SMOKE_CHAPTER_OVERRIDE: 雪夜节奏控制")) &&
      Boolean(data?.overrides?.deepChapterDraft?.template?.includes("SMOKE_DEEP_DRAFT={{chapterNumber}}")),
    ".novel/prompt-overrides.json persisted chapterGeneration and active deepChapterDraft overrides",
  )

  await ui.navigateToView("wiki")
  await ui.navigateToView("diagnosticsCenter")
  await expandDiagnosticsAuditSection(ui)
  await waitUntil(
    () =>
      ui.evalJs(
        'Boolean(document.querySelector(\'[data-testid="prompt-override-badge-chapterGeneration"]\') && document.querySelector(\'[data-testid="prompt-override-badge-deepChapterDraft"]\') && !document.querySelector(\'[data-testid="prompt-override-badge-outlineGeneration"]\'))',
      ),
    "PromptRegistryPanel reloaded chapterGeneration and deepChapterDraft badges from disk after view switch",
  )
  const promptPanelRect = await waitUntil(
    () =>
      ui.evalJs(`
        const panel = document.querySelector('[data-testid="prompt-registry-panel"]');
        if (!panel) return null;
        const r = panel.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { width: Math.round(r.width), height: Math.round(r.height) } : null;
      `),
    "PromptRegistryPanel non-zero bounding rect after view reload",
  )
  assert.ok(promptPanelRect.width > 0 && promptPanelRect.height > 0)
  await ui.assertNoSmokeErrors("DiagnosticsCenter -> PromptRegistryPanel")
  log("[PASS] DESKTOP-E2E-12 (5/6) PromptRegistryPanel save/reset/preview + legacy badge + active deepChapterDraft persistence")
}

async function runWave4StudiosSmoke(ui, bookBPath) {
  await runMarketRadarSmoke(ui, bookBPath)
  await runBookAnalysisAndWorkstationSmoke(ui, bookBPath)
  await runWorkflowEditorSmoke(ui, bookBPath)
  await runStyleEngineSmoke(ui, bookBPath)
  await runPromptRegistrySmoke(ui, bookBPath)
}

async function runModuleHeatmapSmoke(ui) {
  await ui.navigateToView("mainControl")
  await ui.clickSelector('[data-testid="main-control-heatmap"]', "main-control-heatmap")
  await waitUntil(
    () =>
      ui.evalJs(
        'Boolean(document.querySelector(\'[data-testid="module-heatmap-view"]\') && document.querySelector(\'[data-testid="heatmap-unwired"]\'))',
      ),
    "ModuleHeatmapView rendered",
  )
  const unwiredText = await ui.evalJs('document.querySelector(\'[data-testid="heatmap-unwired"]\')?.innerText || ""')
  assert.ok(
    String(unwiredText).includes("全部模块都在用"),
    `Expected [data-testid="heatmap-unwired"] to contain "全部模块都在用", got ${JSON.stringify(unwiredText)}`,
  )
  await assertViewHealthy(ui, "moduleHeatmap")
  log('[PASS] DESKTOP-E2E-12 (6/6) ModuleHeatmapView zero unwired modules ("全部模块都在用") + geometry & error guard verified')
}

async function runPipelineMotionSmoke(ui) {
  await ui.navigateToView("workbench", 15000)
  await waitUntil(
    () =>
      ui.evalJs(
        `Boolean(document.querySelector('[data-testid="workbench-view"]') && document.querySelector('details[data-testid="workbench-dev-views"]'))`,
      ),
    "WorkbenchView and workbench-dev-views rendered",
    15000,
  )
  const devCardReady = await waitUntil(
    () =>
      ui.evalJs(`
        const details = document.querySelector('details[data-testid="workbench-dev-views"]');
        if (!details) return false;
        if (!details.open) {
          const summary = details.querySelector("summary");
          if (!summary) return false;
          summary.scrollIntoView({ block: "nearest", inline: "nearest" });
          summary.click();
          return false;
        }
        return Boolean(details.querySelector('[data-workbench-card="pipelineMotion"]'));
      `),
    "expand workbench-dev-views for pipelineMotion",
    15000,
  )
  assert.equal(devCardReady, true, "Failed to expand details[data-testid=\"workbench-dev-views\"]")

  await ui.clickSelector('[data-workbench-card="pipelineMotion"]', "workbench pipelineMotion card")
  await waitUntil(
    () =>
      ui.evalJs(`
        const eb = (${ERROR_BOUNDARY_DETECT_EXPR})(document);
        if (eb?.triggered) return true;
        const view = document.querySelector('[data-testid="pipeline-motion-view"]');
        if (!view) return false;
        if (document.querySelector('[data-testid="motion-view-loading"]')) return false;
        return Boolean(document.querySelector('[data-testid="pipeline-motion-panel"]'));
      `),
    "PipelineMotionView settled",
    15000,
    100,
  )
  const motionLoadError = await ui.evalJs(
    `document.querySelector('[data-testid="motion-load-error"]')?.textContent || null`,
  )
  assert.equal(motionLoadError, null, `Unexpected PipelineMotionView load error: ${motionLoadError}`)
  await assertViewHealthy(ui, "pipelineMotion")
  log("[PASS] Non-sidebar route workbench -> details[workbench-dev-views] -> pipelineMotion verified")
}

async function main() {
  if (shouldBuild && skipBuild) {
    throw new Error("Cannot pass both --build and --skip-build.")
  }
  if (releaseProductionMode) {
    await runReleaseProductionSmoke()
    return
  }

  // Always assert required localhost ports are free BEFORE build or spawn
  await assertPortAvailable(MCP_HTTP_PORT, "MCP HTTP server")
  await assertPortAvailable(wsPort, "mcp-bridge WebSocket")

  const preflightBeforeBuild = inspectBinaryMcpTestFeatures(binaryPath)
  if (shouldBuild) {
    buildMcpTestBinary()
  } else if (!skipBuild) {
    if (!preflightBeforeBuild.exists) {
      log(`debug binary missing at ${binaryPath}; building with --features mcp-test and scripts/tauri.mcp-test.conf.json...`)
      buildMcpTestBinary()
    } else if (!preflightBeforeBuild.isReady) {
      log(
        `existing binary at ${binaryPath} lacks required mcp-test features (${preflightBeforeBuild.missing.join(", ")}); rebuilding with --features mcp-test and scripts/tauri.mcp-test.conf.json...`,
      )
      buildMcpTestBinary()
    }
  } else {
    if (!preflightBeforeBuild.exists) {
      throw new Error(
        `Tauri debug binary not found at ${binaryPath} (missing ${SMOKE_IDENTIFIER} / mcp-bridge). Run with --build or npm run test:desktop-smoke first.`,
      )
    }
    if (!preflightBeforeBuild.isReady) {
      throw new Error(
        `Binary preflight failed for ${binaryPath}: missing ${preflightBeforeBuild.missing.join(", ")} (binary was likely overwritten by cargo test or built without --features mcp-test / scripts/tauri.mcp-test.conf.json). Run with --build or npm run test:desktop-smoke first.`,
      )
    }
  }

  const postBuildPreflight = inspectBinaryMcpTestFeatures(binaryPath)
  if (!postBuildPreflight.exists || !postBuildPreflight.isReady) {
    throw new Error(
      `Tauri mcp-test binary verification failed at ${binaryPath}: missing ${postBuildPreflight.missing.join(", ")}. Run with --build or npm run test:desktop-smoke.`,
    )
  }
  log(
    `binary preflight ok (${SMOKE_IDENTIFIER}=${postBuildPreflight.smokeIdentifier}, mcp-bridge=${postBuildPreflight.mcpBridge}, mcp-test-cap=${postBuildPreflight.mcpTestCap})`,
  )

  await assertPortAvailable(MCP_HTTP_PORT, "MCP HTTP server")
  await assertPortAvailable(wsPort, "mcp-bridge WebSocket")

  cleanupHostSmokeDirs()

  // Windows CI runner 的 os.tmpdir() 可能含 8.3 短路径（如 RUNNER~1），与 DOM 规范长路径对比会失配。
  const tempRoot = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "niko-desktop-smoke-")),
  )
  const webviewDataDir = path.join(tempRoot, "webview2-data")
  const workspaceDir = path.join(tempRoot, "workspace")
  const isolatedHome = path.join(tempRoot, "home")
  const isolatedRoaming = path.join(isolatedHome, "AppData", "Roaming")
  const isolatedLocal = path.join(isolatedHome, "AppData", "Local")
  const isolatedLocalLow = path.join(isolatedHome, "AppData", "LocalLow")
  const uiBooksDir = path.join(tempRoot, "ui-books")
  const probeRootDir = path.join(tempRoot, "probe-root")
  const trustedBooksDir = path.join(tempRoot, "trusted-books")
  const untrustedBooksDir = path.join(tempRoot, "untrusted-books")

  for (const dir of [
    webviewDataDir,
    workspaceDir,
    isolatedHome,
    isolatedRoaming,
    isolatedLocal,
    isolatedLocalLow,
    uiBooksDir,
    probeRootDir,
    trustedBooksDir,
    untrustedBooksDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  const childEnv = { ...process.env }
  for (const key of LLM_KEY_ENV_VARS) {
    delete childEnv[key]
  }
  childEnv.WEBVIEW2_USER_DATA_FOLDER = webviewDataDir
  childEnv.APPDATA = isolatedRoaming
  childEnv.LOCALAPPDATA = isolatedLocal
  childEnv.USERPROFILE = isolatedHome
  childEnv.HOME = isolatedHome

  const childState = { exited: false, expectedExit: false, code: null, signal: null, logs: "" }
  let child = null
  let ws = null
  let abortPendingRpcs = null

  try {
    log(`launching ${binaryPath} (isolated tempRoot=${tempRoot})...`)
    child = spawn(binaryPath, [], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
      env: childEnv,
    })
    child.stdout?.on("data", (chunk) => {
      childState.logs += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk) => {
      childState.logs += chunk.toString("utf8")
    })
    child.on("exit", (code, signal) => {
      childState.exited = true
      childState.code = code
      childState.signal = signal
      const tail = childState.logs.slice(-1500)
      if (!childState.expectedExit) {
        abortPendingRpcs?.(
          `Tauri process exited unexpectedly (code=${code}, signal=${signal})${tail ? `\nRecent logs:\n${tail}` : ""}`,
        )
      }
      try {
        if (ws && ws.readyState < 2) ws.close()
      } catch {
        // ignore close errors on exited child
      }
    })

    const wsUrl = `ws://127.0.0.1:${wsPort}`
    ws = await connectWebSocket(wsUrl, childState, 45000)
    const callBridge = createRpcClient(ws, childState)
    abortPendingRpcs = callBridge.abortAll
    const ui = createWebviewDriver(callBridge)

    // 1. Poll until main WebView2 window is registered and inspect its geometry
    // WebView2 cold initialization with an isolated user-data dir on busy Windows CI runners
    // can occasionally exceed 20s after mcp-bridge WebSocket comes up during plugin setup.
    let windows = []
    let lastWindowsInfo = null
    const winDeadline = Date.now() + 60000
    while (Date.now() < winDeadline) {
      const windowsInfo = await callBridge("list_windows")
      lastWindowsInfo = windowsInfo
      windows = Array.isArray(windowsInfo) ? windowsInfo : windowsInfo?.windows ?? []
      if (windows.length >= 1) break
      await sleep(250)
    }
    const recentBootLogs = childState.logs.slice(-1500)
    assert.ok(
      windows.length >= 1,
      `Timed out waiting for >= 1 open Tauri window (lastWindowsInfo=${JSON.stringify(lastWindowsInfo)})${recentBootLogs ? `\nRecent logs:\n${recentBootLogs}` : ""}`,
    )
    const winInfo = await callBridge("get_window_info", { windowLabel: "main" })
    assert.match(String(winInfo?.title ?? ""), /Niko Buddy/i, `Unexpected window title: ${JSON.stringify(winInfo)}`)
    assert.ok(Number(winInfo?.width) > 0 && Number(winInfo?.height) > 0, `Invalid window size: ${JSON.stringify(winInfo)}`)
    log(`[PASS] 1/12 window booted ("${winInfo.title}", ${winInfo.width}x${winInfo.height})`)

    // 2. Poll real React DOM mount & __TAURI__ IPC bridge availability, then inject window.__smokeErrors
    let domState = null
    let lastDomRes = null
    const domDeadline = Date.now() + 25000
    while (Date.now() < domDeadline) {
      try {
        const res = await callBridge("execute_js", {
          windowLabel: "main",
          script: `
            const root = document.getElementById("root");
            const invokeFn = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke;
            const bodyText = document.body?.innerText || "";
            const eb = (${ERROR_BOUNDARY_DETECT_EXPR})(document);
            return {
              hasRoot: Boolean(root),
              childCount: root ? root.childElementCount : 0,
              textLen: root ? (root.innerText || "").trim().length : 0,
              hasInvoke: typeof invokeFn === "function",
              bodyText,
              hasErrorBoundary: Boolean(eb?.triggered),
              errorSnippet: eb?.snippet ?? null,
            };
          `,
        })
        lastDomRes = res
        const data = res && typeof res === "object" && "data" in res ? res.data : res
        if (res?.success !== false && data?.childCount > 0 && data?.hasInvoke) {
          domState = data
          break
        }
      } catch (err) {
        if (err && err.fatal) throw err
        lastDomRes = { thrown: err?.message || String(err) }
      }
      await sleep(400)
    }
    assert.ok(
      domState,
      `Timed out waiting for React #root mount and __TAURI__.core.invoke in WebView2. Last response: ${JSON.stringify(lastDomRes)}; Recent logs:\n${childState.logs.slice(-1500)}`,
    )
    assert.equal(
      domState.hasErrorBoundary,
      false,
      `Unexpected ErrorBoundary UI on startup: ${domState.errorSnippet || domState.bodyText}`,
    )
    const guardInfo = await ui.installErrorGuard()
    assert.equal(guardInfo?.installed, true, "Failed to install window.__smokeErrors listener")
    log(`[PASS] 2/12 React WebView2 mounted (children=${domState.childCount}, textLen=${domState.textLen}, invoke=true)`)

    // 3. Real Rust IPC: app_lock_state
    const lockState = await ui.invokeFromWebview("app_lock_state")
    assert.ok(
      typeof lockState === "string" && ["not_configured", "locked", "unlocked"].includes(lockState),
      `Unexpected app_lock_state: ${JSON.stringify(lockState)}`,
    )
    log(`[PASS] 3/12 Rust IPC app_lock_state -> ${lockState}`)

    // 4. Real Rust IPC: antigravity_acp_status
    const acpStatus = await ui.invokeFromWebview("antigravity_acp_status")
    assert.equal(typeof acpStatus, "object", `Expected object from antigravity_acp_status, got ${typeof acpStatus}`)
    assert.ok(acpStatus !== null, "antigravity_acp_status returned null")
    log(`[PASS] 4/12 Rust IPC antigravity_acp_status -> keys=${Object.keys(acpStatus).join(",")}`)

    // 5. Real Rust IPC: get_device_fingerprint_cmd
    const fingerprint = await ui.invokeFromWebview("get_device_fingerprint_cmd")
    assert.equal(typeof fingerprint, "string", "Expected string device fingerprint")
    assert.ok(fingerprint.trim().length >= 8, `Unexpected short fingerprint: ${fingerprint}`)
    log(`[PASS] 5/12 Rust IPC get_device_fingerprint_cmd -> len=${fingerprint.length}`)

    // 6. Real Rust IPC: FsScope pre-bind fail-closed guards (unbound workspaceDir + protected app_data_dir/app_config_dir)
    const expectFsScopeDenied = async (label, cmd, invokeArgs) => {
      let errMsg = null
      try {
        await ui.invokeFromWebview(cmd, invokeArgs)
      } catch (err) {
        errMsg = err?.message || String(err)
      }
      assert.ok(errMsg !== null, `Expected ${cmd} (${label}) to reject with FS_SCOPE_DENIED, but it succeeded`)
      assert.match(
        errMsg,
        /FS_SCOPE_DENIED/,
        `Expected FS_SCOPE_DENIED for ${cmd} (${label}), got: ${errMsg}`,
      )
    }

    const resolvedAppDataDir =
      (await ui.evalJs(`return (await window.__TAURI__?.path?.appDataDir?.()) ?? null;`)) ||
      (HOST_ROAMING_APPDATA
        ? path.join(HOST_ROAMING_APPDATA, SMOKE_IDENTIFIER)
        : path.join(isolatedRoaming, SMOKE_IDENTIFIER))
    const resolvedAppConfigDir =
      (await ui.evalJs(`return (await window.__TAURI__?.path?.appConfigDir?.()) ?? null;`)) ||
      (HOST_ROAMING_APPDATA
        ? path.join(HOST_ROAMING_APPDATA, SMOKE_IDENTIFIER)
        : path.join(isolatedRoaming, SMOKE_IDENTIFIER))

    const unboundWorkspaceFile = path.join(workspaceDir, "notes", "unbound-smoke-check.md")
    const protectedTrustedWorkspaces = path.join(resolvedAppDataDir, "trusted-workspaces.json")
    const protectedMcpStdioRegistry = path.join(resolvedAppConfigDir, ".rust-internal", "mcp-stdio-registry.json")

    await expectFsScopeDenied("pre-bind unbound workspaceDir write_file", "write_file", {
      path: unboundWorkspaceFile,
      contents: "should be rejected by FsScope\n",
    })
    await expectFsScopeDenied("pre-bind unbound workspaceDir read_file", "read_file", {
      path: unboundWorkspaceFile,
      exactUtf8: true,
    })
    await expectFsScopeDenied("pre-bind app_data_dir/trusted-workspaces.json read_file", "read_file", {
      path: protectedTrustedWorkspaces,
      exactUtf8: true,
    })
    await expectFsScopeDenied("pre-bind app_data_dir/trusted-workspaces.json write_file", "write_file", {
      path: protectedTrustedWorkspaces,
      contents: "[]",
    })
    await expectFsScopeDenied(
      "pre-bind app_config_dir/.rust-internal/mcp-stdio-registry.json read_file",
      "read_file",
      {
        path: protectedMcpStdioRegistry,
        exactUtf8: true,
      },
    )
    await expectFsScopeDenied(
      "pre-bind app_config_dir/.rust-internal/mcp-stdio-registry.json write_file",
      "write_file",
      {
        path: protectedMcpStdioRegistry,
        contents: "{}",
      },
    )
    await expectFsScopeDenied(
      "pre-bind unbound workspaceDir canon_get_revision",
      "canon_get_revision",
      { projectId: workspaceDir },
    )
    log(
      "[PASS] 6/12 Rust IPC FsScope pre-bind fail-closed guards (unbound workspaceDir + app_data_dir/app_config_dir + canon_get_revision) verified",
    )

    // 8. Real UI project creation (WelcomeScreen -> CreateProjectDialog -> AppLayout) + bound SmokeBookA FS round-trip + post-bind FS_SCOPE_DENIED + TrustedWorkspaceRootsCard
    const bookAName = "SmokeBookA"
    const bookAPath = path.join(uiBooksDir, bookAName)

    const clickedWelcomeCreate = await waitUntil(async () => {
      return ui.evalJs(`
        const btns = Array.from(document.querySelectorAll("button"));
        const target = btns.find((b) => /新建项目|New Project|新建小说/i.test(b.textContent || ""));
        if (!target || target.disabled) return false;
        target.click();
        return true;
      `)
    }, "WelcomeScreen new-project button", 15000)
    assert.equal(clickedWelcomeCreate, true)

    await ui.setInputValue('#name', bookAName, "CreateProjectDialog #name")
    await ui.setInputValue('#path', uiBooksDir, "CreateProjectDialog #path")
    await ui.clickSelector('[role="dialog"] button[type="submit"]', "CreateProjectDialog submit")

    await waitUntil(async () => {
      return ui.evalJs(`
        return Boolean(
          document.querySelector('[data-view="director"][aria-current="page"]') &&
          !document.querySelector('[data-testid="create-step-0"]')
        );
      `)
    }, "AppLayout mount and director landing hydration after CreateProjectDialog", 25000)

    await waitUntil(() => {
      return (
        fs.existsSync(path.join(bookAPath, ".novel", "status.json")) &&
        fs.existsSync(path.join(bookAPath, ".niko-buddy"))
      )
    }, `${bookAName} .novel/status.json & .niko-buddy/ on disk`, 20000)

    // 7. Real Rust IPC: canon_get_revision (bound SmokeBookA + post-bind unbound workspaceDir denial)
    await expectFsScopeDenied(
      "post-bind unbound workspaceDir canon_get_revision",
      "canon_get_revision",
      { projectId: workspaceDir },
    )
    const canonRev = await ui.invokeFromWebview("canon_get_revision", { projectId: bookAPath })
    assert.equal(typeof canonRev, "object", `Expected object from canon_get_revision, got ${typeof canonRev}`)
    assert.ok(canonRev !== null, "canon_get_revision returned null")
    log(`[PASS] 7/12 Rust IPC canon_get_revision -> keys=${Object.keys(canonRev).join(",")}`)

    // Bound SmokeBookA disk FS round-trip (write/read/list) + agent_gate delete guard + post-bind FsScope denial outside SmokeBookA
    const smokeBookNotesDir = path.join(bookAPath, "notes")
    const smokeBookTestFile = path.join(smokeBookNotesDir, "smoke-check.md")
    const expectedText = "Niko Buddy real desktop IPC smoke check: 第1章正文测试。\n"
    await ui.invokeFromWebview("create_directory", { path: smokeBookNotesDir })
    await ui.invokeFromWebview("write_file", { path: smokeBookTestFile, contents: expectedText })
    const existsBefore = await ui.invokeFromWebview("file_exists", { path: smokeBookTestFile })
    assert.equal(existsBefore, true, "Expected SmokeBookA smoke file to exist via Rust file_exists")
    const readBack = await ui.invokeFromWebview("read_file", { path: smokeBookTestFile, exactUtf8: true })
    assert.equal(readBack, expectedText, "Read-back content in SmokeBookA did not match written bytes")
    const listedNotes = await ui.invokeFromWebview("list_directory", { path: smokeBookNotesDir, maxDepth: 1 })
    assert.ok(
      Array.isArray(listedNotes) && listedNotes.some((entry) => entry?.name === "smoke-check.md" && !entry?.is_dir),
      `Expected list_directory(${smokeBookNotesDir}) to include smoke-check.md, got: ${JSON.stringify(listedNotes)}`,
    )
    let gateError = null
    try {
      await ui.invokeFromWebview("delete_file", { path: smokeBookTestFile })
    } catch (err) {
      gateError = err?.message || String(err)
    }
    assert.match(
      String(gateError ?? ""),
      /GATE_REQUIRE_CONFIRM/,
      `Expected delete_file to require confirm gate, got: ${gateError}`,
    )

    // Negative check (a): unbound workspaceDir path outside bound SmokeBookA must reject with FS_SCOPE_DENIED
    await expectFsScopeDenied("post-bind unbound workspaceDir write_file", "write_file", {
      path: unboundWorkspaceFile,
      contents: "must stay denied after SmokeBookA bind\n",
    })
    await expectFsScopeDenied("post-bind unbound workspaceDir read_file", "read_file", {
      path: unboundWorkspaceFile,
      exactUtf8: true,
    })

    // Navigate to Settings -> external-control -> ExternalControlTrustedRootsCard
    await ui.navigateToView("settings")
    await ui.clickSelector('[data-settings-category="external-control"]', "Settings external-control category")
    await waitUntil(
      () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="trusted-workspace-roots-card"]\'))'),
      "trusted-workspace-roots-card mount",
    )
    await waitUntil(
      () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="trusted-roots-empty"]\'))'),
      "initial trusted-roots-empty state",
    )

    // Add a probe root then remove it
    await ui.setInputValue('[data-testid="trusted-roots-input"]', probeRootDir, "trusted-roots-input (probe)")
    await ui.clickSelector('[data-testid="trusted-roots-add"]', "trusted-roots-add (probe)")
    const probeAdded = await waitUntil(
      () => ui.evalJs('document.querySelector(\'[data-testid="trusted-root-path-0"]\')?.textContent || null'),
      "trusted-root-path-0 after add",
    )
    assert.ok(samePath(probeAdded, probeRootDir), `Expected probe root in DOM, got: ${probeAdded}`)

    await ui.clickSelector('[data-testid="trusted-root-remove-0"]', "trusted-root-remove-0")
    await ui.clickSelector('[data-testid="trusted-root-remove-confirm-0"]', "trusted-root-remove-confirm-0")
    await waitUntil(
      () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="trusted-roots-empty"]\'))'),
      "trusted-roots-empty restored after remove",
    )

    // Add trustedBooksDir for Stage 1 MCP project.create/open/switch verification
    await ui.setInputValue('[data-testid="trusted-roots-input"]', trustedBooksDir, "trusted-roots-input (trusted)")
    await ui.clickSelector('[data-testid="trusted-roots-add"]', "trusted-roots-add (trusted)")
    const trustedDisplayed = await waitUntil(
      () => ui.evalJs('document.querySelector(\'[data-testid="trusted-root-path-0"]\')?.textContent || null'),
      "trusted-root-path-0 for trustedBooksDir",
    )
    assert.ok(samePath(trustedDisplayed, trustedBooksDir), `Expected trustedBooksDir in DOM, got: ${trustedDisplayed}`)
    const trustedRootsFromIpc = await ui.invokeFromWebview("trusted_workspace_roots_get")
    assert.ok(
      Array.isArray(trustedRootsFromIpc) && trustedRootsFromIpc.some((r) => samePath(r, trustedBooksDir)),
      `trusted_workspace_roots_get missing ${trustedBooksDir}: ${JSON.stringify(trustedRootsFromIpc)}`,
    )

    // Negative check (b): protected app_data_dir/app_config_dir truth files remain denied with FS_SCOPE_DENIED
    await expectFsScopeDenied("post-bind app_data_dir/trusted-workspaces.json read_file", "read_file", {
      path: protectedTrustedWorkspaces,
      exactUtf8: true,
    })
    await expectFsScopeDenied("post-bind app_data_dir/trusted-workspaces.json write_file", "write_file", {
      path: protectedTrustedWorkspaces,
      contents: "[]",
    })
    await expectFsScopeDenied(
      "post-bind app_config_dir/.rust-internal/mcp-stdio-registry.json read_file",
      "read_file",
      {
        path: protectedMcpStdioRegistry,
        exactUtf8: true,
      },
    )
    await expectFsScopeDenied(
      "post-bind app_config_dir/.rust-internal/mcp-stdio-registry.json write_file",
      "write_file",
      {
        path: protectedMcpStdioRegistry,
        contents: "{}",
      },
    )
    log(
      `[PASS] 8/12 UI project created (${bookAName}) + SmokeBookA FS round-trip/agent_gate + FS_SCOPE_DENIED + TrustedRootsCard CRUD verified`,
    )

    // 9. Real HTTP MCP + Stage 1 lifecycle + Zero-Key Draft-first loop + UI manual adopt
    const hostAntigravityConfigPath = HOST_USER_HOME
      ? path.join(HOST_USER_HOME, ".gemini", "config", "mcp_config.json")
      : ""
    const hostConfigSnapshot =
      hostAntigravityConfigPath && fs.existsSync(hostAntigravityConfigPath)
        ? fs.readFileSync(hostAntigravityConfigPath)
        : null

    const startedPort = await ui.invokeFromWebview("mcp_server_start", { scope: "project" })
    assert.equal(startedPort, MCP_HTTP_PORT, `Expected mcp_server_start port ${MCP_HTTP_PORT}, got ${startedPort}`)

    const isolatedMcpConfigPath = path.join(isolatedHome, ".gemini", "config", "mcp_config.json")
    const readProfileBearerToken = async (profile) => {
      const writeRes = await ui.invokeFromWebview("mcp_server_write_antigravity_config", {
        profile,
      })
      assert.equal(writeRes?.profile, profile)
      assert.ok(
        samePath(writeRes?.configPath, isolatedMcpConfigPath) && fs.existsSync(isolatedMcpConfigPath),
        `Expected Antigravity config inside isolated home (${isolatedMcpConfigPath}), got: ${JSON.stringify(writeRes)}`,
      )
      const parsedCfg = JSON.parse(fs.readFileSync(isolatedMcpConfigPath, "utf8"))
      const headerVal = parsedCfg?.mcpServers?.["niko-buddy"]?.headers?.Authorization || ""
      assert.ok(
        headerVal.startsWith("Bearer "),
        `Invalid Authorization header for ${profile} in mcp_config.json: ${headerVal}`,
      )
      const tok = headerVal.slice("Bearer ".length).trim()
      assert.ok(tok.length >= 32, `Bearer token for ${profile} unexpectedly short`)
      return tok
    }

    const reviewerBearerToken = await readProfileBearerToken("reviewer")
    const architectBearerToken = await readProfileBearerToken("architect")
    const fullLegacyBearerToken = await readProfileBearerToken("full-legacy")
    const bearerToken = await readProfileBearerToken("writer-sub")
    const allProfileTokens = [bearerToken, reviewerBearerToken, architectBearerToken, fullLegacyBearerToken]
    assert.equal(
      new Set(allProfileTokens).size,
      4,
      "Expected 4 distinct per-profile MCP bearer tokens (P0-2 D1/D3)",
    )

    if (hostAntigravityConfigPath) {
      if (hostConfigSnapshot === null) {
        assert.equal(
          fs.existsSync(hostAntigravityConfigPath),
          false,
          `Host ${hostAntigravityConfigPath} must not be created!`,
        )
      } else {
        assert.equal(
          Buffer.compare(fs.readFileSync(hostAntigravityConfigPath), hostConfigSnapshot),
          0,
          `Host ${hostAntigravityConfigPath} was modified during isolated smoke run!`,
        )
      }
    }

    const tokenStatus = await ui.invokeFromWebview("mcp_server_token_status")
    assert.equal(tokenStatus?.configured, true, `Unexpected mcp_server_token_status: ${JSON.stringify(tokenStatus)}`)
    const tokenStatusJson = JSON.stringify(tokenStatus)
    for (const tok of allProfileTokens) {
      assert.equal(
        tokenStatusJson.includes(tok),
        false,
        "mcp_server_token_status leaked plaintext bearer token!",
      )
    }

    // Verify 401 on unauthorized POST /mcp
    const unauthRes = await mcpPost(MCP_ENDPOINT, null, null, {
      jsonrpc: "2.0",
      id: rpcMsgId++,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "unauth", version: "1.0.0" } },
    })
    assert.equal(unauthRes.status, 401, `Expected HTTP 401 without Bearer token, got ${unauthRes.status}`)

    // Verify P0-2 D1 cross-profile token escalation is blocked with HTTP 403
    for (const forbiddenProfile of ["reviewer", "full-legacy"]) {
      const escalationRes = await mcpPost(
        `${MCP_ENDPOINT}?profile=${encodeURIComponent(forbiddenProfile)}`,
        bearerToken,
        null,
        {
          jsonrpc: "2.0",
          id: rpcMsgId++,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "smoke-escalation", version: "1.0.0" },
          },
        },
      )
      assert.equal(
        escalationRes.status,
        403,
        `Expected HTTP 403 for writer-sub token requesting ${forbiddenProfile}, got ${escalationRes.status}: ${escalationRes.rawText}`,
      )
      assert.equal(
        escalationRes.body?.code,
        "MCP_PROFILE_ESCALATION_FORBIDDEN",
        `Expected MCP_PROFILE_ESCALATION_FORBIDDEN, got: ${escalationRes.rawText}`,
      )
    }

    // Initialize writer-sub & reviewer sessions with their respective per-profile bearer tokens
    const writerSession = {
      ...(await mcpInitSession("writer-sub", bearerToken, "smoke-writer")),
      token: bearerToken,
    }
    const reviewerSession = {
      ...(await mcpInitSession("reviewer", reviewerBearerToken, "smoke-reviewer")),
      token: reviewerBearerToken,
    }

    const initialStateCall = await mcpCallTool(writerSession, "project.state")
    assert.ok(!initialStateCall.result.isError, `project.state error: ${initialStateCall.textContent}`)
    assert.ok(
      samePath(initialStateCall.payload?.projectPath, bookAPath),
      `Expected active projectPath ${bookAPath}, got: ${initialStateCall.textContent}`,
    )

    // Untrusted path rejection
    const untrustedCreate = await mcpCallTool(writerSession, "project.create", {
      name: "BlockedBook",
      parentDir: untrustedBooksDir,
    })
    assert.equal(untrustedCreate.result.isError, true, "Untrusted project.create must fail")
    assert.match(untrustedCreate.textContent, /PERMISSION_DENIED|受信任|trusted/i)

    const untrustedOpen = await mcpCallTool(writerSession, "project.open", {
      path: path.join(untrustedBooksDir, "BlockedBook"),
    })
    assert.equal(untrustedOpen.result.isError, true, "Untrusted project.open must fail")
    assert.match(untrustedOpen.textContent, /PERMISSION_DENIED|受信任|trusted/i)

    // Reviewer profile must explicitly reject Stage 1 lifecycle tools
    for (const [toolName, toolArgs] of [
      ["project.create", { name: "RevBlocked", parentDir: trustedBooksDir }],
      ["project.open", { path: bookAPath }],
      ["project.switch", { path: bookAPath }],
    ]) {
      const blocked = await mcpCallTool(reviewerSession, toolName, toolArgs)
      assert.equal(blocked.result.isError, true, `Reviewer must block ${toolName}`)
      assert.match(blocked.textContent, /TOOL_HIDDEN_BY_PROFILE/i)
    }

    // Stage 1 project.create / project.open / project.switch in trustedBooksDir
    const bookBName = "SmokeBookB"
    const bookCName = "SmokeBookC"
    const bookBPath = path.join(trustedBooksDir, bookBName)
    const bookCPath = path.join(trustedBooksDir, bookCName)

    const createB = await mcpCallTool(writerSession, "project.create", {
      name: bookBName,
      parentDir: trustedBooksDir,
    })
    assert.ok(!createB.result.isError, `project.create(B) failed: ${createB.textContent}`)
    assert.ok(fs.existsSync(path.join(bookBPath, ".niko-buddy")), `${bookBName}/.niko-buddy missing`)

    const createC = await mcpCallTool(writerSession, "project.create", {
      name: bookCName,
      parentDir: trustedBooksDir,
    })
    assert.ok(!createC.result.isError, `project.create(C) failed: ${createC.textContent}`)

    const openB = await mcpCallTool(writerSession, "project.open", { path: bookBPath })
    assert.ok(!openB.result.isError, `project.open(B) failed: ${openB.textContent}`)

    const switchC = await mcpCallTool(writerSession, "project.switch", { path: bookCPath })
    assert.ok(!switchC.result.isError, `project.switch(C) failed: ${switchC.textContent}`)

    const switchBackB = await mcpCallTool(writerSession, "project.switch", { path: bookBPath })
    assert.ok(!switchBackB.result.isError, `project.switch(B) failed: ${switchBackB.textContent}`)

    const activeStateB = await mcpCallTool(writerSession, "project.state")
    assert.ok(samePath(activeStateB.payload?.projectPath, bookBPath), "Expected active project to be SmokeBookB")
    await waitUntil(
      () => fs.existsSync(path.join(bookBPath, ".novel", "status.json")),
      `${bookBName}/.novel/status.json created`,
      15000,
    )

    // Zero-Key chapter.write -> draft.read -> unreviewed adopt blocked -> gate.check_mechanical -> draft.record_review -> WebView2 adopt
    const chapterName = "第1章 雪夜初逢"
    const chapterBody = [
      "腊月初七，山风卷着细雪掠过青石长街。",
      "林砚提着一盏旧油灯停在城南当铺门口，屋檐垂下的冰凌映着街角昏黄的烛光。",
      "门轴发出低沉的吱呀声，掌柜沈三探出半张脸，手里握着半截铜秤。",
      "“这柄青玉佩，你打算当多少银子？”林砚将布包放到柜台上，布角还沾着雪水。",
      "沈三低头细看玉佩背面的刻纹，呼吸骤然顿了一拍。",
    ].join("\n\n")

    const writeDraftRes = await mcpCallTool(writerSession, "chapter.write", {
      chapterName,
      content: chapterBody,
    })
    assert.ok(!writeDraftRes.result.isError, `chapter.write failed: ${writeDraftRes.textContent}`)
    const draftId = writeDraftRes.payload?.draftId
    assert.ok(typeof draftId === "string" && draftId.length > 0, `chapter.write missing draftId: ${writeDraftRes.textContent}`)

    const draftReadRes = await mcpCallTool(writerSession, "draft.read", { draftId })
    assert.ok(!draftReadRes.result.isError, `draft.read failed: ${draftReadRes.textContent}`)
    const bodySha256 = draftReadRes.payload?.bodySha256
    assert.match(String(bodySha256 || ""), /^[0-9a-f]{64}$/i, `Invalid bodySha256: ${draftReadRes.textContent}`)
    assert.ok(
      String(draftReadRes.payload?.content || "").includes("青石长街"),
      `draft.read content mismatch: ${draftReadRes.textContent}`,
    )

    // Switch WebView2 to wiki view and open Drafts dock
    await ui.navigateToView("wiki")
    await waitUntil(async () => {
      return ui.evalJs(`
        const btn = document.querySelector('[data-testid="workspace-desk-drafts"]');
        if (!btn) return false;
        if (btn.getAttribute("aria-pressed") !== "true") {
          btn.click();
        }
        return Boolean(document.querySelector('[data-testid="chapter-draft-dock"]'));
      `)
    }, "open chapter-draft-dock in wiki view", 15000)

    await waitUntil(
      () => ui.evalJs(`Boolean(document.querySelector('[data-testid="chapter-draft-${draftId}"]'))`),
      `draft row chapter-draft-${draftId} visible`,
      15000,
    )

    // Verify unreviewed adopt is blocked in UI before draft.record_review
    const beforeReviewUi = await ui.evalJs(`
      return {
        hasGateBlock: Boolean(document.querySelector('[data-testid="chapter-draft-gate-${draftId}"]')),
        hasAdoptBtn: Boolean(document.querySelector('[data-testid="chapter-draft-adopt-${draftId}"]')),
      };
    `)
    assert.equal(beforeReviewUi?.hasGateBlock, true, `Expected gate review block before review: ${JSON.stringify(beforeReviewUi)}`)
    assert.equal(beforeReviewUi?.hasAdoptBtn, false, "Unreviewed draft must NOT render adopt button!")

    // Mechanical gate check (zero-LLM)
    const mechCheck = await mcpCallTool(writerSession, "gate.check_mechanical", {
      draftId,
      detailLevel: "compact",
    })
    assert.ok(!mechCheck.result.isError, `gate.check_mechanical failed: ${mechCheck.textContent}`)

    // Record review via Reviewer profile -> promotes pending -> ready
    const reviewRecord = await mcpCallTool(reviewerSession, "draft.record_review", {
      draftId,
      expectedSha256: bodySha256,
      gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
      overallScore: 8.9,
      summary: "零 LLM 机械门控与人工复核通过",
      reviewerRole: "canon-auditor",
      autoArmEnabled: true,
    })
    assert.ok(!reviewRecord.result.isError, `draft.record_review failed: ${reviewRecord.textContent}`)

    // Wait for adopt button in UI, click adopt -> confirm accept
    await ui.clickSelector(`[data-testid="chapter-draft-adopt-${draftId}"]`, `adopt-${draftId}`)
    const confirmPromptText = await waitUntil(
      () => ui.evalJs('document.querySelector(\'[data-testid="chapter-draft-confirm"]\')?.innerText || null'),
      "chapter-draft-confirm dialog open",
    )
    await ui.clickSelector('[data-testid="chapter-draft-confirm-accept"]', "chapter-draft-confirm-accept")
    const draftAdoptNoteText = await waitUntil(
      () =>
        ui.evalJs(`
          if (document.querySelector('[data-testid="chapter-draft-confirm"]')) return null;
          return document.querySelector('[data-testid="chapter-draft-note"]')?.innerText || null;
        `),
      "chapter draft adoption completion note",
      20000,
    )

    // Verify formal chapter file created and .novel/status.json updated on disk
    const chaptersDir = path.join(bookBPath, "wiki", "chapters")
    const qmChaptersDir = path.join(bookBPath, "QM", "chapters")
    const resolvedChaptersDir = fs.existsSync(chaptersDir) ? chaptersDir : qmChaptersDir
    assert.ok(
      fs.existsSync(resolvedChaptersDir),
      `Expected formal chapters directory (${chaptersDir} or ${qmChaptersDir}). confirmPrompt=${JSON.stringify(confirmPromptText)}, note=${JSON.stringify(draftAdoptNoteText)}, bookBEntries=${JSON.stringify(fs.readdirSync(bookBPath))}`,
    )
    const chapterFiles = fs.readdirSync(resolvedChaptersDir).filter((f) => f.endsWith(".md"))
    assert.ok(chapterFiles.length >= 1, `Expected formal chapter .md file under ${resolvedChaptersDir}`)
    const adoptedContent = fs.readFileSync(path.join(resolvedChaptersDir, chapterFiles[0]), "utf8")
    assert.ok(adoptedContent.includes("青石长街"), "Adopted formal chapter file missing expected prose")
    const adoptedFormalPath = path.join(resolvedChaptersDir, chapterFiles[0])
    const logicalFormalPath = path.join(chaptersDir, chapterFiles[0])
    const statusJsonAfterAdopt = JSON.parse(fs.readFileSync(path.join(bookBPath, ".novel", "status.json"), "utf8"))
    assert.equal(typeof statusJsonAfterAdopt, "object")
    const draftStateAfterAdopt = statusJsonAfterAdopt?.external_draft_states?.[draftId]
    assert.equal(
      draftStateAfterAdopt?.draft_status,
      "accepted",
      `Expected .novel/status.json external_draft_states[${draftId}].draft_status === "accepted", got: ${JSON.stringify(draftStateAfterAdopt)}`,
    )
    assert.ok(
      samePath(draftStateAfterAdopt?.formal_chapter_path, adoptedFormalPath) ||
        samePath(draftStateAfterAdopt?.formal_chapter_path, logicalFormalPath),
      `Expected external_draft_states[${draftId}].formal_chapter_path to match ${adoptedFormalPath} (or logical ${logicalFormalPath}), got: ${JSON.stringify(draftStateAfterAdopt)}`,
    )
    const draftFilePath = path.join(bookBPath, ".qm-drafts", `${draftId}.md`)
    assert.ok(fs.existsSync(draftFilePath), `Expected draft file at ${draftFilePath}`)
    const draftFileAfterAdopt = fs.readFileSync(draftFilePath, "utf8")
    const draftFrontmatterMatch = draftFileAfterAdopt.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    assert.ok(draftFrontmatterMatch, `Expected YAML frontmatter in ${draftFilePath}`)
    assert.match(
      draftFrontmatterMatch[1],
      /^status:\s*saved\r?$/m,
      `Expected ${draftFilePath} frontmatter status: saved after adoption, got:\n${draftFrontmatterMatch[1]}`,
    )
    log(
      `[PASS] 9/12 HTTP MCP (401/init/Stage1/reviewer-block) + zero-key Draft-first adopt (${chapterFiles[0]}) verified`,
    )

    // 10. Zero-Key LanceDB + CJK FTS (canon_upsert_entities/canon_search + vector_upsert_chunks/vector_search_chunks) + ACP zero-agy disabled select
    const upsertRes = await ui.invokeFromWebview("canon_upsert_entities", {
      projectId: bookBPath,
      entities: [
        {
          id: "char-linyan",
          type: "character",
          canonical_name: "林砚",
          first_seen_chapter: 1,
          significant_details: ["青玉佩", "城南当铺"],
        },
        {
          id: "char-shensan",
          type: "character",
          canonical_name: "沈三",
          first_seen_chapter: 1,
          significant_details: ["铜秤", "掌柜"],
        },
      ],
    })
    assert.ok(Number(upsertRes?.upserted) >= 2, `Unexpected canon_upsert_entities response: ${JSON.stringify(upsertRes)}`)

    const canonSearchRes = await ui.invokeFromWebview("canon_search", {
      projectId: bookBPath,
      query: "林砚",
      limit: 5,
    })
    assert.ok(
      Array.isArray(canonSearchRes?.hits) && canonSearchRes.hits.some((h) => String(h.title || "").includes("林砚")),
      `canon_search CJK query failed to return 林砚: ${JSON.stringify(canonSearchRes)}`,
    )

    await ui.invokeFromWebview("vector_upsert_chunks", {
      projectPath: bookBPath,
      pageId: "smoke-chapter-1",
      chunks: [
        {
          chunk_index: 0,
          chunk_text: "林砚提着一盏旧油灯停在城南当铺门口。",
          heading_path: "第1章 雪夜初逢",
          embedding: [1, 0, 0, 0],
        },
        {
          chunk_index: 1,
          chunk_text: "沈三低头细看玉佩背面的刻纹。",
          heading_path: "第1章 雪夜初逢",
          embedding: [0, 1, 0, 0],
        },
      ],
    })
    const vecSearchRes = await ui.invokeFromWebview("vector_search_chunks", {
      projectPath: bookBPath,
      queryEmbedding: [1, 0, 0, 0],
      topK: 2,
    })
    assert.ok(
      Array.isArray(vecSearchRes) &&
        vecSearchRes.length >= 1 &&
        vecSearchRes[0].page_id === "smoke-chapter-1" &&
        vecSearchRes[0].chunk_index === 0,
      `vector_search_chunks unexpected results: ${JSON.stringify(vecSearchRes)}`,
    )

    const acpStatusCheck = await ui.invokeFromWebview("antigravity_acp_status")
    assert.equal(typeof acpStatusCheck, "object")
    await ui.navigateToView("antigravityAcp")

    const complianceNoticeState = await waitUntil(async () => {
      return ui.evalJs(`
        const notice = document.querySelector('[data-testid="acp-compliance-notice"]');
        const opsPanel = document.querySelector("#acp-ops-panel");
        if (!notice || !opsPanel) return false;
        const style = window.getComputedStyle(notice);
        const rect = notice.getBoundingClientRect();
        const visible =
          !notice.hidden &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0 &&
          (notice.textContent || "").trim().length > 0;
        if (!visible) return false;
        return {
          outsideOpsPanel: !opsPanel.contains(notice) && notice.closest("#acp-ops-panel") === null,
          opsPanelHidden: Boolean(opsPanel.hidden),
          visible,
        };
      `)
    }, "acp-compliance-notice visible outside #acp-ops-panel")
    assert.equal(
      complianceNoticeState.outsideOpsPanel,
      true,
      `Expected [data-testid="acp-compliance-notice"] outside #acp-ops-panel, got: ${JSON.stringify(complianceNoticeState)}`,
    )
    assert.equal(
      complianceNoticeState.visible,
      true,
      `Expected [data-testid="acp-compliance-notice"] visible, got: ${JSON.stringify(complianceNoticeState)}`,
    )

    const writerPluginStatus = await ui.invokeFromWebview("writer_plugin_status", {
      projectPath: bookBPath,
    })
    assert.equal(
      writerPluginStatus?.pluginVersion,
      "1.6.0",
      `Expected writer_plugin_status.pluginVersion === "1.6.0", got: ${JSON.stringify(writerPluginStatus)}`,
    )
    assert.equal(
      writerPluginStatus?.declarativeOnly,
      true,
      `Expected writer_plugin_status.declarativeOnly === true, got: ${JSON.stringify(writerPluginStatus)}`,
    )

    const expectSubagentReject = async (label, invokeArgs, errorPattern) => {
      let errMsg = null
      try {
        await ui.invokeFromWebview("antigravity_subagent_run", invokeArgs)
      } catch (err) {
        errMsg = err?.message || String(err)
      }
      assert.ok(errMsg !== null, `Expected antigravity_subagent_run (${label}) to reject, but it succeeded`)
      assert.match(
        errMsg,
        errorPattern,
        `Unexpected antigravity_subagent_run (${label}) rejection message: ${errMsg}`,
      )
    }

    await expectSubagentReject(
      "relative workspacePath",
      { task: "smoke cwd guard", workspacePath: "relative/smoke-workspace" },
      /FS_SCOPE_DENIED/i,
    )
    await expectSubagentReject(
      "parent traversal workspacePath",
      { task: "smoke cwd guard", workspacePath: `${normalizePath(bookBPath)}/../escape` },
      /FS_SCOPE_DENIED/i,
    )
    await expectSubagentReject(
      "sensitive credential workspacePath",
      { task: "smoke cwd guard", workspacePath: `${normalizePath(isolatedHome)}/.ssh` },
      /FS_SCOPE_DENIED/i,
    )
    if (process.platform === "win32") {
      await expectSubagentReject(
        "sensitive Windows OS workspacePath",
        { task: "smoke cwd guard", workspacePath: "C:/Windows" },
        /FS_SCOPE_DENIED/i,
      )
    }
    await expectSubagentReject(
      "model flag injection -p",
      { task: "smoke model guard", workspacePath: bookBPath, model: "-p" },
      /Invalid model slug|must not start with/i,
    )

    const cancelUnknownRes = await ui.invokeFromWebview("antigravity_subagent_cancel", {
      runId: "smoke-unknown-run-id-0001",
    })
    assert.equal(
      cancelUnknownRes,
      false,
      `Expected antigravity_subagent_cancel with unknown runId to return false, got: ${JSON.stringify(cancelUnknownRes)}`,
    )

    await ui.clickSelector('[data-testid="acp-slot-tab-architect"]', "acp-slot-tab-architect")
    const architectLockDom = await waitUntil(async () => {
      return ui.evalJs(`
        const tab = document.querySelector('[data-testid="acp-slot-tab-architect"]');
        const sel = document.querySelector("#acp-mcp-profile-select");
        const hint = document.querySelector('[data-testid="acp-architect-profile-locked-hint"]');
        if (!tab || tab.getAttribute("aria-selected") !== "true" || !sel || !hint) return false;
        return { disabled: Boolean(sel.disabled), value: sel.value, hasHint: Boolean(hint) };
      `)
    }, "Architect #acp-mcp-profile-select disabled state")
    assert.equal(architectLockDom.disabled, true, `Expected #acp-mcp-profile-select disabled, got: ${JSON.stringify(architectLockDom)}`)
    assert.equal(architectLockDom.hasHint, true, "Expected acp-architect-profile-locked-hint for architect slot")
    log(
      `[PASS] 10/12 LanceDB CJK FTS (hits=${canonSearchRes.hits.length}) + vector match + ACP compliance/lock + writer_plugin v${writerPluginStatus.pluginVersion} + subagent guards & cancel verified`,
    )

    // 11. WorldLibraryView + ForeshadowingPanel in-place persistence + InterfaceSection analytics_enabled opt-out
    await ui.navigateToView("worldLibrary")
    await waitUntil(
      () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="world-library-view"]\'))'),
      "world-library-view mount",
    )
    await waitUntil(
      () =>
        ui.evalJs(
          'Boolean(!document.querySelector(\'[data-testid="world-library-loading"]\') && (document.querySelector(\'[data-testid="world-library-seed-world-type-input"]\') || document.querySelector(\'[data-testid="world-library-edit-world-type-btn"]\')))',
        ),
      "world-library content loaded",
    )
    const hasSeedInput = await ui.evalJs(
      'Boolean(document.querySelector(\'[data-testid="world-library-seed-world-type-input"]\'))',
    )
    if (hasSeedInput) {
      await ui.setInputValue(
        '[data-testid="world-library-seed-world-type-input"]',
        "古风武侠初稿",
        "world-library-seed-world-type-input",
      )
      await ui.clickSelector('[data-testid="world-library-seed-create-btn"]', "world-library-seed-create-btn")
      await waitUntil(
        () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="world-library-edit-world-type-btn"]\'))'),
        "world-library-edit-world-type-btn after seed",
      )
    }

    const updatedWorldType = "雪夜江湖武侠体系"
    await ui.clickSelector('[data-testid="world-library-edit-world-type-btn"]', "world-library-edit-world-type-btn")
    await ui.setInputValue(
      '[data-testid="world-library-world-type-input"]',
      updatedWorldType,
      "world-library-world-type-input",
    )
    await ui.clickSelector('[data-testid="world-library-world-type-save-btn"]', "world-library-world-type-save-btn")

    const worldBlueprintPath = path.join(bookBPath, ".novel", "world-blueprint.json")
    await waitUntil(
      () => fs.existsSync(worldBlueprintPath) && fs.readFileSync(worldBlueprintPath, "utf8").includes(updatedWorldType),
      ".novel/world-blueprint.json persisted",
    )

    // Switch away and back to confirm persisted reload
    await ui.navigateToView("wiki")
    await ui.navigateToView("worldLibrary")
    await waitUntil(
      () =>
        ui.evalJs(`
          const el = document.querySelector('[data-testid="world-library-view"]');
          return Boolean(el && (el.innerText || "").includes(${JSON.stringify(updatedWorldType)}));
        `),
      "WorldLibraryView displays persisted worldType after view switch",
    )

    // ForeshadowingPanel create -> edit -> mark abandoned -> verify .novel/foreshadowing-tracker.json
    await ui.navigateToView("wiki")
    await ui.clickSelector('[data-testid="workspace-desk-foreshadow"]', "workspace-desk-foreshadow")
    await waitUntil(
      () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="foreshadowing-panel"]\'))'),
      "foreshadowing-panel mount",
    )
    await ui.clickSelector('[data-testid="foreshadowing-add-btn"]', "foreshadowing-add-btn")
    await ui.setInputValue('[data-testid="foreshadowing-form-name"]', "青玉佩密文", "foreshadowing-form-name")
    await ui.setInputValue(
      '[data-testid="foreshadowing-form-description"]',
      "林砚怀中旧玉佩记录前朝遗训",
      "foreshadowing-form-description",
    )
    await ui.setInputValue('[data-testid="foreshadowing-form-notes"]', "初版备注", "foreshadowing-form-notes")
    await ui.clickSelector('[data-testid="foreshadowing-form-submit"]', "foreshadowing-form-submit")

    const foreshadowId = await waitUntil(async () => {
      return ui.evalJs(`
        const card = document.querySelector('[data-testid^="foreshadowing-card-"]');
        if (!card) return null;
        return card.getAttribute("data-testid").replace("foreshadowing-card-", "");
      `)
    }, "new foreshadowing card rendered")

    await ui.clickSelector(`[data-testid="foreshadowing-edit-${foreshadowId}"]`, `foreshadowing-edit-${foreshadowId}`)
    await ui.setInputValue('[data-testid="foreshadowing-form-notes"]', "已修订回收节点", "foreshadowing-form-notes (edit)")
    await ui.clickSelector('[data-testid="foreshadowing-form-submit"]', "foreshadowing-form-submit (edit)")
    await waitUntil(
      () =>
        ui.evalJs(`
          const card = document.querySelector('[data-testid="foreshadowing-card-${foreshadowId}"]');
          return Boolean(card && (card.innerText || "").includes("已修订回收节点"));
        `),
      "edited foreshadowing notes rendered",
    )

    await ui.clickSelector(
      `[data-testid="foreshadowing-abandon-${foreshadowId}"]`,
      `foreshadowing-abandon-${foreshadowId}`,
    )
    const foreshadowTrackerPath = path.join(bookBPath, ".novel", "foreshadowing-tracker.json")
    await waitUntil(() => {
      if (!fs.existsSync(foreshadowTrackerPath)) return false
      try {
        const parsed = JSON.parse(fs.readFileSync(foreshadowTrackerPath, "utf8"))
        const items = Array.isArray(parsed) ? parsed : parsed?.items || []
        return items.some(
          (item) =>
            item?.id === foreshadowId &&
            item?.name === "青玉佩密文" &&
            item?.notes === "已修订回收节点" &&
            item?.status === "abandoned",
        )
      } catch {
        return false
      }
    }, ".novel/foreshadowing-tracker.json persisted with status=abandoned")

    // Settings -> InterfaceSection -> verify strict opt-in default (false), toggle true -> false & confirm disk + re-entry persistence
    await ui.navigateToView("settings")
    await ui.clickSelector('[data-settings-category="interface"]', "Settings interface category")
    const analyticsInitial = await waitUntil(
      () => ui.evalJs('document.querySelector(\'[role="switch"][id$="-analytics"]\')?.getAttribute("aria-checked")'),
      "analytics switch aria-checked",
    )
    assert.equal(analyticsInitial, "false", `Expected strict opt-in initial analytics switch aria-checked="false", got ${analyticsInitial}`)

    const appStateCandidates = [
      HOST_ROAMING_APPDATA ? path.join(HOST_ROAMING_APPDATA, SMOKE_IDENTIFIER, "app-state.json") : "",
      path.join(isolatedRoaming, SMOKE_IDENTIFIER, "app-state.json"),
    ].filter(Boolean)

    await ui.clickSelector('[role="switch"][id$="-analytics"]', "toggle analytics on")
    await waitUntil(
      () => ui.evalJs('document.querySelector(\'[role="switch"][id$="-analytics"]\')?.getAttribute("aria-checked") === "true"'),
      "analytics switch aria-checked=true",
    )
    const matchedEnabledState = await waitUntil(() => {
      for (const candidate of appStateCandidates) {
        if (!fs.existsSync(candidate)) continue
        try {
          const data = JSON.parse(fs.readFileSync(candidate, "utf8"))
          if (data?.analytics_enabled === true) return { path: candidate, data }
        } catch {
          // wait for atomic write completion
        }
      }
      return null
    }, "app-state.json analytics_enabled === true persistence")
    assert.equal(matchedEnabledState.data.analytics_enabled, true)

    await ui.navigateToView("wiki")
    await ui.navigateToView("settings")
    await ui.clickSelector('[data-settings-category="interface"]', "Settings interface category (re-enter after enable)")
    const analyticsTrueAfterReenter = await waitUntil(
      () => ui.evalJs('document.querySelector(\'[role="switch"][id$="-analytics"]\')?.getAttribute("aria-checked") === "true"'),
      "analytics switch stays aria-checked=true after re-entering Settings",
      15000,
    )
    assert.equal(analyticsTrueAfterReenter, true, "analytics_enabled did not reload as true after re-entering Settings!")

    await ui.clickSelector('[role="switch"][id$="-analytics"]', "toggle analytics off")
    await waitUntil(
      () => ui.evalJs('document.querySelector(\'[role="switch"][id$="-analytics"]\')?.getAttribute("aria-checked") === "false"'),
      "analytics switch aria-checked=false",
    )
    const matchedAppState = await waitUntil(() => {
      for (const candidate of appStateCandidates) {
        if (!fs.existsSync(candidate)) continue
        try {
          const data = JSON.parse(fs.readFileSync(candidate, "utf8"))
          if (data?.analytics_enabled === false) return { path: candidate, data }
        } catch {
          // wait for atomic write completion
        }
      }
      return null
    }, "app-state.json analytics_enabled === false persistence")
    assert.equal(matchedAppState.data.analytics_enabled, false)

    // Leave Settings and re-enter to confirm InterfaceSection asynchronously reloads false from disk store
    await ui.navigateToView("wiki")
    await ui.navigateToView("settings")
    await ui.clickSelector('[data-settings-category="interface"]', "Settings interface category (re-enter)")
    const analyticsAfterReenter = await waitUntil(
      () => ui.evalJs('document.querySelector(\'[role="switch"][id$="-analytics"]\')?.getAttribute("aria-checked") === "false"'),
      "analytics switch stays aria-checked=false after re-entering Settings",
      15000,
    )
    assert.equal(analyticsAfterReenter, true, "analytics_enabled did not reload as false after re-entering Settings!")
    const persistedAfterReenter = JSON.parse(fs.readFileSync(matchedAppState.path, "utf8"))
    assert.equal(persistedAfterReenter.analytics_enabled, false)
    log(`[PASS] 11/12 WorldLibrary + ForeshadowingPanel abandon + InterfaceSection analytics_enabled opt-in (false->true->false) persisted`)

    // DESKTOP-E2E-12 Wave 4 Studios under zero LLM key on active project bookBPath (before Check #12 full view sweep & cleanup)
    await runWave4StudiosSmoke(ui, bookBPath)

    // 12. HTTP MCP deduction.{list,read} + default WriterSub(83) + explicit full-legacy(94->98) + unregistered mcp_stdio_spawn + AppLayout view/geometry/error sweep + pipelineMotion + ModuleHeatmapView
    const simFrameworksDir = path.join(bookBPath, ".niko-buddy", "simulations", "frameworks")
    const simResultsDir = path.join(bookBPath, ".niko-buddy", "simulations", "results")
    fs.mkdirSync(simFrameworksDir, { recursive: true })
    fs.mkdirSync(simResultsDir, { recursive: true })
    fs.writeFileSync(
      path.join(simFrameworksDir, "smoke-framework.md"),
      "# Smoke Simulation Framework\n\n三幕式冲突推演与伏笔收束基线。\n",
      "utf8",
    )
    fs.writeFileSync(
      path.join(simResultsDir, "smoke-result.json"),
      JSON.stringify({ id: "sim-smoke-1", outcome: "pass", summary: "雪夜冲突逻辑闭环" }, null, 2),
      "utf8",
    )

    const dedListCall = await mcpCallTool(writerSession, "deduction.list", { category: "all" })
    assert.ok(!dedListCall.result.isError, `deduction.list failed: ${dedListCall.textContent}`)
    assert.ok(
      Number(dedListCall.payload?.total) >= 2 &&
        dedListCall.payload?.meta?.zeroLlm === true &&
        dedListCall.payload?.meta?.readOnly === true &&
        dedListCall.payload?.items?.some((it) => it.relativePath === "frameworks/smoke-framework.md"),
      `Unexpected deduction.list result: ${dedListCall.textContent}`,
    )

    const dedReadCall = await mcpCallTool(writerSession, "deduction.read", {
      relativePath: "frameworks/smoke-framework.md",
    })
    assert.ok(!dedReadCall.result.isError, `deduction.read failed: ${dedReadCall.textContent}`)
    assert.ok(
      String(dedReadCall.payload?.content || "").includes("三幕式冲突推演与伏笔收束基线") &&
        dedReadCall.payload?.meta?.readOnly === true,
      `Unexpected deduction.read result: ${dedReadCall.textContent}`,
    )

    const dedTraversalCall = await mcpCallTool(
      writerSession,
      "deduction.read",
      { relativePath: "../status.json" },
      { allowRpcError: true },
    )
    assert.ok(
      dedTraversalCall.rpcError?.code === -32602 || dedTraversalCall.result?.isError === true,
      `deduction.read MUST reject path traversal \`..\`, got: ${JSON.stringify(dedTraversalCall)}`,
    )
    assert.match(
      dedTraversalCall.textContent,
      /非法路径段|\.\.|escape|sandbox/i,
      `deduction.read traversal rejection message mismatch: ${dedTraversalCall.textContent}`,
    )

    // Profile tool count matrix: default(no ?profile=)=WriterSub(95), WriterSub=95, Architect=83, Reviewer=69, FullLegacy(?profile=full-legacy)=106->112
    const defaultWriterSession = {
      ...(await mcpInitSession(null, bearerToken, "smoke-default-writer")),
      token: bearerToken,
    }
    const architectSession = {
      ...(await mcpInitSession("architect", architectBearerToken, "smoke-architect")),
      token: architectBearerToken,
    }
    const fullLegacySession = {
      ...(await mcpInitSession("full-legacy", fullLegacyBearerToken, "smoke-full-legacy")),
      token: fullLegacyBearerToken,
    }

    const defaultWriterTools = await mcpListTools(defaultWriterSession)
    const writerTools = await mcpListTools(writerSession)
    const architectTools = await mcpListTools(architectSession)
    const reviewerTools = await mcpListTools(reviewerSession)
    const fullProjectScopeTools = await mcpListTools(fullLegacySession)

    assert.equal(
      defaultWriterTools.length,
      95,
      `Expected default MCP initialize (no ?profile=) to converge to WriterSub 95 tools, got ${defaultWriterTools.length}`,
    )
    const defaultWriterToolNames = defaultWriterTools.map((tool) => tool?.name).filter(Boolean)
    assert.equal(
      defaultWriterToolNames.includes("draft.record_review"),
      false,
      "Default WriterSub tools/list must omit draft.record_review",
    )
    const defaultWriterStatus = await mcpCallTool(defaultWriterSession, "app.status", {})
    assert.ok(!defaultWriterStatus.result.isError, `default app.status failed: ${defaultWriterStatus.textContent}`)
    assert.equal(
      defaultWriterStatus.payload?.profile,
      "writer-sub",
      `Expected default session app.status profile === "writer-sub", got: ${defaultWriterStatus.textContent}`,
    )

    assert.equal(writerTools.length, 95, `Expected WriterSub tool count 95, got ${writerTools.length}`)
    const writerToolNames = writerTools.map((tool) => tool?.name).filter(Boolean)
    assert.equal(
      writerToolNames.includes("draft.record_review"),
      false,
      "WriterSub tools/list must omit draft.record_review",
    )
    const writerHiddenReview = await mcpCallTool(writerSession, "draft.record_review", {})
    assert.equal(writerHiddenReview.result?.isError, true, "WriterSub must block draft.record_review")
    assert.equal(
      writerHiddenReview.payload?.code,
      "TOOL_HIDDEN_BY_PROFILE",
      `Expected TOOL_HIDDEN_BY_PROFILE for writer-sub draft.record_review, got: ${writerHiddenReview.textContent}`,
    )
    assert.match(writerHiddenReview.textContent, /TOOL_HIDDEN_BY_PROFILE/)
    assert.equal(architectTools.length, 83, `Expected Architect tool count 83, got ${architectTools.length}`)
    assert.equal(reviewerTools.length, 69, `Expected Reviewer tool count 69, got ${reviewerTools.length}`)
    assert.equal(
      fullProjectScopeTools.length,
      106,
      `Expected FullLegacy (Project scope) tool count 106 before grant, got ${fullProjectScopeTools.length}`,
    )
    const fullLegacyStatus = await mcpCallTool(fullLegacySession, "app.status", {})
    assert.ok(!fullLegacyStatus.result.isError, `full-legacy app.status failed: ${fullLegacyStatus.textContent}`)
    assert.equal(
      fullLegacyStatus.payload?.profile,
      "full-legacy",
      `Expected explicit ?profile=full-legacy app.status profile === "full-legacy", got: ${fullLegacyStatus.textContent}`,
    )

    await ui.invokeFromWebview("mcp_session_grant_full", { sessionId: fullLegacySession.sessionId })
    const fullGrantedTools = await mcpListTools(fullLegacySession)
    assert.equal(fullGrantedTools.length, 112, `Expected FullLegacy (Full scope) tool count 112, got ${fullGrantedTools.length}`)

    // Unregistered mcp_stdio_spawn must fail closed with MCP_STDIO_NOT_REGISTERED (never triggers register dialog)
    let unregisteredStdioErr = null
    try {
      await ui.invokeFromWebview("mcp_stdio_spawn", {
        options: {
          command: "nonexistent-smoke-mcp-command-xyz",
          args: ["--smoke-unregistered"],
        },
      })
    } catch (err) {
      unregisteredStdioErr = err?.message || String(err)
    }
    assert.ok(unregisteredStdioErr !== null, "Expected unregistered mcp_stdio_spawn to reject, but it succeeded")
    assert.match(
      String(unregisteredStdioErr),
      /MCP_STDIO_NOT_REGISTERED/,
      `Expected unregistered mcp_stdio_spawn error to match MCP_STDIO_NOT_REGISTERED, got: ${unregisteredStdioErr}`,
    )

    // Expand all sidebar modes/groups/more drawers and sweep EVERY exposed view cleanly
    const viewIds = await waitUntil(async () => {
      return ui.evalJs(`
        const toggle = document.querySelector('[data-testid="nav-mode-toggle"]');
        if (toggle && toggle.getAttribute("aria-pressed") !== "true") {
          toggle.click();
          return null;
        }
        let changed = false;
        for (const hdr of document.querySelectorAll('div[data-nav-group] > button[aria-expanded="false"]')) {
          hdr.click();
          changed = true;
        }
        for (const more of document.querySelectorAll('button[data-testid^="nav-more-"][aria-expanded="false"]')) {
          more.click();
          changed = true;
        }
        if (changed) return null;
        const ids = Array.from(document.querySelectorAll('[data-view]'))
          .map((el) => el.getAttribute('data-view'))
          .filter(Boolean);
        return ids.length >= 10 ? Array.from(new Set(ids)) : null;
      `)
    }, "collect all expanded AppLayout sidebar views", 15000)

    for (const requiredView of ["search", "trash", "workbench"]) {
      assert.ok(
        viewIds.includes(requiredView),
        `Expected expanded sidebar viewIds to include "${requiredView}", got: ${JSON.stringify(viewIds)}`,
      )
    }

    for (const viewId of viewIds) {
      await ui.navigateToView(viewId, 15000)
      await waitUntil(
        () =>
          ui.evalJs(`
            const wrapper = document.querySelector("div.flex.min-h-0.flex-1 > div > main.min-w-0.flex-1");
            if (!wrapper) return false;
            const r = wrapper.getBoundingClientRect();
            const text = (wrapper.innerText || "").trim();
            if (text === "加载中" || text === "加载中..." || text === "加载中…" || text === "Loading" || text === "Loading..." || text === "Loading…") return false;
            return wrapper.childElementCount > 0 && r.width > 0 && r.height > 0;
          `),
        `view "${viewId}" rendered non-zero contentWrapper`,
        15000,
        100,
      )
      if (viewId === "search") {
        await waitUntil(
          () =>
            ui.evalJs(`
              const eb = (${ERROR_BOUNDARY_DETECT_EXPR})(document);
              if (eb?.triggered) return true;
              const wrapper = document.querySelector("div.flex.min-h-0.flex-1 > div > main.min-w-0.flex-1");
              return Boolean(wrapper && wrapper.querySelector('input[type="text"]'));
            `),
          'view "search" SearchView input rendered',
          15000,
          100,
        )
      }
      if (viewId === "trash") {
        await waitUntil(
          () =>
            ui.evalJs(`
              const eb = (${ERROR_BOUNDARY_DETECT_EXPR})(document);
              if (eb?.triggered) return true;
              const bodyText = document.body?.innerText || "";
              if (bodyText.includes("正在加载回收站") || bodyText.includes("Loading trash")) return false;
              return Boolean(document.querySelector('[data-view="trash"][aria-current="page"]'));
            `),
          'view "trash" TrashPanel async load settled',
          15000,
          100,
        )
      }
      if (viewId === "backupExport") {
        await waitUntil(
          () =>
            ui.evalJs(`
              const eb = (${ERROR_BOUNDARY_DETECT_EXPR})(document);
              if (eb?.triggered) return true;
              const panel = document.querySelector('[data-testid="cloud-backup-panel"]');
              if (!panel) return false;
              const sched = panel.querySelector('[data-testid="cloud-backup-schedule"]');
              return sched?.getAttribute("data-schedule-loaded") === "true";
            `),
          'view "backupExport" CloudBackupPanel async refresh settled',
          15000,
          100,
        )
      }
      await assertViewHealthy(ui, viewId)
    }

    await runPipelineMotionSmoke(ui)
    await runModuleHeatmapSmoke(ui)

    // 12b. D8.3 Real Desktop WebView2 Accessibility Audit across core views (landmarks, lang, skip-link, zero unnamed visible controls without placeholder fallback)
    const a11yViews = ["wiki", "director", "settings"]
    for (const a11yView of a11yViews) {
      await ui.navigateToView(a11yView, 15000)
      const desktopA11y = await ui.evalJs(`
        (() => {
          const htmlLang = (document.documentElement.getAttribute("lang") || "").trim();
          const hasMainLandmark = Boolean(document.querySelector('main#main-content, main[id="main-content"], [role="main"]'));
          const hasSkipLink = Boolean(document.querySelector('a[href="#main-content"]'));
          const interactive = Array.from(document.querySelectorAll("button, a[href], input, select, textarea"));
          const unnamed = [];
          for (const el of interactive) {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0 || el.offsetParent === null) continue;
            const aria = (el.getAttribute("aria-label") || "").trim();
            const labelledBy = (el.getAttribute("aria-labelledby") || "").trim();
            const title = (el.getAttribute("title") || "").trim();
            const text = (el.innerText || el.textContent || "").trim();
            const hasLabel = Boolean(el.labels && el.labels.length > 0);
            if (!aria && !labelledBy && !title && !text && !hasLabel) {
              unnamed.push(el.tagName.toLowerCase() + (el.getAttribute("data-testid") ? "[" + el.getAttribute("data-testid") + "]" : ""));
            }
          }
          return { htmlLang, hasMainLandmark, hasSkipLink, unnamedCount: unnamed.length, unnamedSample: unnamed.slice(0, 5) };
        })()
      `)
      assert.ok(desktopA11y && desktopA11y.htmlLang.length > 0, `Check #12b (${a11yView}) missing <html lang>: ${JSON.stringify(desktopA11y)}`)
      assert.equal(desktopA11y.hasMainLandmark, true, `Check #12b (${a11yView}) missing <main id="main-content"> landmark`)
      assert.equal(desktopA11y.hasSkipLink, true, `Check #12b (${a11yView}) missing skip-to-content link`)
      assert.equal(
        desktopA11y.unnamedCount,
        0,
        `Check #12b (${a11yView}) found unnamed visible controls in real WebView2: ${JSON.stringify(desktopA11y.unnamedSample)}`,
      )
    }
    log(`[PASS] 12b/13 real WebView2 multi-view accessibility audit (${a11yViews.join("/")}: lang+main+skipLink+strict unnamed=0)`)

    log(
      `[PASS] 12/13 deduction.{list,read} + default-writer(83)/full-legacy(94->98)/profiles(83/74/59) + unregistered mcp_stdio_spawn(MCP_STDIO_NOT_REGISTERED) + ${viewIds.length}-view (incl. search/trash) + pipelineMotion + moduleHeatmap geometry & zero-error guard verified`,
    )

    // 13. DEF-01 Window Close ACL (core:window:allow-destroy) + Single i18n Unsaved-Guard Dialog (no native double-dialog)
    await ui.navigateToView("wiki", 15000)
    await waitUntil(
      () =>
        ui.evalJs(`
          const node = document.querySelector('[title*="chapter-001.md"]') || document.querySelector('[title$=".md"]');
          if (!node) return false;
          node.click();
          return true;
        `),
      "Check #13 select chapter markdown in wiki tree",
      15000,
    )
    const textareaReady = await waitUntil(
      () =>
        ui.evalJs(`
          const ta = document.querySelector("main textarea");
          if (ta && !ta.disabled) return true;
          const editBtn = Array.from(document.querySelectorAll("main button")).find((b) =>
            /^(编辑|Edit)$/i.test((b.textContent || "").trim()),
          );
          if (editBtn) editBtn.click();
          return false;
        `),
      "Check #13 writing textarea ready",
      15000,
    )
    assert.equal(textareaReady, true, "Check #13 failed to focus writing textarea")

    await ui.evalJs(`
      const ta = document.querySelector("main textarea");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter.call(ta, (ta.value || "") + "\\n[smoke-close-guard-dirty]");
      if (ta._valueTracker && typeof ta._valueTracker.setValue === "function") {
        ta._valueTracker.setValue("");
      }
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      ta.dispatchEvent(new Event("change", { bubbles: true }));
      return ta.value.includes("[smoke-close-guard-dirty]");
    `)
    await waitUntil(
      () => ui.evalJs('document.body?.dataset?.unsavedChanges === "true"'),
      "Check #13 document.body.dataset.unsavedChanges === true",
      15000,
    )

    const closeBtnSelector =
      '[data-testid="title-bar"] button[aria-label="关闭"], [data-testid="title-bar"] button[aria-label="Close"]'
    await ui.clickSelector(closeBtnSelector, "Check #13a title-bar close button (dirty)")
    const guardDialogCount = await waitUntil(
      () =>
        ui.evalJs(`
          const dialogs = document.querySelectorAll('[data-testid="unsaved-close-guard-dialog"]');
          return dialogs.length > 0 ? dialogs.length : 0;
        `),
      "Check #13a single in-app unsaved-close-guard-dialog visible",
      15000,
    )
    assert.equal(guardDialogCount, 1, `Expected exactly 1 unsaved-close-guard-dialog, got ${guardDialogCount}`)
    assert.equal(childState.exited, false, "Check #13a app must NOT exit while unsaved close guard is open")
    // D8.3 Real WebView2 focus-trap + Escape dismiss verification on unsaved-close-guard-dialog
    const dialogFocusInside = await ui.evalJs(`
      (() => {
        const dlg = document.querySelector('[data-testid="unsaved-close-guard-dialog"]');
        if (!dlg) return false;
        const buttons = Array.from(dlg.querySelectorAll("button"));
        if (buttons.length >= 2) {
          buttons[buttons.length - 1].focus();
          dlg.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
        }
        return dlg.contains(document.activeElement);
      })()
    `)
    assert.equal(dialogFocusInside, true, "Check #13a focus must stay trapped inside unsaved-close-guard-dialog")
    await ui.evalJs(`
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      return true;
    `)
    await waitUntil(
      () => ui.evalJs('!document.querySelector(\'[data-testid="unsaved-close-guard-dialog"]\')'),
      "Check #13a unsaved-close-guard-dialog dismissed on Escape",
      10000,
    )
    await ui.clickSelector(closeBtnSelector, "Check #13a re-open close guard to verify stay button")
    await waitUntil(
      () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="unsaved-close-guard-stay"]\'))'),
      "Check #13a unsaved-close-guard-stay visible",
      15000,
    )
    await ui.assertNoSmokeErrors("Check #13a unsaved close guard shown")

    await ui.clickSelector('[data-testid="unsaved-close-guard-stay"]', "Check #13a stay button")
    await waitUntil(
      () => ui.evalJs('!document.querySelector(\'[data-testid="unsaved-close-guard-dialog"]\')'),
      "Check #13a unsaved-close-guard-dialog dismissed on stay",
      15000,
    )
    assert.equal(childState.exited, false, "Check #13a app must remain alive after clicking stay")
    await ui.assertNoSmokeErrors("Check #13a after stay")

    // Now re-trigger close and confirm exit: must pass Tauri core:window:allow-destroy ACL cleanly without errors
    await ui.clickSelector(closeBtnSelector, "Check #13b title-bar close button (confirm exit)")
    await waitUntil(
      () => ui.evalJs('Boolean(document.querySelector(\'[data-testid="unsaved-close-guard-confirm"]\'))'),
      "Check #13b unsaved-close-guard-confirm visible",
      15000,
    )
    childState.expectedExit = true
    try {
      await ui.evalJs(`
        const btn = document.querySelector('[data-testid="unsaved-close-guard-confirm"]');
        if (!btn) throw new Error("missing unsaved-close-guard-confirm");
        btn.click();
        return true;
      `)
    } catch {
      // WebView2 may close the bridge socket immediately once destroy() succeeds
    }

    await waitUntil(
      () => childState.exited,
      "Check #13b Tauri process cleanly exited via core:window:allow-destroy",
      15000,
      100,
    )
    assert.equal(
      childState.code,
      0,
      `Check #13b expected clean process exit code 0, got code=${childState.code}, signal=${childState.signal}\nLogs:\n${childState.logs.slice(-1500)}`,
    )
    assert.doesNotMatch(
      childState.logs,
      /allow-destroy|not allowed on window|Command destroy not allowed/i,
      `Check #13b detected Tauri window close ACL error in process logs:\n${childState.logs.slice(-1500)}`,
    )

    log(
      "[PASS] 13/13 DEF-01 window close guard single i18n dialog (stay keeps alive) + confirmed close exits code=0 via core:window:allow-destroy with zero ACL errors",
    )
    log("RESULT: 13/13 + DESKTOP-E2E-12 Wave 4 Studios real Windows WebView2 + Rust IPC smoke checks passed")
  } finally {
    try {
      ws?.close()
    } catch {
      // ignore
    }
    killProcessTree(child?.pid)
    // Wait so WebView2 releases temp and isolated AppData handles before cleanup on Windows
    await sleep(400)
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      // best-effort temp cleanup
    }
    cleanupHostSmokeDirs()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[desktop-smoke] [FAIL] ${err?.stack || err}`)
    process.exit(1)
  })
}
