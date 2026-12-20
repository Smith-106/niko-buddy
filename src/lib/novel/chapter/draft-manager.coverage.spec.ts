// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "../lifecycle-types"
import type { DraftManagerDeps } from "./draft-manager"

const findChapterFileByNumberMock = vi.hoisted(() => vi.fn<(root: string, num: number) => Promise<string | null>>(async () => null))

vi.mock("./chapter-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chapter-utils")>()),
  findChapterFileByNumber: (root: string, num: number) => findChapterFileByNumberMock(root, num),
}))

const {
  acceptChapterDraft,
  acceptChapterDraftWithLifecycle,
  beginDraftConfirmation,
  cancelDraftConfirmation,
  discardChapterDraft,
  externalDraftTargetKey,
  formalChapterPathForDraft,
  listChapterDrafts,
  markChapterDraftSaved,
  markChapterDraftSaving,
  recordDraftAdoptionGate,
  recoverInterruptedDrafts,
  resolveChapterDraftAdoptionTarget,
} = await import("./draft-manager")

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let bin = ""
  for (const byte of bytes) bin += String.fromCharCode(byte)
  return btoa(bin)
}

function makeMemoryDeps(
  files: Map<string, string>,
  options: { omitBase64?: boolean; omitBatchWriter?: boolean } = {},
): DraftManagerDeps {
  return {
    fileExists: async (path) => files.has(path) || [...files.keys()].some((k) => k.startsWith(`${path}/`)),
    createDirectory: async () => undefined,
    readFile: async (path) => {
      const value = files.get(path)
      if (value === undefined) throw new Error(`ENOENT: ${path}`)
      return value
    },
    ...(options.omitBase64
      ? {}
      : {
          readFileAsBase64: async (path) => {
            const value = files.get(path)
            if (value === undefined) throw new Error(`ENOENT: ${path}`)
            return { base64: toBase64(value), mimeType: "text/markdown" }
          },
        }),
    writeFile: async (path, content) => {
      files.set(path, content)
    },
    writeFileAtomic: async (path, content) => {
      files.set(path, content)
    },
    ...(options.omitBatchWriter
      ? {}
      : {
          writeFilesAtomic: async (entries) => {
            for (const [path, content] of entries) files.set(path, content)
          },
        }),
    listDirectory: async (dir) => {
      const prefix = `${dir}/`
      return [...files.keys()]
        .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
        .map((k) => ({
          name: k.slice(prefix.length),
          path: k,
          is_dir: false,
        }))
    },
  }
}

afterEach(() => {
  findChapterFileByNumberMock.mockReset()
  findChapterFileByNumberMock.mockResolvedValue(null)
})

