import { beforeEach, describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  EMOTION_EXACT_RECENT_WINDOW,
  EMOTION_HISTORY_DECAY,
  EMOTION_HISTORY_WINDOW,
  EMOTION_NET_VALUE_MAX,
  EMOTION_NET_VALUE_MIN,
  applyEmotionDelta,
  calculateEmotionNetValue,
  checkEmotionCircuitBreaker,
  createEmptyEmotionLedgerStore,
  deriveEmotionLedgerFromEmotionalArcs,
  emotionLedgerToContextText,
  extractChapterEmotionTone,
  formatEmotionContext,
  getCircuitBreakerStatus,
  getTopEmotionalDebt,
  loadEmotionLedger,
  resolveSceneCharacterNames,
  retainEmotionLedgerEntries,
  saveEmotionLedger,
  updateEmotionLedgerFromChapter,
  evaluatePlayableEmotionPath,
  type EmotionLedgerEntry,
  type EmotionLedgerStore,
} from "./emotion-ledger"
import { CANONICAL_EMOTION_STORE_FILE, createEmptyEmotionalArcStore } from "./emotional-arcs"

// vi.hoisted: 内存文件系统 mock, 控制 loadCharacterStates/loadEmotionLedger 读 +
// saveEmotionLedger 写 (走 @/commands/fs readFile/writeFileAtomic/createDirectory)。
const fsMocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  return {
    files,
    readFile: vi.fn(async (p: string) => {
      const k = String(p).replace(/\\/g, "/")
      if (!files.has(k)) throw new Error(`ENOENT: ${p}`)
      return files.get(k)!
    }),
    writeFileAtomic: vi.fn(async (p: string, c: string) => {
      files.set(String(p).replace(/\\/g, "/"), c)
    }),
    createDirectory: vi.fn(async () => {}),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: fsMocks.readFile,
      writeFileAtomic: fsMocks.writeFileAtomic,
      createDirectory: fsMocks.createDirectory,
    
  }
})

// 写入 character-states.json (供 loadCharacterStates 读取) + 清空 emotion-ledger.json。
function seedCharacterStates(projectPath: string, names: string[]) {
  const pp = projectPath.replace(/\\/g, "/")
  const store = {
    characters: names.map((name) => ({
      characterName: name,
      currentLocation: "loc",
      status: "active",
      equipment: [],
      abilities: [],
      relationships: {},
      lastUpdatedChapter: 0,
      lastUpdatedAt: new Date().toISOString(),
    })),
    lastUpdated: new Date().toISOString(),
  }
  fsMocks.files.set(`${pp}/.novel/character-states.json`, JSON.stringify(store))
  fsMocks.files.delete(`${pp}/.novel/emotion-ledger.json`)
}

const NOVEL_DIR = resolve(__dirname)

function readSource(rel: string): string {
  return readFileSync(resolve(NOVEL_DIR, rel), "utf-8")
}

function makeEntry(
  name: string,
  v: number,
  a: number,
  d: number,
  history: { chapter: number; delta: number; reason: string }[] = [],
): EmotionLedgerEntry {
  const entry: EmotionLedgerEntry = {
    characterName: name,
    valence: v,
    arousal: a,
    dominance: d,
    netValue: 0,
    lastUpdatedChapter: 1,
    history,
  }
  entry.netValue = calculateEmotionNetValue(entry)
  return entry
}

