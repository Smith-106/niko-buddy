// library-store.spec.ts
// 库存储模块测试（feature/book-analysis-reuse）
import { describe, it, expect, beforeEach, vi } from "vitest"

const memStore = new Map<string, string>()

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: vi.fn(async (path: string) => {
        if (!memStore.has(path)) throw new Error(`ENOENT: ${path}`)
        return memStore.get(path)!
      }),
      writeFile: vi.fn(async (path: string, content: string) => { memStore.set(path, content) }),
      writeFileAtomic: vi.fn(async (path: string, content: string) => { memStore.set(path, content) }),
      createDirectory: vi.fn(async () => undefined),
      listDirectory: vi.fn(async () => []),
    
  }
})

import { loadBookLibrary, upsertBookLibraryEntry, findBookLibraryEntry } from "./library-store"

beforeEach(() => { memStore.clear() })

describe("library-store", () => {
  it("loadBookLibrary: 文件不存在或损坏 → 返回空库", async () => {
    const lib = await loadBookLibrary("E:/Proj")
    expect(lib.entries).toEqual([])
  })
  it("loadBookLibrary: 版本不匹配/entries 非数组 → 返回空库", async () => {
    memStore.set("E:/Proj/book-analysis/library.json", JSON.stringify({ version: 99, entries: [] }))
    expect((await loadBookLibrary("E:/Proj")).entries).toEqual([])
    memStore.set("E:/Proj/book-analysis/library.json", JSON.stringify({ version: 1, entries: "not-array" }))
    expect((await loadBookLibrary("E:/Proj")).entries).toEqual([])
  })
  it("loadBookLibrary: readFile 抛 Error / 非 Error → 返回空库", async () => {
    const fs = await import("@/commands/fs")
    vi.mocked(fs.readFile).mockRejectedValueOnce(new Error("boom"))
    expect((await loadBookLibrary("E:/Proj")).entries).toEqual([])
    vi.mocked(fs.readFile).mockRejectedValueOnce("string-failure")
    expect((await loadBookLibrary("E:/Proj")).entries).toEqual([])
  })
  it("upsertBookLibraryEntry: 新增", async () => {
    await upsertBookLibraryEntry("E:/Proj", {
      bookId: "book-1", sourcePath: "E:/a.txt", contentHash: "abc",
      title: "A", totalChapters: 1, totalWords: 100,
      charactersCount: 0, skillsCount: 0, status: "completed",
      createdAt: 1, updatedAt: 1,
    })
    const lib = await loadBookLibrary("E:/Proj")
    expect(lib.entries).toHaveLength(1)
    expect(lib.entries[0].bookId).toBe("book-1")
  })
  it("upsertBookLibraryEntry: 同 bookId 覆盖", async () => {
    await upsertBookLibraryEntry("E:/Proj", {
      bookId: "book-1", sourcePath: "E:/a.txt", contentHash: "abc",
      title: "A", totalChapters: 1, totalWords: 100,
      charactersCount: 0, skillsCount: 0, status: "completed",
      createdAt: 1, updatedAt: 1,
    })
    await upsertBookLibraryEntry("E:/Proj", {
      bookId: "book-1", sourcePath: "E:/a.txt", contentHash: "abc",
      title: "A (改)", totalChapters: 2, totalWords: 200,
      charactersCount: 0, skillsCount: 0, status: "completed",
      createdAt: 1, updatedAt: 2,
    })
    const lib = await loadBookLibrary("E:/Proj")
    expect(lib.entries).toHaveLength(1)
    expect(lib.entries[0].title).toBe("A (改)")
    expect(lib.entries[0].totalChapters).toBe(2)
  })
  it("findBookLibraryEntry: 按 sourcePath 命中", async () => {
    await upsertBookLibraryEntry("E:/Proj", {
      bookId: "book-1", sourcePath: "E:/a.txt", contentHash: "abc",
      title: "A", totalChapters: 1, totalWords: 100,
      charactersCount: 0, skillsCount: 0, status: "completed",
      createdAt: 1, updatedAt: 1,
    })
    const found = await findBookLibraryEntry("E:/Proj", "E:/a.txt", "abc")
    expect(found?.bookId).toBe("book-1")
  })
  it("findBookLibraryEntry: hash 不一致返回 undefined", async () => {
    await upsertBookLibraryEntry("E:/Proj", {
      bookId: "book-1", sourcePath: "E:/a.txt", contentHash: "abc",
      title: "A", totalChapters: 1, totalWords: 100,
      charactersCount: 0, skillsCount: 0, status: "completed",
      createdAt: 1, updatedAt: 1,
    })
    const found = await findBookLibraryEntry("E:/Proj", "E:/a.txt", "different")
    expect(found).toBeUndefined()
  })
  it("DEF-W2-053: saveBookLibrary 走 writeFileAtomic，且 upsertBookLibraryEntry 在损坏/版本不符/非 ENOENT 时 fail-closed 不覆写", async () => {
    const fs = await import("@/commands/fs")
    vi.mocked(fs.writeFileAtomic).mockClear()
    vi.mocked(fs.writeFile).mockClear()

    const entry = {
      bookId: "book-1", sourcePath: "E:/a.txt", contentHash: "abc",
      title: "A", totalChapters: 1, totalWords: 100,
      charactersCount: 0, skillsCount: 0, status: "completed" as const,
      createdAt: 1, updatedAt: 1,
    }
    await upsertBookLibraryEntry("E:/Proj", entry)
    expect(fs.writeFileAtomic).toHaveBeenCalledTimes(1)
    expect(fs.writeFile).not.toHaveBeenCalled()

    const path = "E:/Proj/book-analysis/library.json"
    vi.mocked(fs.writeFileAtomic).mockClear()

    memStore.set(path, "{corrupt-json")
    await expect(upsertBookLibraryEntry("E:/Proj", entry)).rejects.toThrow(/JSON 损坏/)
    expect(fs.writeFileAtomic).not.toHaveBeenCalled()
    expect(memStore.get(path)).toBe("{corrupt-json")

    memStore.set(path, JSON.stringify({ version: 99, entries: [] }))
    await expect(upsertBookLibraryEntry("E:/Proj", entry)).rejects.toThrow(/版本不匹配或结构无效/)
    expect(fs.writeFileAtomic).not.toHaveBeenCalled()

    vi.mocked(fs.readFile).mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await expect(upsertBookLibraryEntry("E:/Proj", entry)).rejects.toThrow("EACCES")
    expect(fs.writeFileAtomic).not.toHaveBeenCalled()
  })
})
