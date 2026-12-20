// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"

const fsMocks = vi.hoisted(() => ({
  files: new Map<string, string>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
  createDirectory: vi.fn<(path: string) => Promise<void>>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
    createDirectory: fsMocks.createDirectory,
  }
})

import {
  CHARACTER_WORKSTATION_STORE_VERSION,
  LEGACY_WORKSTATION_DRAFTS_KEY,
  createEmptyCharacterWorkstationStore,
  loadCharacterWorkstationStore,
  migrateLegacyWorkstationDrafts,
  normalizeCharacterWorkstationStore,
  parseWorkstationDraftFields,
  saveCharacterWorkstationDraft,
  syncWorkstationDraftToCanonicalEntity,
  toCharacterWorkstationDraftMap,
} from "./character-workstation-store"

setupDomGlobals()

const PROJECT_A = "E:/Projects/NovelA"
const PROJECT_B = "E:/Projects/NovelB"

function makeEnoentError(path: string): Error {
  const err: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory, open '${path}'`)
  err.code = "ENOENT"
  return err
}

beforeEach(() => {
  fsMocks.files.clear()
  localStorage.clear()
  vi.clearAllMocks()

  fsMocks.createDirectory.mockResolvedValue(undefined)
  fsMocks.readFile.mockImplementation(async (path: string) => {
    const content = fsMocks.files.get(path)
    if (content === undefined) {
      throw makeEnoentError(path)
    }
    return content
  })
  fsMocks.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
    fsMocks.files.set(path, content)
  })
})

afterEach(() => {
  localStorage.clear()
})

describe("character-workstation-store", () => {
  it("规范化载荷与空存储构造：过滤非法条目并保留 committedAt", () => {
    expect(createEmptyCharacterWorkstationStore()).toEqual({
      version: CHARACTER_WORKSTATION_STORE_VERSION,
      updatedAt: "",
      entries: {},
    })
    expect(normalizeCharacterWorkstationStore(null)).toEqual(createEmptyCharacterWorkstationStore())
    expect(normalizeCharacterWorkstationStore([])).toEqual(createEmptyCharacterWorkstationStore())
    expect(
      normalizeCharacterWorkstationStore({
        updatedAt: 123,
        entries: [],
      }),
    ).toEqual(createEmptyCharacterWorkstationStore())

    const normalized = normalizeCharacterWorkstationStore({
      updatedAt: " 2026-12-01T00:00:00.000Z ",
      entries: {
        "  ": { draft: "ignored" },
        badNull: null,
        badArray: [],
        badDraftType: { draft: 42 },
        c1: {
          draft: "林烬草稿",
          updatedAt: "2026-12-01T00:00:01.000Z",
          committedAt: " 2026-12-01T00:00:02.000Z ",
        },
        c2: {
          draft: "苏遥草稿",
          updatedAt: 999,
          committedAt: "   ",
        },
      },
    })
    expect(normalized).toEqual({
      version: 1,
      updatedAt: "2026-12-01T00:00:00.000Z",
      entries: {
        c1: {
          draft: "林烬草稿",
          updatedAt: "2026-12-01T00:00:01.000Z",
          committedAt: "2026-12-01T00:00:02.000Z",
        },
        c2: {
          draft: "苏遥草稿",
          updatedAt: "",
        },
      },
    })
    expect(toCharacterWorkstationDraftMap(normalized)).toEqual({
      c1: "林烬草稿",
      c2: "苏遥草稿",
    })
  })

  it("loadCharacterWorkstationStore 在空路径、缺失、损坏 JSON 与意外读异常时 fail-open 降级", async () => {
    expect(await loadCharacterWorkstationStore("   ")).toEqual(createEmptyCharacterWorkstationStore())
    expect(fsMocks.readFile).not.toHaveBeenCalled()

    expect(await loadCharacterWorkstationStore(PROJECT_A)).toEqual(createEmptyCharacterWorkstationStore())

    fsMocks.files.set(`${PROJECT_A}/.novel/character-workstation.json`, "{corrupt json")
    expect(await loadCharacterWorkstationStore(PROJECT_A)).toEqual(createEmptyCharacterWorkstationStore())

    fsMocks.readFile.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    expect(await loadCharacterWorkstationStore(PROJECT_A)).toEqual(createEmptyCharacterWorkstationStore())
  })

  it("saveCharacterWorkstationDraft 实现多项目严格隔离、保留 committedAt、序列化并发写并校验入参", async () => {
    await expect(saveCharacterWorkstationDraft(" ", "c1", "x")).rejects.toThrow("缺少项目路径")
    await expect(saveCharacterWorkstationDraft(PROJECT_A, " ", "x")).rejects.toThrow("缺少角色标识")

    await saveCharacterWorkstationDraft(PROJECT_A, "c1", "A项目-林烬草稿", {
      now: () => "2026-12-01T01:00:00.000Z",
    })
    await saveCharacterWorkstationDraft(PROJECT_B, "c1", "B项目-同名ID独立草稿", {
      now: () => "2026-12-01T02:00:00.000Z",
    })

    const storeA = await loadCharacterWorkstationStore(PROJECT_A)
    const storeB = await loadCharacterWorkstationStore(PROJECT_B)
    expect(toCharacterWorkstationDraftMap(storeA)).toEqual({ c1: "A项目-林烬草稿" })
    expect(toCharacterWorkstationDraftMap(storeB)).toEqual({ c1: "B项目-同名ID独立草稿" })

    // 并发写同项目下两个不同角色，不得丢写
    await Promise.all([
      saveCharacterWorkstationDraft(PROJECT_A, "c2", "A项目-苏遥草稿"),
      saveCharacterWorkstationDraft(PROJECT_A, "c3", "A项目-顾渊草稿"),
    ])
    const afterConcurrent = await loadCharacterWorkstationStore(PROJECT_A)
    expect(toCharacterWorkstationDraftMap(afterConcurrent)).toEqual({
      c1: "A项目-林烬草稿",
      c2: "A项目-苏遥草稿",
      c3: "A项目-顾渊草稿",
    })
  })

  it("migrateLegacyWorkstationDrafts 仅在项目空库且旧键有效时一次性迁移并清理，防止跨项目串库", async () => {
    // 1. 空项目路径：不读也不删 legacy
    const readSpy = vi.fn(() => JSON.stringify({ c1: "旧草稿" }))
    const removeSpy = vi.fn()
    expect(await migrateLegacyWorkstationDrafts("  ", readSpy, removeSpy)).toEqual(
      createEmptyCharacterWorkstationStore(),
    )
    expect(readSpy).not.toHaveBeenCalled()
    expect(removeSpy).not.toHaveBeenCalled()

    // 2. readStorage 异常 / 空值 / 非法 JSON / 数组 / 空有效条目：安全返回空库不删旧键
    expect(
      await migrateLegacyWorkstationDrafts(
        PROJECT_A,
        () => {
          throw new Error("storage blocked")
        },
        removeSpy,
      ),
    ).toEqual(createEmptyCharacterWorkstationStore())
    expect(await migrateLegacyWorkstationDrafts(PROJECT_A, () => "   ", removeSpy)).toEqual(
      createEmptyCharacterWorkstationStore(),
    )
    expect(await migrateLegacyWorkstationDrafts(PROJECT_A, () => "{broken", removeSpy)).toEqual(
      createEmptyCharacterWorkstationStore(),
    )
    expect(await migrateLegacyWorkstationDrafts(PROJECT_A, () => '["arr"]', removeSpy)).toEqual(
      createEmptyCharacterWorkstationStore(),
    )
    expect(
      await migrateLegacyWorkstationDrafts(
        PROJECT_A,
        () => JSON.stringify({ " ": "blank", bad: 123 }),
        removeSpy,
      ),
    ).toEqual(createEmptyCharacterWorkstationStore())
    expect(removeSpy).not.toHaveBeenCalled()

    // 3. 真实 localStorage 一次性迁移到 Project A 并自动删除全局键；随后打开 Project B 保持空库隔离
    localStorage.setItem(
      LEGACY_WORKSTATION_DRAFTS_KEY,
      JSON.stringify({ c1: "旧全局林烬草稿", c2: "旧全局苏遥草稿" }),
    )
    const migratedA = await migrateLegacyWorkstationDrafts(PROJECT_A, undefined, undefined, {
      now: () => "2026-12-01T03:00:00.000Z",
    })
    expect(toCharacterWorkstationDraftMap(migratedA)).toEqual({
      c1: "旧全局林烬草稿",
      c2: "旧全局苏遥草稿",
    })
    expect(localStorage.getItem(LEGACY_WORKSTATION_DRAFTS_KEY)).toBeNull()

    const loadedB = await migrateLegacyWorkstationDrafts(PROJECT_B)
    expect(toCharacterWorkstationDraftMap(loadedB)).toEqual({})

    // 4. 非空项目 store 绝不覆盖已有项目数据，也不触碰旧全局键
    localStorage.setItem(LEGACY_WORKSTATION_DRAFTS_KEY, JSON.stringify({ c1: "不应覆盖A" }))
    const untouchedA = await migrateLegacyWorkstationDrafts(PROJECT_A)
    expect(untouchedA.entries.c1?.draft).toBe("旧全局林烬草稿")
    expect(localStorage.getItem(LEGACY_WORKSTATION_DRAFTS_KEY)).toContain("不应覆盖A")

    // 5. removeStorage 抛错不影响已落盘迁移结果
    localStorage.clear()
    const throwingRemove = vi.fn(() => {
      throw new Error("remove denied")
    })
    const migratedB = await migrateLegacyWorkstationDrafts(
      PROJECT_B,
      () => JSON.stringify({ c9: "B迁移草稿" }),
      throwingRemove,
    )
    expect(migratedB.entries.c9?.draft).toBe("B迁移草稿")
    expect(throwingRemove).toHaveBeenCalledTimes(1)

    // 6. 默认 localStorage.getItem 抛异常时亦 fail-open 返回当前 store
    const projC = "E:/Projects/NovelC"
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => {
      throw new Error("storage disabled")
    })
    try {
      expect(await migrateLegacyWorkstationDrafts(projC)).toEqual(createEmptyCharacterWorkstationStore())
    } finally {
      getItemSpy.mockRestore()
    }
  })

  it("并发队列首写失败时不阻断后续同项目写入", async () => {
    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("transient-fail"))
    const first = saveCharacterWorkstationDraft(PROJECT_A, "c1", "失败草稿")
    const second = saveCharacterWorkstationDraft(PROJECT_A, "c2", "后续成功草稿", {
      now: () => "2026-12-01T08:00:00.000Z",
    })
    await expect(first).rejects.toThrow("transient-fail")
    const saved = await second
    expect(saved.entries.c2?.draft).toBe("后续成功草稿")
    expect(saved.entries.c1).toBeUndefined()
  })

  it("parseWorkstationDraftFields 支持结构化欲望/缺陷/定位与纯文本兜底映射", () => {
    expect(
      parseWorkstationDraftFields(
        { id: "c1", name: "林烬", category: "主角" },
        "- 欲望：守住旧城火种\n- 缺陷：过度自责",
      ),
    ).toEqual({
      role: "主角",
      desire: "守住旧城火种",
      flaw: "过度自责",
    })

    expect(
      parseWorkstationDraftFields(
        { id: "c2", name: "顾渊" },
        "role: 反派\ndesire: 重启古阵\nflaw: 刚愎自用\n补充笔记",
      ),
    ).toEqual({
      role: "反派",
      desire: "重启古阵",
      flaw: "刚愎自用",
    })

    expect(
      parseWorkstationDraftFields(
        { id: "c3", name: "苏遥", category: "配角", description: "温和医者" },
        "缺陷：容易心软",
      ),
    ).toEqual({
      role: "配角",
      desire: "温和医者",
      flaw: "容易心软",
    })

    expect(
      parseWorkstationDraftFields(
        { id: "c4", name: "无名" },
        "寻找失散的师兄\n顺便调查废墟",
      ),
    ).toEqual({
      role: "角色",
      desire: "寻找失散的师兄；顺便调查废墟",
      flaw: "待补充",
    })
  })

  it("syncWorkstationDraftToCanonicalEntity 写回 wiki/entities/characters/<safe>.md 并更新 committedAt", async () => {
    await expect(
      syncWorkstationDraftToCanonicalEntity("", { id: "c1", name: "林烬" }, "草稿"),
    ).rejects.toThrow("缺少项目路径")
    await expect(
      syncWorkstationDraftToCanonicalEntity(PROJECT_A, { id: " ", name: "林烬" }, "草稿"),
    ).rejects.toThrow("缺少角色标识")
    await expect(
      syncWorkstationDraftToCanonicalEntity(PROJECT_A, { id: "c1", name: " " }, "草稿"),
    ).rejects.toThrow("缺少角色名称")
    await expect(
      syncWorkstationDraftToCanonicalEntity(PROJECT_A, { id: "c1", name: "林烬" }, "   "),
    ).rejects.toThrow("角色工位草稿不能为空")

    await saveCharacterWorkstationDraft(PROJECT_A, "c1", "旧草稿", {
      now: () => "2026-12-01T04:00:00.000Z",
    })

    const result = await syncWorkstationDraftToCanonicalEntity(
      PROJECT_A,
      { id: "c1", name: "林烬:甲", category: "主角" },
      "欲望：护送遗孤\n缺陷：旧伤未愈",
      { now: () => "2026-12-01T05:00:00.000Z" },
    )

    expect(result.entityPath).toBe(`${PROJECT_A}/wiki/entities/characters/林烬_甲.md`)
    const md = fsMocks.files.get(result.entityPath)
    expect(md).toContain('name: "林烬:甲"')
    expect(md).toContain('role: "主角"')
    expect(md).toContain("- 欲望：护送遗孤")
    expect(md).toContain("- 缺陷：旧伤未愈")

    expect(result.committedAt).toBe("2026-12-01T05:00:00.000Z")
    expect(result.store.entries.c1).toEqual({
      draft: "欲望：护送遗孤\n缺陷：旧伤未愈",
      updatedAt: "2026-12-01T04:00:00.000Z",
      committedAt: "2026-12-01T05:00:00.000Z",
    })

    // 再次 saveCharacterWorkstationDraft 应保留既有 committedAt
    const afterReedit = await saveCharacterWorkstationDraft(PROJECT_A, "c1", "二版草稿", {
      now: () => "2026-12-01T06:00:00.000Z",
    })
    expect(afterReedit.entries.c1?.committedAt).toBe("2026-12-01T05:00:00.000Z")

    // 无既有条目直接提交时 updatedAt 回落 now；正典写入失败时不写 committedAt
    const directResult = await syncWorkstationDraftToCanonicalEntity(
      PROJECT_B,
      { id: "c2", name: "苏遥" },
      "调查迷雾源头",
      { now: () => "2026-12-01T07:00:00.000Z" },
    )
    expect(directResult.store.entries.c2?.updatedAt).toBe("2026-12-01T07:00:00.000Z")

    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk-full"))
    await expect(
      syncWorkstationDraftToCanonicalEntity(PROJECT_B, { id: "c3", name: "顾渊" }, "夺回玉符"),
    ).rejects.toThrow("disk-full")
    expect((await loadCharacterWorkstationStore(PROJECT_B)).entries.c3).toBeUndefined()
  })
})
