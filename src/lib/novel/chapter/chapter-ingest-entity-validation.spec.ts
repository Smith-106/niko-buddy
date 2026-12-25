import { describe, expect, it, vi } from "vitest"

// loadEntityLinkIndex 的外层 catch（ISS-20260709-025 PAT-IM2）：实体文件枚举失败时
// 必须降级为空索引 + 记诊断，控制流不变。注意 readFile 的失败在更内层逐项吞掉
// （L29-32），所以要命中外层 catch 必须让 listEntityFiles 本身 reject。
const listEntityFilesStub = vi.hoisted(() => vi.fn())
const readFileStub = vi.hoisted(() => vi.fn())
const fileExistsStub = vi.hoisted(() => vi.fn())
const warnStub = vi.hoisted(() => vi.fn())
const errorStub = vi.hoisted(() => vi.fn())

vi.mock("../canon/entity-subdir-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/entity-subdir-resolver")>()
  return { ...actual, listEntityFiles: listEntityFilesStub }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, readFile: readFileStub, fileExists: fileExistsStub }
})

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return { ...actual, logger: { ...actual.logger, warn: warnStub, error: errorStub } }
})

import {
  loadEntityLinkIndex,
  validateCanonConflicts,
  validateEntityReferences,
} from "./chapter-ingest-entity-validation"
import type { ChapterSnapshot } from "./chapter-ingest"

describe("DEF-W2-040: loadEntityLinkIndex 诚实区分缺失与非 ENOENT 故障", () => {
  it("entities 目录缺失（ENOENT）时返回空索引；非 ENOENT 枚举或读错向上传播", async () => {
    warnStub.mockClear()
    listEntityFilesStub.mockRejectedValueOnce(new Error("ENOENT: no such file or directory"))
    const emptyIdx = await loadEntityLinkIndex("proj-1")
    expect(emptyIdx).toBeDefined()

    listEntityFilesStub.mockRejectedValueOnce(new Error("EACCES: enumerate boom"))
    await expect(loadEntityLinkIndex("proj-1")).rejects.toThrow("EACCES: enumerate boom")
    expect(warnStub).toHaveBeenCalled()

    listEntityFilesStub.mockResolvedValueOnce([{ name: "hero", path: "proj-1/wiki/entities/hero.md" }])
    readFileStub.mockRejectedValueOnce(new Error("EIO: disk read error"))
    await expect(loadEntityLinkIndex("proj-1")).rejects.toThrow("EIO: disk read error")
  })
})

