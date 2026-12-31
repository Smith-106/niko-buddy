// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { createDefaultStore } from "@/lib/user-memory"
import { runMechanicalGateForMcp, type MechanicalGateDeps } from "./mechanical-gate"

function makeDeps(readFileText: MechanicalGateDeps["readFileText"]): MechanicalGateDeps {
  return {
    readFileText,
    runContinuityPreflight: vi.fn(async () => []),
    loadCharacterNames: vi.fn(async () => []),
    loadUserMemory: vi.fn(async () => createDefaultStore()),
    analyzeStatisticalFactors: vi.fn(async () => null),
    readDefaultTargetChars: () => 500,
    readDefaultGenre: () => undefined,
  }
}

describe("mechanical-gate (Wave C)", () => {
  it("purgeTerms P0 永久灭活无视 allowedDeviations，spoilerGuards 按 unlockChapter 解锁", async () => {
    const rules = JSON.stringify({
      version: "1.0",
      prohibitions: [],
      allowedDeviations: ["残词甲", "终局真相"],
      purgeTerms: ["残词甲"],
      spoilerGuards: [{ term: "终局真相", unlockChapter: 10, severity: "error" }],
      forbidAsciiAndDigitsUntilChapter: 5,
      forbidEmDash: true,
      forbidEllipsis: true,
    })
    const deps = makeDeps(async (path) => {
      if (path.endsWith("/.novel/book-rules.json")) return rules
      throw new Error("ENOENT")
    })

    const early = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: "残词甲出现，终局真相露出，编号123——沉默……",
        chapterNumber: 3,
      },
      deps,
    )
    expect(early.verdict).toBe("fail")
    expect(early.blockingGate).toBe("consistency")
    const codes = early.metrics.bookRules.findings.map((f) => f.code)
    expect(codes).toContain("purge_term_hit")
    expect(codes).toContain("spoiler_guard_hit")
    expect(codes).toContain("ascii_digits_forbidden_hit")
    expect(codes).toContain("em_dash_forbidden_hit")
    expect(codes).toContain("ellipsis_forbidden_hit")

    const unlocked = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: "终局真相终于揭开，编号123清晰可见。",
        chapterNumber: 10,
      },
      deps,
    )
    const unlockedCodes = unlocked.metrics.bookRules.findings.map((f) => f.code)
    expect(unlockedCodes).not.toContain("spoiler_guard_hit")
    expect(unlockedCodes).not.toContain("ascii_digits_forbidden_hit")
  })

  it("检测豆腐块 ParaSD < 30、UTF-8 BOM 与 Markdown 泄露为阻断 error", async () => {
    const deps = makeDeps(async () => {
      throw new Error("ENOENT")
    })
    const tofu = Array.from(
      { length: 12 },
      (_, i) => `第${"零一二三四五六七八九甲乙"[i]}段雨打青石檐角，老周提灯走过长街停在门前低声叩了两下木门。`,
    ).join("\n\n")
    const mdLine = "第丙段雨打青石檐角，老周提灯走过长街停在**门前**低声叩了两下木门。"
    const rawWithBomAndMd = `\uFEFF${tofu}\n\n${mdLine}`
    const report = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: rawWithBomAndMd, chapterNumber: 2 },
      deps,
    )
    expect(report.verdict).toBe("fail")
    expect(report.paragraphRhythm?.findings.some((f) => f.code === "para_sd_tofu_block" && f.severity === "error")).toBe(true)
    expect(report.textHygiene?.hasBom).toBe(true)
    expect(report.textHygiene?.markdownLeaks.length).toBeGreaterThan(0)
  })

  it("Issue #208-6 & #209-5: MCP 门控自动加载 .novel/social-address-rules.json 并接入 PipelineRecipe/GenreProfile", async () => {
    const deps = makeDeps(async (path) => {
      if (path.endsWith("/.novel/social-address-rules.json")) {
        return JSON.stringify({
          version: 1,
          rules: [
            {
              id: "mcp-social-p0",
              speaker: "林越",
              addressee: "沈清歌",
              context: "public",
              forbiddenTerms: ["小歌"],
              severity: "P0",
              blocking: true,
            },
          ],
        })
      }
      if (path.endsWith("/.novel/workflow-config.json")) {
        return JSON.stringify({
          version: 1,
          updatedAt: "2026-12-30T00:00:00Z",
          workflowModeOverride: null,
          stageSettings: {},
          disabledSkillStages: [],
          disabledHookIds: [],
          templateOverrides: {},
          consistencyHardGateLocked: true,
          recipe: {
            schemaVersion: 1,
            id: "mcp-recipe-hist",
            name: "古风配方",
            genreProfileId: "historical",
            consistencyHardGateLocked: true,
          },
        })
      }
      const err: NodeJS.ErrnoException = new Error(`ENOENT: ${path}`)
      err.code = "ENOENT"
      throw err
    })

    const report = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: "大殿之上，百官齐聚。林越对着沈清歌喝道：“小歌，不得放肆！”",
        chapterNumber: 4,
      },
      deps,
    )
    expect(report.verdict).toBe("fail")
    expect(report.blockingGate).toBe("consistency")
    expect(report.genre).toBeTruthy()
    expect(report.issues.some((i) => i.priority === "P0" && i.message.includes("mcp-social-p0"))).toBe(true)
  })

  it("Issue #220-1/2/3/4: 机械门控集成 account-state、secrecy-locks 错键告警、运行时确定性护栏与权威 bodyStats", async () => {
    const accountStateJson = JSON.stringify({
      schemaVersion: 1,
      accounts: [
        {
          accountId: "silver:mc",
          name: "私银",
          balance: 10.5,
          transactions: [
            { chapter: 1, opening: 5.0, delta: 5.5, closing: 10.5 },
          ],
        },
      ],
      persistentSlots: [
        {
          slotGroupId: "core_slots",
          name: "四窍法印",
          capacity: 4,
          equipped: ["1★", "2", "5", "7"],
          knownPool: ["1★", "2", "3", "5", "7"],
          aliases: { "3": ["三号寒冰印"] },
        },
      ],
      cooldowns: [
        {
          skillId: "cd1",
          skillName: "太虚遁法",
          unit: "chapter",
          cooldownDuration: 3,
          remaining: 2,
          lastUsedChapter: 3,
          readyAtChapter: 6,
        },
      ],
      resourcePools: [
        {
          poolId: "qi_pool",
          name: "蓄灵铜池",
          current: 20,
          min: 0,
          skillCosts: { 太虚遁法: 50 },
        },
      ],
      updatedAt: "2026-12-31T00:00:00.000Z",
    })
    const badSecrecyJson = JSON.stringify({
      schemaVersion: 1,
      locks: [
        {
          secret_id: "typo-lock",
          unlock_chapter: 10,
          holders: ["林渊"],
          forbiddenWitnesses: ["苏清璃"],
          triggerLexemes: ["秘钥"],
        },
      ],
    })
    const deps = makeDeps(async (path) => {
      if (path.endsWith("/.novel/account-state.json")) return accountStateJson
      if (path.endsWith("/.novel/secrecy-locks.json")) return badSecrecyJson
      const err: NodeJS.ErrnoException = new Error(`ENOENT: ${path}`)
      err.code = "ENOENT"
      throw err
    })

    const draft = [
      "【大纲】本章强推冲突。",
      "林渊清点私银，今日花费 2.5 两，却见袋中还剩 9.0 两。",
      "他直接催动三号寒冰印，又强行施展太虚遁法脱身。",
      "长老拍案喝道：“本宗招徒的 KPI 必须复盘！”",
      "姓名：林渊",
      "境界：筑基",
      "灵力：20",
      "体魄：80",
      "悟性：90",
      "神识：100",
    ].join("\n")

    const report = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: draft, chapterNumber: 4, genre: "仙侠" },
      deps,
    )

    expect(report.verdict).toBe("fail")
    expect(report.blockingGate).toBe("consistency")
    const p0Messages = report.gates.consistency.issues.map((i) => i.message)
    const p1Messages = report.gates.anti_ai.issues.map((i) => i.message)

    // #220-1 account-state guards
    expect(p0Messages.some((m) => m.includes("balance_arithmetic_mismatch"))).toBe(true)
    expect(p0Messages.some((m) => m.includes("unequipped_slot_use"))).toBe(true)
    expect(p0Messages.some((m) => m.includes("cooldown_not_ready"))).toBe(true)
    expect(p0Messages.some((m) => m.includes("resource_pool_insufficient"))).toBe(true)

    // #220-2 secrecy-locks strict schema warnings surfaced (not silently dropped!)
    expect(p0Messages.some((m) => m.includes("MISSING_REQUIRED_FIELD") || m.includes("secret_id"))).toBe(true)
    expect(p0Messages.some((m) => m.includes("unlock_chapter"))).toBe(true)

    // #220-3 meta-instruction leak, attribute panel dump, and xianxia era preset pack
    expect(p0Messages.some((m) => m.includes("元指令泄漏"))).toBe(true)
    expect(p1Messages.some((m) => m.includes("属性面板倾倒"))).toBe(true)
    expect(p1Messages.some((m) => m.includes("KPI"))).toBe(true)

    // #220-4 unified authoritative bodyStats populated alongside legacy fields
    expect(report.bodyStats.pureHanziCount).toBeGreaterThan(40)
    expect(report.bodyStats.totalCharCount).toBe(report.bodyStats.nonWhitespaceChars)
    expect(report.bodyStats.rawCharCount).toBe(report.bodyStats.rawChars)
    expect(report.bodyStats.dialogueRatio).toBeGreaterThan(0)
    expect(report.bodyStats.meanSentenceLength).toBeGreaterThan(0)
    expect(report.bodyStats.paragraphLengthP95).toBeGreaterThan(0)
  })
})
