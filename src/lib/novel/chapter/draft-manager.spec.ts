/** C4 冒烟覆盖：src/lib/novel/chapter/draft-manager.ts（自动生成，核心行为由专项 spec 加深） */
import { describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { acceptDraftAndIngest } from "./accept-draft-with-ingest"
import { ingestChapter } from "./chapter-ingest"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import { acceptChapterDraft, acceptChapterDraftWithLifecycle, archiveStaleChapterDrafts, computeBaseSnapshotId, discardChapterDraft, draftNeedsGateReview, externalDraftTargetKey, formalChapterPathForDraft, getDraftGateStatus, listChapterDrafts, listChapterDraftSummaries, markChapterDraftSaved, readChapterDraftById, recordDraftAdoptionGate, recoverInterruptedDrafts, writeDraft, type DraftManagerDeps } from "./draft-manager"

vi.mock("./chapter-ingest", () => ({ ingestChapter: vi.fn() }))

const fsState = vi.hoisted(() => {
  const files = new Map<string, string>()
  const dirs = new Set<string>()
  return {
    files,
    dirs,
    writeFile: vi.fn(async (path: string, contents: string) => {
      files.set(path, contents)
    }),
    writeFileAtomic: vi.fn(async (path: string, contents: string) => {
      files.set(path, contents)
    }),
  }
})

function asBase64(text: string) {
  return { base64: Buffer.from(text, "utf8").toString("base64"), mimeType: "text/markdown" }
}

// 默认命令和显式注入都仅操作内存，不调用 Tauri。
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: async (path: string) => fsState.files.has(path) || fsState.dirs.has(path),
    createDirectory: async (path: string) => {
      fsState.dirs.add(path)
    },
    writeFile: fsState.writeFile,
    writeFileAtomic: fsState.writeFileAtomic,
    readFile: async (path: string) => {
      const text = fsState.files.get(path)
      if (text === undefined) throw new Error(`ENOENT: ${path}`)
      return text
    },
    readFileAsBase64: async (path: string) => {
      const text = fsState.files.get(path)
      if (text === undefined) throw new Error(`ENOENT: ${path}`)
      return asBase64(text)
    },
    writeFilesAtomic: async (batch: Array<[string, string]>) => {
      for (const [path, contents] of batch) fsState.files.set(path, contents)
    },
    listDirectory: async (path: string) => {
      const prefix = `${path.replace(/\/$/, "")}/`
      const nodes: FileNode[] = []
      for (const key of fsState.files.keys()) {
        if (!key.startsWith(prefix)) continue
        const name = key.slice(prefix.length)
        if (!name || name.includes("/")) continue
        nodes.push({ name, path: key, is_dir: false })
      }
      return nodes
    },
  }
})

function memoryDeps() {
  const files = new Map<string, string>()
  const dirs = new Set<string>(["C:/book/.qm-drafts"])
  const deps = {
    fileExists: async (path) => files.has(path) || dirs.has(path),
    createDirectory: async (path) => {
      dirs.add(path)
    },
    writeFile: async (path, contents) => {
      files.set(path, contents)
    },
    writeFileAtomic: async (path, contents) => {
      files.set(path, contents)
    },
    readFile: async (path) => {
      const text = files.get(path)
      if (text === undefined) throw new Error("missing")
      return text
    },
    readFileAsBase64: async (path) => {
      const text = files.get(path)
      if (text === undefined) throw new Error("missing")
      return asBase64(text)
    },
    writeFilesAtomic: async (batch, expectedContents) => {
      if (expectedContents !== undefined) {
        for (const [index, [path]] of batch.entries()) {
          const current = files.has(path) ? files.get(path)! : null
          if (current !== expectedContents[index]) {
            throw new Error(`Batch target '${path}' changed before staging; left untouched`)
          }
        }
      }
      for (const [path, contents] of batch) files.set(path, contents)
    },
    listDirectory: async (path) => {
      const prefix = `${path.replace(/\/$/, "")}/`
      const nodes: FileNode[] = []
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue
        const name = key.slice(prefix.length)
        if (!name || name.includes("/")) continue
        nodes.push({ name, path: key, is_dir: false })
      }
      return nodes
    },
  } satisfies DraftManagerDeps
  return { files, deps }
}

const DRAFT_PATH = "C:/book/.qm-drafts/draft_1.md"

const STORED = `---
draft_id: draft_1
chapter_name: 第01章
source_conversation_id: manual
status: draft
created_at: 10
---

# 第01章

正文。`

describe("draft-manager.ts smoke", () => {
  it("exports writeDraft", () => {
    expect(writeDraft).toBeDefined()
  })

  it("partial 草稿写入 frontmatter 并能读回", async () => {
    const written = await writeDraft("C:/book", "第02章", "截断正文", { partial: true })
    expect(written.partial).toBe(true)
    // 内存返回值与落盘 parse 后的 gate 一致：partial 草稿立即带 partial 门。
    expect(written.adoptionGate).toEqual({ status: "partial" })
    expect(fsState.files.get(`C:/book/.qm-drafts/${written.id}.md`)).toContain("partial: true")

    const listed = await listChapterDrafts("C:/book")
    const reread = listed.find((item) => item.id === written.id)
    expect(reread?.partial).toBe(true)
    expect(reread?.adoptionGate).toEqual({ status: "partial" })
  })

  it("完整草稿不写 partial 行，读回也没有该标记", async () => {
    const written = await writeDraft("C:/book", "第03章", "完整正文")
    const raw = fsState.files.get(`C:/book/.qm-drafts/${written.id}.md`) ?? ""
    expect(raw).not.toContain("partial:")

    const listed = await listChapterDrafts("C:/book")
    expect(listed.find((item) => item.id === written.id)?.partial).toBeUndefined()
  })
})

describe("acceptChapterDraft", () => {
  it("未确认不写正式章", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    deps.writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    await expect(acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: "C:/book/正文/第01章.md",
      confirmed: false,
    }, deps)).rejects.toThrow("必须先确认")
    expect(deps.writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.has("C:/book/正文/第01章.md")).toBe(false)
  })

  it("确认后把草稿正文写入正式章，并标成已采纳", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    const listed = await listChapterDrafts("C:/book", deps)
    expect(listed[0]?.content).toBe("# 第01章\n\n正文。")
    expect(formalChapterPathForDraft("C:/book", "第01章", "C:/book/正文/第01章.md")).toBe("C:/book/正文/第01章.md")
    expect(formalChapterPathForDraft("C:/book", "第02章", "C:/book/正文/第01章.md")).toBe("C:/book/wiki/chapters/第02章.md")

    const result = await acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: "C:/book/正文/第01章.md",
      confirmed: true,
    }, deps)
    expect(result.formalChapterPath).toBe("C:/book/正文/第01章.md")
    expect(files.get("C:/book/正文/第01章.md")).toBe("---\ntype: chapter\nchapter_number: 1\nchapter_status: final\ntitle: \"第01章\"\n---\n\n# 第01章\n\n正文。")
    expect(files.get("C:/book/.qm-drafts/draft_1.md")).toContain("status: saved")
  })

  it("采纳到既有正式章时保留原 frontmatter，只换正文", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    const chapterFm = "---\ntype: chapter\nchapter_number: '1'\nchapter_status: final\ntitle: \"第08章 旧题\"\n---\n\n"
    files.set("C:/book/wiki/chapters/第01章.md", `${chapterFm}# 第01章\n\n旧正文。`)

    await acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: "C:/book/wiki/chapters/第01章.md",
      confirmed: true,
    }, deps)

    const written = files.get("C:/book/wiki/chapters/第01章.md") ?? ""
    expect(written.startsWith(chapterFm)).toBe(true)
    expect(written).toBe(`${chapterFm}# 第01章\n\n正文。`)
    expect(written).not.toContain("旧正文")
  })

  it("普通编号草稿落到号不匹配的既有正式章：拒绝且不写盘", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    const otherChapter = "---\ntype: chapter\nchapter_number: '8'\nchapter_status: final\n---\n\n旧正文。"
    files.set("C:/book/wiki/chapters/第08章.md", otherChapter)

    await expect(acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: "C:/book/wiki/chapters/第08章.md",
      confirmed: true,
    }, deps)).rejects.toThrow()
    expect(files.get("C:/book/wiki/chapters/第08章.md")).toBe(otherChapter)
    expect(files.get("C:/book/.qm-drafts/draft_1.md")).toBe(STORED)
  })

  it("frontmatter 前带脏行时连前缀一起保留", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    const preface = "这是 LLM 多写的一行\n"
    const chapterFm = "---\ntype: chapter\nchapter_number: '1'\nchapter_status: final\n---\n\n"
    files.set("C:/book/wiki/chapters/第01章.md", `${preface}${chapterFm}旧正文。`)

    await acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: "C:/book/wiki/chapters/第01章.md",
      confirmed: true,
    }, deps)

    expect(files.get("C:/book/wiki/chapters/第01章.md")).toBe(`${preface}${chapterFm}# 第01章\n\n正文。`)
  })

  it("既有正式章没有 frontmatter 时自动补齐规范章节 frontmatter", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    files.set("C:/book/wiki/chapters/第01章.md", "旧正文。")

    await acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: "C:/book/wiki/chapters/第01章.md",
      confirmed: true,
    }, deps)

    expect(files.get("C:/book/wiki/chapters/第01章.md")).toBe(
      "---\ntype: chapter\nchapter_number: 1\nchapter_status: final\ntitle: \"第01章\"\n---\n\n# 第01章\n\n正文。",
    )
  })

  it("既有正式章含 BOM 且无 frontmatter 时保留 BOM 并补齐规范 frontmatter；非章节路径保持裸正文", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    files.set("C:/book/wiki/chapters/第01章.md", "\uFEFF旧正文。")

    await acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: "C:/book/wiki/chapters/第01章.md",
      confirmed: true,
    }, deps)

    expect(files.get("C:/book/wiki/chapters/第01章.md")).toBe(
      "\uFEFF---\ntype: chapter\nchapter_number: 1\nchapter_status: final\ntitle: \"第01章\"\n---\n\n# 第01章\n\n正文。",
    )

    // 非章节普通路径无 frontmatter 时保持原样写裸正文
    files.set("C:/book/.qm-drafts/draft_2.md", STORED.replace("draft_1", "draft_2"))
    files.set("C:/book/wiki/notes/第01章.md", "普通笔记旧正文。")
    await acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_2",
      formalChapterPath: "C:/book/wiki/notes/第01章.md",
      confirmed: true,
    }, deps)
    expect(files.get("C:/book/wiki/notes/第01章.md")).toBe("# 第01章\n\n正文。")
  })

  it("目标章不存在且章号可解析时注入 final 章节 frontmatter", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)

    await acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: "C:/book/wiki/chapters/第01章.md",
      confirmed: true,
    }, deps)

    expect(files.get("C:/book/wiki/chapters/第01章.md")).toBe("---\ntype: chapter\nchapter_number: 1\nchapter_status: final\ntitle: \"第01章\"\n---\n\n# 第01章\n\n正文。")
  })

  it("拒绝写到这本书外面", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    await expect(acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: "C:/other/第01章.md",
      confirmed: true,
    }, deps)).rejects.toThrow("必须写在这本书里")
    expect(files.has("C:/other/第01章.md")).toBe(false)
  })

  it.each(["C:/book/wiki/../第01章.md", "C:/book/正文/第01章.txt", "C:/book/正文/.md"])("拒绝不可用的普通草稿落点 %s", async (target) => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, STORED)
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    await expect(acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1", formalChapterPath: target, confirmed: true,
    }, { ...deps, writeFilesAtomic })).rejects.toThrow()
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(DRAFT_PATH)).toBe(STORED)
  })
})

