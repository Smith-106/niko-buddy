// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { BookStructureProfile, BookStyleProfile } from "../book-analysis/types"
import type { WritingStylePreset } from "../skills/writing-style-store"
import { evaluateStyleDimensions24 } from "../de-ai/style-dual-mode"
import {
  resolveBookAnalysisPromptEnrichments,
  resolveSceneBreakdownBlueprint,
} from "./deep-chapter-context-enrichments"
import type { DeepChapterGenerationInput } from "./deep-chapter-generation"
import type { ContextPack } from "../context/context-engine"

function makeStructureProfile(): BookStructureProfile {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    analyzedChapterRange: { start: 1, end: 10 },
    goldenThree: {
      firstConflictCharOffset: 420,
      protagonistDilemmaChapter: 1,
      goldfingerOrHookChapter: 2,
      firstPayoffChapter: 3,
      openingRetentionSummary: "前三章开篇立冲突并完成首轮爽点兑现",
      openingHooks: [{ chapterNumber: 1, hookType: "crisis_imminent", hookExcerpt: "夜半敲门声" }],
    },
    worldviewGoldfinger: {
      highConceptPitch: "高武悬疑世界",
      goldfingerCoreRule: "代价换信息",
      costOrCooldown: "每次推演消耗寿元",
      upgradeLoop: "破案得线索逐步升级",
      volumeArcPattern: "起承转合四段推进",
    },
    chapterBeats: [],
    hookCounts: {
      crisis_imminent: 1,
      info_gap_reveal: 0,
      faction_pressure: 0,
      emotional_break: 0,
      profit_reversal: 0,
      mystery_seed: 0,
      other: 0,
    },
    payoffCounts: {
      face_slap: 0,
      upgrade: 0,
      harvest: 0,
      reversal: 0,
      comedy: 0,
      angst: 0,
      mystery_reveal: 0,
      none: 0,
    },
    desensitizedTemplate: {
      schemaVersion: 1,
      generatedAt: 1,
      antiPlagiarismNotice: "仅学习商业结构节拍，严禁照搬原作人物地名设定。",
      openingBeatPattern: ["第1章抛核心困局与倒计时", "第3章兑现阶段性反杀"],
      chapterMicroBeatCycle: ["每章中段设阻滞，章末抛新变量"],
      volumeArcTemplate: "起承转合四段推进",
      hookDistributionGuide: "悬念钩子 60% + 冲突钩子 40%",
    },
    llmEnhanced: false,
  }
}

function makeTargetStylePreset(): WritingStylePreset {
  const calmLiteraryReference = [
    "暮色沿着青砖墙根缓缓爬上飞檐，冷风穿过老槐树干枯的枝杈，在空旷的庭院里拖出低沉而绵长的回响。",
    "石阶上的积水倒映着屋檐一角，远巷传来的更鼓声沉闷而缓慢，仿佛把整座旧城按进了深秋的雾气里。",
    "他合上账册，指腹在泛黄的纸页边缘停顿片刻，没有说话，只把油灯灯芯挑亮了几分。",
  ].join("\n\n")
  const dimensions24 = evaluateStyleDimensions24(calmLiteraryReference)
  const profile: BookStyleProfile = {
    schemaVersion: 1,
    generatedAt: 1,
    sampledChapterIds: ["c1"],
    narrativeDensity: "舒缓克制",
    descriptionWeight: "具象环境",
    emotionRendering: "动作克制",
    sentenceStyle: "中长句为主",
    rhetoricDensity: "低密度比喻",
    transitionStyle: "景物转场",
    narrativeVoice: "第三人称有限",
    dialogueStyle: "短对白少感叹",
    thematicHabits: "留白收束",
    constitution: "保持克制与长短句交错。",
    samples: [calmLiteraryReference],
    dimensions24,
  }
  return {
    id: "preset-1",
    name: "参考文风",
    sourceBook: "参考书",
    profile,
    createdAt: 1,
    updatedAt: 1,
  }
}

function makeFormalChapter(chNum: number, body: string, status = "final"): string {
  return `---\ntype: chapter\nchapter_number: ${chNum}\nchapter_status: ${status}\n---\n\n${body}`
}

