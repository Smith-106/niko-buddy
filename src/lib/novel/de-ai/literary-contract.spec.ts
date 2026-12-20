import { beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_NOVEL_CONFIG, type LlmConfig } from "@/stores/wiki-store"
import type { ContextPack } from "../context/context-engine"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import {
  OUTLINE_MODEL_SCHEMA_VERSION,
  outlineModelContentKey,
  validateOutlineModel,
  type OutlineModel,
} from "../planning/outline-model"
import { parseOutlineMarkdownToModel } from "../planning/outline-model-parse"
import {
  LITERARY_CONTRACT_HEADER,
  appendLiteraryContractToTaskBrief,
  buildLiteraryContractPromptBlock,
  extractLiteraryContractFromOutlineChapter,
  normalizeLiteraryContractInput,
  parseLiteraryContractFromTaskBrief,
  taskBriefHasLiteraryContract,
  validateLiteraryContract,
  validateOutlineLiteraryContract,
  type ChapterLiteraryContract,
} from "./literary-contract"

const fsReadFileMock = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>(async () => {
  const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
  err.code = "ENOENT"
  throw err
}))
const fsListMock = vi.hoisted(() => vi.fn<() => Promise<unknown[]>>(async () => []))

vi.mock("@/commands/fs", async () => {
  const actual = await vi.importActual<typeof import("@/commands/fs")>("@/commands/fs")
  return {
    ...actual,
    readFile: fsReadFileMock,
    listDirectory: fsListMock,
  }
})

import { generateTaskBrief } from "../chapter/deep-chapter-context-assembly"
import { DEFAULT_CHAPTER_LENGTH_SPEC } from "../chapter/deep-chapter-prompts"

const LLM: LlmConfig = {
  provider: "openai",
  apiKey: "sk-test",
  model: "gpt-4o",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128000,
}

const VALID_CONTRACT: ChapterLiteraryContract = {
  conflict: "黑衣执事封锁渡口索要密令，主角被迫押上家族信物强闯关卡",
  hook: "木箱暗格里滑出一张署着主角旧名的通缉令",
  thrillBeat: "主角当众反夺密令腰牌并震慑全场守卫",
  payoff: "前三章埋下的渡口暗桩首次站在主角一侧",
}

function makeBaseOutline(withContract = false): OutlineModel {
  return {
    schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
    updatedAt: "2026-12-03",
    volumes: [
      {
        number: 1,
        title: "第一卷",
        arc: "渡口风波",
        chapters: [
          {
            id: "v01c002",
            volume: 1,
            chapter: 2,
            title: "夜渡封关",
            pov: "林砚",
            arc: "渡口风波",
            entities: ["林砚", "黑衣执事"],
            foreshadow: { plant: ["FS-01"], payoff: [] },
            constraints: ["不得暴露真实师门"],
            prose: { goal: "强渡封锁关卡", scenes: ["渡口对峙", "夺牌突围"], emotion: "紧绷后扬眉" },
            ...(withContract ? { literaryContract: VALID_CONTRACT } : {}),
            updatedAt: "2026-12-03",
          },
        ],
      },
    ],
  }
}