describe("DEF-W2-040: validateEntityReferences 不再将探针异常静默判为 entityIsNew=true", () => {
  it("fileExists 非 ENOENT 报错时输出 validation_failed 且不写入 entityIsNew=true", async () => {
    warnStub.mockClear()
    fileExistsStub.mockRejectedValue(new Error("EACCES: permission denied"))
    const snapshot = {
      characters: ["林深"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
    } as unknown as ChapterSnapshot

    try {
      const warnings = await validateEntityReferences("/proj", snapshot)
      expect(snapshot.entityIsNew?.["林深"]).toBeUndefined()
      expect(warnings).toEqual([
        expect.objectContaining({
          type: "validation_failed",
          message: expect.stringContaining("林深"),
        }),
      ])
    } finally {
      fileExistsStub.mockReset()
    }
  })
})

describe("DEF-W2-040: validateCanonConflicts 仅 ENOENT 跳过，非 ENOENT 与运行时错误向上传播", () => {
  it("wiki/canon.md 缺失（ENOENT）时返回空告警；EACCES 或快照结构损坏向上抛出以触发 DEF-034", async () => {
    warnStub.mockClear()
    errorStub.mockClear()
    readFileStub.mockRejectedValueOnce(new Error("ENOENT: canon missing"))
    const skipped = await validateCanonConflicts("/proj", { events: ["推翻前文"] } as never)
    expect(skipped).toEqual([])

    readFileStub.mockRejectedValueOnce(new Error("EACCES: canon unreadable"))
    await expect(
      validateCanonConflicts("/proj", { events: ["正常事件"] } as never),
    ).rejects.toThrow("EACCES: canon unreadable")

    readFileStub.mockResolvedValueOnce("# 正史")
    await expect(
      validateCanonConflicts("/proj", { events: undefined } as never),
    ).rejects.toThrow()
  })
})

describe("Wave 6: validateCanonConflicts 真实解析 wiki/canon.md 与原文引用核验", () => {
  it("检出正史已故角色在活跃出场/事件中的复现冲突，同时放行回忆/梦境/遗物语境与假死记录", async () => {
    const canonMd = [
      "# 正史铁律",
      "- 林长风：已故（第 3 章于黑风崖阵亡）",
      "- 苏挽舟：曾传言身亡，但实际假死脱身（未死）",
      "- 第 5 章老掌柜赵三在城破时陨落。",
    ].join("\n")

    // 1) 已故角色在无回忆语境的事件与人物表中复现 -> 命中 canon_conflict
    readFileStub.mockResolvedValueOnce(canonMd)
    const activeWarnings = await validateCanonConflicts("/proj", {
      characters: ["林长风", "苏挽舟", "赵三"],
      events: ["林长风率领暗卫夜袭南门", "苏挽舟在茶楼现身接头"],
    } as unknown as ChapterSnapshot)
    expect(activeWarnings.some((w) => w.type === "canon_conflict" && w.message.includes("林长风"))).toBe(true)
    expect(activeWarnings.some((w) => w.type === "canon_conflict" && w.message.includes("赵三"))).toBe(true)
    // 苏挽舟被标为“假死/未死”，不应误报已故冲突
    expect(activeWarnings.some((w) => w.message.includes("苏挽舟"))).toBe(false)

    // 2) 回忆/遗物/提起语境下提及已故角色 -> 零误报
    readFileStub.mockResolvedValueOnce(canonMd)
    const flashbackWarnings = await validateCanonConflicts("/proj", {
      characters: ["林长风"],
      events: ["主角摩挲着林长风生前留下的遗物，在梦境中回忆起当年往事"],
    } as unknown as ChapterSnapshot)
    expect(flashbackWarnings).toEqual([])
  })

  it("检出违反正典禁止性铁律的事件，且不误伤明确否定/遵守禁令的事件", async () => {
    const canonMd = [
      "# 世界观禁令",
      "- 林渊绝不可使用血祭禁术",
      "- 禁止在黑风谷内使用火系法术",
    ].join("\n")

    readFileStub.mockResolvedValueOnce(canonMd)
    const violated = await validateCanonConflicts("/proj", {
      characters: ["林渊"],
      events: [
        "林渊情急之下强行发动血祭禁术击退强敌",
        "众人在黑风谷施展火系法术焚毁妖藤",
      ],
    } as unknown as ChapterSnapshot)
    expect(violated.some((w) => w.type === "canon_conflict" && w.message.includes("血祭禁术"))).toBe(true)
    expect(violated.some((w) => w.type === "canon_conflict" && w.message.includes("火系法术"))).toBe(true)

    // 遵守禁令或仅途径地点未触犯禁令 -> 零误报
    readFileStub.mockResolvedValueOnce(canonMd)
    const compliant = await validateCanonConflicts("/proj", {
      characters: ["林渊"],
      events: [
        "林渊果断拒绝使用血祭禁术，改用剑阵破敌",
        "林渊路过黑风谷采集草药后悄然撤离",
      ],
    } as unknown as ChapterSnapshot)
    expect(compliant).toEqual([])
  })

  it("提供 chapterContent 时核验事件中长度 >= 8 的引用片段，拦截无正文依据的幻觉引用", async () => {
    readFileStub.mockResolvedValueOnce("# 正史\n暂无新增禁令。")
    const chapterText =
      "林渊按住刀柄，冷声道：“今夜谁敢越过石桥半步，便休怪刀下无情。”说完转身步入雨幕。"

    const warnings = await validateCanonConflicts(
      "/proj",
      {
        characters: ["林渊"],
        events: [
          "林渊立下警告：“今夜谁敢越过石桥半步，便休怪刀下无情。”",
          "林渊短语：“休怪无情”",
          "沈清低声宣告：“天明之前全城铁骑必将倒戈归降北境。”",
        ],
      } as unknown as ChapterSnapshot,
      { chapterContent: chapterText },
    )

    // 原文存在的长引用与短引用 (< 8 字) 均放行；正文不存在的幻觉长引用被精准标出
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({
      type: "canon_conflict",
      message: expect.stringContaining("天明之前全城铁骑必将倒戈归降北境"),
    })
  })

  it("AI-P1-6: 埋葬/祭奠/击杀语境不误标同行主角为已故（仅标真正已故角色）", async () => {
    const canonMd = [
      "# 正史铁律",
      "- 林远亲手埋葬了已故的师父老周",
      "- 林长风：已故（被林远安葬于黑风崖）",
      "- 林远在城外安葬了已故的护法沈默",
    ].join("\n")

    readFileStub.mockResolvedValueOnce(canonMd)
    const warnings = await validateCanonConflicts("/proj", {
      characters: ["林远", "老周", "林长风", "沈默"],
      events: [
        "林远在客栈中清点行囊准备北上",
        "老周突然推开客栈大门与众人对饮",
        "沈默提刀拦住山道",
      ],
    } as unknown as ChapterSnapshot)

    // 老周、林长风、沈默均被准确标为已故冲突；主角林远绝不被误标已故
    expect(warnings.some((w) => w.type === "canon_conflict" && w.message.includes("老周"))).toBe(true)
    expect(warnings.some((w) => w.type === "canon_conflict" && w.message.includes("林长风"))).toBe(true)
    expect(warnings.some((w) => w.type === "canon_conflict" && w.message.includes("沈默"))).toBe(true)
    expect(warnings.some((w) => w.message.includes('"林远"'))).toBe(false)
  })

  it("SPEC-009: Markdown 粗体/括号标签前缀与已故角色间含空格时不误标前导标签为已故", async () => {
    const canonMd = [
      "# 正史铁律",
      "- **天魔宗** 林舟已故于黑崖之战",
      "- [北境] 顾寒阵亡",
    ].join("\n")

    readFileStub.mockResolvedValueOnce(canonMd)
    const warnings = await validateCanonConflicts("/proj", {
      characters: ["天魔宗", "北境", "林舟", "顾寒"],
      events: [
        "天魔宗长老在山门集结",
        "北境援军抵达城下",
        "林舟大步走进客栈",
        "顾寒挥剑迎战",
      ],
    } as unknown as ChapterSnapshot)

    expect(warnings.some((w) => w.message.includes('"林舟"'))).toBe(true)
    expect(warnings.some((w) => w.message.includes('"顾寒"'))).toBe(true)
    expect(warnings.some((w) => w.message.includes('"天魔宗"'))).toBe(false)
    expect(warnings.some((w) => w.message.includes('"北境"'))).toBe(false)
  })
})
