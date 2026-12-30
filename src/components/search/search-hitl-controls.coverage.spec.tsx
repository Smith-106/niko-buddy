/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import type {
  AnnotationPolarity,
  ChunkAnnotationStore,
  ChunkAnnotationSummary,
} from "@/lib/novel/context"

const adapterState = vi.hoisted(() => ({
  loadChunkAnnotations: vi.fn<(projectPath: string) => Promise<ChunkAnnotationStore | null>>(),
  saveChunkAnnotations: vi.fn<(projectPath: string, store: ChunkAnnotationStore) => Promise<void>>(),
  applyHitlChunkAnnotation: vi.fn<
    (store: ChunkAnnotationStore, input: { chunkId: string; polarity: AnnotationPolarity; reason?: string; tags?: readonly string[] }) => ChunkAnnotationStore
  >(),
  mergeAnnotationTagAliases: vi.fn<
    (store: ChunkAnnotationStore, mapping: Record<string, string>) => ChunkAnnotationStore
  >(),
  createEmptyChunkAnnotationStore: vi.fn<() => ChunkAnnotationStore>(() => ({
    version: 1,
    annotations: [],
    lastUpdated: "2026-12-08T00:00:00.000Z",
  })),
}))

vi.mock("@/lib/novel/context", () => ({
  createEmptyChunkAnnotationStore: () => adapterState.createEmptyChunkAnnotationStore(),
  loadChunkAnnotations: (pp: string) => adapterState.loadChunkAnnotations(pp),
  saveChunkAnnotations: (pp: string, store: ChunkAnnotationStore) =>
    adapterState.saveChunkAnnotations(pp, store),
  applyHitlChunkAnnotation: (
    store: ChunkAnnotationStore,
    input: {
      chunkId: string
      polarity: AnnotationPolarity
      reason?: string
      tags?: readonly string[]
    },
  ) => adapterState.applyHitlChunkAnnotation(store, input),
  mergeAnnotationTagAliases: (store: ChunkAnnotationStore, mapping: Record<string, string>) =>
    adapterState.mergeAnnotationTagAliases(store, mapping),
}))

