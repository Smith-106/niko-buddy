// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"
import type { FileNode } from "@/types/wiki"
import { BUILT_IN_CHARACTER_AURAS } from "../character/character-aura-builtin"
import type { CharacterAura } from "../character/character-aura-types"
import {
  DEFAULT_VOICE_SIMILARITY_THRESHOLD,
  DEFAULT_VOICE_WINDOW_CHAPTERS,
  auditChapterCharacterVoices,
  auditProjectCharacterVoices,
  extractAuraVoiceRules,
  extractChapterDialogueSamples,
  formatCharacterVoiceAuditDigest,
  type CharacterVoiceAuditReport,
  type VoiceAuditChapterInput,
} from "./character-voice-audit"

const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn<(dir: string) => Promise<FileNode[]>>(),
  readFile: vi.fn<(filePath: string) => Promise<string>>(),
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

function makeAura(overrides: Partial<CharacterAura> & { id: string; name: string }): CharacterAura {
  return {
    builtIn: false,
    sourceNote: "coverage-test",
    corpus: "",
    styleDescription: "",
    behaviorRules: "",
    boundaries: "",
    notes: "",
    ...overrides,
  }
}

describe("character-voice-audit coverage: dialogue extraction & attribution branches", () => {
  beforeEach(() => {
    fsMocks.listDirectory.mockReset()
    fsMocks.readFile.mockReset()
    loggerMocks.warn.mockReset()
    runRegisteredProjectResetCallbacks()
  })

  afterEach(() => {
    runRegisteredProjectResetCallbacks()
  })

  it("handles frontmatter edge cases: short text, BOM, comments, non-YAML leading line, empty block, unclosed block", () => {
    // 1) 行数 < 3 时不按 frontmatter 跳过
    const shortRes = extractChapterDialogueSamples(
      ["---", "林墨道：“短文本台词。”"].join("\n"),
      [{ characterName: "林墨" }],
    )
    expect(shortRes.samples).toHaveLength(1)
    expect(shortRes.samples[0]?.lineNumber).toBe(2)

    // 2) 带 BOM、空行与注释行的合法 frontmatter
    const bomFrontmatter = [
      "\uFEFF---",
      "# 注释行",
      "",
      "title: 雨夜",
      "chapter_number: 3",
      "---",
      "林墨道：“正文第一句。”",
    ].join("\n")
    const bomRes = extractChapterDialogueSamples(bomFrontmatter, [{ characterName: "林墨" }])
    expect(bomRes.samples).toHaveLength(1)
    expect(bomRes.samples[0]?.lineNumber).toBe(7)

    // 3) 首行 --- 后紧跟非 YAML 行 -> 不视为 frontmatter
    const nonYamlRes = extractChapterDialogueSamples(
      ["---", "林墨道：“这行不是 YAML。”", "---"].join("\n"),
      [{ characterName: "林墨" }],
    )
    expect(nonYamlRes.samples).toHaveLength(1)
    expect(nonYamlRes.samples[0]?.lineNumber).toBe(2)

    // 4) 空 frontmatter（仅空行和注释，无任何 key）-> 返回 0
    const emptyFmRes = extractChapterDialogueSamples(
      ["---", "# only comment", "---", "林墨道：“空块之后。”"].join("\n"),
      [{ characterName: "林墨" }],
    )
    expect(emptyFmRes.samples).toHaveLength(1)
    expect(emptyFmRes.samples[0]?.lineNumber).toBe(4)

    // 5) 未闭合的 frontmatter -> 返回 0，不跳过正文
    const unclosedFmRes = extractChapterDialogueSamples(
      ["---", "title: 未闭合", "林墨道：“依然会被抽取。”"].join("\n"),
      [{ characterName: "林墨" }],
    )
    expect(unclosedFmRes.samples).toHaveLength(1)
    expect(unclosedFmRes.samples[0]?.lineNumber).toBe(3)
  })

  it("handles emphasis quote guards, unclosed/empty quotes, overlapping aliases, and addressee-only windows", () => {
    const chapter = [
      // 空引号与未闭合引号应被忽略
      "林墨道：“”还有未闭合“半截台词",
      // <=3 字行内强调引号：带强调后缀「二字」过滤，普通行内短词过滤，带明确后缀说话动词保留，带冒号保留
      "林墨写下「胜」字便转身离去。",
      "林墨提到「禁制」二字时神色微变。",
      "「走」林墨低喝一声。",
      "林墨低语:「散」",
      // 重叠别名：长别名「林墨渊」优先于短别名「林墨」；空白角色名与重复别名被忽略
      "林墨渊看着林墨道：“同姓不同名，莫要认错。”",
      // 前向窗口超过 40 字且末句无角色名时回退到最近 40 字窗口
      "林墨抬手合上卷宗，在灯下静静思索了片刻。屋外夜雨潇潇，风声呜咽。“这账册果然动过手脚。”",
      // 前向仅出现受事对象（对着苏砚秋），应回退该受事对象
      "对着苏砚秋说道：“此事只能你我去办。”",
      // 后向窗口包含多个角色：优先选取带说话动词的非受事者，并提取 suffix addressee
      "“莫要回头！”林墨对着苏砚秋喊道。",
      // 后向窗口无说话动词时回退首个非受事者
      "“风停了。”苏砚秋转身离去。",
      // 后向窗口无任何已知角色名 -> hits.length === 0 返回 null
      "“外头起雾了。”有人喃喃自语。",
      // 后向窗口仅含受事对象时回退 hits[0]
      "“且慢。”望着苏砚秋。",
      // 同行两句紧邻对话（第二句 prevEnd > 0 且 sameLineBefore 为空，且无后缀）-> 第二句未归属
      "林墨道：“第一句。”“第二句无归属。”",
    ].join("\n")

    const res = extractChapterDialogueSamples(chapter, [
      { characterName: "   ", aliases: ["无效"] },
      { characterName: "林墨渊", aliases: ["林墨渊", "  ", "渊哥"] },
      { characterName: "林墨", aliases: ["墨哥", "墨哥"] },
      { characterName: "苏砚秋", aliases: ["砚秋"] },
    ])

    // 验证空引号/未闭合/「胜」/「禁制」被过滤
    const utterances = res.samples.map((s) => s.utterance)
    expect(utterances).not.toContain("胜")
    expect(utterances).not.toContain("禁制")
    expect(utterances).toContain("走")
    expect(utterances).toContain("散")

    // 重叠别名归属到林墨渊，受事对象林墨记入 addresseeName
    const overlapSample = res.samples.find((s) => s.utterance.includes("同姓不同名"))
    expect(overlapSample).toMatchObject({
      characterName: "林墨渊",
      matchedAlias: "林墨渊",
      addresseeName: "林墨",
    })

    // 前向跨句回退 recent 窗口
    expect(res.samples.find((s) => s.utterance.includes("动过手脚"))?.characterName).toBe("林墨")

    // 前向仅受事对象回退
    expect(res.samples.find((s) => s.utterance.includes("你我去办"))?.characterName).toBe("苏砚秋")

    // 后向带说话动词与 suffix addressee
    const suffixAddrSample = res.samples.find((s) => s.utterance === "莫要回头！")
    expect(suffixAddrSample).toMatchObject({
      characterName: "林墨",
      attributionSource: "suffix",
      addresseeName: "苏砚秋",
    })

    // 后向无说话动词与仅受事者回退
    expect(res.samples.find((s) => s.utterance === "风停了。")?.characterName).toBe("苏砚秋")
    expect(res.samples.find((s) => s.utterance === "且慢。")?.characterName).toBe("苏砚秋")

    // 同行第二句无归属 + 无已知角色后缀未归属 = 2
    expect(res.unattributedCount).toBe(2)
  })

  it("resets dialogue exchange on double blank lines, scene dividers, headings, and two non-dialogue lines", () => {
    const chapter = [
      "林墨道：“先记下这一轮。”",
      "苏砚秋道：“好，我记着。”",
      "“这句应交替给林墨。”",
      "",
      "",
      "“双空行之后应重置，不可交替。”",
      "林墨道：“再开一轮。”",
      "苏砚秋道：“继续。”",
      "# 第二节",
      "“标题之后应重置，不可交替。”",
      "林墨道：“第三轮。”",
      "苏砚秋道：“嗯。”",
      "外头雨势渐大，石板路泛起水光。",
      "远处更鼓敲响，巷口无人经过。",
      "“连续两行叙述后应重置，不可交替。”",
      "林墨道：“第四轮。”",
      "苏砚秋道：“行。”",
      "有人轻轻咳嗽了一声，“同行带叙述文字不能走交替。”",
    ].join("\n")

    const res = extractChapterDialogueSamples(chapter, [
      { characterName: "林墨" },
      { characterName: "苏砚秋" },
    ])

    const alternating = res.samples.filter((s) => s.attributionSource === "alternating")
    expect(alternating).toHaveLength(1)
    expect(alternating[0]).toMatchObject({
      characterName: "林墨",
      addresseeName: "苏砚秋",
    })
    // 双空行、标题、两行非对话、带前缀叙述的裸对话均未归属
    expect(res.unattributedCount).toBe(4)
  })

  it("returns empty samples for whitespace-only text and handles missing speaker aliases cleanly", () => {
    expect(extractChapterDialogueSamples("   \n\t ", [{ characterName: "林墨" }])).toEqual({
      samples: [],
      unattributedCount: 0,
    })
    const noChars = extractChapterDialogueSamples("“谁在外面？”", [])
    expect(noChars.samples).toEqual([])
    expect(noChars.unattributedCount).toBe(1)
  })
})

