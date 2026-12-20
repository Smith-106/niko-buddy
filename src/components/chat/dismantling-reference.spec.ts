import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { loadEnabledDismantlingDirective } from "./chat-panel-widgets"

const root = resolve(__dirname, "../../..")

const fsState = vi.hoisted(() => ({
  files: new Map<string, string>(),
  rejectLoad: false,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: async (path: string) => fsState.files.has(path),
    readFile: async (path: string) => {
      const content = fsState.files.get(path)
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    },
  }
})

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadDismantlingLibrary: async (projectPath: string) => {
      if (fsState.rejectLoad) {
        throw new Error("read dismantling failed")
      }
      return actual.loadDismantlingLibrary(projectPath)
    },
  }
})

describe("chat dismantling reference", () => {
  beforeEach(() => {
    fsState.files.clear()
    fsState.rejectLoad = false
  })

  it("loads enabled dismantling structure memory bounded by max chars and returns empty on blank path or errors", async () => {
    expect(await loadEnabledDismantlingDirective("   ")).toBe("")

    fsState.files.set(
      "/mock/book/.niko-buddy/dismantling/library.json",
      JSON.stringify({
        version: 1,
        selectedProjectId: "p1",
        projects: [
          {
            id: "p1",
            title: "标杆作品",
            createdAt: 1,
            updatedAt: 1,
            chapters: [],
            analyses: [],
            structureMemory: ["开篇三章冲突拉满", "悬念".repeat(1500)],
            useInChat: true,
          },
          {
            id: "p2",
            title: "未启用作品",
            createdAt: 1,
            updatedAt: 1,
            chapters: [],
            analyses: [],
            structureMemory: ["不应被注入"],
            useInChat: false,
          },
        ],
      }),
    )

    const directive = await loadEnabledDismantlingDirective("/mock/book")
    expect(directive).toContain("当前用户选择参考拆文作品：标杆作品")
    expect(directive).toContain("开篇三章冲突拉满")
    expect(directive).not.toContain("不应被注入")
    expect(directive.length).toBeLessThanOrEqual(2400)

    fsState.rejectLoad = true
    expect(await loadEnabledDismantlingDirective("/mock/book")).toBe("")
  })

  it("forwards dismantling directive via dismantlingStructureDirective in chat deep-chapter and continue-unfinished flows", () => {
    const deepChapterSource = readFileSync(resolve(root, "src/components/chat/chat-panel-deep-chapter.ts"), "utf8")
    const continueSource = readFileSync(resolve(root, "src/components/chat/chat-panel-continue-unfinished.ts"), "utf8")

    expect(deepChapterSource).toContain("dismantlingStructureDirective: dismantlingDirective")
    expect(deepChapterSource).not.toContain("dismantlingReferenceDirective:")
    expect(continueSource).toContain("dismantlingStructureDirective: dismantlingDirective")
    expect(continueSource).not.toContain("dismantlingReferenceDirective:")
  })
})
