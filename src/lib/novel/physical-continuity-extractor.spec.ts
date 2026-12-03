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
import type { ChapterSnapshot } from "./chapter-ingest"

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