describe("character-voice-audit coverage: aura rule extraction & violation formatting", () => {
  it("extracts rules across all quote styles, severity upgrades, comma-scoped tails, and meta-noun filtering", () => {
    const aura = makeAura({
      id: "aura-complex",
      name: "沈青衣",
      // 严禁/禁止触发 error；涵盖六种引号、超长引号跳过、元名词过滤、双引号逗号延续与叙述截断
      boundaries: [
        "严禁使用「老铁」，「奥利给」，但要保持克制；",
        "严禁使用「破防」，，多余逗号测试；",
        "禁止『绝绝子』、“yyds”、‘芭比Q’、\"破防了\"、'栓Q'；",
        "禁止「   」与「超过十六个字的非常长句子绝对不应该被提取为词条」；",
        "严禁脏话、网络词、现代用语；",
        "不要说：使用；",
        "避免：轻浮、浮夸之类，且不可大声喧哗；",
        "绝不会 轻易妥协。",
      ].join("\n"),
      // 先在 behaviorRules 写入 warning，再在 boundaries 升格为 error 的反向场景也覆盖
      valueAntiPatterns: "忌用「草率」；不要说 废柴，傻瓜，但遇到危险时会果断反击。",
      behaviorRules: "少说「草率」，忌用「轻率」，绝不说「屈服」；少说「老铁」，不要说 把戏写成儿戏。",
      expressionDna: "口癖：「且慢」「脏话」「老铁」，习惯说：无妨、罢了、老铁；常用「无妨」；禁止「休想」，口癖「岂有此理」。",
      styleDescription: "语气清冷，常用词：区区、何足挂齿，口癖有「甚好」；少用「哈哈」。",
    })

    const rules = extractAuraVoiceRules(aura)
    const byTerm = new Map(rules.forbiddenRules.map((r) => [r.term, r]))

    expect(byTerm.get("老铁")?.severity).toBe("error")
    expect(byTerm.get("奥利给")?.severity).toBe("error")
    expect(byTerm.get("绝绝子")?.severity).toBe("error")
    expect(byTerm.get("yyds")?.severity).toBe("error")
    expect(byTerm.get("芭比Q")?.severity).toBe("error")
    expect(byTerm.get("破防了")?.severity).toBe("error")
    expect(byTerm.get("栓Q")?.severity).toBe("error")
    expect(byTerm.get("轻浮")?.severity).toBe("error")
    expect(byTerm.get("浮夸")?.severity).toBe("error")
    expect(byTerm.get("废柴")?.severity).toBe("error")
    expect(byTerm.get("傻瓜")?.severity).toBe("error")
    expect(byTerm.get("草率")?.severity).toBe("error")
    expect(byTerm.get("轻率")?.severity).toBe("warning")
    expect(byTerm.get("屈服")?.severity).toBe("error")
    expect(byTerm.get("休想")?.severity).toBe("error")
    expect(byTerm.get("哈哈")?.severity).toBe("warning")

    // 元名词、超长词条、叙述截断词、非言说行为句不得入选
    expect(byTerm.has("脏话")).toBe(false)
    expect(byTerm.has("网络词")).toBe(false)
    expect(byTerm.has("轻易妥协")).toBe(false)
    expect(byTerm.has("但要保持克制")).toBe(false)
    expect(byTerm.has("把戏写成儿戏")).toBe(false)

    // 口癖列表不应包含已在禁用词中的「老铁」或「休想」
    expect(rules.catchphrases).toEqual(
      expect.arrayContaining(["且慢", "无妨", "罢了", "岂有此理", "区区", "何足挂齿", "甚好"]),
    )
    expect(rules.catchphrases).not.toContain("老铁")
    expect(rules.catchphrases).not.toContain("休想")
  })

  it("upgrades warning severity to error when a stricter field follows a weaker rule", () => {
    // behaviorRules 先给出 warning，styleDescription 再给强禁词「严禁」触发 warning -> error 升级
    const aura = makeAura({
      id: "aura-upgrade",
      name: "顾北",
      behaviorRules: "少说「荒唐」",
      styleDescription: "严禁使用「荒唐」",
    })
    const rules = extractAuraVoiceRules(aura)
    expect(rules.forbiddenRules).toEqual([
      { term: "荒唐", sourceField: "styleDescription", severity: "error" },
    ])
  })

  it("builds excerpts with left/right/both ellipsis for >80-char utterances and resolves built-in auras", () => {
    const builtIn = BUILT_IN_CHARACTER_AURAS[0]!
    const customAura = makeAura({
      id: "aura-long",
      name: "谢渊",
      behaviorRules: "少说「老铁」，少说「破防」，少说「离谱」。",
      expressionDna: "口癖：「且慢」「罢了」。",
    })
    const pad = "一二三四五六七八九十".repeat(6) // 60 字
    const chapter = [
      `谢渊道：“老铁，${pad}这是一段超过八十字的超长独白用于触发开头命中右侧省略号截断逻辑。”`,
      `谢渊道：“${pad}破防${pad}”`,
      `谢渊道：“${pad}这段话把禁忌词放在最后面以触发仅左侧省略号且右侧不截断的逻辑离谱”`,
      "谢渊道：“且慢，罢了，且慢再听我一言。”",
      "谢渊道：“罢了，今日便到这里。”",
      `周守业道：“测试内置角色灵魂绑定。”`,
    ].join("\n")

    const report = auditChapterCharacterVoices({
      chapterNumber: 12.9,
      chapterText: chapter,
      auras: [customAura],
      bindings: [
        { characterName: "谢渊", auraId: "aura-long" },
        { characterName: "周守业", auraId: builtIn.id },
        { characterName: "不存在绑定", auraId: "missing-aura-id" },
        { characterName: "   ", auraId: builtIn.id },
      ],
      similarityThreshold: Number.NaN,
      windowChapters: 999,
    })

    expect(report.chapterNumber).toBe(12)
    expect(report.voiceHomogenization.similarityThreshold).toBe(DEFAULT_VOICE_SIMILARITY_THRESHOLD)
    expect(report.voiceHomogenization.windowChapters).toBe(50)
    expect(report.forbiddenViolations).toHaveLength(3)

    const atStart = report.forbiddenViolations.find((v) => v.term === "老铁")!
    expect(atStart.excerpt.startsWith("…")).toBe(false)
    expect(atStart.excerpt.endsWith("…")).toBe(true)

    const inMid = report.forbiddenViolations.find((v) => v.term === "破防")!
    expect(inMid.excerpt.startsWith("…")).toBe(true)
    expect(inMid.excerpt.endsWith("…")).toBe(true)

    const atEnd = report.forbiddenViolations.find((v) => v.term === "离谱")!
    expect(atEnd.excerpt.startsWith("…")).toBe(true)
    expect(atEnd.excerpt.endsWith("…")).toBe(false)

    // 警告标签应为 OOC提醒（warning）
    expect(report.warnings.every((w) => w.startsWith("[OOC提醒]"))).toBe(true)

    // 口癖排序：罢了(2) 与 且慢(1)
    const xieStats = report.characterStats.find((s) => s.characterName === "谢渊")!
    expect(xieStats.catchphraseHits[0]).toMatchObject({ term: "罢了", count: 2, lineNumbers: [4, 5] })
    expect(xieStats.catchphraseHits[1]).toMatchObject({ term: "且慢", count: 1, lineNumbers: [4] })

    // 内置 aura 解析
    const zhouStats = report.characterStats.find((s) => s.characterName === "周守业")!
    expect(zhouStats.auraId).toBe(builtIn.id)
    expect(zhouStats.auraName).toBe(builtIn.name)
  })
})