describe("literary-contract 纯函数校验与序列化", () => {
  it("有效契约通过校验并能渲染、幂等追加与反解", () => {
    const res = validateLiteraryContract(VALID_CONTRACT)
    expect(res.valid).toBe(true)
    expect(res.issues).toEqual([])

    const block = buildLiteraryContractPromptBlock(res.normalized)
    expect(block.startsWith(LITERARY_CONTRACT_HEADER)).toBe(true)
    expect(block).toContain("核心冲突：")
    expect(block).toContain("章尾钩子：")
    expect(block).toContain("爽点节拍：")
    expect(block).toContain("兑现点：")

    const brief1 = appendLiteraryContractToTaskBrief("既有任务书内容", res.normalized)
    expect(taskBriefHasLiteraryContract(brief1)).toBe(true)
    const brief2 = appendLiteraryContractToTaskBrief(brief1, res.normalized)
    expect(brief2).toBe(brief1)

    const reparsed = parseLiteraryContractFromTaskBrief(brief1)
    expect(reparsed).toEqual(res.normalized)
  })

  it("拦截缺失、过短、空壳套话及 FIX-1 提前剧透", () => {
    const emptyRes = validateLiteraryContract({ conflict: "", hook: "短" })
    expect(emptyRes.valid).toBe(false)
    expect(emptyRes.issues.map((i) => `${i.field}:${i.code}`)).toEqual([
      "conflict:missing",
      "hook:too_short",
    ])

    const placeholderRes = validateLiteraryContract({
      conflict: "有冲突",
      hook: "制造悬念。",
      thrillBeat: "待定",
    })
    expect(placeholderRes.valid).toBe(false)
    expect(placeholderRes.issues.map((i) => `${i.field}:${i.code}`)).toEqual([
      "conflict:generic_placeholder",
      "hook:generic_placeholder",
      "thrillBeat:generic_placeholder",
    ])

    const spoilerRes = validateLiteraryContract({
      conflict: "林砚在暗室里与黑衣执事交锋",
      hook: "最终存活者是苏七，真相是Offer机制来自十年前的实验",
    })
    expect(spoilerRes.valid).toBe(false)
    expect(spoilerRes.issues.some((i) => i.field === "hook" && i.code === "spoiler_leak")).toBe(true)
  })

  it("normalizeLiteraryContractInput 兼容 snake_case 且四项皆空返回 undefined", () => {
    expect(normalizeLiteraryContractInput({})).toBeUndefined()
    expect(
      normalizeLiteraryContractInput({
        conflict: "  执事  封锁渡口  ",
        hook: "  木箱暗格出现  旧令  ",
        thrill_beat: "当众反压",
      }),
    ).toEqual({
      conflict: "执事 封锁渡口",
      hook: "木箱暗格出现 旧令",
      thrillBeat: "当众反压",
    })
  })
})

describe("OutlineModel 与 outline-model-parse 兼容性", () => {
  it("缺省 literaryContract 时 outlineModelContentKey 与既有 v2 结构完全一致", () => {
    const baseWithout = makeBaseOutline(false)
    const keyWithout = outlineModelContentKey(baseWithout)
    expect(keyWithout).not.toContain("literaryContract")

    const baseWith = makeBaseOutline(true)
    const keyWith = outlineModelContentKey(baseWith)
    expect(keyWith).toContain("literaryContract")
    expect(keyWith).not.toBe(keyWithout)

    expect(validateOutlineModel(baseWith).ok).toBe(true)
    expect(extractLiteraryContractFromOutlineChapter(baseWith.volumes[0]!.chapters[0]!)).toEqual(VALID_CONTRACT)
  })

  it("validateOutlineModel 防御性拒绝非法 literaryContract 字段且不抛异常", () => {
    const broken = makeBaseOutline(false) as unknown as {
      volumes: Array<{ chapters: Array<Record<string, unknown>> }>
    }
    broken.volumes[0]!.chapters[0]!.literaryContract = { conflict: 123, hook: null }
    const res = validateOutlineModel(broken as unknown as OutlineModel)
    expect(res.ok).toBe(false)
    expect(res.issues.some((i) => i.includes("literaryContract"))).toBe(true)
  })

  it("parseOutlineMarkdownToModel 解析 frontmatter 与 Markdown 小节里的冲突/钩子契约且不破坏既有关键词", () => {
    const fmMd = [
      "---",
      "volume: 1",
      "chapter: 2",
      "title: 夜渡封关",
      `conflict: ${VALID_CONTRACT.conflict}`,
      `hook: ${VALID_CONTRACT.hook}`,
      `thrill_beat: ${VALID_CONTRACT.thrillBeat}`,
      `payoff: ${VALID_CONTRACT.payoff}`,
      "---",
      "## 第2章 夜渡封关",
      "### 本章目标",
      "强渡封关",
    ].join("\n")
    const fmParsed = parseOutlineMarkdownToModel(fmMd, { updatedAt: "2026-12-03" })
    expect(fmParsed.model.volumes[0]!.chapters[0]!.literaryContract).toEqual(VALID_CONTRACT)

    const headingMd = [
      "# 第一卷 渡口风波",
      "## 第2章 夜渡封关",
      "### 本章目标",
      "强渡封关",
      "### 核心冲突",
      VALID_CONTRACT.conflict,
      "### 钩子目标",
      VALID_CONTRACT.hook,
      "### 爽点节拍",
      VALID_CONTRACT.thrillBeat!,
      "### 兑现点",
      VALID_CONTRACT.payoff!,
      "### 章尾钩子",
      "渡口灯火骤灭",
    ].join("\n")
    const headingParsed = parseOutlineMarkdownToModel(headingMd, { updatedAt: "2026-12-03" })
    const ch = headingParsed.model.volumes[0]!.chapters[0]!
    expect(ch.literaryContract).toEqual(VALID_CONTRACT)
    expect(ch.arc).toBe("渡口灯火骤灭")
  })
})