describe("writeDraft（fs mock：目录创建两面 + 来源元数据两面）", () => {
  it("首次写入创建草稿目录并落盘来源元数据", async () => {
    fsState.files.clear()
    fsState.dirs.clear()
    const draft = await writeDraft("C:/book", "第01章", "正文。", {
      sourceConversationId: "c1",
      sourceMessageId: "m1",
    })
    expect(draft.id.startsWith("draft_")).toBe(true)
    expect(draft.chapterName).toBe("第01章")
    expect(draft.status).toBe("draft")
    expect(fsState.dirs.has("C:/book/.qm-drafts")).toBe(true)
    const stored = fsState.files.get(`C:/book/.qm-drafts/${draft.id}.md`) ?? ""
    expect(stored).toContain("source_conversation_id: c1")
    expect(stored).toContain("source_message_id: m1")
  })

  it("目录已存在时直接写入；无来源元数据则不写元数据行", async () => {
    fsState.files.clear()
    fsState.dirs.clear()
    fsState.dirs.add("C:/book/.qm-drafts")
    const draft = await writeDraft("C:/book", "第02章", "正文二。")
    expect(draft.sourceConversationId).toBeUndefined()
    const stored = fsState.files.get(`C:/book/.qm-drafts/${draft.id}.md`) ?? ""
    expect(draft.chapterName).toBe("第02章")
    expect(stored).not.toContain("source_conversation_id")
    expect(stored).not.toContain("source_message_id")
  })

  it("writeDraft 走 writeFileAtomic 原子落盘，不调用非原子 writeFile", async () => {
    fsState.files.clear()
    fsState.dirs.clear()
    fsState.writeFile.mockClear()
    fsState.writeFileAtomic.mockClear()
    const draft = await writeDraft("C:/book", "第04章", "原子草稿正文。")
    const expectedPath = `C:/book/.qm-drafts/${draft.id}.md`
    expect(fsState.writeFile).not.toHaveBeenCalled()
    expect(fsState.writeFileAtomic).toHaveBeenCalledExactlyOnceWith(
      expectedPath,
      fsState.files.get(expectedPath),
    )
  })
})

describe("listChapterDrafts 解析容错（坏文件跳过 + 字段缺省）", () => {
  const BAD_STATUS = `---
draft_id: bad_1
chapter_name: 坏章
status: bogus
created_at: not-a-number
source_conversation_id: c1
source_message_id: m1
---

正文`

  function seedMixed() {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    files.set("C:/book/.qm-drafts/junk.md", "plain text without frontmatter")
    files.set("C:/book/.qm-drafts/nodraftid.md", "---\nchapter_name: 无名章\nstatus: draft\ncreated_at: 5\n---\n\n正文")
    files.set("C:/book/.qm-drafts/nochapter.md", "---\ndraft_id: no_ch\nstatus: draft\ncreated_at: 5\n---\n\n正文")
    files.set("C:/book/.qm-drafts/bad_1.md", BAD_STATUS)
    files.set("C:/book/.qm-drafts/notes.txt", "not a draft")
    return { files, deps }
  }

  it("坏文件被跳过：无 frontmatter/无章节名/非 md 均不进入列表", async () => {
    const { deps } = seedMixed()
    const listed = await listChapterDrafts("C:/book", deps)
    const ids = listed.map((d) => d.id).sort()
    // draft_1（有效）+ nodraftid（回退文件名）+ bad_1（字段容错）；junk/nochapter/notes.txt 出局
    expect(ids).toEqual(["bad_1", "draft_1", "nodraftid"])
  })

  it("缺字段回退：无 draft_id 用文件名；非法 status/created_at 回退默认值；来源 id 保留", async () => {
    const { deps } = seedMixed()
    const listed = await listChapterDrafts("C:/book", deps)
    const bad = listed.find((d) => d.id === "bad_1")!
    expect(bad.status).toBe("draft")
    expect(Number.isFinite(bad.createdAt)).toBe(true)
    expect(bad.sourceConversationId).toBe("c1")
    expect(bad.sourceMessageId).toBe("m1")
  })

  it("缺 status 行回退 draft（?? 右侧）", async () => {
    const { deps, files } = memoryDeps()
    files.set("C:/book/.qm-drafts/ns_1.md", "---\ndraft_id: ns_1\nchapter_name: 素章\ncreated_at: 5\n---\n\n正文")
    const listed = await listChapterDrafts("C:/book", deps)
    expect(listed.find((d) => d.id === "ns_1")?.status).toBe("draft")
  })

  it("selectedFile 为空回退默认正式章路径", () => {
    expect(formalChapterPathForDraft("C:/book", "第01章", null)).toBe(
      "C:/book/wiki/chapters/第01章.md",
    )
  })

  it("草稿目录不存在返回空数组", async () => {
    const { deps } = memoryDeps()
    await expect(listChapterDrafts("C:/empty", deps)).resolves.toEqual([])
  })

  it("节点 path 为空时回退 dir/name 拼接读取", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    const pathless: DraftManagerDeps = {
      ...deps,
      listDirectory: async () => [{ name: "draft_1.md", path: "", is_dir: false }],
    }
    const listed = await listChapterDrafts("C:/book", pathless)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.content).toBe("# 第01章\n\n正文。")
  })

  it("只读 .qm-drafts 的直接文件项，文件名与 frontmatter ID 必须相符", async () => {
    const { files, deps } = memoryDeps()
    const mislabeled = "C:/book/.qm-drafts/mislabeled.md"
    files.set(DRAFT_PATH, STORED)
    files.set(mislabeled, STORED)
    const readFileAsBase64 = vi.fn(deps.readFileAsBase64)
    const listed = await listChapterDrafts("C:/book", {
      ...deps,
      readFileAsBase64,
      listDirectory: async () => [
        { name: "draft_1.md", path: DRAFT_PATH, is_dir: false },
        { name: "mislabeled.md", path: mislabeled, is_dir: false },
        { name: "foreign.md", path: "C:/other/foreign.md", is_dir: false },
        { name: "nested.md", path: "C:/book/.qm-drafts/nested/nested.md", is_dir: false },
        { name: "../outside.md", path: "", is_dir: false },
        { name: "folder.md", path: "C:/book/.qm-drafts/folder.md", is_dir: true },
      ],
    })
    expect(listed.map((draft) => draft.id)).toEqual(["draft_1"])
    expect(readFileAsBase64.mock.calls).toEqual([[DRAFT_PATH], [mislabeled]])
  })

  it("门控草稿路径复用同章的 wiki 或 QM 章节（含分卷子目录，#201.3）", () => {
    for (const dir of ["wiki", "QM"]) {
      const selected = `C:/book/${dir}/chapters/chapter-001.md`
      expect(formalChapterPathForDraft("C:/book", "第01章", selected, true)).toBe(selected)
    }
    expect(formalChapterPathForDraft("C:/book", "第01章", "C:/book/wiki/chapters/第一卷/第01章.md", true))
      .toBe("C:/book/wiki/chapters/第一卷/第01章.md")
    expect(formalChapterPathForDraft("C:/book", "第02章", "C:/book/QM/chapters/vol1/chapter-001.md", true))
      .toBe("C:/book/QM/chapters/vol1/chapter-002.md")
    for (const selected of ["C:/book/正文/第01章.md", "C:/book/wiki/chapters/第02章.md"]) {
      expect(formalChapterPathForDraft("C:/book", "第01章", selected, true))
        .toBe("C:/book/wiki/chapters/chapter-001.md")
    }
    expect(() => formalChapterPathForDraft("C:/book", "旧题", null, true)).toThrow("未绑定章号")
  })
})

