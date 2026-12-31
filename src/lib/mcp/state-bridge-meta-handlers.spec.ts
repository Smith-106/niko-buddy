import { beforeEach, describe, expect, it, vi } from "vitest"
import { readFile, writeFileAtomic } from "@/commands/fs"
import { addFact, emptyFactsFile, loadFactsFile, saveFactsFile } from "@/lib/novel/canon/facts-store"
import { handleMetaAndL9Op } from "./state-bridge-meta-handlers"
import type { StateBridgeDeps } from "./state-bridge-types"

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: vi.fn(async () => {}),
    readFile: vi.fn(),
    writeFileAtomic: vi.fn(async () => {}),
  }
})

const readFileMock = vi.mocked(readFile)
const writeFileAtomicMock = vi.mocked(writeFileAtomic)

function makeDeps(): StateBridgeDeps {
  return {
    readProjectPath: () => "E:/Novel",
    listChapters: async () => [],
    readFileText: async () => "",
    loadStatus: async () => null,
    writeChapterDraft: async () => ({ draftId: "d1", filePath: "p", chapterName: "c", createdAt: "" }),
    onDraftWritten: vi.fn(),
  } as unknown as StateBridgeDeps
}

beforeEach(() => {
  readFileMock.mockReset()
  writeFileAtomicMock.mockReset().mockResolvedValue(undefined)
})

