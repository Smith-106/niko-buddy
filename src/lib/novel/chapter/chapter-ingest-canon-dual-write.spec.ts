import { beforeEach, describe, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { fetchEmbedding } from "@/lib/embedding"
import { useWikiStore } from "@/stores/wiki-store"
import type { EmbeddingConfig } from "@/types/app-config"
import * as promotionBridge from "../memory/promotion-bridge"
import {
  defaultCanonDualWriteDeps,
  type CanonDualWriteDeps,
  type CanonUpsertEntitiesDetailedOutcome,
} from "../canon/canon-dual-write"
import type { ChapterSnapshot } from "./chapter-ingest-types"
import { runCanonDualWriteHookOutcome } from "./chapter-ingest-canon-dual-write"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))
vi.mock("@/lib/embedding", () => ({ fetchEmbedding: vi.fn() }))
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: vi.fn(async () => {}),
    readFile: vi.fn(async () => {
      throw new Error("ENOENT")
    }),
    writeFileAtomic: vi.fn(async () => {}),
  }
})

const invokeMock = vi.mocked(invoke)
const fetchEmbeddingMock = vi.mocked(fetchEmbedding)
const readFileMock = vi.mocked(readFile)
const writeFileAtomicMock = vi.mocked(writeFileAtomic)
const createDirectoryMock = vi.mocked(createDirectory)

const ENABLED_EMBED: EmbeddingConfig = {
  enabled: true,
  endpoint: "https://embed.example.test/v1/embeddings",
  apiKey: "sk-embed-test",
  model: "Qwen/Qwen3-Embedding-8B",
}

function makeSnapshot(overrides: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
  return {
    chapterId: "chapter-64",
    chapterNumber: 64,
    revision: 2,
    summary: "第64章摘要",
    characters: ["沈青"],
    locations: ["外门丹房"],
    organizations: [],
    items: [],
    events: [],
    characterStateChanges: [],
    relationshipChanges: [],
    knowledgeChanges: [],
    foreshadowingChanges: [],
    newCanonFacts: ["沈青分红比例调整为四成"],
    timelineEvents: [],
    conflicts: [],
    endingHook: "",
    graphNodes: [],
    graphEdges: [],
    ...overrides,
  }
}

beforeEach(() => {
  invokeMock.mockReset()
  fetchEmbeddingMock.mockReset()
  readFileMock.mockReset().mockRejectedValue(new Error("ENOENT"))
  writeFileAtomicMock.mockReset().mockResolvedValue(undefined)
  createDirectoryMock.mockReset().mockResolvedValue(undefined)
  useWikiStore.setState({
    embeddingConfig: { enabled: false, endpoint: "", apiKey: "", model: "" },
    offlineMode: false,
  })
})

