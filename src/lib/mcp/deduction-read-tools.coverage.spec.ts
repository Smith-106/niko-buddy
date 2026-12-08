import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"

const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn<(path: string, options?: { maxDepth?: number }) => Promise<FileNode[]>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: fsMocks.listDirectory,
    readFile: fsMocks.readFile,
  }
})

import {
  DEDUCTION_MAX_REL_PATH_CHARS,
  listSimulations,
  readSimulation,
} from "./deduction-read-tools"

describe("deduction-read-tools branch coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("validates parameter types, undefined params, and invalid projectPath variants", async () => {
    fsMocks.listDirectory.mockResolvedValueOnce([])
    const defList = await listSimulations("/proj", undefined)
    expect(defList.exists).toBe(true)
    expect(defList.items).toEqual([])
    expect(fsMocks.listDirectory).toHaveBeenCalledTimes(1)

    await expect(listSimulations("/proj", { category: 123 })).rejects.toThrow("'category' must be a string")
    await expect(listSimulations("/proj", { query: 456 })).rejects.toThrow("'query' must be a string")
    await expect(listSimulations("   ", {})).rejects.toThrow("projectPath must be a non-empty string")
    await expect(listSimulations("/proj\x01bad", {})).rejects.toThrow("control characters")
    await expect(listSimulations("//onlyserver", {})).rejects.toThrow("Invalid projectPath")
  })

  it("covers root-level/other categories, sparse tree nodes, dir without children, and non-missing list errors", async () => {
    const simRoot = "/proj/.niko-buddy/simulations"
    const nodes: FileNode[] = [
      undefined as unknown as FileNode,
      { name: "frameworks", path: `${simRoot}/frameworks`, is_dir: true },
      { name: "top.md", path: `${simRoot}/top.md`, is_dir: false, mtime_ms: 100 },
      { name: "misc", path: `${simRoot}/misc`, is_dir: true, children: [
        { name: "item.json", path: `${simRoot}/misc/item.json`, is_dir: false },
      ] },
    ]
    const listed = await listSimulations("/proj", {}, { listDirectory: async () => nodes })
    expect(listed.items.map((i) => `${i.relativePath}:${i.category}`)).toEqual([
      "misc/item.json:other",
      "top.md:other",
    ])

    await expect(
      listSimulations(
        "/proj",
        {},
        {
          listDirectory: async () => [],
          isSymlinkOrReparse: async (p) => p === simRoot,
        },
      ),
    ).rejects.toThrow("Symlink or reparse point is forbidden at simulation root")

    await expect(
      listSimulations(
        "/proj",
        {},
        {
          listDirectory: async () => {
            throw new Error("EACCES: permission denied")
          },
        },
      ),
    ).rejects.toThrow("EACCES")
  })

  it("covers readSimulation default readFile dep, path length limit, and symlink root/clean prefix checks", async () => {
    const tooLong = `${"a".repeat(DEDUCTION_MAX_REL_PATH_CHARS)}.md`
    await expect(readSimulation("/proj", { relativePath: tooLong })).rejects.toThrow(
      `at most ${DEDUCTION_MAX_REL_PATH_CHARS} characters`,
    )

    await expect(
      readSimulation(
        "/proj",
        { relativePath: "frameworks/ok.md" },
        {
          readFileText: async () => "content",
          isSymlinkOrReparse: async (p) => p.endsWith("/simulations"),
        },
      ),
    ).rejects.toThrow("Symlink or reparse point is forbidden at simulation root")

    fsMocks.readFile.mockResolvedValueOnce("# Top Root")
    const readDefault = await readSimulation(
      "/proj",
      { relativePath: "top.md" },
      { isSymlinkOrReparse: async () => false },
    )
    expect(readDefault.category).toBe("other")
    expect(readDefault.content).toBe("# Top Root")
    expect(fsMocks.readFile).toHaveBeenCalledTimes(1)
  })
})