describe("acceptChapterDraft 守卫分支（confirmed 恒抛不断言之外）", () => {
  it("章节名洗空后抛错", () => {
    expect(() => formalChapterPathForDraft("C:/book", "///", null)).toThrow("草稿没有章节名")
  })

  it("项目根为空抛错", () => {
    expect(() => formalChapterPathForDraft("", "第01章", null)).toThrow("没有项目")
  })

  it("找不到草稿抛错", async () => {
    const { deps } = memoryDeps()
    await expect(acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "ghost",
      formalChapterPath: "C:/book/正文/第01章.md",
      confirmed: true,
    }, deps)).rejects.toThrow("找不到草稿")
  })

  it("草稿正文为空抛错", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/empty_1.md", "---\ndraft_id: empty_1\nchapter_name: 空章\nstatus: draft\ncreated_at: 1\n---\n\n   \n")
    await expect(acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "empty_1",
      formalChapterPath: "C:/book/正文/空章.md",
      confirmed: true,
    }, deps)).rejects.toThrow("草稿没有正文")
  })

  it("父目录已存在时直接写入（ensureParent 早退）", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    deps.fileExists = async (path) =>
      files.has(path) || path === "C:/book/.qm-drafts" || path === "C:/book/正文"
    const result = await acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: "C:/book/正文/第01章.md",
      confirmed: true,
    }, deps)
    expect(result.formalChapterPath).toBe("C:/book/正文/第01章.md")
    expect(files.get("C:/book/正文/第01章.md")).toBe("---\ntype: chapter\nchapter_number: 1\nchapter_status: final\ntitle: \"第01章\"\n---\n\n# 第01章\n\n正文。")
  })

  it("祖父目录已存在时只建父目录", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", STORED)
    const created: string[] = []
    const wrapped: DraftManagerDeps = {
      ...deps,
      fileExists: async (path) => files.has(path) || path === "C:/book/.qm-drafts" || path === "C:/book",
      createDirectory: async (path) => {
        created.push(path)
      },
    }
    await acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: "C:/book/正文/第01章.md",
      confirmed: true,
    }, wrapped)
    expect(created).toEqual(["C:/book/正文"])
  })

  it("原生批次失败原样上抛，不报告采纳、不走单文件补写或 ingest", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, STORED.replace("source_conversation_id: manual", "source_conversation_id: mcp:deep-chapter"))
    const [draft] = await listChapterDrafts("C:/book", deps)
    await recordDraftAdoptionGate("C:/book", draft, "passed", deps)
    const originalDraft = files.get(DRAFT_PATH)
    const target = "C:/book/wiki/chapters/第01章.md"
    files.set(target, "旧正文")
    const failure = new Error("native batch readback verification failed")
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic).mockRejectedValueOnce(failure)
    const tainted: DraftManagerDeps = {
      ...deps,
      writeFilesAtomic,
      writeFile: vi.fn(deps.writeFile),
      writeFileAtomic: vi.fn(deps.writeFileAtomic),
    }
    const { llmConfig, novelConfig } = useWikiStore.getState()
    await expect(acceptDraftAndIngest({
      projectPath: "C:/book",
      formalChapterPath: target,
      novelConfig: { ...novelConfig, autoIngestOnSave: true },
      llmConfig: { ...llmConfig, provider: "openai", apiKey: "mock", model: "mock" },
      accept: async (formalChapterPath) => {
        await acceptChapterDraft({ projectPath: "C:/book", draftId: "draft_1", formalChapterPath, confirmed: true }, tainted)
      },
    })).rejects.toBe(failure)
    expect(writeFilesAtomic.mock.calls[0][0].map(([path]) => path)).toEqual([target, DRAFT_PATH])
    expect(tainted.writeFile).not.toHaveBeenCalled()
    expect(tainted.writeFileAtomic).not.toHaveBeenCalled()
    expect(files.get(target)).toBe("旧正文")
    expect(files.get(DRAFT_PATH)).toBe(originalDraft)
    expect(ingestChapter).not.toHaveBeenCalled()
  })

  it("只在锁内读取请求 ID 的文件，不扫描草稿目录", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, STORED)
    const listDirectory = vi.fn(deps.listDirectory).mockRejectedValueOnce(new Error("unrelated entry is unreadable"))
    const readFileAsBase64 = vi.fn(deps.readFileAsBase64)
    const target = "C:/book/正文/第01章.md"
    await expect(acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1", formalChapterPath: target, confirmed: true,
    }, { ...deps, listDirectory, readFileAsBase64 })).resolves.toEqual({ formalChapterPath: target })
    expect(listDirectory).not.toHaveBeenCalled()
    expect(readFileAsBase64.mock.calls).toEqual([[DRAFT_PATH]])
  })

  it("请求文件中的 ID 不同，不能写正式章或更新任一草稿", async () => {
    const { files, deps } = memoryDeps()
    const wrongId = STORED.replace("draft_1", "draft_2")
    files.set(DRAFT_PATH, wrongId)
    files.set("C:/book/.qm-drafts/draft_2.md", wrongId)
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    const target = "C:/book/正文/第01章.md"
    await expect(acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1", formalChapterPath: target, confirmed: true,
    }, { ...deps, writeFilesAtomic })).rejects.toThrow("找不到草稿")
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(DRAFT_PATH)).toBe(wrongId)
    expect(files.has(target)).toBe(false)
  })

  it("已有目标不是 UTF-8 时不以有损解码内容覆盖它", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, STORED)
    const target = "C:/book/正文/第01章.md"
    files.set(target, "占位以模拟目标存在")
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    await expect(acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1", formalChapterPath: target,
      confirmed: true,
    }, {
      ...deps,
      writeFilesAtomic,
      readFileAsBase64: (path) => path === target
        ? Promise.resolve({ base64: Buffer.from([0xff]).toString("base64"), mimeType: "text/markdown" })
        : deps.readFileAsBase64(path),
    })).rejects.toThrow()
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(DRAFT_PATH)).toBe(STORED)
  })
})

