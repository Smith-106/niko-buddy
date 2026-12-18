// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  resolveHysteresisCompactionPlan,
  trimChatMessagesToBudget,
} from "@/lib/chat-request-budget"
import {
  charsForTextTokenBudget,
  estimateMessageTokens,
  estimateTextCharsPerToken,
  estimateTokens,
  tokensToCharBudget,
} from "@/lib/token-estimator"
import { runDraftPatch } from "@/lib/mcp/draft-patch-tool"
import {
  STEWARD_NAVIGATE_EVENT,
  runStewardBridgeRequest,
} from "@/lib/mcp/steward-bridge"
import { mergeConcurrentStatusUpdates } from "@/lib/novel/novel-session-status-merge"
import type { NovelSessionStatus } from "@/lib/novel/novel-session-status"
import { deriveExternalMcpCandidates } from "@/components/novel/antigravity-acp-ecosystem-helpers"
import {
  buildArchitectParallelAuditPrompt,
  buildContextPackPreflightPrompt,
  buildNativeAgyHandoffBrief,
  buildSessionRecoveryFallbackPrompt,
  buildZeroKeySnapshotExtractionPrompt,
  extractLatestAssistantSummary,
} from "@/components/novel/antigravity-acp-handoff-helpers"
import { assessPermissionWriteRisk } from "@/components/novel/antigravity-acp-permission-helpers"
import { AcpStewardReceiptStrip } from "@/components/novel/antigravity-acp-steward-strip"
import { MainControlZeroKeyStewardBar } from "@/components/novel/main-control-zero-key-steward-bar"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { useWikiStore } from "@/stores/wiki-store"

const mockListChapterDrafts = vi.fn()
const mockLoadNovelSessionStatus = vi.fn()
const mockWriteDraft = vi.fn()
const mockSyncExternalDraft = vi.fn()
const mockRunMechanicalGate = vi.fn()

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    writeDraft: (...args: unknown[]) => mockWriteDraft(...args),
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: (...args: unknown[]) => mockLoadNovelSessionStatus(...args),
    syncExternalDraftToSessionStatus: (...args: unknown[]) => mockSyncExternalDraft(...args),
  }
})

vi.mock("@/lib/novel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel")>()
  return {
    ...actual,
    listChapterDrafts: (...args: unknown[]) => mockListChapterDrafts(...args),
    readDraftChapterNumber: () => 1,
  }
})

vi.mock("@/lib/mcp/mechanical-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/mechanical-gate")>()
  return {
    ...actual,
    runMechanicalGateForMcp: (...args: unknown[]) => mockRunMechanicalGate(...args),
  }
})

import { writeChapterDraft } from "@/lib/mcp/draft-actions"

const tStub = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

function makeBaseStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  return {
    schema_version: 2,
    project_name: "TestBook",
    phase: "drafting",
    active_chapter: 1,
    evidence_refs: [],
    updated_at: "2026-12-18T00:00:00.000Z",
    ...overrides,
  } as NovelSessionStatus
}

