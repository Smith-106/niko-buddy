#!/usr/bin/env node
/**
 * Real Windows Tauri WebView2 + Rust IPC smoke E2E driver.
 *
 * Uses the `mcp-test` Cargo feature (`tauri-plugin-mcp-bridge` WebSocket 9223)
 * with a test-only Tauri config overlay (`scripts/tauri.mcp-test.conf.json`) so
 * production release binaries keep zero test-bridge attack surface.
 */

import { spawn, spawnSync } from "node:child_process"
import assert from "node:assert/strict"
import fs from "node:fs"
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

function log(msg) {
  console.log(`[desktop-smoke] ${msg}`)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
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

const SCHEMA_SNAPSHOT_PATHS = [
  "src-tauri/gen/schemas/acl-manifests.json",
  "src-tauri/gen/schemas/desktop-schema.json",
  "src-tauri/gen/schemas/windows-schema.json",
].map((rel) => path.join(ROOT, rel))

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

async function main() {
  if (shouldBuild || (!skipBuild && !fs.existsSync(binaryPath))) {
    buildMcpTestBinary()
  }
  if (!fs.existsSync(binaryPath)) {
    throw new Error(`Tauri debug binary not found at ${binaryPath}. Run with --build or npm run test:desktop-smoke.`)
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "niko-desktop-smoke-"))
  const webviewDataDir = path.join(tempRoot, "webview2-data")
  const workspaceDir = path.join(tempRoot, "workspace")
  fs.mkdirSync(webviewDataDir, { recursive: true })
  fs.mkdirSync(workspaceDir, { recursive: true })

  const childState = { exited: false, code: null, signal: null, logs: "" }
  let child = null
  let ws = null

  try {
    log(`launching ${binaryPath} (WEBVIEW2_USER_DATA_FOLDER=${webviewDataDir})...`)
    child = spawn(binaryPath, [], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
      env: {
        ...process.env,
        WEBVIEW2_USER_DATA_FOLDER: webviewDataDir,
      },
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
    log(`[PASS] 1/7 window booted ("${winInfo.title}", ${winInfo.width}x${winInfo.height})`)

    // 2. Poll real React DOM mount & __TAURI__ IPC bridge availability in WebView2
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
            return {
              hasRoot: Boolean(root),
              childCount: root ? root.childElementCount : 0,
              textLen: root ? (root.innerText || "").trim().length : 0,
              hasInvoke: typeof invokeFn === "function",
              bodySnippet: (document.body?.innerText || "").slice(0, 300),
            };
          `,
        })
        lastDomRes = res
        const data = res && typeof res === "object" && "data" in res ? res.data : res
        if ((res?.success !== false) && data?.childCount > 0 && data?.hasInvoke) {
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
    assert.ok(!/Application Error|Uncaught Error/i.test(domState.bodySnippet), `Unexpected error UI: ${domState.bodySnippet}`)
    log(`[PASS] 2/7 React WebView2 mounted (children=${domState.childCount}, textLen=${domState.textLen}, invoke=true)`)

    // Helper: run async invoke() inside the live WebView2 context
    async function invokeFromWebview(cmd, invokeArgs = {}) {
      const res = await callBridge("execute_js", {
        windowLabel: "main",
        script: `
          const invokeFn = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke;
          return await invokeFn(${JSON.stringify(cmd)}, ${JSON.stringify(invokeArgs)});
        `,
      })
      if (res && typeof res === "object" && res.success === false) {
        throw new Error(`WebView execute_js(${cmd}) failed: ${res.error || JSON.stringify(res)}`)
      }
      return res && typeof res === "object" && "data" in res ? res.data : res
    }

    // 3. Real Rust IPC: app_lock_state (returns snake_case LockState enum string)
    const lockState = await invokeFromWebview("app_lock_state")
    assert.ok(
      typeof lockState === "string" && ["not_configured", "locked", "unlocked"].includes(lockState),
      `Unexpected app_lock_state: ${JSON.stringify(lockState)}`,
    )
    log(`[PASS] 3/7 Rust IPC app_lock_state -> ${lockState}`)

    // 4. Real Rust IPC: antigravity_acp_status
    const acpStatus = await invokeFromWebview("antigravity_acp_status")
    assert.equal(typeof acpStatus, "object", `Expected object from antigravity_acp_status, got ${typeof acpStatus}`)
    assert.ok(acpStatus !== null, "antigravity_acp_status returned null")
    log(`[PASS] 4/7 Rust IPC antigravity_acp_status -> keys=${Object.keys(acpStatus).join(",")}`)

    // 5. Real Rust IPC: get_device_fingerprint_cmd
    const fingerprint = await invokeFromWebview("get_device_fingerprint_cmd")
    assert.equal(typeof fingerprint, "string", "Expected string device fingerprint")
    assert.ok(fingerprint.trim().length >= 8, `Unexpected short fingerprint: ${fingerprint}`)
    log(`[PASS] 5/7 Rust IPC get_device_fingerprint_cmd -> len=${fingerprint.length}`)

    // 6. Real Rust IPC: temp-workspace disk FS round-trip + agent_gate irreversible delete guard
    const testDir = path.join(workspaceDir, "notes")
    const testFile = path.join(testDir, "smoke-check.md")
    const expectedText = "Niko Buddy real desktop IPC smoke check: 第1章正文测试。\n"
    await invokeFromWebview("create_directory", { path: testDir })
    await invokeFromWebview("write_file", { path: testFile, contents: expectedText })
    const existsBefore = await invokeFromWebview("file_exists", { path: testFile })
    assert.equal(existsBefore, true, "Expected smoke file to exist via Rust file_exists")
    const readBack = await invokeFromWebview("read_file", { path: testFile, exactUtf8: true })
    assert.equal(readBack, expectedText, "Read-back content did not match written bytes")
    let gateError = null
    try {
      await invokeFromWebview("delete_file", { path: testFile })
    } catch (err) {
      gateError = err?.message || String(err)
    }
    assert.match(
      String(gateError ?? ""),
      /GATE_REQUIRE_CONFIRM/,
      `Expected delete_file to require confirm gate, got: ${gateError}`,
    )
    log("[PASS] 6/7 Rust IPC FS round-trip + agent_gate confirm guard verified")

    // 7. Real Rust IPC: canon_get_revision
    const canonRev = await invokeFromWebview("canon_get_revision", { projectId: workspaceDir })
    assert.equal(typeof canonRev, "object", `Expected object from canon_get_revision, got ${typeof canonRev}`)
    assert.ok(canonRev !== null, "canon_get_revision returned null")
    log(`[PASS] 7/7 Rust IPC canon_get_revision -> keys=${Object.keys(canonRev).join(",")}`)

    log("RESULT: 7/7 real Windows WebView2 + Rust IPC smoke checks passed")
  } finally {
    try {
      ws?.close()
    } catch {
      // ignore
    }
    killProcessTree(child?.pid)
    // Brief wait so WebView2 releases temp folder file handles before cleanup on Windows
    await sleep(300)
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      // best-effort temp cleanup
    }
  }
}

main().catch((err) => {
  console.error(`[desktop-smoke] [FAIL] ${err?.stack || err}`)
  process.exit(1)
})