describe("draft adoption gate (A01)", () => {
  const TARGET = "C:/book/wiki/chapters/第01章.md"
  const MCP_STORED = `---
draft_id: draft_1
chapter_name: 第01章
status: draft
created_at: 10
source_conversation_id: mcp:external-agent
---

# 第01章

正文。`

  it("既有非 final 正式章表头在普通采纳时自动升级为 final（保留 BOM/CRLF/引号/注释），非章节普通页原样保留", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", MCP_STORED.replace("mcp:external-agent", "manual"))
    const header = "\uFEFF---\r\ntype: chapter\r\nchapter_number: '1'\r\nchapter_status: 'draft' # 保留备注\r\n---\r\n\r\n"
    files.set(TARGET, `${header}旧正文。`)
    await acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1",
      formalChapterPath: TARGET, confirmed: true,
    }, deps)
    expect(files.get(TARGET)).toBe(`${header.replace("'draft'", "'final'")}# 第01章\n\n正文。`)

    // 非章节普通页（无 type: chapter 且无 chapter_number）保持原 frontmatter 不升级
    const noteTarget = "C:/book/wiki/notes/随笔.md"
    const noteHeader = "---\ntype: note\ntitle: \"随笔\"\n---\n\n"
    files.set("C:/book/.qm-drafts/draft_note.md", "---\ndraft_id: draft_note\nchapter_name: 随笔\nsource_conversation_id: manual\nstatus: draft\ncreated_at: 10\n---\n\n新随笔正文。")
    files.set(noteTarget, `${noteHeader}旧随笔。`)
    await acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_note",
      formalChapterPath: noteTarget, confirmed: true,
    }, deps)
    expect(files.get(noteTarget)).toBe(`${noteHeader}新随笔正文。`)
  })

  it("绑定草稿章号与既有目标正整数章号不一致时拒绝且目标不变", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", MCP_STORED)
    const drafts = await listChapterDrafts("C:/book", deps)
    await recordDraftAdoptionGate("C:/book", drafts[0], "passed", deps)
    const existing = "---\ntype: chapter\nchapter_number: '2'\nchapter_status: final\n---\n\n旧正文。"
    files.set(TARGET, existing)
    await expect(acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1",
      formalChapterPath: TARGET, confirmed: true,
    }, deps)).rejects.toThrow()
    expect(files.get(TARGET)).toBe(existing)
  })

  it.each([
    ["分层目录之外", "C:/book/wiki/memory/chapter-001.md", 1, "direct chapter file"],
    ["草稿目录内文件", "C:/book/wiki/chapters/.qm-drafts/chapter-001.md", 1, "direct chapter file"],
    ["文件名与表头冲突", "C:/book/QM/chapters/chapter-002.md", 1, "草稿与目标章节号不一致"],
    ["无效规范文件名被表头掩盖", "C:/book/QM/chapters/chapter-9007199254740992.md", 1, "草稿与目标章节号不一致"],
    ["表头未绑定章号", "C:/book/QM/chapters/chapter-001.md", undefined, "草稿与目标章节号不一致"],
    ["文件名和表头都没有身份", "C:/book/wiki/chapters/旧题.md", undefined, "草稿与目标章节号不一致"],
  ] as const)("门控草稿拒绝 %s", async (_label, target, chapterNumber, error) => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, MCP_STORED)
    const [draft] = await listChapterDrafts("C:/book", deps)
    await recordDraftAdoptionGate("C:/book", draft, "passed", deps)
    const originalDraft = files.get(DRAFT_PATH)
    const originalTarget = `---\ntype: chapter\n${chapterNumber ? `chapter_number: ${chapterNumber}\n` : ""}---\n\n旧文`
    files.set(target, originalTarget)
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    await expect(acceptChapterDraft({
      projectPath: "C:/book", draftId: draft.id, formalChapterPath: target, confirmed: true,
    }, { ...deps, writeFilesAtomic })).rejects.toThrow(error)
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(target)).toBe(originalTarget)
    expect(files.get(DRAFT_PATH)).toBe(originalDraft)
  })

  it("mcp 草稿无回执时 confirmed 采纳在正式写入前被拒", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", MCP_STORED)
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)

    const drafts = await listChapterDrafts("C:/book", deps)
    expect(drafts[0].adoptionGate).toEqual({ status: "unassessed" })
    await expect(acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1",
      formalChapterPath: TARGET, confirmed: true,
    }, { ...deps, writeFilesAtomic })).rejects.toThrow()
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(TARGET)).toBeUndefined()
  })

  it("旧版 CRLF 草稿复核原样后，仅显式确认才提交原文及既有计划章的 final 表头", async () => {
    const { files, deps } = memoryDeps()
    const body = "\r\n\r\n  第一行  \r\n第二行\r\n"
    const legacy = `\uFEFF${MCP_STORED.slice(0, MCP_STORED.indexOf("# 第01章")).replace(/\n/g, "\r\n")}${body}`
    const target = "C:/book/QM/chapters/chapter-001.md"
    const header = "\uFEFF---\r\ntype: chapter\r\nchapter_number: 1\r\nchapter_status: 'planned' # 保留备注\r\ntitle: \"旧题\"\r\n---\r\n\r\n"
    const original = `${header}# 旧章骨架\r\n`
    files.set(DRAFT_PATH, legacy)
    files.set(target, original)
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    const readFileAsBase64 = vi.fn(deps.readFileAsBase64)
    const verifiedDeps = { ...deps, writeFilesAtomic, readFileAsBase64 }
    const drafts = await listChapterDrafts("C:/book", deps)
    expect(drafts[0].content).toBe(body)
    expect(drafts[0].adoptionGate).toEqual({ status: "unassessed" })
    await recordDraftAdoptionGate("C:/book", drafts[0], "passed", deps)
    expect(files.get(DRAFT_PATH)).toContain("adoption_gate: passed")
    expect(files.get(DRAFT_PATH)).toContain("reviewed_body_sha256:")
    const reviewedDraft = files.get(DRAFT_PATH)

    await expect(acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1",
      formalChapterPath: target, confirmed: false,
    }, verifiedDeps)).rejects.toThrow("采纳草稿必须先确认")
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(target)).toBe(original)

    const result = await acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1",
      formalChapterPath: "C:\\book\\QM\\chapters\\chapter-001.md", confirmed: true,
      expectedDraftContent: drafts[0].content,
    }, verifiedDeps)
    expect(result.formalChapterPath).toBe(target)
    expect(readFileAsBase64.mock.calls).toEqual([[DRAFT_PATH], [target]])
    const nextFormal = `${header.replace("'planned'", "'final'")}${body}`
    expect(writeFilesAtomic).toHaveBeenCalledExactlyOnceWith([
      [target, nextFormal],
      [DRAFT_PATH, expect.stringContaining(`status: saved\n`)],
    ], [original, reviewedDraft])
    expect(files.get(target)).toBe(nextFormal)
    expect((await listChapterDrafts("C:/book", deps))[0]).toMatchObject({ content: body, status: "saved" })
  })

  it.each([
    ["正文", "正文。", "编辑后的正文。"],
    ["同一章号的标签", '"第01章"', '"第01章 修订标题"'],
  ])("回执后%s被改动 → passed 降级 unassessed，confirmed 仍被拒", async (_field, before, after) => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", MCP_STORED)
    const drafts = await listChapterDrafts("C:/book", deps)
    await recordDraftAdoptionGate("C:/book", drafts[0], "passed", deps)

    const modified = files.get(DRAFT_PATH)!.replace(before, after)
    files.set(DRAFT_PATH, modified)
    const reread = await listChapterDrafts("C:/book", deps)
    expect(reread[0].adoptionGate).toEqual({ status: "unassessed" })
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    await expect(acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1",
      formalChapterPath: TARGET, confirmed: true,
      expectedDraftContent: reread[0].content,
    }, { ...deps, writeFilesAtomic })).rejects.toThrow()
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(TARGET)).toBeUndefined()
    expect(files.get(DRAFT_PATH)).toBe(modified)
  })

  it("内容变化后的陈旧复核无法持久化回执", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_1.md", MCP_STORED)
    const listed = await listChapterDrafts("C:/book", deps)
    files.set("C:/book/.qm-drafts/draft_1.md", MCP_STORED.replace("正文。", "已改写的正文。"))
    await expect(recordDraftAdoptionGate("C:/book", listed[0], "passed", deps))
      .rejects.toThrow("Draft changed during review; run the checks again")
    expect(files.get("C:/book/.qm-drafts/draft_1.md")).toContain("已改写的正文。")
    expect(files.get("C:/book/.qm-drafts/draft_1.md")).not.toContain("adoption_gate: passed")
  })

  it.each(["partial: true", "adoption_gate: blocked"])("同一正文收到新元数据 %s 后拒绝旧复核", async (metadata) => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, MCP_STORED)
    const [draft] = await listChapterDrafts("C:/book", deps)
    const modified = MCP_STORED.replace("mcp:external-agent\n", `mcp:external-agent\n${metadata}\n`)
    files.set(DRAFT_PATH, modified)
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    await expect(recordDraftAdoptionGate("C:/book", draft, "passed", { ...deps, writeFilesAtomic }))
      .rejects.toThrow("Draft changed during review")
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(DRAFT_PATH)).toBe(modified)
  })

  it("旧版未编号托管草稿的摘要即使匹配，也不能恢复或重新写入 passed", async () => {
    const { files, deps } = memoryDeps()
    const name = "续写当前故事"
    const body = "# 第01章\n\n正文。"
    const digest = await computeCheckpointDigest(JSON.stringify([name, body]))
    const unknown = MCP_STORED.replace("chapter_name: 第01章", `chapter_name: ${name}`)
      .replace("mcp:external-agent\n", `mcp:external-agent\nadoption_gate: passed\nreviewed_body_sha256: ${digest}\n`)
    files.set(DRAFT_PATH, unknown)
    const [draft] = await listChapterDrafts("C:/book", deps)
    expect(draft.adoptionGate).toEqual({ status: "unassessed" })
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    await expect(recordDraftAdoptionGate("C:/book", draft, "passed", { ...deps, writeFilesAtomic }))
      .rejects.toThrow("未绑定章号")
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    await expect(acceptChapterDraft({
      projectPath: "C:/book", draftId: draft.id, formalChapterPath: TARGET, confirmed: true,
    }, deps)).rejects.toThrow("未绑定章号")
    expect(files.get(DRAFT_PATH)).toBe(unknown)
    expect(files.has(TARGET)).toBe(false)
  })

  it("截断标记盖过 passed，不能为截断稿写通过回执", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, MCP_STORED)
    const [before] = await listChapterDrafts("C:/book", deps)
    await recordDraftAdoptionGate("C:/book", before, "passed", deps)
    const partial = files.get(DRAFT_PATH)!.replace("mcp:external-agent\n", "mcp:external-agent\npartial: true\n")
    files.set(DRAFT_PATH, partial)
    const [draft] = await listChapterDrafts("C:/book", deps)
    expect(draft.adoptionGate).toEqual({ status: "partial" })
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    await expect(recordDraftAdoptionGate("C:/book", draft, "passed", { ...deps, writeFilesAtomic })).rejects.toThrow()
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(DRAFT_PATH)).toBe(partial)
  })

  it("单文件回执读回不一致时复核可见失败", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, MCP_STORED)
    const [draft] = await listChapterDrafts("C:/book", deps)
    const writeFilesAtomic = vi.fn(async () => undefined)
    await expect(recordDraftAdoptionGate("C:/book", draft, "passed", { ...deps, writeFilesAtomic }))
      .rejects.toThrow("Could not verify the draft review receipt")
    expect(writeFilesAtomic).toHaveBeenCalledExactlyOnceWith(
      [[DRAFT_PATH, expect.stringContaining("adoption_gate: passed")]],
      [MCP_STORED],
    )
    expect(files.get(DRAFT_PATH)).toBe(MCP_STORED)
  })

  it("mcp:chapter.write / main-control:* / director:* / 缺失 source 的草稿默认 fail-closed 为 unassessed；仅 user:*/manual 免门控且支持首次挂载 passed", async () => {
    const { files, deps } = memoryDeps()
    for (const source of [
      "mcp:chapter.write",
      "mcp:draft.patch",
      "main-control:write_chapter",
      "director:first-chapter",
      "main-control:deep-chapter",
      "acp:sess-1",
    ]) {
      files.set(DRAFT_PATH, MCP_STORED.replace("mcp:external-agent", source))
      const drafts = await listChapterDrafts("C:/book", deps)
      expect(drafts[0]?.adoptionGate).toEqual({ status: "unassessed" })
      await expect(acceptChapterDraft({
        projectPath: "C:/book", draftId: "draft_1",
        formalChapterPath: TARGET, confirmed: true,
      }, deps)).rejects.toThrow()
    }

    // 缺少 source_conversation_id 且缺少 adoption_gate 时也严格 fail-closed
    const noSource = MCP_STORED.replace("source_conversation_id: mcp:external-agent\n", "")
    files.set(DRAFT_PATH, noSource)
    const [untagged] = await listChapterDrafts("C:/book", deps)
    expect(untagged?.adoptionGate).toEqual({ status: "unassessed" })
    await expect(acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1",
      formalChapterPath: TARGET, confirmed: true,
    }, deps)).rejects.toThrow()

    // 经过 recordDraftAdoptionGate 后 mcp:chapter.write 可安全采纳
    files.set(DRAFT_PATH, MCP_STORED.replace("mcp:external-agent", "mcp:chapter.write"))
    const [pendingMcp] = await listChapterDrafts("C:/book", deps)
    await recordDraftAdoptionGate("C:/book", pendingMcp!, "passed", deps)
    const result = await acceptChapterDraft({
      projectPath: "C:/book", draftId: "draft_1",
      formalChapterPath: TARGET, confirmed: true,
    }, deps)
    expect(result.formalChapterPath).toBe(TARGET)
    expect(files.get(TARGET)).toContain("正文。")

    // 显式 user:editor 初始无门控，且 recordDraftAdoptionGate 首次为其写入 passed 不抛 TypeError
    files.set(DRAFT_PATH, MCP_STORED.replace("mcp:external-agent", "user:editor"))
    const [userDraft] = await listChapterDrafts("C:/book", deps)
    expect(userDraft?.adoptionGate).toBeUndefined()
    await recordDraftAdoptionGate("C:/book", userDraft!, "passed", deps)
    const [gatedUserDraft] = await listChapterDrafts("C:/book", deps)
    expect(gatedUserDraft?.adoptionGate?.status).toBe("passed")
  })
  it("passed 回执绑定章节名+正文原样（含前导空白），任一侧改动即降级", async () => {
    fsState.files.clear()
    fsState.dirs.clear()
    const body = "\r\n\r\n  Drizzle  \n\r\n"
    const draft = await writeDraft("C:/book", "第09章", body, {
      sourceConversationId: "mcp:deep-chapter",
      adoptionGate: "passed",
    })
    const stored = fsState.files.get(`C:/book/.qm-drafts/${draft.id}.md`)!
    expect(stored).toContain("adoption_gate: passed")
    const listed = await listChapterDrafts("C:/book")
    const found = listed.find((d) => d.id === draft.id)!
    expect(found.content).toBe(body)
    expect(found.adoptionGate?.status).toBe("passed")

    // 章节名改动 ⇒ 摘要不匹配 ⇒ 降级 unassessed
    fsState.files.set(`C:/book/.qm-drafts/${draft.id}.md`, stored.replace('"第09章"', '"第09章 "'))
    expect((await listChapterDrafts("C:/book")).find((d) => d.id === draft.id)!.adoptionGate?.status).toBe("unassessed")

    // 正文改动 ⇒ 同样降级
    fsState.files.set(`C:/book/.qm-drafts/${draft.id}.md`, stored.replace("Drizzle", "Drizzle!"))
    expect((await listChapterDrafts("C:/book")).find((d) => d.id === draft.id)!.adoptionGate?.status).toBe("unassessed")
  })

  it.each(["续写", "第0章", "第9007199254740992章"])("写入器不为非安全显式章号 %s 签发 passed", async (name) => {
    const draft = await writeDraft("C:/book", name, "完整正文", {
      sourceConversationId: "mcp:deep-chapter", adoptionGate: "passed",
    })
    expect(draft.adoptionGate).toEqual({ status: "unassessed" })
    expect(fsState.files.get(`C:/book/.qm-drafts/${draft.id}.md`)).not.toContain("reviewed_body_sha256:")
  })

  it.each([
    ["draft", "chapter_status: draft", "chapter_status: final"],
    ["revised", "chapter_status: \"revised\" # 审校备注", "chapter_status: \"final\" # 审校备注"],
    ["outline", "chapter_status:   'outline'", "chapter_status:   'final'"],
    ["archived", "chapter_status: archived", "chapter_status: final"],
  ] as const)("门控采纳将既有 %s 表头升级为 final 并保留 BOM/CRLF/引号/注释", async (_label, beforeLine, afterLine) => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, MCP_STORED)
    const [draft] = await listChapterDrafts("C:/book", deps)
    await recordDraftAdoptionGate("C:/book", draft, "passed", deps)
    const target = "C:/book/wiki/chapters/chapter-001.md"
    const existingHeader = `\uFEFF---\r\ntype: chapter\r\nchapter_number: 1\r\n${beforeLine}\r\n---\r\n\r\n`
    files.set(target, `${existingHeader}旧正文。`)

    await acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: target,
      confirmed: true,
    }, deps)

    const expectedHeader = `\uFEFF---\r\ntype: chapter\r\nchapter_number: 1\r\n${afterLine}\r\n---\r\n\r\n`
    expect(files.get(target)).toBe(`${expectedHeader}# 第01章\n\n正文。`)
  })

  it("门控采纳遇缺少 chapter_status 的既有表头（BOM+CRLF）自动插入 final", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, MCP_STORED)
    const [draft] = await listChapterDrafts("C:/book", deps)
    await recordDraftAdoptionGate("C:/book", draft, "passed", deps)
    const target = "C:/book/wiki/chapters/chapter-001.md"
    const existing = "\uFEFF---\r\ntype: chapter\r\nchapter_number: 1\r\ntitle: \"旧题\"\r\n---\r\n\r\n旧正文。"
    files.set(target, existing)

    await acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: target,
      confirmed: true,
    }, deps)

    expect(files.get(target)).toBe(
      "\uFEFF---\r\ntype: chapter\r\nchapter_number: 1\r\ntitle: \"旧题\"\r\nchapter_status: final\r\n---\r\n\r\n# 第01章\n\n正文。",
    )
  })

  it("门控采纳遇非法 chapter_status: custom 时 fail-loud 拒绝且不写盘", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, MCP_STORED)
    const [draft] = await listChapterDrafts("C:/book", deps)
    await recordDraftAdoptionGate("C:/book", draft, "passed", deps)
    const reviewedDraft = files.get(DRAFT_PATH)
    const target = "C:/book/wiki/chapters/chapter-001.md"
    const existing = "---\ntype: chapter\nchapter_number: 1\nchapter_status: custom\n---\n\n旧正文。"
    files.set(target, existing)
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)

    await expect(acceptChapterDraft({
      projectPath: "C:/book",
      draftId: "draft_1",
      formalChapterPath: target,
      confirmed: true,
    }, { ...deps, writeFilesAtomic })).rejects.toThrow("Could not finalize the existing chapter header")

    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(target)).toBe(existing)
    expect(files.get(DRAFT_PATH)).toBe(reviewedDraft)
  })

  it("recordDraftAdoptionGate 缺少批量原子写入器时 fail-loud 拒绝", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, MCP_STORED)
    const [draft] = await listChapterDrafts("C:/book", deps)
    const { writeFilesAtomic: _omitted, ...withoutBatch } = deps

    await expect(recordDraftAdoptionGate("C:/book", draft, "passed", withoutBatch))
      .rejects.toThrow("Draft review receipt requires a verified batch writer")
    expect(files.get(DRAFT_PATH)).toBe(MCP_STORED)
  })

  it("recordDraftAdoptionGate 遭遇并发改写时 CAS 拒写并保留外部竞写字节", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, MCP_STORED)
    const [draft] = await listChapterDrafts("C:/book", deps)
    const concurrentBytes = MCP_STORED.replace("正文。", "并发外部改写正文。")
    const baseRead = deps.readFileAsBase64
    let injected = false
    const racingDeps: DraftManagerDeps = {
      ...deps,
      readFileAsBase64: async (path) => {
        const res = await baseRead(path)
        if (!injected && path === DRAFT_PATH) {
          // 锁内读出原基线后、CAS 写入前被外部改写。
          injected = true
          files.set(DRAFT_PATH, concurrentBytes)
        }
        return res
      },
    }

    await expect(recordDraftAdoptionGate("C:/book", draft, "passed", racingDeps))
      .rejects.toThrow("changed before staging")
    expect(files.get(DRAFT_PATH)).toBe(concurrentBytes)
  })
})

