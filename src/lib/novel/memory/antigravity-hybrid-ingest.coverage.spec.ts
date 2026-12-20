// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/types/app-config"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"

const mocks = vi.hoisted(() => ({
  resolveIngestTarget: vi.fn(),
  assertUniqueFinalChapterSource: vi.fn(),
  linkSnapshotEntities: vi.fn(),
  validateEntityReferences: vi.fn(),
  validateCanonConflicts: vi.fn(),
  runTruthAuthorityCheck: vi.fn(),
  commitPreparedChapterIngest: vi.fn(),
  extractJsonOverride: null as null | ((raw: string) => string | null),
  normalizeOverride: null as null | (() => ChapterSnapshot | null),
  resolveNovelModelOverride: null as null | (() => LlmConfig | null),
}))

vi.mock("../chapter/chapter-ingest-ingest-guards", () => ({
  resolveIngestTarget: mocks.resolveIngestTarget,
}))

vi.mock("./snapshot-scanner", () => ({
  assertUniqueFinalChapterSource: mocks.assertUniqueFinalChapterSource,
}))

vi.mock("../chapter/chapter-ingest-entity-validation", () => ({
  linkSnapshotEntities: mocks.linkSnapshotEntities,
  validateEntityReferences: mocks.validateEntityReferences,
  validateCanonConflicts: mocks.validateCanonConflicts,
}))

vi.mock("../kernel/truth-authority-adapter", () => ({
  runTruthAuthorityCheck: mocks.runTruthAuthorityCheck,
}))

vi.mock("../chapter/chapter-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-ingest")>()
  return {
    ...actual,
    commitPreparedChapterIngest: mocks.commitPreparedChapterIngest,
    extractJsonObjectFromModelText: (raw: string) =>
      mocks.extractJsonOverride ? mocks.extractJsonOverride(raw) : actual.extractJsonObjectFromModelText(raw),
  }
})

vi.mock("../chapter/chapter-snapshot-normalize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-snapshot-normalize")>()
  return {
    ...actual,
    normalizeChapterSnapshot: (
      input: Parameters<typeof actual.normalizeChapterSnapshot>[0],
      fallback: Parameters<typeof actual.normalizeChapterSnapshot>[1],
    ) => (mocks.normalizeOverride ? mocks.normalizeOverride() : actual.normalizeChapterSnapshot(input, fallback)),
  }
})

vi.mock("../tools/model-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/model-resolver")>()
  return {
    ...actual,
    resolveNovelModel: (
      ...args: Parameters<typeof actual.resolveNovelModel>
    ) => (mocks.resolveNovelModelOverride ? mocks.resolveNovelModelOverride() : actual.resolveNovelModel(...args)),
  }
})

import {
  buildInteractiveIngestPrompt,
  commitInteractiveChapterSnapshot,
  detectAntigravityMemoryMode,
  prepareInteractiveChapterSnapshot,
  type PreparedInteractiveChapterSnapshot,
} from "./antigravity-hybrid-ingest"

const VALID_SHA = "c".repeat(64)

function makeValidTarget(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    pp: "/proj",
    fm: { type: "chapter", chapter_status: "final", chapter_number: 1 },
    chapterNumber: 1,
    body: "第一章正文内容。",
    content: "---\ntype: chapter\n---\n第一章正文内容。",
    ...overrides,
  }
}

