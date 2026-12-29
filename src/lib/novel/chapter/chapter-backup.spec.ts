import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import { backupChapterFile } from "./chapter-backup"

const fsMocks = vi.hoisted(() => ({
  createDirectory: vi.fn(async () => {}),
  writeFileAtomic: vi.fn(async () => {}),
  fileExists: vi.fn(async () => false),
  listDirectory: vi.fn(async (): Promise<FileNode[]> => []),
  deleteFile: vi.fn(async () => {}),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: fsMocks.createDirectory,
    writeFileAtomic: fsMocks.writeFileAtomic,
    fileExists: fsMocks.fileExists,
    listDirectory: fsMocks.listDirectory,
    deleteFile: fsMocks.deleteFile,
  }
})

describe("backupChapterFile", () => {
  beforeEach(() => {
    fsMocks.createDirectory.mockClear()
    fsMocks.writeFileAtomic.mockClear()
    fsMocks.fileExists.mockReset().mockResolvedValue(false)
    fsMocks.listDirectory.mockReset().mockResolvedValue([])
    fsMocks.deleteFile.mockClear()
  })

  it("writes backups atomically into .niko-buddy/chapter-backups with millisecond timestamp", async () => {
    const backupPath = await backupChapterFile({
      projectPath: "E:/Novel",
      chapterPath: "E:/Novel/wiki/chapters/第1章.md",
      chapterNumber: 1,
      content: "原始章节内容",
      now: new Date("2026-06-09T15:30:12.045Z"),
    })

    expect(fsMocks.createDirectory).toHaveBeenCalledWith("E:/Novel/.niko-buddy/chapter-backups")
    expect(backupPath).toBe("E:/Novel/.niko-buddy/chapter-backups/chapter-001-20260609-153012-045.md")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      "E:/Novel/.niko-buddy/chapter-backups/chapter-001-20260609-153012-045.md",
      "原始章节内容",
    )
  })

  it("appends collision suffix on same-millisecond overwrite and prunes oldest backups past retention cap (#201.16)", async () => {
    fsMocks.fileExists.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "chapter-001-20260609-153012-000-1.md", path: "E:/Novel/.niko-buddy/chapter-backups/chapter-001-20260609-153012-000-1.md", is_dir: false },
      { name: "chapter-001-20260609-153012-000.md", path: "E:/Novel/.niko-buddy/chapter-backups/chapter-001-20260609-153012-000.md", is_dir: false },
      { name: "chapter-001-20260609-153011-000.md", path: "E:/Novel/.niko-buddy/chapter-backups/chapter-001-20260609-153011-000.md", is_dir: false },
      { name: "chapter-001-20260609-153010-000.md", path: "E:/Novel/.niko-buddy/chapter-backups/chapter-001-20260609-153010-000.md", is_dir: false },
      { name: "chapter-002-20260609-153000-000.md", path: "E:/Novel/.niko-buddy/chapter-backups/chapter-002-20260609-153000-000.md", is_dir: false },
    ])

    const backupPath = await backupChapterFile({
      projectPath: "E:/Novel",
      chapterPath: "E:/Novel/wiki/chapters/第1章.md",
      chapterNumber: 1,
      content: "同毫秒第二份",
      now: new Date("2026-06-09T15:30:12.000Z"),
      maxBackupsPerChapter: 2,
    })

    expect(backupPath).toBe("E:/Novel/.niko-buddy/chapter-backups/chapter-001-20260609-153012-000-1.md")
    expect(fsMocks.deleteFile).toHaveBeenCalledTimes(2)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith("E:/Novel/.niko-buddy/chapter-backups/chapter-001-20260609-153011-000.md")
    expect(fsMocks.deleteFile).toHaveBeenCalledWith("E:/Novel/.niko-buddy/chapter-backups/chapter-001-20260609-153010-000.md")
  })

  it("surfaces write failures so callers can block overwrite", async () => {
    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))

    await expect(backupChapterFile({
      projectPath: "E:/Novel",
      chapterPath: "E:/Novel/wiki/chapters/第1章.md",
      chapterNumber: 1,
      content: "原始章节内容",
      now: new Date("2026-06-09T15:30:12.000Z"),
    })).rejects.toThrow("disk full")
  })

  it("uses chapter-unknown prefix when the chapter number is missing or non-positive", async () => {
    const backupPath = await backupChapterFile({
      projectPath: "E:/Novel",
      chapterPath: "E:/Novel/wiki/chapters/片段.md",
      chapterNumber: null,
      content: "内容",
      now: new Date("2026-06-09T15:30:12.000Z"),
    })
    expect(backupPath).toBe("E:/Novel/.niko-buddy/chapter-backups/chapter-unknown-20260609-153012-000.md")

    const zeroPath = await backupChapterFile({
      projectPath: "E:/Novel",
      chapterPath: "E:/Novel/wiki/chapters/片段.md",
      chapterNumber: 0,
      content: "内容",
      now: new Date("2026-06-09T15:30:12.000Z"),
    })
    expect(zeroPath).toContain("chapter-unknown")
  })

  it("defaults the timestamp to the current time when now is not provided", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-02T03:04:05.123Z"))
    const backupPath = await backupChapterFile({
      projectPath: "E:/Novel",
      chapterPath: "E:/Novel/wiki/chapters/第1章.md",
      chapterNumber: 1,
      content: "内容",
    })
    expect(backupPath).toContain("20260102-030405-123")
    vi.useRealTimers()
  })
})
