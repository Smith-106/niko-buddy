// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"
import { ANTIGRAVITY_PROFILE_META } from "@/components/settings/sections/use-external-control"
import {
  buildNativeAgyHandoffBrief,
  deriveExternalMcpCandidates,
  SCHEME_B_DRAFT_FIRST_PRETOOL_HOOK_SNIPPET,
  SCHEME_B_REVIEWER_ALLOWLIST_SNIPPET,
} from "./antigravity-acp-ecosystem-helpers"
import {
  buildContextPackPreflightPrompt,
  buildSessionRecoveryFallbackPrompt,
  buildWriterRevisionHandoffPrompt,
  buildZeroKeySnapshotExtractionPrompt,
} from "./antigravity-acp-handoff-helpers"
import {
  isAllowAlwaysPermissionOption,
  isRejectPermissionOption,
} from "./antigravity-acp-permission-alert"
import {
  loadPersistedAcpSlotSessions,
  loadPersistedExtraMcpNames,
  savePersistedAcpSlotSession,
  savePersistedExtraMcpNames,
} from "@/stores/antigravity-acp-session-persistence"
import {
  computeContextWindowFill,
  sanitizeManualSessionId,
} from "./antigravity-acp-context-helpers"
import { assessPermissionWriteRisk } from "./antigravity-acp-permission-helpers"
import { redactBearerInPreview } from "./antigravity-acp-view-helpers"
import {
  AcpDraftDrawerReviewScorecard,
  buildScorecardRevisionPrompt,
  computeMedianSixDimScore,
} from "./antigravity-acp-review-scorecard"
import { AcpExternalMcpBridgeCard } from "./antigravity-acp-ops-sections"
import { AcpStewardReceiptStrip } from "./antigravity-acp-steward-strip"
import { MainControlZeroKeyStewardBar } from "./main-control-zero-key-steward-bar"
import { STEWARD_NAVIGATE_EVENT, runStewardBridgeRequest } from "@/lib/mcp/steward-bridge"
import { runMechanicalGateForMcp } from "@/lib/mcp/mechanical-gate"
import { listChapterDrafts } from "@/lib/novel/chapter"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { useWikiStore } from "@/stores/wiki-store"

vi.mock("@/lib/mcp/steward-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/steward-bridge")>()
  return {
    ...actual,
    runStewardBridgeRequest: vi.fn(),
  }
})

vi.mock("@/lib/mcp/mechanical-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/mechanical-gate")>()
  return {
    ...actual,
    runMechanicalGateForMcp: vi.fn(),
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: vi.fn(),
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: vi.fn(),
  }
})

const mockT = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