describe("A19 emotion-ledger pilot (NovelForge-v5 EmotionTracker 移植, 机械层零 LLM)", () => {
  it("uses createAtomicJsonStore for persistence (MAINT-002 同域模式, 与 emotional-arcs/resource-ledger 共享 boilerplate)", () => {
    const src = readSource("emotion-ledger.ts")
    expect(src).toMatch(/createAtomicJsonStore/)
    // Forbidden: manual atomic-write boilerplate (违反 MAINT-002 同域复用).
    expect(src).not.toMatch(/import\s*\{[^}]*\bwriteFileAtomic\b[^}]*\}/)
  })

  it("registered emotion-ledger.json via createAtomicJsonStore (F-002 atomic write path)", () => {
    const src = readSource("emotion-ledger.ts")
    expect(src).toMatch(/emotion-ledger\.json/)
  })

  it("zero LLM calls in emotion-ledger.ts (A19 机械层零 LLM 硬验证)", () => {
    const src = readSource("emotion-ledger.ts")
    // No streamChat/llm-client/invoke calls — only arithmetic + fs via store.
    expect(src).not.toMatch(/\bstreamChat\b/)
    expect(src).not.toMatch(/from\s+["']@\/lib\/llm-client["']/)
    // invoke (Tauri IPC) only via the shared createAtomicJsonStore indirection,
    // not a direct LLM or model invoke.
    expect(src).not.toMatch(/\bawait\s+invoke\b/)
  })

  it("calculateEmotionNetValue = valence*0.4 + arousal*0.3 + dominance*0.3 + history delta sum", () => {
    // No history: pure weighted base.
    const noHistory = makeEntry("A", -0.5, 0.3, -0.2, [])
    // -0.5*0.4 + 0.3*0.3 + -0.2*0.3 = -0.2 + 0.09 - 0.06 = -0.17
    expect(noHistory.netValue).toBeCloseTo(-0.17, 5)

    // With history delta accumulation.
    const withHistory = makeEntry("A", -0.5, 0.3, -0.2, [
      { chapter: 2, delta: -0.3, reason: "背叛" },
      { chapter: 3, delta: -0.1, reason: "失去" },
    ])
    // base(-0.17) + (-0.3 + -0.1) = -0.57
    expect(withHistory.netValue).toBeCloseTo(-0.57, 5)
  })

  it("calculateEmotionNetValue clamps out-of-range axis values to [-1, 1]", () => {
    // valence 5 → clamped to 1, dominance -3 → clamped to -1.
    const dirty = makeEntry("A", 5, 0, -3, [])
    // 1*0.4 + 0*0.3 + -1*0.3 = 0.1
    expect(dirty.netValue).toBeCloseTo(0.1, 5)
  })

  it("applyEmotionDelta is pure — does not mutate input, appends history, recomputes netValue", () => {
    const original = makeEntry("昴", -0.2, 0.1, 0.0, [
      { chapter: 1, delta: -0.1, reason: "初压" },
    ])
    const originalSnapshot = JSON.stringify(original)
    const next = applyEmotionDelta(
      original,
      { valence: -0.3, arousal: 0.1, dominance: -0.2, reason: "背叛" },
      2,
    )
    // Original untouched (pure).
    expect(JSON.stringify(original)).toBe(originalSnapshot)
    // History appended (now 2 entries).
    expect(next.history).toHaveLength(2)
    expect(next.history[1]).toEqual({ chapter: 2, delta: -0.4, reason: "背叛" })
    // Axes updated + clamped.
    expect(next.valence).toBeCloseTo(-0.5, 5)
    expect(next.arousal).toBeCloseTo(0.2, 5)
    expect(next.dominance).toBeCloseTo(-0.2, 5)
    expect(next.lastUpdatedChapter).toBe(2)
    // netValue recomputed (not the stale 0 placeholder).
    expect(next.netValue).not.toBe(0)
    expect(next.netValue).toBeCloseTo(calculateEmotionNetValue(next), 5)
  })

  it("applyEmotionDelta tolerates a delta missing axis fields (?? 0 fallbacks)", () => {
    const original = makeEntry("昴", 0.5, 0.3, 0.2)
    const next = applyEmotionDelta(original, { reason: "仅理由，无三轴变化" }, 3)
    // 三轴保持不变：delta 缺失字段按 0 处理
    expect(next.valence).toBeCloseTo(0.5, 5)
    expect(next.arousal).toBeCloseTo(0.3, 5)
    expect(next.dominance).toBeCloseTo(0.2, 5)
    // deltaMagnitude = 0 + 0 + 0
    expect(next.history[0]).toEqual({ chapter: 3, delta: 0, reason: "仅理由，无三轴变化" })
    expect(next.netValue).toBeCloseTo(calculateEmotionNetValue(next), 5)
  })

  it("getTopEmotionalDebt sorts ascending by netValue (most-negative = heaviest debt first)", () => {
    const store: EmotionLedgerStore = {
      entries: [
        makeEntry("平稳者", 0.5, 0.2, 0.3),
        makeEntry("崩坏者", -0.8, 0.4, -0.6),
        makeEntry("承压者", -0.4, 0.1, -0.2),
      ],
      lastUpdated: new Date().toISOString(),
    }
    const top2 = getTopEmotionalDebt(store, 2)
    expect(top2.map((e) => e.characterName)).toEqual(["崩坏者", "承压者"])
  })

  it("formatEmotionContext labels debt tiers by netValue threshold", () => {
    const heavy = makeEntry("崩坏者", -0.8, 0.4, -0.6)
    // Push netValue below -0.3 via history so the label is 长期承压状态.
    const heavyEntry: EmotionLedgerEntry = {
      ...heavy,
      netValue: -0.7,
    }
    expect(formatEmotionContext(heavyEntry)).toContain("长期承压状态")
    expect(formatEmotionContext(heavyEntry)).toContain("情绪净值 -0.70")

    const positive = makeEntry("积极者", 0.6, 0.2, 0.4)
    const positiveEntry: EmotionLedgerEntry = { ...positive, netValue: 0.5 }
    expect(formatEmotionContext(positiveEntry)).toContain("情绪积极状态")

    const neutral = makeEntry("平稳者", 0.0, 0.0, 0.0)
    expect(formatEmotionContext(neutral)).toContain("情绪平稳")
  })

  it("emotionLedgerToContextText returns '' for empty store (backward compatible)", () => {
    expect(emotionLedgerToContextText(createEmptyEmotionLedgerStore())).toBe("")
  })

  it("emotionLedgerToContextText renders top-5 debt entries as bullet list", () => {
    const entries = [
      makeEntry("A", -0.8, 0.4, -0.6),
      makeEntry("B", -0.5, 0.1, -0.2),
      makeEntry("C", 0.6, 0.2, 0.4),
    ]
    const store: EmotionLedgerStore = {
      entries,
      lastUpdated: new Date().toISOString(),
    }
    const text = emotionLedgerToContextText(store)
    // Two bullet lines (top-5, but only 3 entries; all rendered).
    expect(text.split("\n")).toHaveLength(3)
    expect(text).toMatch(/^- A：情绪净值/)
    // Heaviest debt (A) appears first.
    expect(text.indexOf("A：")).toBeLessThan(text.indexOf("B："))
  })

  it("checkEmotionCircuitBreaker trips when any netValue < threshold (ADR-17 fix-loop guard)", () => {
    const store: EmotionLedgerStore = {
      entries: [
        makeEntry("崩坏者", -0.8, 0.4, -0.6, [
          { chapter: 2, delta: -0.4, reason: "背叛" },
        ]),
      ],
      lastUpdated: new Date().toISOString(),
    }
    // 崩坏者 netValue ≈ base(-0.26) + (-0.4) = -0.66 < -0.6 → trips.
    const cb = checkEmotionCircuitBreaker(store, -0.6)
    expect(cb.tripped).toBe(true)
    expect(cb.reason).toContain("崩坏者")
    expect(cb.reason).toContain("SUSPEND")
  })

  it("checkEmotionCircuitBreaker does not trip when all netValues >= threshold", () => {
    const store: EmotionLedgerStore = {
      entries: [makeEntry("平稳者", 0.3, 0.1, 0.2)],
      lastUpdated: new Date().toISOString(),
    }
    const cb = checkEmotionCircuitBreaker(store, -0.6)
    expect(cb.tripped).toBe(false)
    expect(cb.reason).toBe("")
  })

  it("checkEmotionCircuitBreaker on empty store does not trip (no debt to evaluate)", () => {
    const cb = checkEmotionCircuitBreaker(createEmptyEmotionLedgerStore(), -0.6)
    expect(cb.tripped).toBe(false)
  })

  it("getCircuitBreakerStatus returns 'tripped' when netValue < threshold (F-003 BreakerStatusBadge)", () => {
    const store: EmotionLedgerStore = {
      entries: [makeEntry("崩坏者", -0.8, 0.4, -0.6, [{ chapter: 2, delta: -0.4, reason: "背叛" }])],
      lastUpdated: new Date().toISOString(),
    }
    const result = getCircuitBreakerStatus(store, -0.6)
    expect(result.status).toBe("tripped")
  })

  it("getCircuitBreakerStatus returns 'armed' when netValue is close to threshold (F-003 BreakerStatusBadge)", () => {
    const store: EmotionLedgerStore = {
      entries: [makeEntry("预警者", -0.5, -0.5, -0.5)],
      lastUpdated: new Date().toISOString(),
    }
    // netValue = (-0.5*0.4 + -0.5*0.3 + -0.5*0.3) = -0.5, which is >= -0.6 but < -0.3
    const result = getCircuitBreakerStatus(store, -0.6)
    expect(result.status).toBe("armed")
  })

  it("getCircuitBreakerStatus returns 'open' when netValue is well above threshold (F-003 BreakerStatusBadge)", () => {
    const store: EmotionLedgerStore = {
      entries: [makeEntry("平稳者", 0.5, 0.3, 0.4)],
      lastUpdated: new Date().toISOString(),
    }
    const result = getCircuitBreakerStatus(store, -0.6)
    expect(result.status).toBe("open")
  })

  it("getCircuitBreakerStatus returns 'open' for empty store (no debt to evaluate)", () => {
    const result = getCircuitBreakerStatus(createEmptyEmotionLedgerStore(), -0.6)
    expect(result.status).toBe("open")
  })
})