describe("Issue #148: state-bridge-meta-handlers snapshot-backfill-legacy-facts", () => {
  it("runs backfillLegacyFactsAndPromotions on snapshot-backfill-legacy-facts and updates facts.json without bypassing promotions single-writer", async () => {
    let seeded = emptyFactsFile()
    seeded = addFact(seeded, {
      subject: "沈青",
      predicate: "状态",
      object: "沈青分红比例定为三成",
      valid_at: 10,
      source: "chapter-ingest newCanonFacts",
    })
    seeded = addFact(seeded, {
      subject: "沈青",
      predicate: "状态",
      object: "沈青分红比例调整为五成",
      valid_at: 25,
      source: "chapter-ingest newCanonFacts",
    })
    const promoRaw = JSON.stringify({
      records: {
        "canon-dual-write:ch-10:ep-1:1": {
          channel: "canon-dual-write",
          sourceRef: { chapterId: "ch-10", chapterNumber: 10, revision: 1 },
          targetRef: { entryId: "e-1" },
          acceptTimestamp: "2026-12-01T00:00:00Z",
          replayKey: "canon-dual-write:ch-10:ep-1:1",
          gatePass: { decisionGates: true, consistencyP0: true, manualFinal: false, evaluatedAt: "2026-12-01T00:00:00Z" },
          finalSnapshot: { chapterId: "ch-10", contentDigestPrefix: "abcd", extractedAt: "2026-12-01T00:00:00Z" },
          trustSource: { adrTrust: "full", license: "MIT" },
          status: "promoted",
          recordedAt: "2026-12-01T00:00:00Z",
        },
      },
    })

    readFileMock.mockImplementation(async (p: string) => {
      if (String(p).endsWith("facts.json")) return saveFactsFile(seeded)
      if (String(p).endsWith("promotions.json")) return promoRaw
      throw new Error("ENOENT")
    })

    const deps = makeDeps()
    const res = await handleMetaAndL9Op(
      {
        id: "req-1",
        op: "snapshot-backfill-legacy-facts" as never,
        params: { defaultIndexMode: "fts_only" },
      },
      deps,
      async () => [],
    )

    expect(res.ok).toBe(true)
    expect(res.value).toEqual({
      dryRun: false,
      factsWouldUpdate: true,
      factsUpdated: true,
      subjectsCleaned: 0,
      predicatesEnriched: 2,
      supersededCount: 1,
      promotionsBackfilledCount: 1,
      promotionsPersisted: true,
      promotionsPendingWrite: false,
    })
    expect(writeFileAtomicMock).toHaveBeenCalledTimes(2)
    expect(writeFileAtomicMock.mock.calls[0]![0]).toBe("E:/Novel/.novel/facts.json")
    expect(writeFileAtomicMock.mock.calls[1]![0]).toBe("E:/Novel/.novel/promotions.json")
    const saved = loadFactsFile(writeFileAtomicMock.mock.calls[0]![1] as string)
    expect(saved.facts[0]?.invalid_at).toBe(25)
    expect(saved.facts[0]?.supersededBy).toBe("fact-2")
    const savedPromos = JSON.parse(writeFileAtomicMock.mock.calls[1]![1] as string) as {
      records: Record<string, { indexMode?: string }>
    }
    expect(savedPromos.records["canon-dual-write:ch-10:ep-1:1"]?.indexMode).toBe("fts_only")
    expect(deps.onDraftWritten).toHaveBeenCalledTimes(1)
  })

  it("Issue #156.1: handles audit-ledger-hygiene, snapshot-validate, and snapshot-repair-ledger-hygiene (default dryRun=true)", async () => {
    readFileMock.mockImplementation(async () => {
      const err = new Error("ENOENT") as NodeJS.ErrnoException
      err.code = "ENOENT"
      throw err
    })
    const deps = makeDeps()

    const auditRes = await handleMetaAndL9Op(
      { id: "req-hyg-1", op: "audit-ledger-hygiene" as never, params: {} },
      deps,
      async () => [],
    )
    expect(auditRes.ok).toBe(true)
    expect((auditRes.value as { ok: boolean }).ok).toBe(true)

    const valBad = await handleMetaAndL9Op(
      {
        id: "req-hyg-2",
        op: "snapshot-validate" as never,
        params: {
          chapterNumber: 75,
          snapshot: {
            chapterNumber: 75,
            summary: "第75章摘要",
            characterStateChanges: ["林渊：战死身亡，仍存活"],
          },
          knownLivingCharacters: ["林渊"],
        },
      },
      deps,
      async () => [],
    )
    expect(valBad.ok).toBe(true)
    expect((valBad.value as { ok: boolean; blockingIssues: Array<{ code: string }> }).ok).toBe(false)
    expect(
      (valBad.value as { blockingIssues: Array<{ code: string }> }).blockingIssues[0]?.code,
    ).toBe("LIVING_CHARACTER_DEATH_WORD_CONTAMINATION")

    const repairDry = await handleMetaAndL9Op(
      { id: "req-hyg-3", op: "snapshot-repair-ledger-hygiene" as never, params: {} },
      deps,
      async () => [],
    )
    expect(repairDry.ok).toBe(true)
    expect((repairDry.value as { dryRun: boolean }).dryRun).toBe(true)
    expect(writeFileAtomicMock).not.toHaveBeenCalled()
  })

  it("#170.3: handles read-only canon.auto_supersede_preview without invoking onDraftWritten or mutating disk", async () => {
    readFileMock.mockImplementation(async () => {
      const err = new Error("ENOENT") as NodeJS.ErrnoException
      err.code = "ENOENT"
      throw err
    })
    const deps = makeDeps()

    const previewRes = await handleMetaAndL9Op(
      { id: "req-prev-1", op: "canon.auto_supersede_preview", params: {} },
      deps,
      async () => [],
    )
    expect(previewRes.ok).toBe(true)
    expect((previewRes.value as { dryRun: boolean }).dryRun).toBe(true)
    expect(writeFileAtomicMock).not.toHaveBeenCalled()
    expect(deps.onDraftWritten).not.toHaveBeenCalled()

    await expect(
      handleMetaAndL9Op(
        { id: "req-prev-2", op: "canon.auto_supersede_preview", params: { dryRun: false } },
        deps,
        async () => [],
      ),
    ).rejects.toThrow(/dryRun/)
  })

  it("#207.4: 写操作干净回滚（ok=false, rolledBack=true）时不触发 onDraftWritten 且保留结构化 value；未完全回滚仍触发刷新", async () => {
    const deps = {
      ...makeDeps(),
      chapterBatchImportVerified: vi
        .fn()
        .mockResolvedValueOnce({ ok: false, rolledBack: true, rollbackErrors: [], error: "injected failure" })
        .mockResolvedValueOnce({ ok: false, rolledBack: false, rollbackErrors: ["partial"], error: "partial rollback" }),
    } as unknown as StateBridgeDeps

    const cleanRes = await handleMetaAndL9Op(
      { id: "req-rollback-1", op: "chapter-batch-import-verified", params: { items: [] } },
      deps,
      async () => [],
    )
    expect(cleanRes.ok).toBe(true)
    expect((cleanRes.value as { ok: boolean; rolledBack?: boolean }).ok).toBe(false)
    expect((cleanRes.value as { ok: boolean; rolledBack?: boolean }).rolledBack).toBe(true)
    expect(deps.onDraftWritten).not.toHaveBeenCalled()

    const dirtyRes = await handleMetaAndL9Op(
      { id: "req-rollback-2", op: "chapter-batch-import-verified", params: { items: [] } },
      deps,
      async () => [],
    )
    expect(dirtyRes.ok).toBe(true)
    expect((dirtyRes.value as { ok: boolean; rolledBack?: boolean }).rolledBack).toBe(false)
    expect(deps.onDraftWritten).toHaveBeenCalledTimes(1)
  })
})
