// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { render, screen } from "@/test-helpers/component-test-utils"
import type { FileNode } from "@/types/wiki"
import { createStoryBranch, type StoryBranchFsDeps } from "@/lib/novel/branches"
import { StoryBranchPanel } from "./story-branch-panel"

const mockClearPriorChapterInvariantCache = vi.fn()
vi.mock("@/lib/mcp/mechanical-gate-helpers", () => ({
  clearPriorChapterInvariantCache: (...args: unknown[]) => mockClearPriorChapterInvariantCache(...args),
}))

afterEach(() => {
  cleanup()
  mockClearPriorChapterInvariantCache.mockClear()
})

interface MemoryFs {
  files: Map<string, string>
  dirs: Set<string>
  deps: StoryBranchFsDeps
}

function createMemoryFs(initial: Record<string, string>): MemoryFs {
  const files = new Map<string, string>()
  const dirs = new Set<string>()
  const registerParents = (p: string) => {
    const parts = p.split("/")
    for (let i = 1; i < parts.length; i += 1) {
      const d = parts.slice(0, i).join("/")
      if (d) dirs.add(d)
    }
  }
  for (const [k, v] of Object.entries(initial)) {
    const norm = k.replace(/\\/g, "/")
    files.set(norm, v)
    registerParents(norm)
  }

  const deps: StoryBranchFsDeps = {
    async readFile(path: string) {
      const norm = path.replace(/\\/g, "/")
      const val = files.get(norm)
      if (val === undefined) throw new Error(`ENOENT: ${norm}`)
      return val
    },
    async writeFileAtomic(path: string, contents: string) {
      const norm = path.replace(/\\/g, "/")
      files.set(norm, contents)
      registerParents(norm)
    },
    async fileExists(path: string) {
      const norm = path.replace(/\\/g, "/")
      return files.has(norm) || dirs.has(norm)
    },
    async createDirectory(path: string) {
      const norm = path.replace(/\\/g, "/")
      dirs.add(norm)
      registerParents(`${norm}/x`)
    },
    async listDirectory(path: string): Promise<FileNode[]> {
      const norm = path.replace(/\\/g, "/").replace(/\/+$/, "")
      const prefix = `${norm}/`
      const children = new Map<string, boolean>()
      for (const dir of dirs) {
        if (!dir.startsWith(prefix)) continue
        const first = dir.slice(prefix.length).split("/")[0]
        if (first) children.set(first, true)
      }
      for (const file of files.keys()) {
        if (!file.startsWith(prefix)) continue
        const parts = file.slice(prefix.length).split("/")
        if (parts.length === 1 && parts[0]) children.set(parts[0], false)
        else if (parts[0]) children.set(parts[0], true)
      }
      return [...children.entries()].map(([name, is_dir]) => ({
        name,
        path: `${norm}/${name}`,
        is_dir,
      }))
    },
  }

  return { files, dirs, deps }
}

const PROJECT_PATH = "/workspace/novel-demo"
const CHAPTER_REL = "QM/chapters/chapter-002.md"
const CHAPTER_ABS = `${PROJECT_PATH}/${CHAPTER_REL}`
const STATUS_ABS = `${PROJECT_PATH}/.novel/status.json`
const BASE_PROSE = "# Chapter 2\n\nThe rain fell quietly over the courtyard."