vi.mock("react-i18next", () => {
  const t = (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}:${JSON.stringify(opts)}` : key
  const shared = { t }
  return {
    initReactI18next: { type: "3rdParty", init: () => {} },
    useTranslation: () => shared,
  }
})

import {
  SearchHitlAliasToolbar,
  SearchHitlControls,
  computeSearchResultChunkId,
  useChunkAnnotationHitl,
} from "./search-hitl-controls"

function emptyStore(): ChunkAnnotationStore {
  return { version: 1, annotations: [], lastUpdated: "2026-12-08T00:00:00.000Z" }
}

beforeEach(() => {
  vi.clearAllMocks()
  adapterState.loadChunkAnnotations.mockResolvedValue(emptyStore())
  adapterState.saveChunkAnnotations.mockResolvedValue(undefined)
  adapterState.applyHitlChunkAnnotation.mockImplementation((store) => ({ ...store }))
  adapterState.mergeAnnotationTagAliases.mockImplementation((store) => ({ ...store }))
})

afterEach(() => cleanup())

describe("search-hitl-controls coverage", () => {
  it("falls back to path when snippet is whitespace in computeSearchResultChunkId", () => {
    const idFromBlank = computeSearchResultChunkId({ path: "wiki/ch1.md", snippet: "   \n\t " })
    const idFromPath = computeSearchResultChunkId({ path: "wiki/ch1.md", snippet: "wiki/ch1.md" })
    expect(idFromBlank).toBe(idFromPath)
  })

  it("handles null projectPath, whitespace alias guards, rejected loads (mounted & unmounted), and null-store fallback", async () => {
    const target = { path: "wiki/ch1.md", snippet: "rain" }
    const { result, rerender, unmount } = renderHook(
      ({ pp }: { pp: string | null }) => useChunkAnnotationHitl(pp),
      { initialProps: { pp: null as string | null } },
    )

    expect(result.current.getSummary(target)).toBeNull()
    await act(async () => {
      await result.current.annotateResult(target, "positive")
      await result.current.mergeTagAlias("old", "new")
    })
    expect(adapterState.saveChunkAnnotations).not.toHaveBeenCalled()

    // Whitespace alias/canonical early return (L164)
    rerender({ pp: "/proj-b" })
    await waitFor(() => expect(adapterState.loadChunkAnnotations).toHaveBeenCalledWith("/proj-b"))
    await act(async () => {
      await result.current.mergeTagAlias("   ", "canon")
      await result.current.mergeTagAlias("alias", "   ")
    })
    expect(adapterState.mergeAnnotationTagAliases).not.toHaveBeenCalled()

    // loadChunkAnnotations rejects while mounted (L78#0), then annotate/merge with store===null reloads via loadChunkAnnotations (L142, L143, L176, L177)
    adapterState.loadChunkAnnotations.mockRejectedValueOnce(new Error("read fail"))
    rerender({ pp: "/proj-c" })
    await waitFor(() => expect(result.current.store).toBeNull())

    adapterState.loadChunkAnnotations.mockResolvedValueOnce(emptyStore())
    await act(async () => {
      await result.current.annotateResult(target, "positive", { reason: "good", tags: ["k"] })
    })
    expect(adapterState.loadChunkAnnotations).toHaveBeenCalledWith("/proj-c")
    expect(adapterState.saveChunkAnnotations).toHaveBeenCalledTimes(1)

    adapterState.loadChunkAnnotations.mockRejectedValueOnce(new Error("fail-d"))
    rerender({ pp: "/proj-d" })
    await waitFor(() => expect(result.current.store).toBeNull())

    adapterState.loadChunkAnnotations.mockResolvedValueOnce(emptyStore())
    await act(async () => {
      await result.current.mergeTagAlias("a2", "c2")
    })
    expect(adapterState.mergeAnnotationTagAliases).toHaveBeenCalledWith(expect.any(Object), { a2: "c2" })
    expect(result.current.statusMessage).toBe("novel.search.hitl.aliasMergeSuccess")

    // Rejection after unmount hits !cancelled === false branch
    let rejectPending: ((err: unknown) => void) | undefined
    adapterState.loadChunkAnnotations.mockImplementationOnce(
      () => new Promise((_, rej) => { rejectPending = rej }),
    )
    rerender({ pp: "/proj-e" })
    await waitFor(() => expect(rejectPending).toBeDefined())
    unmount()
    await act(async () => {
      rejectPending?.(new Error("late fail"))
    })
  })

  it("summarizes synthetic history with reason/tags, zero-boost polarity (defined & null), and history timestamp ordering", async () => {
    const target = { path: "wiki/ch2.md", snippet: "zero-boost" }
    const chunkId = computeSearchResultChunkId(target)
    const targetNullPol = { path: "wiki/ch3.md", snippet: "null-polarity" }
    const chunkIdNull = computeSearchResultChunkId(targetNullPol)

    adapterState.loadChunkAnnotations.mockResolvedValueOnce({
      version: 1,
      lastUpdated: "2026-12-08T00:00:00.000Z",
      annotations: [
        {
          chunkId,
          polarity: "positive",
          chapter: 2,
          weight: 1,
          reason: "core scene",
          tags: ["plot", "hook"],
          createdAt: "2026-12-08T03:00:00.000Z",
        },
        {
          chunkId,
          polarity: "negative",
          chapter: 2,
          weight: -1,
          createdAt: "2026-12-08T01:00:00.000Z",
          history: [
            { at: "2026-12-08T02:00:00.000Z", action: "tags_update" },
            { at: "2026-12-08T01:00:00.000Z", action: "create", polarity: "negative", weight: -1 },
            { at: "2026-12-08T02:00:00.000Z", action: "revise_reason", reason: "dup ts" },
          ],
        },
        {
          chunkId: chunkIdNull,
          polarity: "positive",
          chapter: 3,
          weight: 1,
          createdAt: "2026-12-08T01:00:00.000Z",
        },
        {
          chunkId: chunkIdNull,
          polarity: undefined as unknown as AnnotationPolarity,
          chapter: 3,
          weight: -1,
          createdAt: "2026-12-08T02:00:00.000Z",
        },
      ],
    })

    const { result } = renderHook(() => useChunkAnnotationHitl("/proj-sum"))
    await waitFor(() => expect(result.current.store).not.toBeNull())

    const summary = result.current.getSummary(target)
    expect(summary).not.toBeNull()
    expect(summary?.boost).toBe(0)
    expect(summary?.polarity).toBe("negative")
    expect(summary?.tags).toEqual(["plot", "hook"])
    expect(summary?.history.map((h) => h.at)).toEqual([
      "2026-12-08T01:00:00.000Z",
      "2026-12-08T02:00:00.000Z",
      "2026-12-08T02:00:00.000Z",
      "2026-12-08T03:00:00.000Z",
    ])
    expect(summary?.history[3]).toMatchObject({ reason: "core scene", tags: ["plot", "hook"] })

    const summaryNull = result.current.getSummary(targetNullPol)
    expect(summaryNull?.boost).toBe(0)
    expect(summaryNull?.polarity).toBeNull()
  })

  it("renders tag_alias_merge history action label and entry.note in SearchHitlControls and exercises alias toolbar", () => {
    const summary: ChunkAnnotationSummary = {
      chunkId: "c1",
      boost: 1,
      polarity: "positive",
      reason: "helpful",
      tags: ["canon"],
      history: [
        {
          at: "2026-12-08T01:00:00.000Z",
          action: "tag_alias_merge",
          polarity: "positive",
          note: "旧别名 -> canon",
        },
      ],
    }

    render(
      <SearchHitlControls
        target={{ path: "wiki/ch1.md", snippet: "text" }}
        summary={summary}
        onAnnotate={vi.fn()}
      />,
    )

    // SLIM-30: 默认折叠 +1/-1 工程标注条
    expect(screen.queryByRole("button", { name: "novel.search.hitl.upvote" })).toBeNull()
    fireEvent.click(screen.getByTestId("search-hitl-toggle"))
    fireEvent.click(screen.getByRole("button", { name: /historyToggle/ }))
    expect(screen.getByText("novel.search.hitl.actionAliasMerge")).toBeTruthy()
    expect(screen.getByText(/旧别名 -> canon/)).toBeTruthy()

    const onMergeAlias = vi.fn()
    render(<SearchHitlAliasToolbar statusMessage="ok" onMergeAlias={onMergeAlias} />)
    fireEvent.click(screen.getByRole("button", { name: "novel.search.hitl.aliasMergeToggle" }))
    fireEvent.change(screen.getByLabelText("novel.search.hitl.aliasFromPlaceholder"), {
      target: { value: "a" },
    })
    fireEvent.change(screen.getByLabelText("novel.search.hitl.aliasToPlaceholder"), {
      target: { value: "b" },
    })
    fireEvent.click(screen.getByRole("button", { name: "novel.search.hitl.aliasMergeAction" }))
    expect(onMergeAlias).toHaveBeenCalledWith("a", "b")
  })
})