describe("character-voice-audit coverage: TF-IDF similarity, clamping, directory merge & digest", () => {
  it("clamps threshold/window, ignores invalid recentChapters, excludes low-corpus characters, and caps matrix to 30 pairs", () => {
    // 构造 9 位有足够汉字语料的角色（C(9,2) = 36 > 30）+ 1 位仅英文无 CJK 角色 + 1 位 1 句超短角色
    const chars = ["甲一", "乙二", "丙三", "丁四", "戊五", "己六", "庚七", "辛八", "壬九"]
    const chapterLines = chars.map(
      (name, idx) =>
        `${name}说道：“今天我们共同探讨风雪山庄的古老规矩与江湖恩怨，编号${idx}的线索已经全部核实清楚。”`,
    )
    // 英文角色（ngrams=0）+ 单句短台词角色（utterance=1, hanzi<20）
    chapterLines.push("杰克说道：“Hello world 12345!”")
    chapterLines.push("杰克说道：“OK!”")
    chapterLines.push("路人说道：“好吧。”")

    const recentChapters: VoiceAuditChapterInput[] = [
      // 无效章号应被忽略
      { chapterNumber: 0, text: "甲一道：“无效章号。”" },
      { chapterNumber: -3, text: "甲一道：“负数章号。”" },
      { chapterNumber: 1, text: "甲一道：“第一章的历史台词记录在案。”" },
      { chapterNumber: 2, text: "乙二道：“第二章的历史台词记录在案。”" },
      { chapterNumber: 3, text: undefined as unknown as string },
    ]

    const report = auditChapterCharacterVoices({
      chapterNumber: 0, // 无效 -> chapterNumber: null，effectiveNum = maxSeen + 1 = 3
      chapterText: chapterLines.join("\n"),
      recentChapters,
      knownCharacters: [...chars, "杰克", "路人", "  ", "甲Alias"],
      entityAliases: {
        "  ": ["无效"],
        甲一: ["甲Alias", "甲一", "  "],
      },
      similarityThreshold: -0.5, // clamp to 0
      windowChapters: 0, // clamp to 1
    })

    expect(report.chapterNumber).toBeNull()
    expect(report.voiceHomogenization.similarityThreshold).toBe(0)
    expect(report.voiceHomogenization.windowChapters).toBe(1)
    expect(report.voiceHomogenization.analyzedChapterCount).toBe(1)
    // 仅 9 位有效角色（单句 >= 20 汉字满足 eligible），杰克和路人被过滤
    expect(report.voiceHomogenization.eligibleCharacterCount).toBe(9)
    // 相似度矩阵上限 30 对
    expect(report.voiceHomogenization.similarityMatrix).toHaveLength(30)
    expect(report.voiceHomogenization.homogenizedPairs.length).toBeGreaterThan(0)

    // formatCharacterVoiceAuditDigest 最多展示前 8 条警告
    const digest = formatCharacterVoiceAuditDigest(report)
    const warningLines = digest.split("\n").filter((l) => l.startsWith("- "))
    expect(warningLines).toHaveLength(8)
    expect(digest).toContain("WARN")
  })

  it("handles zero-overlap CJK voices and digest output when current chapter has 0 dialogues but recent chapters have matrix", () => {
    const recentChapters: VoiceAuditChapterInput[] = [
      {
        chapterNumber: 1,
        text: [
          "青松说道：“天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏。”",
          "白鹤说道：“云腾致雨露结为霜金生丽水玉出昆冈剑号巨阙珠称夜光。”",
        ].join("\n"),
      },
    ]
    const report = auditChapterCharacterVoices({
      chapterNumber: 2,
      chapterText: "本章纯景物描写，没有任何对话引号。",
      recentChapters,
      knownCharacters: ["青松", "白鹤"],
      similarityThreshold: 2.0, // clamp to 1
      windowChapters: Number.POSITIVE_INFINITY, // fallback to DEFAULT_VOICE_WINDOW_CHAPTERS
    })

    expect(report.totalDialogues).toBe(0)
    expect(report.voiceHomogenization.similarityThreshold).toBe(1)
    expect(report.voiceHomogenization.windowChapters).toBe(DEFAULT_VOICE_WINDOW_CHAPTERS)
    expect(report.voiceHomogenization.similarityMatrix).toHaveLength(1)
    expect(report.voiceHomogenization.similarityMatrix[0]?.similarity).toBe(0)
    expect(report.voiceHomogenization.similarityMatrix[0]?.sharedTopNgrams).toEqual([])
    expect(report.passed).toBe(true)

    // totalDialogues === 0 但 similarityMatrix 非空，摘要仍非空
    const digest = formatCharacterVoiceAuditDigest(report)
    expect(digest).toContain("PASS")
    expect(digest).toContain("台词 0/0")
  })

  it("formats warning without sharedTopNgrams cleanly when pair has empty shared list", () => {
    const fakeReport: CharacterVoiceAuditReport = {
      chapterNumber: 1,
      passed: false,
      summary: "warn",
      totalDialogues: 2,
      attributedDialogues: 2,
      unattributedCount: 0,
      characterStats: [],
      forbiddenViolations: [],
      voiceHomogenization: {
        windowChapters: 10,
        analyzedChapterCount: 1,
        eligibleCharacterCount: 2,
        similarityThreshold: 0.5,
        similarityMatrix: [],
        homogenizedPairs: [],
      },
      warnings: ["[voice_homogenization] 甲 与 乙 声纹余弦相似度 0.80 > 0.50"],
    }
    expect(formatCharacterVoiceAuditDigest(fakeReport)).toContain("[voice_homogenization]")
  })
})

