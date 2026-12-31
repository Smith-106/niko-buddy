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
})
