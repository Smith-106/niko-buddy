import { describe, expect, it } from "vitest"
import {
  extractPhysicalContinuitySlicesFromText,
  filterPromptSecretKnowledge,
  mergeChapterPhysicalSlices,
  reconcileCharacterClaims,
} from "./physical-continuity-extractor"
import {
  buildReadonlyStoreFromInput,
  checkContinuity,
  DEFAULT_CONTINUITY_CONFIG,
  runContinuityEngine,
} from "./deterministic-continuity-engine"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"

function makeSnap(chapterNumber: number, overrides: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
  return {
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
    summary: "",
    characters: [],
    locations: [],
    organizations: [],
    items: [],
    events: [],
    characterStateChanges: [],
    relationshipChanges: [],
    knowledgeChanges: [],
    foreshadowingChanges: [],
    newCanonFacts: [],
    timelineEvents: [],
    conflicts: [],
    endingHook: "",
    graphNodes: [],
    graphEdges: [],
    ...overrides,
  }
}

describe("MOD-01 PageGod V44 散文容错物理切片抽取与 5 检测器唤醒", () => {
  it("入口绑定对话与持久在场容错：门外传来声音与推门而入不误报 presence_path / barrier_state", () => {
    const prose = [
      "王城大厅内灯火通明，北城门此时已经紧闭封锁。",
      "门外传来李慕白的声音：「把门开一下。」",
      "李慕白推门而入，在王城大厅坐下。",
      "「今天怎么这么晚？」未标出场的对话继续在同场景进行。",
    ].join("\n")

    const extracted = extractPhysicalContinuitySlicesFromText(prose, 3, {
      knownCharacters: ["李慕白"],
      knownLocations: ["王城大厅"],
      knownBarriers: ["北城门"],
    })

    expect(extracted.reconciledCount).toBeGreaterThan(0)
    const findings = runContinuityEngine({
      foreshadowing: [],
      subplots: [],
      characters: [],
      snapshots: [],
      currentChapter: 3,
      ...extracted,
    })
    expect(findings.filter((f) => f.type === "presence_path")).toHaveLength(0)
    expect(findings.filter((f) => f.type === "barrier_state")).toHaveLength(0)
  })

  it("真实在场路径冲突：已死亡/未重入离场角色或同刻分身现身 → 唤醒 presence_path", () => {
    const ch1 = makeSnap(1, {
      characters: ["张三"],
      locations: ["王城"],
      characterStateChanges: ["张三：已死"],
    })
    const ch2Text = "在森林营地里，张三突然冷笑道：「这件宝物归我了。」"
    const merged = mergeChapterPhysicalSlices([ch1], ch2Text, 2)
    const findings = runContinuityEngine({
      foreshadowing: [],
      subplots: [],
      characters: [],
      snapshots: [ch1],
      currentChapter: 2,
      presenceEvents: merged.presenceEvents,
    })
    const presenceFinding = findings.find((f) => f.type === "presence_path")
    expect(presenceFinding).toBeDefined()
    expect(presenceFinding?.ref).toBe("character:张三")
  })

  it("容器开关与屏障穿越：先开后取免误报，闭箱取出/闭门强穿真捕获", () => {
    const cleanText = "铁箱原本上锁紧闭。随后主角打开铁箱，取出密函。"
    const cleanSlices = extractPhysicalContinuitySlicesFromText(cleanText, 4)
    expect(
      runContinuityEngine({
        foreshadowing: [],
        subplots: [],
        characters: [],
        snapshots: [],
        currentChapter: 4,
        containerEvents: cleanSlices.containerEvents,
      }).filter((f) => f.type === "container_state"),
    ).toHaveLength(0)

    const badText = "保险箱上锁紧闭。他直接从保险箱取出密函。北城门已经锁死封锁，他竟然强行穿过北城门。"
    const badSlices = extractPhysicalContinuitySlicesFromText(badText, 5)
    const findings = runContinuityEngine({
      foreshadowing: [],
      subplots: [],
      characters: [],
      snapshots: [],
      currentChapter: 5,
      containerEvents: badSlices.containerEvents,
      barrierEvents: badSlices.barrierEvents,
    })
    expect(findings.some((f) => f.type === "container_state" && f.ref === "container:保险箱")).toBe(true)
    expect(findings.some((f) => f.type === "barrier_state" && f.severity === "critical")).toBe(true)
  })

  it("提示词门控私密知情词边界：内心独白豁免，公开宣称泄密真捕获 + prompt 过滤", () => {
    const secretRules = [{ character: "小晴", secret: "族谱被调包", secretTerms: ["调包"] }]
    const innerText = "小晴心里暗想：「难道族谱早就被调包了？」"
    const innerSlices = extractPhysicalContinuitySlicesFromText(innerText, 6, {
      knownCharacters: ["小晴"],
      secretRules,
    })
    expect(innerSlices.secretViolations).toHaveLength(0)

    const leakText = "小晴对众人说道：「其实族谱早就被调包了。」"
    const leakSlices = extractPhysicalContinuitySlicesFromText(leakText, 6, {
      knownCharacters: ["小晴"],
      secretRules,
    })
    expect(leakSlices.secretViolations).toHaveLength(1)
    expect(leakSlices.secretViolations[0]?.character).toBe("小晴")

    const filtered = filterPromptSecretKnowledge(
      ["[secret] 族谱位置", "小晴今天去了集市", "族谱被调包的真相"],
      "小晴",
      secretRules,
    )
    expect(filtered).toEqual(["小晴今天去了集市"])
  })

  it("媒介感知集合基数：合理解释人数增减不误报，无因突变触发 set_count_drift；非闪回时间倒错触发 timeline_drift", () => {
    const ch1 = makeSnap(1, { summary: "第5天，小队清点人数，一行4人出发。" })
    const ch2Explained = "第6天，新加入1人汇合，清点后一行5人继续前行。"
    const okMerged = mergeChapterPhysicalSlices([ch1], ch2Explained, 2)
    expect(
      runContinuityEngine({
        foreshadowing: [],
        subplots: [],
        characters: [],
        snapshots: [ch1],
        currentChapter: 2,
        setCountSnapshots: okMerged.setCountSnapshots,
        timelineEvents: okMerged.timelineEvents,
      }).filter((f) => f.type === "set_count_drift" || f.type === "timeline_drift"),
    ).toHaveLength(0)

    const ch2Bad = "第2天，一行8人抵达城下。"
    const badMerged = mergeChapterPhysicalSlices([ch1], ch2Bad, 2)
    const badFindings = runContinuityEngine({
      foreshadowing: [],
      subplots: [],
      characters: [],
      snapshots: [ch1],
      currentChapter: 2,
      setCountSnapshots: badMerged.setCountSnapshots,
      timelineEvents: badMerged.timelineEvents,
    })
    expect(badFindings.some((f) => f.type === "set_count_drift")).toBe(true)
    expect(badFindings.some((f) => f.type === "timeline_drift")).toBe(true)
  })

  it("分级角色 Claim 对账：传闻不压倒正史，显式覆写允许演进，正史硬矛盾触发告警并挂载 checkContinuity", () => {
    const claims = [
      {
        ref: "character:林默",
        character: "林默",
        category: "identity" as const,
        key: "出身",
        value: "青云宗弃徒",
        sourceChapter: 1,
        confidence: 0.95,
        grade: "canon" as const,
      },
      {
        ref: "character:林默",
        character: "林默",
        category: "identity" as const,
        key: "出身",
        value: "街头混混",
        sourceChapter: 2,
        confidence: 0.35,
        grade: "rumor" as const,
      },
      {
        ref: "character:林默",
        character: "林默",
        category: "ability" as const,
        key: "境界",
        value: "练气三层",
        sourceChapter: 1,
        confidence: 0.9,
        grade: "canon" as const,
      },
      {
        ref: "character:林默",
        character: "林默",
        category: "ability" as const,
        key: "境界",
        value: "筑基一层",
        sourceChapter: 4,
        confidence: 0.95,
        grade: "canon" as const,
        supersedes: true,
      },
      {
        ref: "character:反派甲",
        character: "反派甲",
        category: "status" as const,
        key: "生死",
        value: "已死",
        sourceChapter: 2,
        confidence: 0.95,
        grade: "canon" as const,
      },
      {
        ref: "character:反派甲",
        character: "反派甲",
        category: "status" as const,
        key: "生死",
        value: "存活",
        sourceChapter: 5,
        confidence: 0.9,
        grade: "canon" as const,
      },
    ]

    const rec = reconcileCharacterClaims(claims)
    expect(rec.suppressedRumorConflicts).toBe(1)
    expect(rec.conflicts).toHaveLength(1)
    expect(rec.conflicts[0]?.character).toBe("反派甲")
    expect(rec.conflicts[0]?.severity).toBe("critical")
    expect(rec.consistencyRate).toBeCloseTo(2 / 3, 5)

    const store = buildReadonlyStoreFromInput({
      foreshadowing: [],
      subplots: [],
      characters: [],
      snapshots: [],
      currentChapter: 5,
      characterClaims: claims,
    })
    const findings = checkContinuity(store, DEFAULT_CONTINUITY_CONFIG)
    expect(findings.some((f) => f.ref === "character:反派甲" && f.severity === "critical")).toBe(true)
  })
})

