#!/usr/bin/env node
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Real Windows Tauri WebView2 All-Views & All-Buttons + Real Rust IPC Smoke Driver.
 *
 * Launches the isolated `com.niko-buddy.smoke-test` desktop binary (`--features mcp-test`,
 * WebSocket 9223), creates a real temporary novel project in an isolated temp root
 * (zero host AppData / Credential Vault / real book touch), and systematically:
 *   1. Visits all 16 workspace views and verifies zero ErrorBoundary / uncaught error.
 *   2. Visits all 17 Settings categories and sweeps every safe visible button.
 *   3. Runs explicit real-IPC end-to-end button checks on External Control (project MCP
 *      write, Claude Code / Cursor project sync, Codex copy, writer plugin sync).
 *   4. Records every real Rust `invoke(...)` command response and fails fast on any
 *      runtime crash, unhandled rejection, or ErrorBoundary trigger.
 *
 * Usage:
 *   node scripts/tauri-ui-buttons-smoke.mjs [--skip-build] [--port 9223] [--mcp-port 45981] [--report .tmp/desktop-buttons-smoke-report.json]
 *   (MCP port priority: `--mcp-port` > `NIKO_SMOKE_MCP_PORT` > default `45981`, passed to child via `NIKO_BUDDY_MCP_PORT`)
 */

import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { inspectBinaryMcpTestFeatures } from "./tauri-desktop-smoke.mjs"

const ROOT = path.resolve(import.meta.dirname, "..")
const args = process.argv.slice(2)
const skipBuild = args.includes("--skip-build")
const portIdx = args.indexOf("--port")
const wsPort = portIdx >= 0 ? Number(args[portIdx + 1]) : 9223
const reportIdx = args.indexOf("--report")
const reportPath =
  reportIdx >= 0
    ? path.resolve(ROOT, args[reportIdx + 1])
    : path.join(ROOT, ".tmp", "desktop-buttons-smoke-report.json")

const binaryPath = path.join(
  ROOT,
  "src-tauri",
  "target",
  "debug",
  process.platform === "win32" ? "niko-buddy.exe" : "niko-buddy",
)

