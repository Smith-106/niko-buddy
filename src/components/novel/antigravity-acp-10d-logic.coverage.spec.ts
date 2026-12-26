// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import type { AcpPendingPermission } from "@/lib/antigravity-acp-client"
import type { MechanicalGateCompactReport } from "@/lib/mcp/mechanical-gate"
import type { DeepChapterDecisionGates } from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { AcpTranscriptItem } from "@/stores/antigravity-acp-store"
import {
  ACP_EXTRA_MCP_NAMES_STORAGE_KEY,
  ACP_SLOT_SESSIONS_STORAGE_KEY,
  clearPersistedAcpSlotSessions,
  loadPersistedAcpSlotSessions,
  loadPersistedExtraMcpNames,
  removePersistedAcpSlotSession,
  savePersistedAcpSlotSession,
  savePersistedExtraMcpNames,
} from "@/stores/antigravity-acp-session-persistence"
import {
  computeContextWindowFill,
  extractChapterFilesFromTree,
  formatUsageSummary,
  sanitizeManualSessionId,
} from "./antigravity-acp-context-helpers"
import { deriveExternalMcpCandidates } from "./antigravity-acp-ecosystem-helpers"
import {
  buildArchitectParallelAuditPrompt,
  buildArchitectToWriterHandoffPrompt,
  buildContextPackPreflightPrompt,
  buildForeshadowingPayoffPrompt,
  buildMechanicalGateFixPrompt,
  buildNativeAgyHandoffBrief,
  buildReviewerHandoffContextFromDrafts,
  buildReviewerComposerHandoffText,
  buildScorecardRevisionPrompt,
  buildSessionRecoveryFallbackPrompt,
  buildTranscriptMarkdownExport,
  buildWriterRevisionHandoffPrompt,
  buildZeroKeySnapshotExtractionPrompt,
  extractLatestAssistantSummary,
  extractLatestPrepareId,
  pruneSavedDraftMapForTranscript,
  resolveEffectiveSlotProfileArg,
  resolveSessionSlotArg,
  summarizeDraftGateStatus,
} from "./antigravity-acp-handoff-helpers"
import {
  assessPermissionWriteRisk,
  classifyHighRiskTargetPath,
  normalizeCandidatePath,
} from "./antigravity-acp-permission-helpers"

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe("antigravity-acp-session-persistence edge & error coverage", () => {
  it("handles corrupt envelopes, invalid entries, TTL expiry, pruning, and removal", () => {
    expect(loadPersistedAcpSlotSessions("   ")).toEqual({
      slots: {},
      history: { writer: [], reviewer: [], architect: [] },
    })

    localStorage.setItem(ACP_SLOT_SESSIONS_STORAGE_KEY, "{not-json")
    expect(loadPersistedAcpSlotSessions("/book").slots).toEqual({})

    localStorage.setItem(ACP_SLOT_SESSIONS_STORAGE_KEY, JSON.stringify([]))
    expect(loadPersistedAcpSlotSessions("/book").slots).toEqual({})

    localStorage.setItem(
      ACP_SLOT_SESSIONS_STORAGE_KEY,
      JSON.stringify({ version: 2, workspaces: {} }),
    )
    expect(loadPersistedAcpSlotSessions("/book").slots).toEqual({})

    const now = Date.now()
    localStorage.setItem(
      ACP_SLOT_SESSIONS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        workspaces: {
          "": { slots: {}, history: {}, updatedAt: now },
          "/bad": null,
          "/book": {
            slots: {
              writer: {
                slot: "writer",
                sessionId: "sid-w1",
                cwd: "/book",
                attachLocalMcp: true,
                mcpProfile: "full-legacy",
                lastPrepareId: "Bearer secret",
                lastChapterHint: "sk-ant-secret123",
                updatedAt: now,
              },
              reviewer: {
                slot: "reviewer",
                sessionId: "Bearer bad",
                cwd: "/book",
                attachLocalMcp: true,
                mcpProfile: "writer-sub",
                updatedAt: now,
              },
              architect: {
                slot: "architect",
                sessionId: "sid-arch-old",
                cwd: "/book",
                attachLocalMcp: false,
                mcpProfile: "unknown-profile",
                updatedAt: now - 40 * 24 * 60 * 60 * 1000,
              },
            },
            history: {
              writer: [
                { slot: "writer", sessionId: "sid-w1", cwd: "/book", updatedAt: now },
                { slot: "writer", sessionId: "sid-w1", cwd: "/book", updatedAt: now },
                { slot: "writer", sessionId: "sid-w2", cwd: "/book", updatedAt: -1 },
                ...Array.from({ length: 10 }, (_, idx) => ({
                  slot: "writer",
                  sessionId: `sid-extra-${idx}`,
                  cwd: "/book",
                  updatedAt: now - idx,
                })),
              ],
              reviewer: "invalid",
            },
            updatedAt: now,
          },
        },
      }),
    )

    const loaded = loadPersistedAcpSlotSessions("/book", now)
    expect(loaded.slots.writer?.mcpProfile).toBe("writer-sub")
    expect(loaded.slots.writer?.lastPrepareId).toBeUndefined()
    expect(loaded.slots.writer?.lastChapterHint).toBeUndefined()
    expect(loaded.slots.reviewer).toBeUndefined()
    expect(loaded.slots.architect).toBeUndefined()
    expect(loaded.history.writer).toHaveLength(8)

    // Invalid save inputs no-op cleanly
    savePersistedAcpSlotSession("", {
      slot: "writer",
      sessionId: "sid",
      cwd: "",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
    })
    savePersistedAcpSlotSession("/book", {
      slot: "writer",
      sessionId: "bad\nid",
      cwd: "/book",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
    })

    // Prune >20 workspaces
    for (let i = 0; i < 23; i += 1) {
      savePersistedAcpSlotSession(`/book-${i}`, {
        slot: "architect",
        sessionId: `sid-a-${i}`,
        cwd: `/book-${i}`,
        attachLocalMcp: true,
        mcpProfile: "architect",
        lastPrepareId: `prep_${i}`,
        lastChapterHint: `第 ${i} 章`,
        updatedAt: now + i,
      })
    }
    const rawAfterPrune = JSON.parse(localStorage.getItem(ACP_SLOT_SESSIONS_STORAGE_KEY) || "{}")
    expect(Object.keys(rawAfterPrune.workspaces)).toHaveLength(20)

    // removePersistedAcpSlotSession keeps history, then clearing removes workspace
    removePersistedAcpSlotSession("", "writer")
    removePersistedAcpSlotSession("/missing", "writer")
    removePersistedAcpSlotSession("/book-22", "architect")
    expect(loadPersistedAcpSlotSessions("/book-22").slots.architect).toBeUndefined()
    expect(loadPersistedAcpSlotSessions("/book-22").history.architect).toHaveLength(1)

    clearPersistedAcpSlotSessions("")
    clearPersistedAcpSlotSessions("/book-22")
    expect(loadPersistedAcpSlotSessions("/book-22").history.architect).toHaveLength(0)

    clearPersistedAcpSlotSessions()
    expect(localStorage.getItem(ACP_SLOT_SESSIONS_STORAGE_KEY)).toBeNull()
  })

  it("handles localStorage errors and extra MCP name persistence branches", () => {
    localStorage.setItem(ACP_EXTRA_MCP_NAMES_STORAGE_KEY, "{broken")
    expect(loadPersistedExtraMcpNames()).toEqual([])

    localStorage.setItem(ACP_EXTRA_MCP_NAMES_STORAGE_KEY, JSON.stringify({ notArray: true }))
    expect(loadPersistedExtraMcpNames()).toEqual([])

    savePersistedExtraMcpNames([
      "weknora",
      "WEKNORA",
      "niko-buddy",
      "niko-buddy-reviewer",
      "niko-buddy_custom",
      "bad name!",
      ...Array.from({ length: 12 }, (_, idx) => `ext-${idx}`),
    ])
    expect(loadPersistedExtraMcpNames()).toHaveLength(8)

    savePersistedExtraMcpNames(["niko-buddy"])
    expect(localStorage.getItem(ACP_EXTRA_MCP_NAMES_STORAGE_KEY)).toBeNull()

    const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded")
    })
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("remove blocked")
    })
    savePersistedExtraMcpNames(["weknora"])
    savePersistedAcpSlotSession("/book", {
      slot: "writer",
      sessionId: "sid-q",
      cwd: "/book",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
    })
    clearPersistedAcpSlotSessions()
    setSpy.mockRestore()
    removeSpy.mockRestore()
  })
})