describe("R2-W01 契约 1：getDraftGateStatus / discardChapterDraft / 字典序双锁", () => {
  it("getDraftGateStatus 真值表与 draftNeedsGateReview 委托完全一致", () => {
    expect(getDraftGateStatus({ partial: true, adoptionGate: { status: "passed" } })).toBe("partial")
    expect(getDraftGateStatus({ adoptionGate: { status: "partial" } })).toBe("partial")
    expect(getDraftGateStatus({ adoptionGate: undefined })).toBe("passed")
    expect(getDraftGateStatus({ adoptionGate: { status: "passed" } })).toBe("passed")
    expect(getDraftGateStatus({ adoptionGate: { status: "blocked" } })).toBe("blocked")
    expect(getDraftGateStatus({ adoptionGate: { status: "manual_review" } })).toBe("manual_review")
    expect(getDraftGateStatus({ adoptionGate: { status: "unassessed" } })).toBe("unassessed")
    expect(getDraftGateStatus({ adoptionGate: { status: "unknown_state" as never } })).toBe("unassessed")

    expect(draftNeedsGateReview({ adoptionGate: undefined })).toBe(false)
    expect(draftNeedsGateReview({ adoptionGate: { status: "passed" } })).toBe(false)
    expect(draftNeedsGateReview({ partial: true, adoptionGate: { status: "passed" } })).toBe(true)
    expect(draftNeedsGateReview({ adoptionGate: { status: "blocked" } })).toBe(true)
    expect(draftNeedsGateReview({ adoptionGate: { status: "unknown_state" as never } })).toBe(true)
  })

  it("discardChapterDraft 原子原位标废 status: failed，不删文件，拒绝非法 ID 与已采纳草稿", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, STORED)
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    const trackedDeps: DraftManagerDeps = { ...deps, writeFilesAtomic }

    await discardChapterDraft("C:/book", "draft_1", trackedDeps)
    expect(writeFilesAtomic).toHaveBeenCalledTimes(1)
    expect(writeFilesAtomic).toHaveBeenCalledWith(
      [[DRAFT_PATH, expect.stringContaining("status: failed")]],
      [STORED],
    )
    expect(files.has(DRAFT_PATH)).toBe(true)
    const [reread] = await listChapterDrafts("C:/book", trackedDeps)
    expect(reread?.status).toBe("failed")

    // 幂等：已 failed 再次丢弃不重复写盘
    await discardChapterDraft("C:/book", "draft_1", trackedDeps)
    expect(writeFilesAtomic).toHaveBeenCalledTimes(1)

    // 非法 draftId 与缺失草稿拒绝
    await expect(discardChapterDraft("C:/book", "../evil", trackedDeps)).rejects.toThrow("Invalid draft identifier")
    await expect(discardChapterDraft("C:/book", "missing_id", trackedDeps)).rejects.toThrow("找不到草稿")

    // 已采纳（status: saved）草稿禁止丢弃
    files.set("C:/book/.qm-drafts/saved_1.md", STORED.replace("draft_1", "saved_1").replace("status: draft", "status: saved"))
    await expect(discardChapterDraft("C:/book", "saved_1", trackedDeps)).rejects.toThrow()
  })

  it("acceptChapterDraft 并发采纳同一正式章按字典序双锁串行执行且无死锁", async () => {
    const { files, deps } = memoryDeps()
    files.set("C:/book/.qm-drafts/draft_a.md", STORED.replace("draft_1", "draft_a").replace("正文。", "正文A。"))
    files.set("C:/book/.qm-drafts/draft_b.md", STORED.replace("draft_1", "draft_b").replace("正文。", "正文B。"))
    const target = "C:/book/wiki/chapters/第01章.md"
    const order: string[] = []
    const serializedDeps: DraftManagerDeps = {
      ...deps,
      writeFilesAtomic: async (batch, expected) => {
        order.push(batch[0][1].includes("正文A") ? "A" : "B")
        await new Promise((resolve) => setTimeout(resolve, 10))
        await deps.writeFilesAtomic!(batch, expected)
      },
    }

    await Promise.all([
      acceptChapterDraft({ projectPath: "C:/book", draftId: "draft_a", formalChapterPath: target, confirmed: true }, serializedDeps),
      acceptChapterDraft({ projectPath: "C:/book", draftId: "draft_b", formalChapterPath: target, confirmed: true }, serializedDeps),
    ])

    expect(order).toEqual(["A", "B"])
    expect(files.get(target)).toContain("正文B。")
    expect(files.get("C:/book/.qm-drafts/draft_a.md")).toContain("status: saved")
    expect(files.get("C:/book/.qm-drafts/draft_b.md")).toContain("status: saved")
  })

  it("NON_BLOCKING-2：已 discardChapterDraft 标废（status: failed）的草稿禁止再采纳或写入门控回执", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, STORED)
    await discardChapterDraft("C:/book", "draft_1", deps)

    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)
    const trackedDeps: DraftManagerDeps = { ...deps, writeFilesAtomic }
    const formalPath = "C:/book/wiki/chapters/第01章.md"

    // 1) 普通草稿标废后拒绝 acceptChapterDraft
    await expect(
      acceptChapterDraft(
        { projectPath: "C:/book", draftId: "draft_1", formalChapterPath: formalPath, confirmed: true },
        trackedDeps,
      ),
    ).rejects.toThrow("草稿已丢弃，不能采纳")
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.has(formalPath)).toBe(false)

    // 2) 已通过门控（passed）的草稿标废后同样拒绝 acceptChapterDraft 与 recordDraftAdoptionGate
    const gatedPath = "C:/book/.qm-drafts/draft_gated.md"
    const gatedStored = [
      "---",
      "draft_id: draft_gated",
      "chapter_name: 第01章",
      "status: draft",
      "created_at: 10",
      "adoption_gate: unassessed",
      "---",
      "",
      "# 第01章",
      "",
      "门控正文。",
    ].join("\n")
    files.set(gatedPath, gatedStored)
    const [initialGated] = (await listChapterDrafts("C:/book", deps)).filter((d) => d.id === "draft_gated")
    await recordDraftAdoptionGate("C:/book", initialGated!, "passed", deps)
    const [passedGated] = (await listChapterDrafts("C:/book", deps)).filter((d) => d.id === "draft_gated")
    expect(passedGated?.adoptionGate?.status).toBe("passed")

    const gatedFormalPath = "C:/book/wiki/chapters/chapter-001.md"
    await discardChapterDraft("C:/book", "draft_gated", deps)

    await expect(
      acceptChapterDraft(
        { projectPath: "C:/book", draftId: "draft_gated", formalChapterPath: gatedFormalPath, confirmed: true },
        trackedDeps,
      ),
    ).rejects.toThrow("草稿已丢弃，不能采纳")
    await expect(
      recordDraftAdoptionGate("C:/book", passedGated!, "passed", trackedDeps),
    ).rejects.toThrow("Draft changed during review; run the checks again")
    const [rereadGated] = (await listChapterDrafts("C:/book", deps)).filter((d) => d.id === "draft_gated")
    expect(rereadGated?.status).toBe("failed")
    await expect(
      recordDraftAdoptionGate("C:/book", rereadGated!, "passed", trackedDeps),
    ).rejects.toThrow("Draft changed during review; run the checks again")
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.has(gatedFormalPath)).toBe(false)
    expect(files.get(gatedPath)).toContain("status: failed")
  })
})

