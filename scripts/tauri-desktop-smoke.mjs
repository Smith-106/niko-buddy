#!/usr/bin/env node
/**
 * Real Windows Tauri WebView2 + Rust IPC smoke E2E driver (Checks #1-#12).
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

const ROOT = path.resolve(import.meta.dirname, "..")
const args = process.argv.slice(2)
const shouldBuild = args.includes("--build")
const skipBuild = args.includes("--skip-build")
const portFlagIdx = args.indexOf("--port")
const wsPort = portFlagIdx >= 0 ? Number(args[portFlagIdx + 1]) : 9223
const binaryFlagIdx = args.indexOf("--binary")
const defaultBinary = path.join(
  ROOT,
  "src-tauri",
  "target",
  "debug",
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
function inspectBinaryMcpTestFeatures(filePath) {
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

function createRpcClient(ws) {
  let seq = 0
  const pending = new Map()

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
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(`WebSocket closed before response for ${entry.command} (id=${id})`))
    }
    pending.clear()
  })

  return function callBridge(command, bridgeArgs = {}, timeoutMs = 15000) {
    const id = `smoke-${++seq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`Bridge RPC timeout (${timeoutMs}ms) for ${command}`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer, command })
      ws.send(JSON.stringify({ id, command, args: bridgeArgs }))
    })
  }
}

async function waitUntil(fn, description, timeoutMs = 15000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      lastError = err
    }
    await sleep(intervalMs)
  }
  throw new Error(
    `Timed out (${timeoutMs}ms) waiting for: ${description}${lastError ? ` (last error: ${lastError.message || lastError})` : ""}`,
  )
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
    navigateToView,
  }
}

async function main() {
  if (shouldBuild && skipBuild) {
    throw new Error("Cannot pass both --build and --skip-build.")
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

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "niko-desktop-smoke-"))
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

  const childState = { exited: false, code: null, signal: null, logs: "" }
  let child = null
  let ws = null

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
    })

    const wsUrl = `ws://127.0.0.1:${wsPort}`
    ws = await connectWebSocket(wsUrl, childState, 45000)
    const callBridge = createRpcClient(ws)
    const ui = createWebviewDriver(callBridge)

    // 1. Poll until main WebView2 window is registered and inspect its geometry
    let windows = []
    const winDeadline = Date.now() + 20000
    while (Date.now() < winDeadline) {
      const windowsInfo = await callBridge("list_windows")
      windows = Array.isArray(windowsInfo) ? windowsInfo : windowsInfo?.windows ?? []
      if (windows.length >= 1) break
      await sleep(250)
    }
    assert.ok(windows.length >= 1, "Timed out waiting for >= 1 open Tauri window")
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
            return {
              hasRoot: Boolean(root),
              childCount: root ? root.childElementCount : 0,
              textLen: root ? (root.innerText || "").trim().length : 0,
              hasInvoke: typeof invokeFn === "function",
              bodyText,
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
        lastDomRes = { thrown: err?.message || String(err) }
      }
      await sleep(400)
    }
    assert.ok(
      domState,
      `Timed out waiting for React #root mount and __TAURI__.core.invoke in WebView2. Last response: ${JSON.stringify(lastDomRes)}; Recent logs:\n${childState.logs.slice(-1500)}`,
    )
    const hasCheck2ErrorButtons =
      domState.bodyText.includes("重试") &&
      domState.bodyText.includes("复制错误详情") &&
      domState.bodyText.includes("刷新页面")
    assert.ok(
      !hasCheck2ErrorButtons &&
        !/出错了|复制错误详情|刷新页面|Something went wrong|Application Error|Uncaught Error/i.test(domState.bodyText),
      `Unexpected error UI: ${domState.bodyText}`,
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

    // 6. Real Rust IPC: temp-workspace disk FS round-trip + agent_gate irreversible delete guard
    const testDir = path.join(workspaceDir, "notes")
    const testFile = path.join(testDir, "smoke-check.md")
    const expectedText = "Niko Buddy real desktop IPC smoke check: 第1章正文测试。\n"
    await ui.invokeFromWebview("create_directory", { path: testDir })
    await ui.invokeFromWebview("write_file", { path: testFile, contents: expectedText })
    const existsBefore = await ui.invokeFromWebview("file_exists", { path: testFile })
    assert.equal(existsBefore, true, "Expected smoke file to exist via Rust file_exists")
    const readBack = await ui.invokeFromWebview("read_file", { path: testFile, exactUtf8: true })
    assert.equal(readBack, expectedText, "Read-back content did not match written bytes")
    let gateError = null
    try {
      await ui.invokeFromWebview("delete_file", { path: testFile })
    } catch (err) {
      gateError = err?.message || String(err)
    }
    assert.match(
      String(gateError ?? ""),
      /GATE_REQUIRE_CONFIRM/,
      `Expected delete_file to require confirm gate, got: ${gateError}`,
    )
    log("[PASS] 6/12 Rust IPC FS round-trip + agent_gate confirm guard verified")

    // 7. Real Rust IPC: canon_get_revision
    const canonRev = await ui.invokeFromWebview("canon_get_revision", { projectId: workspaceDir })
    assert.equal(typeof canonRev, "object", `Expected object from canon_get_revision, got ${typeof canonRev}`)
    assert.ok(canonRev !== null, "canon_get_revision returned null")
    log(`[PASS] 7/12 Rust IPC canon_get_revision -> keys=${Object.keys(canonRev).join(",")}`)

    // 8. Real UI project creation (WelcomeScreen -> CreateProjectDialog -> AppLayout) + TrustedWorkspaceRootsCard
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
    log(`[PASS] 8/12 UI project created (${bookAName}) + .novel/status.json/.niko-buddy + TrustedRootsCard CRUD verified`)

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

    const antigravityWriteRes = await ui.invokeFromWebview("mcp_server_write_antigravity_config", {
      profile: "writer-sub",
    })
    assert.equal(antigravityWriteRes?.profile, "writer-sub")
    const isolatedMcpConfigPath = path.join(isolatedHome, ".gemini", "config", "mcp_config.json")
    assert.ok(
      samePath(antigravityWriteRes?.configPath, isolatedMcpConfigPath) && fs.existsSync(isolatedMcpConfigPath),
      `Expected Antigravity config inside isolated home (${isolatedMcpConfigPath}), got: ${JSON.stringify(antigravityWriteRes)}`,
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

    const parsedMcpConfig = JSON.parse(fs.readFileSync(isolatedMcpConfigPath, "utf8"))
    const authHeaderValue = parsedMcpConfig?.mcpServers?.["niko-buddy"]?.headers?.Authorization || ""
    assert.ok(authHeaderValue.startsWith("Bearer "), `Invalid Authorization header in mcp_config.json: ${authHeaderValue}`)
    const bearerToken = authHeaderValue.slice("Bearer ".length).trim()
    assert.ok(bearerToken.length >= 32, "Bearer token unexpectedly short")

    const tokenStatus = await ui.invokeFromWebview("mcp_server_token_status")
    assert.equal(tokenStatus?.configured, true, `Unexpected mcp_server_token_status: ${JSON.stringify(tokenStatus)}`)
    assert.equal(
      JSON.stringify(tokenStatus).includes(bearerToken),
      false,
      "mcp_server_token_status leaked plaintext bearer token!",
    )

    // Verify 401 on unauthorized POST /mcp
    const unauthRes = await mcpPost(MCP_ENDPOINT, null, null, {
      jsonrpc: "2.0",
      id: rpcMsgId++,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "unauth", version: "1.0.0" } },
    })
    assert.equal(unauthRes.status, 401, `Expected HTTP 401 without Bearer token, got ${unauthRes.status}`)

    // Initialize writer-sub & reviewer sessions
    const writerSession = {
      ...(await mcpInitSession("writer-sub", bearerToken, "smoke-writer")),
      token: bearerToken,
    }
    const reviewerSession = {
      ...(await mcpInitSession("reviewer", bearerToken, "smoke-reviewer")),
      token: bearerToken,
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
    await ui.clickSelector('[data-testid="acp-slot-tab-architect"]', "acp-slot-tab-architect")
    const architectLockDom = await waitUntil(async () => {
      return ui.evalJs(`
        const sel = document.querySelector("#acp-mcp-profile-select");
        const hint = document.querySelector('[data-testid="acp-architect-profile-locked-hint"]');
        if (!sel) return false;
        return { disabled: Boolean(sel.disabled), value: sel.value, hasHint: Boolean(hint) };
      `)
    }, "Architect #acp-mcp-profile-select disabled state")
    assert.equal(architectLockDom.disabled, true, `Expected #acp-mcp-profile-select disabled, got: ${JSON.stringify(architectLockDom)}`)
    assert.equal(architectLockDom.hasHint, true, "Expected acp-architect-profile-locked-hint for architect slot")
    log(
      `[PASS] 10/12 LanceDB CJK FTS (hits=${canonSearchRes.hits.length}) + vector chunk match + ACP Architect lock verified`,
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

    // Settings -> InterfaceSection -> disable analytics_enabled & confirm disk + re-entry persistence
    await ui.navigateToView("settings")
    await ui.clickSelector('[data-settings-category="interface"]', "Settings interface category")
    const analyticsInitial = await waitUntil(
      () => ui.evalJs('document.querySelector(\'[role="switch"][id$="-analytics"]\')?.getAttribute("aria-checked")'),
      "analytics switch aria-checked",
    )
    assert.equal(analyticsInitial, "true", `Expected initial analytics switch aria-checked="true", got ${analyticsInitial}`)
    await ui.clickSelector('[role="switch"][id$="-analytics"]', "toggle analytics off")
    await waitUntil(
      () => ui.evalJs('document.querySelector(\'[role="switch"][id$="-analytics"]\')?.getAttribute("aria-checked") === "false"'),
      "analytics switch aria-checked=false",
    )

    const appStateCandidates = [
      HOST_ROAMING_APPDATA ? path.join(HOST_ROAMING_APPDATA, SMOKE_IDENTIFIER, "app-state.json") : "",
      path.join(isolatedRoaming, SMOKE_IDENTIFIER, "app-state.json"),
    ].filter(Boolean)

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
    log(`[PASS] 11/12 WorldLibrary + ForeshadowingPanel abandon + InterfaceSection analytics_enabled=false persisted`)

    // 12. HTTP MCP deduction.{list,read} + exact profile tool counts (56/42/34/28) + AppLayout view/geometry/error sweep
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

    // Profile tool count matrix: FullLegacy=56 (via mcp_session_grant_full), WriterSub=42, Architect=34, Reviewer=28
    const architectSession = {
      ...(await mcpInitSession("architect", bearerToken, "smoke-architect")),
      token: bearerToken,
    }
    const fullLegacySession = {
      ...(await mcpInitSession(null, bearerToken, "smoke-full-legacy")),
      token: bearerToken,
    }

    const writerTools = await mcpListTools(writerSession)
    const architectTools = await mcpListTools(architectSession)
    const reviewerTools = await mcpListTools(reviewerSession)
    const fullProjectScopeTools = await mcpListTools(fullLegacySession)

    assert.equal(writerTools.length, 42, `Expected WriterSub tool count 42, got ${writerTools.length}`)
    assert.equal(architectTools.length, 34, `Expected Architect tool count 34, got ${architectTools.length}`)
    assert.equal(reviewerTools.length, 28, `Expected Reviewer tool count 28, got ${reviewerTools.length}`)
    assert.equal(
      fullProjectScopeTools.length,
      52,
      `Expected FullLegacy (Project scope) tool count 52 before grant, got ${fullProjectScopeTools.length}`,
    )

    await ui.invokeFromWebview("mcp_session_grant_full", { sessionId: fullLegacySession.sessionId })
    const fullGrantedTools = await mcpListTools(fullLegacySession)
    assert.equal(fullGrantedTools.length, 56, `Expected FullLegacy (Full scope) tool count 56, got ${fullGrantedTools.length}`)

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

    for (const viewId of viewIds) {
      await ui.navigateToView(viewId, 15000)
      await sleep(120)
      const viewReport = await ui.evalJs(`
        const contentWrapper = document.querySelector("div.flex.min-h-0.flex-1 > div > div.min-w-0.flex-1");
        const hasContentWrapper = Boolean(contentWrapper);
        const rect = contentWrapper ? contentWrapper.getBoundingClientRect() : { width: 0, height: 0 };
        const wrapperText = contentWrapper ? (contentWrapper.innerText || "") : "";
        const bodyText = document.body?.innerText || "";
        const fullText = wrapperText + "\\n" + bodyText;
        const hasZhErrorButtons =
          fullText.includes("重试") &&
          fullText.includes("复制错误详情") &&
          fullText.includes("刷新页面");
        const hasEnErrorButtons =
          /(Retry|Try again)/i.test(fullText) &&
          /Copy error details/i.test(fullText) &&
          /(Reload page|Refresh page)/i.test(fullText);
        const hasErrorBoundary =
          hasZhErrorButtons ||
          hasEnErrorButtons ||
          /出错了|复制错误详情|刷新页面|Try again.*Copy error details.*Refresh page|Something went wrong|Application Error|Uncaught Error/is.test(fullText);
        return {
          hasContentWrapper,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          hasErrorBoundary,
          errorSnippet: hasErrorBoundary ? wrapperText.slice(0, 600) : null,
          smokeErrors: Array.isArray(window.__smokeErrors) ? window.__smokeErrors : null,
        };
      `)
      assert.equal(
        viewReport?.hasContentWrapper,
        true,
        `View "${viewId}" missing strict contentWrapper (div.flex.min-h-0.flex-1 > div > div.min-w-0.flex-1): ${JSON.stringify(viewReport)}`,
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

    log(
      `[PASS] 12/12 deduction.{list,read} + profiles(56/42/34/28) + ${viewIds.length}-view geometry & zero-error guard verified`,
    )
    log("RESULT: 12/12 real Windows WebView2 + Rust IPC smoke checks passed")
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

main().catch((err) => {
  console.error(`[desktop-smoke] [FAIL] ${err?.stack || err}`)
  process.exit(1)
})