describe("antigravity-acp-permission-helpers full branch coverage", () => {
  it("normalizes percent-encoded, file://, Windows drive, NTFS ADS, and .. traversal paths", () => {
    expect(normalizeCandidatePath("   ")).toBe("")
    expect(normalizeCandidatePath("file:///C:/book/chapters/ch01.md::$DATA")).toBe("c:/book/chapters/ch01.md")
    expect(normalizeCandidatePath("file:///book/wiki/world.md:stream")).toBe("book/wiki/world.md")
    expect(normalizeCandidatePath("chapters/ch01.md:Zone.Identifier")).toBe("chapters/ch01.md")
    expect(normalizeCandidatePath("../../.novel/status.json")).toBe("../../.novel/status.json")
    expect(normalizeCandidatePath("C:/../chapters/ch02.md")).toBe("c:/../chapters/ch02.md")
    expect(normalizeCandidatePath(".qm-drafts/../.nov%2565l/status.json")).toBe(".novel/status.json")
    expect(classifyHighRiskTargetPath("   ")).toBeNull()
    expect(classifyHighRiskTargetPath(".novel/memory.json")).toBe("formal_manuscript")
    expect(classifyHighRiskTargetPath("wiki/drafts/ch01.md")).toBeNull()
  })

  it("handles deep params, command arrays, long >1024 strings, caps, and read-only tools", () => {
    const basePerm = (overrides: Partial<AcpPendingPermission>): AcpPendingPermission => ({
      requestId: "req-1",
      sessionId: "sid-1",
      title: "Run tool",
      toolKind: "execute",
      options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      ...overrides,
    })

    // Read-only tool stays normal
    expect(
      assessPermissionWriteRisk(
        basePerm({
          toolKind: "read",
          title: "Read chapter",
          locations: ["chapters/ch01.md"],
        }),
      ),
    ).toEqual({
      level: "normal",
      categories: [],
      matchedPaths: [],
      isReadOnlyTool: true,
    })

    // Long >1024 unknown string with head/tail shell write signals + command array + nested path object + depth > 6
    const filler = "x".repeat(1200)
    const nestedDeep = { a: { b: { c: { d: { e: { f: { g: { path: "chapters/ch99.md" } } } } } } } }
    const risk = assessPermissionWriteRisk(
      basePerm({
        title: "Write files",
        rawInputSummary: 'touch "chapters/ch01.md" && echo hi >> .novel/status.json',
        rawParams: {
          argv: ["sh", "-c", "cp a chapters/ch02.md"],
          cmd: { nested: "chapters/ch03.md" },
          paths: ["chapters/ch04.md", { path: "chapters/ch05.md" }],
          blob: `echo hi > chapters/ch06.md ${filler} echo hi >> .novel/status.json`,
          nestedDeep,
          extraList: Array.from({ length: 12 }, (_, idx) => `chapters/ch${idx + 10}.md`),
        },
      }),
    )
    expect(risk.level).toBe("high")
    expect(risk.categories).toEqual(["status_json", "formal_manuscript"])
    expect(risk.matchedPaths.length).toBeLessThanOrEqual(8)

    // Top-level bare string rawParams and non-high-risk write
    expect(
      assessPermissionWriteRisk(
        basePerm({
          rawParams: ".qm-drafts/draft-1.md",
        }),
      ).level,
    ).toBe("normal")
  })
})

