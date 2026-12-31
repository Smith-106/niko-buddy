// @vitest-environment jsdom
/**
 * draft-actions 覆盖 spec（方案 `d23eb1df` P2）。
 *
 * 钉死两条：
 * 1. **报给调用方的路径必须与写入器同一个常量**。第一版手拼 `.novel/drafts/`，
 *    而 `writeDraft` 实际落 `.qm-drafts/`——真机验收当场抓到调用方拿到不存在的路径。
 * 2. 两个写动作都只产出草稿：章节走 `writeDraft`（既有 Draft-first 入口），记忆带
 *    `status: draft` 落在 `.novel/drafts/memory`，正式目录一律不碰。
 */

import { beforeEach, describe, expect, it, vi } from "vitest"

const writeDraft = vi.hoisted(() => vi.fn())
const listChapterDrafts = vi.hoisted(() => vi.fn(async () => [] as Array<Record<string, unknown>>))
const loadNovelSessionStatus = vi.hoisted(() => vi.fn(async () => null as Record<string, unknown> | null))
const syncExternalDraftToSessionStatus = vi.hoisted(() => vi.fn(async () => null))
const fsMocks = vi.hoisted(() => ({
  writeFile: vi.fn(async () => undefined),
  writeFileAtomic: vi.fn(async () => undefined),
  writeFilesAtomic: vi.fn(async () => undefined),
  readFile: vi.fn(async (path: string) => {
    if (typeof path === "string" && path.endsWith(".novel/leases.json")) {
      throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
    }
    return ""
  }),
  readFileAsBase64: vi.fn(async () => ""),
  listDirectory: vi.fn(async () => []),
  createDirectory: vi.fn(async () => undefined),
  fileExists: vi.fn(async () => true),
}))

vi.mock("@/lib/novel/chapter", () => ({
  writeDraft,
  listChapterDrafts,
  // 这里只验"是否委托给了应用自己的正式章路径规则"，规则本身由
  // draft-manager 的 spec 负责。所以 mock 出一个能区分委托与否的实现即可。
  formalChapterPathForDraft: (pp: string, name: string) => `${pp}/wiki/chapters/${name}.md`,
  readDraftChapterNumber: (name: string) => {
    const cnMap: Record<string, number> = { 一: 1, 二: 2, 三: 3 }
    const cn = /第([一二三])章/.exec(name)?.[1]
    if (cn && cnMap[cn]) return cnMap[cn]
    const num = /第(\d+)章|^chapter[- ](\d+)/i.exec(name)
    const raw = num?.[1] ?? num?.[2]
    return raw ? Number(raw) : undefined
  },
  externalDraftTargetKey: (_pp: string, name: string) => {
    const cnMap: Record<string, number> = { 一: 1, 二: 2, 三: 3 }
    const cn = /第([一二三])章/.exec(name)?.[1]
    if (cn && cnMap[cn]) return `chapter:${cnMap[cn]}`
    const num = /第(\d+)章|^chapter[- ](\d+)/i.exec(name)
    const raw = num?.[1] ?? num?.[2]
    if (raw) return `chapter:${Number(raw)}`
    return `path:wiki/chapters/${name.replace(/[\\/]/g, "").trim().toLowerCase()}.md`
  },
}))

const mockLocks = new Map<string, Promise<unknown>>()
async function mockWithProjectLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = mockLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const next = prev.then(() => gate)
  mockLocks.set(key, next)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (mockLocks.get(key) === next) mockLocks.delete(key)
  }
}

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus,
    syncExternalDraftToSessionStatus,
    withProjectLock: mockWithProjectLock,
    HARD_FUSE_LIMIT: 5,
    // 故意给一个和 `.novel/drafts` 不同的值：如果实现里手拼路径，下面就会挂。
    DRAFTS_DIR: ".qm-drafts",
    getExternalDraftRevisionCount: (
      status: { external_draft_revisions?: Record<string, number> } | null,
      key: string,
    ) => {
      const v = status?.external_draft_revisions?.[key]
      return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0
    },
  }
})

vi.mock("@/commands/fs", () => fsMocks)

import { resolveFormalPath, writeChapterDraft } from "./draft-actions"

beforeEach(() => {
  writeDraft.mockReset()
  listChapterDrafts.mockReset().mockResolvedValue([])
  loadNovelSessionStatus.mockReset().mockResolvedValue(null)
  syncExternalDraftToSessionStatus.mockReset().mockResolvedValue(null)
  fsMocks.writeFile.mockClear()
  fsMocks.writeFileAtomic.mockClear()
  fsMocks.writeFilesAtomic.mockClear()
  fsMocks.readFile.mockClear()
  fsMocks.readFileAsBase64.mockClear()
  fsMocks.listDirectory.mockClear()
  fsMocks.createDirectory.mockClear()
  fsMocks.fileExists.mockClear()
})

