// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  ACP_SLOT_SESSIONS_STORAGE_KEY,
  clearPersistedAcpSlotSessions,
  loadPersistedAcpSlotModelPrefs,
  loadPersistedAcpSlotSessions,
  loadPersistedBlindReviewMode,
  loadPersistedExtraMcpNames,
  normalizePersistedWorkspaceKey,
  removePersistedAcpSlotSession,
  savePersistedAcpSlotModelPref,
  savePersistedAcpSlotSession,
  savePersistedBlindReviewMode,
  savePersistedExtraMcpNames,
} from "./antigravity-acp-session-persistence"

const SLOT_MODEL_PREFS_STORAGE_KEY = "niko-buddy:acp-slot-model-prefs:v1"
const BLIND_REVIEW_MODE_STORAGE_KEY = "niko-buddy:acp-blind-review-mode:v1"
const EXTRA_MCP_NAMES_STORAGE_KEY = "niko-buddy:acp-extra-mcp-names:v1"

describe("antigravity-acp-session-persistence", () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it("normalizes Windows and POSIX workspace paths consistently", () => {
    expect(normalizePersistedWorkspaceKey("C:\\Books\\Demo\\")).toBe("c:/books/demo")
    expect(normalizePersistedWorkspaceKey("c:/books/demo")).toBe("c:/books/demo")
  })

  it("persists and isolates writer/reviewer/architect slots per workspace", () => {
    const now = 1_750_000_000_000
    savePersistedAcpSlotSession("C:\\Books\\Demo", {
      slot: "writer",
      sessionId: "sess-writer-1",
      cwd: "C:\\Books\\Demo",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      updatedAt: now,
    })
    savePersistedAcpSlotSession("c:/books/demo/", {
      slot: "reviewer",
      sessionId: "sess-rev-1",
      cwd: "C:\\Books\\Demo",
      attachLocalMcp: true,
      mcpProfile: "full-legacy", // reviewer must be locked to "reviewer"
      updatedAt: now + 100,
    })
    savePersistedAcpSlotSession("C:\\Books\\Other", {
      slot: "architect",
      sessionId: "sess-arch-other",
      cwd: "C:\\Books\\Other",
      attachLocalMcp: false,
      mcpProfile: "writer-sub", // architect must be locked to "architect"
      updatedAt: now + 200,
    })

    const demo = loadPersistedAcpSlotSessions("c:/books/demo", now + 500)
    expect(demo.slots.writer?.sessionId).toBe("sess-writer-1")
    expect(demo.slots.writer?.mcpProfile).toBe("writer-sub")
    expect(demo.slots.reviewer?.sessionId).toBe("sess-rev-1")
    expect(demo.slots.reviewer?.mcpProfile).toBe("reviewer")
    expect(demo.slots.architect).toBeUndefined()
    expect(demo.history.writer.map((x) => x.sessionId)).toEqual(["sess-writer-1"])

    const other = loadPersistedAcpSlotSessions("C:\\Books\\Other", now + 500)
    expect(other.slots.architect?.sessionId).toBe("sess-arch-other")
    expect(other.slots.architect?.mcpProfile).toBe("architect")
    expect(other.slots.writer).toBeUndefined()
  })

  it("clamps writer full-legacy privilege back to writer-sub and rejects Bearer/control-char sessionIds", () => {
    const now = 1_750_000_000_000
    savePersistedAcpSlotSession("C:\\Books\\Demo", {
      slot: "writer",
      sessionId: "sess-safe-1",
      cwd: "C:\\Books\\Demo",
      attachLocalMcp: true,
      mcpProfile: "full-legacy",
      updatedAt: now,
    })
    savePersistedAcpSlotSession("C:\\Books\\Demo", {
      slot: "reviewer",
      sessionId: "Bearer secret-token-123",
      cwd: "C:\\Books\\Demo",
      attachLocalMcp: true,
      mcpProfile: "reviewer",
      updatedAt: now + 10,
    })
    savePersistedAcpSlotSession("C:\\Books\\Demo", {
      slot: "architect",
      sessionId: "bad\nsession",
      cwd: "C:\\Books\\Demo",
      attachLocalMcp: false,
      mcpProfile: "architect",
      updatedAt: now + 20,
    })

    const loaded = loadPersistedAcpSlotSessions("C:\\Books\\Demo", now + 50)
    expect(loaded.slots.writer?.mcpProfile).toBe("writer-sub")
    expect(loaded.slots.reviewer).toBeUndefined()
    expect(loaded.slots.architect).toBeUndefined()

    const rawJson = localStorage.getItem(ACP_SLOT_SESSIONS_STORAGE_KEY) ?? ""
    expect(rawJson).not.toContain("Bearer")
    expect(rawJson).not.toContain("full-legacy")
  })

  it("deduplicates history, caps per-slot history to 8, and expires entries beyond 30-day TTL", () => {
    const base = 1_750_000_000_000
    for (let i = 1; i <= 10; i += 1) {
      savePersistedAcpSlotSession("C:\\Books\\Demo", {
        slot: "writer",
        sessionId: `sess-w-${i}`,
        cwd: "C:\\Books\\Demo",
        attachLocalMcp: true,
        mcpProfile: "writer-sub",
        updatedAt: base + i * 1000,
      })
    }
    const fresh = loadPersistedAcpSlotSessions("C:\\Books\\Demo", base + 20_000)
    expect(fresh.slots.writer?.sessionId).toBe("sess-w-10")
    expect(fresh.history.writer).toHaveLength(8)
    expect(fresh.history.writer[0]?.sessionId).toBe("sess-w-10")
    expect(fresh.history.writer[7]?.sessionId).toBe("sess-w-3")

    const after31Days = base + 31 * 24 * 60 * 60 * 1000
    const expired = loadPersistedAcpSlotSessions("C:\\Books\\Demo", after31Days)
    expect(expired.slots.writer).toBeUndefined()
    expect(expired.history.writer).toEqual([])
  })

  it("prunes oldest workspaces beyond 20-workspace LRU cap and tolerates corrupted JSON", () => {
    const base = 1_750_000_000_000
    for (let i = 1; i <= 23; i += 1) {
      savePersistedAcpSlotSession(`C:\\Books\\Ws${i}`, {
        slot: "writer",
        sessionId: `sess-${i}`,
        cwd: `C:\\Books\\Ws${i}`,
        attachLocalMcp: true,
        mcpProfile: "writer-sub",
        updatedAt: base + i * 1000,
      })
    }
    expect(loadPersistedAcpSlotSessions("C:\\Books\\Ws1", base + 30_000).slots.writer).toBeUndefined()
    expect(loadPersistedAcpSlotSessions("C:\\Books\\Ws3", base + 30_000).slots.writer).toBeUndefined()
    expect(loadPersistedAcpSlotSessions("C:\\Books\\Ws4", base + 30_000).slots.writer?.sessionId).toBe("sess-4")
    expect(loadPersistedAcpSlotSessions("C:\\Books\\Ws23", base + 30_000).slots.writer?.sessionId).toBe("sess-23")

    localStorage.setItem(ACP_SLOT_SESSIONS_STORAGE_KEY, "{broken-json")
    expect(loadPersistedAcpSlotSessions("C:\\Books\\Ws23")).toEqual({
      slots: {},
      history: { writer: [], reviewer: [], architect: [] },
    })
  })

  it("supports removing a single slot pointer while keeping history and clearing a workspace", () => {
    const now = Date.now()
    savePersistedAcpSlotSession("C:\\Books\\Demo", {
      slot: "writer",
      sessionId: "sess-w-1",
      cwd: "C:\\Books\\Demo",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      updatedAt: now,
    })
    removePersistedAcpSlotSession("C:\\Books\\Demo", "writer")
    const afterRemove = loadPersistedAcpSlotSessions("C:\\Books\\Demo", now + 100)
    expect(afterRemove.slots.writer).toBeUndefined()
    expect(afterRemove.history.writer.map((x) => x.sessionId)).toEqual(["sess-w-1"])

    clearPersistedAcpSlotSessions("C:\\Books\\Demo")
    expect(loadPersistedAcpSlotSessions("C:\\Books\\Demo", now + 100).history.writer).toEqual([])
  })

  it("P2: 两个不同 workspace 的相同槽位互不覆盖，同一 workspace 的三槽位独立池化", () => {
    const now = 1_750_000_000_000
    savePersistedAcpSlotSession("C:\\Books\\Alpha", {
      slot: "writer",
      sessionId: "sess-alpha-writer",
      cwd: "C:\\Books\\Alpha",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      updatedAt: now,
    })
    savePersistedAcpSlotSession("C:\\Books\\Beta", {
      slot: "writer",
      sessionId: "sess-beta-writer",
      cwd: "C:\\Books\\Beta",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      updatedAt: now + 10,
    })
    savePersistedAcpSlotSession("C:\\Books\\Alpha", {
      slot: "reviewer",
      sessionId: "sess-alpha-reviewer",
      cwd: "C:\\Books\\Alpha",
      attachLocalMcp: true,
      mcpProfile: "reviewer",
      updatedAt: now + 20,
    })
    savePersistedAcpSlotSession("C:\\Books\\Alpha", {
      slot: "architect",
      sessionId: "sess-alpha-architect",
      cwd: "C:\\Books\\Alpha",
      attachLocalMcp: true,
      mcpProfile: "architect",
      updatedAt: now + 30,
    })

    const alpha = loadPersistedAcpSlotSessions("C:\\Books\\Alpha", now + 100)
    const beta = loadPersistedAcpSlotSessions("C:\\Books\\Beta", now + 100)
    expect(alpha.slots.writer?.sessionId).toBe("sess-alpha-writer")
    expect(alpha.slots.reviewer?.sessionId).toBe("sess-alpha-reviewer")
    expect(alpha.slots.architect?.sessionId).toBe("sess-alpha-architect")
    expect(beta.slots.writer?.sessionId).toBe("sess-beta-writer")
    expect(beta.slots.reviewer).toBeUndefined()
    expect(beta.slots.architect).toBeUndefined()
  })

  it("handles inaccessible localStorage getter gracefully without throwing", () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: storage blocked")
      },
    })
    try {
      expect(loadPersistedAcpSlotSessions("C:\\Books\\Blocked")).toEqual({
        slots: {},
        history: { writer: [], reviewer: [], architect: [] },
      })
      expect(() =>
        savePersistedAcpSlotSession("C:\\Books\\Blocked", {
          slot: "writer",
          sessionId: "s-1",
          cwd: "C:\\Books\\Blocked",
          attachLocalMcp: true,
          mcpProfile: "writer-sub",
        }),
      ).not.toThrow()
      expect(() => clearPersistedAcpSlotSessions()).not.toThrow()
      expect(loadPersistedAcpSlotModelPrefs("C:/books/blocked")).toEqual({})
      expect(() => savePersistedAcpSlotModelPref("C:/books/blocked", "writer", { model: "x" })).not.toThrow()
      expect(loadPersistedBlindReviewMode()).toBe(false)
      expect(() => savePersistedBlindReviewMode(true)).not.toThrow()
      expect(loadPersistedExtraMcpNames()).toEqual([])
      expect(() => savePersistedExtraMcpNames(["a"])).not.toThrow()
    } finally {
      if (desc) Object.defineProperty(globalThis, "localStorage", desc)
    }
    expect(loadPersistedAcpSlotModelPrefs("   ")).toEqual({})
    expect(() => savePersistedAcpSlotModelPref("   ", "writer", { model: "x" })).not.toThrow()
  })

  it("persists per-slot model/effort preferences with strict sanitization and blind-review mode toggle", () => {
    savePersistedAcpSlotModelPref("C:\\Books\\Demo", "writer", { model: "gemini-neon-high", effort: "high" })
    savePersistedAcpSlotModelPref("C:\\Books\\Demo", "reviewer", { model: "gemini-helium-high", effort: "xhigh" })
    savePersistedAcpSlotModelPref("C:\\Books\\Demo", "architect", { model: "sk-secret-key", effort: "invalid" })
    savePersistedAcpSlotModelPref("C:\\Books\\Demo", "architect", { model: "gemini-argon\ninjected", effort: "medium" })

    const prefs = loadPersistedAcpSlotModelPrefs("c:/books/demo/")
    expect(prefs.writer).toMatchObject({ slot: "writer", model: "gemini-neon-high", effort: "high" })
    expect(prefs.reviewer).toMatchObject({ slot: "reviewer", model: "gemini-helium-high", effort: "xhigh" })
    expect(prefs.architect).toMatchObject({ slot: "architect", effort: "medium" })
    expect(prefs.architect?.model).toBeUndefined()
    expect(localStorage.getItem(SLOT_MODEL_PREFS_STORAGE_KEY)).not.toContain("sk-secret-key")

    // Clearing both fields deletes the slot entry cleanly
    savePersistedAcpSlotModelPref("C:\\Books\\Demo", "architect", { model: null, effort: null })
    expect(loadPersistedAcpSlotModelPrefs("C:\\Books\\Demo").architect).toBeUndefined()

    // Blind review mode defaults to false and persists explicit toggles
    expect(loadPersistedBlindReviewMode()).toBe(false)
    savePersistedBlindReviewMode(true)
    expect(loadPersistedBlindReviewMode()).toBe(true)
    expect(localStorage.getItem(BLIND_REVIEW_MODE_STORAGE_KEY)).toBe("1")
    savePersistedBlindReviewMode(false)
    expect(loadPersistedBlindReviewMode()).toBe(false)
    expect(localStorage.getItem(BLIND_REVIEW_MODE_STORAGE_KEY)).toBeNull()

    // Partial patch keeps existing field; corrupt JSON and throwing storage degrade cleanly
    savePersistedAcpSlotModelPref("C:\\Books\\Keep", "writer", { model: "gemini-neon-high", effort: "high" })
    savePersistedAcpSlotModelPref("C:\\Books\\Keep", "writer", { effort: "low" })
    expect(loadPersistedAcpSlotModelPrefs("C:\\Books\\Keep").writer).toMatchObject({
      model: "gemini-neon-high",
      effort: "low",
    })
    localStorage.setItem(SLOT_MODEL_PREFS_STORAGE_KEY, "{broken-json")
    expect(loadPersistedAcpSlotModelPrefs("C:\\Books\\Keep")).toEqual({})

    // Delete last slot of last workspace removes storage key completely
    localStorage.clear()
    savePersistedAcpSlotModelPref("C:\\Books\\Only", "writer", { model: "gemini-neon-high" })
    expect(localStorage.getItem(SLOT_MODEL_PREFS_STORAGE_KEY)).not.toBeNull()
    savePersistedAcpSlotModelPref("C:\\Books\\Only", "writer", { model: null, effort: null })
    expect(localStorage.getItem(SLOT_MODEL_PREFS_STORAGE_KEY)).toBeNull()

    // Malformed envelope & slot entries are sanitized safely
    localStorage.setItem(SLOT_MODEL_PREFS_STORAGE_KEY, JSON.stringify([]))
    expect(loadPersistedAcpSlotModelPrefs("C:\\Books\\Bad")).toEqual({})
    localStorage.setItem(SLOT_MODEL_PREFS_STORAGE_KEY, JSON.stringify({ version: 2, workspaces: {} }))
    expect(loadPersistedAcpSlotModelPrefs("C:\\Books\\Bad")).toEqual({})
    localStorage.setItem(
      SLOT_MODEL_PREFS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        workspaces: {
          "   ": { writer: { model: "ok" } },
          "c:/books/bad": "not-an-object",
          "c:/books/mixed": {
            writer: "bad",
            reviewer: { model: "x".repeat(200), effort: "invalid" },
            architect: { model: "gemini-pro", updatedAt: -5 },
          },
        },
      }),
    )
    const mixed = loadPersistedAcpSlotModelPrefs("C:\\Books\\Mixed")
    expect(mixed.writer).toBeUndefined()
    expect(mixed.reviewer).toBeUndefined()
    expect(mixed.architect?.model).toBe("gemini-pro")
    expect(mixed.architect?.updatedAt).toBeGreaterThan(0)

    // Extra MCP names persistence
    expect(loadPersistedExtraMcpNames()).toEqual([])
    savePersistedExtraMcpNames([" weknora ", "WeKnora", "filesystem", ""])
    expect(loadPersistedExtraMcpNames()).toEqual(["weknora", "filesystem"])
    savePersistedExtraMcpNames([])
    expect(localStorage.getItem(EXTRA_MCP_NAMES_STORAGE_KEY)).toBeNull()
    localStorage.setItem(EXTRA_MCP_NAMES_STORAGE_KEY, "{bad-json")
    expect(loadPersistedExtraMcpNames()).toEqual([])

    const origDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        return {
          getItem: () => { throw new Error("read err") },
          setItem: () => { throw new Error("write err") },
          removeItem: () => { throw new Error("remove err") },
        }
      },
    })
    try {
      expect(loadPersistedAcpSlotModelPrefs("C:\\Books\\Keep")).toEqual({})
      expect(() => savePersistedAcpSlotModelPref("C:\\Books\\Keep", "writer", { model: "x" })).not.toThrow()
      expect(loadPersistedBlindReviewMode()).toBe(false)
      expect(() => savePersistedBlindReviewMode(true)).not.toThrow()
      expect(loadPersistedExtraMcpNames()).toEqual([])
      expect(() => savePersistedExtraMcpNames(["a"])).not.toThrow()
    } finally {
      if (origDesc) Object.defineProperty(globalThis, "localStorage", origDesc)
    }
  })
})
