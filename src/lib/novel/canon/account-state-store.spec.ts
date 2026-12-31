// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockReadFile = vi.hoisted(() => vi.fn())
const mockWriteFileAtomic = vi.hoisted(() => vi.fn())
const mockCreateDirectory = vi.hoisted(() => vi.fn())

vi.mock("@/commands/fs", () => ({
  readFile: mockReadFile,
  writeFileAtomic: mockWriteFileAtomic,
  createDirectory: mockCreateDirectory,
}))

import {
  ACCOUNT_STATE_FILE,
  accountStateStore,
  evaluateAccountAndSlotGuard,
  normalizeAccountStateStore,
  reconcileLedgerForMechanicalGate,
  type AccountStateStore,
} from "./account-state-store"

function makeSampleStore(): AccountStateStore {
  return {
    schemaVersion: accountStateStore.schemaVersion,
    accounts: [
      {
        accountId: "private_silver:linyuan",
        name: "私银",
        owner: "林渊",
        aliases: ["私房银子"],
        unit: "两",
        kind: "currency",
        precision: 2,
        balance: 12.5,
        allowNegative: false,
        lastUpdatedChapter: 155,
        transactions: [
          { chapter: 154, opening: 10.0, delta: 5.25, closing: 15.25, note: "典当玉佩" },
          { chapter: 155, opening: 15.25, delta: -2.75, closing: 12.5, note: "购药" },
        ],
      },
      {
        accountId: "permanent_dao:linyuan",
        name: "永久道行",
        owner: "林渊",
        unit: "年",
        kind: "cultivation",
        precision: 2,
        balance: 36.5,
        monotonicNonDecreasing: true,
        lastUpdatedChapter: 155,
        transactions: [
          { chapter: 155, opening: 35.0, delta: 1.5, closing: 36.5, note: "破境感悟" },
        ],
      },
    ],
    persistentSlots: [
      {
        slotGroupId: "seven_aperture",
        name: "七窍法器",
        owner: "林渊",
        capacity: 4,
        equipped: ["1★", "2", "5", "7"],
        knownPool: ["1★", "2", "3", "4", "5", "6", "7"],
        aliases: { "3": ["三号寒霜印"], "5": ["五号烈火印"] },
        lastUpdatedChapter: 155,
      },
    ],
    cooldowns: [
      {
        skillId: "thunder_step",
        skillName: "九霄雷遁",
        aliases: ["雷遁"],
        owner: "林渊",
        unit: "chapter",
        cooldownDuration: 3,
        remaining: 2,
        lastUsedChapter: 155,
        readyAtChapter: 158,
      },
      {
        skillId: "sword_flash",
        skillName: "断空剑闪",
        unit: "turn",
        cooldownDuration: 2,
        remaining: 1,
      },
    ],
    resourcePools: [
      {
        poolId: "copper_qi_pool",
        name: "蓄灵铜池",
        aliases: ["铜池灵气"],
        owner: "林渊",
        unit: "点",
        current: 40,
        max: 100,
        min: 0,
        allowNegative: false,
        skillCosts: { 五号烈火印: 30, 焚天诀: 55 },
        lastUpdatedChapter: 155,
      },
    ],
    updatedAt: "2026-12-31T00:00:00.000Z",
  }
}

