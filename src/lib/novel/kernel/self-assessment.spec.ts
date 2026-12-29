import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  assessChapter,
  buildFix,
  extractSignals,
  scoreDimension,
  DIMENSION_KEYS,
  type ChapterSignals,
  type SelfAssessmentInput,
} from "./self-assessment"

const NOVEL_DIR = resolve(__dirname)
function readSource(rel: string): string {
  return readFileSync(resolve(NOVEL_DIR, rel), "utf-8")
}

/** 构建含对话、显式场景断开与段落分隔的"健康"章节文本。 */
function healthyText(): string {
  return [
    "他推开门走了进去。屋里的人抬起头。",
    "“你来了。”她说。",
    "“嗯。”他点了点头。",
    "夜风从窗缝灌进来，烛火晃了晃。两人一时无言，只听得见彼此的呼吸。",
    "",
    "***",
    "",
    "“那件事查得怎么样了？”他问。",
    "“有眉目了。”她压低声音，“但需要一个帮手。”",
    "他沉默了一会儿，最终嗯了一声。窗外的灯终于彻底暗下去。",
  ].join("\n")
}

describe("C8 self-assessment — 纯函数/零 LLM", () => {
  it("模块源码不含 llm-client / streamChat / invoke 依赖", () => {
    const src = readSource("self-assessment.ts")
    expect(src).not.toMatch(/from\s+["']@\/lib\/llm-client["']/)
    expect(src).not.toMatch(/\bstreamChat\b/)
    expect(src).not.toMatch(/\bawait\s+invoke\b/)
  })
})

describe("extractSignals 信号抽取方向", () => {
  it("健康文本：发出若干对话字符与场景断点", () => {
    const s = extractSignals(healthyText())
    expect(s.charCount).toBeGreaterThan(0)
    expect(s.sentenceCount).toBeGreaterThan(0)
    expect(s.dialogueChars).toBeGreaterThan(0)
    expect(s.sceneBreakCount).toBe(1) // 中间显式场景分隔符 ***
  })

  it("空白/空文本安全（不抛错，计数为 0）", () => {
    const s = extractSignals("")
    expect(s.charCount).toBe(0)
    expect(s.dialogueChars).toBe(0)
    expect(s.sceneBreakCount).toBe(0)
    expect(s.openingHasEmphatic).toBe(true) // 空首句 < 30 字 => 视为"短句钩子"默认
  })
})

describe("scoreDimension 各维度打分方向", () => {
  it("length：短文本得分低，补齐后提升", () => {
    const shortSignals = extractSignals("很短。")
    const longSignals = extractSignals(healthyText() + healthyText() + healthyText())
    const short = scoreDimension("length", shortSignals)
    const long = scoreDimension("length", longSignals, { targetLength: 1000 })
    expect(short.score).toBeLessThan(long.score)
  })

  it("dialogueRatio：穷对话>富对话占比方向", () => {
    const noisy = extractSignals("他走了很久。风很大。天黑了。")
    const chatty = extractSignals('“快走。”他说。“跟上。”她答。')
    expect(scoreDimension("dialogueRatio", chatty).score)
      .toBeGreaterThan(scoreDimension("dialogueRatio", noisy).score)
  })
})

describe("scoreDimension 打分方向续", () => {
  it("sentenceVariety：长短交错>齐整句", () => {
    const varied = extractSignals("他走。他看见远方绵延不绝的山脉在暮色里缓缓溶化、下沉，透出最后一缕金。" + "走。走。")
    const flat = extractSignals("他走了很长的一段路，看见了很多的山，然后天就黑了，他也累了。")
    expect(scoreDimension("sentenceVariety", varied).score)
      .toBeGreaterThan(scoreDimension("sentenceVariety", flat).score)
  })

  it("sceneBreaks：显式场景断点多的>大段不分", () => {
    const breaks = extractSignals(["第一段。", "", "***", "", "第二段。", "", "---", "", "第三段。"].join("\n"))
    const wall = extractSignals("第一段连续。第二段连续。第三段连续。")
    expect(scoreDimension("sceneBreaks", breaks).score)
      .toBeGreaterThan(scoreDimension("sceneBreaks", wall).score)
  })

  it("openingHook：以对话开场>长篇铺陈", () => {
    const hook = extractSignals('“站住！”她喝道。远处那人停了一下。')
    const long = extractSignals("这是一个关于遥远天际与荒漠商站之间种种羁绊的漫长故事，从很久很久以前说起。")
    expect(scoreDimension("openingHook", hook).score)
      .toBeGreaterThan(scoreDimension("openingHook", long).score)
  })
})

describe("gap 触发与阈值", () => {
  it("短文本在默认阈值下 length 维度命中 gap", async () => {
    const res = await assessChapter({ text: "很短。" })
    const len = res.scores.find((s) => s.key === "length")!
    expect(len.gap).toBe(true)
    expect(res.gaps.map((g) => g.key)).toContain("length")
  })

  it("goals 覆盖阈值可翻转 gap 判定", async () => {
    const input: SelfAssessmentInput = {
      text: "很短。",
      goals: { thresholds: { length: 0 } },
    }
    const res = await assessChapter(input)
    const len = res.scores.find((s) => s.key === "length")!
    expect(len.gap).toBe(false)
  })
})

describe("fix 与 gap 对齐", () => {
  it("fixes 与 gaps 一一对应（同维度、同数量）", async () => {
    const res = await assessChapter({ text: "很短。" })
    expect(res.fixes.length).toBe(res.gaps.length)
    for (let i = 0; i < res.gaps.length; i += 1) {
      expect(res.fixes[i]!.dimension).toBe(res.gaps[i]!.key)
      expect(res.fixes[i]!.currentScore).toBe(res.gaps[i]!.score)
      expect(res.fixes[i]!.text.length).toBeGreaterThan(0)
      expect(res.fixes[i]!.label).toBe(res.gaps[i]!.label)
    }
  })

  it("buildFix 对每个 gap 维度都产出非空可执行文案", () => {
    for (const key of DIMENSION_KEYS) {
      const fix = buildFix({
        key,
        label: "测试",
        score: 10,
        gap: true,
        threshold: 50,
        evidence: "x",
      })
      expect(fix.text.length).toBeGreaterThan(10)
      expect(fix.dimension).toBe(key)
    }
  })
})

describe("空输入安全 / LLM 扩展缝", () => {
  it("空文本不抛错：scores 六维齐全、gaps 生成、overall 为 0", async () => {
    const res = await assessChapter({ text: "" })
    expect(res.scores).toHaveLength(DIMENSION_KEYS.length)
    expect(res.gaps.length).toBeGreaterThan(0)
    expect(res.overall).toBe(0)
    expect(res.degraded).toBe(true)
  })

  it("未注入 llm => degraded=true", async () => {
    const res = await assessChapter({ text: healthyText() })
    expect(res.degraded).toBe(true)
  })

  it("注入 llm 覆盖各维打分 => degraded=false 且采用覆盖值", async () => {
    const res = await assessChapter(
      { text: healthyText() },
      {
        llm: {
          async evaluate() {
            return {
              length: 90,
              dialogueRatio: 95,
              paragraphRhythm: 85,
              sentenceVariety: 90,
              sceneBreaks: 80,
              openingHook: 95,
            }
          },
        },
      }
    )
    expect(res.degraded).toBe(false)
    expect(res.scores.find((s) => s.key === "length")!.score).toBe(90)
    expect(res.gaps).toHaveLength(0)
  })

  it("注入 llm 抛错 => 回退机械打分并保持 degraded=true", async () => {
    const res = await assessChapter(
      { text: "很短。" },
      {
        llm: {
          async evaluate() {
            throw new Error("llm boom")
          },
        },
      }
    )
    expect(res.degraded).toBe(true)
    // 回退后 length 仍为低分（机械）。
    expect(res.scores.find((s) => s.key === "length")!.gap).toBe(true)
  })
})

// ── 覆盖加深（增补：原有用例保留不动）─────────────────────────────────────────
// 目标：三处「区间上沿」打分分支（对话过多、段落过长）、目标篇幅为 0、
// 以及两个运行时防线（text 为 null / 缺省）与非有限 LLM 覆盖值。

/** 直接构造信号表，用于钉死打分公式的边界（不走 extractSignals 的文本路径）。 */
function signals(overrides: Partial<ChapterSignals> = {}): ChapterSignals {
  return {
    charCount: 3000,
    sentenceCount: 120,
    dialogueChars: 600,
    dialogueRatio: 0.2,
    avgParagraphLength: 120,
    sentenceLengthCv: 0.6,
    sceneBreakCount: 5,
    openingSentenceLength: 12,
    openingHasDialogue: false,
    openingHasEmphatic: false,
    ...overrides,
  }
}

/** 把运行时脏值传给声明为 string 的入参（只测防线，不做类型谎言扩散）。 */
const asText = (value: unknown): string => value as string

describe("区间上沿打分（增补）", () => {
  it("dialogueRatio > 0.5 → 按 (0.7-d)/0.2 线性扣分，0.6 时正好 50 分", () => {
    const r = scoreDimension("dialogueRatio", signals({ dialogueRatio: 0.6 }))
    expect(r.score).toBe(50)
    expect(r.evidence).toContain("dialogue=60.0%")
  })

  it("dialogueRatio 恰在 0.5 上沿 → 仍算自然区，满分", () => {
    expect(scoreDimension("dialogueRatio", signals({ dialogueRatio: 0.5 })).score).toBe(100)
  })

  it("平均段长落在 [60,220] → 段落节奏满分", () => {
    const r = scoreDimension("paragraphRhythm", signals({ avgParagraphLength: 100 }))
    expect(r.score).toBe(100)
    expect(r.evidence).toContain("avgPara=100.0")
  })

  it("平均段长 300（超长段落）→ 按 (a-220)/180 扣分，得 56 分", () => {
    // 100 - ((300-220)/180)*100 = 55.56 → 四舍五入 56
    expect(scoreDimension("paragraphRhythm", signals({ avgParagraphLength: 300 })).score).toBe(56)
  })

  it("目标篇幅为 0 时 length 维度得 0（不产生 Infinity/NaN）", () => {
    const r = scoreDimension("length", signals(), { targetLength: 0 })
    expect(r.score).toBe(0)
    expect(r.evidence).toContain("target=0")
  })
})

describe("运行时防线（增补）", () => {
  it("extractSignals 收到 null → 按空文本抽取，不抛错", () => {
    const s = extractSignals(asText(null))
    expect(s.charCount).toBe(0)
    expect(s.sentenceCount).toBe(0)
    expect(s.dialogueChars).toBe(0)
    expect(s.sceneBreakCount).toBe(0)
  })

  it("assessChapter 缺 text 字段 → 按空文本评估，六维齐全且 overall 为 0", async () => {
    const input = {} as unknown as SelfAssessmentInput
    const res = await assessChapter(input)
    expect(res.scores).toHaveLength(DIMENSION_KEYS.length)
    expect(res.overall).toBe(0)
    expect(res.gaps.length).toBeGreaterThan(0)
    expect(res.degraded).toBe(true)
  })
})

describe("LLM 覆盖值不合规（增补）", () => {
  it("覆盖值为 NaN / 缺失 → 该维回落机械分，其余维仍采用覆盖值", async () => {
    const text = healthyText()
    const mechanical = await assessChapter({ text })
    const mechLength = mechanical.scores.find((s) => s.key === "length")!.score
    const mechSceneBreaks = mechanical.scores.find((s) => s.key === "sceneBreaks")!.score

    const res = await assessChapter(
      { text },
      {
        llm: {
          async evaluate() {
            return {
              length: Number.NaN,
              dialogueRatio: 90,
              // sceneBreaks 故意缺失（undefined）
            }
          },
        },
      },
    )

    expect(res.degraded).toBe(false)
    expect(res.scores.find((s) => s.key === "length")!.score).toBe(mechLength)
    expect(res.scores.find((s) => s.key === "sceneBreaks")!.score).toBe(mechSceneBreaks)
    expect(res.scores.find((s) => s.key === "dialogueRatio")!.score).toBe(90)
  })

  it("覆盖值越界 → 仍被钳到 0-100 区间", async () => {
    const res = await assessChapter(
      { text: "很短。" },
      {
        llm: {
          async evaluate() {
            return { length: 500, openingHook: -20 }
          },
        },
      },
    )
    expect(res.scores.find((s) => s.key === "length")!.score).toBe(100)
    expect(res.scores.find((s) => s.key === "openingHook")!.score).toBe(0)
  })
})

describe("Issue #110 校准：Frontmatter / openingHook / sentenceVariety / sceneBreaks", () => {
  it("剥离 UTF-8 BOM + YAML Frontmatter，type: chapter 不污染首段与字数统计", () => {
    const prose = [
      "“别动！”门外的声音骤然压低。",
      "",
      "走廊尽头的声控灯灭了，只剩雨水敲打玻璃的回响。",
    ].join("\n")
    const withFrontmatter = [
      "\uFEFF---",
      "type: chapter",
      "chapter: 27",
      "title: 暗潮涌动",
      "tags:",
      "  - 对峙",
      "  - 伏笔",
      "---",
      "",
      prose,
    ].join("\n")

    const plainSignals = extractSignals(prose)
    const fmSignals = extractSignals(withFrontmatter)

    expect(fmSignals.charCount).toBe(plainSignals.charCount)
    expect(fmSignals.sentenceCount).toBe(plainSignals.sentenceCount)
    expect(fmSignals.openingSentenceLength).toBe(plainSignals.openingSentenceLength)
    expect(fmSignals.openingHasDialogue).toBe(true)
    expect(fmSignals.sceneBreakCount).toBe(0)
  })

  it("纯 Frontmatter 文本剥离后视为 0 字空正文，不抛错", () => {
    const s = extractSignals("---\ntype: chapter\nchapter: 1\n---\n")
    expect(s.charCount).toBe(0)
    expect(scoreDimension("openingHook", s).score).toBe(0)
  })

  it("首段 >= 80 字但首句短促有力时，openingHook 保持高分，绝不掉到 0.0", () => {
    const longParaWithPunchyFirst = [
      "门被猛地撞开了。走廊里空无一人，只有最里侧那盏坏了半年的声控灯正一明一暗地闪烁着，把墙面剥落的石灰照得泛青。他站在门槛外停了两秒，手里攥紧那把沾满雨水与铁锈的旧钥匙，才缓缓抬脚跨进这道陌生而阴冷的走廊。",
    ].join("\n")

    const s = extractSignals(longParaWithPunchyFirst)
    expect(s.charCount).toBeGreaterThanOrEqual(80)
    expect(s.openingSentenceLength).toBeLessThanOrEqual(12)
    const hook = scoreDimension("openingHook", s)
    expect(hook.score).toBeGreaterThanOrEqual(85)
    expect(hook.score).toBeLessThanOrEqual(100)
  })

  it("openingHook 平滑曲线：强钩子 85–100 > 正常散文 65–80 > 150+ 字冗长铺陈 35–55（永不为 0）", () => {
    const strong = extractSignals("“把账本交出来！”刀锋抵在桌沿，烛火猛地一跳。屋里瞬间静得能听见雨声。")
    const decent = extractSignals(
      "陈明坐在会议室第三排，看着投影幕布上的季度报表，慢慢合上了手里的笔记本。窗外的城市正渐渐暗下来。"
    )
    const bloated = extractSignals(
      "在这个庞大帝国长达三百余年的历史进程之中，关于行省税赋制度与中央财政调度之间的复杂关系一直受到历代史官的持续记录，从最初的实物折算到后来的银票通行，各州府衙门每年都会按照固定章程整理详尽的簿册，经由驿道逐级呈报至京城户部复核归档，而这些浩繁的文献资料也成为了后世学者考证地方经济脉络的重要依据，整套体制运转得井然有序却又显得格外冗长乏味。"
    )

    const strongScore = scoreDimension("openingHook", strong).score
    const decentScore = scoreDimension("openingHook", decent).score
    const bloatedScore = scoreDimension("openingHook", bloated).score

    expect(strongScore).toBeGreaterThanOrEqual(85)
    expect(strongScore).toBeLessThanOrEqual(100)
    expect(decentScore).toBeGreaterThanOrEqual(65)
    expect(decentScore).toBeLessThanOrEqual(80)
    expect(bloatedScore).toBeGreaterThanOrEqual(35)
    expect(bloatedScore).toBeLessThanOrEqual(55)
    expect(strongScore).toBeGreaterThan(decentScore)
    expect(decentScore).toBeGreaterThan(bloatedScore)
  })

  it("sentenceVariety 中文健康曲线：CV ∈ [0.40, 0.75] 映射 80–100，峰值 0.50–0.65 达 92–100", () => {
    expect(scoreDimension("sentenceVariety", signals({ sentenceLengthCv: 0.4 })).score).toBe(80)
    expect(scoreDimension("sentenceVariety", signals({ sentenceLengthCv: 0.45 })).score).toBeGreaterThanOrEqual(85)
    expect(scoreDimension("sentenceVariety", signals({ sentenceLengthCv: 0.5 })).score).toBeGreaterThanOrEqual(92)
    expect(scoreDimension("sentenceVariety", signals({ sentenceLengthCv: 0.57 })).score).toBeGreaterThanOrEqual(96)
    expect(scoreDimension("sentenceVariety", signals({ sentenceLengthCv: 0.65 })).score).toBeGreaterThanOrEqual(92)
    expect(scoreDimension("sentenceVariety", signals({ sentenceLengthCv: 0.75 })).score).toBe(80)
  })

  it("sentenceVariety 极端区间平滑扣分：过齐整（<0.25）与过失衡（>1.1）均低于健康区间", () => {
    const uniform = scoreDimension("sentenceVariety", signals({ sentenceLengthCv: 0.15 })).score
    const healthy = scoreDimension("sentenceVariety", signals({ sentenceLengthCv: 0.57 })).score
    const erratic = scoreDimension("sentenceVariety", signals({ sentenceLengthCv: 1.4 })).score

    expect(uniform).toBeLessThan(50)
    expect(erratic).toBeLessThan(60)
    expect(healthy).toBeGreaterThan(uniform)
    expect(healthy).toBeGreaterThan(erratic)
  })

  it("sceneBreaks：普通 Markdown 单空行（\\n\\n）不虚高，显式分隔符/双空行/时空转场才计断点", () => {
    const mdParagraphs = Array.from({ length: 12 }, (_, i) => `第${i + 1}段普通叙事内容，人物沿着长街继续向前行走，周围商铺陆续亮起灯笼，人群熙攘往来。`).join("\n\n")
    const mdSignals = extractSignals(mdParagraphs)
    expect(mdSignals.sceneBreakCount).toBe(0)
    // #147.1: 单场景连贯章（0 断点）保底 65–70，不误判 0 分，且显著低于含真实转场/断点的章节
    const zeroBreakScore = scoreDimension("sceneBreaks", mdSignals).score
    expect(zeroBreakScore).toBeGreaterThanOrEqual(65)
    expect(zeroBreakScore).toBeLessThanOrEqual(70)

    const explicitBreaks = [
      "第一场正文。",
      "",
      "***",
      "",
      "第二场正文。",
      "",
      "---",
      "",
      "第三场正文。",
      "",
      "===",
      "",
      "第四场正文。",
      "",
      "···",
      "",
      "第五场正文。",
      "",
      "———",
      "",
      "第六场正文。",
      "",
      "* * *",
      "",
      "第七场正文。",
      "",
      "— — —",
      "",
      "第八场正文。",
    ].join("\n")
    expect(extractSignals(explicitBreaks).sceneBreakCount).toBe(7)

    const doubleBlankAndTransition = [
      "两人在院中商议妥当，各自散去。",
      "",
      "",
      "仓库里堆满受潮的木箱，空气中弥漫着霉味。",
      "",
      "次日清晨，薄雾未散，码头边已停了三条乌篷船。",
      "",
      "与此同时，城北茶楼二层雅间内却静得可怕。",
    ].join("\n")
    expect(extractSignals(doubleBlankAndTransition).sceneBreakCount).toBe(3)
  })

  it("#146.2: extractSignals 跳过 Markdown # 标题行，不污染字数与开篇钩子", () => {
    const prose = [
      "陈明坐在会议室第三排，看着投影幕布上的季度报表，慢慢合上了手里的笔记本。",
      "",
      "窗外的城市正渐渐暗下来，雨点打在玻璃上发出细碎的声响。",
    ].join("\n")
    const withHeading = [
      "---",
      "type: chapter",
      "chapter: 63",
      "title: 封桥困兽亮死牌",
      "---",
      "",
      "# 第63章 封桥困兽亮死牌，茶壶暗点破阵门",
      "",
      "## 第一节 静室对峙",
      "",
      prose,
    ].join("\n")

    const plainSignals = extractSignals(prose)
    const headingSignals = extractSignals(withHeading)
    expect(headingSignals.charCount).toBe(plainSignals.charCount)
    expect(headingSignals.openingSentenceLength).toBe(plainSignals.openingSentenceLength)
    expect(headingSignals.openingHasDialogue).toBe(plainSignals.openingHasDialogue)
    expect(scoreDimension("openingHook", headingSignals).score).toBe(
      scoreDimension("openingHook", plainSignals).score,
    )
  })

  it("#147.1: sceneBreaks 按 charCount/1800 平滑校准，0 断点保底 65-70，1-3 断点 85-100，过度碎切回落且识别自然转场", () => {
    const singleScene3k = signals({ charCount: 3000, sceneBreakCount: 0 })
    const oneBreak3k = signals({ charCount: 2900, sceneBreakCount: 1 })
    const twoBreaks3k = signals({ charCount: 3200, sceneBreakCount: 2 })
    const fragmented3k = signals({ charCount: 3000, sceneBreakCount: 10 })

    const s0 = scoreDimension("sceneBreaks", singleScene3k).score
    const s1 = scoreDimension("sceneBreaks", oneBreak3k).score
    const s2 = scoreDimension("sceneBreaks", twoBreaks3k).score
    const s10 = scoreDimension("sceneBreaks", fragmented3k).score

    expect(s0).toBeGreaterThanOrEqual(65)
    expect(s0).toBeLessThanOrEqual(70)
    expect(s1).toBeGreaterThanOrEqual(85)
    expect(s1).toBeLessThanOrEqual(100)
    expect(s2).toBe(100)
    expect(s10).toBeLessThan(s2)

    const naturalTransitions = [
      "两人在院中商议妥当，各自散去。",
      "",
      "回到客栈后，他第一时间反锁了房门。",
      "",
      "夜幕降临，码头上的雾气越来越重。",
    ].join("\n")
    expect(extractSignals(naturalTransitions).sceneBreakCount).toBe(2)
  })
})