describe("generateTaskBrief 大纲契约自动注入与 fail-open 校验", () => {
  beforeEach(() => {
    fsReadFileMock.mockReset()
    fsReadFileMock.mockImplementation(async () => {
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    fsListMock.mockReset()
    fsListMock.mockResolvedValue([])
  })

  function makeStreamDeps(briefBody: string) {
    return {
      buildContextPack: vi.fn(),
      contextPackToPrompt: vi.fn(),
      reviewChapter: vi.fn(),
      streamChat: vi.fn(async (_c: LlmConfig, _msgs: ChatMessage[], callbacks: StreamCallbacks) => {
        callbacks.onToken(briefBody)
        callbacks.onDone()
      }),
    }
  }

  it("大纲含合法 literaryContract 时自动注入任务书", async () => {
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/.novel/outline-model.json")) {
        return JSON.stringify(makeBaseOutline(true))
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })

    const brief = await generateTaskBrief(
      {
        projectPath: "/proj",
        userRequest: "写第2章",
        chapterNumber: 2,
        llmConfig: LLM,
        novelConfig: { ...DEFAULT_NOVEL_CONFIG, autoPlanningEnabled: false },
      },
      LLM,
      makeStreamDeps("本章任务书基础内容") as never,
      undefined,
      {},
      "大纲",
      "上下文",
      DEFAULT_CHAPTER_LENGTH_SPEC,
      undefined,
      { task: "第2章" } as unknown as ContextPack,
      undefined,
    )

    expect(brief).toContain(LITERARY_CONTRACT_HEADER)
    expect(brief).toContain(VALID_CONTRACT.conflict)
    expect(brief).toContain(VALID_CONTRACT.hook)
  })

  it("大纲文学契约为空壳套话时拒绝注入并通过 onThinking 警告（fail-open 不阻断）", async () => {
    const hollowOutline = makeBaseOutline(false)
    hollowOutline.volumes[0]!.chapters[0]!.literaryContract = {
      conflict: "有冲突",
      hook: "制造悬念",
    }
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/.novel/outline-model.json")) {
        return JSON.stringify(hollowOutline)
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })

    const thinking: string[] = []
    const brief = await generateTaskBrief(
      {
        projectPath: "/proj",
        userRequest: "写第2章",
        chapterNumber: 2,
        llmConfig: LLM,
        novelConfig: { ...DEFAULT_NOVEL_CONFIG, autoPlanningEnabled: false },
      },
      LLM,
      makeStreamDeps("本章任务书基础内容") as never,
      undefined,
      { onThinking: (t) => thinking.push(t) },
      "大纲",
      "上下文",
      DEFAULT_CHAPTER_LENGTH_SPEC,
      undefined,
      { task: "第2章" } as unknown as ContextPack,
      undefined,
    )

    expect(brief).toBe("本章任务书基础内容")
    expect(brief).not.toContain(LITERARY_CONTRACT_HEADER)
    expect(thinking.join("\n")).toContain("文学契约校验提示")
    expect(thinking.join("\n")).toContain("literaryContract[conflict/generic_placeholder]")
  })

  it("validateOutlineModel 机械拦截全空、占位套话、过短及扩展 FIX-1 剧透词，同时兼容局部单侧契约", () => {
    const base = makeBaseOutline(true)
    expect(validateOutlineModel(base).ok).toBe(true)

    const cases: Array<{ label: string; contract: ChapterLiteraryContract; expectedSub: string }> = [
      { label: "全空契约", contract: { conflict: "   ", hook: "" }, expectedSub: "literaryContract[contract/missing]" },
      { label: "占位套话", contract: { conflict: "有冲突", hook: "合理钩子超过六个汉字" }, expectedSub: "literaryContract[conflict/generic_placeholder]" },
      { label: "过短字段", contract: { conflict: "短", hook: "合理钩子超过六个汉字" }, expectedSub: "literaryContract[conflict/too_short]" },
      { label: "Offer是剧透", contract: { conflict: "Offer 是陷阱的真正本质", hook: "合理钩子超过六个汉字" }, expectedSub: "literaryContract[conflict/spoiler_leak]" },
      { label: "唯一存活剧透", contract: { conflict: "合理冲突不少于六个字", hook: "唯一存活者将打开青铜门" }, expectedSub: "literaryContract[hook/spoiler_leak]" },
      { label: "机制名与凶手就是剧透", contract: { conflict: "合理冲突不少于六个字", hook: "合理钩子超过六个汉字", thrillBeat: "机制名被彻底说破", payoff: "凶手就是李管事" }, expectedSub: "spoiler_leak" },
    ]
    for (const c of cases) {
      const candidate = structuredClone(base)
      candidate.volumes[0]!.chapters[0]!.literaryContract = c.contract
      const checked = validateOutlineModel(candidate)
      expect(checked.ok, c.label).toBe(false)
      expect(checked.issues.join("\n"), c.label).toContain(c.expectedSub)
      expect(validateOutlineLiteraryContract(c.contract).length, c.label).toBeGreaterThan(0)
    }

    // 局部 Markdown 仅填写核心冲突时：outline-model 放行落盘，但 generateTaskBrief 双必填校验拦截注入
    const partialOutline = structuredClone(base)
    partialOutline.volumes[0]!.chapters[0]!.literaryContract = {
      conflict: "黑衣执事当众搜检渡口木箱并逼主角缴牌",
      hook: "",
    }
    expect(validateOutlineModel(partialOutline).ok).toBe(true)
    expect(validateOutlineLiteraryContract(partialOutline.volumes[0]!.chapters[0]!.literaryContract)).toEqual([])
  })

  it("局部契约缺 hook 时 generateTaskBrief 通过 validateLiteraryContract 跳过注入并警告", async () => {
    const partialOutline = makeBaseOutline(false)
    partialOutline.volumes[0]!.chapters[0]!.literaryContract = {
      conflict: "黑衣执事当众搜检渡口木箱并逼主角缴牌",
      hook: "",
    }
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/.novel/outline-model.json")) {
        return JSON.stringify(partialOutline)
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })

    const thinking: string[] = []
    const brief = await generateTaskBrief(
      {
        projectPath: "/proj",
        userRequest: "写第2章",
        chapterNumber: 2,
        llmConfig: LLM,
        novelConfig: { ...DEFAULT_NOVEL_CONFIG, autoPlanningEnabled: false },
      },
      LLM,
      makeStreamDeps("本章任务书基础内容") as never,
      undefined,
      { onThinking: (t) => thinking.push(t) },
      "大纲",
      "上下文",
      DEFAULT_CHAPTER_LENGTH_SPEC,
      undefined,
      { task: "第2章" } as unknown as ContextPack,
      undefined,
    )

    expect(brief).toBe("本章任务书基础内容")
    expect(brief).not.toContain(LITERARY_CONTRACT_HEADER)
    expect(thinking.join("\n")).toContain("[hook/missing]")
  })
})
