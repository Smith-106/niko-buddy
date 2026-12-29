/**
 * export.ts 并行化（TASK-403）收敛测试。
 *
 * 守 PAT-G2 mock mirror：vi.mock("@/commands/fs") factory 须 mirror 依赖链
 * 实际引用的 export（readFile/writeFile/writeFileAtomic/listDirectory/
 * createDirectory/fileExists/deleteFile/getFileModifiedTime/getFileSize）。
 * 漏 export → 依赖链模块（chapter-ingest / character-state / path-utils…）
 * import 缺 binding 时运行时 TypeError。
 *
 * 断言目标：
 *  1. 章节段 readFile 并发峰值 = 文件数 —— 证明 Promise.all 并行而非串行 for。
 *  2. 快照段 loadSnapshot（真实 chapter-ingest，经 mock fs readFile）并发峰值
 *     = 快照数 —— 证明 Promise.all 并行。
 *  3. 写出顺序确定：即使 readFile 以乱序完成，章节输出顺序仍与改动前一致
 *     （files 遍历序；parseFrontmatter 将标量字符串化 → chapter_number 为 string →
 *     sort by num 是稳定 no-op，故实际顺序 = 文件遍历序，与改动前完全相同）；
 *     快照文件名按 num padStart(3,"0") 依序写出，不随并行完成顺序改变。
 */

import { describe, expect, it, vi, afterEach } from "vitest"
import { invoke } from "@tauri-apps/api/core"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

// 覆盖率增补（countFinalChapters 的 catch 降级守卫）：path-utils 默认**原样透传**真实
// 实现（throwOnNormalize=false），只在目标用例置位来模拟「路径归一化不可用」。
// 目的是验证 countFinalChapters 在依赖抛错时返回 0 而不是把异常抛给设置页。
const pathUtilsStub = vi.hoisted(() => ({ throwOnNormalize: false }))

vi.mock("@/lib/path-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/path-utils")>()
  return {
    ...actual,
    normalizePath: (p: string): string => {
      if (pathUtilsStub.throwOnNormalize) throw new Error("bad-project-path")
      return actual.normalizePath(p)
    },
  }
})

const fsState = vi.hoisted(() => {
  const files = new Map<string, string>()
  const directories = new Map<string, Array<{ name: string; path: string; is_dir: boolean }>>()
  const gateWaiters = new Map<string, Array<() => void>>()
  const writes: Array<{ path: string; content: string }> = []

  // 注意：inFlight/peak 必须为可变属性（mock 内 fsState.inFlight += 1），
  // 不能是只读 getter，否则严格模式下赋值抛 TypeError。
  const state = {
    files,
    directories,
    writes,
    gateWaiters,
    inFlight: 0,
    peak: 0,
    // 新测试（非并行断言）用 true 跳过门闩，直接返回文件内容；
    // 原有两条并行测试不触碰该字段，门闩行为保持不变。
    bypassGates: false,
    release(path: string): void {
      const key = String(path).replace(/\\/g, "/")
      const waiters = gateWaiters.get(key)
      gateWaiters.delete(key)
      waiters?.forEach((w) => w())
    },
    releaseAll(): void {
      for (const waiters of gateWaiters.values()) waiters.forEach((w) => w())
      gateWaiters.clear()
    },
    reset(): void {
      files.clear()
      directories.clear()
      writes.length = 0
      gateWaiters.clear()
      state.inFlight = 0
      state.peak = 0
      state.bypassGates = false
    },
  }
  return state
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: vi.fn(async (path: string): Promise<string> => {
        fsState.inFlight += 1
        if (fsState.inFlight > fsState.peak) fsState.peak = fsState.inFlight
        const key = String(path).replace(/\\/g, "/")
        try {
          if (!fsState.bypassGates) {
            // 门闩：未 release 前保持 in-flight，用于观测并发峰值与乱序完成。
            await new Promise<void>((resolve) => {
              const waiters = fsState.gateWaiters.get(key) ?? []
              waiters.push(resolve)
              fsState.gateWaiters.set(key, waiters)
            })
          }
          const content = fsState.files.get(key)
          if (content === undefined) throw new Error(`ENOENT: ${key}`)
          return content
        } finally {
          fsState.inFlight -= 1
        }
      }),
      writeFile: vi.fn(async (path: string, content: string): Promise<void> => {
        fsState.writes.push({ path: String(path).replace(/\\/g, "/"), content })
      }),
      writeFileAtomic: vi.fn(async (path: string, content: string): Promise<void> => {
        fsState.writes.push({ path: String(path).replace(/\\/g, "/"), content })
      }),
      listDirectory: vi.fn(async (path: string) => {
        return fsState.directories.get(String(path).replace(/\\/g, "/")) ?? []
      }),
      createDirectory: vi.fn(async (): Promise<void> => {}),
      fileExists: vi.fn(async (): Promise<boolean> => true),
      deleteFile: vi.fn(async (): Promise<void> => {}),
      getFileModifiedTime: vi.fn(async (): Promise<number> => 0),
      getFileSize: vi.fn(async (): Promise<number> => 0),
    
  }
})

import {
  exportProject,
  exportNovelDocx,
  exportNovelEpub,
  exportNovelTxt,
  exportNovelPdf,
  finalizeManuscript,
  countFinalChapters,
  inspectExportableChapters,
  stripMarkdownForPlainText,
} from "./export"
import { createDirectory, fileExists, listDirectory, writeFile } from "@/commands/fs"

afterEach(() => {
  fsState.releaseAll()
})

const PROJECT = "E:/Novel"
const OUT = "E:/out"

function chapterFile(num: number, title: string, bodyText: string): string {
  return `---\nchapter_number: ${num}\ntitle: ${title}\nchapter_status: final\n---\n${bodyText}`
}