describe("StoryBranchPanel (#132.1)", () => {
  it("creates isolated branches via UI and displays deterministic A/B PK metrics", async () => {
    const user = userEvent.setup()
    const mem = createMemoryFs({
      [CHAPTER_ABS]: BASE_PROSE,
      [STATUS_ABS]: JSON.stringify({ chapter: 2 }),
    })

    render(
      <StoryBranchPanel
        projectPath={PROJECT_PATH}
        defaultSourceChapterPath={CHAPTER_REL}
        deps={mem.deps}
      />,
    )

    expect(await screen.findByTestId("story-branch-empty")).toBeInTheDocument()

    await user.type(screen.getByTestId("story-branch-name-input"), "Branch Quiet")
    await user.type(
      screen.getByTestId("story-branch-content-input"),
      "He waited in silence, helpless and suppressed under the rain.",
    )
    await user.click(screen.getByTestId("story-branch-create-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("story-branch-notice")).toBeInTheDocument()
    })

    await user.type(screen.getByTestId("story-branch-name-input"), "Branch Climax")
    await user.type(
      screen.getByTestId("story-branch-content-input"),
      "Ambush! Blades clashed in a sudden breakthrough duel and victory was secured!",
    )
    await user.click(screen.getByTestId("story-branch-create-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("story-branch-pk-section")).toBeInTheDocument()
    })

    expect(screen.getByTestId("story-branch-pk-left")).toBeInTheDocument()
    expect(screen.getByTestId("story-branch-pk-right")).toBeInTheDocument()
    expect(screen.getByTestId("story-branch-pk-summary")).toBeInTheDocument()
    // Formal chapter and status.json remain untouched during creation and PK
    expect(mem.files.get(CHAPTER_ABS)).toBe(BASE_PROSE)
    expect(mem.files.get(STATUS_ABS)).toBe(JSON.stringify({ chapter: 2 }))
  })

  it("blocks promote until explicit Diff confirmation is checked, then promotes with CAS verification", async () => {
    const user = userEvent.setup()
    const onPromoted = vi.fn()
    const mem = createMemoryFs({
      [CHAPTER_ABS]: BASE_PROSE,
      [STATUS_ABS]: JSON.stringify({ chapter: 2 }),
    })

    const promotedProse = `${BASE_PROSE}\n\nA sudden duel broke the silence and victory was claimed!`
    await createStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: "route-alpha",
      name: "Route Alpha",
      sourceChapterPath: CHAPTER_REL,
      branchContent: promotedProse,
      deps: mem.deps,
    })

    render(
      <StoryBranchPanel
        projectPath={PROJECT_PATH}
        defaultSourceChapterPath={CHAPTER_REL}
        onPromoted={onPromoted}
        deps={mem.deps}
      />,
    )

    const previewBtn = await screen.findByTestId("story-branch-preview-promote-route-alpha")
    await user.click(previewBtn)

    expect(await screen.findByTestId("story-branch-promote-dialog")).toBeInTheDocument()
    expect(screen.getByTestId("story-branch-diff-viewer")).toHaveTextContent(
      "A sudden duel broke the silence and victory was claimed!",
    )

    const confirmBtn = screen.getByTestId("story-branch-confirm-promote-btn")
    expect(confirmBtn).toBeDisabled()
    expect(mem.files.get(CHAPTER_ABS)).toBe(BASE_PROSE)

    await user.click(screen.getByTestId("story-branch-confirm-checkbox"))
    expect(confirmBtn).toBeEnabled()

    await user.click(confirmBtn)

    await waitFor(() => {
      expect(onPromoted).toHaveBeenCalledTimes(1)
    })
    expect(mockClearPriorChapterInvariantCache).toHaveBeenCalledWith(PROJECT_PATH)
    expect(mem.files.get(CHAPTER_ABS)).toBe(promotedProse)
    expect(mem.files.get(STATUS_ABS)).toBe(JSON.stringify({ chapter: 2 }))
    expect(screen.getByTestId("story-branch-status-route-alpha")).toHaveTextContent(/promoted/i)
  })

  it("blocks promote when formal chapter diverges on disk (CAS mismatch) and supports non-destructive archive", async () => {
    const user = userEvent.setup()
    const mem = createMemoryFs({
      [CHAPTER_ABS]: BASE_PROSE,
    })

    await createStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: "route-stale",
      name: "Route Stale",
      sourceChapterPath: CHAPTER_REL,
      branchContent: `${BASE_PROSE}\n\nBranch twist line.`,
      deps: mem.deps,
    })

    // Simulate external formal chapter change after branch fork
    const modifiedFormal = `${BASE_PROSE}\n\nExternal manual edit.`
    mem.files.set(CHAPTER_ABS, modifiedFormal)

    render(
      <StoryBranchPanel
        projectPath={PROJECT_PATH}
        defaultSourceChapterPath={CHAPTER_REL}
        deps={mem.deps}
      />,
    )

    await user.click(await screen.findByTestId("story-branch-preview-promote-route-stale"))
    expect(await screen.findByTestId("story-branch-promote-dialog")).toBeInTheDocument()
    expect(screen.getByTestId("story-branch-cas-status")).toHaveTextContent(
      /CAS\s*(冲突|Mismatch)/i,
    )
    expect(screen.getByTestId("story-branch-confirm-checkbox")).toBeDisabled()
    expect(screen.getByTestId("story-branch-confirm-promote-btn")).toBeDisabled()
    expect(mem.files.get(CHAPTER_ABS)).toBe(modifiedFormal)

    // Archive marks status archived without deleting files
    await user.click(screen.getByTestId("story-branch-archive-route-stale"))
    await waitFor(() => {
      expect(screen.getByTestId("story-branch-empty")).toBeInTheDocument()
    })
    expect(mem.files.has(`${PROJECT_PATH}/.novel/branches/route-stale/meta.json`)).toBe(true)
    expect(mem.files.has(`${PROJECT_PATH}/.novel/branches/route-stale/chapter.md`)).toBe(true)

    await user.click(screen.getByTestId("story-branch-show-archived-toggle"))
    expect(await screen.findByTestId("story-branch-status-route-stale")).toHaveTextContent(
      /archived|已归档/i,
    )
  })

  it("routes confirmPromote through runWithWriteGate and resets preview/sourcePath on projectPath change", async () => {
    const user = userEvent.setup()
    const formalText = "# 第二章\n\n正式章节原始正文。"
    const mem = createMemoryFs({ [CHAPTER_ABS]: formalText })

    await createStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: "route-gate",
      name: "Route Gate",
      sourceChapterPath: CHAPTER_REL,
      branchContent: "新的分支高潮剧情！",
      deps: mem.deps,
    })

    const runWithWriteGate = vi.fn(async () => ({
      ok: false as const,
      code: "cas_mismatch" as const,
      branchId: "route-gate",
      targetChapterPath: CHAPTER_REL,
      reason: "Blocked by editor unsaved changes",
    }))

    const { rerender } = render(
      <StoryBranchPanel
        projectPath={PROJECT_PATH}
        defaultSourceChapterPath={CHAPTER_REL}
        runWithWriteGate={runWithWriteGate}
        deps={mem.deps}
      />,
    )

    await user.click(await screen.findByTestId("story-branch-preview-promote-route-gate"))
    await screen.findByTestId("story-branch-promote-dialog")
    await user.click(screen.getByTestId("story-branch-confirm-checkbox"))
    await user.click(screen.getByTestId("story-branch-confirm-promote-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("story-branch-error").textContent).toContain(
        "Blocked by editor unsaved changes",
      )
    })
    expect(runWithWriteGate).toHaveBeenCalledWith(CHAPTER_REL, expect.any(Function))
    // 门禁拦截后，正式章正文保持原样未写盘
    expect(mem.files.get(CHAPTER_ABS)).toBe(formalText)

    // 切换项目与默认源章节时，合流预览、错误提示、分支名、正文与源章节输入框必须完整重置
    rerender(
      <StoryBranchPanel
        projectPath="/mock/other-book"
        defaultSourceChapterPath="QM/chapters/ch-002.md"
        defaultBranchContent="新书第二章正文"
        runWithWriteGate={runWithWriteGate}
        deps={mem.deps}
      />,
    )
    expect(screen.queryByTestId("story-branch-promote-dialog")).toBeNull()
    expect(screen.queryByTestId("story-branch-error")).toBeNull()
    expect(
      (screen.getByTestId("story-branch-source-path-input") as HTMLInputElement).value,
    ).toBe("QM/chapters/ch-002.md")
    expect(
      (screen.getByTestId("story-branch-name-input") as HTMLInputElement).value,
    ).toBe("")
    expect(
      (screen.getByTestId("story-branch-content-input") as HTMLTextAreaElement).value,
    ).toBe("新书第二章正文")
  })

  it("#209-2: resets newName/newContent on chapter switch and recalculates chapterNumber when sourcePath is edited manually", async () => {
    const user = userEvent.setup()
    const ch2Path = "QM/chapters/chapter-002.md"
    const ch9Path = "QM/chapters/chapter-009.md"
    const mem = createMemoryFs({
      [`${PROJECT_PATH}/${ch2Path}`]: "# Chapter 2\n\nSecond chapter prose.",
      [`${PROJECT_PATH}/${ch9Path}`]: "# Chapter 9\n\nNinth chapter prose.",
    })

    const { rerender } = render(
      <StoryBranchPanel
        projectPath={PROJECT_PATH}
        defaultSourceChapterPath={ch2Path}
        defaultChapterNumber={2}
        defaultBranchContent="Old chapter 2 draft"
        deps={mem.deps}
      />,
    )

    await screen.findByTestId("story-branch-empty")
    await user.type(screen.getByTestId("story-branch-name-input"), "Stale Branch Name")
    await user.type(screen.getByTestId("story-branch-content-input"), " modified")

    // 切章后必须清空 newName 并刷新 newContent 为新章内容，避免串稿
    rerender(
      <StoryBranchPanel
        projectPath={PROJECT_PATH}
        defaultSourceChapterPath={ch9Path}
        defaultChapterNumber={9}
        defaultBranchContent="Fresh chapter 9 prose"
        deps={mem.deps}
      />,
    )
    expect((screen.getByTestId("story-branch-name-input") as HTMLInputElement).value).toBe("")
    expect((screen.getByTestId("story-branch-content-input") as HTMLTextAreaElement).value).toBe(
      "Fresh chapter 9 prose",
    )

    // 切回默认第 2 章但手动修改 sourcePath 指向第 9 章：章号必须重算为 9 而非残留 2
    rerender(
      <StoryBranchPanel
        projectPath={PROJECT_PATH}
        defaultSourceChapterPath={ch2Path}
        defaultChapterNumber={2}
        defaultBranchContent=""
        deps={mem.deps}
      />,
    )
    const sourceInput = screen.getByTestId("story-branch-source-path-input") as HTMLInputElement
    await user.clear(sourceInput)
    await user.type(sourceInput, ch9Path)
    await user.type(screen.getByTestId("story-branch-name-input"), "Manual Ch9 Route")
    await user.click(screen.getByTestId("story-branch-create-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("story-branch-notice")).toBeInTheDocument()
    })

    const metaEntry = [...mem.files.entries()].find(([p]) => p.endsWith("/meta.json"))
    expect(metaEntry).toBeDefined()
    const parsedMeta = JSON.parse(metaEntry![1]) as { chapterNumber: number; sourceChapterPath: string }
    expect(parsedMeta.sourceChapterPath).toBe(ch9Path)
    expect(parsedMeta.chapterNumber).toBe(9)
  })
})