describe("account-state-store (#220-1)", () => {
  beforeEach(() => {
    mockReadFile.mockReset()
    mockWriteFileAtomic.mockReset()
    mockCreateDirectory.mockReset()
  })

  it("reads missing file as empty store, saves atomically, and fails closed on corrupt JSON", async () => {
    expect(accountStateStore.filePath("C:\\book\\proj\\")).toBe(`C:/book/proj/${ACCOUNT_STATE_FILE}`)

    const enoent: NodeJS.ErrnoException = new Error("ENOENT: no such file")
    enoent.code = "ENOENT"
    mockReadFile.mockRejectedValueOnce(enoent)
    const empty = await accountStateStore.load("/proj")
    expect(empty.accounts).toEqual([])
    expect(empty.persistentSlots).toEqual([])

    const store = makeSampleStore()
    mockCreateDirectory.mockResolvedValue(undefined)
    mockWriteFileAtomic.mockResolvedValue(undefined)
    await accountStateStore.save("/proj", store)
    expect(mockCreateDirectory).toHaveBeenCalledWith("/proj/.novel")
    expect(mockWriteFileAtomic).toHaveBeenCalledWith(
      `/proj/${ACCOUNT_STATE_FILE}`,
      expect.stringContaining('"private_silver:linyuan"'),
    )

    const writtenJson = mockWriteFileAtomic.mock.calls[0]![1] as string
    mockReadFile.mockResolvedValueOnce(writtenJson)
    const reloaded = await accountStateStore.load("/proj")
    expect(reloaded.accounts[0]?.balance).toBe(12.5)
    expect(reloaded.persistentSlots[0]?.equipped).toEqual(["1★", "2", "5", "7"])

    mockReadFile.mockResolvedValueOnce("{bad-json")
    await expect(accountStateStore.load("/proj")).rejects.toThrow(/Corrupt/)

    mockReadFile.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await expect(accountStateStore.load("/proj")).rejects.toThrow(/Failed to read/)
  })

  it("evolves decimal balances, persistent slots, and cooldowns deterministically", () => {
    let store = makeSampleStore()
    store = accountStateStore.recordTransaction(store, "private_silver:linyuan", {
      chapter: 156,
      delta: -0.35,
      note: "茶钱",
    })
    expect(store.accounts[0]?.balance).toBe(12.15)
    expect(store.accounts[0]?.transactions).toHaveLength(3)

    const swapped = accountStateStore.swapSlot(store, "seven_aperture", "2", "3", 156)
    expect(swapped.persistentSlots[0]?.equipped).toEqual(["1★", "5", "7", "3"])

    expect(() => accountStateStore.swapSlot(store, "seven_aperture", undefined, "3", 156)).toThrow(/已满/)

    const advanced = accountStateStore.advanceCooldowns(store, 158, 1)
    expect(advanced.cooldowns[0]?.remaining).toBe(0)
    expect(advanced.cooldowns[1]?.remaining).toBe(0)
  })

  it("detects balance arithmetic errors, monotonic regression, and negative balances", () => {
    const store = makeSampleStore()
    const structured = evaluateAccountAndSlotGuard(store, 156, {
      balanceAssertions: [
        { accountId: "private_silver:linyuan", opening: 14.0, delta: -2.0, closing: 11.0, lineNumber: 5 },
        { accountId: "permanent_dao:linyuan", opening: 36.5, delta: -1.5, closing: 35.0, lineNumber: 9 },
        { accountId: "private_silver:linyuan", opening: 12.5, delta: -20.0, closing: -7.5, lineNumber: 12 },
      ],
    })
    expect(structured.passed).toBe(false)
    const codes = structured.findings.map((f) => f.code)
    expect(codes).toContain("balance_opening_mismatch")
    expect(codes).toContain("balance_arithmetic_mismatch")
    expect(codes).toContain("balance_monotonicity_violated")
    expect(codes).toContain("balance_negative_forbidden")

    const textErr = evaluateAccountAndSlotGuard(
      store,
      156,
      "林渊清点私银，今日花费 2.5 两买酒，包袱里竟然还剩 11 两。",
    )
    expect(textErr.passed).toBe(false)
    expect(textErr.findings.some((f) => f.code === "balance_arithmetic_mismatch")).toBe(true)

    const textOk = evaluateAccountAndSlotGuard(
      store,
      156,
      "林渊清点私银，今日花费 2.5 两买酒，包袱里还剩 10 两。",
    )
    expect(textOk.passed).toBe(true)
  })

  it("intercepts unequipped persistent slot usage unless swapped first, and enforces slot capacity", () => {
    const store = makeSampleStore()
    const violation = evaluateAccountAndSlotGuard(
      store,
      156,
      "危急关头，林渊直接催动三号寒霜印迎敌！",
    )
    expect(violation.passed).toBe(false)
    expect(violation.findings.some((f) => f.code === "unequipped_slot_use" && f.subject === "3")).toBe(true)

    const negatedOk = evaluateAccountAndSlotGuard(
      store,
      156,
      "林渊暗叹可惜，三号寒霜印尚未装配，此刻无法动用。",
    )
    expect(negatedOk.passed).toBe(true)

    const swappedThenUsed = evaluateAccountAndSlotGuard(
      store,
      156,
      "林渊迅速卸下2，换上三号寒霜印。\n下一瞬，他果断催动三号寒霜印冻住来敌！",
    )
    expect(swappedThenUsed.passed).toBe(true)
    expect(swappedThenUsed.updatedSlotPreview["seven_aperture"]).toContain("3")
    expect(swappedThenUsed.updatedSlotPreview["seven_aperture"]).not.toContain("2")

    const overflow = evaluateAccountAndSlotGuard(store, 156, {
      slotSwaps: [{ slotGroupId: "seven_aperture", equipItem: "6", lineNumber: 3 }],
    })
    expect(overflow.passed).toBe(false)
    expect(overflow.findings.some((f) => f.code === "slot_capacity_exceeded")).toBe(true)
  })

  it("intercepts skills used during chapter/turn cooldown or with insufficient resource pool", () => {
    const store = makeSampleStore()

    const cooling = evaluateAccountAndSlotGuard(
      store,
      156,
      "林渊强行施展九霄雷遁逃离阵法，同时发动焚天诀轰向山门！",
    )
    expect(cooling.passed).toBe(false)
    expect(cooling.findings.some((f) => f.code === "cooldown_not_ready" && f.subject === "九霄雷遁")).toBe(true)
    expect(cooling.findings.some((f) => f.code === "resource_pool_insufficient" && f.subject === "copper_qi_pool")).toBe(true)

    const readyChapter = evaluateAccountAndSlotGuard(
      store,
      158,
      "冷却已满，林渊施展九霄雷遁，并催动五号烈火印（蓄灵铜池余量足够）。",
    )
    expect(readyChapter.passed).toBe(true)

    const turnConflict = evaluateAccountAndSlotGuard(store, 158, {
      skillUsages: [
        { skillName: "断空剑闪", turnIndex: 1, lineNumber: 4 },
        { skillName: "断空剑闪", turnIndex: 2, lineNumber: 8 },
      ],
      poolDeductions: [{ poolId: "copper_qi_pool", amount: 45, lineNumber: 10 }],
    })
    expect(turnConflict.passed).toBe(false)
    expect(turnConflict.findings.some((f) => f.code === "cooldown_not_ready" && f.subject === "断空剑闪")).toBe(true)
    expect(turnConflict.findings.some((f) => f.code === "resource_pool_insufficient")).toBe(true)
  })

  it("reconciles double-entry ledgers and catches opening/closing mismatches & store drift", () => {
    const healthy = reconcileLedgerForMechanicalGate(makeSampleStore())
    expect(healthy.ok).toBe(true)
    expect(healthy.errorCount).toBe(0)

    const broken = makeSampleStore()
    broken.accounts[0]!.transactions.push({
      chapter: 156,
      opening: 13.0, // mismatch vs ch 155 closing 12.5
      delta: -2.0,
      closing: 10.5, // arithmetic mismatch: 13 - 2 = 11 != 10.5
    })
    broken.accounts[0]!.balance = 9.0 // drift vs last tx closing 10.5

    const report = reconcileLedgerForMechanicalGate(broken)
    expect(report.ok).toBe(false)
    const codes = report.doubleEntry.discrepancies.map((d) => d.code)
    expect(codes).toContain("opening_closing_mismatch")
    expect(codes).toContain("arithmetic_conservation_failed")
    expect(report.balanceDriftFindings).toHaveLength(1)

    expect(normalizeAccountStateStore(null)).toEqual(accountStateStore.createEmpty())
  })
})