beforeEach(() => {
  vi.clearAllMocks()
  useAntigravityAcpStore.getState().reset()
  useWikiStore.setState({
    project: { path: "C:/book", name: "book" } as never,
    activeView: "nonexistentView" as never,
    selectedFile: null,
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("chat-request-budget & token-estimator branch closure", () => {
  it("covers trailing orphan tool, mid-array system skip, cached-only system pass 3, and hysteresis watermark bounds", () => {
    // Trailing tool NOT preceded by assistant(tool_calls) (L265[1]) + mid-array system skipped in Pass 2 (L321[0]) + cached-only system in Pass 3
    const msgs = [
      {
        role: "system" as const,
        content: [{ type: "text" as const, text: "S".repeat(80), cache_control: { type: "ephemeral" as const } }],
      },
      { role: "user" as const, content: "U".repeat(80) },
      { role: "system" as const, content: "M".repeat(80) },
      { role: "user" as const, content: "V".repeat(80) },
      { role: "tool" as const, content: "T".repeat(80), tool_call_id: "tc1" },
    ]
    const trimmed = trimChatMessagesToBudget(msgs as never, 120)
    expect(trimmed.length).toBeGreaterThan(0)

    // Hysteresis watermark custom valid & invalid bounds (L398[0..3], L405[0..3])
    const pValid = resolveHysteresisCompactionPlan(
      [{ role: "user", content: "hello" }],
      { maxContextTokens: 1000, highWatermarkRatio: 0.7, lowWatermarkRatio: 0.4, scaffoldTokens: 50 },
    )
    expect(pValid.shouldCompact).toBe(false)

    const pInvalid1 = resolveHysteresisCompactionPlan(
      [{ role: "user", content: "hello" }],
      { maxContextTokens: 1000, highWatermarkRatio: 0, lowWatermarkRatio: 0 },
    )
    expect(pInvalid1.shouldCompact).toBe(false)

    const pInvalid2 = resolveHysteresisCompactionPlan(
      [{ role: "user", content: "hello" }],
      { maxContextTokens: 1000, highWatermarkRatio: 1.5, lowWatermarkRatio: 2.0 },
    )
    expect(pInvalid2.shouldCompact).toBe(false)

    const pInvalid3 = resolveHysteresisCompactionPlan(
      [{ role: "user", content: "hello" }],
      { maxContextTokens: 0, highWatermarkRatio: Number.NaN, lowWatermarkRatio: Number.NaN },
    )
    expect(pInvalid3.shouldCompact).toBe(false)
  })

  it("covers token-estimator surrogate tail, cache invalidation on in-place mutations, unknown blocks, and charsPerToken guards", () => {
    // High surrogate at end of string (L97[1]) and followed by non-low surrogate (L99 false)
    expect(estimateTokens("\uD800")).toBeGreaterThanOrEqual(1)
    expect(estimateTokens("\uD800a")).toBeGreaterThanOrEqual(1)
    expect(estimateTokens("😀")).toBeGreaterThanOrEqual(1)

    // In-place array mutation cache invalidation for content blocks & tool_calls (L135, L148, L151, L201, L222, L223)
    const contentArr: Array<{ type: string; text?: string }> = [
      { type: "text", text: "alpha" },
      { type: "audio" },
    ]
    const toolCallsArr: Array<{ function?: { name?: string; arguments?: string } }> = [
      { function: {} },
    ]
    const msg = { content: contentArr, tool_calls: toolCallsArr }
    const first = estimateMessageTokens(msg)
    expect(estimateMessageTokens(msg)).toBe(first)

    // Mutate content array length in place -> hits L135
    contentArr.push({ type: "image" })
    const second = estimateMessageTokens(msg)
    expect(second).toBeGreaterThan(first)

    // Mutate tool_calls length in place -> hits L151
    toolCallsArr.push({ function: { name: "fn", arguments: "{}" } })
    const third = estimateMessageTokens(msg)
    expect(third).toBeGreaterThan(second)

    // Replace tool_calls reference -> hits L148
    msg.tool_calls = [{ function: { name: "fn2" } }]
    expect(estimateMessageTokens(msg)).toBeGreaterThan(0)

    // Non-string, non-array content -> hits L194[1] and tokensToCharBudget L297[1]
    expect(estimateMessageTokens({ content: 123 })).toBeGreaterThan(0)
    expect(tokensToCharBudget([{ content: 123 }], 100)).toBe(100)

    expect(estimateTextCharsPerToken("")).toBe(4)
    expect(estimateTextCharsPerToken("hello world")).toBeGreaterThan(0)
    expect(charsForTextTokenBudget("hello", 0)).toBe(0)
    expect(charsForTextTokenBudget("hello", 50)).toBeGreaterThan(0)
  })
})

describe("novel-session-status-merge, draft-actions & draft-patch-tool branch closure", () => {
  it("covers all optional undefined branches in mergeConcurrentStatusUpdates (L85, L106-107, L145, L161, L188-190)", () => {
    const entry = {
      draft_id: "d1",
      file_path: ".novel/drafts/d1.md",
      chapter_name: "ch01.md",
      draft_status: "pending" as const,
      updated_at: "2026-12-18T01:00:00.000Z",
    }
    const base = makeBaseStatus({ pending_rewrites: undefined })
    const localOnly = makeBaseStatus({
      external_draft_states: { d1: entry as never },
      external_draft_revisions: { "ch01.md": 1 },
      stage_metrics: [{ stage: "draft", chapterId: 1, timestamp: "2026-12-18T01:00:00.000Z" } as never],
      arc_settlement_completed: { arc1: { arc_review: true, arc_summary: false, volume_summary: false } },
      pending_rewrites: [1],
    })
    const latestEmpty = makeBaseStatus({
      external_draft_states: undefined,
      external_draft_revisions: undefined,
      stage_metrics: undefined,
      arc_settlement_completed: undefined,
      pending_rewrites: undefined,
    })
    const m1 = mergeConcurrentStatusUpdates(base, localOnly, latestEmpty)
    expect(m1.external_draft_revisions?.["ch01.md"]).toBe(1)
    expect(m1.pending_rewrites).toEqual([1])

    // Reverse: local undefined, latest populated
    const m2 = mergeConcurrentStatusUpdates(
      makeBaseStatus({ pending_rewrites: [2] }),
      latestEmpty,
      localOnly,
    )
    expect(m2.external_draft_revisions?.["ch01.md"]).toBe(1)
    expect(m2.stage_metrics?.length).toBe(1)
  })

  it("covers draft-actions fail-closed error classification & trustedAdoptionGate branches (L73-76, L140, L144)", async () => {
    mockWriteDraft.mockResolvedValue({
      id: "draft-1",
      chapterName: "第1章",
      content: "正文",
      status: "draft",
      createdAt: 100,
    })
    mockSyncExternalDraft.mockResolvedValue(undefined)

    // Non-object string error -> L73[0]
    mockLoadNovelSessionStatus.mockRejectedValueOnce("raw disk failure")
    await expect(
      writeChapterDraft("C:/book", { chapterName: "第1章", content: "正文" }),
    ).rejects.toThrow("HARD_FUSE_STATUS_UNREADABLE")

    // Error object with code: "EACCES" -> L76[0]
    mockLoadNovelSessionStatus.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }))
    await expect(
      writeChapterDraft("C:/book", { chapterName: "第1章", content: "正文" }),
    ).rejects.toThrow("HARD_FUSE_STATUS_UNREADABLE")

    // Error object with code: undefined & ENOENT message -> L74[1], strict missing -> succeeds with trustedAdoptionGate (L140, L144)
    mockLoadNovelSessionStatus.mockRejectedValueOnce(
      Object.assign(new Error("ENOENT: no such file"), { code: undefined }),
    )
    const res = await writeChapterDraft(
      "C:/book",
      { chapterName: "第1章", content: "正文", partial: true },
      { status: "passed", passedAt: 100 } as never,
    )
    expect(res.draftId).toBe("draft-1")

    // SyntaxError -> fail-closed
    mockLoadNovelSessionStatus.mockRejectedValueOnce(new SyntaxError("Unexpected token"))
    await expect(
      writeChapterDraft("C:/book", { chapterName: "第1章", content: "正文" }),
    ).rejects.toThrow("HARD_FUSE_STATUS_UNREADABLE")
  })

  it("covers draft-patch-tool CRLF line edit, ambiguous find, overlap, fuse errors, sha mismatch & note cap", async () => {
    const crlfContent = "line1\r\nline2\r\nline3"
    const crlfSha = createHash("sha256").update(crlfContent, "utf8").digest("hex")
    const crlfDraft = {
      id: "draft-crlf",
      chapterName: "ch01.md",
      content: crlfContent,
      status: "draft" as const,
      revisionRound: 0,
      createdAt: 100,
    }
    const patchWriteMock = vi.fn().mockResolvedValue({
      id: "draft-crlf-v2",
      chapterName: "ch01.md",
      content: "line1\r\nA\r\nB\r\nline3",
      status: "draft",
      createdAt: 200,
    })
    const crlfRes = await runDraftPatch(
      "C:/book",
      {
        draftId: "draft-crlf",
        expectedSha256: crlfSha,
        edits: [{ startLine: 2, endLine: 2, replacement: "A\nB" }],
        note: "   ",
      },
      {
        readDraft: async () => crlfDraft as never,
        loadStatus: async () => null,
        writeDraft: patchWriteMock,
        syncExternalDraft: vi.fn().mockResolvedValue(undefined),
      },
    )
    expect(crlfRes.draftId).toBe("draft-crlf-v2")
    expect(patchWriteMock).toHaveBeenCalledWith("C:/book", "ch01.md", "line1\r\nA\r\nB\r\nline3", expect.anything())

    // Ambiguous find without occurrence (L209[0])
    const ambContent = "foo bar foo"
    const ambSha = createHash("sha256").update(ambContent, "utf8").digest("hex")
    await expect(
      runDraftPatch(
        "C:/book",
        {
          draftId: "draft-amb",
          expectedSha256: ambSha,
          edits: [{ find: "foo", replace: "baz" }],
        },
        {
          readDraft: async () => ({ ...crlfDraft, id: "draft-amb", content: ambContent }) as never,
          loadStatus: async () => null,
        },
      ),
    ).rejects.toThrow("歧义")

    // Overlapping edits (L248[1])
    await expect(
      runDraftPatch(
        "C:/book",
        {
          draftId: "draft-crlf",
          expectedSha256: crlfSha,
          edits: [
            { startLine: 1, endLine: 2, replacement: "X" },
            { startLine: 1, endLine: 2, replacement: "Y" },
          ],
        },
        {
          readDraft: async () => crlfDraft as never,
          loadStatus: async () => null,
        },
      ),
    ).rejects.toThrow("DRAFT_PATCH_OVERLAPPING_EDITS")

    const validSha = "a".repeat(64)
    const draftObj = {
      id: "draft-1",
      chapterName: "ch01.md",
      content: "hello world",
      status: "draft" as const,
      revisionRound: 0,
      createdAt: 100,
    }

    // note exceeds limit (L394[0])
    await expect(
      runDraftPatch("C:/book", {
        draftId: "draft-1",
        expectedSha256: validSha,
        edits: [{ find: "hello", replace: "hi" }],
        note: "n".repeat(1050),
      }),
    ).rejects.toThrow("超过")

    // loadStatus fail-closed branches: SyntaxError, EACCES, string, code: undefined
    for (const err of [
      new SyntaxError("bad json"),
      Object.assign(new Error("perm"), { code: "EACCES" }),
      "raw err",
    ]) {
      await expect(
        runDraftPatch(
          "C:/book",
          {
            draftId: "draft-1",
            expectedSha256: validSha,
            edits: [{ find: "hello", replace: "hi" }],
          },
          {
            readDraft: async () => draftObj as never,
            loadStatus: async () => {
              throw err
            },
          },
        ),
      ).rejects.toThrow("HARD_FUSE_STATUS_UNREADABLE")
    }

    // prevRound >= HARD_FUSE_LIMIT (L352[0])
    await expect(
      runDraftPatch(
        "C:/book",
        {
          draftId: "draft-1",
          expectedSha256: validSha,
          edits: [{ find: "hello", replace: "hi" }],
        },
        {
          readDraft: async () => ({ ...draftObj, revisionRound: 5 }) as never,
          loadStatus: async () => {
            throw Object.assign(new Error("ENOENT: no such file"), { code: undefined })
          },
        },
      ),
    ).rejects.toThrow("HARD_FUSE_LIMIT_EXCEEDED")

    // SHA256 mismatch (L358[0])
    await expect(
      runDraftPatch(
        "C:/book",
        {
          draftId: "draft-1",
          expectedSha256: validSha,
          edits: [{ find: "hello", replace: "hi" }],
        },
        {
          readDraft: async () => draftObj as never,
          loadStatus: async () => null,
        },
      ),
    ).rejects.toThrow("DRAFT_SHA256_MISMATCH")
  })
})

describe("ecosystem, handoff-helpers, permission-helpers, steward-bridge, steward-strip & zero-key-bar branch closure", () => {
  it("covers antigravity-acp-ecosystem-helpers remaining 7 branches", () => {
    const servers = [
      // Non-sensitive query param (L31[1]) + id fallback to name (L69[1])
      {
        id: "",
        name: "weknora-ro",
        enabled: true,
        transport: "http",
        endpoint: "https://example.com/mcp?mode=fast",
        tools: [{ name: "q", operation: "read" }],
      },
      // Invalid empty normalized name (L70[0])
      {
        id: "!!!",
        name: "???",
        enabled: true,
        transport: "http",
        endpoint: "https://example.com/mcp",
      },
      // stdio with args & env (L101, L102 true) and without (false)
      {
        id: "stdio-rich",
        name: "stdio-rich",
        enabled: true,
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        env: { MODE: "1" },
      },
      {
        id: "stdio-bare",
        name: "stdio-bare",
        enabled: true,
        transport: "stdio",
        command: "node",
      },
      // Exceeds MAX_EXTERNAL_MCP_CANDIDATES (8) -> hits L67[0] break
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `srv-${i}`,
        name: `srv-${i}`,
        enabled: true,
        transport: "http",
        endpoint: `http://127.0.0.1:${8100 + i}/mcp`,
      })),
    ]
    const out = deriveExternalMcpCandidates(servers as never)
    expect(out.length).toBe(8)
    expect(out.find((s) => s.name === "stdio-rich")?.args).toEqual(["server.js"])
  })

  it("covers antigravity-acp-handoff-helpers & permission-helpers edge branches", () => {
    // High surrogate boundary + plain text truncation + blank assistant skipping
    expect(
      extractLatestAssistantSummary([
        { id: "a1", role: "assistant", text: "   ", createdAt: 1 },
        { id: "a2", role: "assistant", text: `${"a".repeat(9)}😀tail`, createdAt: 2 },
      ], 10),
    ).toContain("已截断")
    expect(
      extractLatestAssistantSummary([{ id: "a3", role: "assistant", text: "a".repeat(20), createdAt: 1 }], 10),
    ).toContain("已截断")

    // Null chapterNumber / empty path / null fields across zh & en
    for (const lang of ["zh", "en"]) {
      expect(buildArchitectParallelAuditPrompt({ draftId: null, chapterName: null, chapterNumber: null }, lang)).toBeTruthy()
      expect(buildContextPackPreflightPrompt({ chapterNumber: null, selectedFile: null, lang })).toBeTruthy()
      expect(buildZeroKeySnapshotExtractionPrompt({ formalChapterPath: "/", chapterNumber: null, lang })).toBeTruthy()
      expect(buildZeroKeySnapshotExtractionPrompt({ formalChapterPath: "/", chapterNumber: 4, lang })).toBeTruthy()
      expect(
        buildNativeAgyHandoffBrief({
          workspacePath: "C:/book",
          activeSlot: "writer",
          sessionId: null,
          lastPrepareId: null,
          chapterHint: null,
          lang,
        }),
      ).toBeTruthy()
      expect(
        buildSessionRecoveryFallbackPrompt({
          slot: "reviewer",
          previousSessionId: null,
          lastPrepareId: null,
          lastChapterHint: null,
          inMemorySummary: null,
          lang,
        }),
      ).toBeTruthy()
    }

    // Permission-helpers: quoted non-path, empty string, many quoted paths/tokens hitting cap, non-object rawParams, head-only long string
    const manyQuoted = Array.from({ length: 45 }, (_, i) => `"chapters/ch${i}.md"`).join(" ")
    const manyTokens = Array.from({ length: 45 }, (_, i) => `chapters/tok${i}.md`).join(" ")
    expect(
      assessPermissionWriteRisk({
        requestId: "r1",
        sessionId: "s1",
        title: "edit",
        toolKind: "edit",
        rawParams: {
          empty: "   ",
          quotedNonPath: '"just plain words"',
          path: manyQuoted,
          other: manyTokens,
          longHeadOnly: `echo hi > chapters/ch01.md ${"z".repeat(1200)}`,
          priorityArr: Array.from({ length: 45 }, (_, i) => `chapters/arr${i}.md`),
        },
        options: [],
      }).level,
    ).toBe("high")

    expect(
      assessPermissionWriteRisk({
        requestId: "r2",
        sessionId: "s1",
        title: "noop",
        toolKind: "execute",
        rawParams: 42 as unknown as Record<string, unknown>,
        options: [],
      }).level,
    ).toBe("normal")
  })

  it("covers steward-bridge remaining allowlist/navigation/list_views branches", async () => {
    const okTool = vi.fn().mockResolvedValue(JSON.stringify({ ok: true }))
    const deps = {
      createStewardTools: vi.fn().mockReturnValue([
        { name: "planning_studio", execute: okTool },
        { name: "review_impact_studio", execute: okTool },
        { name: "ui_navigate", execute: okTool },
      ]),
      emitNavigateReceipt: vi.fn(),
    }

    // upsert_scene_beat WITHOUT beats (L374[1]) & upsert_chronicle_event WITHOUT calendar (L383[1])
    await runStewardBridgeRequest("steward-planning-write", "C:/book", { action: "upsert_scene_beat", chapter: 1 }, deps as never)
    await runStewardBridgeRequest("steward-planning-write", "C:/book", { action: "upsert_chronicle_event", title: "evt" }, deps as never)

    // update_anti_ai_rule default operation (L403[1], L404[1])
    await runStewardBridgeRequest("steward-review-write", "C:/book", { action: "update_anti_ai_rule", id: "r1" }, deps as never)

    // ui.navigate(open_view) with non-string view (L415[1], L418[1]) & valid open_file
    await expect(
      runStewardBridgeRequest("steward-ui-navigate", "C:/book", { action: "open_view", view: 123 }, deps as never),
    ).rejects.toThrow("未知或受限视图")
    await runStewardBridgeRequest("steward-ui-navigate", "C:/book", { action: "open_file", filePath: "chapters/ch01.md" }, deps as never)

    // list_views with activeView="settings" (non-steward view -> L512[1])
    const lv = (await runStewardBridgeRequest("steward-ops-read", "C:/book", { action: "list_views" })) as Record<string, unknown>
    expect(lv.currentView).toBeNull()
  })

  it("covers AcpStewardReceiptStrip non-CustomEvent, empty projectPath open_file, and fallback domain", () => {
    useWikiStore.setState({ project: null as never })
    useAntigravityAcpStore.setState({
      transcript: [
        {
          id: "m1",
          role: "assistant",
          text: "done",
          createdAt: 1,
          tools: [{ id: "t1", title: "creative.unknown_op", status: "completed" }],
        },
      ],
    })
    render(<AcpStewardReceiptStrip activeSlot="writer" t={tStub} />)

    // Non-CustomEvent & invalid CustomEvent detail (L47[1], L49[0])
    act(() => {
      window.dispatchEvent(new Event(STEWARD_NAVIGATE_EVENT))
      window.dispatchEvent(new CustomEvent(STEWARD_NAVIGATE_EVENT, { detail: { bad: true } }))
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_file", filePath: "chapters/ch01.md", timestamp: 1234 },
        }),
      )
    })

    // Open_file with empty projectPath renders strip without open-btn; then with projectPath + outside path tests isPathInside=false (L95[1])
    expect(screen.getByTestId("acp-steward-receipt-strip")).toBeTruthy()
    act(() => {
      useWikiStore.setState({ project: { path: "C:/book", name: "book" } as never })
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_file", filePath: "../escape.md", timestamp: 1235 },
        }),
      )
    })
    const openBtn = screen.queryByTestId("acp-steward-receipt-open-btn")
    if (openBtn) fireEvent.click(openBtn)
    expect(useWikiStore.getState().selectedFile).toBe("C:/book/chapters/ch01.md")
  })

  it("covers MainControlZeroKeyStewardBar blank path, string/verdict/nested summarizeRecord, and multi-draft undefined createdAt sort", async () => {
    // 1. Blank projectPath renders null or disables buttons
    const { rerender } = render(<MainControlZeroKeyStewardBar projectPath="   " t={tStub} />)
    expect(screen.queryByTestId("main-control-zero-key-overview-btn")).toBeNull()

    // 2. Multi-draft undefined createdAt sort in mechanical_gate (L70)
    mockListChapterDrafts.mockResolvedValue([
      { id: "d1", chapterName: "第1章", content: "正文1", status: "ready" },
      { id: "d2", chapterName: "第2章", content: "正文2", status: "ready" },
    ])
    mockRunMechanicalGate.mockResolvedValue({
      verdict: "pass",
      summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
      metricsSummary: { slopClassification: "clean" },
      issues: [],
      pinpointHits: [],
    })
    rerender(<MainControlZeroKeyStewardBar projectPath="C:/book" t={tStub} />)
    fireEvent.click(screen.getByTestId("main-control-zero-key-gate-btn"))
    await waitFor(() => expect(screen.getByTestId("main-control-zero-key-result")).toBeTruthy())
  })
})
