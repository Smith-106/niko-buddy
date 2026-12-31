// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import type { CharacterAura, CharacterAuraBinding } from "../character/character-aura-types"

const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn(),
  readFile: vi.fn(),
}))

const loggerMocks = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

vi.mock("@/commands/fs", () => ({
  listDirectory: fsMocks.listDirectory,
  readFile: fsMocks.readFile,
  createDirectory: vi.fn(),
  writeFileAtomic: vi.fn(),
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: loggerMocks,
  }
})

import {
  DEFAULT_VOICE_SIMILARITY_THRESHOLD,
  DEFAULT_VOICE_WINDOW_CHAPTERS,
  auditChapterCharacterVoices,
  auditProjectCharacterVoices,
  extractAuraVoiceRules,
  extractChapterDialogueSamples,
  formatCharacterVoiceAuditDigest,
  type VoiceAuditChapterInput,
} from "./character-voice-audit"

function makeAura(overrides: Partial<CharacterAura> & { id: string; name: string }): CharacterAura {
  return {
    builtIn: false,
    sourceNote: "test",
    corpus: "",
    styleDescription: "",
    behaviorRules: "",
    boundaries: "",
    notes: "",
    ...overrides,
  }
}

describe("character-voice-audit", () => {
  beforeEach(() => {
    fsMocks.listDirectory.mockReset()
    fsMocks.readFile.mockReset()
    loggerMocks.warn.mockReset()
  })

  it("attributes prefix, suffix, alias, and multi-quote dialogues accurately with 1-based line numbers", () => {
    const chapter = [
      "---",
      'title: "雨夜暗涌"',
      "chapter_number: 12",
      "---",
      "",
      "周守业冷笑道：“账本上的亏空，谁也别想糊弄过去！”",
      "“可大人明鉴，那笔银子早入公库了。”苏砚秋轻声问。",
      "老周盯着苏砚秋，沉声道：「此事你最好别插手。」",
      '『休得胡言！』砚秋回道："白纸黑字俱在。"',
      "***",
      "“外头起风了。”",
    ].join("\n")

    const result = extractChapterDialogueSamples(chapter, [
      { characterName: "周守业", aliases: ["老周", "周大人"] },
      { characterName: "苏砚秋", aliases: ["砚秋"] },
    ])

    expect(result.unattributedCount).toBe(1)
    expect(result.samples).toHaveLength(5)

    expect(result.samples[0]).toMatchObject({
      characterName: "周守业",
      matchedAlias: "周守业",
      lineNumber: 6,
      attributionSource: "prefix",
      quoteStyle: "curly",
    })
    expect(result.samples[1]).toMatchObject({
      characterName: "苏砚秋",
      matchedAlias: "苏砚秋",
      lineNumber: 7,
      attributionSource: "suffix",
      quoteStyle: "curly",
    })
    // 前向句中"盯着苏砚秋"为受事对象，说话人应归属给主语"老周"（周守业）
    expect(result.samples[2]).toMatchObject({
      characterName: "周守业",
      matchedAlias: "老周",
      lineNumber: 8,
      attributionSource: "prefix",
      quoteStyle: "corner",
    })
    expect(result.samples[3]).toMatchObject({
      characterName: "苏砚秋",
      matchedAlias: "砚秋",
      lineNumber: 9,
      attributionSource: "suffix",
      quoteStyle: "double_corner",
    })
    expect(result.samples[4]).toMatchObject({
      characterName: "苏砚秋",
      matchedAlias: "砚秋",
      lineNumber: 9,
      attributionSource: "prefix",
      quoteStyle: "straight",
    })
  })

  it("detects aura forbidden words / OOC violations with exact line number, excerpt, and speech metrics", () => {
    const zhouAura = makeAura({
      id: "aura-zhou",
      name: "周守业",
      boundaries: "严禁使用「老铁」「绝绝子」，不要说卧槽、滚蛋。",
      valueAntiPatterns: "禁止「哈哈哈哈」式轻浮口吻。",
      behaviorRules: "忌用「随便」应付政务。",
      expressionDna: "口癖：「荒谬」「休提」，常用：且慢、罢了。",
      styleDescription: "语气冷峻克制，习惯「按律处置」。",
    })

    const rules = extractAuraVoiceRules(zhouAura)
    expect(rules.forbiddenRules.map((r) => r.term)).toEqual(
      expect.arrayContaining(["老铁", "绝绝子", "卧槽", "滚蛋", "哈哈哈哈", "随便"]),
    )
    expect(rules.catchphrases).toEqual(expect.arrayContaining(["荒谬", "休提", "且慢", "罢了", "按律处置"]))

    const bindings: CharacterAuraBinding[] = [
      { characterName: "周守业", auraId: "aura-zhou", aliases: ["老周"] },
    ]

    const chapter = [
      "# 第15章 堂审",
      "",
      "周守业冷笑道：“荒谬！此事按律处置便是。”",
      "老周皱眉问道：“老铁，这账目真要随便糊弄过去吗？”",
      "周守业沉声道：“罢了，退堂！”",
    ].join("\n")

    const report = auditChapterCharacterVoices({
      chapterNumber: 15,
      chapterText: chapter,
      auras: [zhouAura],
      bindings,
    })

    expect(report.passed).toBe(false)
    expect(report.chapterNumber).toBe(15)
    expect(report.attributedDialogues).toBe(3)
    expect(report.characterStats).toHaveLength(1)

    const zhouStats = report.characterStats[0]
    expect(zhouStats.characterName).toBe("周守业")
    expect(zhouStats.utteranceCount).toBe(3)
    expect(zhouStats.questionRatio).toBeCloseTo(1 / 3, 2)
    expect(zhouStats.exclamationRatio).toBeCloseTo(2 / 3, 2)
    expect(zhouStats.minUtteranceChars).toBeLessThanOrEqual(zhouStats.avgUtteranceChars)
    expect(zhouStats.maxUtteranceChars).toBeGreaterThanOrEqual(zhouStats.avgUtteranceChars)
    expect(zhouStats.catchphraseHits.map((h) => h.term)).toEqual(
      expect.arrayContaining(["荒谬", "按律处置", "罢了"]),
    )

    expect(report.forbiddenViolations).toHaveLength(2)
    const laotie = report.forbiddenViolations.find((v) => v.term === "老铁")
    expect(laotie).toMatchObject({
      characterName: "周守业",
      term: "老铁",
      lineNumber: 4,
      sourceField: "boundaries",
      severity: "error",
    })
    expect(laotie?.excerpt).toContain("老铁")

    const suibian = report.forbiddenViolations.find((v) => v.term === "随便")
    expect(suibian).toMatchObject({
      characterName: "周守业",
      term: "随便",
      lineNumber: 4,
      sourceField: "behaviorRules",
      severity: "warning",
    })
    expect(formatCharacterVoiceAuditDigest(report)).toContain("OOC违规")
  })

  it("passes distinct character voices (< 0.5) and flags homogenized voices (> 0.78) across chapters", () => {
    const distinctRecent: VoiceAuditChapterInput[] = [
      {
        chapterNumber: 1,
        text: [
          "谢渊摇扇笑道：“古籍残卷载于前朝律令，君子立身当察微知著，岂可妄断是非。”",
          "铁牛拍案喝道：“废话少说！拎起大刀劈开寨门，老子先砍翻那帮狗贼再喝酒吃肉！”",
        ].join("\n"),
      },
      {
        chapterNumber: 2,
        text: [
          "谢渊轻声道：“青灯古卷之下，礼法仪轨丝丝入扣，须得循名责实方能服众。”",
          "铁牛大笑道：“痛快痛快！烤全羊配烈酒，明儿个咱们策马冲阵，谁怂谁是龟孙！”",
        ].join("\n"),
      },
    ]

    const distinctReport = auditChapterCharacterVoices({
      chapterNumber: 3,
      chapterText: [
        "谢渊拱手道：“圣贤遗训昭然若揭，观其言行便可洞悉机巧，何必动怒。”",
        "铁牛吼道：“管他娘的什么规矩！拳头硬才是硬道理，弟兄们抄家伙跟我杀出去！”",
      ].join("\n"),
      recentChapters: distinctRecent,
      knownCharacters: ["谢渊", "铁牛"],
    })

    expect(distinctReport.passed).toBe(true)
    expect(distinctReport.voiceHomogenization.homogenizedPairs).toEqual([])
    expect(distinctReport.voiceHomogenization.similarityMatrix).toHaveLength(1)
    expect(distinctReport.voiceHomogenization.similarityMatrix[0].similarity).toBeLessThan(0.5)

    const homogenizedRecent: VoiceAuditChapterInput[] = [
      {
        chapterNumber: 1,
        text: [
          "林峰冷笑道：“有意思，这盘棋局越来越有意思了，看来幕后黑手终于按捺不住要现身了。”",
          "顾北冷笑道：“有意思，这盘棋局越来越有意思了，看来幕后黑手终于按捺不住要出手了。”",
        ].join("\n"),
      },
      {
        chapterNumber: 2,
        text: [
          "林峰淡淡道：“既然如此，那便拭目以待吧，真正的较量现在才刚刚开始，谁也别想全身而退。”",
          "顾北淡淡道：“既然如此，那便拭目以待吧，真正的较量现在才刚刚开始，谁也别想全身而退。”",
        ].join("\n"),
      },
    ]

    const homogenizedReport = auditChapterCharacterVoices({
      chapterNumber: 3,
      chapterText: [
        "林峰低声道：“记住我说的话，这盘棋局远没有结束，一切才刚刚拉开帷幕。”",
        "顾北低声道：“记住我说的话，这盘棋局远没有结束，一切才刚刚拉开帷幕。”",
      ].join("\n"),
      recentChapters: homogenizedRecent,
      knownCharacters: ["林峰", "顾北"],
    })

    expect(homogenizedReport.passed).toBe(false)
    expect(homogenizedReport.voiceHomogenization.similarityThreshold).toBe(DEFAULT_VOICE_SIMILARITY_THRESHOLD)
    expect(homogenizedReport.voiceHomogenization.windowChapters).toBe(DEFAULT_VOICE_WINDOW_CHAPTERS)
    expect(homogenizedReport.voiceHomogenization.homogenizedPairs).toHaveLength(1)
    expect(homogenizedReport.voiceHomogenization.homogenizedPairs[0]).toMatchObject({
      characterA: "顾北",
      characterB: "林峰",
      isHomogenized: true,
      alertType: "voice_homogenization",
    })
    expect(homogenizedReport.voiceHomogenization.homogenizedPairs[0].similarity).toBeGreaterThan(0.78)
    expect(homogenizedReport.warnings.some((w) => w.includes("voice_homogenization"))).toBe(true)
  })

  it("handles empty dialogue and missing auras gracefully without crashing", () => {
    const emptyReport = auditChapterCharacterVoices({ chapterText: "" })
    expect(emptyReport.passed).toBe(true)
    expect(emptyReport.totalDialogues).toBe(0)
    expect(emptyReport.characterStats).toEqual([])
    expect(emptyReport.forbiddenViolations).toEqual([])
    expect(emptyReport.voiceHomogenization.similarityMatrix).toEqual([])
    expect(formatCharacterVoiceAuditDigest(emptyReport)).toBe("")

    const narrativeOnly = auditChapterCharacterVoices({
      chapterNumber: 4,
      chapterText: "夜雨敲窗，青石巷里只有灯笼微微晃动，远处传来更夫的梆子声。",
      knownCharacters: ["周守业"],
    })
    expect(narrativeOnly.passed).toBe(true)
    expect(narrativeOnly.totalDialogues).toBe(0)
    expect(narrativeOnly.unattributedCount).toBe(0)
  })

  it("loads project aura store, character states, and QM/chapters fallback in auditProjectCharacterVoices", async () => {
    const qmTree: FileNode[] = [
      { name: "第001章.md", path: "/proj/QM/chapters/第001章.md", is_dir: false },
      { name: "第002章.md", path: "/proj/QM/chapters/第002章.md", is_dir: false },
    ]
    fsMocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir === "/proj/wiki/chapters") throw new Error("ENOENT: no such directory")
      if (dir === "/proj/chapters") throw new Error("EACCES: permission denied")
      if (dir === "/proj/QM/chapters") return qmTree
      return []
    })
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("/.niko-buddy/character-aura.json")) {
        return JSON.stringify({
          customAuras: [
            makeAura({
              id: "custom-su",
              name: "苏砚秋",
              boundaries: "严禁「绝绝子」",
              expressionDna: "口癖：「且慢」",
            }),
          ],
          bindings: [{ characterName: "苏砚秋", auraId: "custom-su", aliases: ["砚秋"] }],
        })
      }
      if (filePath.endsWith("/.novel/character-states.json")) {
        return JSON.stringify({
          characters: [
            {
              characterName: "周守业",
              currentLocation: "府衙",
              status: "正常",
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 2,
              lastUpdatedAt: "2026-12-28T00:00:00.000Z",
            },
          ],
          lastUpdated: "2026-12-28T00:00:00.000Z",
        })
      }
      if (filePath.includes("001")) {
        return "苏砚秋轻声道：“且慢，此事尚需核验账册。”\n周守业哼道：“少啰嗦，带人封门！”"
      }
      if (filePath.includes("002")) {
        return "砚秋笑道：“且慢，这案子真是绝绝子！”\n周守业喝道：“荒唐，立刻押入大牢！”"
      }
      throw new Error(`ENOENT: ${filePath}`)
    })

    const report = await auditProjectCharacterVoices("/proj", { chapterNumber: 2 })
    expect(report.passed).toBe(false)
    expect(report.chapterNumber).toBe(2)
    expect(report.forbiddenViolations).toHaveLength(1)
    expect(report.forbiddenViolations[0]).toMatchObject({
      characterName: "苏砚秋",
      term: "绝绝子",
      lineNumber: 1,
      severity: "error",
    })
    expect(report.characterStats.map((s) => s.characterName)).toEqual(
      expect.arrayContaining(["苏砚秋", "周守业"]),
    )
    // 非 ENOENT 的 /chapters 目录读取失败必须通过 logger.warn 记录，禁止静默吞错
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      "CharacterVoiceAudit",
      expect.stringContaining("读取章节目录失败"),
      expect.objectContaining({ dir: "/proj/chapters" }),
    )
  })

  it("Issue #112 (#104-2): filters emphasis quotes, attributes across 1 non-dialogue action line, and handles unambiguous 2-speaker alternating turns", () => {
    const chapter = [
      "林墨盯着石碑上的「规则」与「禁术」二字，缓缓抬头。",
      "“这东西绝不能落在外人手里。”",
      "",
      "沈青衣收起长剑，神色冷淡。",
      "",
      "“那你打算怎么藏？”",
      "“先封进暗格，再等天亮。”",
      "“天亮前他们就会搜过来。”",
      "“好。”",
      "陈长老推门而入，冷声道：“不必藏了。”",
      "“你怎么找来的？”",
    ].join("\n")

    const result = extractChapterDialogueSamples(chapter, [
      { characterName: "林墨" },
      { characterName: "沈青衣" },
      { characterName: "陈长老" },
    ])

    // 「规则」「禁术」应作为强调引号被过滤，不计入台词也不计入未归属
    expect(result.samples.some((s) => s.utterance === "规则" || s.utterance === "禁术")).toBe(false)
    // 第2行（承接第1行非对话动作行林墨）+ 第6行（跨1个空行承接第4行沈青衣）+ 第7/8/9行（2人交替）+ 第10行（陈长老显式前缀）= 6 句归属
    expect(result.samples).toHaveLength(6)
    expect(result.samples.map((s) => [s.characterName, s.attributionSource])).toEqual([
      ["林墨", "prefix"],
      ["沈青衣", "prefix"],
      ["林墨", "alternating"],
      ["沈青衣", "alternating"],
      ["林墨", "alternating"],
      ["陈长老", "prefix"],
    ])
    // 第3位说话人陈长老加入后，第11行无归属裸对话因3人歧义必须保留为 unattributedCount=1
    expect(result.unattributedCount).toBe(1)
  })

  it("Issue #112 (#104-2): merges character names from character-states, QM/wiki entity cards, and entity-aliases back to canonical names", async () => {
    fsMocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir === "/proj/QM/entities/characters") {
        return [
          { name: "谢玄.md", path: "/proj/QM/entities/characters/谢玄.md", is_dir: false },
          { name: "README.md", path: "/proj/QM/entities/characters/README.md", is_dir: false },
        ]
      }
      if (dir === "/proj/wiki/entities/characters") {
        return [{ name: "叶清霜.md", path: "/proj/wiki/entities/characters/叶清霜.md", is_dir: false }]
      }
      throw new Error("ENOENT: no such directory")
    })
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("/.novel/entity-aliases.json")) {
        return JSON.stringify({
          version: 1,
          aliases: { 谢玄: ["小谢", "谢公子"] },
          lastUpdated: "2026-12-29T00:00:00.000Z",
        })
      }
      throw new Error(`ENOENT: ${filePath}`)
    })

    const report = await auditProjectCharacterVoices("/proj", {
      chapterNumber: 5,
      chapterText: [
        "小谢冷哼一声，抬手合上卷宗。",
        "“账册里少了三页。”",
        "叶清霜轻声道：“我早把残页收好了。”",
      ].join("\n"),
    })

    expect(report.attributedDialogues).toBe(2)
    expect(report.unattributedCount).toBe(0)
    // 别名「小谢」归并回规范名「谢玄」，而不是裂变成独立角色
    expect(report.characterStats.map((s) => s.characterName).sort()).toEqual(["叶清霜", "谢玄"])
  })

  it("Issue #216-5: does not turn positive quoted values into forbidden terms and fixes PROHIBITION_CUE_RE cues", () => {
    const aura = makeAura({
      id: "aura-lin",
      name: "林渊",
      boundaries: "底线是守住『诺言』，提及「禁术」时保持克制；从不说「老铁」，绝不会说「认输」。",
      valueAntiPatterns: "背离『侠义』精神不可取；避免「绝绝子」，无所顾忌地说出「真相」。",
      behaviorRules: "少说「罢了」，从不解释情绪。",
    })

    const rules = extractAuraVoiceRules(aura)
    const terms = rules.forbiddenRules.map((r) => r.term)
    expect(terms).toEqual(expect.arrayContaining(["老铁", "认输", "绝绝子", "罢了"]))
    // 正向价值引号词、单字「禁/忌」误伤词及非言说行为句不得被注册为禁词
    expect(terms).not.toContain("诺言")
    expect(terms).not.toContain("侠义")
    expect(terms).not.toContain("禁术")
    expect(terms).not.toContain("真相")
    expect(terms).not.toContain("解释情绪")

    const report = auditChapterCharacterVoices({
      chapterNumber: 18,
      chapterText: "林渊沉声道：“我既许下诺言，便会守住侠义与真相，绝不碰那禁术。”",
      auras: [aura],
      bindings: [{ characterName: "林渊", auraId: "aura-lin" }],
    })
    expect(report.passed).toBe(true)
    expect(report.forbiddenViolations).toEqual([])
  })

  it("Issue #216-5: skips >60-line frontmatter, preserves <=3-char punctuationless short dialogues, and parses nested quotes", () => {
    const longFrontmatter = [
      "---",
      'title: "第20章 深巷"',
      "chapter_number: 20",
      ...Array.from({ length: 65 }, (_, i) => `note_${i + 1}: "林墨说道：「这不是正文台词」"`),
      "---",
      "林墨低声道：「有诈」",
      "沈青衣抬头看着他。",
      "「走」",
      "「好」",
      "林墨沉声道：「他说「快跑」」",
    ].join("\n")

    const result = extractChapterDialogueSamples(longFrontmatter, [
      { characterName: "林墨" },
      { characterName: "沈青衣" },
    ])

    // >60 行 frontmatter 内引号不得漏入正文台词
    expect(result.samples.some((s) => s.utterance.includes("不是正文台词"))).toBe(false)
    expect(result.samples.map((s) => [s.characterName, s.utterance])).toEqual([
      ["林墨", "有诈"],
      ["沈青衣", "走"],
      ["林墨", "好"],
      ["林墨", "他说「快跑」"],
    ])
  })

  it("Issue #216-5: deduplicates duplicate chapter files by latest mtimeMs and filters retired/dead characters asOfChapter", async () => {
    fsMocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir === "/proj/QM/chapters") {
        return [
          { name: "第010章_旧稿.md", path: "/proj/QM/chapters/第010章_旧稿.md", is_dir: false, mtime_ms: 1000 },
          { name: "第010章_修订.md", path: "/proj/QM/chapters/第010章_修订.md", is_dir: false, mtime_ms: 2000 },
        ]
      }
      if (dir === "/proj/QM/entities/characters") {
        return [
          { name: "赵老头.md", path: "/proj/QM/entities/characters/赵老头.md", is_dir: false },
          { name: "苏砚秋.md", path: "/proj/QM/entities/characters/苏砚秋.md", is_dir: false },
        ]
      }
      throw new Error("ENOENT: no such directory")
    })
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("/.novel/character-states.json")) {
        return JSON.stringify({
          characters: [
            {
              characterName: "赵老头",
              currentLocation: "黑石镇",
              status: "已身亡",
              isAlive: false,
              deathChapter: 5,
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 5,
              lastUpdatedAt: "2026-12-28T00:00:00.000Z",
            },
            {
              characterName: "苏砚秋",
              currentLocation: "府衙",
              status: "正常",
              isAlive: true,
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 10,
              lastUpdatedAt: "2026-12-28T00:00:00.000Z",
            },
          ],
          lastUpdated: "2026-12-28T00:00:00.000Z",
        })
      }
      if (filePath.includes("旧稿")) {
        return "苏砚秋笑道：“旧稿内容不该被选用。”"
      }
      if (filePath.includes("修订")) {
        return [
          "苏砚秋沉声道：“新稿账目已核验完毕。”",
          "赵老头当年留下遗言：“切莫轻信外人。”",
        ].join("\n")
      }
      throw new Error(`ENOENT: ${filePath}`)
    })

    const report = await auditProjectCharacterVoices("/proj", { chapterNumber: 10, asOfChapter: 10 })
    // 重复章号应按最新 mtimeMs 选取「修订」版本而非「旧稿」
    expect(report.characterStats.map((s) => s.characterName)).toEqual(["苏砚秋"])
    expect(report.attributedDialogues).toBe(1)
    // 第 5 章已死亡角色「赵老头」在 asOfChapter=10 时被过滤，不再出现在角色统计中
    expect(report.characterStats.some((s) => s.characterName === "赵老头")).toBe(false)
  })
})