describe("Issue #148: runCanonDualWriteHookOutcome embeddingConfig & detailed embedding propagation", () => {
  it("passes embeddingConfig through to shadowWriteCanon and promotes with indexMode=vector via enrichCanonEntitiesWithEmbeddingsDetailed", async () => {
    fetchEmbeddingMock
      .mockResolvedValueOnce([0.1, 0.2, 0.3])
      .mockResolvedValueOnce([0.4, 0.5, 0.6])
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "canon_upsert_entities") return { upserted: 2, max_revision: 10 }
      if (cmd === "canon_query") return { edges: [], max_revision: 10 }
      if (cmd === "canon_ingest_episode") return { inserted: true, max_revision: 11 }
      if (cmd === "canon_supersede_edges") return { result: { capped: 0, inserted: 1 }, max_revision: 12 }
      return {}
    })
    const promoteSpy = vi.spyOn(promotionBridge, "promoteBatch").mockResolvedValueOnce([] as never)

    try {
      const outcome = await runCanonDualWriteHookOutcome(
        defaultCanonDualWriteDeps(),
        "E:/Novel",
        { chapter_status: "final" },
        makeSnapshot(),
        1_700_000_000_000,
        undefined,
        { embeddingConfig: ENABLED_EMBED, offlineMode: false },
      )

      expect(outcome.status).toBe("completed")
      if (outcome.status !== "completed") throw new Error("expected completed")
      expect((outcome.report as { indexMode?: string }).indexMode).toBe("vector")
      expect(fetchEmbeddingMock).toHaveBeenCalledTimes(2)
      expect(invokeMock).toHaveBeenCalledWith(
        "canon_upsert_entities",
        expect.objectContaining({
          projectId: "E:/Novel",
          entities: expect.arrayContaining([
            expect.objectContaining({
              id: "character:沈青",
              embedding: [0.1, 0.2, 0.3],
              embedding_model: "Qwen/Qwen3-Embedding-8B",
            }),
          ]),
        }),
      )
      expect(promoteSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            channel: "canon-dual-write",
            indexMode: "vector",
          }),
        ]),
      )
    } finally {
      promoteSpy.mockRestore()
    }
  })

  it("honestly surfaces fts_only when entity embedding fails instead of faking vector success", async () => {
    fetchEmbeddingMock.mockRejectedValue(new Error("embed 503"))
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "canon_upsert_entities") return { upserted: 2, max_revision: 10 }
      if (cmd === "canon_query") return { edges: [], max_revision: 10 }
      if (cmd === "canon_ingest_episode") return { inserted: true, max_revision: 11 }
      if (cmd === "canon_supersede_edges") return { result: { capped: 0, inserted: 1 }, max_revision: 12 }
      return {}
    })
    const promoteSpy = vi.spyOn(promotionBridge, "promoteBatch").mockResolvedValueOnce([] as never)

    try {
      const outcome = await runCanonDualWriteHookOutcome(
        defaultCanonDualWriteDeps(),
        "E:/Novel",
        { chapter_status: "accepted" },
        makeSnapshot(),
        1_700_000_000_000,
        undefined,
        { embeddingConfig: ENABLED_EMBED, offlineMode: false },
      )

      expect(outcome.status).toBe("completed")
      if (outcome.status !== "completed") throw new Error("expected completed")
      const report = outcome.report as { indexMode?: string; indexModeReason?: string }
      expect(report.indexMode).toBe("fts_only")
      expect(report.indexModeReason).toBe("embedding_failed")
      expect(promoteSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            indexMode: "fts_only",
            indexModeReason: "embedding_failed",
          }),
        ]),
      )
    } finally {
      promoteSpy.mockRestore()
    }
  })

  it("propagates store embeddingConfig & offlineMode when hookOptions are omitted and respects custom upsertEntities diagnostics", async () => {
    useWikiStore.setState({ embeddingConfig: ENABLED_EMBED, offlineMode: true })
    const upsertEntities = vi.fn(
      async (): Promise<CanonUpsertEntitiesDetailedOutcome> => ({
        ok: true,
        upserted: 1,
        indexMode: "fts_only",
        indexModeReason: "offline_mode",
        indexModeWarning: "offline mode degraded",
      }),
    )
    const deps: CanonDualWriteDeps = {
      writeLegacy: async () => ({ ok: true }),
      writeCanon: async () => ({ ok: true, revision: 1 }),
      upsertEntities,
      queueRead: async () => "",
      queueWrite: async () => {},
    }
    const promoteSpy = vi.spyOn(promotionBridge, "promoteBatch").mockResolvedValueOnce([] as never)

    try {
      const outcome = await runCanonDualWriteHookOutcome(
        deps,
        "E:/Novel",
        { chapter_status: "final" },
        makeSnapshot(),
        1_700_000_000_000,
      )
      expect(outcome.status).toBe("completed")
      if (outcome.status !== "completed") throw new Error("expected completed")
      const report = outcome.report as { indexMode?: string; indexModeReason?: string }
      expect(report.indexMode).toBe("fts_only")
      expect(report.indexModeReason).toBe("offline_mode")
      expect(upsertEntities).toHaveBeenCalledWith(
        "E:/Novel",
        expect.any(Array),
        { embeddingConfig: ENABLED_EMBED, offlineMode: true },
      )
    } finally {
      promoteSpy.mockRestore()
    }
  })

  it("SPEC-C-002 (#196.10): 重摄覆盖在 shadowWriteCanon 前触发 retractCanonTransaction；草稿跳过；IPC 失败非阻断告警", async () => {
    const callOrder: string[] = []
    invokeMock.mockImplementation(async (cmd: string) => {
      callOrder.push(cmd)
      if (cmd === "canon_retract_transaction") {
        return { retracted: 2, already_retracted: 0, expired_at: 1_700_000_123, max_revision: 15 }
      }
      if (cmd === "canon_upsert_entities") return { upserted: 2, max_revision: 16 }
      if (cmd === "canon_query") return { edges: [], max_revision: 16 }
      if (cmd === "canon_ingest_episode") return { inserted: true, max_revision: 17 }
      if (cmd === "canon_supersede_edges") return { result: { capped: 0, inserted: 1 }, max_revision: 18 }
      return {}
    })
    const promoteSpy = vi.spyOn(promotionBridge, "promoteBatch").mockResolvedValue([] as never)

    try {
      // 1. 正式章重摄：先回滚旧现实事务，再执行双写
      const outcome = await runCanonDualWriteHookOutcome(
        defaultCanonDualWriteDeps(),
        "E:/Novel",
        { chapter_status: "final" },
        makeSnapshot({ chapterNumber: 64 }),
        1_700_000_000_000,
        undefined,
        { retractPriorChapterTransaction: true },
      )
      expect(outcome.status).toBe("completed")
      expect(invokeMock).toHaveBeenCalledWith("canon_retract_transaction", {
        projectId: "E:/Novel",
        edgeIds: null,
        chapterNumber: 64,
        txnTimeSecs: null,
      })
      expect(callOrder[0]).toBe("canon_retract_transaction")

      // 2. 草稿章（Draft-first）：绝不触发回滚
      invokeMock.mockClear()
      const draftOutcome = await runCanonDualWriteHookOutcome(
        defaultCanonDualWriteDeps(),
        "E:/Novel",
        { chapter_status: "draft" },
        makeSnapshot({ chapterNumber: 64 }),
        1_700_000_000_000,
        undefined,
        { retractPriorChapterTransaction: true },
      )
      expect(draftOutcome).toEqual({ status: "skipped", reason: "not_eligible" })
      expect(invokeMock).not.toHaveBeenCalled()

      // 3. 回滚 IPC 异常（模拟 Tauri 运行时抛错）：非阻断告警并继续完成新双写
      const canonBarrel = await import("../canon")
      const retractSpy = vi.spyOn(canonBarrel, "retractCanonTransaction").mockRejectedValueOnce(new Error("retract ipc boom"))
      const deps: CanonDualWriteDeps = {
        writeLegacy: async () => ({ ok: true }),
        writeCanon: async () => ({ ok: true, revision: 20 }),
        queueRead: async () => "",
        queueWrite: async () => {},
      }
      try {
        const degraded = await runCanonDualWriteHookOutcome(
          deps,
          "E:/Novel",
          { chapter_status: "final" },
          makeSnapshot({ chapterNumber: 64 }),
          1_700_000_000_000,
          undefined,
          { retractPriorChapterTransaction: true },
        )
        expect(degraded.status).toBe("completed")
        expect(retractSpy).toHaveBeenCalledWith("E:/Novel", { chapterNumber: 64 })
      } finally {
        retractSpy.mockRestore()
      }
    } finally {
      promoteSpy.mockRestore()
    }
  })
})