describe("character-voice-audit coverage: project runner, cache, directory traversal & roster filtering", () => {
  beforeEach(() => {
    fsMocks.listDirectory.mockReset()
    fsMocks.readFile.mockReset()
    loggerMocks.warn.mockReset()
    runRegisteredProjectResetCallbacks()
  })

  afterEach(() => {
    runRegisteredProjectResetCallbacks()
  })

  it("traverses nested folders, skips draft/non-md files, caches by mtimeMs, handles unnumbered budget & read errors", async () => {
    let readCountCh1 = 0
    let readCountUnnumberedNull = 0

    fsMocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir === "/proj/QM/chapters") {
        return [
          {
            name: "vol1",
            path: "/proj/QM/chapters/vol1",
            is_dir: true,
            children: [
              { name: "第001章.md", path: "/proj/QM/chapters/vol1/第001章.md", is_dir: false, mtime_ms: 1000 },
              { name: "ch001-draft.md", path: "/proj/QM/chapters/vol1/ch001-draft.md", is_dir: false, mtime_ms: 9999 },
              { name: "notes.txt", path: "/proj/QM/chapters/vol1/notes.txt", is_dir: false, mtime_ms: 9999 },
              { name: "第005章.md", path: "/proj/QM/chapters/vol1/第005章.md", is_dir: false, mtime_ms: 3000 },
            ],
          },
    // 重复路径去重测试 & 同章号旧 mtime/无 mtime 覆盖测试
          { name: "第001章.md", path: "/proj/QM/chapters/vol1/第001章.md", is_dir: false, mtime_ms: 1000 },
          { name: "第001章_更旧.md", path: "/proj/QM/chapters/第001章_更旧.md", is_dir: false },
          // 无数字文件名：按 mtimeMs 降序与名称排序（含无 mtime_ms 项）
          { name: "外传A.md", path: "/proj/QM/chapters/外传A.md", is_dir: false, mtime_ms: 5000 },
          { name: "外传B.md", path: "/proj/QM/chapters/外传B.md", is_dir: false, mtime_ms: 5000 },
          { name: "外传无时间1.md", path: "/proj/QM/chapters/外传无时间1.md", is_dir: false },
          { name: "外传无时间2.md", path: "/proj/QM/chapters/外传无时间2.md", is_dir: false },
          { name: "坏文件.md", path: "/proj/QM/chapters/坏文件.md", is_dir: false, mtime_ms: 4000 },
          { name: "无章号.md", path: "/proj/QM/chapters/无章号.md", is_dir: false, mtime_ms: 3500 },
        ]
      }
      if (dir === "/proj/QM/entities/characters") {
        return [
          { name: ".hidden.md", path: "/proj/QM/entities/characters/.hidden.md", is_dir: false },
          { name: "_template.md", path: "/proj/QM/entities/characters/_template.md", is_dir: false },
          { name: "index.md", path: "/proj/QM/entities/characters/index.md", is_dir: false },
          { name: "林墨.md", path: "/proj/QM/entities/characters/林墨.md", is_dir: false },
        ]
      }
      if (dir === "/proj/wiki/entities/characters") {
        throw new Error("EACCES: entity dir unreadable")
      }
      throw new Error("ENOENT: not found")
    })

    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("第001章.md")) {
        readCountCh1 += 1
        return "\uFEFF---\ntitle: 第1章 开篇\n---\n林墨道：“开篇立意在此。”"
      }
      if (filePath.endsWith("外传A.md")) {
        return "---\nchapter_number: invalid\nchapterNumber: 2\n---\n林墨道：“第二章正文在此。”"
      }
      if (filePath.endsWith("/.niko-buddy/character-aura.json")) {
        return JSON.stringify({
          customAuras: [],
          bindings: [{ characterName: "林墨", auraId: BUILT_IN_CHARACTER_AURAS[0]!.id }],
        })
      }
      if (filePath.endsWith("外传B.md")) {
        // 读出章号 > targetChapterNumber(3) 时应被过滤
        return "---\ntitle: 第9章 未来章\n---\n林墨道：“未来章不该进入窗口。”"
      }
      if (filePath.endsWith("坏文件.md")) {
        throw new Error("EIO: disk read failed")
      }
      if (filePath.endsWith("无章号.md")) {
        readCountUnnumberedNull += 1
        return "没有 frontmatter 也没有数字章号的散文。"
      }
      if (filePath.endsWith("/.novel/character-states.json")) {
        throw new Error("EIO: state corrupted")
      }
      if (filePath.endsWith("/.novel/entity-aliases.json")) {
        throw new Error("EIO: alias corrupted")
      }
      throw new Error(`ENOENT: ${filePath}`)
    })

    // 第一次调用：读盘并填充 mtimeMs 缓存
    const report1 = await auditProjectCharacterVoices("/proj", {
      chapterNumber: 3,
      windowChapters: 6,
    })
    // 请求第 3 章但未找到 -> targetChapterText 为空，recentChapters 含第 1/2 章
    expect(report1.chapterNumber).toBe(3)
    expect(report1.totalDialogues).toBe(0)
    expect(report1.voiceHomogenization.analyzedChapterCount).toBe(2)
    expect(readCountCh1).toBe(1)
    expect(readCountUnnumberedNull).toBe(1)

    // 确认非 ENOENT 错误均记录了 logger.warn
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      "CharacterVoiceAudit",
      expect.stringContaining("读取章节正文失败"),
      expect.objectContaining({ path: "/proj/QM/chapters/坏文件.md" }),
    )
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      "CharacterVoiceAudit",
      expect.stringContaining("读取角色实体目录失败"),
      expect.anything(),
    )
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      "CharacterVoiceAudit",
      expect.stringContaining("加载角色状态失败"),
      expect.anything(),
    )
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      "CharacterVoiceAudit",
      expect.stringContaining("加载实体别名表失败"),
      expect.anything(),
    )

    // 第二次调用：命中 mtimeMs 缓存（含有效 chapter 缓存、null 缓存及 > targetChapterNumber 的缓存过滤）
    const report2 = await auditProjectCharacterVoices("/proj", {
      chapterNumber: 2,
      windowChapters: 6,
    })
    expect(report2.chapterNumber).toBe(2)
    expect(report2.attributedDialogues).toBe(1)
    expect(readCountCh1).toBe(1)
    expect(readCountUnnumberedNull).toBe(1)

    // 第三次调用：不指定 chapterNumber，自动选中最新章（第 9 章的外传B，因为无 targetChapterNumber 过滤）
    const report3 = await auditProjectCharacterVoices("/proj", {
      windowChapters: 6,
    })
    expect(report3.chapterNumber).toBe(9)
    expect(report3.attributedDialogues).toBe(1)

    // 第四次调用：相同路径 mtimeMs 变化触发缓存键更新(delete+set)，且 windowChapters=2 占满预算不带 unnumbered
    fsMocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir === "/proj/QM/chapters") {
        return [
          { name: "第001章.md", path: "/proj/QM/chapters/vol1/第001章.md", is_dir: false, mtime_ms: 9999 },
          { name: "第002章.md", path: "/proj/QM/chapters/第002章.md", is_dir: false, mtime_ms: 9999 },
          { name: "多余无号.md", path: "/proj/QM/chapters/多余无号.md", is_dir: false, mtime_ms: 9999 },
        ]
      }
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("第001章.md")) return "林墨道：“更新后的第一章。”"
      if (filePath.endsWith("第002章.md")) return "林墨道：“第二章。”"
      throw new Error(`ENOENT: ${filePath}`)
    })
    const report4 = await auditProjectCharacterVoices("/proj", { windowChapters: 2 })
    expect(report4.voiceHomogenization.analyzedChapterCount).toBe(2)
  })

  it("evicts oldest cache entries past 200 limit, deduplicates by mtimeMs on parsed chapters, and handles inlineText without chapterNumber", async () => {
    // 构造 10 章并行读盘（超过 VOICE_AUDIT_READ_CONCURRENCY=8）以及同章号多文件去重
    const manyFiles: FileNode[] = Array.from({ length: 10 }, (_, idx) => ({
      name: `第${String(idx + 1).padStart(3, "0")}章.md`,
      path: `/proj-many/QM/chapters/第${String(idx + 1).padStart(3, "0")}章.md`,
      is_dir: false,
      mtime_ms: 1000 + idx,
    }))
    // 两个无数字文件解析后同为第 11 章，验证 loadedByNumber 按 mtimeMs 保留较新者
    manyFiles.push(
      { name: "番外旧.md", path: "/proj-many/QM/chapters/番外旧.md", is_dir: false, mtime_ms: 2000 },
      { name: "番外新.md", path: "/proj-many/QM/chapters/番外新.md", is_dir: false, mtime_ms: 3000 },
    )

    fsMocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir === "/proj-many/QM/chapters") return manyFiles
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("番外旧.md")) return "---\nchapter: 11\n---\n林墨道：“旧版。”"
      if (filePath.endsWith("番外新.md")) return "---\nchapter: 11\n---\n林墨道：“新版。”"
      const m = /第(\d+)章/.exec(filePath)
      if (m) return `林墨道：“第${Number(m[1])}章内容。”`
      throw new Error(`ENOENT: ${filePath}`)
    })

    const report = await auditProjectCharacterVoices("/proj-many", {
      windowChapters: 12,
      chapterText: "林墨道：“内联文本测试。”",
    })
    expect(report.chapterNumber).toBeNull()
    expect(report.voiceHomogenization.analyzedChapterCount).toBe(12)

    // 单独验证 LRU 超过 200 项时的驱逐分支（5 批 x 45 章 = 225 > 200）
    for (let batch = 0; batch < 5; batch += 1) {
      const batchFiles: FileNode[] = Array.from({ length: 45 }, (_, i) => ({
        name: `第${String(i + 1).padStart(3, "0")}章.md`,
        path: `/proj-lru-${batch}/QM/chapters/第${String(i + 1).padStart(3, "0")}章.md`,
        is_dir: false,
        mtime_ms: 5000 + i,
      }))
      fsMocks.listDirectory.mockImplementation(async (dir: string) => {
        if (dir === `/proj-lru-${batch}/QM/chapters`) return batchFiles
        throw new Error("ENOENT")
      })
      fsMocks.readFile.mockImplementation(async (filePath: string) => {
        if (filePath.includes("/QM/chapters/")) return "林墨道：“缓存驱逐测试。”"
        throw new Error(`ENOENT: ${filePath}`)
      })
      const r = await auditProjectCharacterVoices(`/proj-lru-${batch}`, { windowChapters: 50 })
      expect(r.voiceHomogenization.analyzedChapterCount).toBe(45)
    }
  })

  it("filters retired/dead/future characters accurately across all isRetiredOrDeadAsOf branches", async () => {
    fsMocks.listDirectory.mockImplementation(async () => {
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("/.novel/character-states.json")) {
        return JSON.stringify({
          characters: [
            // 1) 空白名称应被忽略
            {
              characterName: "   ",
              currentLocation: "空",
              status: "正常",
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 1,
              lastUpdatedAt: "2026-12-28T00:00:00Z",
            },
            // 2) isAlive=false 且无 deathChapter -> 始终排除
            {
              characterName: "无死章者",
              currentLocation: "旧城",
              status: "阵亡",
              isAlive: false,
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 2,
              lastUpdatedAt: "2026-12-28T00:00:00Z",
            },
            // 3) isAlive=undefined 但 deathChapter < asOfChapter(8) -> 排除
            {
              characterName: "早亡者",
              currentLocation: "旧城",
              status: "正常",
              deathChapter: 5,
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 4,
              lastUpdatedAt: "2026-12-28T00:00:00Z",
            },
            // 4) isAlive=undefined 且 status 含已退场且 lastUpdatedChapter < asOfChapter(8) -> 排除
            {
              characterName: "已退场者",
              currentLocation: "远方",
              status: "已退场",
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 3,
              lastUpdatedAt: "2026-12-28T00:00:00Z",
            },
            // 5) isAlive=undefined 且 status 含已退场但 lastUpdatedChapter === 0 -> 排除
            {
              characterName: "零章退场者",
              currentLocation: "远方",
              status: "永久退场",
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 0,
              lastUpdatedAt: "2026-12-28T00:00:00Z",
            },
            // 6) isAlive=true 即使 status 含退场字样仍保留
            {
              characterName: "存活反例",
              currentLocation: "主城",
              status: "已退场",
              isAlive: true,
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 2,
              lastUpdatedAt: "2026-12-28T00:00:00Z",
            },
            // 7) 未来第 20 章才首次出场的角色，在 asOfChapter=8 时被切片排除
            {
              characterName: "未来角色",
              currentLocation: "新大陆",
              status: "正常",
              isAlive: true,
              firstSeenChapter: 20,
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 20,
              lastUpdatedAt: "2026-12-28T00:00:00Z",
            },
            // 8) 本章(第 8 章)死亡的角色，在 asOfChapter=8 时仍保留（deathChapter < 8 为 false）
            {
              characterName: "本章赴死者",
              currentLocation: "战场",
              status: "阵亡",
              isAlive: false,
              deathChapter: 8,
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 8,
              lastUpdatedAt: "2026-12-28T00:00:00Z",
            },
          ],
          lastUpdated: "2026-12-28T00:00:00Z",
        })
      }
      if (filePath.endsWith("/.novel/entity-aliases.json")) {
        return JSON.stringify({
          version: 1,
          aliases: {
            早亡者: ["老早"],
            存活反例: ["小活"],
          },
          lastUpdated: "2026-12-28T00:00:00Z",
        })
      }
      throw new Error(`ENOENT: ${filePath}`)
    })

    const chapterText = [
      "无死章者道：“不应被识别。”",
      "老早道：“别名也应随早亡者一起被排除。”",
      "已退场者道：“已退场不识别。”",
      "零章退场者道：“零章退场不识别。”",
      "未来角色道：“第20章才出场。”",
      "小活道：“我还活着。”",
      "本章赴死者道：“第8章临终遗言应当保留。”",
    ].join("\n")

    const report = await auditProjectCharacterVoices("/proj-roster", {
      chapterNumber: 8,
      chapterText,
    })

    const names = report.characterStats.map((s) => s.characterName).sort()
    expect(names).toEqual(["存活反例", "本章赴死者"])
    expect(report.unattributedCount).toBe(5)

    // 无 asOfChapter 时，isAlive=false 与 status 含退场词均应排除
    const reportNoAsOf = await auditProjectCharacterVoices("/proj-roster", {
      chapterText: "本章赴死者道：“无 asOfChapter 时 isAlive=false 直接排除。”\n小活道：“存活保留。”",
    })
    expect(reportNoAsOf.characterStats.map((s) => s.characterName)).toEqual(["存活反例"])
  })
})