describe("exportProject 并行化（TASK-403）", () => {
  it("章节段 readFile 并发峰值 = 文件数；写出顺序按数值章号排序（不随并行完成顺序或目录顺序改变）", async () => {
    fsState.reset()
    fsState.files.set(`${PROJECT}/wiki/chapters/c3.md`, chapterFile(3, "第三章", "正文三"))
    fsState.files.set(`${PROJECT}/wiki/chapters/c1.md`, chapterFile(1, "第一章", "正文一"))
    fsState.files.set(`${PROJECT}/wiki/chapters/c2.md`, chapterFile(2, "第二章", "正文二"))
    // 文件树顺序 [c3, c1, c2]：经 parseChapterNumber 修复排序后，确定按数值章号 1 → 2 → 3 输出。
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "c3.md", path: `${PROJECT}/wiki/chapters/c3.md`, is_dir: false },
      { name: "c1.md", path: `${PROJECT}/wiki/chapters/c1.md`, is_dir: false },
      { name: "c2.md", path: `${PROJECT}/wiki/chapters/c2.md`, is_dir: false },
    ])

    const pending = exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeSnapshots: false,
      includeMeta: false,
    })

    // 3 个 readFile 同时 in-flight —— 串行 for 实现峰值恒为 1，此断言会超时失败。
    await vi.waitFor(() => expect(fsState.inFlight).toBe(3), { timeout: 2000, interval: 10 })
    expect(fsState.peak).toBe(3)

    // 乱序放行：c2 先完成、c3 其次、c1 最后 —— 最终输出仍按数值章号 1 → 2 → 3。
    fsState.release(`${PROJECT}/wiki/chapters/c2.md`)
    fsState.release(`${PROJECT}/wiki/chapters/c3.md`)
    fsState.release(`${PROJECT}/wiki/chapters/c1.md`)

    const result = await pending
    expect(result.success).toBe(true)
    expect(result.chapterCount).toBe(3)
    expect(fsState.writes).toHaveLength(1)
    expect(fsState.writes[0].path).toBe(`${OUT}/complete-novel.md`)
    expect(fsState.writes[0].content).toBe(
      "# 第一章\n\n正文一\n\n---\n\n# 第二章\n\n正文二\n\n---\n\n# 第三章\n\n正文三",
    )
  })

  it("快照段 loadSnapshot 并发峰值 = 快照数；写出顺序按 num padStart(3,'0') 依序确定", async () => {
    fsState.reset()
    // listDirectory 返回乱序文件名；真实 listSnapshots 内部排序 → nums [1,2,3]。
    fsState.directories.set(`${PROJECT}/.novel/snapshots`, [
      { name: "003.snapshot.json", path: `${PROJECT}/.novel/snapshots/003.snapshot.json`, is_dir: false },
      { name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false },
      { name: "002.snapshot.json", path: `${PROJECT}/.novel/snapshots/002.snapshot.json`, is_dir: false },
    ])
    fsState.files.set(
      `${PROJECT}/.novel/snapshots/001.snapshot.json`,
      JSON.stringify({ chapterId: "chapter-1", chapterNumber: 1, summary: "snap-1" }),
    )
    fsState.files.set(
      `${PROJECT}/.novel/snapshots/002.snapshot.json`,
      JSON.stringify({ chapterId: "chapter-2", chapterNumber: 2, summary: "snap-2" }),
    )
    fsState.files.set(
      `${PROJECT}/.novel/snapshots/003.snapshot.json`,
      JSON.stringify({ chapterId: "chapter-3", chapterNumber: 3, summary: "snap-3" }),
    )

    const pending = exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeChapters: false,
      includeMeta: false,
    })

    // 3 个 loadSnapshot 底层 readFile 同时 in-flight —— 串行 for 实现峰值恒为 1。
    await vi.waitFor(() => expect(fsState.inFlight).toBe(3), { timeout: 2000, interval: 10 })
    expect(fsState.peak).toBe(3)

    // 乱序放行：003 先完成、002 其次、001 最后 —— 写盘顺序仍必须为 001→002→003。
    fsState.release(`${PROJECT}/.novel/snapshots/003.snapshot.json`)
    fsState.release(`${PROJECT}/.novel/snapshots/002.snapshot.json`)
    fsState.release(`${PROJECT}/.novel/snapshots/001.snapshot.json`)

    const result = await pending
    expect(result.success).toBe(true)
    expect(fsState.writes.map((w) => w.path)).toEqual([
      `${OUT}/snapshots/001.snapshot.json`,
      `${OUT}/snapshots/002.snapshot.json`,
      `${OUT}/snapshots/003.snapshot.json`,
    ])
    // 内容与对应 num 快照一致（解析后校验，避免依赖 normalize 全字段展开）。
    const contentByPath = new Map(fsState.writes.map((w) => [w.path, JSON.parse(w.content)]))
    expect(contentByPath.get(`${OUT}/snapshots/001.snapshot.json`)?.summary).toBe("snap-1")
    expect(contentByPath.get(`${OUT}/snapshots/003.snapshot.json`)?.summary).toBe("snap-3")
  })

  it("草稿章跳过、缺 title 回退文件名；存在不可读章节时 fail-closed 返回失败（DEF-W2-039）", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "draft.md", path: `${PROJECT}/wiki/chapters/draft.md`, is_dir: false },
      { name: "notitle.md", path: `${PROJECT}/wiki/chapters/notitle.md`, is_dir: false },
      { name: "ok.md", path: `${PROJECT}/wiki/chapters/ok.md`, is_dir: false },
    ])
    fsState.files.set(
      `${PROJECT}/wiki/chapters/draft.md`,
      "---\nchapter_number: 9\ntitle: 草稿\nchapter_status: draft\n---\n草稿正文",
    )
    fsState.files.set(
      `${PROJECT}/wiki/chapters/notitle.md`,
      "---\nchapter_number: 2\nchapter_status: final\n---\n无题正文",
    )
    fsState.files.set(
      `${PROJECT}/wiki/chapters/ok.md`,
      "---\nchapter_number: 1\ntitle: 一号\nchapter_status: final\n---\n一号正文",
    )

    const result = await exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeSnapshots: false,
      includeMeta: false,
    })
    expect(result.success).toBe(true)
    expect(result.chapterCount).toBe(2)
    const out = fsState.writes[0].content
    expect(out).toContain("# 一号")
    expect(out).toContain("# notitle")
    expect(out).not.toContain("草稿")

    // 加入不可读章节文件 → 严禁静默截断，必须返回 success: false
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "ok.md", path: `${PROJECT}/wiki/chapters/ok.md`, is_dir: false },
      { name: "broken.md", path: `${PROJECT}/wiki/chapters/broken.md`, is_dir: false },
    ])
    const failed = await exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeSnapshots: false,
      includeMeta: false,
    })
    expect(failed.success).toBe(false)
    expect(failed.message).toContain("broken.md")
  })

  it("listDirectory 仅 ENOENT 降级为空；非 ENOENT IO 错误 fail-closed 返回失败（DEF-W2-039）", async () => {
    fsState.reset()
    fsState.bypassGates = true
    vi.mocked(listDirectory).mockRejectedValueOnce(new Error("ENOENT: no such file or directory"))
    const missingOk = await exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeSnapshots: false,
      includeMeta: false,
    })
    expect(missingOk.success).toBe(true)
    expect(missingOk.chapterCount).toBe(0)
    expect(fsState.writes[0].content).toBe("")

    vi.mocked(listDirectory).mockRejectedValueOnce(new Error("EACCES: permission denied"))
    const ioFail = await exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeSnapshots: false,
      includeMeta: false,
    })
    expect(ioFail.success).toBe(false)
    expect(ioFail.message).toContain("EACCES")
  })

  it("chapter_number 非数字/缺失 → num 归 0 仍导出（ternary 反分支）", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "nosc.md", path: `${PROJECT}/wiki/chapters/nosc.md`, is_dir: false },
      { name: "strnum.md", path: `${PROJECT}/wiki/chapters/strnum.md`, is_dir: false },
    ])
    // 缺 chapter_number（只有 title/status）
    fsState.files.set(
      `${PROJECT}/wiki/chapters/nosc.md`,
      "---\ntitle: 无序号\nchapter_status: final\n---\n正文A",
    )
    // chapter_number 是字符串（parseFrontmatter 字符串化）
    fsState.files.set(
      `${PROJECT}/wiki/chapters/strnum.md`,
      "---\nchapter_number: 三\ntitle: 字符串序号\nchapter_status: final\n---\n正文B",
    )
    const result = await exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeSnapshots: false,
      includeMeta: false,
    })
    expect(result.success).toBe(true)
    expect(result.chapterCount).toBe(2)
    const out = fsState.writes[0].content
    expect(out).toContain("# 无序号")
    expect(out).toContain("# 字符串序号")
  })

  it("导出 meta 三件套（character-states / foreshadowing / cognition 存在时写盘，cognition 缺失时跳过）", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(
      `${PROJECT}/.novel/character-states.json`,
      JSON.stringify({ characters: [{ name: "林动", state: "ok" }] }),
    )
    fsState.files.set(
      `${PROJECT}/.novel/foreshadowing-tracker.json`,
      JSON.stringify({ items: [{ name: "匕首", status: "planted", plantedChapter: 1 }] }),
    )
    fsState.files.set(
      `${PROJECT}/.novel/cognition-state.json`,
      JSON.stringify({ characters: [], readerKnows: [], lastUpdatedChapter: 1 }),
    )

    const result = await exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeChapters: false,
      includeSnapshots: false,
    })
    expect(result.success).toBe(true)
    const metaWrites = fsState.writes.filter((w) => w.path.startsWith(`${OUT}/meta/`))
    expect(metaWrites.map((w) => w.path).sort()).toEqual([
      `${OUT}/meta/character-states.json`,
      `${OUT}/meta/cognition-state.json`,
      `${OUT}/meta/foreshadowing-tracker.json`,
    ])
    expect(JSON.parse(metaWrites[0].content).characters[0].name).toBe("林动")
  })

  it("meta 段 character-states.json 损坏时 fail-closed 返回失败，finalizeManuscript 拒绝盖章 MANIFEST（DEF-W2-039）", async () => {
    fsState.reset()
    fsState.bypassGates = true
    // character-states.json 内容为非法 JSON → loadCharacterStates throw
    fsState.files.set(`${PROJECT}/.novel/character-states.json`, "{bad json")
    fsState.files.set(
      `${PROJECT}/.novel/cognition-state.json`,
      JSON.stringify({ characters: [], readerKnows: [], lastUpdatedChapter: 1 }),
    )
    const result = await exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeChapters: false,
      includeSnapshots: false,
    })
    expect(result.success).toBe(false)
    expect(result.message).toContain("character-states")

    // finalizeManuscript 也必须中止且绝不写 MANIFEST.json
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, chapterFile(1, "第一章", "正文一。"))
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
    ])
    const beforeWrites = fsState.writes.length
    const fin = await finalizeManuscript({ projectPath: PROJECT, exportDir: OUT })
    expect(fin.success).toBe(false)
    expect(fin.message).toContain("出箱中止于项目导出")
    expect(fsState.writes.slice(beforeWrites).some((w) => w.path.endsWith("MANIFEST.json"))).toBe(false)
  })

  it("cognition-state.json 缺失时 meta 段跳过 cognition 写盘", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(
      `${PROJECT}/.novel/character-states.json`,
      JSON.stringify({ characters: [] }),
    )
    fsState.files.set(
      `${PROJECT}/.novel/foreshadowing-tracker.json`,
      JSON.stringify({ items: [] }),
    )
    // 本 spec 的 fileExists mock 恒 true，这里按认知文件不存在放行一次
    vi.mocked(fileExists).mockResolvedValueOnce(false)
    const result = await exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeChapters: false,
      includeSnapshots: false,
    })
    expect(result.success).toBe(true)
    const metaWrites = fsState.writes.filter((w) => w.path.startsWith(`${OUT}/meta/`))
    expect(metaWrites.map((w) => w.path).sort()).toEqual([
      `${OUT}/meta/character-states.json`,
      `${OUT}/meta/foreshadowing-tracker.json`,
    ])
  })

  it("loadSnapshot 返回 null 的快照不写盘（其余照写）", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.directories.set(`${PROJECT}/.novel/snapshots`, [
      { name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false },
      { name: "002.snapshot.json", path: `${PROJECT}/.novel/snapshots/002.snapshot.json`, is_dir: false },
    ])
    fsState.files.set(
      `${PROJECT}/.novel/snapshots/001.snapshot.json`,
      JSON.stringify({ chapterId: "chapter-1", chapterNumber: 1, summary: "snap-1" }),
    )
    // 002 无内容 → loadSnapshot null → 跳过
    const result = await exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeChapters: false,
      includeMeta: false,
    })
    expect(result.success).toBe(true)
    expect(fsState.writes.map((w) => w.path)).toEqual([`${OUT}/snapshots/001.snapshot.json`])
  })

  it("顶层 createDirectory 失败返回 success:false（Error 实例）", async () => {
    fsState.reset()
    vi.mocked(createDirectory).mockRejectedValueOnce(new Error("no perms"))
    const result = await exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeChapters: false,
      includeSnapshots: false,
      includeMeta: false,
    })
    expect(result.success).toBe(false)
    expect(result.message).toBe("no perms")
    expect(result.chapterCount).toBe(0)
  })

  it("顶层非 Error 失败也用 String(error) 兜底", async () => {
    fsState.reset()
    vi.mocked(createDirectory).mockRejectedValueOnce("plain-failure")
    const result = await exportProject({
      projectPath: PROJECT,
      exportPath: OUT,
      includeChapters: false,
      includeSnapshots: false,
      includeMeta: false,
    })
    expect(result.success).toBe(false)
    expect(result.message).toBe("plain-failure")
  })
})