describe("writeChapterDraft", () => {
  it("路径用写入器同一个 DRAFTS_DIR 常量，不是手拼的", async () => {
    writeDraft.mockResolvedValue({ id: "draft_1", chapterName: "第一章", content: "x" })
    const res = await writeChapterDraft("/proj", { chapterName: "第一章", content: "正文" })
    expect(res.path).toBe("/proj/.qm-drafts/draft_1.md")
    expect(res.draftId).toBe("draft_1")
  })

  it("partial 透传进草稿写入器的 meta（RF-1）", async () => {
    writeDraft.mockResolvedValue({ id: "draft_1", chapterName: "第一章", content: "x" })
    await writeChapterDraft("/proj", { chapterName: "第一章", content: "正文", partial: true })
    expect(writeDraft.mock.calls[0][3]).toMatchObject({ partial: true })
  })

  it("普通采纳走既有策略：mcp:chapter.write 来源、无回执绑定", async () => {
    writeDraft.mockResolvedValue({ id: "draft_1", chapterName: "第一章", content: "x" })
    await writeChapterDraft("/proj", { chapterName: "第一章", content: "x" })
    expect(writeDraft.mock.calls[0][3]).toEqual({ sourceConversationId: "mcp:chapter.write" })
  })

  it("非布尔 partial 不当真（只认 true）", async () => {
    writeDraft.mockResolvedValue({ id: "draft_1", chapterName: "第一章", content: "x" })
    await writeChapterDraft("/proj", { chapterName: "第一章", content: "正文", partial: "yes" })
    expect(writeDraft.mock.calls[0][3]).not.toHaveProperty("partial")
  })

  it("明确告知未进入正式章节", async () => {
    writeDraft.mockResolvedValue({ id: "draft_1", chapterName: "第一章", content: "x" })
    const res = await writeChapterDraft("/proj", { chapterName: "第一章", content: "正文" })
    expect(res.note).toContain("草稿")
    expect(res.note).toContain("确认")
  })

  it("章节名里的路径分隔符被清洗（否则会写到草稿目录之外）", async () => {
    writeDraft.mockResolvedValue({ id: "draft_1", chapterName: "x", content: "x" })
    await writeChapterDraft("/proj", { chapterName: "../../etc/passwd", content: "正文" })
    const passedName = writeDraft.mock.calls[0][1] as string
    expect(passedName).not.toContain("/")
    expect(passedName).not.toContain("\\")
  })

  it("缺 chapterName 或 content 直接拒绝", async () => {
    await expect(writeChapterDraft("/proj", { content: "正文" })).rejects.toThrow(/chapterName/)
    await expect(writeChapterDraft("/proj", { chapterName: "第一章" })).rejects.toThrow(/content/)
    await expect(writeChapterDraft("/proj", { chapterName: "第一章", content: "   " })).rejects.toThrow(
      /content/,
    )
    expect(writeDraft).not.toHaveBeenCalled()
  })

  it("首次写入同步 .novel/status.json（targetKey 归一且 revisionRound=0）；同章重调 chapter.write 递增持久轮次", async () => {
    writeDraft.mockResolvedValue({
      id: "draft_ch1_v0",
      chapterName: "第一章",
      content: "初稿",
      sourceConversationId: "mcp:chapter.write",
    })
    await writeChapterDraft("/proj", { chapterName: "第一章", content: "初稿" })
    expect(syncExternalDraftToSessionStatus).toHaveBeenCalledWith({
      projectPath: "/proj",
      draftId: "draft_ch1_v0",
      draftPath: "/proj/.qm-drafts/draft_ch1_v0.md",
      chapterName: "第一章",
      chapterNumber: 1,
      targetKey: "chapter:1",
      revisionRound: 0,
      sourceConversationId: "mcp:chapter.write",
    })

    // 换标题写法重调 chapter.write（仍归到 chapter:1）→ 轮次 0 → 1
    loadNovelSessionStatus.mockResolvedValueOnce({
      external_draft_revisions: { "chapter:1": 0 },
    })
    writeDraft.mockResolvedValueOnce({
      id: "draft_ch1_v1",
      chapterName: "第1章-重写",
      content: "二稿",
      sourceConversationId: "mcp:chapter.write",
      revisionRound: 1,
    })
    await writeChapterDraft("/proj", { chapterName: "第1章-重写", content: "二稿" })
    expect(writeDraft).toHaveBeenLastCalledWith("/proj", "第1章-重写", "二稿", {
      sourceConversationId: "mcp:chapter.write",
      revisionRound: 1,
    })
    expect(syncExternalDraftToSessionStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        draftId: "draft_ch1_v1",
        targetKey: "chapter:1",
        revisionRound: 1,
      }),
    )
  })

  it("达到章节级持久 HARD_FUSE_LIMIT=5 时拒绝 chapter.write（封堵重调重置熔断绕过）", async () => {
    loadNovelSessionStatus.mockResolvedValueOnce({
      external_draft_revisions: { "chapter:1": 5 },
    })
    await expect(
      writeChapterDraft("/proj", { chapterName: "第1章-换标题重来", content: "绕过正文" }),
    ).rejects.toThrow(/HARD_FUSE_LIMIT_EXCEEDED/)
    expect(writeDraft).not.toHaveBeenCalled()
    expect(syncExternalDraftToSessionStatus).not.toHaveBeenCalled()
  })

  it("DEF-W2-014: status.json 非 ENOENT 读错或损坏时 fail-closed 拒写，仅真实缺失允许按 0 轮起步", async () => {
    loadNovelSessionStatus.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await expect(
      writeChapterDraft("/proj", { chapterName: "第一章", content: "尝试绕过" }),
    ).rejects.toThrow(/HARD_FUSE_STATUS_UNREADABLE/)
    expect(writeDraft).not.toHaveBeenCalled()

    loadNovelSessionStatus.mockRejectedValueOnce(new SyntaxError("Unexpected token } in JSON"))
    await expect(
      writeChapterDraft("/proj", { chapterName: "第一章", content: "尝试绕过" }),
    ).rejects.toThrow(/HARD_FUSE_STATUS_UNREADABLE/)
    expect(writeDraft).not.toHaveBeenCalled()

    loadNovelSessionStatus.mockResolvedValueOnce({ corrupt: true })
    await expect(
      writeChapterDraft("/proj", { chapterName: "第一章", content: "尝试绕过" }),
    ).rejects.toThrow(/HARD_FUSE_STATUS_UNREADABLE/)
    expect(writeDraft).not.toHaveBeenCalled()

    // 真实文件缺失（ENOENT）仍可作为首轮（revisionRound=0）写入
    loadNovelSessionStatus.mockRejectedValueOnce(new Error("ENOENT: no such file or directory"))
    writeDraft.mockResolvedValueOnce({ id: "draft_enoent", chapterName: "第一章", content: "正文" })
    const okRes = await writeChapterDraft("/proj", { chapterName: "第一章", content: "正文" })
    expect(okRes.draftId).toBe("draft_enoent")
  })

  it("DEF-W2-014: syncExternalDraftToSessionStatus 失败时 fail-closed 抛错，绝不返回未计数的成功 draftId", async () => {
    writeDraft.mockResolvedValueOnce({ id: "draft_orphan", chapterName: "第一章", content: "正文" })
    syncExternalDraftToSessionStatus.mockRejectedValueOnce(new Error("ENOSPC: disk full"))
    await expect(
      writeChapterDraft("/proj", { chapterName: "第一章", content: "正文" }),
    ).rejects.toThrow(/HARD_FUSE_STATUS_SYNC_FAILED/)
  })

  it("多 Subagent 同章并发写盘按 draft-target 锁串行，防止并发绕过 HARD_FUSE_LIMIT", async () => {
    let persistedRound = 4
    loadNovelSessionStatus.mockImplementation(async () => ({
      external_draft_revisions: { "chapter:1": persistedRound },
    }))
    writeDraft.mockImplementation(async (_pp, chapterName, content) => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      return { id: `draft_r_${persistedRound + 1}`, chapterName, content }
    })
    syncExternalDraftToSessionStatus.mockImplementation(async () => {
      persistedRound += 1
      return null
    })

    const results = await Promise.allSettled([
      writeChapterDraft("/proj", { chapterName: "第一章", content: "Subagent A" }),
      writeChapterDraft("/proj", { chapterName: "第一章", content: "Subagent B" }),
    ])

    const fulfilled = results.filter((r) => r.status === "fulfilled")
    const rejected = results.filter((r) => r.status === "rejected")
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/HARD_FUSE_LIMIT_EXCEEDED/)
  })

  it("Wave D: 同章并发写冲突保护（expectedSha256 不一致强拦截，缺省返回 concurrencyWarning）", async () => {
    const existing = {
      id: "draft_latest",
      chapterName: "第一章",
      content: "现有最新正文",
      createdAt: Date.now() - 30_000,
      status: "draft",
    }
    listChapterDrafts.mockResolvedValue([existing])
    await expect(
      writeChapterDraft("/proj", {
        chapterName: "第一章",
        content: "并发覆盖正文",
        expectedSha256: "f".repeat(64),
      }),
    ).rejects.toThrow(/DRAFT_CONCURRENT_WRITE_CONFLICT/)
    expect(writeDraft).not.toHaveBeenCalled()

    writeDraft.mockResolvedValueOnce({ id: "draft_warn", chapterName: "第一章", content: "正文" })
    const warned = await writeChapterDraft("/proj", { chapterName: "第一章", content: "正文" })
    expect(warned.concurrencyWarning?.code).toBe("RECENT_SIBLING_OVERWRITE_RISK")
    expect(warned.bodySha256).toMatch(/^[a-f0-9]{64}$/)
    expect(warned.note).toContain("并发预警")

    listChapterDrafts.mockRejectedValueOnce(new Error("list boom"))
    writeDraft.mockResolvedValueOnce({ id: "draft_fallback", chapterName: "第一章", content: "正文" })
    const fb = await writeChapterDraft("/proj", { chapterName: "第一章", content: "正文" })
    expect(fb.draftId).toBe("draft_fallback")

    listChapterDrafts.mockResolvedValueOnce(undefined as never)
    writeDraft.mockResolvedValueOnce({ id: "draft_undef", chapterName: "第一章", content: "正文" })
    const undefRes = await writeChapterDraft("/proj", { chapterName: "第一章", content: "正文" })
    expect(undefRes.draftId).toBe("draft_undef")
  })

  it("Issue #117: 目标章节存在活跃租约时拒绝非持有者写入，匹配 holder+etag 时放行", async () => {
    const activeLeaseJson = JSON.stringify({
      schemaVersion: 1,
      leases: {
        "chapter:1": {
          resource: "chapter:1",
          holder: "writer-alpha",
          etag: "lease-r1-abc",
          acquiredAt: Date.now() - 1_000,
          renewedAt: Date.now() - 1_000,
          expiresAt: Date.now() + 60_000,
          revision: 1,
        },
      },
      updatedAt: new Date().toISOString(),
    })
    fsMocks.readFile.mockResolvedValueOnce(activeLeaseJson)
    await expect(
      writeChapterDraft("/proj", { chapterName: "第一章", content: "越权写入" }),
    ).rejects.toThrow(/LEASE_CONFLICT/)
    expect(writeDraft).not.toHaveBeenCalled()

    fsMocks.readFile.mockResolvedValueOnce(activeLeaseJson)
    writeDraft.mockResolvedValueOnce({ id: "draft_leased", chapterName: "第一章", content: "合法写入" })
    const ok = await writeChapterDraft("/proj", {
      chapterName: "第一章",
      content: "合法写入",
      leaseHolder: "writer-alpha",
      leaseEtag: "lease-r1-abc",
    })
    expect(ok.draftId).toBe("draft_leased")
  })

  it("Issue #207-3: 已采纳章节开启重制周期（无 revisions 计数）时忽略旧盘残余 review_history 与 fuse_extensions，第 1 轮不被误判熔断", async () => {
    loadNovelSessionStatus.mockResolvedValueOnce({
      external_draft_revisions: {},
      external_draft_fuse_extensions: { "chapter:12": 5 },
      external_draft_review_history: {
        "chapter:12": [
          { round: 4, p0Passed: false, p0BlockingCount: 2, p0IssueHashes: ["h1"], recordedAt: "2026-06-01T00:00:00Z" },
          { round: 5, p0Passed: false, p0BlockingCount: 2, p0IssueHashes: ["h1"], recordedAt: "2026-06-01T00:01:00Z" },
        ],
      },
    })
    writeDraft.mockResolvedValueOnce({ id: "draft_remake_1", chapterName: "第12章 破晓", content: "重制正文" })
    const res = await writeChapterDraft("/proj", { chapterName: "第12章 破晓", content: "重制正文" })
    expect(res.draftId).toBe("draft_remake_1")
    expect(writeDraft).toHaveBeenCalledTimes(1)
  })
})