describe("10D Hardening & Single-Source Parity Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useWikiStore.setState({
      project: { path: "/novel/demo", name: "demo" } as never,
    })
  })

  it("Dim 10: maintains single-source parity between Rust registry/writer_plugin and TS profile metadata", () => {
    const repoRoot = process.cwd()
    const registrySrc = fs.readFileSync(
      path.join(repoRoot, "src-tauri", "src", "mcp_server", "registry.rs"),
      "utf8",
    )
    const templatesSrc = fs.readFileSync(
      path.join(repoRoot, "src-tauri", "src", "commands", "writer_plugin_templates.rs"),
      "utf8",
    )
    const guardSrc = fs.readFileSync(
      path.join(repoRoot, "src-tauri", "src", "commands", "antigravity_acp_guard.rs"),
      "utf8",
    )

    expect(ANTIGRAVITY_PROFILE_META["full-legacy"].toolCount).toBe(146)
    expect(ANTIGRAVITY_PROFILE_META["writer-sub"].toolCount).toBe(121)
    expect(ANTIGRAVITY_PROFILE_META.reviewer.toolCount).toBe(78)
    expect(ANTIGRAVITY_PROFILE_META.architect.toolCount).toBe(108)

    expect(registrySrc).toContain("146")
    expect(templatesSrc).toContain("77 read-only tools")
    expect(templatesSrc).toContain('WRITER_PLUGIN_VERSION: &str = "1.6.0"')
    expect(guardSrc).toContain("DRAFT_FIRST_GUARD_ALLOW_ALWAYS_FORBIDDEN")
    expect(guardSrc).toContain("DRAFT_FIRST_GUARD_CONFIRM_REQUIRED")
  })

  it("Dim 2 & 3: redacts all secret formats and enforces Rust/TS shared-vector Draft-first parity + Scheme B hook runtime", () => {
    const sample = [
      "Authorization: Bearer abcdef1234567890",
      "Authorization: Basic dXNlcjpwYXNz",
      "x-api-key: antigravity_secret_token_999",
      "key=sk-ant-api03-secret123456",
      "google=AIzaSyA1234567890abcdef1234",
      "oauth=ya29.a0AfH6SMBx9999888877776666",
      "gh=ghp_1234567890abcdef12345678",
      "https://alice:topsecret@example.com/mcp",
    ].join(" | ")
    const cleaned = redactBearerInPreview(sample)
    expect(cleaned).not.toContain("abcdef1234567890")
    expect(cleaned).not.toContain("dXNlcjpwYXNz")
    expect(cleaned).not.toContain("antigravity_secret_token_999")
    expect(cleaned).not.toContain("secret123456")
    expect(cleaned).not.toContain("AIzaSyA1234567890")
    expect(cleaned).not.toContain("a0AfH6SMBx9999888877776666")
    expect(cleaned).not.toContain("ghp_1234567890")
    expect(cleaned).not.toContain("topsecret")
    expect(cleaned).toContain("https://***@example.com/mcp")

    // Verify persisted session chapterHint rejects secrets (AIza, ghp_, ya29., x-api-key).
    window.localStorage.clear()
    savePersistedAcpSlotSession("/novel/demo", {
      slot: "writer",
      sessionId: "sess-red-1",
      cwd: "/novel/demo",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      lastChapterHint: "AIzaSyA1234567890abcdef1234",
    })
    expect(loadPersistedAcpSlotSessions("/novel/demo").slots.writer?.lastChapterHint).toBeUndefined()
    savePersistedAcpSlotSession("/novel/demo", {
      slot: "writer",
      sessionId: "sess-red-2",
      cwd: "/novel/demo",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      lastChapterHint: "ghp_1234567890abcdef12345678",
    })
    expect(loadPersistedAcpSlotSessions("/novel/demo").slots.writer?.lastChapterHint).toBeUndefined()
    savePersistedAcpSlotSession("/novel/demo", {
      slot: "writer",
      sessionId: "sess-red-3",
      cwd: "/novel/demo",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      lastChapterHint: "ch05.md",
    })
    expect(loadPersistedAcpSlotSessions("/novel/demo").slots.writer?.lastChapterHint).toBe("ch05.md")

    // Shared Rust <-> TS cross-language Draft-first guard parity vectors
    const vectorsPath = path.join(
      process.cwd(),
      "src-tauri",
      "tests",
      "fixtures",
      "antigravity-acp-guard-vectors.json",
    )
    const vectors = JSON.parse(fs.readFileSync(vectorsPath, "utf8")) as Array<{
      name: string
      title: string
      toolKind: string | null
      locations: string[]
      rawParams: Record<string, unknown>
      expectedHighRisk: boolean
    }>
    expect(vectors.length).toBeGreaterThanOrEqual(12)
    for (const vec of vectors) {
      const result = assessPermissionWriteRisk({
        requestId: `vec-${vec.name}`,
        sessionId: "s1",
        title: vec.title,
        toolKind: vec.toolKind ?? undefined,
        locations: vec.locations,
        rawParams: vec.rawParams,
        options: [],
      })
      expect(result.level === "high", `TS guard parity vector "${vec.name}" failed`).toBe(
        vec.expectedHighRisk,
      )
    }

    // Large payload bypass check (>1500 chars before TargetFile/CommandLine)
    const hugePad = "x".repeat(2000)
    expect(
      assessPermissionWriteRisk({
        requestId: "r-big-1",
        sessionId: "s1",
        title: "write_to_file",
        toolKind: "edit",
        locations: [],
        rawParams: { CodeContent: hugePad, TargetFile: "chapters/ch01.md" },
        options: [],
      }).level,
    ).toBe("high")

    // Execute Scheme B PreToolUse hook snippet directly in Node against Bypass A & B vectors
    const parsedHook = JSON.parse(SCHEME_B_DRAFT_FIRST_PRETOOL_HOOK_SNIPPET) as {
      hooks: { PreToolUse: Array<{ command: string }> }
    }
    const cmdStr = parsedHook.hooks.PreToolUse[0]!.command
    const nodeCodeMatch = cmdStr.match(/^node -e "([\s\S]+)"$/)
    expect(nodeCodeMatch).toBeTruthy()
    const hookScript = nodeCodeMatch![1]!
    expect(hookScript).not.toContain('"')
    expect(hookScript).not.toContain("$")
    const runHook = (payload: unknown): string =>
      execFileSync(process.execPath, ["-e", hookScript], {
        input: JSON.stringify(payload),
        encoding: "utf8",
      }).trim()

    expect(JSON.parse(runHook({ tool_input: { path: "chapters/ch01.md" } })).decision).toBe("deny")
    expect(
      JSON.parse(runHook({ tool_input: { command: "cp .qm-drafts/a.md chapters/ch01.md" } })).decision,
    ).toBe("deny")
    expect(
      JSON.parse(runHook({ tool_input: { path: ".qm-drafts/../.novel/status.json" } })).decision,
    ).toBe("deny")
    expect(
      JSON.parse(runHook({ tool_input: { path: "%E6%AD%A3%E6%96%87/ch01.md" } })).decision,
    ).toBe("deny")
    expect(
      JSON.parse(runHook({ tool_input: { path: ".novel/snapshots/ch01.snapshot.json" } })).decision,
    ).toBe("deny")
    expect(
      JSON.parse(runHook({ tool_input: { path: "C:\\books\\demo\\chapters\\ch01.md::$DATA" } })).decision,
    ).toBe("deny")
    expect(
      JSON.parse(runHook({ tool_input: { path: "manuscript/ch02.md" } })).decision,
    ).toBe("deny")
    expect(
      JSON.parse(runHook({ tool_input: { path: "章节/第1章.md" } })).decision,
    ).toBe("deny")
    expect(
      JSON.parse(runHook({ tool_input: { path: "第3章.md" } })).decision,
    ).toBe("deny")
    expect(runHook({ tool_input: { path: ".qm-drafts/ch01.md" } })).toBe("")
    expect(runHook({ tool_input: { path: ".novel/drafts/ch01.md" } })).toBe("")
    expect(runHook({ tool_input: { path: "wiki/drafts/ch01.md" } })).toBe("")

    // Unified permission option predicates match Rust case-insensitive reject/allow_always rules
    expect(isRejectPermissionOption({ kind: "DENY_ONCE", optionId: "x" })).toBe(true)
    expect(isRejectPermissionOption({ kind: "other", optionId: "Cancel_Req" })).toBe(true)
    expect(isAllowAlwaysPermissionOption({ kind: "ALLOW_ALWAYS", optionId: "a" })).toBe(true)
    expect(isAllowAlwaysPermissionOption({ kind: "other", optionId: "allow_always" })).toBe(true)
    expect(isRejectPermissionOption({ kind: "allow_once", optionId: "allow_once" })).toBe(false)

    // R3-3: TS redactBearerInPreview matches Rust JSON-quoted x-api-key and Basic auth redaction
    expect(redactBearerInPreview('{"x-api-key": "my_secret_123456"}')).toBe('{"x-api-key": "[REDACTED]"}')
    expect(redactBearerInPreview('x-api-key="sec123"')).toBe('x-api-key="[REDACTED]"')
    expect(redactBearerInPreview('{"Authorization": "Basic dXNlcjpwYXNz"}')).toBe(
      '{"Authorization": "Basic [REDACTED]"}',
    )
  })

  it("Dim 1: executes zero-LLM MainControl steward checks without any API key", async () => {
    vi.mocked(runStewardBridgeRequest).mockResolvedValueOnce({
      summary: "3 chapters, 1 pending draft",
      pendingDrafts: 1,
    })
    vi.mocked(listChapterDrafts).mockResolvedValueOnce([
      { id: "draft-ch04", chapterName: "第4章.md", content: "# 第4章\n\n正文内容。", status: "draft", createdAt: 1000 } as never,
    ])
    vi.mocked(runMechanicalGateForMcp).mockResolvedValueOnce({
      detailLevel: "compact",
      verdict: "mechanical_pass_pending_semantic",
      summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 1 },
      metricsSummary: { slopClassification: "clean" },
    } as never)

    render(<MainControlZeroKeyStewardBar projectPath="/novel/demo" t={mockT} />)
    fireEvent.click(screen.getByTestId("main-control-zero-key-overview-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("main-control-zero-key-result").textContent).toContain("3 chapters, 1 pending draft")
    })
    expect(runStewardBridgeRequest).toHaveBeenCalledWith("steward-ops-read", "/novel/demo", {
      action: "inspect_workbench_overview",
    })

    fireEvent.click(screen.getByTestId("main-control-zero-key-gate-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("main-control-zero-key-result").textContent).toContain("draft-ch04")
    })
    fireEvent.click(screen.getByTestId("main-control-zero-key-dismiss-btn"))
    expect(screen.queryByTestId("main-control-zero-key-result")).toBeNull()
  })

  it("Dim 4 & 7: computes per-turn context window fill, sanitizes manual sessionId, and builds schema-accurate redacted prompts", () => {
    expect(computeContextWindowFill({ inputTokens: 100_000, outputTokens: 10_000, totalTokens: 110_000 })?.level).toBe("normal")
    expect(computeContextWindowFill({ inputTokens: 200_000, outputTokens: 5_000, totalTokens: 205_000 })?.level).toBe("warn")
    expect(computeContextWindowFill({ inputTokens: 230_000, outputTokens: 5_000, totalTokens: 235_000 })?.level).toBe("critical")
    // Must never inflate fill meter from cumulative multi-turn usage when lastUsage is absent
    expect(
      computeContextWindowFill(null, { inputTokens: 500_000, outputTokens: 50_000, totalTokens: 550_000 }),
    ).toBeNull()

    expect(sanitizeManualSessionId("  sess_abc-123  ")).toBe("sess_abc-123")
    expect(sanitizeManualSessionId("bad session id")).toBeNull()
    expect(sanitizeManualSessionId("a")).toBeNull()

    const planningReadSrc = fs.readFileSync(
      path.join(process.cwd(), "src-tauri", "src", "mcp_server", "tools", "planning_read.rs"),
      "utf8",
    )
    expect(planningReadSrc).toContain('"targetChapter"')

    const preflight = buildContextPackPreflightPrompt({ chapterNumber: 5, lang: "zh" })
    expect(preflight).toContain("context.prepare_write")
    expect(preflight).toContain("targetChapter: 5")
    expect(preflight).not.toContain("chapterNumber:")

    const snapPrompt = buildZeroKeySnapshotExtractionPrompt({
      formalChapterPath: "chapters/ch04.md",
      chapterNumber: 4,
      lang: "zh",
    })
    expect(snapPrompt).toContain('chapter.read({ chapter: "ch04.md" })')
    expect(snapPrompt).not.toContain('chapter.read({ chapter: "chapters/ch04.md" })')
    expect(snapPrompt).not.toContain("memory.save_snapshot")
    expect(snapPrompt).toContain("chapters/ch04.md")

    // N5: Saving same sessionId without optional hints must preserve prior lastChapterHint/lastPrepareId
    localStorage.clear()
    savePersistedAcpSlotSession("D:/Book", {
      slot: "writer",
      sessionId: "sess-keep-1",
      cwd: "D:/Book",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      lastPrepareId: "prep-42",
      lastChapterHint: "ch04.md",
    })
    savePersistedAcpSlotSession("D:/Book", {
      slot: "writer",
      sessionId: "sess-keep-1",
      cwd: "D:/Book",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
    })
    const hydrated = loadPersistedAcpSlotSessions("D:/Book")
    expect(hydrated.slots.writer?.lastPrepareId).toBe("prep-42")
    expect(hydrated.slots.writer?.lastChapterHint).toBe("ch04.md")

    // Dim 5: Dual-audit (Reviewer [RO] + Architect) merges cleanly into Writer revision handoff
    const mergedHandoff = buildWriterRevisionHandoffPrompt(
      {
        draftId: "draft-ch05",
        chapterName: "第5章",
        reviewerVerdict: "P0: timeline gap",
        architectAudit: "Arc ripple: Ch06 foreshadowing hook needs anchor",
        attachedLocalMcp: true,
      },
      "zh",
    )
    expect(mergedHandoff).toContain("P0: timeline gap")
    expect(mergedHandoff).toContain("Arc ripple: Ch06 foreshadowing hook needs anchor")

    const recovery = buildSessionRecoveryFallbackPrompt({
      slot: "writer",
      previousSessionId: "sess-old-99",
      lastPrepareId: "prep-12",
      lastChapterHint: "ch04.md",
      inMemorySummary: "Bearer supersecretvalue12345 finished ch04",
      lang: "zh",
    })
    expect(recovery).toContain("sess-old-99")
    expect(recovery).toContain("prep-12")
    expect(recovery).toContain("ch04.md")
    expect(recovery).not.toContain("supersecretvalue12345")
  })

  it("Dim 6: renders 3-track review scorecard with independent reviewer provenance and fix prefill", async () => {
    vi.mocked(listChapterDrafts).mockResolvedValueOnce([
      {
        id: "draft-ch08",
        chapterName: "第 8 章",
        content: "# 第8章\n\n草稿内容",
        status: "draft",
        createdAt: 2000,
      } as never,
    ])
    const makeDim = (dimensionKey: "thrill" | "consistency" | "pacing" | "character" | "continuity" | "pull", score: number) => ({
      dimensionKey,
      status: "pass" as const,
      score,
      summary: "",
      thinking: "",
      issues: [],
    })
    vi.mocked(loadNovelSessionStatus).mockResolvedValueOnce({
      updated_at: "2026-12-18T00:01:00Z",
      external_draft_states: {
        "draft-ch08": {
          chapter_name: "第 8 章",
          draft_status: "pending",
          reviewer_profile: "reviewer",
          reviewer_role: "literary_critic",
          decision_gates: {
            consistency: { status: "failed", verdict: "fail", findings: [], repair_suggestions: ["Ch08 timeline contradicts Ch03"], retry_count: 0 },
            anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
            quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
            overall: "fail",
          },
          dimension_results: {
            thrill: makeDim("thrill", 9.2),
            consistency: makeDim("consistency", 8.5),
            pacing: makeDim("pacing", 9.0),
            character: makeDim("character", 9.1),
            continuity: makeDim("continuity", 8.4),
            pull: makeDim("pull", 9.0),
          },
        },
      },
    } as never)

    expect(
      computeMedianSixDimScore({
        thrill: makeDim("thrill", 9.2),
        consistency: makeDim("consistency", 8.5),
        pacing: makeDim("pacing", 9.0),
        character: makeDim("character", 9.1),
        continuity: makeDim("continuity", 8.4),
        pull: makeDim("pull", 9.0),
      }),
    ).toBe(9.0)

    const onPrefillFix = vi.fn()
    render(<AcpDraftDrawerReviewScorecard projectPath="/novel/demo" onPrefillFixPrompt={onPrefillFix} />)
    await waitFor(() => {
      expect(screen.getByTestId("acp-review-scorecard")).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId("acp-review-scorecard-prefill-fix-btn"))
    expect(onPrefillFix).toHaveBeenCalledTimes(1)
    const prompt = buildScorecardRevisionPrompt(
      {
        draftId: "draft-ch08",
        chapterName: "第 8 章",
        decisionGates: {
          consistency: { status: "failed", verdict: "fail", findings: [], repair_suggestions: ["Ch08 timeline contradicts Ch03"], retry_count: 0 },
          anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
          quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
          overall: "fail",
        },
      },
      "zh",
    )
    expect(prompt).toContain("draft-ch08")
    expect(prompt).toContain("Ch08 timeline contradicts Ch03")
  })

  it("Dim 8 & 9: derives external MCP bridge safely, exports native AGY handoff, and supports single-receipt dismiss", () => {
    const candidates = deriveExternalMcpCandidates([
      {
        id: "weknora-kb",
        name: "WeKnora",
        enabled: true,
        transport: "http",
        endpoint: "http://127.0.0.1:8080/mcp",
        tools: [{ serverId: "weknora-kb", serverName: "WeKnora", name: "search", description: "s", operation: "read", inputSchema: { type: "object" } }],
      },
      {
        id: "niko-buddy-reviewer",
        name: "Reserved",
        enabled: true,
        transport: "http",
        endpoint: "http://127.0.0.1:9999/mcp",
        tools: [],
      },
      {
        id: "niko-buddy-architect",
        name: "Reserved Prefix",
        enabled: true,
        transport: "http",
        endpoint: "http://127.0.0.1:9998/mcp",
        tools: [],
      },
      {
        id: "niko-buddy_alt",
        name: "Reserved Underscore",
        enabled: true,
        transport: "http",
        endpoint: "http://127.0.0.1:9997/mcp",
        tools: [],
      },
      {
        id: "query-secret",
        name: "Query Secret",
        enabled: true,
        transport: "http",
        endpoint: "https://example.com/mcp?api_key=leak123",
        tools: [],
      },
      {
        id: "cred-bad",
        name: "Cred",
        enabled: true,
        transport: "http",
        endpoint: "https://user:pass@example.com/mcp",
        tools: [],
      },
      {
        id: "graph-rw",
        name: "Graph",
        enabled: true,
        transport: "stdio",
        command: "node",
        args: ["graph.js"],
        tools: [{ serverId: "graph-rw", serverName: "Graph", name: "mutate", description: "m", operation: "write", inputSchema: { type: "object" } }],
      },
    ])
    expect(candidates.map((c) => c.name)).toEqual(["weknora-kb", "graph-rw"])
    expect(candidates[0]!.readOnly).toBe(true)
    expect(candidates[0]!.serverId).toBe("weknora-kb")
    expect(candidates[1]!.readOnly).toBe(false)
    expect(candidates[1]!.serverId).toBeUndefined()

    const onOpenMcpSettings = vi.fn()
    const { container: emptyWithoutCb } = render(
      <AcpExternalMcpBridgeCard
        busy={false}
        candidates={[]}
        enabledNames={[]}
        isReviewerSlot={false}
        onToggleServer={vi.fn()}
        prompting={false}
        t={mockT}
      />,
    )
    expect(emptyWithoutCb.innerHTML).toBe("")

    const { unmount: unmountEmptyWithCb } = render(
      <AcpExternalMcpBridgeCard
        busy={false}
        candidates={[]}
        enabledNames={[]}
        isReviewerSlot={false}
        onOpenMcpSettings={onOpenMcpSettings}
        onToggleServer={vi.fn()}
        prompting={false}
        t={mockT}
      />,
    )
    expect(screen.getByTestId("acp-external-mcp-empty-hint")).toBeTruthy()
    fireEvent.click(screen.getByTestId("acp-external-mcp-manage-btn"))
    expect(onOpenMcpSettings).toHaveBeenCalledTimes(1)
    unmountEmptyWithCb()

    const onToggle = vi.fn()
    const onRebuild = vi.fn()
    render(
      <AcpExternalMcpBridgeCard
        busy={false}
        candidates={candidates}
        enabledNames={["weknora-kb", "graph-rw"]}
        hasActiveSession={true}
        isReviewerSlot={true}
        onRebuildSession={onRebuild}
        onToggleServer={onToggle}
        prompting={false}
        t={mockT}
      />,
    )
    expect((screen.getByTestId("acp-external-mcp-toggle-graph-rw") as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByTestId("acp-external-mcp-toggle-graph-rw") as HTMLInputElement).checked).toBe(false)
    expect((screen.getByTestId("acp-external-mcp-toggle-weknora-kb") as HTMLInputElement).disabled).toBe(false)
    expect(screen.getByTestId("acp-external-mcp-selected-count").textContent).toContain('"count":1,"total":1')
    expect(screen.getByTestId("acp-external-mcp-pending-hint")).toBeTruthy()
    fireEvent.click(screen.getByTestId("acp-external-mcp-rebuild-btn"))
    expect(onRebuild).toHaveBeenCalledTimes(1)

    // N6: Sanitized persistence of extra MCP names survives reload and strips reserved/invalid IDs
    localStorage.clear()
    savePersistedExtraMcpNames(["weknora-kb", "niko-buddy_evil", "bad id!", "graph-rw"])
    expect(loadPersistedExtraMcpNames()).toEqual(["weknora-kb", "graph-rw"])
    localStorage.clear()

    const handoff = buildNativeAgyHandoffBrief({
      workspacePath: "D:/Novels/Book One",
      activeSlot: "writer",
      sessionId: "sess-1234",
      lastPrepareId: "prep-7",
      chapterHint: 9,
      lang: "zh",
    })
    expect(handoff).toContain('cd "D:/Novels/Book One" && agy')
    expect(handoff).toContain("sess-1234")
    expect(handoff).toContain("prep-7")
    expect(handoff).toContain("/swarm")
    expect(SCHEME_B_REVIEWER_ALLOWLIST_SNIPPET).toContain("mcp(niko-buddy-reviewer/*)")
    expect(SCHEME_B_DRAFT_FIRST_PRETOOL_HOOK_SNIPPET).toContain("PreToolUse")
    expect(SCHEME_B_DRAFT_FIRST_PRETOOL_HOOK_SNIPPET).toContain("write_to_file")

    render(<AcpStewardReceiptStrip activeSlot="writer" t={mockT} />)
    act(() => {
      window.dispatchEvent(new CustomEvent(STEWARD_NAVIGATE_EVENT, { detail: { action: "open_view", view: "sceneBeats", timestamp: 3001 } }))
      window.dispatchEvent(new CustomEvent(STEWARD_NAVIGATE_EVENT, { detail: { action: "open_file", filePath: "chapters/ch09.md", timestamp: 3002 } }))
    })
    expect(screen.getByTestId("acp-steward-receipt-pager").textContent).toContain("1/2")
    fireEvent.click(screen.getByTestId("acp-steward-receipt-dismiss-current"))
    expect(screen.queryByTestId("acp-steward-receipt-pager")).toBeNull()
    expect(screen.getByTestId("acp-steward-receipt-strip")).toBeTruthy()
  })
})