describe("exportNovelDocx（Phase 1 统一导出）", () => {
  it("final 章节按 num 排序传给 Rust 命令，返回结果透传", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, [
      "---",
      "chapter_number: 1",
      "title: 第一章 开端",
      "chapter_status: final",
      "---",
      "雨停了。",
      "",
      "他推开门。",
    ].join("\n"))
    fsState.files.set(`${PROJECT}/wiki/chapters/002.md`, [
      "---",
      "chapter_number: 2",
      "title: 第二章 远行",
      "chapter_status: final",
      "---",
      "风很大。",
    ].join("\n"))
    fsState.files.set(`${PROJECT}/wiki/chapters/003.md`, [
      "---",
      "chapter_number: 3",
      "title: 第三章 草稿",
      "chapter_status: draft",
      "---",
      "未完成。",
    ].join("\n"))
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
      { name: "002.md", path: `${PROJECT}/wiki/chapters/002.md`, is_dir: false },
      { name: "003.md", path: `${PROJECT}/wiki/chapters/003.md`, is_dir: false },
    ])

    const invokeMock = vi.mocked(invoke)
    invokeMock.mockResolvedValueOnce({
      success: true,
      exportedPath: `${PROJECT}/complete-novel.docx`,
      chapterCount: 2,
      message: "exported 2 chapters",
    })

    const result = await exportNovelDocx({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/complete-novel.docx`,
    })

    expect(result.success).toBe(true)
    expect(result.chapterCount).toBe(2)
    // draft 章被过滤，final 章按 num 排序（1 在 2 前）
    expect(invokeMock).toHaveBeenCalledWith("export_novel_docx", {
      chapters: [
        { title: "第一章 开端", body: "雨停了。\n\n他推开门。" },
        { title: "第二章 远行", body: "风很大。" },
      ],
      exportPath: `${PROJECT}/complete-novel.docx`,
    })
  })

  it("invoke 抛错时返回 success:false 并透传消息", async () => {
    fsState.reset()
    vi.mocked(invoke).mockRejectedValueOnce(new Error("pack failed"))
    const result = await exportNovelDocx({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/complete-novel.docx`,
    })
    expect(result.success).toBe(false)
    expect(result.message).toBe("pack failed")
  })

  it("无章节目录时降级为空列表仍调用命令", async () => {
    fsState.reset()
    vi.mocked(invoke).mockResolvedValueOnce({
      success: true,
      exportedPath: `${PROJECT}/complete-novel.docx`,
      chapterCount: 0,
      message: "exported 0 chapters",
    })
    const result = await exportNovelDocx({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/complete-novel.docx`,
    })
    expect(result.success).toBe(true)
    expect(result.chapterCount).toBe(0)
  })

  it("listDirectory 非 ENOENT 抛错时 DOCX 导出 fail-closed 返回失败，仅 ENOENT 降级为空（DEF-W2-039）", async () => {
    fsState.reset()
    fsState.bypassGates = true
    vi.mocked(listDirectory).mockRejectedValueOnce(new Error("EACCES: boom"))
    const failed = await exportNovelDocx({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/complete-novel.docx`,
    })
    expect(failed.success).toBe(false)
    expect(failed.message).toContain("EACCES")

    vi.mocked(listDirectory).mockRejectedValueOnce(new Error("ENOENT: missing dir"))
    vi.mocked(invoke).mockResolvedValueOnce({
      success: true,
      exportedPath: `${PROJECT}/complete-novel.docx`,
      chapterCount: 0,
      message: "exported 0 chapters",
    })
    const result = await exportNovelDocx({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/complete-novel.docx`,
    })
    expect(result.success).toBe(true)
    expect(result.chapterCount).toBe(0)
  })

  it("章节文件不可读时 DOCX 导出 fail-closed 返回失败（DEF-W2-039）", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, chapterFile(1, "第一章", "正文一"))
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
      { name: "broken.md", path: `${PROJECT}/wiki/chapters/broken.md`, is_dir: false },
    ])
    const result = await exportNovelDocx({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/complete-novel.docx`,
    })
    expect(result.success).toBe(false)
    expect(result.message).toContain("broken.md")
  })

  it("章节缺少 title 字段时回退到文件名", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, [
      "---",
      "chapter_number: 1",
      "chapter_status: final",
      "---",
      "正文。",
    ].join("\n"))
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
    ])
    vi.mocked(invoke).mockResolvedValueOnce({
      success: true,
      exportedPath: `${PROJECT}/complete-novel.docx`,
      chapterCount: 1,
      message: "exported 1 chapters",
    })
    const result = await exportNovelDocx({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/complete-novel.docx`,
    })
    expect(result.success).toBe(true)
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("export_novel_docx", {
      chapters: [{ title: "001", body: "正文。" }],
      exportPath: `${PROJECT}/complete-novel.docx`,
    })
  })

  it("invoke 抛非 Error 值时消息字符串化", async () => {
    fsState.reset()
    fsState.bypassGates = true
    vi.mocked(invoke).mockRejectedValueOnce("raw failure")
    const result = await exportNovelDocx({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/complete-novel.docx`,
    })
    expect(result.success).toBe(false)
    expect(result.message).toBe("raw failure")
  })
})