describe("antigravity-hybrid-ingest branch coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.extractJsonOverride = null
    mocks.normalizeOverride = null
    mocks.resolveNovelModelOverride = null
    mocks.assertUniqueFinalChapterSource.mockResolvedValue(undefined)
    mocks.linkSnapshotEntities.mockResolvedValue([])
    mocks.validateEntityReferences.mockResolvedValue([])
    mocks.validateCanonConflicts.mockResolvedValue([])
    mocks.runTruthAuthorityCheck.mockReturnValue([])
  })

  it("detectAntigravityMemoryMode covers unknown provider and extract_only_via_provider_override", () => {
    const unknownProvider: LlmConfig = {
      provider: "mystery-provider" as unknown as LlmConfig["provider"],
      apiKey: "sk-test",
      model: "m1",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 32_000,
    }
    const modeUnknown = detectAntigravityMemoryMode(unknownProvider)
    expect(modeUnknown.mode).toBe("pure_subscription")
    expect(modeUnknown.reasonCode).toBe("no_extract_model_configured")

    mocks.resolveNovelModelOverride = () => ({
      provider: "openai",
      apiKey: "sk-override",
      model: "gpt-4o-mini",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128_000,
    })
    const emptyMain: LlmConfig = {
      provider: "openai",
      apiKey: "",
      model: "",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128_000,
    }
    const modeOverride = detectAntigravityMemoryMode(emptyMain, {})
    expect(modeOverride.mode).toBe("golden_hybrid")
    expect(modeOverride.reasonCode).toBe("extract_only_via_provider_override")
  })

  it("buildInteractiveIngestPrompt rejects undefined chapterPath via nullish fallback", () => {
    expect(() =>
      buildInteractiveIngestPrompt({
        chapterNumber: 1,
        chapterPath: undefined as unknown as string,
      }),
    ).toThrow("非空 chapterPath")
  })

  it("prepareInteractiveChapterSnapshot covers input guards, target guard failures, non-duplicate uniqueness error, JSON shape, missing chapterNumber, and null normalized", async () => {
    expect(await prepareInteractiveChapterSnapshot("   ", "ch1.md", 1, "{}")).toMatchObject({
      ok: false,
      errorCode: "invalid_project",
    })
    expect(await prepareInteractiveChapterSnapshot("/proj", "  ", 1, "{}")).toMatchObject({
      ok: false,
      errorCode: "invalid_chapter_path",
    })
    expect(await prepareInteractiveChapterSnapshot("/proj", "ch1.md", 0, "{}")).toMatchObject({
      ok: false,
      errorCode: "invalid_chapter_number",
    })
    expect(await prepareInteractiveChapterSnapshot("/proj", "ch1.md", 1, "   ")).toMatchObject({
      ok: false,
      errorCode: "empty_json",
    })

    // target.ok === false 且缺省 failReason -> novel_mode_disabled
    mocks.resolveIngestTarget.mockResolvedValueOnce({ ok: false, result: {} })
    expect(await prepareInteractiveChapterSnapshot("/proj", "ch1.md", 1, "{}")).toMatchObject({
      ok: false,
      errorCode: "novel_mode_disabled",
    })

    // target.ok === false 且 failReason 不在 messages 字典中
    mocks.resolveIngestTarget.mockResolvedValueOnce({ ok: false, result: { failReason: "extract_failed" } })
    const customFail = await prepareInteractiveChapterSnapshot("/proj", "ch1.md", 1, "{}")
    expect(customFail.ok).toBe(false)
    if (!customFail.ok) expect(customFail.error).toContain("extract_failed")

    // fm.type !== "chapter" / chapterNumber mismatch / empty body
    mocks.resolveIngestTarget.mockResolvedValueOnce(makeValidTarget({ fm: { type: "entity" } }))
    expect(await prepareInteractiveChapterSnapshot("/proj", "ch1.md", 1, "{}")).toMatchObject({
      ok: false,
      errorCode: "not_chapter",
    })

    mocks.resolveIngestTarget.mockResolvedValueOnce(makeValidTarget({ chapterNumber: 2 }))
    expect(await prepareInteractiveChapterSnapshot("/proj", "ch1.md", 1, "{}")).toMatchObject({
      ok: false,
      errorCode: "chapter_number_mismatch",
    })

    mocks.resolveIngestTarget.mockResolvedValueOnce(makeValidTarget({ body: "   \n " }))
    expect(await prepareInteractiveChapterSnapshot("/proj", "ch1.md", 1, "{}")).toMatchObject({
      ok: false,
      errorCode: "empty_chapter_body",
    })

    // assertUniqueFinalChapterSource 抛非重复错误 -> source_not_unique
    mocks.resolveIngestTarget.mockResolvedValueOnce(makeValidTarget())
    mocks.assertUniqueFinalChapterSource.mockRejectedValueOnce(new Error("source locked"))
    expect(await prepareInteractiveChapterSnapshot("/proj", "ch1.md", 1, "{}")).toMatchObject({
      ok: false,
      errorCode: "source_not_unique",
    })

    // JSON 根节点为数组 -> invalid_snapshot_shape
    mocks.resolveIngestTarget.mockResolvedValueOnce(makeValidTarget())
    mocks.extractJsonOverride = () => "[1, 2]"
    expect(await prepareInteractiveChapterSnapshot("/proj", "ch1.md", 1, "[1, 2]")).toMatchObject({
      ok: false,
      errorCode: "invalid_snapshot_shape",
    })
    mocks.extractJsonOverride = null

    // normalizeChapterSnapshot 返回 null -> invalid_snapshot_shape
    mocks.resolveIngestTarget.mockResolvedValueOnce(makeValidTarget())
    mocks.normalizeOverride = () => null
    expect(
      await prepareInteractiveChapterSnapshot("/proj", "ch1.md", 1, JSON.stringify({ summary: "ok" })),
    ).toMatchObject({
      ok: false,
      errorCode: "invalid_snapshot_shape",
    })
    mocks.normalizeOverride = null

    // 省略 JSON 内 chapterNumber 时正常通过
    mocks.resolveIngestTarget.mockResolvedValueOnce(makeValidTarget())
    const okRes = await prepareInteractiveChapterSnapshot(
      "/proj",
      "ch1.md",
      1,
      JSON.stringify({ summary: "林默初入青石镇" }),
    )
    expect(okRes.ok).toBe(true)
  })

  it("commitInteractiveChapterSnapshot rejects blank projectPath, missing prepared, blank readPath, chapter mismatch, and invalid contentSha256", async () => {
    const basePrepared = {
      chapterPath: "wiki/chapters/ch1.md",
      chapterNumber: 1,
      preview: "",
      warnings: [],
      validationWarnings: [],
      snapshot: { chapterNumber: 1 } as ChapterSnapshot,
      prepared: {
        snapshot: { chapterNumber: 1 } as ChapterSnapshot,
        source: {
          readPath: "wiki/chapters/ch1.md",
          chapterNumber: 1,
          bodySha256: VALID_SHA,
          contentSha256: VALID_SHA,
        },
      },
    } as PreparedInteractiveChapterSnapshot

    await expect(commitInteractiveChapterSnapshot("   ", basePrepared)).rejects.toThrow("未打开项目")
    await expect(
      commitInteractiveChapterSnapshot("/proj", {} as unknown as PreparedInteractiveChapterSnapshot),
    ).rejects.toThrow("缺少有效的预处理章节快照")
    await expect(
      commitInteractiveChapterSnapshot("/proj", {
        ...basePrepared,
        prepared: {
          ...basePrepared.prepared,
          source: { ...basePrepared.prepared.source, readPath: "   " },
        },
      }),
    ).rejects.toThrow("source.readPath")
    await expect(
      commitInteractiveChapterSnapshot("/proj", {
        ...basePrepared,
        chapterNumber: 2,
      }),
    ).rejects.toThrow("章号不一致")
    await expect(
      commitInteractiveChapterSnapshot("/proj", {
        ...basePrepared,
        prepared: {
          ...basePrepared.prepared,
          source: { ...basePrepared.prepared.source, contentSha256: "not-hex" },
        },
      }),
    ).rejects.toThrow("contentSha256")
  })
})