describe("A19 emotion-ledger 写入端 (B 方案双层机械层, TASK-001/002/003)", () => {
  beforeEach(() => {
    fsMocks.files.clear()
    fsMocks.readFile.mockClear()
    fsMocks.writeFileAtomic.mockClear()
    fsMocks.createDirectory.mockClear()
  })

  it("extractChapterEmotionTone returns zero delta for empty content (backward compat)", () => {
    const empty = extractChapterEmotionTone("")
    expect(empty.valence).toBe(0)
    expect(empty.arousal).toBe(0)
    expect(empty.dominance).toBe(0)
    expect(empty.reason).toBe("无情绪标记")
  })

  it("extractChapterEmotionTone detects payoff keywords → positive valence/arousal/dominance", () => {
    const content = "主角打脸反派, 实现逆袭, 觉醒新力量"
    const tone = extractChapterEmotionTone(content)
    // payoff weights: 打脸3 + 逆袭3 + 觉醒2 = 8; pressure 0.
    // valence = (8-0)/10 = 0.8, arousal = (8+0)/10 = 0.8, dominance = 0.8.
    expect(tone.valence).toBeCloseTo(0.8, 5)
    expect(tone.arousal).toBeCloseTo(0.8, 5)
    expect(tone.dominance).toBeCloseTo(0.8, 5)
    expect(tone.reason).toContain("payoff:8")
    expect(tone.reason).toContain("pressure:0")
  })

  it("extractChapterEmotionTone detects pressure keywords → negative valence/dominance", () => {
    const content = "角色遭遇背叛, 失去一切, 陷入绝望"
    const tone = extractChapterEmotionTone(content)
    // pressure weights: 背叛3 + 失去2.5 + 绝望2.5 = 8; payoff 0.
    expect(tone.valence).toBeCloseTo(-0.8, 5)
    expect(tone.dominance).toBeCloseTo(-0.8, 5)
    // arousal = (0+8)/10 = 0.8 (压抑也激增唤醒).
    expect(tone.arousal).toBeCloseTo(0.8, 5)
  })

  it("extractChapterEmotionTone mixed payoff+pressure → net by weight difference", () => {
    const content = "打脸 背叛"
    const tone = extractChapterEmotionTone(content)
    // payoff: 打脸3; pressure: 背叛3 → valence = (3-3)/10 = 0.
    expect(tone.valence).toBe(0)
    // arousal = (3+3)/10 = 0.6.
    expect(tone.arousal).toBeCloseTo(0.6, 5)
  })

  it("extractChapterEmotionTone clamps heavy payoff to [-1,1] (base 10 normalize)", () => {
    const content = "主角打脸反派，强势逆袭，成功复仇，大获全胜，扬眉吐气"
    const tone = extractChapterEmotionTone(content)
    // 打脸3 + 逆袭3 + 复仇2.5 + 大获全胜3 + 扬眉吐气2.5 = 14 → /10 = 1.4 → clamp 1.
    expect(tone.valence).toBe(1)
    expect(tone.arousal).toBe(1)
  })

  it("#194.8c: 大纲元词（爽点/高潮/大高潮）不计入正文情绪词典，且角色情绪变更限定于其实际出场的局部句段", async () => {
    const metaOnly = extractChapterEmotionTone("本段是爽点与大高潮，也是全书高潮。")
    expect(metaOnly.valence).toBe(0)
    expect(metaOnly.arousal).toBe(0)
    expect(metaOnly.dominance).toBe(0)

    const pp = "E:/LocalScopeNovel"
    seedCharacterStates(pp, ["林澈", "苏遥"])
    const content = "林澈遭遇背叛，彻底陷入绝望。与此同时，苏遥在庭院中静静泡茶看书。"
    await updateEmotionLedgerFromChapter(pp, 6, content)

    const saved: EmotionLedgerStore = JSON.parse(
      fsMocks.files.get(`${pp}/.novel/emotion-ledger.json`)!,
    )
    expect(saved.entries.map((e) => e.characterName)).toEqual(["林澈"])
    expect(saved.entries[0]!.valence).toBeLessThan(0)
  })

  it("extractChapterEmotionTone neutral-only content → zero delta (不污染账本)", () => {
    const content = "本章是过渡铺垫, 日常场景"
    const tone = extractChapterEmotionTone(content)
    expect(tone.valence).toBe(0)
    expect(tone.arousal).toBe(0)
    expect(tone.dominance).toBe(0)
    expect(tone.reason).toContain("无情绪标记")
  })

  it("resolveSceneCharacterNames returns [] for empty character set", () => {
    expect(resolveSceneCharacterNames("任何正文", [])).toEqual([])
  })

  it("resolveSceneCharacterNames matches only characters present in content", () => {
    const content = "昴走向艾米莉亚, 雷格鲁斯旁观"
    const names = resolveSceneCharacterNames(content, ["昴", "艾米莉亚", "雷格鲁斯", "碧翠丝"])
    // 碧翠丝 not in content → excluded.
    expect(names).toEqual(["昴", "艾米莉亚", "雷格鲁斯"])
  })

  it("resolveSceneCharacterNames handles substring names (long name matched independently)", () => {
    // '白' is a substring of '白月'. Both present in content → both matched.
    const content = "白月看着白"
    const names = resolveSceneCharacterNames(content, ["白", "白月"])
    expect(names).toContain("白月")
    expect(names).toContain("白")
  })

  it("resolveSceneCharacterNames returns [] when no known character in content", () => {
    const content = "无角色名出现的叙述"
    expect(resolveSceneCharacterNames(content, ["昴", "艾米莉亚"])).toEqual([])
  })

  it("updateEmotionLedgerFromChapter writes per-character delta for scene characters (均分, 不除以人数)", async () => {
    const pp = "E:/Novel"
    seedCharacterStates(pp, ["昴", "艾米莉亚"])
    // 正文只含昴 + 爽点关键词, 艾米莉亚未出场.
    const content = "昴打脸反派, 觉醒力量"
    await updateEmotionLedgerFromChapter(pp, 2, content)
    // saveEmotionLedger 走 writeFileAtomic → 读回 fsMocks.files 验证.
    const savedRaw = fsMocks.files.get(`${pp}/.novel/emotion-ledger.json`)
    expect(savedRaw).toBeDefined()
    const saved: EmotionLedgerStore = JSON.parse(savedRaw!)
    // 只昴出场 → 只 1 entry.
    expect(saved.entries).toHaveLength(1)
    expect(saved.entries[0].characterName).toBe("昴")
    // 打脸3 + 觉醒2 = 5 → valence 0.5, arousal 0.5, dominance 0.5.
    // applyEmotionDelta: netValue = valence*0.4+arousal*0.3+dominance*0.3 + history delta.
    // base 0.5*0.4+0.5*0.3+0.5*0.3 = 0.5; history delta = 5+5+5=15 (三轴和)?
    // deltaMagnitude = valence+arousal+dominance delta = 0.5+0.5+0.5 = 1.5.
    // netValue = 0.5 + 1.5 = 2.0.
    const subaru = saved.entries[0]
    expect(subaru.history).toHaveLength(1)
    expect(subaru.history[0].chapter).toBe(2)
    expect(subaru.netValue).toBeCloseTo(calculateEmotionNetValue(subaru), 5)
  })

  it("updateEmotionLedgerFromChapter applies full tone to EACH scene character (not divided)", async () => {
    const pp = "E:/Novel"
    seedCharacterStates(pp, ["昴", "艾米莉亚"])
    // 两个角色都出场 + 爽点正文 → 每个都获完整 tone delta.
    const content = "昴与艾米莉亚打脸反派"
    await updateEmotionLedgerFromChapter(pp, 3, content)
    const saved: EmotionLedgerStore = JSON.parse(
      fsMocks.files.get(`${pp}/.novel/emotion-ledger.json`)!,
    )
    expect(saved.entries).toHaveLength(2)
    // 两角色 netValue 相同 (均得完整 tone delta, 不除以人数).
    const a = saved.entries.find((e) => e.characterName === "昴")!
    const b = saved.entries.find((e) => e.characterName === "艾米莉亚")!
    expect(a.netValue).toBeCloseTo(b.netValue, 5)
    expect(a.netValue).toBeCloseTo(calculateEmotionNetValue(a), 5)
  })

  it("updateEmotionLedgerFromChapter no-op when tone is zero (neutral chapter, 不污染账本)", async () => {
    const pp = "E:/Novel"
    seedCharacterStates(pp, ["昴"])
    const content = "本章是过渡铺垫日常"
    await updateEmotionLedgerFromChapter(pp, 4, content)
    // 无 payoff/pressure 关键词 → tone 全 0 → 不写账本 → emotion-ledger.json 不存在.
    expect(fsMocks.files.has(`${pp}/.novel/emotion-ledger.json`)).toBe(false)
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("updateEmotionLedgerFromChapter no-op when no scene characters (正文无已知角色)", async () => {
    const pp = "E:/Novel"
    seedCharacterStates(pp, ["昴"])
    // 爽点正文但昴未出场.
    const content = "神秘人打脸反派"
    await updateEmotionLedgerFromChapter(pp, 5, content)
    // tone 非零但无出场角色 → 不写账本.
    expect(fsMocks.files.has(`${pp}/.novel/emotion-ledger.json`)).toBe(false)
  })

  it("updateEmotionLedgerFromChapter upserts existing entries (累积 history, 不覆盖)", async () => {
    const pp = "E:/Novel"
    seedCharacterStates(pp, ["昴"])
    // 第一次写入.
    await updateEmotionLedgerFromChapter(pp, 1, "昴打脸反派")
    // 第二次写入同角色 — 应 upsert 追加 history 不覆盖.
    await updateEmotionLedgerFromChapter(pp, 2, "昴逆袭成功")
    const saved: EmotionLedgerStore = JSON.parse(
      fsMocks.files.get(`${pp}/.novel/emotion-ledger.json`)!,
    )
    expect(saved.entries).toHaveLength(1)
    expect(saved.entries[0].history).toHaveLength(2)
    expect(saved.entries[0].history[0].chapter).toBe(1)
    expect(saved.entries[0].history[1].chapter).toBe(2)
  })

  it("updateEmotionLedgerFromChapter propagates saveEmotionLedger failure (caller formal-writeback 降级)", async () => {
    const pp = "E:/Novel"
    seedCharacterStates(pp, ["昴"])
    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    // updateEmotionLedgerFromChapter 抛错 (不在内部吞错, 由 formal-writeback catch 降级).
    await expect(updateEmotionLedgerFromChapter(pp, 1, "昴打脸反派")).rejects.toThrow("disk full")
  })
})


describe("evaluatePlayableEmotionPath (64 号实施：影游路径情感评估器)", () => {
  it("空路径：netValue=base（中性 0）", () => {
    const report = evaluatePlayableEmotionPath([])
    expect(report.netValue).toBe(0)
    expect(report.circuit).toBe("ok")
    expect(report.beats).toEqual([])
  })

  it("已知标签映射：喜 → 正净值", () => {
    const report = evaluatePlayableEmotionPath([{ nodeId: "n1", tag: "喜" }])
    expect(report.netValue).toBeGreaterThan(0)
    expect(report.circuit).toBe("ok")
  })

  it("未知标签 → 三轴 0，净值不变", () => {
    const report = evaluatePlayableEmotionPath([{ nodeId: "n1", tag: "量子" }])
    expect(report.netValue).toBe(0)
  })

  it("连续哀节点累积 → 债务超阈 suspend", () => {
    const samples = Array.from({ length: 4 }, (_, i) => ({ nodeId: `n${i}`, tag: "哀" }))
    const report = evaluatePlayableEmotionPath(samples)
    expect(report.netValue).toBeLessThan(-2)
    expect(report.circuit).toBe("suspend")
  })

  it("beats 记录逐节点净值轨迹", () => {
    const report = evaluatePlayableEmotionPath([
      { nodeId: "a", tag: "喜" },
      { nodeId: "b", tag: "惧" },
    ])
    expect(report.beats).toHaveLength(2)
    expect(report.beats[0].nodeId).toBe("a")
    expect(report.path).toEqual(["a", "b"])
  })

  it("显式三轴覆盖优先于表驱动", () => {
    const explicit = evaluatePlayableEmotionPath([{ nodeId: "n", tag: "喜", valence: -1, arousal: 0, dominance: 0 }])
    const tabled = evaluatePlayableEmotionPath([{ nodeId: "n", tag: "喜" }])
    expect(explicit.netValue).toBeLessThan(tabled.netValue)
  })

  it("确定性：同输入双跑全等", () => {
    const samples = [{ nodeId: "a", tag: "喜" }, { nodeId: "b", tag: "哀" }]
    expect(evaluatePlayableEmotionPath(samples)).toEqual(evaluatePlayableEmotionPath(samples))
  })
})

describe("百章级情绪滑动窗口、衰减与有界钳制（TASK-004）", () => {
  it("导出窗口、衰减与上下界常量精确匹配契约", () => {
    expect(EMOTION_HISTORY_WINDOW).toBe(20)
    expect(EMOTION_EXACT_RECENT_WINDOW).toBe(5)
    expect(EMOTION_HISTORY_DECAY).toBe(0.85)
    expect(EMOTION_NET_VALUE_MIN).toBe(-5)
    expect(EMOTION_NET_VALUE_MAX).toBe(5)
  })

  it("最近 5 条历史保持精确权重 1.0，第 6 条起按 0.85^(age-4) 衰减，超出 20 条忽略", () => {
    // 恰好 5 条历史：全权重 1.0
    const recent5 = makeEntry(
      "A",
      0,
      0,
      0,
      Array.from({ length: 5 }, (_, i) => ({ chapter: i + 1, delta: 0.2, reason: `r${i}` })),
    )
    expect(recent5.netValue).toBeCloseTo(1.0, 6)

    // 7 条历史：索引 6..2（age 0..4）权重 1.0；索引 1（age 5）权重 0.85^1；索引 0（age 6）权重 0.85^2
    const recent7 = makeEntry(
      "A",
      0,
      0,
      0,
      Array.from({ length: 7 }, (_, i) => ({ chapter: i + 1, delta: 0.2, reason: `r${i}` })),
    )
    const expected7 = 5 * 0.2 + 0.2 * Math.pow(0.85, 1) + 0.2 * Math.pow(0.85, 2)
    expect(recent7.netValue).toBeCloseTo(expected7, 6)

    // 超出 20 条窗口的更早极大 delta 不会污染当前净值
    const withOldOutlier = makeEntry("A", 0, 0, 0, [
      { chapter: 1, delta: -100, reason: "远古创伤" },
      ...Array.from({ length: 20 }, (_, i) => ({ chapter: i + 2, delta: 0, reason: "平稳" })),
    ])
    expect(withOldOutlier.netValue).toBe(0)
  })

  it("百章单调压抑/爽点累积时 history 锁定 <= 20 且 netValue 夹紧在 [-5, 5]", () => {
    let depressed = makeEntry("承压主角", 0, 0, 0, [])
    let euphoric = makeEntry("爽文主角", 0, 0, 0, [])
    for (let ch = 1; ch <= 100; ch += 1) {
      depressed = applyEmotionDelta(depressed, { valence: -0.8, arousal: -0.2, dominance: -0.8, reason: "连续低谷" }, ch)
      euphoric = applyEmotionDelta(euphoric, { valence: 0.8, arousal: 0.6, dominance: 0.8, reason: "连续高潮" }, ch)
    }
    expect(depressed.history).toHaveLength(EMOTION_HISTORY_WINDOW)
    expect(depressed.history[0].chapter).toBe(81)
    expect(depressed.history[19].chapter).toBe(100)
    expect(depressed.netValue).toBe(EMOTION_NET_VALUE_MIN)

    expect(euphoric.history).toHaveLength(EMOTION_HISTORY_WINDOW)
    expect(euphoric.netValue).toBe(EMOTION_NET_VALUE_MAX)
  })

  it("retainEmotionLedgerEntries 钉住索引 0 并优先保留近期与高债务条目，saveEmotionLedger 超 500 条同源生效", async () => {
    const entries: EmotionLedgerEntry[] = [
      { ...makeEntry("首位主角", 0, 0, 0), lastUpdatedChapter: 1, netValue: 0.1 },
      { ...makeEntry("远古平稳路人", 0, 0, 0), lastUpdatedChapter: 2, netValue: 0.0 },
      { ...makeEntry("同章高债务", -0.8, 0.2, -0.6), lastUpdatedChapter: 50, netValue: -3.5 },
      { ...makeEntry("同章低载荷", 0.1, 0, 0), lastUpdatedChapter: 50, netValue: 0.1 },
      { ...makeEntry("最近章节角色", 0.3, 0.2, 0.3), lastUpdatedChapter: 99, netValue: 0.8 },
    ]
    const retained = retainEmotionLedgerEntries(entries, 3)
    expect(retained.map((e) => e.characterName)).toEqual(["首位主角", "同章高债务", "最近章节角色"])
    expect(retainEmotionLedgerEntries(entries, 0)).toEqual([])
    expect(retainEmotionLedgerEntries(entries, 1).map((e) => e.characterName)).toEqual(["首位主角"])

    // 验证 saveEmotionLedger 超过 500 条时通过 arrayFieldCaps.retain 保留索引 0
    fsMocks.files.clear()
    const bigStore: EmotionLedgerStore = {
      entries: [
        { ...makeEntry("首位主角", 0, 0, 0), lastUpdatedChapter: 1, netValue: 0.0 },
        ...Array.from({ length: 510 }, (_, i) => ({
          ...makeEntry(`角色-${i + 1}`, 0, 0, 0),
          lastUpdatedChapter: i + 2,
          netValue: 0.2,
        })),
      ],
      lastUpdated: "2026-11-27T00:00:00.000Z",
    }
    await saveEmotionLedger("E:/Novel", bigStore)
    const saved = JSON.parse(fsMocks.files.get("E:/Novel/.novel/emotion-ledger.json")!) as EmotionLedgerStore
    expect(saved.entries).toHaveLength(500)
    expect(saved.entries[0].characterName).toBe("首位主角")
    expect(saved.entries.some((e) => e.characterName === "角色-1")).toBe(false)
    expect(saved.entries.some((e) => e.characterName === "角色-510")).toBe(true)
  })
})

describe("Epic #100 Tier 2.4 emotion-ledger 与 emotional-arcs 统一权威存储桥接", () => {
  beforeEach(() => {
    fsMocks.files.clear()
    fsMocks.readFile.mockClear()
    fsMocks.writeFileAtomic.mockClear()
  })

  it("saveEmotionLedger 同步镜像 debtLedger 到权威 emotional-arcs.json，且 loadEmotionLedger 优先读权威存储", async () => {
    expect(CANONICAL_EMOTION_STORE_FILE).toBe("emotional-arcs.json")
    const store: EmotionLedgerStore = {
      entries: [makeEntry("林墨", -0.4, 0.3, -0.2, [{ chapter: 2, delta: -0.2, reason: "失约" }])],
      lastUpdated: "2026-12-28T00:00:00.000Z",
    }
    await saveEmotionLedger("E:/Unified", store)

    const canonicalRaw = fsMocks.files.get("E:/Unified/.novel/ledgers-store.json")
    expect(canonicalRaw).toBeTruthy()
    const canonicalContainer = JSON.parse(canonicalRaw!)
    expect(canonicalContainer.emotionalArcs.debtLedger).toHaveLength(1)
    expect(canonicalContainer.emotionalArcs.debtLedger[0].characterName).toBe("林墨")

    // 删除旧 emotion-ledger.json 后仍能从权威 emotional-arcs.json 完整读回
    fsMocks.files.delete("E:/Unified/.novel/emotion-ledger.json")
    const loaded = await loadEmotionLedger("E:/Unified")
    expect(loaded.entries).toHaveLength(1)
    expect(loaded.entries[0].characterName).toBe("林墨")
    expect(loaded.entries[0].netValue).toBeCloseTo(store.entries[0].netValue, 5)
  })

  it("旧书仅有 emotion-ledger.json 时透明回退读取；仅有 emotional-arcs beats 时派生兼容账本", async () => {
    // 1) 仅存在 legacy emotion-ledger.json
    const legacy: EmotionLedgerStore = {
      entries: [makeEntry("旧书主角", -0.5, 0.2, -0.3)],
      lastUpdated: "2026-10-01T00:00:00.000Z",
    }
    fsMocks.files.set("E:/LegacyBook/.novel/emotion-ledger.json", JSON.stringify(legacy))
    const fromLegacy = await loadEmotionLedger("E:/LegacyBook")
    expect(fromLegacy.entries.map((e) => e.characterName)).toEqual(["旧书主角"])

    // 2) 仅存在 emotional-arcs.json beats（无 debtLedger、无 legacy 文件）
    const arcs = createEmptyEmotionalArcStore()
    arcs.beats.push({
      chapterNumber: 4,
      character: "沈青",
      emotion: "愤怒",
      intensity: 0.8,
      trigger: "发现真相",
      notes: "",
    })
    arcs.lastUpdated = "2026-12-28T00:00:00.000Z"
    fsMocks.files.set("E:/ArcOnly/.novel/emotional-arcs.json", JSON.stringify(arcs))
    const derived = deriveEmotionLedgerFromEmotionalArcs(arcs)
    expect(derived.entries).toHaveLength(1)
    expect(derived.entries[0].characterName).toBe("沈青")
    expect(derived.entries[0].valence).toBeLessThan(0)

    const loadedFromBeats = await loadEmotionLedger("E:/ArcOnly")
    expect(loadedFromBeats.entries).toHaveLength(1)
    expect(loadedFromBeats.entries[0].characterName).toBe("沈青")
  })

  it("#139.1: applyEmotionDelta 同章幂等替换且按章号升序排列 history", () => {
    let entry = makeEntry("林逸", 0, 0, 0)
    entry = applyEmotionDelta(entry, { valence: -0.4, arousal: 0.2, dominance: -0.2, reason: "第51章受挫" }, 51)
    entry = applyEmotionDelta(entry, { valence: -0.3, arousal: 0.1, dominance: -0.1, reason: "第50章遭陷害" }, 50)
    expect(entry.history.map((h) => h.chapter)).toEqual([50, 51])
    const netAfterFirst50 = entry.netValue
    // 同章重复采纳幂等：history 不翻倍，netValue 不失真
    entry = applyEmotionDelta(entry, { valence: -0.3, arousal: 0.1, dominance: -0.1, reason: "第50章遭陷害" }, 50)
    expect(entry.history.map((h) => h.chapter)).toEqual([50, 51])
    expect(entry.netValue).toBeCloseTo(netAfterFirst50, 5)
  })
})