describe("exportNovelEpub（54 号设计 ⑥）", () => {
  it("final 章节按 num 排序传给 Rust 命令，返回结果透传", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, [
      "---",
      "chapter_number: 1",
      "title: 第一章 开端",
      "chapter_status: final",
      "---",
      "雨停了。",
    ].join("\n"))
    fsState.files.set(`${PROJECT}/wiki/chapters/002.md`, [
      "---",
      "chapter_number: 2",
      "title: 第二章 远行",
      "chapter_status: draft",
      "---",
      "未完成。",
    ].join("\n"))
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
      { name: "002.md", path: `${PROJECT}/wiki/chapters/002.md`, is_dir: false },
    ])

    const invokeMock = vi.mocked(invoke)
    invokeMock.mockResolvedValueOnce({
      success: true,
      exportedPath: `${PROJECT}/complete-novel.epub`,
      chapterCount: 1,
      message: "exported 1 chapters",
    })

    const result = await exportNovelEpub({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/complete-novel.epub`,
    })

    expect(result.success).toBe(true)
    expect(result.chapterCount).toBe(1)
    // draft 章被过滤；命令名区分 epub
    expect(invokeMock).toHaveBeenCalledWith("export_novel_epub", {
      chapters: [{ title: "第一章 开端", body: "雨停了。" }],
      exportPath: `${PROJECT}/complete-novel.epub`,
      meta: null,
    })
  })

  it("invoke 抛错时返回 success:false 并透传消息", async () => {
    fsState.reset()
    vi.mocked(invoke).mockRejectedValueOnce(new Error("zip failed"))
    const result = await exportNovelEpub({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/complete-novel.epub`,
    })
    expect(result.success).toBe(false)
    expect(result.message).toBe("zip failed")
  })

  it("meta 原样透传且参数键集合锁定（四-9：防自定义标签黑洞/多传字段）", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, [
      "---",
      "chapter_number: 1",
      "title: 第一章 开端",
      "chapter_status: final",
      "---",
      "雨停了。",
    ].join("\n"))
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
    ])
    const invokeMock = vi.mocked(invoke)
    invokeMock.mockClear()
    invokeMock.mockResolvedValueOnce({
      success: true,
      exportedPath: `${PROJECT}/complete-novel.epub`,
      chapterCount: 1,
      message: "ok",
    })
    await exportNovelEpub({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/complete-novel.epub`,
      meta: { title: "T", author: "A", language: "zh-CN", identifier: "urn:uuid:1" },
    })
    expect(invokeMock).toHaveBeenCalledTimes(1)
    const [command, args] = invokeMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(command).toBe("export_novel_epub")
    // 接口快照：参数键集合与 meta 键集合双锁定——Rust EpubMeta 仅认此 4 键，
    // 多传即静默黑洞，少传即缺省覆盖，任一漂移都在这里变红。
    expect(Object.keys(args).sort()).toEqual(["chapters", "exportPath", "meta"])
    expect(args.meta).toEqual({ title: "T", author: "A", language: "zh-CN", identifier: "urn:uuid:1" })
  })
})

describe("finalizeManuscript（P0 出箱定稿闭环）", () => {
  it("三件+校验单全成功 → artifacts 4件且 MANIFEST 可解析", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, chapterFile(1, "第一章", "正文一。"))
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
    ])
    const invokeMock = vi.mocked(invoke)
    invokeMock.mockResolvedValue({ success: true, exportedPath: "x", chapterCount: 1, message: "ok" })
    const result = await finalizeManuscript({ projectPath: PROJECT, exportDir: OUT })
    expect(result.success).toBe(true)
    expect(result.chapterCount).toBe(1)
    expect(result.artifacts).toEqual([
      "project/complete-novel.md",
      "complete-novel.docx",
      "complete-novel.epub",
      "MANIFEST.json",
    ])
    const manifestWrite = fsState.writes.find((w) => w.path.endsWith("MANIFEST.json"))
    expect(manifestWrite).toBeDefined()
    const parsed = JSON.parse(manifestWrite!.content)
    expect(parsed.chapterCount).toBe(1)
    expect(parsed.artifacts).toHaveLength(3)
  })

  it("DOCX 失败 → 中止且不写校验单", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, chapterFile(1, "第一章", "正文一。"))
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
    ])
    const invokeMock = vi.mocked(invoke)
    invokeMock.mockRejectedValueOnce(new Error("chapter-ok"))
    invokeMock.mockRejectedValueOnce(new Error("docx-boom"))
    const before = fsState.writes.length
    const result = await finalizeManuscript({ projectPath: PROJECT, exportDir: OUT })
    expect(result.success).toBe(false)
    expect(result.message).toContain("DOCX")
    const paths = fsState.writes.slice(before).map((w) => w.path)
    expect(paths.some((p) => p.endsWith("MANIFEST.json"))).toBe(false)
  })

  it("EPUB 失败 → 中止且不写校验单", async () => {
    vi.mocked(invoke).mockReset()
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, chapterFile(1, "第一章", "正文一。"))
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
    ])
    const invokeMock = vi.mocked(invoke)
    invokeMock.mockResolvedValueOnce({ success: true, exportedPath: "x", chapterCount: 1, message: "ok-docx" })
    invokeMock.mockRejectedValueOnce(new Error("epub-boom"))
    const before = fsState.writes.length
    const result = await finalizeManuscript({ projectPath: PROJECT, exportDir: OUT })
    expect(result.success).toBe(false)
    expect(result.message).toContain("EPUB")
    const paths = fsState.writes.slice(before).map((w) => w.path)
    expect(paths.some((p) => p.endsWith("MANIFEST.json"))).toBe(false)
  })
})

// ── 覆盖加深（增补：原有用例保留不动）─────────────────────────────────────────
// 目标：三条此前无用例的故障/降级路径 —— 互动影游落盘失败、countFinalChapters
// （设置页空态门禁的计数入口）、finalizeManuscript 的两个中止分支。
describe("故障降级路径（增补）", () => {
  afterEach(() => {
    pathUtilsStub.throwOnNormalize = false
  })

  it("countFinalChapters 只数 final 章节（draft 章不计入空态门禁）", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, chapterFile(1, "第一章", "正文一。"))
    fsState.files.set(`${PROJECT}/wiki/chapters/002.md`, chapterFile(2, "第二章", "正文二。"))
    fsState.files.set(
      `${PROJECT}/wiki/chapters/003.md`,
      "---\nchapter_number: 3\ntitle: 草稿\nchapter_status: draft\n---\n草稿正文",
    )
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
      { name: "002.md", path: `${PROJECT}/wiki/chapters/002.md`, is_dir: false },
      { name: "003.md", path: `${PROJECT}/wiki/chapters/003.md`, is_dir: false },
    ])
    await expect(countFinalChapters(PROJECT)).resolves.toBe(2)
  })

  it("countFinalChapters 依赖抛错 → 返回 0（设置页拿到空态而不是异常）", async () => {
    fsState.reset()
    pathUtilsStub.throwOnNormalize = true
    await expect(countFinalChapters(PROJECT)).resolves.toBe(0)
  })

  it("finalizeManuscript：项目导出失败 → 中止（不出 DOCX/EPUB/MANIFEST）", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, chapterFile(1, "第一章", "正文一。"))
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
    ])
    vi.mocked(createDirectory)
      .mockResolvedValueOnce(undefined) // 定稿包根目录创建成功
      .mockRejectedValueOnce(new Error("mkdir-project-failed")) // exportProject 的目标目录失败
    const before = fsState.writes.length
    const result = await finalizeManuscript({ projectPath: PROJECT, exportDir: OUT })
    expect(result.success).toBe(false)
    expect(result.artifacts).toEqual([])
    expect(result.chapterCount).toBe(0)
    expect(result.message).toContain("出箱中止于项目导出")
    expect(result.message).toContain("mkdir-project-failed")
    const paths = fsState.writes.slice(before).map((w) => w.path)
    expect(paths.some((p) => p.endsWith("MANIFEST.json"))).toBe(false)
  })

  it("finalizeManuscript：MANIFEST 写盘失败 → 外层 catch 收口为 success:false", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.files.set(`${PROJECT}/wiki/chapters/001.md`, chapterFile(1, "第一章", "正文一。"))
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
    ])
    vi.mocked(invoke).mockResolvedValue({ success: true, exportedPath: "x", chapterCount: 1, message: "ok" })
    const writeFileMock = vi.mocked(writeFile)
    const defaultWrite = writeFileMock.getMockImplementation()
    writeFileMock.mockImplementation(async (path: string, contents: string) => {
      if (String(path).endsWith("MANIFEST.json")) throw new Error("disk-quota-exceeded")
      if (defaultWrite) await defaultWrite(path, contents)
    })
    try {
      const result = await finalizeManuscript({ projectPath: PROJECT, exportDir: OUT })
      expect(result.success).toBe(false)
      expect(result.exportedDir).toBe(OUT)
      // 三件产物已落盘，校验单没写成 → artifacts 停在 3 件（不自称完成）
      expect(result.artifacts).toEqual([
        "project/complete-novel.md",
        "complete-novel.docx",
        "complete-novel.epub",
      ])
      expect(result.message).toContain("disk-quota-exceeded")
    } finally {
      if (defaultWrite) writeFileMock.mockImplementation(defaultWrite)
      else writeFileMock.mockReset()
    }
  })
})

describe("P1-04 数值排序修复 + 范围筛选 + TXT/PDF 整本导出 + inspectExportableChapters", () => {
  function setupMixedChapters(): void {
    fsState.reset()
    fsState.bypassGates = true
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "c10.md", path: `${PROJECT}/wiki/chapters/c10.md`, is_dir: false },
      { name: "c2.md", path: `${PROJECT}/wiki/chapters/c2.md`, is_dir: false },
      { name: "c1.md", path: `${PROJECT}/wiki/chapters/c1.md`, is_dir: false },
      { name: "c3-draft.md", path: `${PROJECT}/wiki/chapters/c3-draft.md`, is_dir: false },
      { name: "c4-archived.md", path: `${PROJECT}/wiki/chapters/c4-archived.md`, is_dir: false },
    ])
    fsState.files.set(
      `${PROJECT}/wiki/chapters/c10.md`,
      "---\nchapter_number: 10\ntitle: 第十章 终局\nchapter_status: final\n---\n**第十章**正文。",
    )
    fsState.files.set(
      `${PROJECT}/wiki/chapters/c2.md`,
      "---\nchapter_number: 2\ntitle: 第二章 暗流\nchapter_status: final\n---\n第二章正文。",
    )
    fsState.files.set(
      `${PROJECT}/wiki/chapters/c1.md`,
      "---\nchapter_number: 1\ntitle: 第一章 开局\nchapter_status: final\n---\n第一章正文。",
    )
    fsState.files.set(
      `${PROJECT}/wiki/chapters/c3-draft.md`,
      "---\nchapter_number: 3\ntitle: 第三章 未定\nchapter_status: draft\n---\n草稿正文。",
    )
    fsState.files.set(
      `${PROJECT}/wiki/chapters/c4-archived.md`,
      "---\nchapter_number: 4\ntitle: 第四章 废稿\nchapter_status: archived\n---\n归档内容不应出现。",
    )
  }

  it("1 / 2 / 10 严格按数值排序（非字符串序 1, 10, 2），且绝不导出 archived", async () => {
    setupMixedChapters()
    const invokeMock = vi.mocked(invoke)
    invokeMock.mockClear()
    invokeMock.mockResolvedValue({ success: true, exportedPath: `${OUT}/book.docx`, chapterCount: 3, message: "ok" })

    await exportNovelDocx({ projectPath: PROJECT, exportPath: `${OUT}/book.docx` })
    const [, docxArgs] = invokeMock.mock.calls[0] as [string, { chapters: Array<{ title: string }> }]
    expect(docxArgs.chapters.map((c) => c.title)).toEqual([
      "第一章 开局",
      "第二章 暗流",
      "第十章 终局",
    ])
  })

  it("exportNovelEpub 带 scope/includeDrafts 时按范围过滤、标注【草稿】且绝不向 Rust 透传 scope 键", async () => {
    setupMixedChapters()
    const invokeMock = vi.mocked(invoke)
    invokeMock.mockClear()
    invokeMock.mockResolvedValueOnce({ success: true, exportedPath: `${OUT}/book.epub`, chapterCount: 2, message: "ok" })

    await exportNovelEpub({
      projectPath: PROJECT,
      exportPath: `${OUT}/book.epub`,
      scope: { mode: "range", startChapter: 2, endChapter: 5, includeDrafts: true },
    })

    expect(invokeMock).toHaveBeenCalledTimes(1)
    const [cmd, args] = invokeMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(cmd).toBe("export_novel_epub")
    expect(Object.keys(args).sort()).toEqual(["chapters", "exportPath", "meta"])
    const chapters = args.chapters as Array<{ title: string; body: string }>
    expect(chapters.map((c) => c.title)).toEqual(["第二章 暗流", "【草稿】第三章 未定"])
  })

  it("inspectExportableChapters 返回统计、项目相对路径 finalChapters，且区间反转归零", async () => {
    setupMixedChapters()
    const stats = await inspectExportableChapters(PROJECT)
    expect(stats.finalCount).toBe(3)
    expect(stats.draftCount).toBe(1)
    expect(stats.minChapter).toBe(1)
    expect(stats.maxChapter).toBe(10)
    expect(stats.totalWords).toBeGreaterThan(0)
    expect(stats.finalChapters).toEqual([
      { chapterNumber: 1, title: "第一章 开局", path: "wiki/chapters/c1.md" },
      { chapterNumber: 2, title: "第二章 暗流", path: "wiki/chapters/c2.md" },
      { chapterNumber: 10, title: "第十章 终局", path: "wiki/chapters/c10.md" },
    ])

    const inverted = await inspectExportableChapters(PROJECT, { mode: "range", startChapter: 8, endChapter: 2 })
    expect(inverted).toEqual({
      finalCount: 0,
      draftCount: 0,
      minChapter: null,
      maxChapter: null,
      totalWords: 0,
      finalChapters: [],
    })
  })

  it("stripMarkdownForPlainText 清理标题/粗斜体/链接/引用/分割线", () => {
    const md = [
      "## 小节标题",
      "",
      "> 引用 **加粗** 与 *斜体* 和 `代码`",
      "",
      "链接 [青锋剑](https://example.com) ![图](a.png)",
      "---",
    ].join("\n")
    const plain = stripMarkdownForPlainText(md)
    expect(plain).toContain("小节标题")
    expect(plain).toContain("引用 加粗 与 斜体 和 代码")
    expect(plain).toContain("链接 青锋剑")
    expect(plain).not.toContain("**")
    expect(plain).not.toContain("https://")
    expect(plain).not.toContain("---")
  })

  it("exportNovelTxt 原子写盘（默认 UTF-8 BOM + 全角首行缩进 + 草稿计数），空范围返回失败", async () => {
    setupMixedChapters()
    const ok = await exportNovelTxt({
      projectPath: PROJECT,
      exportPath: `${OUT}/manuscript.txt`,
      mode: "range",
      startChapter: 1,
      endChapter: 3,
      includeDrafts: true,
    })
    expect(ok.success).toBe(true)
    expect(ok.chapterCount).toBe(3)
    expect(ok.draftCount).toBe(1)
    const written = fsState.writes.find((w) => w.path === `${OUT}/manuscript.txt`)
    expect(written?.content.startsWith("\uFEFF")).toBe(true)
    expect(written?.content).toContain("第一章 开局\n\n\u3000\u3000第一章正文。")
    expect(written?.content).toContain("【草稿】第三章 未定")
    expect(written?.content).not.toContain("归档内容")

    const empty = await exportNovelTxt({
      projectPath: PROJECT,
      exportPath: `${OUT}/empty.txt`,
      mode: "range",
      startChapter: 99,
      endChapter: 100,
    })
    expect(empty.success).toBe(false)
    expect(empty.chapterCount).toBe(0)
  })

  it("exportNovelPdf 先做路径数据区校验（非法不触碰 IPC），合法时复用 export_pdf 命令", async () => {
    setupMixedChapters()
    const invokeMock = vi.mocked(invoke)
    invokeMock.mockClear()

    // 项目内数据区拦截 → 不触碰 IPC
    const blocked = await exportNovelPdf({
      projectPath: PROJECT,
      exportPath: `${PROJECT}/.novel/bad.pdf`,
    })
    expect(blocked.success).toBe(false)
    expect(invokeMock).not.toHaveBeenCalled()

    // 项目外绝对路径放行 → 调 export_pdf
    invokeMock.mockResolvedValueOnce({
      target: "D:/backups/novel.pdf",
      pages: 6,
      paragraphs: 7,
      font: "NotoSerifCJKsc-Regular.otf",
      line_height_ratio: 1.5,
      bytes_written: 8192,
    })
    const ok = await exportNovelPdf({
      projectPath: PROJECT,
      exportPath: "D:/backups/novel.pdf",
      title: "长夜书",
      author: "林深",
      mode: "range",
      startChapter: 1,
      endChapter: 2,
    })
    expect(ok.success).toBe(true)
    expect(ok.chapterCount).toBe(2)
    expect(ok.draftCount).toBe(0)
    expect(ok.message).toContain("6 页")
    expect(invokeMock).toHaveBeenCalledWith(
      "export_pdf",
      expect.objectContaining({
        projectPath: PROJECT,
        target: "D:/backups/novel.pdf",
        title: "长夜书",
        paragraphs: ["作者：林深", "第一章 开局", "第一章正文。", "第二章 暗流", "第二章正文。"],
      }),
    )
  })

  it("DEF-W2-075: inspectExportableChapters 使用 countChapterBodyWords 剥离 frontmatter 与 H1 标题", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "c1.md", path: `${PROJECT}/wiki/chapters/c1.md`, is_dir: false },
    ])
    fsState.files.set(
      `${PROJECT}/wiki/chapters/c1.md`,
      "---\nchapter_number: 1\ntitle: 第一章\nchapter_status: final\n---\n# 第一章 标题不计入\n\n正文六字。",
    )
    const stats = await inspectExportableChapters(PROJECT)
    expect(stats.totalWords).toBe(5)
  })

  it("Issue #192.1: exportNovelPdf 保留中文段首全角空格缩进（\\u3000\\u3000）并过滤纯空白行", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "c1.md", path: `${PROJECT}/wiki/chapters/c1.md`, is_dir: false },
    ])
    fsState.files.set(
      `${PROJECT}/wiki/chapters/c1.md`,
      [
        "---",
        "chapter_number: 1",
        "title: 第一章 缩进测试",
        "chapter_status: final",
        "---",
        "\u3000\u3000第一段保留全角缩进。   ",
        "",
        "   \u3000\u3000   ",
        "",
        "  \u3000\u3000**第二段**剥离行首半角空格但保留全角缩进。",
      ].join("\n"),
    )
    const invokeMock = vi.mocked(invoke)
    invokeMock.mockClear()
    invokeMock.mockResolvedValueOnce({
      target: "D:/exports/indent.pdf",
      pages: 1,
      paragraphs: 3,
      font: "NotoSerifCJKsc-Regular.ttf",
      line_height_ratio: 1.5,
      bytes_written: 4096,
    })

    const res = await exportNovelPdf({
      projectPath: PROJECT,
      exportPath: "D:/exports/indent.pdf",
      title: "缩进测试集",
    })
    expect(res.success).toBe(true)
    expect(invokeMock).toHaveBeenCalledWith(
      "export_pdf",
      expect.objectContaining({
        paragraphs: [
          "第一章 缩进测试",
          "\u3000\u3000第一段保留全角缩进。",
          "\u3000\u3000第二段剥离行首半角空格但保留全角缩进。",
        ],
      }),
    )
  })

  it("#125.2/#125.3a: DOCX/EPUB 剥离重复首行标题与 Markdown 标记，TXT 支持 fanqie/qidian 平台预设", async () => {
    fsState.reset()
    fsState.bypassGates = true
    fsState.directories.set(`${PROJECT}/wiki/chapters`, [
      { name: "001.md", path: `${PROJECT}/wiki/chapters/001.md`, is_dir: false },
    ])
    fsState.files.set(
      `${PROJECT}/wiki/chapters/001.md`,
      [
        "---",
        "chapter_number: 1",
        "title: 第一章 破晓",
        "chapter_status: final",
        "---",
        "# 第一章 破晓",
        "",
        "> 引言内容",
        "",
        "**加粗文字**与`代码`。",
      ].join("\n"),
    )
    const invokeMock = vi.mocked(invoke)
    invokeMock.mockClear()
    invokeMock.mockResolvedValue({
      success: true,
      exportedPath: "D:/out/book.docx",
      chapterCount: 1,
      message: "ok",
    })

    await exportNovelDocx({ projectPath: PROJECT, exportPath: "D:/out/book.docx" })
    expect(invokeMock).toHaveBeenCalledWith("export_novel_docx", {
      chapters: [{ title: "第一章 破晓", body: "引言内容\n\n加粗文字与代码。" }],
      exportPath: "D:/out/book.docx",
    })

    await exportNovelEpub({ projectPath: PROJECT, exportPath: "D:/out/book.epub" })
    expect(invokeMock).toHaveBeenCalledWith("export_novel_epub", {
      chapters: [{ title: "第一章 破晓", body: "引言内容\n\n加粗文字与代码。" }],
      exportPath: "D:/out/book.epub",
      meta: null,
    })

    const txtRes = await exportNovelTxt({
      projectPath: PROJECT,
      exportPath: "D:/out/fanqie.txt",
      preset: "fanqie",
    })
    expect(txtRes.success).toBe(true)
    const written = fsState.writes.find((w) => w.path === "D:/out/fanqie.txt")?.content ?? ""
    expect(written.startsWith("\uFEFF")).toBe(false)
    expect(written).not.toContain("\u3000\u3000")
    expect(written).toContain("\r\n")
  })
})
