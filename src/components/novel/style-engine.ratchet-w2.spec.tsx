// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { BookStyleProfile } from "@/lib/novel/character"
import type { StyleExemplar } from "@/lib/novel/de-ai"
import type { WritingStylePreset } from "@/lib/novel/skills"

expect.extend(jestDomMatchers)

const styleMocks = vi.hoisted(() => ({
  loadWritingStyleStore: vi.fn(),
  createWritingStylePreset: vi.fn(),
  updateWritingStylePreset: vi.fn(),
  duplicateWritingStylePreset: vi.fn(),
  deleteWritingStylePreset: vi.fn(),
  setEnabledWritingStyle: vi.fn(),
  loadStyleExemplars: vi.fn(),
  markStyleExemplar: vi.fn(),
  updateStyleExemplar: vi.fn(),
  deleteStyleExemplar: vi.fn(),
}))

vi.mock("@/lib/novel/de-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai")>()
  return {
    ...actual,
    loadStyleExemplars: (...args: unknown[]) => styleMocks.loadStyleExemplars(...args),
    markStyleExemplar: (...args: unknown[]) => styleMocks.markStyleExemplar(...args),
    updateStyleExemplar: (...args: unknown[]) => styleMocks.updateStyleExemplar(...args),
    deleteStyleExemplar: (...args: unknown[]) => styleMocks.deleteStyleExemplar(...args),
  }
})
vi.mock("@/lib/novel/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills")>()
  return {
    ...actual,
    loadWritingStyleStore: (...args: unknown[]) => styleMocks.loadWritingStyleStore(...args),
    createWritingStylePreset: (...args: unknown[]) => styleMocks.createWritingStylePreset(...args),
    updateWritingStylePreset: (...args: unknown[]) => styleMocks.updateWritingStylePreset(...args),
    duplicateWritingStylePreset: (...args: unknown[]) =>
      styleMocks.duplicateWritingStylePreset(...args),
    deleteWritingStylePreset: (...args: unknown[]) => styleMocks.deleteWritingStylePreset(...args),
    setEnabledWritingStyle: (...args: unknown[]) => styleMocks.setEnabledWritingStyle(...args),
  }
})

vi.mock("./style-engine-radar-card", () => ({
  StyleEngineRadarCard: () => <div data-testid="mock-radar" />,
}))

import { StyleEngineView } from "./style-engine-view"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeProfile(): BookStyleProfile {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    sampledChapterIds: ["ch1"],
    narrativeDensity: "高",
    descriptionWeight: "中",
    emotionRendering: "白描",
    sentenceStyle: "短句",
    rhetoricDensity: "低",
    transitionStyle: "硬切",
    narrativeVoice: "第三人称",
    dialogueStyle: "短促",
    thematicHabits: "留白",
    constitution: "宪法",
    samples: ["样本"],
  }
}

function makePreset(id: string, name: string): WritingStylePreset {
  return {
    id,
    name,
    sourceBook: "源书",
    profile: makeProfile(),
    createdAt: 1,
    updatedAt: 2,
  }
}

function makeExemplar(id: string): StyleExemplar {
  return {
    exemplarId: id,
    chapterId: "ch01",
    markType: "style",
    text: "范例正文",
    note: "批注",
    createdAt: "2026-01-01T00:00:00.000Z",
  }
}

