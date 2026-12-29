// @vitest-environment jsdom
/**
 * #170.1 [UI-observable] 集成测试：
 * 验证经由生产挂载路径 `ContentArea` 渲染真实 `CanonEditor` 时，
 * 自动从项目角色/实体注册表派生非空 `povAllowlist` 并透传给 `CanonEditor`，
 * 允许在校正模式下新增 `known_by` 视角条目，且切书时自动刷新白名单。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { ContentArea } from "./content-area"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listBindableNovelCharacters: vi.fn(),
  loadCharacterStates: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@/lib/novel/character", () => ({
  listBindableNovelCharacters: mocks.listBindableNovelCharacters,
  loadCharacterStates: mocks.loadCharacterStates,
}))

vi.mock("@/lib/novel/canon/canon-graph-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon/canon-graph-client")>()
  return {
    ...actual,
    getFactsKnownByPaged: vi.fn().mockResolvedValue({ facts: [], total: 0, maxRevision: 0 }),
    queryCanonEdges: vi.fn().mockResolvedValue([]),
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    getCanonRevision: vi.fn().mockResolvedValue(1),
  }
})

const SAMPLE_EDGE = {
  id: "e1",
  source_id: "ent:alice",
  target_id: "ent:secret",
  predicate: "KNOWS",
  edge_kind: "world_fact",
  valid_at: 1,
  invalid_at: null,
  known_by: ["陈远"],
  revealed_at: 1,
  confidence: 0.9,
  source_chapter: 1,
  digest: "abcdef0123456789",
}

describe("ContentArea -> CanonEditor povAllowlist (#170.1 UI-observable)", () => {
  beforeEach(() => {
    setupDomGlobals()
    mocks.invoke.mockReset()
    mocks.listBindableNovelCharacters.mockReset()
    mocks.loadCharacterStates.mockReset()

    mocks.invoke.mockImplementation(async (cmd: string, args?: { projectId?: string }) => {
      if (cmd === "canon_query_batch") {
        const edge =
          args?.projectId === "/books/beta"
            ? { ...SAMPLE_EDGE, known_by: ["苏白"] }
            : SAMPLE_EDGE
        return { max_revision: 1, results: [[edge]], totals: [1] }
      }
      if (cmd === "canon_supersede_edges") {
        return { ok: true, new_revision: 2 }
      }
      return null
    })

    mocks.listBindableNovelCharacters.mockImplementation(async (projectPath: string) =>
      projectPath === "/books/alpha" ? ["陈远", "林舟"] : ["苏白"],
    )
    mocks.loadCharacterStates.mockImplementation(async (projectPath: string) => ({
      characters: projectPath === "/books/alpha"
        ? [{ characterName: "沈青" }]
        : [{ characterName: "顾寒" }],
    }))

    useWikiStore.setState({
      activeView: "canonEditor",
      project: { id: "alpha", name: "Alpha", path: "/books/alpha" },
      dataVersion: 1,
    })
  })

  afterEach(() => {
    cleanup()
    useWikiStore.setState({ activeView: "wiki", project: null })
  })

  it("mounts CanonEditor via ContentArea with non-empty povAllowlist and enables adding known_by entries", async () => {
    render(<ContentArea />)

    const enterCorrectBtn = await screen.findByTestId("canon-enter-correct")
    await waitFor(() => {
      expect(mocks.listBindableNovelCharacters).toHaveBeenCalledWith("/books/alpha")
      expect(mocks.loadCharacterStates).toHaveBeenCalledWith("/books/alpha")
    })

    fireEvent.click(enterCorrectBtn)
    fireEvent.click(await screen.findByTestId("canon-select-e1"))
    const povInput = await screen.findByTestId("correction-pov-input")
    const addBtn = screen.getByTestId("correction-pov-add")

    // 加入来自角色注册表的合法 POV 角色（若 povAllowlist 为空会 fail-closed 拦截）
    fireEvent.change(povInput, { target: { value: "沈青" } })
    fireEvent.click(addBtn)

    await waitFor(() => {
      expect(screen.queryByTestId("correction-pov-error")).toBeNull()
      expect(screen.getByTestId("correction-pov-chip-沈青")).toBeTruthy()
    })

    // 未在白名单中的非法角色仍被 fail-closed 拦截
    fireEvent.change(povInput, { target: { value: "未知路人" } })
    fireEvent.click(addBtn)
    expect(await screen.findByTestId("correction-pov-error")).toBeTruthy()
  })

  it("refreshes povAllowlist when switching active project", async () => {
    render(<ContentArea />)
    await waitFor(() => {
      expect(mocks.listBindableNovelCharacters).toHaveBeenCalledWith("/books/alpha")
    })

    act(() => {
      useWikiStore.setState({
        project: { id: "beta", name: "Beta", path: "/books/beta" },
      })
    })

    await waitFor(() => {
      expect(mocks.listBindableNovelCharacters).toHaveBeenCalledWith("/books/beta")
      expect(mocks.loadCharacterStates).toHaveBeenCalledWith("/books/beta")
    })

    const enterCorrectBtn = await screen.findByTestId("canon-enter-correct")
    fireEvent.click(enterCorrectBtn)
    fireEvent.click(await screen.findByTestId("canon-select-e1"))
    const povInput = await screen.findByTestId("correction-pov-input")
    const addBtn = screen.getByTestId("correction-pov-add")

    // 新书角色「顾寒」放行，旧书角色「沈青」被拒绝
    fireEvent.change(povInput, { target: { value: "顾寒" } })
    fireEvent.click(addBtn)
    await waitFor(() => {
      expect(screen.queryByTestId("correction-pov-error")).toBeNull()
      expect(screen.getByTestId("correction-pov-chip-顾寒")).toBeTruthy()
    })

    fireEvent.change(povInput, { target: { value: "沈青" } })
    fireEvent.click(addBtn)
    expect(await screen.findByTestId("correction-pov-error")).toBeTruthy()
  })
})
