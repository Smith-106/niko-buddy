// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const invokeMock = vi.hoisted(() => vi.fn())

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}))

import {
  extractToolCallDiff,
  forkAntigravityAcpSession,
  getAntigravityAcpEcosystemInfo,
  isReviewerForbiddenMode,
  listAntigravityAcpSessions,
  parseAcpUsageUpdate,
  setAntigravityAcpMode,
} from "./antigravity-acp-allround-client"
import {
  connectAntigravityAcp,
  createAntigravityAcpSession,
  loadAntigravityAcpSession,
  parseAcpSessionUpdate,
  sendAntigravityAcpPrompt,
} from "./antigravity-acp-client"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import {
  computeContextWindowFill,
  extractAllWorkspaceFilesFromTree,
} from "@/components/novel/antigravity-acp-context-helpers"

beforeEach(() => {
  invokeMock.mockReset()
  useAntigravityAcpStore.setState(useAntigravityAcpStore.getInitialState())
})

describe("antigravity-acp-allround-client", () => {
  it("enforces fail-closed read-only mode whitelist for Reviewer", () => {
    expect(isReviewerForbiddenMode("default")).toBe(false)
    expect(isReviewerForbiddenMode("plan")).toBe(false)
    expect(isReviewerForbiddenMode("read-only")).toBe(false)
    expect(isReviewerForbiddenMode("PLAN")).toBe(false)
    expect(isReviewerForbiddenMode("accept-edits")).toBe(true)
    expect(isReviewerForbiddenMode("auto")).toBe(true)
    expect(isReviewerForbiddenMode("yolo")).toBe(true)
    expect(isReviewerForbiddenMode("")).toBe(true)
  })

  it("extracts tool call diffs from content arrays, objects, or rawOutput and redacts secrets", () => {
    const diff = extractToolCallDiff({
      content: [
        { type: "text", text: "ignored" },
        {
          type: "diff",
          path: "src/app.ts",
          oldText: "const k = 'Bearer secretToken123456'",
          newText: "const k = 'sk-abcdefghijklmno'",
        },
      ],
    })
    expect(diff).toEqual({
      path: "src/app.ts",
      oldText: "const k = 'Bearer [REDACTED]'",
      newText: "const k = '[REDACTED]'",
    })

    const fromRaw = extractToolCallDiff({
      rawOutput: {
        type: "diff",
        filePath: "README.md",
        newText: "A".repeat(2500),
      },
    })
    expect(fromRaw?.path).toBe("README.md")
    expect(fromRaw?.oldText).toBeNull()
    expect(fromRaw?.newText?.endsWith("\n…")).toBe(true)

    expect(extractToolCallDiff({ content: { type: "diff", path: "no-body.ts" } })).toBeUndefined()
    expect(extractToolCallDiff({ content: { type: "diff", path: "   ", newText: "x" } })).toBeUndefined()
    expect(
      extractToolCallDiff({ content: { type: "diff", path: "single.ts", oldText: "a", newText: "b" } }),
    ).toEqual({ path: "single.ts", oldText: "a", newText: "b" })
    expect(extractToolCallDiff({ content: "not-an-object" })).toBeUndefined()
  })

  it("parses live usage_update notifications into context window telemetry", () => {
    expect(parseAcpUsageUpdate({ used: 42000.9, size: 200000 })).toEqual({
      type: "usage_update",
      used: 42000,
      size: 200000,
    })
    expect(parseAcpUsageUpdate({ usedTokens: 1000, contextWindowSize: 128000 })).toEqual({
      type: "usage_update",
      used: 1000,
      size: 128000,
    })
    expect(parseAcpUsageUpdate({ used: -1, size: 1000 })).toBeNull()
    expect(parseAcpUsageUpdate({ used: 100, size: 0 })).toBeNull()
    expect(parseAcpUsageUpdate({})).toBeNull()

    const parsed = parseAcpSessionUpdate({
      update: {
        sessionUpdate: "usage_update",
        used: 150000,
        size: 200000,
      },
    })
    expect(parsed).toEqual({ type: "usage_update", used: 150000, size: 200000 })

    const parsedTool = parseAcpSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-diff-1",
        title: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "ch1.md", oldText: "old", newText: "new" }],
      },
    })
    expect(parsedTool).toMatchObject({
      type: "tool_call",
      toolCallId: "tc-diff-1",
      diff: { path: "ch1.md", oldText: "old", newText: "new" },
    })
  })

  it("invokes mode, session list, fork, ecosystem, and all-round connect/prompt IPCs", async () => {
    invokeMock.mockResolvedValueOnce({ ok: true })
    await setAntigravityAcpMode("sid-1", "plan", "reviewer")
    expect(invokeMock).toHaveBeenLastCalledWith("antigravity_acp_set_mode", {
      sessionId: "sid-1",
      modeId: "plan",
      slot: "reviewer",
    })

    invokeMock.mockResolvedValueOnce([
      { sessionId: "s-1", cwd: "/repo", title: "Alpha", updatedAt: "2026-12-24" },
    ])
    const sessions = await listAntigravityAcpSessions("/repo", "writer")
    expect(sessions).toHaveLength(1)
    expect(invokeMock).toHaveBeenLastCalledWith("antigravity_acp_list_sessions", {
      cwd: "/repo",
      slot: "writer",
    })

    invokeMock.mockResolvedValueOnce({
      sessionId: "sid-fork-2",
      cwd: "/repo",
      slot: "writer",
      attachedLocalMcp: true,
      localMcpProfile: "writer-sub",
      localMcpSkipReason: "http_mcp_disabled",
      configOptions: [],
      currentMode: "plan",
      raw: {},
    })
    const forked = await forkAntigravityAcpSession({
      sessionId: "sid-1",
      cwd: "/repo",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      slot: "writer",
      allowFullLegacy: true,
      additionalDirs: ["/extra"],
    })
    expect(forked.sessionId).toBe("sid-fork-2")
    expect(forked.slot).toBe("writer")
    expect(forked.localMcpProfile).toBe("writer-sub")
    expect(forked.localMcpSkipReason).toBe("http_mcp_disabled")
    expect(invokeMock).toHaveBeenLastCalledWith("antigravity_acp_fork_session", {
      sessionId: "sid-1",
      cwd: "/repo",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      slot: "writer",
      allowFullLegacy: true,
      additionalDirs: ["/extra"],
    })

    invokeMock.mockResolvedValueOnce({
      available: true,
      cliVersion: "1.6.0",
      mcpServers: [{ name: "weknora", transport: "stdio", enabled: true }],
      plugins: [{ name: "agy-fast", enabled: true, version: "2.1.0" }],
      agents: ["writer-pro"],
    })
    const eco = await getAntigravityAcpEcosystemInfo()
    expect(eco.available).toBe(true)
    expect(eco.mcpServers[0]?.name).toBe("weknora")

    invokeMock.mockResolvedValueOnce(null)
    expect(await getAntigravityAcpEcosystemInfo()).toEqual({
      available: false,
      mcpServers: [],
      plugins: [],
      agents: [],
    })
    invokeMock.mockResolvedValueOnce({ available: true })
    expect(await getAntigravityAcpEcosystemInfo()).toEqual({
      available: true,
      mcpServers: [],
      plugins: [],
      agents: [],
    })

    // Fork normalization edge cases: null raw, invalid slot/profile/skipReason, extraMcpServers, minimal args
    invokeMock.mockResolvedValueOnce(null)
    expect(await forkAntigravityAcpSession({ sessionId: "s1", cwd: "/repo" })).toBeNull()
    invokeMock.mockResolvedValueOnce({
      sessionId: "s-bad-meta",
      cwd: "/repo",
      slot: "unknown-slot",
      attachedLocalMcp: false,
      localMcpProfile: "bad-profile",
      localMcpSkipReason: "bad-reason",
      configOptions: [],
      raw: {},
    })
    const norm = await forkAntigravityAcpSession({
      sessionId: "s1",
      cwd: "/repo",
      extraMcpServers: [{ name: "ext", transport: "http", url: "https://example.com/mcp" }],
    })
    expect(norm.slot).toBeUndefined()
    expect(norm.localMcpProfile).toBeNull()
    expect(norm.localMcpSkipReason).toBeNull()

    invokeMock.mockResolvedValueOnce({ ok: true })
    await setAntigravityAcpMode("sid-1", "default")
    invokeMock.mockResolvedValueOnce([])
    await listAntigravityAcpSessions("/repo")

    invokeMock.mockResolvedValueOnce({ connected: true, authMethods: [], httpMcpEnabled: true })
    await connectAntigravityAcp({
      cwd: "/repo",
      enableHttpMcp: true,
      additionalDirs: ["/docs"],
      agent: "architect",
      sandbox: true,
    })
    expect(invokeMock).toHaveBeenLastCalledWith("antigravity_acp_connect", {
      cwd: "/repo",
      enableHttpMcp: true,
      additionalDirs: ["/docs"],
      agent: "architect",
      sandbox: true,
    })

    invokeMock.mockResolvedValueOnce({ sessionId: "s-new", cwd: "/repo", attachedLocalMcp: true, configOptions: [], raw: {} })
    await createAntigravityAcpSession("/repo", true, "writer-sub", "writer", false, undefined, ["/docs"])
    expect(invokeMock).toHaveBeenLastCalledWith("antigravity_acp_new_session", {
      cwd: "/repo",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      slot: "writer",
      additionalDirs: ["/docs"],
    })

    invokeMock.mockResolvedValueOnce({ sessionId: "s-old", cwd: "/repo", attachedLocalMcp: true, configOptions: [], raw: {} })
    await loadAntigravityAcpSession("s-old", "/repo", true, "writer-sub", "writer", false, undefined, ["/docs"])
    expect(invokeMock).toHaveBeenLastCalledWith("antigravity_acp_load_session", {
      sessionId: "s-old",
      cwd: "/repo",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      slot: "writer",
      additionalDirs: ["/docs"],
    })

    invokeMock.mockResolvedValueOnce({ stopReason: "end_turn", raw: {} })
    await sendAntigravityAcpPrompt({
      sessionId: "s-new",
      text: "Check image and file",
      extraContexts: [{ title: "notes.md", text: "alpha" }],
      images: [{ mimeType: "image/png", dataBase64: "iVBORw==", name: "shot.png" }],
    })
    expect(invokeMock).toHaveBeenLastCalledWith("antigravity_acp_prompt", {
      sessionId: "s-new",
      text: "Check image and file",
      contextTitle: null,
      contextText: null,
      extraContexts: [{ title: "notes.md", text: "alpha" }],
      images: [{ mimeType: "image/png", dataBase64: "iVBORw==", name: "shot.png" }],
    })
  })

  it("updates store contextWindowUsed/Size, tool diff, currentMode, and user attachments", () => {
    const store = useAntigravityAcpStore.getState()
    store.applySessionCreated(
      {
        sessionId: "s-live",
        cwd: "/repo",
        attachedLocalMcp: true,
        configOptions: [],
        currentMode: "plan",
        rawResult: {},
      },
      undefined,
      "writer",
    )
    expect(useAntigravityAcpStore.getState().currentMode).toBe("plan")
    expect(useAntigravityAcpStore.getState().contextWindowUsed).toBeNull()

    store.beginPromptTurn("Inspect attachment", "writer", {
      imageNames: ["diagram.png"],
      fileNames: ["outline.md"],
    })
    expect(useAntigravityAcpStore.getState().transcript[0]?.attachments).toEqual({
      imageNames: ["diagram.png"],
      fileNames: ["outline.md"],
    })

    store.handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: {
        sessionId: "s-live",
        update: {
          sessionUpdate: "usage_update",
          used: 180_000,
          size: 200_000,
        },
      },
    })
    expect(useAntigravityAcpStore.getState().contextWindowUsed).toBe(180_000)
    expect(useAntigravityAcpStore.getState().contextWindowSize).toBe(200_000)

    store.handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: {
        sessionId: "s-live",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "t-1",
          title: "edit_file",
          status: "completed",
          content: [{ type: "diff", path: "src/a.ts", oldText: "a", newText: "b" }],
        },
      },
    })
    const tools = useAntigravityAcpStore.getState().transcript[1]?.tools
    expect(tools?.[0]?.diff).toEqual({ path: "src/a.ts", oldText: "a", newText: "b" })
  })

  it("computes live context window fill and flattens workspace files while skipping build dirs", () => {
    const liveFill = computeContextWindowFill(null, null, 256_000, { used: 180_000, size: 200_000 })
    expect(liveFill).toMatchObject({
      usedTokens: 180_000,
      windowTokens: 200_000,
      percent: 90,
      level: "critical",
    })
    const warnFill = computeContextWindowFill(null, null, 256_000, { used: 160_000, size: 200_000 })
    expect(warnFill?.level).toBe("warn")

    const files = extractAllWorkspaceFilesFromTree([
      {
        name: "node_modules",
        path: "/repo/node_modules",
        is_dir: true,
        children: [{ name: "pkg.js", path: "/repo/node_modules/pkg.js", is_dir: false }],
      },
      {
        name: "src",
        path: "/repo/src",
        is_dir: true,
        children: [
          { name: "main.ts", path: "/repo/src/main.ts", is_dir: false },
          { name: "app.tsx", path: "/repo/src/app.tsx", is_dir: false },
        ],
      },
      { name: "README.md", path: "/repo/README.md", is_dir: false },
    ])
    expect(files.map((f) => f.relativePath)).toEqual(["README.md", "src/app.tsx", "src/main.ts"])
  })
})