describe("draft revision chain metadata (P2-B1)", () => {
  it("writeDraft 写入 parentDraftId 与 revisionRound 时正确持久化并经 listChapterDrafts 无损回读", async () => {
    fsState.files.clear()
    fsState.dirs.clear()
    const created = await writeDraft("C:/book", "第05章", "修补后的正文内容。", {
      sourceConversationId: "mcp:draft.patch",
      parentDraftId: "draft_root_01",
      revisionRound: 2,
    })

    const draftPath = `C:/book/.qm-drafts/${created.id}.md`
    const raw = fsState.files.get(draftPath) ?? ""
    expect(raw).toContain("parent_draft_id: draft_root_01")
    expect(raw).toContain("revision_round: 2")
    expect(raw).not.toContain("adoption_gate:")

    const { files, deps } = memoryDeps()
    files.set(draftPath, raw)
    const listed = await listChapterDrafts("C:/book", deps)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.id).toBe(created.id)
    expect(listed[0]?.parentDraftId).toBe("draft_root_01")
    expect(listed[0]?.revisionRound).toBe(2)
    expect(listed[0]?.adoptionGate).toEqual({ status: "unassessed" })
  })

  it("writeDraft 不传 parentDraftId/revisionRound 时输出零新增 frontmatter 行（与既有调用者零 diff）", async () => {
    fsState.files.clear()
    fsState.dirs.clear()
    const created = await writeDraft("C:/book", "第06章", "普通草稿正文。", {
      sourceConversationId: "mcp:draft.write",
    })

    const draftPath = `C:/book/.qm-drafts/${created.id}.md`
    const raw = fsState.files.get(draftPath) ?? ""
    expect(raw).not.toContain("parent_draft_id:")
    expect(raw).not.toContain("revision_round:")

    const { files, deps } = memoryDeps()
    files.set(draftPath, raw)
    const [loaded] = await listChapterDrafts("C:/book", deps)
    expect(loaded?.parentDraftId).toBeUndefined()
    expect(loaded?.revisionRound).toBeUndefined()
  })

  it("parseStoredDraft 静默忽略畸形 parent_draft_id 与非法 revision_round（不影响草稿读取与门控解析）", async () => {
    const { files, deps } = memoryDeps()
    const cases: Array<{ id: string; parent: string; round: string }> = [
      { id: "draft_bad_1", parent: "../escape", round: "0" },
      { id: "draft_bad_2", parent: "bad space", round: "-3" },
      { id: "draft_bad_3", parent: "draft_ok_3", round: "1.5" },
      { id: "draft_bad_4", parent: "draft_ok_4", round: "true" },
      { id: "draft_bad_5", parent: "draft_ok_5", round: "abc" },
    ]
    for (const c of cases) {
      files.set(
        `C:/book/.qm-drafts/${c.id}.md`,
        [
          "---",
          `draft_id: ${c.id}`,
          "chapter_name: 第07章",
          "status: draft",
          "created_at: 100",
          `parent_draft_id: ${c.parent}`,
          `revision_round: ${c.round}`,
          "adoption_gate: unassessed",
          "---",
          "",
          "正文内容。",
        ].join("\n"),
      )
    }

    const listed = await listChapterDrafts("C:/book", deps)
    expect(listed).toHaveLength(5)

    const byId = new Map(listed.map((d) => [d.id, d]))
    expect(byId.get("draft_bad_1")?.parentDraftId).toBeUndefined()
    expect(byId.get("draft_bad_1")?.revisionRound).toBeUndefined()
    expect(byId.get("draft_bad_1")?.adoptionGate?.status).toBe("unassessed")

    expect(byId.get("draft_bad_2")?.parentDraftId).toBeUndefined()
    expect(byId.get("draft_bad_2")?.revisionRound).toBeUndefined()

    expect(byId.get("draft_bad_3")?.parentDraftId).toBe("draft_ok_3")
    expect(byId.get("draft_bad_3")?.revisionRound).toBeUndefined()

    expect(byId.get("draft_bad_4")?.parentDraftId).toBe("draft_ok_4")
    expect(byId.get("draft_bad_4")?.revisionRound).toBeUndefined()

    expect(byId.get("draft_bad_5")?.parentDraftId).toBe("draft_ok_5")
    expect(byId.get("draft_bad_5")?.revisionRound).toBeUndefined()
  })

  it("writeDraft 传入畸形 parentDraftId 或非法 revisionRound 时不写出非法 frontmatter 字段", async () => {
    fsState.files.clear()
    fsState.dirs.clear()
    const created = await writeDraft("C:/book", "第08章", "正文。", {
      parentDraftId: "../bad/id",
      revisionRound: 0,
    })
    const draftPath = `C:/book/.qm-drafts/${created.id}.md`
    const raw = fsState.files.get(draftPath) ?? ""
    expect(raw).not.toContain("parent_draft_id:")
    expect(raw).not.toContain("revision_round:")
  })

  it("W2-3: markChapterDraftSaved 原位原子更新 status: saved，已保存幂等，已废弃与非法 ID 拒绝", async () => {
    const files = new Map<string, string>()
    files.set(
      "C:/book/.qm-drafts/draft_camp_1.md",
      [
        "---",
        "draft_id: draft_camp_1",
        "chapter_name: \"第01章\"",
        "status: draft",
        "created_at: 100",
        "adoption_gate: unassessed",
        "---",
        "",
        "正文内容。",
      ].join("\n"),
    )
    const writeFilesAtomic = vi.fn(async (batch: Array<[string, string]>) => {
      for (const [p, c] of batch) files.set(p, c)
    })
    const deps: DraftManagerDeps = {
      fileExists: async (p) => files.has(p),
      createDirectory: async () => undefined,
      writeFile: async (p, c) => { files.set(p, c) },
      writeFileAtomic: async (p, c) => { files.set(p, c) },
      readFile: async (p) => {
        const val = files.get(p)
        if (val === undefined) throw new Error(`ENOENT: ${p}`)
        return val
      },
      listDirectory: async () => [],
      readFileAsBase64: async (p) => {
        const val = files.get(p)
        if (val === undefined) throw new Error(`ENOENT: ${p}`)
        return { base64: Buffer.from(val, "utf8").toString("base64"), mimeType: "text/markdown" }
      },
      writeFilesAtomic,
    }

    await markChapterDraftSaved("C:/book", "draft_camp_1", deps)
    expect(writeFilesAtomic).toHaveBeenCalledTimes(1)
    expect(files.get("C:/book/.qm-drafts/draft_camp_1.md")).toContain("status: saved")

    // 幂等：已 saved 再次调用不重复写盘
    await markChapterDraftSaved("C:/book", "draft_camp_1", deps)
    expect(writeFilesAtomic).toHaveBeenCalledTimes(1)

    // 已标废草稿禁止转为 saved
    files.set(
      "C:/book/.qm-drafts/draft_failed.md",
      files.get("C:/book/.qm-drafts/draft_camp_1.md")!
        .replace("draft_camp_1", "draft_failed")
        .replace("status: saved", "status: failed"),
    )
    await expect(markChapterDraftSaved("C:/book", "draft_failed", deps)).rejects.toThrow("草稿已丢弃")

    // 缺失草稿与非法 ID 拒绝
    await expect(markChapterDraftSaved("C:/book", "missing_draft", deps)).rejects.toThrow("找不到草稿")
    await expect(markChapterDraftSaved("C:/book", "../evil", deps)).rejects.toThrow("Invalid draft identifier")
  })

  it("Contract A: readChapterDraftById O(1) 单读与非法 ID / 缺失 / 损坏 / SHA 篡改降级", async () => {
    const files = new Map<string, string>()
    const dirs = new Set<string>(["C:/book/.qm-drafts"])
    const listDirectory = vi.fn(async () => [])
    const readFileAsBase64 = vi.fn(async (p: string) => {
      const val = files.get(p)
      if (val === undefined) throw new Error(`ENOENT: ${p}`)
      return { base64: Buffer.from(val, "utf8").toString("base64"), mimeType: "text/markdown" }
    })
    const deps: DraftManagerDeps = {
      fileExists: async (p) => files.has(p) || dirs.has(p),
      createDirectory: async (p) => { dirs.add(p) },
      writeFile: async (p, c) => { files.set(p, c) },
      writeFileAtomic: async (p, c) => { files.set(p, c) },
      readFile: async (p) => {
        const val = files.get(p)
        if (val === undefined) throw new Error(`ENOENT: ${p}`)
        return val
      },
      listDirectory,
      readFileAsBase64,
      writeFilesAtomic: async (batch) => {
        for (const [p, c] of batch) files.set(p, c)
      },
    }

    const draftId = "draft_contract_a_1"
    const draftPath = `C:/book/.qm-drafts/${draftId}.md`
    files.set(
      draftPath,
      [
        "---",
        `draft_id: ${draftId}`,
        'chapter_name: "第01章"',
        "status: draft",
        "created_at: 100",
        "adoption_gate: unassessed",
        "---",
        "",
        "第一段正文\n第二段正文",
      ].join("\n"),
    )
    const initial = await readChapterDraftById("C:/book", draftId, deps)
    expect(initial?.id).toBe(draftId)
    expect(listDirectory).not.toHaveBeenCalled()

    await recordDraftAdoptionGate("C:/book", initial!, "passed", deps)

    // O(1) 单读命中且不扫描目录，通过 SHA-256 校验保留 passed
    const loaded = await readChapterDraftById("C:/book", draftId, deps)
    expect(loaded?.id).toBe(draftId)
    expect(loaded?.content).toBe("第一段正文\n第二段正文")
    expect(loaded?.adoptionGate?.status).toBe("passed")
    expect(listDirectory).not.toHaveBeenCalled()

    // 篡改正文导致 SHA-256 失配，adoptionGate 自动降级为 unassessed
    files.set(draftPath, files.get(draftPath)!.replace("第一段正文", "被篡改正文"))
    const tampered = await readChapterDraftById("C:/book", draftId, deps)
    expect(tampered?.adoptionGate).toEqual({ status: "unassessed" })

    // 缺失文件返回 null
    await expect(readChapterDraftById("C:/book", "draft_missing_999", deps)).resolves.toBeNull()

    // 损坏 frontmatter 返回 null
    files.set("C:/book/.qm-drafts/draft_corrupt.md", "not a frontmatter file")
    await expect(readChapterDraftById("C:/book", "draft_corrupt", deps)).resolves.toBeNull()

    // 非法 draftId 直接拒绝且不触盘
    readFileAsBase64.mockClear()
    await expect(readChapterDraftById("C:/book", "../escape", deps)).resolves.toBeNull()
    await expect(readChapterDraftById("C:/book", "bad/id", deps)).resolves.toBeNull()
    expect(readFileAsBase64).not.toHaveBeenCalled()
  })

  it("TC-010: listChapterDrafts 超过 16 份草稿时受控并发读取并保持目录顺序", async () => {
    const files = new Map<string, string>()
    const nodes: FileNode[] = []
    for (let i = 0; i < 20; i++) {
      const id = `draft_ord_${String(i).padStart(2, "0")}`
      const path = `C:/book/.qm-drafts/${id}.md`
      nodes.push({ name: `${id}.md`, path, is_dir: false })
      files.set(
        path,
        [
          "---",
          `draft_id: ${id}`,
          `chapter_name: "第${String(i + 1).padStart(2, "0")}章"`,
          "status: draft",
          `created_at: ${1000 + i}`,
          "---",
          "",
          `正文_${i}`,
        ].join("\n"),
      )
    }
    let inFlight = 0
    let maxInFlight = 0
    const deps: DraftManagerDeps = {
      fileExists: async (p) => p === "C:/book/.qm-drafts" || files.has(p),
      createDirectory: async () => undefined,
      writeFile: async () => undefined,
      writeFileAtomic: async () => undefined,
      readFile: async (p) => files.get(p) ?? "",
      listDirectory: async () => nodes,
      readFileAsBase64: async (p) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        // 越靠前的草稿多让出几次微任务，验证乱序完成仍保持原目录顺序
        const num = Number(/draft_ord_(\d+)/.exec(p)?.[1] ?? "0")
        for (let t = 0; t < (20 - num) % 5; t++) {
          await Promise.resolve()
        }
        inFlight -= 1
        return { base64: Buffer.from(files.get(p)!, "utf8").toString("base64"), mimeType: "text/markdown" }
      },
    }

    const drafts = await listChapterDrafts("C:/book", deps)
    expect(drafts.map((d) => d.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `draft_ord_${String(i).padStart(2, "0")}`),
    )
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(16)
  })
})