describe("MOD-01 PageGod V44 边界分支全覆盖", () => {
  it("空白文本与无效章号早退、中文多位数解析及非角色前缀屏蔽", () => {
    const emptyRes = extractPhysicalContinuitySlicesFromText("   \n  ", 3)
    expect(emptyRes.reconciledCount).toBe(0)
    expect(emptyRes.presenceEvents).toEqual([])

    const zeroChapRes = extractPhysicalContinuitySlicesFromText("李四走进大厅。", 0)
    expect(zeroChapRes.reconciledCount).toBe(0)

    const prose = [
      "---",
      "此时众人走进青云山，门外传来未知的声音。",
      "清点十五把长剑，射出三把，还剩十二把。",
      "第一百零九天，王五来到客栈。第零天回忆往昔。",
    ].join("\n")
    const parsed = extractPhysicalContinuitySlicesFromText(prose, 4, { knownLocations: [""] })
    expect(parsed.presenceEvents.some((e) => e.ref === "character:众人")).toBe(false)
    expect(parsed.presenceEvents.some((e) => e.ref === "character:此时")).toBe(false)
    expect(parsed.setCountSnapshots.find((s) => s.ref === "inventory:把")?.count).toBe(12)
    expect(parsed.explainedCountDeltas["inventory:把"]).toBe(-3)
    expect(parsed.latestDayAnchor).toBeUndefined()
  })

  it("角色离场违规发言、过渡动词回归、复活与同一时刻双地分身检测", () => {
    const departLeak = [
      "## 场景一",
      "赵四已经离开王城。",
      "赵四冷笑道：「宝物归我了。」",
    ].join("\n")
    const departSlices = extractPhysicalContinuitySlicesFromText(departLeak, 2, {
      knownCharacters: ["赵四"],
      knownLocations: ["王城"],
    })
    const departFindings = runContinuityEngine({
      foreshadowing: [],
      subplots: [],
      characters: [],
      snapshots: [],
      currentChapter: 2,
      presenceEvents: departSlices.presenceEvents,
    })
    expect(departFindings.some((f) => f.type === "presence_path" && f.ref === "character:赵四")).toBe(true)

    const recoverText = [
      "赵四已经离开王城。",
      "次日赵四赶到青云山客栈，李七从密室现身并起死回生。",
    ].join("\n")
    const recoverSlices = extractPhysicalContinuitySlicesFromText(recoverText, 3, {
      priorPresence: {
        李七: { location: "密室", status: "dead", chapter: 1 },
      },
      knownCharacters: ["赵四", "李七"],
      knownLocations: ["王城", "青云山客栈", "密室"],
    })
    expect(recoverSlices.departedCharacters).toEqual([])
    expect(recoverSlices.deadCharacters).toEqual([])
    expect(recoverSlices.reconciledCount).toBe(2)

    const crossSceneSlices = extractPhysicalContinuitySlicesFromText(
      "赵四在王城候命。\n---\n赵四来到青云山。",
      3,
      { knownCharacters: ["赵四"], knownLocations: ["王城", "青云山"] },
    )
    expect(crossSceneSlices.reconciledCount).toBe(1)

    // 同句双地与同场未过渡切换均触发 simultaneous_locations
    const cloneText1 = "同一时刻，韩立在青云宗和王城客栈冷笑道。"
    const cloneRes1 = extractPhysicalContinuitySlicesFromText(cloneText1, 5, {
      knownCharacters: ["韩立"],
      knownLocations: ["青云宗", "王城客栈"],
    })
    expect(cloneRes1.presenceEvents.filter((e) => e.ref === "character:韩立")).toHaveLength(2)

    const cloneText2 = "韩立在青云山静坐。同一时刻，韩立在东海码头冷笑道。"
    const cloneRes2 = extractPhysicalContinuitySlicesFromText(cloneText2, 5, {
      knownCharacters: ["韩立"],
      knownLocations: ["青云山", "东海码头"],
    })
    expect(cloneRes2.presenceEvents.filter((e) => e.ref === "character:韩立")).toHaveLength(2)
  })

  it("容器/屏障闪回豁免、已知别名注入、门外容错、时间倒叙词与回填对账", () => {
    const prose = [
      "回忆当年，石匣紧闭却直接取出银票，东门锁死仍穿过东门。",
      "秘匣上锁未开。",
      "寒玉屏紧闭封锁。门口处传来叫喊，他却并未穿过。",
      "昨日他回到青云山，但相比昨日毫无变化。",
      "前一天他独自来到北漠城。",
    ].join("\n")
    const slice = extractPhysicalContinuitySlicesFromText(prose, 7, {
      knownContainers: ["秘匣"],
      knownBarriers: ["寒玉屏"],
      priorTimelineDay: 10,
    })
    expect(slice.containerEvents.find((c) => c.ref === "container:秘匣")?.isOpen).toBe(false)
    expect(slice.barrierEvents.find((b) => b.ref === "barrier:寒玉屏")?.isOpen).toBe(false)
    expect(slice.timelineEvents.length).toBeGreaterThanOrEqual(2)

    // 跨章合并：含无效章号快照、乱序快照、priorTexts 覆盖、knowledgeChanges、库存回填与离场/死亡无地址降级
    const chBad = makeSnap(0, { characters: ["无效"] })
    const ch2 = makeSnap(2, {
      characters: ["阿甲"],
      locations: ["南荒村"],
      summary: "清点共有4枚灵石，新加入3枚后一共7枚。",
      knowledgeChanges: ["阿甲不知道镇魂印秘密"],
      characterStateChanges: ["阿乙：毙命"],
    })
    const ch1 = makeSnap(1, {
      summary: "清点共有4枚灵石。",
      characterStateChanges: ["阿丙：离开南荒村"],
    })
    const merged = mergeChapterPhysicalSlices([chBad, ch2, ch1], "林晚说道：「今日突破到元婴境。」阿甲当众揭穿镇魂印秘密。", 3, {
      knownCharacters: ["林晚"],
      priorTexts: [{ chapter: 2, text: "清点共有4枚灵石，获得3枚后一共7枚。" }],
      priorPresence: { 阿丁: { location: "", status: "departed", chapter: 1 } },
    })
    expect(merged.deadCharacters).toContain("阿乙")
    expect(merged.secretViolations.some((v) => v.context === "declaration")).toBe(true)
    expect(merged.characterClaims.some((c) => c.category === "ability" && c.supersedes)).toBe(true)
    expect(merged.setCountSnapshots.filter((s) => s.ref === "inventory:枚").every((s) => s.count === 7)).toBe(true)
  })

  it("秘密边界豁免分支、能力/死亡 Claim 抽取、filterPrompt 与分级对账映射", () => {
    const rules = [
      { character: "苏酥", secret: "玉佩为假", secretTerms: ["赝品"], disclosedAtChapter: 10 },
      { character: "陆沉", secret: "密道口令", allowedHolders: ["陆沉"] },
      { character: "周七", secret: "藏宝图", secretTerms: ["残图"] },
    ]
    const text = [
      "苏酥对众人说道：「我毫不知情，没听说过赝品。」",
      "苏酥心中暗想后当众说出其实那玉佩为假。",
      "陆沉冷笑道：「密道口令由我保管。」",
      "周七心中暗道自己已是筑基期，却遗憾周七已死。",
      "回忆里周七已死。",
    ].join("\n")
    const ch8 = extractPhysicalContinuitySlicesFromText(text, 8, {
      knownCharacters: ["苏酥", "陆沉", "周七"],
      secretRules: rules,
    })
    expect(ch8.secretViolations.some((v) => v.character === "苏酥")).toBe(true)
    expect(ch8.secretViolations.some((v) => v.character === "陆沉")).toBe(false)
    expect(ch8.characterClaims.some((c) => c.character === "周七" && c.grade === "observed")).toBe(true)
    expect(ch8.characterClaims.some((c) => c.character === "周七" && c.value === "已死")).toBe(true)

    const ch10 = extractPhysicalContinuitySlicesFromText("苏酥喊道：「玉佩为假！」", 10, {
      knownCharacters: ["苏酥"],
      secretRules: rules,
    })
    expect(ch10.secretViolations).toHaveLength(0)

    expect(
      filterPromptSecretKnowledge(["", "[private] 内参", "[秘密] 口令", "藏宝图位置", "公开新闻"], undefined, rules),
    ).toEqual(["藏宝图位置", "公开新闻"])
    expect(filterPromptSecretKnowledge(["密道口令在这里", "残图线索"], "陆沉", rules)).toEqual([
      "密道口令在这里",
      "残图线索",
    ])

    const emptyRec = reconcileCharacterClaims([])
    expect(emptyRec.consistencyRate).toBe(1)

    const rec = reconcileCharacterClaims([
      { ref: "c1", character: "甲", category: "identity", key: "身份", value: "传闻盗贼", sourceChapter: 1, confidence: 0.2 },
      { ref: "c1", character: "甲", category: "identity", key: "身份", value: "皇室宗亲", sourceChapter: 2, confidence: 0.6 },
      { ref: "c1", character: "甲", category: "identity", key: "身份", value: "皇室宗亲", sourceChapter: 3, confidence: 0.9 },
      { ref: "c1", character: "甲", category: "identity", key: "身份", value: "江湖浪客", sourceChapter: 4, confidence: 0.7 },
      { ref: "", character: "乙", category: "knowledge", key: "密辛", value: "未知", sourceChapter: 1, confidence: 0.9 },
      { ref: "", character: "乙", category: "knowledge", key: "密辛", value: "已泄密", sourceChapter: 2, confidence: 0.9 },
    ])
    expect(rec.conflicts.find((c) => c.character === "甲")?.severity).toBe("warning")
    expect(rec.conflicts.find((c) => c.character === "乙")?.ref).toBe("character:乙")

    const store = buildReadonlyStoreFromInput({
      foreshadowing: [],
      subplots: [],
      characters: [],
      snapshots: [],
      currentChapter: 5,
      characterClaims: [
        { ref: "c:a", character: "甲", category: "identity", key: "出身", value: "南宗", sourceChapter: 1, confidence: 0.6 },
        { ref: "c:a", character: "甲", category: "identity", key: "出身", value: "北派", sourceChapter: 2, confidence: 0.7 },
        { ref: "c:b", character: "乙", category: "knowledge", key: "密辛", value: "未知", sourceChapter: 1, confidence: 0.9 },
        { ref: "c:b", character: "乙", category: "knowledge", key: "密辛", value: "已泄密", sourceChapter: 2, confidence: 0.9 },
      ],
    })
    const findings = checkContinuity(store, DEFAULT_CONTINUITY_CONFIG)
    expect(findings.some((f) => f.type === "timeline_drift")).toBe(true)
    expect(findings.some((f) => f.type === "knowledge_boundary")).toBe(true)
  })
})