describe("draft-manager coverage", () => {
  it("externalDraftTargetKey and formalChapterPathForDraft cover non-numbered chapters, empty names, empty roots, and null selectedFile", () => {
    expect(externalDraftTargetKey("/proj", "第3章")).toBe("chapter:3")
    expect(() => externalDraftTargetKey("/proj", "  /\\  ")).toThrow("草稿没有章节名")
    expect(externalDraftTargetKey("", "序章")).toBe("path:序章")
    expect(externalDraftTargetKey("/proj", "序章")).toBe("path:wiki/chapters/序章.md")
    expect(formalChapterPathForDraft("/proj", "第2章", null, true)).toBe("/proj/wiki/chapters/chapter-002.md")
  })

  it("listChapterDrafts handles invalid passed sha, numeric revision_round, null frontmatter, and missing readFileAsBase64", async () => {
    const files = new Map<string, string>([
      [
        "/proj/.qm-drafts/d_bad_sha.md",
        "---\ndraft_id: d_bad_sha\nchapter_name: \"第1章\"\nstatus: draft\ncreated_at: 100\nadoption_gate: passed\nreviewed_body_sha256: short\nrevision_round: 2\n---\n\n正文一",
      ],
      [
        "/proj/.qm-drafts/d_empty_fm.md",
        "---\n\n---\n\n无有效键值",
      ],
    ])
    const deps = makeMemoryDeps(files)
    const drafts = await listChapterDrafts("/proj", deps)
    const d1 = drafts.find((d) => d.id === "d_bad_sha")
    expect(d1?.adoptionGate).toEqual({ status: "unassessed" })
    expect(d1?.revisionRound).toBe(2)

    await expect(listChapterDrafts("/proj", makeMemoryDeps(files, { omitBase64: true }))).rejects.toThrow(
      "Draft storage requires byte-exact reads",
    )
  })

  it("acceptChapterDraft covers invalid id, content changed, saved status, new non-numbered file, BOM prefix, no-trailing-newline LF/CRLF prefix, and missing writer", async () => {
    const manualDraft = (id: string, status = "draft", body = "新正文") =>
      `---\ndraft_id: ${id}\nchapter_name: "序章"\nstatus: ${status}\ncreated_at: 100\nsource_conversation_id: manual\n---\n\n${body}`

    const files = new Map<string, string>([
      ["/proj/.qm-drafts/d1.md", manualDraft("d1")],
      ["/proj/.qm-drafts/d_saved.md", manualDraft("d_saved", "saved")],
      ["/proj/.qm-drafts/d_bom.md", manualDraft("d_bom")],
      ["/proj/.qm-drafts/d_lf.md", manualDraft("d_lf")],
      ["/proj/.qm-drafts/d_crlf.md", manualDraft("d_crlf")],
      ["/proj/notes/bom.md", "\uFEFF旧正文"],
      ["/proj/notes/lf.md", "---\ntitle: demo\n---"],
      ["/proj/notes/crlf.md", "---\r\ntitle: demo\r\n---"],
    ])
    const deps = makeMemoryDeps(files)

    await expect(
      acceptChapterDraft({
        projectPath: "/proj",
        draftId: "bad id!",
        formalChapterPath: "/proj/wiki/chapters/序章.md",
        confirmed: true,
      }, deps),
    ).rejects.toThrow("Invalid draft identifier")

    await expect(
      acceptChapterDraft({
        projectPath: "/proj",
        draftId: "d1",
        formalChapterPath: "/proj/wiki/chapters/序章.md",
        confirmed: true,
        expectedDraftContent: "已改动前内容",
      }, deps),
    ).rejects.toThrow()

    await expect(
      acceptChapterDraft({
        projectPath: "/proj",
        draftId: "d_saved",
        formalChapterPath: "/proj/wiki/chapters/序章.md",
        confirmed: true,
      }, deps),
    ).rejects.toThrow()

    await expect(
      acceptChapterDraft({
        projectPath: "/proj",
        draftId: "d1",
        formalChapterPath: "/proj/wiki/chapters/序章.md",
        confirmed: true,
      }, makeMemoryDeps(files, { omitBatchWriter: true })),
    ).rejects.toThrow("Draft acceptance requires a verified batch writer")

    await acceptChapterDraft({
      projectPath: "/proj",
      draftId: "d1",
      formalChapterPath: "/proj/wiki/chapters/序章.md",
      confirmed: true,
    }, deps)
    expect(files.get("/proj/wiki/chapters/序章.md")).toBe("新正文")

    await acceptChapterDraft({
      projectPath: "/proj",
      draftId: "d_bom",
      formalChapterPath: "/proj/notes/bom.md",
      confirmed: true,
    }, deps)
    expect(files.get("/proj/notes/bom.md")).toBe("\uFEFF新正文")

    await acceptChapterDraft({
      projectPath: "/proj",
      draftId: "d_lf",
      formalChapterPath: "/proj/notes/lf.md",
      confirmed: true,
    }, deps)
    expect(files.get("/proj/notes/lf.md")).toBe("---\ntitle: demo\n---\n\n新正文")

    await acceptChapterDraft({
      projectPath: "/proj",
      draftId: "d_crlf",
      formalChapterPath: "/proj/notes/crlf.md",
      confirmed: true,
    }, deps)
    expect(files.get("/proj/notes/crlf.md")).toBe("---\r\ntitle: demo\r\n---\r\n\r\n新正文")
  })

  it("discardChapterDraft and markChapterDraftSaved cover empty project, unparseable draft, and missing batch writer", async () => {
    const files = new Map<string, string>([
      ["/proj/.qm-drafts/bad.md", "no frontmatter"],
      [
        "/proj/.qm-drafts/ok.md",
        "---\ndraft_id: ok\nchapter_name: \"第1章\"\nstatus: draft\ncreated_at: 100\n---\n\nbody",
      ],
    ])
    const deps = makeMemoryDeps(files)
    const noWriter = makeMemoryDeps(files, { omitBatchWriter: true })

    await expect(discardChapterDraft("", "ok", deps)).rejects.toThrow("没有项目，不能丢弃草稿")
    await expect(discardChapterDraft("/proj", "bad", deps)).rejects.toThrow("找不到草稿")
    await expect(discardChapterDraft("/proj", "ok", noWriter)).rejects.toThrow(
      "Draft discard requires a verified batch writer",
    )

    await expect(markChapterDraftSaved("", "ok", deps)).rejects.toThrow("没有项目，不能更新草稿状态")
    await expect(markChapterDraftSaved("/proj", "bad", deps)).rejects.toThrow("找不到草稿")
    await expect(markChapterDraftSaved("/proj", "ok", noWriter)).rejects.toThrow(
      "Draft status sync requires a verified batch writer",
    )
  })

  it("resolveChapterDraftAdoptionTarget covers ungated, missing chapter number, canonical fallback, non-leaf rejection, and existing leaf", async () => {
    expect(
      await resolveChapterDraftAdoptionTarget("/proj", { chapterName: "序章" }, null),
    ).toBe("/proj/wiki/chapters/序章.md")

    await expect(
      resolveChapterDraftAdoptionTarget(
        "/proj",
        { chapterName: "序章", adoptionGate: { status: "unassessed" } },
        null,
      ),
    ).rejects.toThrow()

    findChapterFileByNumberMock.mockResolvedValueOnce(null)
    expect(
      await resolveChapterDraftAdoptionTarget(
        "/proj",
        { chapterName: "第4章", adoptionGate: { status: "unassessed" } },
        null,
      ),
    ).toBe("/proj/wiki/chapters/chapter-004.md")

    findChapterFileByNumberMock.mockResolvedValueOnce("/proj/other/chapter-004.md")
    await expect(
      resolveChapterDraftAdoptionTarget(
        "/proj",
        { chapterName: "第4章", adoptionGate: { status: "unassessed" } },
        null,
      ),
    ).rejects.toThrow()

    findChapterFileByNumberMock.mockResolvedValueOnce("/proj/wiki/chapters/第4章 风起.md")
    expect(
      await resolveChapterDraftAdoptionTarget(
        "/proj",
        { chapterName: "第4章", adoptionGate: { status: "unassessed" } },
        null,
      ),
    ).toBe("/proj/wiki/chapters/第4章 风起.md")
  })

  it("recordDraftAdoptionGate covers invalid draft id and non-passed gate status for normal and partial drafts", async () => {
    const files = new Map<string, string>([
      [
        "/proj/.qm-drafts/d_norm.md",
        "---\ndraft_id: d_norm\nchapter_name: \"第1章\"\nstatus: draft\ncreated_at: 100\nadoption_gate: unassessed\n---\n\n正文",
      ],
      [
        "/proj/.qm-drafts/d_part.md",
        "---\ndraft_id: d_part\nchapter_name: \"第1章\"\nstatus: draft\ncreated_at: 100\npartial: true\nadoption_gate: partial\n---\n\n半成品",
      ],
    ])
    const deps = makeMemoryDeps(files)

    const badDraft: ChapterDraft = {
      id: "bad id!",
      chapterName: "第1章",
      content: "正文",
      createdAt: 100,
      status: "draft",
    }
    await expect(recordDraftAdoptionGate("/proj", badDraft, "blocked", deps)).rejects.toThrow(
      "Invalid draft identifier",
    )

    await recordDraftAdoptionGate(
      "/proj",
      {
        id: "d_norm",
        chapterName: "第1章",
        content: "正文",
        createdAt: 100,
        status: "draft",
        adoptionGate: { status: "unassessed" },
      },
      "blocked",
      deps,
    )
    expect(files.get("/proj/.qm-drafts/d_norm.md")).toContain("adoption_gate: blocked")

    await recordDraftAdoptionGate(
      "/proj",
      {
        id: "d_part",
        chapterName: "第1章",
        content: "半成品",
        createdAt: 100,
        status: "draft",
        partial: true,
        adoptionGate: { status: "partial" },
      },
      "blocked",
      deps,
    )
    expect(files.get("/proj/.qm-drafts/d_part.md")).toContain("adoption_gate: partial")
  })

  it("acceptChapterDraftWithLifecycle rollback failure warning & recoverInterruptedDrafts unchanged/finalized/probe-error branches", async () => {
    const files = new Map<string, string>([
      [
        "/proj/.qm-drafts/d_unchanged.md",
        "---\ndraft_id: d_unchanged\nchapter_name: \"第1章\"\nstatus: draft\ncreated_at: 100\n---\n\n正文一",
      ],
      [
        "/proj/.qm-drafts/d_saving_ok.md",
        "---\ndraft_id: d_saving_ok\nchapter_name: \"第2章\"\nstatus: saving\ntarget_path: /proj/wiki/chapters/custom-ch2.md\ncreated_at: 101\n---\n\n正文二",
      ],
      [
        "/proj/wiki/chapters/custom-ch2.md",
        "---\ntype: chapter\nchapter_number: 2\nchapter_status: final\ntitle: \"第2章\"\n---\n\n正文二",
      ],
      [
        "/proj/.qm-drafts/d_saving_suffix_spoof.md",
        "---\ndraft_id: d_saving_suffix_spoof\nchapter_name: \"第2章\"\nstatus: saving\ntarget_path: /proj/wiki/chapters/spoof-ch2.md\ncreated_at: 101\n---\n\n正文二",
      ],
      [
        "/proj/wiki/chapters/spoof-ch2.md",
        "前文铺垫\n\n正文二",
      ],
      [
        "/proj/.qm-drafts/d_saving_err.md",
        "---\ndraft_id: d_saving_err\nchapter_name: \"第3章\"\nstatus: saving\ncreated_at: 102\n---\n\n正文三",
      ],
    ])
    const baseDeps = makeMemoryDeps(files)
    const probeErrDeps: DraftManagerDeps = {
      ...baseDeps,
      fileExists: async (p) => {
        if (p.includes("第3章") || p.includes("chapter-003")) throw new Error("io probe fail")
        return baseDeps.fileExists(p)
      },
    }
    const report = await recoverInterruptedDrafts("/proj", probeErrDeps)
    expect(report.unchanged).toEqual(["d_unchanged"])
    expect(report.finalizedToSaved).toEqual(["d_saving_ok"])
    expect(report.recoveredToDraft).toEqual(["d_saving_suffix_spoof", "d_saving_err"])
    expect(files.get("/proj/.qm-drafts/d_saving_ok.md")).toContain("status: saved")
    expect(files.get("/proj/.qm-drafts/d_saving_suffix_spoof.md")).toContain("status: draft")
    expect(files.get("/proj/.qm-drafts/d_saving_err.md")).toContain("status: draft")

    // acceptChapterDraftWithLifecycle: accept fails AND rollback transition also fails -> warns & rethrows original error
    const failFiles = new Map<string, string>([
      [
        "/proj/.qm-drafts/d_fail.md",
        "---\ndraft_id: d_fail\nchapter_name: \"第4章\"\nstatus: draft\ncreated_at: 103\nsource_conversation_id: manual\n---\n\n正文四",
      ],
    ])
    const memFail = makeMemoryDeps(failFiles)
    let batchWriteCount = 0
    const brokenRollbackDeps: DraftManagerDeps = {
      ...memFail,
      writeFilesAtomic: async (entries) => {
        batchWriteCount += 1
        // Allow confirming (1) and saving (2) transitions, then fail both accept (3) and rollback (4)
        if (batchWriteCount >= 3) throw new Error("batch write failed")
        return memFail.writeFilesAtomic!(entries)
      },
    }
    await expect(
      acceptChapterDraftWithLifecycle(
        {
          projectPath: "/proj",
          draftId: "d_fail",
          formalChapterPath: "/proj/wiki/chapters/第4章.md",
          confirmed: true,
        },
        brokenRollbackDeps,
      ),
    ).rejects.toThrow("batch write failed")

    // Illegal transition: saved draft (with manual origin bypassing gate check) reaches status guard directly with zero confirming write
    const savedFiles = new Map<string, string>([
      [
        "/proj/.qm-drafts/d_saved.md",
        "---\ndraft_id: d_saved\nchapter_name: \"第5章\"\nstatus: saved\nsource_conversation_id: manual\ncreated_at: 105\n---\n\n正文五",
      ],
    ])
    const savedDeps = makeMemoryDeps(savedFiles)
    await expect(
      acceptChapterDraftWithLifecycle(
        {
          projectPath: "/proj",
          draftId: "d_saved",
          formalChapterPath: "/proj/wiki/chapters/第5章.md",
          confirmed: true,
        },
        savedDeps,
      ),
    ).rejects.toThrow(/已写入正式章/)
    await expect(beginDraftConfirmation("/proj", "d_saved", savedDeps)).rejects.toThrow(/非法草稿状态转换/)
  })

  it("supports cancelDraftConfirmation and markChapterDraftSaving lifecycle transitions and guards", async () => {
    const files = new Map<string, string>([
      [
        "/proj/.qm-drafts/d_life.md",
        "---\ndraft_id: d_life\nchapter_name: \"第6章\"\nstatus: draft\nsource_conversation_id: manual\ncreated_at: 106\n---\n\n正文六",
      ],
    ])
    const deps = makeMemoryDeps(files)

    const confirming = await beginDraftConfirmation(
      "/proj",
      "d_life",
      deps,
      "/proj/wiki/chapters/第6章.md",
    )
    expect(confirming.status).toBe("confirming")
    expect(confirming.targetPath).toBe("/proj/wiki/chapters/第6章.md")

    const cancelledFromConfirming = await cancelDraftConfirmation("/proj", "d_life", deps)
    expect(cancelledFromConfirming.status).toBe("draft")

    const saving = await markChapterDraftSaving(
      "/proj",
      "d_life",
      deps,
      "/proj/wiki/chapters/第6章.md",
    )
    expect(saving.status).toBe("saving")
    expect(saving.targetPath).toBe("/proj/wiki/chapters/第6章.md")

    const cancelledFromSaving = await cancelDraftConfirmation("/proj", "d_life", deps)
    expect(cancelledFromSaving.status).toBe("draft")

    await expect(cancelDraftConfirmation("", "d_life", deps)).rejects.toThrow(/没有项目/)
    await expect(markChapterDraftSaving("/proj", "../escape", deps)).rejects.toThrow(/Invalid draft identifier/)

    // L661: missing/invalid draft body on transitionDraftLifecycleStatus
    const badFiles = new Map<string, string>([["/proj/.qm-drafts/d_corrupt.md", "no frontmatter"]])
    await expect(beginDraftConfirmation("/proj", "d_corrupt", makeMemoryDeps(badFiles))).rejects.toThrow(/找不到草稿/)

    // L662: idempotent confirming transition with same targetPath
    const idemConfirm = await beginDraftConfirmation(
      "/proj",
      "d_life",
      deps,
      "/proj/wiki/chapters/第6章.md",
    )
    expect(idemConfirm.status).toBe("confirming")
    const idemAgain = await beginDraftConfirmation(
      "/proj",
      "d_life",
      deps,
      "/proj/wiki/chapters/第6章.md",
    )
    expect(idemAgain.status).toBe("confirming")

    // L666: missing writeFilesAtomic on transitionDraftLifecycleStatus
    const noWriterFiles = new Map<string, string>([
      [
        "/proj/.qm-drafts/d_nw.md",
        "---\ndraft_id: d_nw\nchapter_name: \"第7章\"\nstatus: draft\ncreated_at: 107\n---\n\n正文七",
      ],
    ])
    await expect(
      beginDraftConfirmation("/proj", "d_nw", makeMemoryDeps(noWriterFiles, { omitBatchWriter: true })),
    ).rejects.toThrow(/verified batch writer/)

    // L828: recoverInterruptedDrafts saving->saved with missing writeFilesAtomic
    const savingMatchFiles = new Map<string, string>([
      [
        "/proj/.qm-drafts/d_sm.md",
        "---\ndraft_id: d_sm\nchapter_name: \"第8章\"\nstatus: saving\ntarget_path: /proj/wiki/chapters/ch8.md\ncreated_at: 108\n---\n\n正文八",
      ],
      [
        "/proj/wiki/chapters/ch8.md",
        "---\ntype: chapter\nchapter_number: 8\nchapter_status: final\ntitle: \"第8章\"\n---\n\n正文八",
      ],
    ])
    await expect(
      recoverInterruptedDrafts("/proj", makeMemoryDeps(savingMatchFiles, { omitBatchWriter: true })),
    ).rejects.toThrow(/verified batch writer/)

    // L215: numeric revision_round in frontmatter via mock parse (non-string value) covered; L331: empty draft list
    expect(await listChapterDrafts("/empty-proj", makeMemoryDeps(new Map()))).toEqual([])
  })
})