describe("StyleEngineView stale-mutation guard coverage (ratchet w2)", () => {
  const preset = makePreset("p1", "冷硬文风")
  const exemplar = makeExemplar("ex1")

  beforeEach(() => {
    setupDomGlobals({ scrollTo: true })
    vi.clearAllMocks()
    styleMocks.loadWritingStyleStore.mockResolvedValue({
      version: 1,
      enabledStyleId: "p1",
      styles: [preset],
    })
    styleMocks.loadStyleExemplars.mockResolvedValue([exemplar])
  })

  afterEach(() => {
    cleanup()
  })

  it("ignores stale rejection in runMutation catch after unmount (L129)", async () => {
    const def = deferred<unknown>()
    styleMocks.deleteWritingStylePreset.mockReturnValueOnce(def.promise)
    const { unmount } = render(<StyleEngineView projectPath="C:/proj-1" />)
    const delBtn = await screen.findByTestId("preset-delete-btn")
    fireEvent.click(delBtn)
    unmount()
    await act(async () => {
      def.reject(new Error("late failure"))
      await Promise.resolve()
    })
    expect(styleMocks.deleteWritingStylePreset).toHaveBeenCalledTimes(1)
  })

  it("covers stale isCurrent guards across preset update, create, duplicate, and delete (L165, L174, L176, L186, L188, L198)", async () => {
    // 1. updateWritingStylePreset stale (L165)
    {
      const def = deferred<WritingStylePreset>()
      styleMocks.updateWritingStylePreset.mockReturnValueOnce(def.promise)
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-u" />)
      fireEvent.click(await screen.findByTestId("preset-edit-btn"))
      fireEvent.click(screen.getByTestId("preset-save-btn"))
      unmount()
      await act(async () => {
        def.resolve(preset)
        await Promise.resolve()
      })
      expect(styleMocks.updateWritingStylePreset).toHaveBeenCalledTimes(1)
    }

    // 2. createWritingStylePreset stale after create (L174)
    {
      const def = deferred<WritingStylePreset>()
      styleMocks.createWritingStylePreset.mockReturnValueOnce(def.promise)
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-c1" />)
      fireEvent.click(await screen.findByTestId("preset-new-btn"))
      fireEvent.change(screen.getByTestId("preset-input-name"), { target: { value: "新风格" } })
      fireEvent.click(screen.getByTestId("preset-save-btn"))
      unmount()
      await act(async () => {
        def.resolve(makePreset("p2", "新风格"))
        await Promise.resolve()
      })
      expect(styleMocks.createWritingStylePreset).toHaveBeenCalledTimes(1)
    }

    // 3. createWritingStylePreset stale after reload loadWritingStyleStore (L176)
    {
      const reloadDef = deferred<{ version: number; enabledStyleId: string | null; styles: WritingStylePreset[] }>()
      styleMocks.loadWritingStyleStore
        .mockResolvedValueOnce({ version: 1, enabledStyleId: "p1", styles: [preset] })
        .mockReturnValueOnce(reloadDef.promise)
      styleMocks.createWritingStylePreset.mockResolvedValueOnce(makePreset("p3", "新风格2"))
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-c2" />)
      fireEvent.click(await screen.findByTestId("preset-new-btn"))
      fireEvent.change(screen.getByTestId("preset-input-name"), { target: { value: "新风格2" } })
      fireEvent.click(screen.getByTestId("preset-save-btn"))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      unmount()
      await act(async () => {
        reloadDef.resolve({ version: 1, enabledStyleId: "p1", styles: [preset] })
        await Promise.resolve()
      })
    }

    // 4. duplicateWritingStylePreset stale after duplicate (L186)
    {
      const def = deferred<WritingStylePreset>()
      styleMocks.duplicateWritingStylePreset.mockReturnValueOnce(def.promise)
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-d1" />)
      fireEvent.click(await screen.findByTestId("preset-duplicate-btn"))
      unmount()
      await act(async () => {
        def.resolve(makePreset("p-dup", "副本"))
        await Promise.resolve()
      })
      expect(styleMocks.duplicateWritingStylePreset).toHaveBeenCalledTimes(1)
    }

    // 5. duplicateWritingStylePreset stale after reload (L188)
    {
      const reloadDef = deferred<{ version: number; enabledStyleId: string | null; styles: WritingStylePreset[] }>()
      styleMocks.loadWritingStyleStore
        .mockResolvedValueOnce({ version: 1, enabledStyleId: "p1", styles: [preset] })
        .mockReturnValueOnce(reloadDef.promise)
      styleMocks.duplicateWritingStylePreset.mockResolvedValueOnce(makePreset("p-dup2", "副本2"))
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-d2" />)
      fireEvent.click(await screen.findByTestId("preset-duplicate-btn"))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      unmount()
      await act(async () => {
        reloadDef.resolve({ version: 1, enabledStyleId: "p1", styles: [preset] })
        await Promise.resolve()
      })
    }

    // 6. deleteWritingStylePreset stale after delete (L198)
    {
      const def = deferred<{ version: number; enabledStyleId: string | null; styles: WritingStylePreset[] }>()
      styleMocks.deleteWritingStylePreset.mockReturnValueOnce(def.promise)
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-del" />)
      fireEvent.click(await screen.findByTestId("preset-delete-btn"))
      unmount()
      await act(async () => {
        def.resolve({ version: 1, enabledStyleId: null, styles: [] })
        await Promise.resolve()
      })
      expect(styleMocks.deleteWritingStylePreset).toHaveBeenCalledTimes(1)
    }
  })

  it("covers stale isCurrent guards across exemplar update, create, and delete (L223, L225, L236, L238, L247, L249)", async () => {
    // 1. updateStyleExemplar stale after update (L223)
    {
      const def = deferred<unknown>()
      styleMocks.updateStyleExemplar.mockReturnValueOnce(def.promise)
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-ex1" />)
      fireEvent.click(screen.getByTestId("tab-exemplars"))
      fireEvent.click(await screen.findByTestId("exemplar-edit-ex1"))
      fireEvent.click(screen.getByTestId("exemplar-save-btn"))
      unmount()
      await act(async () => {
        def.resolve(exemplar)
        await Promise.resolve()
      })
      expect(styleMocks.updateStyleExemplar).toHaveBeenCalledTimes(1)
    }

    // 2. updateStyleExemplar stale after reload (L225)
    {
      const reloadDef = deferred<StyleExemplar[]>()
      styleMocks.loadStyleExemplars
        .mockResolvedValueOnce([exemplar])
        .mockReturnValueOnce(reloadDef.promise)
      styleMocks.updateStyleExemplar.mockResolvedValueOnce(exemplar)
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-ex2" />)
      fireEvent.click(screen.getByTestId("tab-exemplars"))
      fireEvent.click(await screen.findByTestId("exemplar-edit-ex1"))
      fireEvent.click(screen.getByTestId("exemplar-save-btn"))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      unmount()
      await act(async () => {
        reloadDef.resolve([exemplar])
        await Promise.resolve()
      })
    }

    // 3. markStyleExemplar stale after create (L236)
    {
      const def = deferred<unknown>()
      styleMocks.markStyleExemplar.mockReturnValueOnce(def.promise)
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-ex3" />)
      fireEvent.click(screen.getByTestId("tab-exemplars"))
      await screen.findByTestId("exemplar-list")
      fireEvent.click(screen.getByTestId("exemplar-new-btn"))
      fireEvent.change(screen.getByTestId("exemplar-input-text"), { target: { value: "新范例" } })
      fireEvent.click(screen.getByTestId("exemplar-save-btn"))
      unmount()
      await act(async () => {
        def.resolve(exemplar)
        await Promise.resolve()
      })
      expect(styleMocks.markStyleExemplar).toHaveBeenCalledTimes(1)
    }

    // 4. markStyleExemplar stale after reload (L238)
    {
      const reloadDef = deferred<StyleExemplar[]>()
      styleMocks.loadStyleExemplars
        .mockResolvedValueOnce([exemplar])
        .mockReturnValueOnce(reloadDef.promise)
      styleMocks.markStyleExemplar.mockResolvedValueOnce(exemplar)
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-ex4" />)
      fireEvent.click(screen.getByTestId("tab-exemplars"))
      await screen.findByTestId("exemplar-list")
      fireEvent.click(screen.getByTestId("exemplar-new-btn"))
      fireEvent.change(screen.getByTestId("exemplar-input-text"), { target: { value: "新范例2" } })
      fireEvent.click(screen.getByTestId("exemplar-save-btn"))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      unmount()
      await act(async () => {
        reloadDef.resolve([exemplar])
        await Promise.resolve()
      })
    }

    // 5. deleteStyleExemplar stale after delete (L247)
    {
      const def = deferred<unknown>()
      styleMocks.deleteStyleExemplar.mockReturnValueOnce(def.promise)
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-ex5" />)
      fireEvent.click(screen.getByTestId("tab-exemplars"))
      fireEvent.click(await screen.findByTestId("exemplar-delete-ex1"))
      unmount()
      await act(async () => {
        def.resolve(undefined)
        await Promise.resolve()
      })
      expect(styleMocks.deleteStyleExemplar).toHaveBeenCalledTimes(1)
    }

    // 6. deleteStyleExemplar stale after reload (L249)
    {
      const reloadDef = deferred<StyleExemplar[]>()
      styleMocks.loadStyleExemplars
        .mockResolvedValueOnce([exemplar])
        .mockReturnValueOnce(reloadDef.promise)
      styleMocks.deleteStyleExemplar.mockResolvedValueOnce(undefined)
      const { unmount } = render(<StyleEngineView projectPath="C:/proj-ex6" />)
      fireEvent.click(screen.getByTestId("tab-exemplars"))
      fireEvent.click(await screen.findByTestId("exemplar-delete-ex1"))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      unmount()
      await act(async () => {
        reloadDef.resolve([])
        await Promise.resolve()
      })
    }
  })
})
