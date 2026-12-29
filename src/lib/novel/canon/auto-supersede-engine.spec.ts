// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  addFact,
  emptyFactsFile,
  loadFactsFile,
  saveFactsFile,
  type FactsFileShape,
} from "./facts-store"
import {
  detectCanonContradictions,
  extractNumericValue,
  factsStorePath,
  normalizePredicateFamily,
  planCanonAutoSupersede,
} from "./auto-supersede-engine"

const memFs = vi.hoisted(() => new Map<string, string>())
const mockReadFile = vi.hoisted(() => vi.fn())
const mockWriteFileAtomic = vi.hoisted(() => vi.fn())
const mockCreateDirectory = vi.hoisted(() => vi.fn())

vi.mock("@/commands/fs", () => ({
  readFile: mockReadFile,
  writeFileAtomic: mockWriteFileAtomic,
  createDirectory: mockCreateDirectory,
}))

const PROJECT_PATH = "/books/test-canon"

function seedFacts(state: FactsFileShape): void {
  memFs.set(factsStorePath(PROJECT_PATH), saveFactsFile(state))
}

describe("auto-supersede-engine", () => {
  beforeEach(() => {
    memFs.clear()
    mockReadFile.mockReset()
    mockWriteFileAtomic.mockReset()
    mockCreateDirectory.mockReset()

    mockReadFile.mockImplementation(async (path: string) => {
      const content = memFs.get(path)
      if (content === undefined) {
        const err = new Error(`ENOENT: no such file ${path}`)
        throw err
      }
      return content
    })
    mockWriteFileAtomic.mockImplementation(async (path: string, content: string) => {
      memFs.set(path, content)
    })
    mockCreateDirectory.mockResolvedValue(undefined)
  })

  it("正常归一同义词到 7 大单值谓词族并支持数值解析", () => {
    expect(normalizePredicateFamily("所在地")).toBe("location")
    expect(normalizePredicateFamily("位于")).toBe("location")
    expect(normalizePredicateFamily("身处")).toBe("location")
    expect(normalizePredicateFamily("location")).toBe("location")

    expect(normalizePredicateFamily("境界")).toBe("realm")
    expect(normalizePredicateFamily("修为")).toBe("realm")
    expect(normalizePredicateFamily("realm")).toBe("realm")

    expect(normalizePredicateFamily("官职")).toBe("rank")
    expect(normalizePredicateFamily("职位")).toBe("rank")
    expect(normalizePredicateFamily("rank")).toBe("rank")

    expect(normalizePredicateFamily("余额")).toBe("balance")
    expect(normalizePredicateFamily("灵石")).toBe("balance")
    expect(normalizePredicateFamily("银两")).toBe("balance")
    expect(normalizePredicateFamily("balance")).toBe("balance")

    expect(normalizePredicateFamily("持有者")).toBe("owner")
    expect(normalizePredicateFamily("归属")).toBe("owner")
    expect(normalizePredicateFamily("owner")).toBe("owner")

    expect(normalizePredicateFamily("生死")).toBe("alive_status")
    expect(normalizePredicateFamily("存活")).toBe("alive_status")
    expect(normalizePredicateFamily("alive_status")).toBe("alive_status")

    expect(normalizePredicateFamily("所属")).toBe("affiliation")
    expect(normalizePredicateFamily("门派")).toBe("affiliation")
    expect(normalizePredicateFamily("affiliation")).toBe("affiliation")

    // 遗留「状态」谓词启发式识别
    expect(normalizePredicateFamily("状态", "道行 1,020")).toBe("realm")
    expect(normalizePredicateFamily("状态", "299 人被困")).toBe("balance")
    expect(normalizePredicateFamily("状态", "战死")).toBe("alive_status")
    // 多值谓词返回 null
    expect(normalizePredicateFamily("能力")).toBeNull()

    expect(extractNumericValue("道行 1,020")).toBe(1020)
    expect(extractNumericValue("5万灵石")).toBe(50_000)
    expect(extractNumericValue("三百二十两")).toBe(320)
  })

  it("detectCanonContradictions 检出跨同义谓词的同槽冲突、数值跳变与死后活动", async () => {
    let state = emptyFactsFile()
    // 1. 同槽冲突（所在地 / 位于）
    state = addFact(state, {
      subject: "周守业",
      predicate: "所在地",
      object: "青云门",
      valid_at: 10,
      source: "ch10",
      confidence: 0.95,
    })
    state = addFact(state, {
      subject: "周守业",
      predicate: "位于",
      object: "落霞谷",
      valid_at: 15,
      source: "ch15",
      confidence: 0.92,
    })
    // 2. 数值跳变（100 灵石 -> 2000 灵石，20x）
    state = addFact(state, {
      subject: "周守业",
      predicate: "灵石",
      object: "100 灵石",
      valid_at: 11,
      source: "ch11",
      confidence: 0.9,
    })
    state = addFact(state, {
      subject: "周守业",
      predicate: "余额",
      object: "2,000 灵石",
      valid_at: 16,
      source: "ch16",
      confidence: 0.9,
    })
    // 3. 死后活动（第 12 章身亡，第 18 章仍位于黑风寨）
    state = addFact(state, {
      subject: "赵虎",
      predicate: "生死",
      object: "阵亡",
      valid_at: 12,
      source: "ch12",
      confidence: 0.95,
    })
    state = addFact(state, {
      subject: "赵虎",
      predicate: "身处",
      object: "黑风寨",
      valid_at: 18,
      source: "ch18",
      confidence: 0.9,
    })
    seedFacts(state)

    const report = await detectCanonContradictions(PROJECT_PATH)
    expect(report.totalActiveFacts).toBe(6)
    expect(report.summaryByKind.mutex_slot_conflict).toBe(2)
    expect(report.summaryByKind.numeric_jump_anomaly).toBe(1)
    expect(report.summaryByKind.posthumous_activity).toBe(1)

    const jump = report.contradictions.find((c) => c.kind === "numeric_jump_anomaly")
    expect(jump?.numericDelta).toEqual({
      olderNumeric: 100,
      newerNumeric: 2000,
      ratio: 20,
    })

    const posthumous = report.contradictions.find((c) => c.kind === "posthumous_activity")
    expect(posthumous?.subject).toBe("赵虎")
    expect(posthumous?.olderChapter).toBe(12)
    expect(posthumous?.newerChapter).toBe(18)

    // subject 过滤
    const filtered = await detectCanonContradictions(PROJECT_PATH, { subject: "赵虎" })
    expect(filtered.totalActiveFacts).toBe(2)
    expect(filtered.contradictions).toHaveLength(1)
    expect(filtered.contradictions[0]?.kind).toBe("posthumous_activity")

    // chapter 过滤（第 14 章时赵虎尚未出现第 18 章活动）
    const atCh14 = await detectCanonContradictions(PROJECT_PATH, { chapter: 14 })
    expect(atCh14.contradictions).toHaveLength(0)
  })

  it("复活角色在第 N 章后的活动不再误报死后活动", async () => {
    let state = emptyFactsFile()
    state = addFact(state, {
      subject: "林无涯",
      predicate: "生死",
      object: "陨落",
      valid_at: 5,
      source: "ch5",
    })
    state = addFact(state, {
      subject: "林无涯",
      predicate: "存活",
      object: "复活",
      valid_at: 9,
      source: "ch9",
    })
    state = addFact(state, {
      subject: "林无涯",
      predicate: "位于",
      object: "无妄海",
      valid_at: 12,
      source: "ch12",
    })
    seedFacts(state)

    const report = await detectCanonContradictions(PROJECT_PATH)
    expect(report.summaryByKind.posthumous_activity).toBe(0)
  })

  it("planCanonAutoSupersede 默认 dryRun=true 不改盘；低置信度/同章/跳变/死后活动进入仲裁队列", async () => {
    let state = emptyFactsFile()
    // 高置信度跨章演化：应自动取代
    state = addFact(state, {
      subject: "苏砚秋",
      predicate: "境界",
      object: "筑基初期",
      valid_at: 8,
      source: "ch8",
      confidence: 0.94,
    })
    state = addFact(state, {
      subject: "苏砚秋",
      predicate: "修为",
      object: "筑基中期",
      valid_at: 20,
      source: "ch20",
      confidence: 0.91,
    })
    // 低置信度跨章演化：应入仲裁队列
    state = addFact(state, {
      subject: "苏砚秋",
      predicate: "所属",
      object: "太玄宗",
      valid_at: 10,
      source: "ch10",
      confidence: 0.6,
    })
    state = addFact(state, {
      subject: "苏砚秋",
      predicate: "门派",
      object: "玄阴教",
      valid_at: 22,
      source: "ch22",
      confidence: 0.9,
    })
    // 同章互斥：应入仲裁队列
    state = addFact(state, {
      subject: "陆清筹",
      predicate: "官职",
      object: "县令",
      valid_at: 15,
      source: "ch15",
      confidence: 0.95,
    })
    state = addFact(state, {
      subject: "陆清筹",
      predicate: "职位",
      object: "知府",
      valid_at: 15,
      source: "ch15",
      confidence: 0.95,
    })
    seedFacts(state)

    const preview = await planCanonAutoSupersede(PROJECT_PATH)
    expect(preview.dryRun).toBe(true)
    expect(preview.appliedCount).toBe(0)
    expect(mockWriteFileAtomic).not.toHaveBeenCalled()

    expect(preview.autoSupersedeOps).toHaveLength(1)
    expect(preview.autoSupersedeOps[0]).toMatchObject({
      oldFactId: "fact-1",
      supersededBy: "fact-2",
      validUntilChapter: 19,
      invalidAtChapter: 20,
    })

    // 低置信度 + 同章冲突共 2 条路由至 reviewerArbitrationQueue
    expect(preview.reviewerArbitrationQueue).toHaveLength(2)
    expect(preview.reviewerArbitrationQueue.map((item) => item.olderFactId).sort()).toEqual([
      "fact-3",
      "fact-5",
    ])
  })

  it("planCanonAutoSupersede(dryRun=false) 原子落盘并闭合旧事实时间窗", async () => {
    let state = emptyFactsFile()
    state = addFact(state, {
      subject: "周守业",
      predicate: "位于",
      object: "东市",
      valid_at: 3,
      source: "ch3",
      confidence: 0.95,
    })
    state = addFact(state, {
      subject: "周守业",
      predicate: "所在地",
      object: "西山",
      valid_at: 7,
      source: "ch7",
      confidence: 0.93,
    })
    state = addFact(state, {
      subject: "周守业",
      predicate: "location",
      object: "京城",
      valid_at: 12,
      source: "ch12",
      confidence: 0.92,
    })
    seedFacts(state)

    const applied = await planCanonAutoSupersede(PROJECT_PATH, {
      dryRun: false,
      actor: "writer-agent-1",
    })
    expect(applied.dryRun).toBe(false)
    expect(applied.appliedCount).toBe(2)
    expect(applied.reviewerArbitrationQueue).toHaveLength(0)
    expect(applied.remainingActiveFacts).toBe(1)
    expect(mockWriteFileAtomic).toHaveBeenCalledTimes(1)

    const persisted = loadFactsFile(memFs.get(factsStorePath(PROJECT_PATH))!, { strict: true })
    const f1 = persisted.facts.find((f) => f.id === "fact-1")
    const f2 = persisted.facts.find((f) => f.id === "fact-2")
    const f3 = persisted.facts.find((f) => f.id === "fact-3")
    expect(f1?.invalid_at).toBe(7)
    expect(f1?.supersededBy).toBe("fact-2")
    expect(f2?.invalid_at).toBe(12)
    expect(f2?.supersededBy).toBe("fact-3")
    expect(f2?.supersedes).toContain("fact-1")
    expect(f3?.invalid_at).toBeUndefined()
    expect(f3?.supersedes).toContain("fact-2")

    // 落盘后再次扫描活跃事实，零残留冲突
    const afterReport = await detectCanonContradictions(PROJECT_PATH)
    expect(afterReport.totalActiveFacts).toBe(1)
    expect(afterReport.contradictions).toHaveLength(0)
  })

  it("连续相同旧值后出现新值（如 Ch.1=100, Ch.2=100, Ch.3=200）时单次扫描即检出全部旧槽冲突", async () => {
    let state = emptyFactsFile()
    state = addFact(state, {
      subject: "周守业",
      predicate: "余额",
      object: "100 灵石",
      valid_at: 1,
      source: "ch1",
      confidence: 0.95,
    })
    state = addFact(state, {
      subject: "周守业",
      predicate: "余额",
      object: "100 灵石",
      valid_at: 2,
      source: "ch2",
      confidence: 0.95,
    })
    state = addFact(state, {
      subject: "周守业",
      predicate: "余额",
      object: "200 灵石",
      valid_at: 3,
      source: "ch3",
      confidence: 0.95,
    })
    seedFacts(state)

    const report = await detectCanonContradictions(PROJECT_PATH)
    const mutexIds = report.contradictions
      .filter((c) => c.kind === "mutex_slot_conflict")
      .map((c) => c.olderFactId)
    expect(mutexIds).toEqual(expect.arrayContaining(["fact-1", "fact-2"]))

    const applied = await planCanonAutoSupersede(PROJECT_PATH, { dryRun: false })
    expect(applied.appliedCount).toBe(2)
    expect(applied.remainingActiveFacts).toBe(1)
  })

  it("facts.json 损坏时 fail-closed 抛错且绝不覆盖写盘", async () => {
    memFs.set(factsStorePath(PROJECT_PATH), "{corrupt json")
    await expect(detectCanonContradictions(PROJECT_PATH)).rejects.toThrow(/Corrupt/)
    await expect(planCanonAutoSupersede(PROJECT_PATH, { dryRun: false })).rejects.toThrow(/Corrupt/)
    expect(mockWriteFileAtomic).not.toHaveBeenCalled()
  })

  it("Issue #151: 0 字节或纯空白 facts.json 必须 fail-closed 抛错，绝不视为空账本覆写", async () => {
    for (const emptyRaw of ["", "   \n\t  "]) {
      memFs.set(factsStorePath(PROJECT_PATH), emptyRaw)
      mockWriteFileAtomic.mockClear()
      await expect(detectCanonContradictions(PROJECT_PATH)).rejects.toThrow(/Corrupt.*empty/i)
      await expect(planCanonAutoSupersede(PROJECT_PATH, { dryRun: true })).rejects.toThrow(/Corrupt.*empty/i)
      await expect(planCanonAutoSupersede(PROJECT_PATH, { dryRun: false })).rejects.toThrow(/Corrupt.*empty/i)
      expect(mockWriteFileAtomic).not.toHaveBeenCalled()
    }
  })

  it("Issue #151: 境界离散进阶（炼气一层 → 炼气九层）不再误报 numeric_jump_anomaly，允许自动替代", async () => {
    let state = emptyFactsFile()
    state = addFact(state, {
      subject: "韩立",
      predicate: "境界",
      object: "炼气一层",
      valid_at: 1,
      source: "ch1",
      confidence: 0.96,
    })
    state = addFact(state, {
      subject: "韩立",
      predicate: "修为",
      object: "炼气九层",
      valid_at: 12,
      source: "ch12",
      confidence: 0.96,
    })
    seedFacts(state)

    const report = await detectCanonContradictions(PROJECT_PATH)
    expect(report.contradictions.some((c) => c.kind === "numeric_jump_anomaly")).toBe(false)
    expect(report.contradictions.some((c) => c.kind === "mutex_slot_conflict")).toBe(true)

    const plan = await planCanonAutoSupersede(PROJECT_PATH, { dryRun: true })
    expect(plan.dryRun).toBe(true)
    expect(plan.appliedCount).toBe(0)
    expect(plan.autoSupersedeOps).toHaveLength(1)
    expect(plan.reviewerArbitrationQueue).toHaveLength(0)
    expect(mockWriteFileAtomic).not.toHaveBeenCalled()
  })

  it("Issue #150 & #151: dryRun=false 受 canon 租约保护，dryRun=true 预览不校验租约且零写盘", async () => {
    let state = emptyFactsFile()
    state = addFact(state, {
      subject: "周守业",
      predicate: "位于",
      object: "东市",
      valid_at: 1,
      source: "ch1",
      confidence: 0.95,
    })
    state = addFact(state, {
      subject: "周守业",
      predicate: "位于",
      object: "西山",
      valid_at: 5,
      source: "ch5",
      confidence: 0.95,
    })
    seedFacts(state)

    memFs.set(
      `${PROJECT_PATH}/.novel/leases.json`,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        leases: {
          canon: {
            resource: "canon",
            holder: "canon-owner",
            etag: "etag-canon-1",
            acquiredAt: Date.now() - 1000,
            expiresAt: Date.now() + 600_000,
            revision: 1,
          },
        },
      }),
    )

    // 1) dryRun=true 预览即使 canon 被他人锁定仍可只读运行且不写盘
    const preview = await planCanonAutoSupersede(PROJECT_PATH, { dryRun: true })
    expect(preview.dryRun).toBe(true)
    expect(preview.autoSupersedeOps).toHaveLength(1)
    expect(mockWriteFileAtomic).not.toHaveBeenCalled()

    // 2) dryRun=false 未持租约 -> LEASE_CONFLICT 且零写盘
    await expect(
      planCanonAutoSupersede(PROJECT_PATH, { dryRun: false, actor: "intruder" }),
    ).rejects.toThrow("LEASE_CONFLICT")
    expect(mockWriteFileAtomic).not.toHaveBeenCalled()

    // 3) dryRun=false 持有匹配 actor/leaseHolder + leaseEtag -> 成功落盘
    const applied = await planCanonAutoSupersede(PROJECT_PATH, {
      dryRun: false,
      actor: "canon-owner",
      leaseEtag: "etag-canon-1",
    })
    expect(applied.dryRun).toBe(false)
    expect(applied.appliedCount).toBe(1)
    expect(mockWriteFileAtomic).toHaveBeenCalledTimes(1)
  })
})