describe("deep-chapter-context-enrichments (#196.4)", () => {
  it("同时注入脱敏结构模板块与 24 维风格自校准偏差微调块", async () => {
    const driftedBody = [
      "「快跑！」他大喊！",
      "「怎么可能？！」她尖叫！",
      "「完了！彻底完了！」",
      "「别废话！冲啊！杀啊！」",
      "「轰！炸了！」",
    ].join("\n")

    const block = await resolveBookAnalysisPromptEnrichments(
      { projectPath: "/proj", chapterNumber: 4 },
      {
        getEnabledWritingStyle: async () => makeTargetStylePreset(),
        loadBookLibrary: async () => ({
          version: 1,
          entries: [
            {
              bookId: "book-1",
              title: "参考书",
              sourcePath: "/src/ref.txt",
              contentHash: "h1",
              totalChapters: 20,
              totalWords: 100000,
              charactersCount: 5,
              skillsCount: 2,
              status: "completed",
              createdAt: 100,
              updatedAt: 100,
            },
          ],
        }),
        loadStructureProfile: async () => makeStructureProfile(),
        listDirectory: async (dir) =>
          dir.endsWith("/QM/chapters")
            ? [{ name: "chapter-003.md", path: "/proj/QM/chapters/chapter-003.md", is_dir: false }]
            : [],
        readFile: async () => makeFormalChapter(3, driftedBody),
      },
    )

    expect(block).toContain("【参考商业结构节拍模板（已脱敏，严禁借用任何原作设定）】")
    expect(block).toContain("第1章抛核心困局与倒计时")
    expect(block).toContain("【写后 24 维风格自校准 · 下章定向微调")
  })

  it("无拆书库且未启用文风或首章无历史定稿时静默返回空串（零污染）", async () => {
    const emptyBlock = await resolveBookAnalysisPromptEnrichments(
      { projectPath: "/proj", chapterNumber: 1 },
      {
        getEnabledWritingStyle: async () => null,
        loadBookLibrary: async () => ({ version: 1, entries: [] }),
        loadStructureProfile: vi.fn(async () => null),
        listDirectory: vi.fn(async () => []),
        readFile: vi.fn(async () => ""),
      },
    )
    expect(emptyBlock).toBe("")
  })

  it("严守 Draft-first：排除草稿与 >= currentChapterNumber 的章节，且底层读盘异常非阻断降级", async () => {
    const readFile = vi.fn(async (p: string) => {
      if (p.includes("chapter-004")) return makeFormalChapter(4, "「未来章不能进入校准！」")
      if (p.includes("draft")) return makeFormalChapter(2, "「草稿不能进入校准！」", "draft")
      return ""
    })
    const block = await resolveBookAnalysisPromptEnrichments(
      { projectPath: "/proj", chapterNumber: 4 },
      {
        getEnabledWritingStyle: async () => makeTargetStylePreset(),
        loadBookLibrary: async () => {
          throw new Error("disk error")
        },
        listDirectory: async (dir) =>
          dir.endsWith("/wiki/chapters")
            ? [
                { name: "chapter-004.md", path: "/proj/wiki/chapters/chapter-004.md", is_dir: false },
                { name: "chapter-002.draft.md", path: "/proj/wiki/chapters/chapter-002.draft.md", is_dir: false },
              ]
            : [],
        readFile,
      },
    )
    expect(block).toBe("")
    expect(readFile).not.toHaveBeenCalledWith("/proj/wiki/chapters/chapter-002.draft.md")
  })

  it("resolveSceneBreakdownBlueprint 优先显式 planBlueprint 并回退章节大纲/目标", async () => {
    const pack = {
      outline: "## 第2章 暗巷追踪\n主角夜探旧城。",
      chapterGoal: "追踪目标并夺回信物",
    } as ContextPack
    const explicit = await resolveSceneBreakdownBlueprint(
      { projectPath: "", chapterNumber: 2, userRequest: "写第2章", planBlueprint: "显式蓝图" } as DeepChapterGenerationInput,
      pack,
    )
    expect(explicit).toBe("显式蓝图")

    const fromOutline = await resolveSceneBreakdownBlueprint(
      { projectPath: "", chapterNumber: 2, userRequest: "写第2章" } as DeepChapterGenerationInput,
      pack,
    )
    expect(fromOutline).toContain("暗巷追踪")
  })

  it("SPEC-C-003 (#169 Slot 2): resolveBookAnalysisPromptEnrichments 将 workflowConfig.recipe 透传给 loadStyleProfileSidecar 并渲染风格侧车块", async () => {
    const { BUILTIN_RECIPE_BY_ID } = await import("../control-plane/pipeline-recipe")
    const literaryRecipe = BUILTIN_RECIPE_BY_ID.get("literary-character-study")!
    const loadStyleProfileSidecarSpy = vi.fn(async () => ({
      styleProfile: makeTargetStylePreset().profile,
      sourceBook: "book-literary",
      styleSidecarTier: "protected" as const,
    }))

    const block = await resolveBookAnalysisPromptEnrichments(
      {
        projectPath: "/proj",
        chapterNumber: 1,
        workflowConfig: {
          version: 1,
          updatedAt: "2026-12-30T00:00:00.000Z",
          workflowModeOverride: null,
          stageSettings: {},
          disabledSkillStages: [],
          disabledHookIds: [],
          templateOverrides: {},
          recipe: literaryRecipe,
          consistencyHardGateLocked: true,
        },
      },
      {
        getEnabledWritingStyle: async () => null,
        loadBookLibrary: async () => ({
          version: 1,
          entries: [
            {
              bookId: "book-literary",
              title: "文学样本",
              sourcePath: "/src/lit.txt",
              contentHash: "h-lit",
              totalChapters: 12,
              totalWords: 80000,
              charactersCount: 4,
              skillsCount: 1,
              status: "completed",
              createdAt: 100,
              updatedAt: 200,
            },
          ],
        }),
        loadStructureProfile: async () => null,
        loadStyleProfileSidecar: loadStyleProfileSidecarSpy,
      },
    )

    expect(loadStyleProfileSidecarSpy).toHaveBeenCalledWith(
      expect.stringContaining("book-literary"),
      { pipelineRecipe: literaryRecipe },
    )
    expect(block).toContain("# 风格画像辅助 (P14 sidecar)")
    expect(block).toContain("保持克制与长短句交错")
  })
})