describe("antigravity-acp-handoff-helpers, ecosystem & context helpers bilingual coverage", () => {
  it("covers slot args, draft pruning, surrogate truncation, prepareId & gate summaries", () => {
    expect(resolveSessionSlotArg("writer", null)).toBeUndefined()
    expect(resolveSessionSlotArg("writer", "writer")).toBeUndefined()
    expect(resolveSessionSlotArg("writer", "reviewer")).toBe("writer")
    expect(resolveSessionSlotArg("reviewer", "writer")).toBe("reviewer")

    expect(resolveEffectiveSlotProfileArg("reviewer", "writer-sub")).toBe("reviewer")
    expect(resolveEffectiveSlotProfileArg("architect", "writer-sub")).toBe("architect")
    expect(resolveEffectiveSlotProfileArg("writer", "full-legacy", true)).toBe("full-legacy")
    expect(resolveEffectiveSlotProfileArg("writer", "full-legacy", false)).toBeUndefined()

    const prevMap = { m1: "d1", m2: "d2" }
    expect(pruneSavedDraftMapForTranscript(prevMap, [])).toBe(prevMap)
    expect(pruneSavedDraftMapForTranscript(prevMap, [{ id: "m9" }])).toBe(prevMap)
    expect(pruneSavedDraftMapForTranscript(prevMap, [{ id: "m1" }])).toEqual({ m2: "d2" })

    const emojiText = `${"a".repeat(9)}😀${"b".repeat(10)}`
    const transcript: AcpTranscriptItem[] = [
      { id: "u1", role: "user", text: "prepareId: ignored_user", createdAt: 1 },
      { id: "a1", role: "assistant", text: "   ", createdAt: 2 },
      {
        id: "a2",
        role: "assistant",
        text: emojiText,
        tools: [{ id: "t1", title: "context.prepare_write prepare_id=prep_tool_99", status: "completed" }],
        createdAt: 3,
      },
    ]
    expect(extractLatestAssistantSummary([])).toBeNull()
    expect(extractLatestAssistantSummary(transcript, 10)).toContain("已截断")
    expect(extractLatestPrepareId([])).toBeNull()
    expect(extractLatestPrepareId(transcript)).toBe("prep_tool_99")
    expect(
      extractLatestPrepareId([
        { id: "a3", role: "assistant", text: `${"z".repeat(25_000)} prepareId: null prepareId: prep_tail_1`, createdAt: 4 },
      ]),
    ).toBe("prep_tail_1")

    expect(summarizeDraftGateStatus(null, "zh")).toBeNull()
    const statuses = ["passed", "blocked", "manual_review", "partial", "unassessed", "weird"] as const
    for (const st of statuses) {
      expect(
        summarizeDraftGateStatus(
          { adoptionGate: { status: st as never }, partial: true, revisionRound: 2 },
          "zh-CN",
        ),
      ).toContain("第 2 轮修订")
      expect(
        summarizeDraftGateStatus(
          { adoptionGate: { status: st as never }, partial: true, revisionRound: 2 },
          "en-US",
        ),
      ).toContain("revision round 2")
    }
  })

  it("covers zh/en variants of all handoff, scorecard, recovery, and native brief builders", () => {
    const drafts: ChapterDraft[] = [
      {
        id: "d1",
        chapterName: "ch05.md",
        content: "正文内容节选",
        status: "ready",
        createdAt: 100,
      } as unknown as ChapterDraft,
    ]
    const ctx = buildReviewerHandoffContextFromDrafts(drafts, [], false, "en")
    expect(ctx.fallbackDraftText).toBe("正文内容节选")

    for (const lang of ["zh-CN", "en-US"]) {
      expect(buildReviewerComposerHandoffText({ ctx: { ...ctx, prepareId: "p1", attachedLocalMcp: false }, lang, blindReviewMode: false, blindPackage: null })).toContain("d1")
      expect(buildReviewerComposerHandoffText({ ctx: { attachedLocalMcp: true }, lang, blindReviewMode: false, blindPackage: null })).toContain("draft.list")
      expect(
        buildWriterRevisionHandoffPrompt(
          {
            draftId: "d1",
            chapterName: "ch05.md",
            prepareId: "p1",
            reviewerVerdict: "Fix P0",
            architectAudit: "Arc ok",
            mechanicalGateSummary: "blocked",
            attachedLocalMcp: true,
          },
          lang,
        ),
      ).toContain("Arc ok")
      expect(buildWriterRevisionHandoffPrompt({ attachedLocalMcp: false }, lang)).toBeTruthy()
      expect(buildWriterRevisionHandoffPrompt({ attachedLocalMcp: true }, lang)).toContain("draft.list")
      expect(
        buildArchitectToWriterHandoffPrompt({ chapterNumber: 5, architectBrief: "Beats", attachedLocalMcp: true }, lang),
      ).toContain("context.prepare_write")
      expect(buildArchitectToWriterHandoffPrompt({ attachedLocalMcp: false }, lang)).toBeTruthy()
      expect(
        buildTranscriptMarkdownExport({
          slot: "writer",
          sessionId: "sid-1",
          cumulativeUsage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500, cachedTokens: 200 },
          transcript: [
            { id: "1", role: "user", text: "hi", createdAt: 1 },
            {
              id: "2",
              role: "assistant",
              text: "Bearer secret_123456",
              tools: [{ id: "t1", title: "tool Bearer secret_123456", status: "completed" }],
              usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
              createdAt: 2,
            },
            { id: "3", role: "system", text: "sys", createdAt: 3 },
          ],
          lang,
        }),
      ).not.toContain("secret_123456")

      const report: MechanicalGateCompactReport = {
        verdict: "fail",
        summary: { p0ErrorCount: 1, p0WarningCount: 0, p1ErrorCount: 1, p1WarningCount: 1 },
        metricsSummary: { slopClassification: "high" },
        issues: [{ priority: "P0", gate: "consistency", message: "Mismatch", suggestion: "Fix name" }],
        pinpointHits: [{ line: 12, term: "蓦然", tier: "P1", suggestion: "删除" }],
      } as unknown as MechanicalGateCompactReport
      expect(buildMechanicalGateFixPrompt({ draftId: "d1", chapterName: "ch05.md", report, lang })).toContain("d1")
      expect(buildForeshadowingPayoffPrompt("玉佩", undefined, lang)).toContain("玉佩")
      expect(buildForeshadowingPayoffPrompt("玉佩", "重要线索", lang)).toContain("重要线索")
      expect(
        buildArchitectParallelAuditPrompt({ draftId: "d1", chapterName: "ch05.md", chapterNumber: 5 }, lang),
      ).toContain("d1")
      expect(buildContextPackPreflightPrompt({ chapterNumber: 5, selectedFile: "chapters/ch05.md", lang })).toContain(
        "targetChapter: 5",
      )
      expect(buildContextPackPreflightPrompt({ lang })).toContain('retrievalMode: "local_only"')
      expect(
        buildZeroKeySnapshotExtractionPrompt({ formalChapterPath: "chapters/ch05.md", chapterNumber: 5, lang }),
      ).toContain('chapter: "ch05.md"')
      expect(
        buildZeroKeySnapshotExtractionPrompt({ formalChapterPath: "   ", chapterNumber: 5, lang }),
      ).toContain('chapter: "5"')
      expect(
        buildSessionRecoveryFallbackPrompt({
          slot: "writer",
          previousSessionId: "sid-old",
          lastPrepareId: "prep-1",
          lastChapterHint: "第 5 章",
          inMemorySummary: "Last summary",
          lang,
        }),
      ).toContain("prep-1")
      expect(buildSessionRecoveryFallbackPrompt({ slot: "reviewer", lang })).toBeTruthy()

      const gates: DeepChapterDecisionGates = {
        consistency: { verdict: "fail", repair_suggestions: ["Fix timeline"] },
        anti_ai: { verdict: "fail", repair_suggestions: ["Cut cliché"] },
        quality: { verdict: "warning", repair_suggestions: ["Deepen hook"] },
        overall: "fail",
      } as DeepChapterDecisionGates
      expect(buildScorecardRevisionPrompt({ draftId: "d1", chapterName: "ch05.md", decisionGates: gates }, lang)).toContain(
        "Fix timeline",
      )
      expect(
        buildNativeAgyHandoffBrief({
          workspacePath: "C:/My Books/novel 1",
          activeSlot: "writer",
          sessionId: "sid-1",
          lastPrepareId: "prep-1",
          chapterHint: 5,
          lang,
        }),
      ).toContain("/swarm")
    }
  })

  it("covers ecosystem helpers and context helpers edge branches", () => {
    expect(deriveExternalMcpCandidates(null)).toEqual([])
    const candidates = deriveExternalMcpCandidates([
      { id: "disabled", name: "disabled", enabled: false, transport: "http", endpoint: "http://127.0.0.1:8080" } as never,
      { id: "niko-buddy_bad", name: "niko-buddy_bad", enabled: true, transport: "http", endpoint: "http://127.0.0.1:8080" } as never,
      { id: "bad-url", name: "bad-url", enabled: true, transport: "http", endpoint: "not-a-url" } as never,
      { id: "ftp-url", name: "ftp-url", enabled: true, transport: "http", endpoint: "ftp://example.com/mcp" } as never,
      { id: "creds-url", name: "creds-url", enabled: true, transport: "http", endpoint: "http://user:pass@127.0.0.1:8080" } as never,
      { id: "secret-qs", name: "secret-qs", enabled: true, transport: "sse", endpoint: "http://127.0.0.1:8080?api_key=123" } as never,
      { id: "no-cmd", name: "no-cmd", enabled: true, transport: "stdio", command: "   " } as never,
      {
        id: "weknora",
        name: "weknora",
        enabled: true,
        transport: "http",
        endpoint: "http://127.0.0.1:8090/mcp",
        tools: [{ name: "search", operation: "read" }],
      } as never,
      {
        id: "local-py",
        name: "local-py",
        enabled: true,
        transport: "stdio",
        command: "python",
        args: ["tool.py"],
        env: { FOO: "1" },
        tools: [{ name: "analyze", operation: "analysis" }],
      } as never,
    ])
    expect(candidates).toHaveLength(2)
    expect(candidates[0]?.readOnly).toBe(true)
    expect(candidates[1]?.transport).toBe("stdio")

    const chapters = extractChapterFilesFromTree([
      {
        name: "chapters",
        path: "chapters",
        is_dir: true,
        children: [
          { name: "prologue.md", path: "chapters/prologue.md", is_dir: false },
          { name: "ch02.md", path: "chapters/ch02.md", is_dir: false },
          { name: "ch01.md", path: "chapters/ch01.md", is_dir: false },
          { name: "epilogue.md", path: "chapters/epilogue.md", is_dir: false },
        ],
      },
      { name: "README.md", path: "README.md", is_dir: false },
    ])
    expect(chapters.map((c) => c.name)).toEqual(["ch01.md", "ch02.md", "epilogue.md", "prologue.md"])

    expect(formatUsageSummary(null)).toBeNull()
    expect(formatUsageSummary({ inputTokens: 1_200_000, outputTokens: 15_000, totalTokens: 1_215_000, cachedTokens: 1_500 })).toContain(
      "1.2M tok",
    )
    expect(computeContextWindowFill(null)).toBeNull()
    expect(computeContextWindowFill({ inputTokens: 100, outputTokens: 0, totalTokens: 100 }, null, 0)).toBeNull()
    expect(computeContextWindowFill({ inputTokens: 0, outputTokens: 0, totalTokens: 230_000 })?.level).toBe("critical")
    expect(computeContextWindowFill({ inputTokens: 200_000, outputTokens: 0, totalTokens: 200_000 })?.level).toBe("warn")
    expect(computeContextWindowFill({ inputTokens: 50_000, outputTokens: 0, totalTokens: 50_000 })?.level).toBe("normal")

    expect(sanitizeManualSessionId("ab")).toBeNull()
    expect(sanitizeManualSessionId("bad id")).toBeNull()
    expect(sanitizeManualSessionId("Bearer_tok")).toBe("Bearer_tok")
    expect(sanitizeManualSessionId("bearer")).toBeNull()
    expect(sanitizeManualSessionId("sid-123")).toBe("sid-123")
  })
})