function resolveSmokeMcpPort(cliArgs) {
  const idx = cliArgs.indexOf("--mcp-port")
  const raw = idx >= 0 ? cliArgs[idx + 1] : process.env.NIKO_SMOKE_MCP_PORT ?? "45981"
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid smoke MCP port: ${String(raw)} (expected integer in 1024..65535)`)
  }
  return port
}

const SMOKE_IDENTIFIER = "com.niko-buddy.smoke-test"
const MCP_HTTP_PORT = resolveSmokeMcpPort(args)
const HOST_ROAMING_APPDATA = process.env.APPDATA || ""
const HOST_LOCAL_APPDATA = process.env.LOCALAPPDATA || ""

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

const ALL_SETTINGS_CATEGORIES = [
  "llm",
  "rerank",
  "embedding",
  "web-search",
  "mcp",
  "external-control",
  "novel",
  "output",
  "skill-library",
  "interface",
  "network",
  "data-management",
  "maintenance",
  "usage-guide",
  "feedback",
  "contact-support",
  "changelog",
]

function log(msg) {
  console.log(`[buttons-smoke] ${msg}`)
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

function cleanupHostSmokeDirs() {
  for (const base of [HOST_ROAMING_APPDATA, HOST_LOCAL_APPDATA]) {
    if (!base) continue
    const dir = path.join(base, SMOKE_IDENTIFIER)
    try {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
  }
}

async function assertPortAvailable(port, label) {
  await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.once("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        reject(new Error(`Port 127.0.0.1:${port} (${label}) is already occupied.`))
      } else {
        reject(err)
      }
    })
    srv.listen({ host: "127.0.0.1", port }, () => {
      srv.close((closeErr) => (closeErr ? reject(closeErr) : resolve()))
    })
  })
}

async function connectWebSocket(url, childState, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    if (childState.exited) {
      throw new Error(`Tauri exited early (code=${childState.code}): ${childState.logs.slice(-1500)}`)
    }
    try {
      return await new Promise((resolve, reject) => {
        const socket = new WebSocket(url)
        const timer = setTimeout(() => {
          try {
            socket.close()
          } catch {
            // ignore
          }
          reject(new Error("WebSocket connect timeout"))
        }, 2000)
        socket.addEventListener("open", () => {
          clearTimeout(timer)
          resolve(socket)
        })
        socket.addEventListener("error", () => {
          clearTimeout(timer)
          reject(new Error("WebSocket refused"))
        })
      })
    } catch (err) {
      lastErr = err
      await sleep(400)
    }
  }
  throw new Error(`Timed out connecting to ${url}: ${lastErr?.message || "unknown"}`)
}

function createRpcClient(ws, childState) {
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
    if (!payload.success) entry.reject(new Error(payload.error || `RPC ${entry.command} failed`))
    else entry.resolve(payload.data)
  })
  ws.addEventListener("close", () => {
    for (const [, entry] of pending.entries()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(`WebSocket closed during ${entry.command}`))
    }
    pending.clear()
  })
  return function callBridge(command, bridgeArgs = {}, timeoutMs = 15000) {
    const id = `btn-${++seq}`
    if (childState.exited) {
      return Promise.reject(new Error(`Tauri exited before ${command}`))
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`Bridge timeout (${timeoutMs}ms) on ${command}`))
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
    `Timed out (${timeoutMs}ms) waiting for ${description}${lastError ? ` (last: ${lastError.message || lastError})` : ""}`,
  )
}

const ERROR_BOUNDARY_DETECT_EXPR = `((rootNode) => {
  const scope = rootNode || document;
  if (document.querySelector("vite-error-overlay")) {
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
      return { triggered: true, snippet: (container.innerText || "").slice(0, 600) };
    }
  }
  return { triggered: false, snippet: null };
})`

function createDriver(callBridge) {
  async function evalJs(script, timeoutMs = 15000) {
    const res = await callBridge("execute_js", { windowLabel: "main", script }, timeoutMs)
    if (res && typeof res === "object" && res.success === false) {
      throw new Error(`execute_js failed: ${res.error || JSON.stringify(res)}`)
    }
    return res && typeof res === "object" && "data" in res ? res.data : res
  }

  async function installGuards() {
    return evalJs(`
      if (!window.__btnSmokeInstalled) {
        window.__btnSmokeInstalled = true;
        window.__btnSmokeErrors = [];
        window.__btnConsoleErrors = [];
        window.__btnIpcTrace = [];
        window.addEventListener("error", (ev) => {
          window.__btnSmokeErrors.push({
            kind: "error",
            message: ev?.message || String(ev?.error || "window error"),
            stack: ev?.error?.stack ? String(ev.error.stack).slice(0, 600) : null,
          });
        });
        window.addEventListener("unhandledrejection", (ev) => {
          const reason = ev?.reason;
          window.__btnSmokeErrors.push({
            kind: "unhandledrejection",
            message: reason?.message || String(reason || "unhandled rejection"),
            stack: reason?.stack ? String(reason.stack).slice(0, 600) : null,
          });
        });
        const origConsoleError = console.error.bind(console);
        console.error = (...cArgs) => {
          try {
            const msg = cArgs.map((a) => (a instanceof Error ? a.message + " " + (a.stack || "") : typeof a === "string" ? a : JSON.stringify(a))).join(" ").slice(0, 600);
            window.__btnConsoleErrors.push({ ts: Date.now(), msg });
          } catch {}
          return origConsoleError(...cArgs);
        };
        const internals = window.__TAURI_INTERNALS__;
        if (internals && typeof internals.invoke === "function" && !internals.__btnSmokeWrapped) {
          const origInvoke = internals.invoke.bind(internals);
          const wrappedInvoke = async (cmd, payload, options) => {
            const t0 = performance.now();
            try {
              const res = await origInvoke(cmd, payload, options);
              if (window.__btnIpcTrace.length < 4000) {
                const keys = res && typeof res === "object" && !Array.isArray(res) ? Object.keys(res).slice(0, 12) : null;
                window.__btnIpcTrace.push({ cmd, ok: true, ms: Math.round(performance.now() - t0), resultType: Array.isArray(res) ? "array" : typeof res, keys });
              }
              return res;
            } catch (err) {
              if (window.__btnIpcTrace.length < 4000) {
                window.__btnIpcTrace.push({ cmd, ok: false, ms: Math.round(performance.now() - t0), error: String(err?.message || err).slice(0, 300) });
              }
              throw err;
            }
          };
          try {
            const desc = Object.getOwnPropertyDescriptor(internals, "invoke");
            if (!desc || desc.writable) {
              internals.invoke = wrappedInvoke;
              internals.__btnSmokeWrapped = true;
            } else if (desc.configurable) {
              Object.defineProperty(internals, "invoke", { value: wrappedInvoke, writable: true, configurable: true });
              internals.__btnSmokeWrapped = true;
            }
          } catch {}
        }
        // Fallback/companion hook on Tauri 2 low-level IPC transport (window.ipc.postMessage)
        // so IPC invocations made through cached ESM invoke bindings are still observed.
        if (window.ipc && typeof window.ipc.postMessage === "function" && !window.ipc.__btnSmokeWrapped) {
          const origPost = window.ipc.postMessage.bind(window.ipc);
          try {
            window.ipc.postMessage = (msg) => {
              try {
                const parsed = typeof msg === "string" ? JSON.parse(msg) : msg;
                const cmd = parsed?.cmd;
                if (typeof cmd === "string" && !cmd.startsWith("plugin:mcp-bridge|") && window.__btnIpcTrace.length < 4000) {
                  window.__btnIpcTrace.push({ cmd, ok: true, ms: 0, resultType: "transport", keys: null });
                }
              } catch {}
              return origPost(msg);
            };
            window.ipc.__btnSmokeWrapped = true;
          } catch {}
        }
      }
      return { ok: true };
    `)
  }

  async function setInputValue(selector, value, label = selector) {
    return waitUntil(
      () =>
        evalJs(`
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el || el.disabled) return false;
          const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (!setter) return false;
          setter.call(el, ${JSON.stringify(value)});
          if (el._valueTracker && typeof el._valueTracker.setValue === "function") el._valueTracker.setValue("");
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return el.value === ${JSON.stringify(value)};
        `),
      `set input ${label}`,
    )
  }

  async function clickSelector(selector, label = selector, timeoutMs = 15000) {
    return waitUntil(
      () =>
        evalJs(`
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
          el.click();
          return true;
        `),
      `click ${label}`,
      timeoutMs,
    )
  }

  async function navigateToView(viewId) {
    await waitUntil(
      () =>
        evalJs(`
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
          for (const hdr of document.querySelectorAll('div[data-nav-group] > button[aria-expanded="false"]')) hdr.click();
          for (const more of document.querySelectorAll('button[data-testid^="nav-more-"][aria-expanded="false"]')) more.click();
          const after = document.querySelector('[data-view=' + ${JSON.stringify(viewId)} + ']');
          if (after) {
            after.scrollIntoView({ block: "nearest" });
            after.click();
            return true;
          }
          return false;
        `),
      `navigate to view ${viewId}`,
      15000,
    )
    await waitUntil(
      () =>
        evalJs(`
          const el = document.querySelector('[data-view=' + ${JSON.stringify(viewId)} + ']');
          return Boolean(el && el.getAttribute("aria-current") === "page");
        `),
      `active view ${viewId}`,
      15000,
    )
    // Wait briefly for lazy Suspense skeleton to settle
    await waitUntil(
      () => evalJs(`!document.querySelector('[data-testid="view-loading-skeleton"]')`),
      `view ${viewId} skeleton settled`,
      12000,
    ).catch(() => {})
    await sleep(250)
  }

  async function checkHealth() {
    return evalJs(`
      const eb = (${ERROR_BOUNDARY_DETECT_EXPR})(document);
      const errors = Array.isArray(window.__btnSmokeErrors) ? window.__btnSmokeErrors.slice() : [];
      const consoleErrors = Array.isArray(window.__btnConsoleErrors) ? window.__btnConsoleErrors.slice() : [];
      return {
        hasErrorBoundary: Boolean(eb?.triggered),
        errorBoundarySnippet: eb?.snippet ?? null,
        errorCount: errors.length,
        errors,
        consoleErrorCount: consoleErrors.length,
        consoleErrors,
      };
    `)
  }

  async function dismissDialogs() {
    await evalJs(`
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      return true;
    `).catch(() => {})
    await sleep(100)
  }

  return { evalJs, installGuards, setInputValue, clickSelector, navigateToView, checkHealth, dismissDialogs }
}

/**
 * Sweep all visible safe buttons inside `containerSelector`.
 * Skips OS file-picker triggers, OS shell openers, destructive/irreversible actions, external URL openers,
 * global home-dir writers, cross-view jump links, and window chrome controls (with explicit skip reasons recorded).
 * If any clicked button still navigates away from the current view/category, `restoreScope` restores it
 * so remaining buttons on the current view are still exercised.
 */
async function sweepSafeButtons(ui, scopeLabel, containerSelector, extraSkipPatterns = [], restoreScope = null) {
  const candidates = await ui.evalJs(`
    const root = document.querySelector(${JSON.stringify(containerSelector)});
    if (!root) return [];
    const skipTestIdRe = /(title-bar|close|minimize|maximize|delete|remove|reset|clear-all|uninstall|destroy|factory|rotate|global|browse|pick-folder|pick-workspace|select-folder|import-file|export-file|open-folder|open-log|open-external|support-link-|support-open-|check-update|download-update|install-update|write-antigravity|install-global|lock-now|set-passphrase|revoke|drop|wipe|purge|zen|focus-mode|proofread|fullscreen|exit-|open-antigravity-acp|jump-|-open-acp|open-mcp-settings|return-chapter|prefill-acp-btn|preview-empty-back-writing|preview-empty-graph|open-settings)/i;
    const skipTextRe = /(选择文件夹|选择目录|选择文件|选择备份包|浏览|打开目录|打开日志|导入文件|导入小说|导入备份|^导入$|导出|删除|清空|重置|恢复出厂|卸载|退出|关闭|检查更新|轮换|重新生成|写入全局|全局安装|立即锁定|设置口令|提交反馈|打开外部|GitHub|官网|邮件|复制并打开|开始拆书|润色|续写|运行流水线|专注|全屏|纯阅读|校对模式|新建项目|切换项目|打开项目|前往|跳转|返回正文|去设置|打开 ACP|打开设置|Delete|Remove|Reset|Clear all|Browse|Select Folder|Select File|Choose File|Pick Workspace|Verify Backup|Import|Export|Uninstall|Quit|Check for updates|Rotate|Regenerate|Global|Lock now|Open folder|Focus mode|Fullscreen|Proofread|New Project|Switch Project)/i;
    const btns = Array.from(root.querySelectorAll("button"));
    const list = [];
    for (let i = 0; i < btns.length; i++) {
      const b = btns[i];
      if (b.disabled || b.getAttribute("aria-disabled") === "true") continue;
      const st = window.getComputedStyle(b);
      if (st.display === "none" || st.visibility === "hidden" || st.pointerEvents === "none") continue;
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (b.closest('[data-testid="title-bar"]') || b.closest("aside")) continue;
      const testId = b.getAttribute("data-testid") || "";
      const aria = b.getAttribute("aria-label") || "";
      const text = (b.innerText || b.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60);
      const label = testId || aria || text || ("button#" + i);
      let skipReason = null;
      if (testId && skipTestIdRe.test(testId)) skipReason = "safety-testid";
      else if (skipTextRe.test(text) || skipTextRe.test(aria)) skipReason = "safety-text";
      else if (b.getAttribute("data-view") || b.getAttribute("data-settings-category")) skipReason = "nav-managed";
      list.push({ index: i, testId, aria, text, label, skipReason });
    }
    return list;
  `)

  const clicked = []
  const skipped = []
  const failures = []
  const seenLabels = new Set()

  for (const item of candidates) {
    if (item.skipReason) {
      skipped.push({ label: item.label, reason: item.skipReason })
      continue
    }
    if (extraSkipPatterns.some((re) => re.test(item.label) || re.test(item.text))) {
      skipped.push({ label: item.label, reason: "scope-skip" })
      continue
    }
    if (seenLabels.has(item.label)) continue
    seenLabels.add(item.label)
    // Cap per-view sweep to avoid clicking 100 identical table row buttons
    if (clicked.length >= 45) {
      skipped.push({ label: item.label, reason: "per-view-cap" })
      continue
    }

    const before = await ui.checkHealth()
    const didClick = await ui.evalJs(`
      const root = document.querySelector(${JSON.stringify(containerSelector)});
      if (!root) return false;
      let target = null;
      if (${JSON.stringify(item.testId)}) {
        target = root.querySelector('[data-testid=' + ${JSON.stringify(item.testId)} + ']');
      }
      if (!target) {
        const btns = Array.from(root.querySelectorAll("button"));
        target = btns.find((b) => {
          if (b.disabled || b.getAttribute("aria-disabled") === "true") return false;
          const r = b.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const aria = b.getAttribute("aria-label") || "";
          const text = (b.innerText || b.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60);
          return (${JSON.stringify(item.aria)} && aria === ${JSON.stringify(item.aria)}) || (${JSON.stringify(item.text)} && text === ${JSON.stringify(item.text)});
        });
      }
      if (!target || target.disabled) return false;
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
      target.click();
      return true;
    `)
    if (!didClick) {
      skipped.push({ label: item.label, reason: "detached-or-disabled" })
      continue
    }
    await sleep(160)
    const after = await ui.checkHealth()
    const newErrors = after.errors.slice(before.errorCount)
    const newConsoleErrors = after.consoleErrors.slice(before.consoleErrorCount)
    clicked.push(item.label)

    if (after.hasErrorBoundary || newErrors.length > 0) {
      failures.push({
        scope: scopeLabel,
        button: item.label,
        hasErrorBoundary: after.hasErrorBoundary,
        errorBoundarySnippet: after.errorBoundarySnippet,
        errors: newErrors,
        consoleErrors: newConsoleErrors,
      })
      break
    }
    // Dismiss any dialog/modal opened by the button so subsequent buttons stay reachable
    await ui.dismissDialogs()
    // Restore current view/category if the clicked button navigated elsewhere
    if (typeof restoreScope === "function") {
      await restoreScope()
    }
  }

  return { clicked, skipped, failures }
}

async function main() {
  const preflight = inspectBinaryMcpTestFeatures(binaryPath)
  if (!preflight.exists || !preflight.isReady) {
    if (skipBuild) {
      throw new Error(
        `mcp-test debug binary not ready at ${binaryPath} (missing: ${preflight.missing.join(", ")}).`,
      )
    }
    throw new Error(
      `mcp-test debug binary not built yet at ${binaryPath}. Run npm run test:desktop-smoke first or build with --features mcp-test.`,
    )
  }

  await assertPortAvailable(MCP_HTTP_PORT, "MCP HTTP server")
  await assertPortAvailable(wsPort, "mcp-bridge WebSocket")
  cleanupHostSmokeDirs()

  const tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "niko-buttons-smoke-")))
  const webviewDataDir = path.join(tempRoot, "webview2-data")
  const isolatedHome = path.join(tempRoot, "home")
  const isolatedRoaming = path.join(isolatedHome, "AppData", "Roaming")
  const isolatedLocal = path.join(isolatedHome, "AppData", "Local")
  const isolatedDesktop = path.join(isolatedHome, "Desktop")
  const isolatedDocuments = path.join(isolatedHome, "Documents")
  const isolatedDownloads = path.join(isolatedHome, "Downloads")
  const booksDir = path.join(tempRoot, "books")
  for (const d of [
    webviewDataDir,
    isolatedHome,
    isolatedRoaming,
    isolatedLocal,
    isolatedDesktop,
    isolatedDocuments,
    isolatedDownloads,
    booksDir,
  ]) {
    fs.mkdirSync(d, { recursive: true })
  }

  const childEnv = { ...process.env }
  childEnv.NIKO_BUDDY_MCP_PORT = String(MCP_HTTP_PORT)
  for (const k of LLM_KEY_ENV_VARS) delete childEnv[k]
  childEnv.WEBVIEW2_USER_DATA_FOLDER = webviewDataDir
  childEnv.APPDATA = isolatedRoaming
  childEnv.LOCALAPPDATA = isolatedLocal
  childEnv.USERPROFILE = isolatedHome
  childEnv.HOME = isolatedHome

  const childState = { exited: false, code: null, signal: null, logs: "" }
  let child = null
  let ws = null

  const report = {
    startedAt: new Date().toISOString(),
    binaryPath,
    views: [],
    settingsCategories: [],
    externalControlDeepChecks: [],
    ipcSummary: {},
    failures: [],
    consoleErrors: [],
  }

  try {
    log(`launching ${binaryPath} (isolated tempRoot=${tempRoot})`)
    child = spawn(binaryPath, [], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], windowsHide: false, env: childEnv })
    child.stdout?.on("data", (c) => (childState.logs += c.toString("utf8")))
    child.stderr?.on("data", (c) => (childState.logs += c.toString("utf8")))
    child.on("exit", (code, signal) => {
      childState.exited = true
      childState.code = code
      childState.signal = signal
    })

    ws = await connectWebSocket(`ws://127.0.0.1:${wsPort}`, childState, 45000)
    const callBridge = createRpcClient(ws, childState)
    const ui = createDriver(callBridge)

    await waitUntil(async () => {
      const info = await callBridge("list_windows")
      const wins = Array.isArray(info) ? info : info?.windows ?? []
      return wins.length >= 1
    }, "main window ready", 60000)

    await waitUntil(
      () =>
        ui.evalJs(`
          const root = document.getElementById("root");
          const inv = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke;
          return Boolean(root && root.childElementCount > 0 && typeof inv === "function");
        `),
      "React root & Tauri invoke mounted",
      30000,
    )
    await ui.installGuards()
    log("WebView2 mounted and runtime error + IPC trace guards installed")

    // Create an isolated smoke novel project via the real WelcomeScreen -> CreateProjectDialog
    const bookName = "SmokeButtonsBook"
    const bookPath = path.join(booksDir, bookName)
    await waitUntil(
      () =>
        ui.evalJs(`
          const btn = Array.from(document.querySelectorAll("button")).find((b) => /新建项目|New Project|新建小说/i.test(b.textContent || ""));
          if (!btn || btn.disabled) return false;
          btn.click();
          return true;
        `),
      "WelcomeScreen new project button",
      15000,
    )
    await ui.setInputValue("#name", bookName, "CreateProjectDialog #name")
    await ui.setInputValue("#path", booksDir, "CreateProjectDialog #path")
    await ui.clickSelector('[role="dialog"] button[type="submit"]', "CreateProjectDialog submit")
    await waitUntil(
      () =>
        ui.evalJs(`
          return Boolean(
            document.querySelector('[data-view="director"][aria-current="page"]') &&
            !document.querySelector('[data-testid="create-step-0"]')
          );
        `),
      "AppLayout hydrated with SmokeButtonsBook",
      25000,
    )
    await waitUntil(() => fs.existsSync(path.join(bookPath, ".novel", "status.json")), "book .novel/status.json", 20000)

    // Seed a realistic chapter and character page inside the isolated smoke book
    const chaptersDir = path.join(bookPath, "QM", "chapters")
    const charsDir = path.join(bookPath, "QM", "entities", "characters")
    fs.mkdirSync(chaptersDir, { recursive: true })
    fs.mkdirSync(charsDir, { recursive: true })
    fs.writeFileSync(
      path.join(chaptersDir, "chapter-001.md"),
      "---\ntitle: 第1章 试机冒烟\n---\n\n雨夜灯火未熄，林墨推开当铺木门，将账本拍在柜台上。\n",
      "utf8",
    )
    fs.writeFileSync(
      path.join(charsDir, "林墨.md"),
      '---\nname: "林墨"\nrole: "主角"\n---\n\n- 欲望：查清旧账\n- 缺陷：不信旁人\n',
      "utf8",
    )
    log(`isolated project created & seeded at ${bookPath}`)

    // Phase A: Dynamically collect ALL expanded sidebar views and sweep every single one
    const discoveredViews = await waitUntil(
      () =>
        ui.evalJs(`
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
            .map((el) => el.getAttribute("data-view"))
            .filter(Boolean);
          return ids.length >= 10 ? Array.from(new Set(ids)) : null;
        `),
      "collect all expanded AppLayout sidebar views",
      15000,
    )
    log(`discovered ${discoveredViews.length} live sidebar views: ${discoveredViews.join(", ")}`)

    for (const viewId of discoveredViews) {
      const t0 = Date.now()
      const before = await ui.checkHealth()
      await ui.navigateToView(viewId)
      const afterNav = await ui.checkHealth()
      const navErrors = afterNav.errors.slice(before.errorCount)
      if (afterNav.hasErrorBoundary || navErrors.length > 0) {
        const fail = {
          scope: `view:${viewId}`,
          button: "<navigate>",
          hasErrorBoundary: afterNav.hasErrorBoundary,
          errorBoundarySnippet: afterNav.errorBoundarySnippet,
          errors: navErrors,
        }
        report.failures.push(fail)
        report.views.push({ viewId, ok: false, ms: Date.now() - t0, clicked: 0, skipped: 0, failure: fail })
        log(`[FAIL] view:${viewId} crashed on mount: ${JSON.stringify(fail)}`)
        continue
      }
      // For settings we do deep per-category sweep in Phase B
      if (viewId === "settings") {
        report.views.push({ viewId, ok: true, ms: Date.now() - t0, clicked: 0, skipped: 0 })
        log(`[PASS] view:settings mounted cleanly (${Date.now() - t0}ms)`)
        continue
      }
      const restoreView = async () => {
        const stillHere = await ui.evalJs(
          `Boolean(document.querySelector('[data-view=' + ${JSON.stringify(viewId)} + '][aria-current="page"]'))`,
        )
        if (!stillHere) {
          await ui.navigateToView(viewId)
        }
      }
      const sweep = await sweepSafeButtons(ui, `view:${viewId}`, "main", [], restoreView)
      report.failures.push(...sweep.failures)
      const ok = sweep.failures.length === 0
      report.views.push({
        viewId,
        ok,
        ms: Date.now() - t0,
        clicked: sweep.clicked.length,
        clickedLabels: sweep.clicked,
        skipped: sweep.skipped.length,
      })
      log(
        `[${ok ? "PASS" : "FAIL"}] view:${viewId} (${Date.now() - t0}ms, clicked=${sweep.clicked.length}, skipped=${sweep.skipped.length})`,
      )
    }

    // Phase B: All 17 settings categories
    await ui.navigateToView("settings")
    for (const catId of ALL_SETTINGS_CATEGORIES) {
      const t0 = Date.now()
      const before = await ui.checkHealth()
      // If a button in a previous category jumped to another view, return to settings cleanly
      const hasSettingsNav = await ui.evalJs(`Boolean(document.querySelector('[data-settings-category]'))`)
      if (!hasSettingsNav) {
        await ui.navigateToView("settings")
      }
      await ui.clickSelector(`[data-settings-category="${catId}"]`, `settings:${catId}`)
      await sleep(250)
      const afterNav = await ui.checkHealth()
      const navErrors = afterNav.errors.slice(before.errorCount)
      if (afterNav.hasErrorBoundary || navErrors.length > 0) {
        const fail = {
          scope: `settings:${catId}`,
          button: "<select-category>",
          hasErrorBoundary: afterNav.hasErrorBoundary,
          errorBoundarySnippet: afterNav.errorBoundarySnippet,
          errors: navErrors,
        }
        report.failures.push(fail)
        report.settingsCategories.push({ catId, ok: false, ms: Date.now() - t0, clicked: 0, skipped: 0, failure: fail })
        log(`[FAIL] settings:${catId} crashed on select: ${JSON.stringify(fail)}`)
        continue
      }
      // For external-control we do controlled deep checks in Phase C right after
      const extraSkip = catId === "external-control" ? [/external-control-scope-full/i] : []
      const restoreSettingsCat = async () => {
        const stillOnCat = await ui.evalJs(`
          const onSettings = Boolean(document.querySelector('[data-view="settings"][aria-current="page"]'));
          if (!onSettings) return false;
          const catBtn = document.querySelector('[data-settings-category=' + ${JSON.stringify(catId)} + ']');
          return Boolean(catBtn && (catBtn.getAttribute("aria-current") === "page" || catBtn.getAttribute("data-active") === "true" || catBtn.className.includes("bg-accent") || catBtn.className.includes("text-foreground")));
        `)
        if (!stillOnCat) {
          const hasSettingsNavNow = await ui.evalJs(`Boolean(document.querySelector('[data-settings-category]'))`)
          if (!hasSettingsNavNow) {
            await ui.navigateToView("settings")
          }
          await ui.clickSelector(`[data-settings-category="${catId}"]`, `restore settings:${catId}`)
          await sleep(120)
        }
      }
      const sweep = await sweepSafeButtons(ui, `settings:${catId}`, "main", extraSkip, restoreSettingsCat)
      report.failures.push(...sweep.failures)
      const ok = sweep.failures.length === 0
      report.settingsCategories.push({
        catId,
        ok,
        ms: Date.now() - t0,
        clicked: sweep.clicked.length,
        clickedLabels: sweep.clicked,
        skipped: sweep.skipped.length,
      })
      log(
        `[${ok ? "PASS" : "FAIL"}] settings:${catId} (${Date.now() - t0}ms, clicked=${sweep.clicked.length}, skipped=${sweep.skipped.length})`,
      )
    }

    // Phase C: Deep Real-IPC button assertions on External Control (including the exact #profile fix!)
    const hasSettingsNavBeforeDeep = await ui.evalJs(`Boolean(document.querySelector('[data-settings-category]'))`)
    if (!hasSettingsNavBeforeDeep) {
      await ui.navigateToView("settings")
    }
    await ui.clickSelector('[data-settings-category="external-control"]', "settings:external-control (deep)")
    await sleep(250)

    const runDeepCheck = async (name, fn) => {
      const before = await ui.checkHealth()
      try {
        const detail = await fn()
        const after = await ui.checkHealth()
        const newErrors = after.errors.slice(before.errorCount)
        if (after.hasErrorBoundary || newErrors.length > 0) {
          throw new Error(
            `Runtime/ErrorBoundary failure: eb=${after.hasErrorBoundary} snippet=${after.errorBoundarySnippet} errors=${JSON.stringify(newErrors)}`,
          )
        }
        report.externalControlDeepChecks.push({ name, ok: true, detail })
        log(`[PASS] deep:${name} -> ${JSON.stringify(detail)}`)
      } catch (err) {
        const msg = err?.message || String(err)
        report.externalControlDeepChecks.push({ name, ok: false, error: msg })
        report.failures.push({ scope: "external-control-deep", button: name, errors: [{ message: msg }] })
        log(`[FAIL] deep:${name} -> ${msg}`)
      }
    }

    await runDeepCheck("write-project-mcp-config", async () => {
      await ui.clickSelector('[data-testid="external-control-write-project-mcp"]', "write project mcp_config.json")
      const resultText = await waitUntil(
        () => ui.evalJs(`document.querySelector('[data-testid="external-control-project-mcp-result"]')?.innerText || null`),
        "external-control-project-mcp-result rendered",
        15000,
      )
      assert.match(resultText, /writer-sub|mcp_config\.json/i, `Unexpected result text: ${resultText}`)
      const diskCfg = path.join(bookPath, ".agents", "plugins", "nb-local", "mcp_config.json")
      assert.equal(fs.existsSync(diskCfg), true, `Expected ${diskCfg} on disk`)
      return { resultText: resultText.slice(0, 140), diskExists: true }
    })

    await runDeepCheck("write-project-claude-code-mcp", async () => {
      await ui.clickSelector(
        '[data-testid="external-control-write-project-claude-code"]',
        "write project .mcp.json (Claude Code)",
      )
      const resultText = await waitUntil(
        () =>
          ui.evalJs(
            `document.querySelector('[data-testid="external-control-project-client-sync-result"]')?.innerText || null`,
          ),
        "external-control-project-client-sync-result (claude-code)",
        15000,
      )
      assert.equal(fs.existsSync(path.join(bookPath, ".mcp.json")), true, "Expected .mcp.json on disk")
      return { resultText: resultText.slice(0, 140) }
    })

    await runDeepCheck("write-project-cursor-mcp", async () => {
      await ui.clickSelector('[data-testid="external-control-write-project-cursor"]', "write project .cursor/mcp.json")
      const resultText = await waitUntil(
        () =>
          ui.evalJs(
            `document.querySelector('[data-testid="external-control-project-client-sync-result"]')?.innerText || null`,
          ),
        "external-control-project-client-sync-result (cursor)",
        15000,
      )
      assert.equal(fs.existsSync(path.join(bookPath, ".cursor", "mcp.json")), true, "Expected .cursor/mcp.json on disk")
      return { resultText: resultText.slice(0, 140) }
    })

    await runDeepCheck("copy-codex-toml-snippet", async () => {
      await ui.clickSelector('[data-testid="external-control-copy-codex-snippet"]', "copy Codex TOML snippet")
      await sleep(200)
      return { clicked: true }
    })

    await runDeepCheck("sync-project-writer-plugin", async () => {
      await ui.clickSelector('[data-testid="external-control-sync-writer-plugin"]', "sync project writer plugin")
      const feedback = await waitUntil(
        () => ui.evalJs(`document.querySelector('[data-testid="external-control-writer-plugin-feedback"]')?.innerText || null`),
        "writer plugin sync feedback",
        15000,
      )
      return { feedback: feedback.slice(0, 120) }
    })

    // Phase D: Direct Real-IPC Wire-Contract & Response Verification against live Rust backend
    const ipcContractChecks = [
      {
        cmd: "mcp_server_status",
        args: {},
        validate: `typeof res?.running === "boolean" && typeof res?.endpoint === "string" && typeof res?.tool_count === "number" && Array.isArray(res?.sessions)`,
      },
      {
        cmd: "mcp_server_token_status",
        args: {},
        validate: `typeof res?.configured === "boolean" && typeof res?.maskedPreview === "string" && typeof res?.fingerprint === "string"`,
      },
      {
        cmd: "mcp_server_get_autostart_config",
        args: {},
        validate: `typeof res?.enabled === "boolean" && typeof res?.scope === "string" && Array.isArray(res?.allowedScopes)`,
      },
      {
        cmd: "mcp_server_get_auth_diagnostics",
        args: {},
        validate: `typeof res?.activeBackoffBuckets === "number" && Array.isArray(res?.events)`,
      },
      {
        cmd: "mcp_server_inspect_antigravity_config",
        args: {},
        validate: `typeof res?.exists === "boolean" && typeof res?.configPath === "string" && typeof res?.isDualProfile === "boolean"`,
      },
      {
        cmd: "mcp_clipper_token_status",
        args: {},
        validate: `typeof res?.configured === "boolean" && typeof res?.fingerprint === "string"`,
      },
      {
        cmd: "trusted_workspace_roots_get",
        args: {},
        validate: `Array.isArray(res)`,
      },
      {
        cmd: "app_lock_state",
        args: {},
        validate: `["not_configured", "locked", "unlocked"].includes(res)`,
      },
      {
        cmd: "antigravity_acp_status",
        args: {},
        validate: `typeof res?.connected === "boolean"`,
      },
      {
        cmd: "antigravity_acp_ecosystem_info",
        args: {},
        validate: `res !== null && typeof res === "object"`,
      },
      {
        cmd: "mcp_server_write_project_antigravity_config",
        args: { projectPath: bookPath, profile: "writer-sub", dualProfile: true, compact: true },
        validate: `typeof res?.profile === "string" && typeof res?.configPath === "string" && typeof res?.projectPath === "string" && typeof res?.tokenStatus?.fingerprint === "string" && res?.config === undefined`,
      },
    ]

    report.ipcContractChecks = []
    for (const check of ipcContractChecks) {
      await runDeepCheck(`ipc:${check.cmd}`, async () => {
        const result = await ui.evalJs(`
          return (async () => {
            const inv = window.__TAURI_INTERNALS__?.invoke || window.__TAURI__?.core?.invoke;
            if (typeof inv !== "function") throw new Error("Tauri invoke unavailable");
            const t0 = performance.now();
            const res = await inv(${JSON.stringify(check.cmd)}, ${JSON.stringify(check.args)});
            const ms = Math.round(performance.now() - t0);
            const valid = Boolean(${check.validate});
            const keys = res && typeof res === "object" && !Array.isArray(res) ? Object.keys(res) : null;
            return { valid, ms, resultType: Array.isArray(res) ? "array" : typeof res, keys };
          })();
        `)
        if (!result?.valid) {
          throw new Error(`Wire contract check failed for ${check.cmd}: ${JSON.stringify(result)}`)
        }
        report.ipcContractChecks.push({ cmd: check.cmd, ok: true, ...result })
        return result
      })
    }

    // Collect full IPC trace & console error telemetry
    const telemetry = await ui.evalJs(`
      return {
        ipcTrace: Array.isArray(window.__btnIpcTrace) ? window.__btnIpcTrace : [],
        consoleErrors: Array.isArray(window.__btnConsoleErrors) ? window.__btnConsoleErrors : [],
        smokeErrors: Array.isArray(window.__btnSmokeErrors) ? window.__btnSmokeErrors : [],
      };
    `)
    const summary = {}
    for (const ev of telemetry.ipcTrace) {
      if (!summary[ev.cmd]) summary[ev.cmd] = { ok: 0, err: 0, maxMs: 0, sampleKeys: null, sampleErr: null }
      const s = summary[ev.cmd]
      if (ev.ok) {
        s.ok++
        if (!s.sampleKeys && ev.keys) s.sampleKeys = ev.keys
      } else {
        s.err++
        if (!s.sampleErr && ev.error) s.sampleErr = ev.error
      }
      if (ev.ms > s.maxMs) s.maxMs = ev.ms
    }
    report.ipcSummary = summary
    report.consoleErrors = telemetry.consoleErrors
    report.finishedAt = new Date().toISOString()

    fs.mkdirSync(path.dirname(reportPath), { recursive: true })
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8")

    const totalButtonsClicked =
      report.views.reduce((s, v) => s + (v.clicked || 0), 0) +
      report.settingsCategories.reduce((s, c) => s + (c.clicked || 0), 0) +
      report.externalControlDeepChecks.length
    const uniqueIpcCommands = Object.keys(summary).length
    const totalIpcCalls = telemetry.ipcTrace.length

    log(
      `SUMMARY: views=${report.views.filter((v) => v.ok).length}/${report.views.length}, settings=${report.settingsCategories.filter((c) => c.ok).length}/${report.settingsCategories.length}, deep=${report.externalControlDeepChecks.filter((d) => d.ok).length}/${report.externalControlDeepChecks.length}, buttonsClicked=${totalButtonsClicked}, ipcCalls=${totalIpcCalls} (${uniqueIpcCommands} unique commands), failures=${report.failures.length}, consoleErrors=${report.consoleErrors.length}`,
    )
    log(`Report saved to ${reportPath}`)

    if (report.failures.length > 0) {
      console.error("[buttons-smoke] FAILURES:", JSON.stringify(report.failures, null, 2))
      process.exitCode = 1
    }
  } finally {
    try {
      ws?.close()
    } catch {
      // ignore
    }
    killProcessTree(child?.pid)
    await sleep(500)
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
    cleanupHostSmokeDirs()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[buttons-smoke] [FAIL] ${err?.stack || err}`)
    process.exit(1)
  })
}