describe("P2: baseSnapshotId 乐观锁防陈旧草稿覆写", () => {
  it("writeDraft 写入合法 baseSnapshotId 可经 frontmatter 无损往返，非法值自动忽略", async () => {
    fsState.files.clear()
    fsState.dirs.clear()
    const baseText = "---\ntype: chapter\nchapter_number: 5\nchapter_status: final\n---\n\n旧正式正文。"
    const baseHash = await computeBaseSnapshotId(baseText)
    expect(baseHash).toMatch(/^[a-f0-9]{64}$/)

    const created = await writeDraft("C:/book", "第05章", "新修订正文。", {
      sourceConversationId: "manual",
      baseSnapshotId: baseHash,
    })
    const draftPath = `C:/book/.qm-drafts/${created.id}.md`
    const raw = fsState.files.get(draftPath) ?? ""
    expect(raw).toContain(`base_snapshot_id: ${baseHash}`)

    const { files, deps } = memoryDeps()
    files.set(draftPath, raw)
    const listed = await listChapterDrafts("C:/book", deps)
    expect(listed[0]?.baseSnapshotId).toBe(baseHash)

    const invalid = await writeDraft("C:/book", "第05章", "忽略非法哈希。", {
      sourceConversationId: "manual",
      baseSnapshotId: "not-a-sha256",
    })
    expect(invalid.baseSnapshotId).toBeUndefined()
    expect(fsState.files.get(`C:/book/.qm-drafts/${invalid.id}.md`)).not.toContain("base_snapshot_id:")
  })

  it("正式章被修改或缺失时拒收，force=true 放行，哈希一致放行，无 baseSnapshotId 旧草稿兼容", async () => {
    const formalPath = "C:/book/wiki/chapters/第01章.md"
    const initialFormal = "---\ntype: chapter\nchapter_number: 1\nchapter_status: final\n---\n\n初始正式正文。"
    const mutatedFormal = "---\ntype: chapter\nchapter_number: 1\nchapter_status: final\n---\n\n已被他人修改的正文。"
    const baseHash = await computeBaseSnapshotId(initialFormal)

    const makeDraftText = (id: string, snap?: string) => [
      "---",
      `draft_id: ${id}`,
      'chapter_name: "第01章"',
      "status: draft",
      "created_at: 100",
      "source_conversation_id: manual",
      ...(snap ? [`base_snapshot_id: ${snap}`] : []),
      "---",
      "",
      "草稿新正文。",
    ].join("\n")

    // 1) 哈希不一致 → 拒收
    {
      const { files, deps } = memoryDeps()
      files.set(formalPath, mutatedFormal)
      files.set("C:/book/.qm-drafts/draft_stale.md", makeDraftText("draft_stale", baseHash))
      await expect(
        acceptChapterDraft({ projectPath: "C:/book", draftId: "draft_stale", formalChapterPath: formalPath, confirmed: true }, deps),
      ).rejects.toThrow("草稿基底已过期")
      expect(files.get(formalPath)).toBe(mutatedFormal)
    }

    // 2) 正式章缺失但草稿声明了 baseSnapshotId → 同样拒收
    {
      const { files, deps } = memoryDeps()
      files.set("C:/book/.qm-drafts/draft_missing_base.md", makeDraftText("draft_missing_base", baseHash))
      await expect(
        acceptChapterDraft({ projectPath: "C:/book", draftId: "draft_missing_base", formalChapterPath: formalPath, confirmed: true }, deps),
      ).rejects.toThrow("草稿基底已过期")
    }

    // 3) force: true → 放行覆写
    {
      const { files, deps } = memoryDeps()
      files.set(formalPath, mutatedFormal)
      files.set("C:/book/.qm-drafts/draft_force.md", makeDraftText("draft_force", baseHash))
      await acceptChapterDraft(
        { projectPath: "C:/book", draftId: "draft_force", formalChapterPath: formalPath, confirmed: true, force: true },
        deps,
      )
      expect(files.get(formalPath)).toContain("草稿新正文。")
    }

    // 4) 哈希一致 → 放行覆写
    {
      const { files, deps } = memoryDeps()
      files.set(formalPath, initialFormal)
      files.set("C:/book/.qm-drafts/draft_fresh.md", makeDraftText("draft_fresh", baseHash))
      await acceptChapterDraft(
        { projectPath: "C:/book", draftId: "draft_fresh", formalChapterPath: formalPath, confirmed: true },
        deps,
      )
      expect(files.get(formalPath)).toContain("草稿新正文。")
    }

    // 5) 无 baseSnapshotId 的旧草稿 → 保持完全兼容
    {
      const { files, deps } = memoryDeps()
      files.set(formalPath, mutatedFormal)
      files.set("C:/book/.qm-drafts/draft_legacy.md", makeDraftText("draft_legacy"))
      await acceptChapterDraft(
        { projectPath: "C:/book", draftId: "draft_legacy", formalChapterPath: formalPath, confirmed: true },
        deps,
      )
      expect(files.get(formalPath)).toContain("草稿新正文。")
    }
  })

  it("C-12: listChapterDraftSummaries 剥离正文 content 仅暴露 hasContent 与 contentLength 元数据", async () => {
    const { files, deps } = memoryDeps()
    const secretBody = "# 第01章\n\nSECRET_DRAFT_PROSE_MUST_NOT_LEAK_TO_DIRECTOR"
    files.set(
      "C:/book/.qm-drafts/draft_with_body.md",
      `---\ndraft_id: draft_with_body\nchapter_name: 第01章\nstatus: draft\ncreated_at: 200\n---\n\n${secretBody}`,
    )
    files.set(
      "C:/book/.qm-drafts/draft_blank.md",
      "---\ndraft_id: draft_blank\nchapter_name: 第02章\nstatus: draft\ncreated_at: 100\n---\n\n   \n",
    )

    const summaries = await listChapterDraftSummaries("C:/book", deps)
    expect(summaries).toHaveLength(2)
    const withBody = summaries.find((s) => s.id === "draft_with_body")!
    const blank = summaries.find((s) => s.id === "draft_blank")!

    expect("content" in withBody).toBe(false)
    expect("content" in blank).toBe(false)
    expect(withBody.hasContent).toBe(true)
    expect(withBody.contentLength).toBe(secretBody.length)
    expect(blank.hasContent).toBe(false)
    expect(blank.contentLength).toBe(0)
    expect(JSON.stringify(summaries)).not.toContain("SECRET_DRAFT_PROSE_MUST_NOT_LEAK_TO_DIRECTOR")
  })

  it("readChapterDraftById 覆盖非法 ID、不存在、普通读错降级与缺 byte-exact 抛错", async () => {
    const { files, deps } = memoryDeps()
    files.set(DRAFT_PATH, STORED)

    await expect(readChapterDraftById("C:/book", "../bad", deps)).resolves.toBeNull()
    await expect(readChapterDraftById("C:/book", "missing_draft", deps)).resolves.toBeNull()
    const ok = await readChapterDraftById("C:/book", "draft_1", deps)
    expect(ok?.id).toBe("draft_1")

    // 普通读盘异常 → 记录警告并返回 null
    await expect(
      readChapterDraftById("C:/book", "draft_1", {
        ...deps,
        readFileAsBase64: async () => {
          throw new Error("EIO disk error")
        },
      }),
    ).resolves.toBeNull()

    // 缺少 readFileAsBase64 → fail-loud 向上抛出 Draft storage requires byte-exact reads
    const { readFileAsBase64: _omitted, ...noExact } = deps
    await expect(readChapterDraftById("C:/book", "draft_1", noExact)).rejects.toThrow(
      "Draft storage requires byte-exact reads",
    )
  })

  it("D1.3: 空正文 saving 草稿崩溃恢复不会因 endsWith('') 误判为已采纳", async () => {
    const { files, deps } = memoryDeps()
    const formalPath = "C:/book/chapters/01.md"
    const draftPath = "C:/book/.qm-drafts/draft_1.md"
    files.set(formalPath, "# 第01章\n\n正式正文。")
    files.set(
      draftPath,
      `---\ndraft_id: draft_1\nchapter_name: 第01章\nstatus: saving\ntarget_path: ${formalPath}\ncreated_at: 100\n---\n\n   \n`,
    )

    const summary = await recoverInterruptedDrafts("C:/book", deps)
    expect(summary.recoveredToDraft).toEqual(["draft_1"])
    expect(summary.finalizedToSaved).toEqual([])
    expect(files.get(draftPath)).toContain("status: draft")
  })

  it("D1.3: acceptChapterDraftWithLifecycle 覆盖守卫边界与回滚失败告警；recoverInterruptedDrafts 覆盖并发消失与探针异常", async () => {
    const { files, deps } = memoryDeps()
    const formalPath = "C:/book/chapters/01.md"
    const draftPath = "C:/book/.qm-drafts/draft_1.md"
    files.set(draftPath, STORED)

    // 1) 守卫边界：未确认 / 越界路径 / 非法 draftId
    await expect(
      acceptChapterDraftWithLifecycle(
        { projectPath: "C:/book", draftId: "draft_1", formalChapterPath: formalPath, confirmed: false },
        deps,
      ),
    ).rejects.toThrow("采纳草稿必须先确认")
    await expect(
      acceptChapterDraftWithLifecycle(
        { projectPath: "C:/book", draftId: "draft_1", formalChapterPath: "C:/outside/01.md", confirmed: true },
        deps,
      ),
    ).rejects.toThrow("正式章必须写在这本书里")
    await expect(
      acceptChapterDraftWithLifecycle(
        { projectPath: "C:/book", draftId: "../escape", formalChapterPath: formalPath, confirmed: true },
        deps,
      ),
    ).rejects.toThrow("Invalid draft identifier")

    // 2) accept 失败且回滚也失败：原错抛出且记录 warn
    let writeCalls = 0
    await expect(
      acceptChapterDraftWithLifecycle(
        { projectPath: "C:/book", draftId: "draft_1", formalChapterPath: formalPath, confirmed: true },
        {
          ...deps,
          writeFilesAtomic: async (batch, expected) => {
            writeCalls += 1
            // 第 1 次 confirming、第 2 次 saving 成功；第 3 次正式写与第 4 次回滚均失败
            if (writeCalls >= 3) throw new Error(`atomic write boom #${writeCalls}`)
            await deps.writeFilesAtomic!(batch, expected)
          },
        },
      ),
    ).rejects.toThrow("atomic write boom #3")

    // 3) recoverInterruptedDrafts：锁内发现草稿已被移除 → unchanged
    files.set(
      draftPath,
      `---\ndraft_id: draft_1\nchapter_name: 第01章\nstatus: saving\ntarget_path: ${formalPath}\ncreated_at: 100\n---\n\n正文内容。`,
    )
    let existsCalls = 0
    const vanishedReport = await recoverInterruptedDrafts("C:/book", {
      ...deps,
      fileExists: async (p) => {
        if (p === draftPath) {
          existsCalls += 1
          return false
        }
        return deps.fileExists(p)
      },
    })
    expect(existsCalls).toBeGreaterThanOrEqual(1)
    expect(vanishedReport.unchanged).toEqual(["draft_1"])

    // 4) recoverInterruptedDrafts：正式章探针读盘异常 → 降级回滚为 draft
    files.set(formalPath, "# 第01章\n\n正文内容。")
    const probeErrReport = await recoverInterruptedDrafts("C:/book", {
      ...deps,
      readFileAsBase64: async (p) => {
        if (p === formalPath) throw new Error("EIO formal read")
        return deps.readFileAsBase64!(p)
      },
    })
    expect(probeErrReport.recoveredToDraft).toEqual(["draft_1"])
  })

  it("D1.3: acceptChapterDraftWithLifecycle 前置校验失败（过时 baseSnapshotId / 不合法状态）零中间写盘", async () => {
    const { files, deps } = memoryDeps()
    const formalPath = "C:/book/wiki/chapters/第01章.md"
    const draftPath = "C:/book/.qm-drafts/draft_1.md"
    files.set(formalPath, "# 第01章\n\n已被人工改过的正式正文。")
    const staleHash = "a".repeat(64)
    files.set(
      draftPath,
      `---\ndraft_id: draft_1\nchapter_name: 第01章\nstatus: draft\nsource_conversation_id: manual\nbase_snapshot_id: ${staleHash}\ncreated_at: 100\n---\n\n# 第01章\n\n草稿正文。`,
    )
    const writeFilesAtomic = vi.fn(deps.writeFilesAtomic)

    // 1) 过时 baseSnapshotId：在进入 confirming 状态前即拒绝，writeFilesAtomic 严格 0 次调用
    await expect(
      acceptChapterDraftWithLifecycle(
        { projectPath: "C:/book", draftId: "draft_1", formalChapterPath: formalPath, confirmed: true },
        { ...deps, writeFilesAtomic },
      ),
    ).rejects.toThrow("草稿基底已过期")
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(draftPath)).toContain("status: draft")

    // 2) 不合法状态（failed，带 manual 来源直达状态守卫）：同样零中间写盘
    files.set(
      draftPath,
      `---\ndraft_id: draft_1\nchapter_name: 第01章\nstatus: failed\nsource_conversation_id: manual\ncreated_at: 100\n---\n\n# 第01章\n\n草稿正文。`,
    )
    await expect(
      acceptChapterDraftWithLifecycle(
        { projectPath: "C:/book", draftId: "draft_1", formalChapterPath: formalPath, confirmed: true },
        { ...deps, writeFilesAtomic },
      ),
    ).rejects.toThrow("草稿已丢弃，不能采纳")
    expect(writeFilesAtomic).not.toHaveBeenCalled()
    expect(files.get(draftPath)).toContain("status: failed")
  })

  it("Wave A: archiveStaleChapterDrafts keeps latest draft per chapter and archives older duplicates", async () => {
    const { files, deps } = memoryDeps()
    files.set(
      "C:/book/.qm-drafts/draft_old.md",
      "---\ndraft_id: draft_old\nchapter_name: 第01章\nstatus: draft\ncreated_at: 100\n---\n\n旧草稿",
    )
    files.set(
      "C:/book/.qm-drafts/draft_new.md",
      "---\ndraft_id: draft_new\nchapter_name: 第01章\nstatus: draft\ncreated_at: 200\n---\n\n新草稿",
    )
    files.set(
      "C:/book/.qm-drafts/draft_ch2.md",
      "---\ndraft_id: draft_ch2\nchapter_name: 第02章\nstatus: draft\ncreated_at: 150\n---\n\n第二章",
    )
    const report = await archiveStaleChapterDrafts("C:/book", { keepLatestPerChapter: 1 }, deps)
    expect(report.archivedIds).toEqual(["draft_old"])
    expect(report.keptIds).toContain("draft_new")
    expect(report.keptIds).toContain("draft_ch2")
    expect(files.get("C:/book/.qm-drafts/draft_old.md")).toContain("status: failed")
    expect(files.get("C:/book/.qm-drafts/draft_new.md")).toContain("status: draft")
  })

  it("Wave A: archiveStaleChapterDrafts handles empty project, skipped statuses, targetKey filter, tie-break, and invalid keep count", async () => {
    const { files, deps } = memoryDeps()
    await expect(archiveStaleChapterDrafts("", undefined, deps)).rejects.toThrow("没有项目")

    files.set(
      "C:/book/.qm-drafts/d_saved.md",
      "---\ndraft_id: d_saved\nchapter_name: 第01章\nstatus: saved\ncreated_at: 500\n---\n\n已保存",
    )
    files.set(
      "C:/book/.qm-drafts/d_tie_r1.md",
      "---\ndraft_id: d_tie_r1\nchapter_name: 第01章\nstatus: draft\ncreated_at: 100\nrevision_round: 1\n---\n\n轮1",
    )
    files.set(
      "C:/book/.qm-drafts/d_tie_r3.md",
      "---\ndraft_id: d_tie_r3\nchapter_name: 第01章\nstatus: draft\ncreated_at: 100\nrevision_round: 3\n---\n\n轮3",
    )
    files.set(
      "C:/book/.qm-drafts/d_other_ch.md",
      "---\ndraft_id: d_other_ch\nchapter_name: 第02章\nstatus: draft\ncreated_at: 100\n---\n\n二章",
    )

    const report = await archiveStaleChapterDrafts(
      "C:/book",
      {
        keepLatestPerChapter: Number.NaN,
        targetKey: externalDraftTargetKey("C:/book", "第01章"),
      },
      deps,
    )
    expect(report.archivedIds).toEqual(["d_tie_r1"])
    expect(report.keptIds).toEqual(["d_tie_r3"])
    expect(report.skippedIds).toContain("d_saved")
    expect(report.skippedIds).toContain("d_other_ch")

    // 同 createdAt 且一份缺少 revision_round（覆盖 ?? 0 与省略 options 分支）
    files.set(
      "C:/book/.qm-drafts/d_tie_none.md",
      "---\ndraft_id: d_tie_none\nchapter_name: 第03章\nstatus: draft\ncreated_at: 300\n---\n\n无轮次",
    )
    files.set(
      "C:/book/.qm-drafts/d_tie_round2.md",
      "---\ndraft_id: d_tie_round2\nchapter_name: 第03章\nstatus: draft\ncreated_at: 300\nrevision_round: 2\n---\n\n轮2",
    )
    const defaultOptReport = await archiveStaleChapterDrafts("C:/book", undefined, deps)
    expect(defaultOptReport.archivedIds).toContain("d_tie_none")
    expect(defaultOptReport.keptIds).toContain("d_tie_round2")
    expect(defaultOptReport.auditRecords.length).toBeGreaterThanOrEqual(1)
    expect(defaultOptReport.auditLogPath).toContain("archive-audit.jsonl")
    expect(files.get(defaultOptReport.auditLogPath!)).toContain('"draftId":"d_tie_none"')
  })

  it("Wave D: archiveStaleChapterDrafts never archives latest ready final draft even if newer unreviewed draft exists", async () => {
    const { files, deps } = memoryDeps()
    files.set(
      "C:/book/.qm-drafts/d_unrev_old.md",
      "---\ndraft_id: d_unrev_old\nchapter_name: 第05章\nstatus: draft\ncreated_at: 100\n---\n\n旧未审",
    )
    files.set(
      "C:/book/.qm-drafts/d_ready_latest.md",
      "---\ndraft_id: d_ready_latest\nchapter_name: 第05章\nstatus: draft\ncreated_at: 200\nadoption_gate: passed\n---\n\n最新终稿",
    )
    files.set(
      "C:/book/.qm-drafts/d_wip_new.md",
      "---\ndraft_id: d_wip_new\nchapter_name: 第05章\nstatus: draft\ncreated_at: 300\n---\n\n在写新稿",
    )
    const report = await archiveStaleChapterDrafts(
      "C:/book",
      { keepLatestPerChapter: 1, readyDraftIds: new Set(["d_ready_latest"]), actor: "ui:draft-dock" },
      deps,
    )
    expect(report.protectedReadyIds).toEqual(["d_ready_latest"])
    expect(report.keptIds).toContain("d_ready_latest")
    expect(report.keptIds).toContain("d_wip_new")
    expect(report.archivedIds).toEqual(["d_unrev_old"])
    expect(files.get("C:/book/.qm-drafts/d_ready_latest.md")).toContain("status: draft")
    expect(files.get("C:/book/.qm-drafts/d_unrev_old.md")).toContain("status: failed")
    expect(report.auditRecords[0]?.reason).toBe("early_unreviewed_superseded_by_ready")
  })

  it("#162.2: readDraftChapterNumber 剥离路径与 .md 后缀，100% 识别 chapter-001.md..chapter-084.md", async () => {
    const { readDraftChapterNumber } = await import("./draft-manager")
    expect(readDraftChapterNumber("chapter-001.md")).toBe(1)
    expect(readDraftChapterNumber("chapter-084.md")).toBe(84)
    expect(readDraftChapterNumber("QM/chapters/chapter-084.md")).toBe(84)
    expect(readDraftChapterNumber("C:\\book\\QM\\chapters\\chapter_042.md")).toBe(42)
    expect(readDraftChapterNumber("ch015.md")).toBe(15)
    expect(readDraftChapterNumber("第84章 破局.md")).toBe(84)
    expect(readDraftChapterNumber("draft_1767000000000_ab12cd.md")).toBeUndefined()
  })
})