describe("resolveFormalPath", () => {
  it("章节走既有正式章路径规则，记忆落 wiki/memory", () => {
    expect(resolveFormalPath("/proj", { kind: "chapter", name: "第一章" })).toEqual({
      kind: "chapter",
      path: "/proj/wiki/chapters/第一章.md",
    })
    expect(resolveFormalPath("/proj", { kind: "memory", name: "设定" })).toEqual({
      kind: "memory",
      path: "/proj/wiki/memory/设定.md",
    })
  })

  it("未知 kind 直接拒绝，不猜成章节", () => {
    expect(() => resolveFormalPath("/proj", { kind: "outline", name: "x" })).toThrow(/kind/)
    expect(() => resolveFormalPath("/proj", { name: "x" })).toThrow(/kind/)
  })

  it("缺名字拒绝", () => {
    expect(() => resolveFormalPath("/proj", { kind: "chapter" })).toThrow(/name/)
  })

  it("名字里的路径分隔符被清洗，路径不逃出正式目录", () => {
    for (const name of ["../逃逸", "a/b", "..\\\\x"]) {
      const out = resolveFormalPath("/proj", { kind: "memory", name })
      expect(out.path.startsWith("/proj/wiki/memory/")).toBe(true)
      expect(out.path).not.toContain("/../")
    }
  })
})
