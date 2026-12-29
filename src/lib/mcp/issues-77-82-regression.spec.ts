// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issues #77-#82 实机长篇验收回归测试：
 * - #77：encounter-matrix.json O(K) 紧凑落盘（与遗留 v1 双向兼容、truthStoreHash 零漂移）+ status.json 滚动裁剪
 * - #78：context.prepare_write 接受 povCharacter 透传 + buildChapterPlan 最近前序已提交快照 POV 自动回退
 * - #79：启用风格预设仅含 profile.samples 时仍能挂载双态锚点 + readOutlineContent / readChapterOutlineContent 排除 chapters/ 正式正文
 * - #80：ChapterSnapshot.particleUpdates 结构化入账 particle-ledger.json + 疤痕/肢体折断/冰裂/副符正则校准（且保 #62 零误报）
 * - #81：audit.list_chase_debts / audit.resolve_chase_debt 核销闭环 + 孤儿暂存快照自动/按需清扫 + review.memory_lint 模态字段降噪
 * - #82：Track B 护栏文案 thril -> thrill 拼写修正
 */

import { beforeEach, describe, expect, it, vi } from "vitest"

const memFiles = new Map<string, string>()
const memDirs = new Set<string>()
const mockSearchResults = vi.hoisted(() => ({
  items: [] as Array<{ path: string; title?: string; snippet?: string; score?: number }>,
}))

vi.mock("@/commands/fs", () => ({
  createDirectory: vi.fn(async (dir: string) => {
    memDirs.add(dir.replace(/\\/g, "/"))
  }),
  fileExists: vi.fn(async (p: string) => memFiles.has(p.replace(/\\/g, "/"))),
  readFile: vi.fn(async (p: string) => {
    const key = p.replace(/\\/g, "/")
    const val = memFiles.get(key)
    if (val === undefined) {
      const err = new Error(`ENOENT: no such file ${key}`)
      ;(err as NodeJS.ErrnoException).code = "ENOENT"
      throw err
    }
    return val
  }),
  writeFile: vi.fn(async (p: string, content: string) => {
    memFiles.set(p.replace(/\\/g, "/"), content)
  }),
  writeFileAtomic: vi.fn(async (p: string, content: string) => {
    memFiles.set(p.replace(/\\/g, "/"), content)
  }),
  writeFilesAtomic: vi.fn(async (entries: Array<[string, string]>) => {
    for (const [p, content] of entries) {
      memFiles.set(p.replace(/\\/g, "/"), content)
    }
  }),
  readFileAsBase64: vi.fn(async () => ""),
  deleteFile: vi.fn(async (p: string) => {
    const key = p.replace(/\\/g, "/")
    if (!memFiles.delete(key)) {
      const err = new Error(`ENOENT: no such file ${key}`)
      ;(err as NodeJS.ErrnoException).code = "ENOENT"
      throw err
    }
  }),
  listDirectory: vi.fn(async (dir: string) => {
    const prefix = `${dir.replace(/\\/g, "/").replace(/\/+$/, "")}/`
    const out: Array<{ name: string; path: string; is_dir: boolean }> = []
    for (const key of memFiles.keys()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (rest.includes("/")) continue
      out.push({ name: rest, path: key, is_dir: false })
    }
    return out
  }),
}))

vi.mock("@/lib/search", () => ({
  searchWiki: vi.fn(async () => mockSearchResults.items),
}))

import {
  appendMeetingEdge,
  createEmptyEncounterMatrixStore,
  decodeEncounterMatrixCompact,
  encodeEncounterMatrixCompact,
  foldMeetingEdges,
  loadEncounterMatrix,
  saveEncounterMatrix,
} from "@/lib/novel/character/encounter-matrix"
import { truthStoreHash } from "@/lib/novel/projection-store"
import { normalizeChapterSnapshot } from "@/lib/novel/chapter/chapter-snapshot-normalize"
import type { ChapterSnapshot } from "@/lib/novel/chapter"
import { foldParticleEntries } from "@/lib/novel/memory/particle-ledger"
import { buildChapterPlan } from "@/lib/novel/planning/aggregate"
import { normalizePrepareWriteContextParams } from "./context-inspection-prepare-params"
import { resolveEnabledStyleDualModeExemplars, setEnabledWritingStyle, upsertWritingStylePreset } from "@/lib/novel/skills/writing-style-store"
import { isChapterFilePath, isFinalChapterContent } from "@/lib/novel/context/context-engine-outline-helpers"
import { readChapterOutlineContent, readOutlineContent } from "@/lib/novel/context/context-engine-outline"
import { buildTrackBMultiObjectiveConstraint } from "@/lib/novel/kernel/track-b-multi-objective"
import { pruneOrphanStagedSnapshots, runSnapshotStageCandidate } from "./snapshot-staging-tool"
import { runAuditListChaseDebts, runAuditResolveChaseDebt, runDraftArchive } from "./governance-tools"
import {
  loadNovelSessionStatus,
  markExternalDraftAcceptedInStatus,
  saveNovelSessionStatus,
  type NovelSessionStatus,
} from "@/lib/novel/control-plane"
import { createReviewImpactStudioTool } from "@/lib/novel/control-plane/main-control-steward-review"

const PROJECT = "C:/test-novel-issues-77-82"

function makeBaseStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  const now = "2026-12-28T00:00:00.000Z"
  return {
    schema_version: "1",
    session_id: "sess-77-82",
    source: "deep_chapter_generation",
    created_at: now,
    updated_at: now,
    status: "completed",
    active_step_index: 4,
    current_task: {
      task_id: "task-63",
      conversation_id: "conv-63",
      user_request: "写第63章",
      chapter_number: 63,
      checkpoint_stage: "completed",
      status: "completed",
    },
    draft: {
      draft_id: "draft-63",
      file_path: `${PROJECT}/.qm-drafts/draft-63.md`,
      draft_status: "accepted",
      checkpoint_stage: "after_review",
      updated_at: now,
    },
    decision_gates: {
      consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      overall: "pass",
    },
    evidence_refs: [],
    ...overrides,
  }
}

beforeEach(() => {
  memFiles.clear()
  memDirs.clear()
  mockSearchResults.items = []
})

describe("Issues #77-#82 regressions", () => {
  it("#77: encounter-matrix compact v2 shrinks O(K^3) bloat >90% with lossless decode and zero hash drift", async () => {
    const characters = Array.from({ length: 14 }, (_, i) => `角色${i + 1}`)
    let matrix = createEmptyEncounterMatrixStore()
    for (let ch = 1; ch <= 15; ch += 1) {
      const snap = normalizeChapterSnapshot({ chapterNumber: ch, characters, summary: `第${ch}章` })!
      for (const edge of foldMeetingEdges(snap)) {
        matrix = appendMeetingEdge(matrix, edge)
      }
    }
    const legacyPrettyBytes = JSON.stringify(matrix, null, 2).length
    const hashBefore = await truthStoreHash(matrix)

    await saveEncounterMatrix(PROJECT, matrix)
    const rawOnDisk = memFiles.get(`${PROJECT}/.novel/characters-store.json`)!
    expect(rawOnDisk.length).toBeLessThan(legacyPrettyBytes * 0.05)

    const loaded = await loadEncounterMatrix(PROJECT)
    expect(loaded.edges).toHaveLength(matrix.edges.length)
    expect(await truthStoreHash(loaded)).toBe(hashBefore)

    // 向后兼容遗留 v1 `{ edges }` 格式与自定义 context 边混合
    const mixed = appendMeetingEdge(matrix, {
      a: "周守业",
      b: "苏砚秋",
      chapter: 99,
      context: "司契院夜谈",
      witnessedBy: ["赵铁砧"],
    })
    const encoded = encodeEncounterMatrixCompact(mixed)
    const decoded = decodeEncounterMatrixCompact(encoded)
    expect(await truthStoreHash(decoded)).toBe(await truthStoreHash(mixed))
    const legacyDecoded = decodeEncounterMatrixCompact({
      edges: [{ a: "甲", b: "乙", chapter: 1, context: "", witnessedBy: [] }],
      lastUpdated: "2026-01-01T00:00:00Z",
    })
    expect(legacyDecoded.edges).toHaveLength(1)
  })

  it("#77: markExternalDraftAcceptedInStatus bounds historical accepted draft states and review history", async () => {
    const states: NonNullable<NovelSessionStatus["external_draft_states"]> = {}
    const history: NonNullable<NovelSessionStatus["external_draft_review_history"]> = {}
    for (let i = 1; i <= 40; i += 1) {
      const ts = `2026-12-${String(Math.min(28, 1 + Math.floor(i / 2))).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00.000Z`
      states[`draft-${i}`] = {
        draft_id: `draft-${i}`,
        file_path: `${PROJECT}/.qm-drafts/draft-${i}.md`,
        chapter_number: i,
        target_key: `chapter:${i}`,
        draft_status: "accepted",
        decision_gates: makeBaseStatus().decision_gates,
        updated_at: ts,
        accepted_at: ts,
      }
      history[`chapter:${i}`] = [
        { round: 1, qualityVerdict: "pass", p0Passed: true, updatedAt: ts },
      ]
    }
    // 活跃未转正草稿必须始终保留
    states["draft-pending-99"] = {
      draft_id: "draft-pending-99",
      file_path: `${PROJECT}/.qm-drafts/draft-pending-99.md`,
      chapter_number: 99,
      target_key: "chapter:99",
      draft_status: "pending",
      decision_gates: makeBaseStatus().decision_gates,
      updated_at: "2026-12-01T00:00:00.000Z",
    }
    history["chapter:99"] = [{ round: 1, qualityVerdict: "warning", p0Passed: false, updatedAt: "2026-12-01T00:00:00.000Z" }]

    await saveNovelSessionStatus(
      PROJECT,
      makeBaseStatus({ external_draft_states: states, external_draft_review_history: history }),
    )
    const updated = await markExternalDraftAcceptedInStatus({
      projectPath: PROJECT,
      draftId: "draft-41",
      chapterNumber: 41,
      chapterName: "第41章",
      formalChapterPath: `${PROJECT}/QM/chapters/chapter-041.md`,
      nowIso: "2026-12-28T23:59:00.000Z",
    })
    expect(updated).not.toBeNull()
    expect(updated!.external_draft_states?.["draft-pending-99"]).toBeDefined()
    expect(updated!.external_draft_states?.["draft-41"]?.draft_status).toBe("accepted")
    expect(Object.keys(updated!.external_draft_states ?? {}).length).toBeLessThanOrEqual(31)
    expect(updated!.external_draft_review_history?.["chapter:99"]).toBeDefined()
    expect(Object.keys(updated!.external_draft_review_history ?? {}).length).toBeLessThanOrEqual(21)
  })

  it("#78: context.prepare_write accepts povCharacter and buildChapterPlan falls back to latest prior snapshot POV", async () => {
    const parsed = normalizePrepareWriteContextParams({
      targetChapter: 58,
      povCharacter: "  周守业  ",
    })
    expect(parsed.povCharacter).toBe("周守业")
    expect(() => normalizePrepareWriteContextParams({ povCharacter: "   " })).toThrow(/povCharacter/)

    const snap57: ChapterSnapshot = normalizeChapterSnapshot({
      chapterNumber: 57,
      summary: "第57章摘要",
      povCharacter: "周守业",
      characters: ["周守业", "苏砚秋"],
    })!
    memFiles.set(`${PROJECT}/.novel/snapshots/057.snapshot.json`, JSON.stringify(snap57))
    memFiles.set(
      `${PROJECT}/.novel/cognition-state.json`,
      JSON.stringify({ characters: [], facts: [], lastUpdated: "" }),
    )
    memFiles.set(
      `${PROJECT}/.novel/encounter-matrix.json`,
      JSON.stringify(encodeEncounterMatrixCompact(createEmptyEncounterMatrixStore())),
    )
    memFiles.set(
      `${PROJECT}/.novel/particle-ledger.json`,
      JSON.stringify({ entries: [], lastUpdated: "" }),
    )

    // 未显式传 povCharacter 时，第 58 章自动回退到第 57 章快照的 povCharacter（周守业）
    const planFallback = await buildChapterPlan(PROJECT, 58)
    expect(planFallback.povCharacter).toBe("周守业")
    expect(planFallback.cognition?.status).toBe("ok")
    expect(planFallback.encounter?.status).toBe("ok")
    expect(planFallback.particles?.status).toBe("ok")

    // 显式传 povCharacter 优先覆盖前序快照
    const planExplicit = await buildChapterPlan(PROJECT, 58, { povCharacter: "苏砚秋" })
    expect(planExplicit.povCharacter).toBe("苏砚秋")
  })

  it("#79: enabled writing style with profile.samples yields exemplars and outline readers exclude chapter prose", async () => {
    const preset = await upsertWritingStylePreset(PROJECT, {
      name: "商战修仙白描风",
      sourceBook: "实测样书",
      profile: {
        schemaVersion: 1,
        generatedAt: 1700000000000,
        sampledChapterIds: ["ch-1"],
        narrativeDensity: "紧凑推进",
        descriptionWeight: "器物白描",
        emotionRendering: "动作克制",
        sentenceStyle: "短句压迫",
        rhetoricDensity: "低比喻重实感",
        transitionStyle: "硬切转场",
        narrativeVoice: "第三人称限知",
        dialogueStyle: "留白博弈",
        thematicHabits: "账本留痕",
        constitution: "先落动作，禁旁白说教",
        samples: [
          "「没盖红印，就不算违律。」周守业把茶盏往案沿推了半寸。",
          "冷雾漫过青石阶，白玉律尺压在旧档封皮上，灯芯啪地轻爆了一声。",
        ],
      },
    })
    await setEnabledWritingStyle(PROJECT, preset.id)
    const exemplars = await resolveEnabledStyleDualModeExemplars(PROJECT)
    expect(exemplars).toHaveLength(2)
    expect(exemplars[0]!.note).toContain("只学句法节拍禁抄人名设定")

    // 大纲路径与正式正文隔离校验
    expect(isChapterFilePath(`${PROJECT}/QM/chapters/chapter-010.md`)).toBe(true)
    expect(isChapterFilePath(`${PROJECT}/wiki/chapters/chapter-010.md`)).toBe(true)
    expect(isChapterFilePath(`${PROJECT}/wiki/outlines/main-outline.md`)).toBe(false)

    const ch10Prose = "---\ntype: chapter\nchapter_number: 10\nchapter_status: final\n---\n这是第10章完整正文"
    const mainOutline = "---\ntype: outline\n---\n# 全书主大纲\n第一卷 青铓旧账"
    expect(isFinalChapterContent(ch10Prose)).toBe(true)
    expect(isFinalChapterContent(mainOutline)).toBe(false)

    memFiles.set(`${PROJECT}/QM/chapters/chapter-010.md`, ch10Prose)
    memFiles.set(`${PROJECT}/wiki/outlines/main-outline.md`, mainOutline)
    mockSearchResults.items = [
      { path: `${PROJECT}/QM/chapters/chapter-010.md`, title: "第10章" },
    ]

    const outlineText = await readOutlineContent(PROJECT)
    expect(outlineText).toContain("全书主大纲")
    expect(outlineText).not.toContain("第10章完整正文")

    const chapterOutlineText = await readChapterOutlineContent(PROJECT, 10)
    expect(chapterOutlineText).not.toContain("第10章完整正文")
  })

  it("#80: particleUpdates folds cleanly into particle-ledger and calibrated heuristics preserve #62 zero false positives", () => {
    const snap = normalizeChapterSnapshot({
      chapterNumber: 35,
      summary: "第35章冲突",
      particleUpdates: [
        { entity: "赵铁砧", kind: "scar", partOrAspect: "右臂", status: "玄铜化", reversible: false, note: "镇山炉反噬" },
        { entity: "苏砚秋", kind: "artifact", partOrAspect: "白玉律尺尺脊", status: "冰裂", reversible: false },
        { entity: "周守业", kind: "money", partOrAspect: "碎银", status: "余二两四钱", delta: -6 },
      ],
      characterStateChanges: [
        "林清羽：眉心留下寒蜡疤痕",
        "徐青：左腕折断",
        "晏无瑕：心口种下镇山副符",
        // Issue #62 非伤病复合词必须保持零误报
        "周守业：按血指印立血契，决断果断，账本断流出现裂纹",
      ],
    })!

    expect(snap.particleUpdates).toHaveLength(3)
    const entries = foldParticleEntries(snap)
    expect(entries.some((e) => e.character === "赵铁砧" && e.kind === "injury" && e.name === "右臂" && e.note.includes("[irreversible]"))).toBe(true)
    expect(entries.some((e) => e.character === "苏砚秋" && e.kind === "technique" && e.name === "白玉律尺尺脊")).toBe(true)
    expect(entries.some((e) => e.character === "周守业" && e.kind === "money" && e.delta === -6)).toBe(true)
    expect(entries.some((e) => e.character === "林清羽" && e.kind === "injury")).toBe(true)
    expect(entries.some((e) => e.character === "徐青" && e.kind === "injury")).toBe(true)
    expect(entries.some((e) => e.character === "晏无瑕" && e.kind === "technique")).toBe(true)
    // 周守业的「血指印/决断/断流/裂纹」行绝不可误判为 injury
    expect(entries.some((e) => e.character === "周守业" && e.kind === "injury")).toBe(false)
  })

  it("#81: chase_debt list/resolve, orphan staged snapshot cleanup, and memory_lint modality noise reduction", async () => {
    // 1. chase_debt list & resolve
    await saveNovelSessionStatus(
      PROJECT,
      makeBaseStatus({
        chase_debt: {
          debts: [
            {
              id: "debt_ch31_hook",
              debt_type: "hook_strength",
              original_amount: 1,
              current_amount: 1.5,
              interest_rate: 0.1,
              source_chapter: 31,
              due_chapter: 35,
              status: "overdue",
            },
            {
              id: "debt_ch62_hook",
              debt_type: "hook_strength",
              original_amount: 1,
              current_amount: 1,
              interest_rate: 0.1,
              source_chapter: 62,
              due_chapter: 66,
              status: "active",
            },
          ],
          debt_events: [],
          updated_at: "2026-12-28T00:00:00.000Z",
        },
      }),
    )

    const listed = await runAuditListChaseDebts(PROJECT, { status: "overdue", currentChapter: 63 })
    expect(listed.ok).toBe(true)
    expect(listed.filteredCount).toBe(1)
    expect((listed.counts as Record<string, number>).overdue).toBe(1)

    const resolved = await runAuditResolveChaseDebt(PROJECT, {
      debtId: "debt_ch31_hook",
      resolution: "paid",
      reason: "第 36 章已正面兑现钩子",
      chapter: 63,
    })
    expect(resolved.ok).toBe(true)
    expect(resolved.remainingOverdueCount).toBe(0)
    const afterStatus = await loadNovelSessionStatus(PROJECT)
    const targetDebt = afterStatus!.chase_debt!.debts.find((d) => d.id === "debt_ch31_hook")!
    expect(targetDebt.status).toBe("paid")
    expect(targetDebt.current_amount).toBe(0)
    const debtEvents = afterStatus!.chase_debt!.debt_events
    expect(debtEvents[debtEvents.length - 1]?.note).toBe("第 36 章已正面兑现钩子")

    // 2. 孤儿暂存快照清理（仅清理已正式入库章号，保留未入库暂存）
    await runSnapshotStageCandidate(PROJECT, { chapterNumber: 4, snapshot: { summary: "第4章暂存" } })
    await runSnapshotStageCandidate(PROJECT, { chapterNumber: 64, snapshot: { summary: "第64章未提交暂存" } })
    memFiles.set(
      `${PROJECT}/.novel/snapshots/004.snapshot.json`,
      JSON.stringify(normalizeChapterSnapshot({ chapterNumber: 4, summary: "第4章正式", povCharacter: "周守业", revision: 1 })),
    )
    const pruned = await pruneOrphanStagedSnapshots(PROJECT)
    expect(pruned.cleanedChapters).toEqual([4])
    expect(pruned.remainingStagedChapters).toEqual([64])
    expect(memFiles.has(`${PROJECT}/.novel/staging/snapshots/ch-4.json`)).toBe(false)
    expect(memFiles.has(`${PROJECT}/.novel/staging/snapshots/ch-64.json`)).toBe(true)

    // draft.archive(cleanupOrphanStagedSnapshots: true) 按需清理同样可用
    await runSnapshotStageCandidate(PROJECT, { chapterNumber: 4, snapshot: { summary: "再次残留" } })
    const archiveRes = await runDraftArchive(PROJECT, { cleanupOrphanStagedSnapshots: true })
    expect(archiveRes.ok).toBe(true)
    expect((archiveRes.orphanStagedCleanup as { cleanedChapters: number[] }).cleanedChapters).toEqual([4])

    // 3. review.memory_lint 仅缺可选模态三元组 beliefFacts/hypothesisFacts 时不再污染 snapshotAdvisories
    const lintTool = createReviewImpactStudioTool(PROJECT)
    const lintJson = JSON.parse(await lintTool.execute({ action: "inspect_memory_lint" })) as Record<string, unknown>
    expect(lintJson.snapshotAdvisoryCount).toBe(0)
    expect(lintJson.snapshotOptionalModalityOmittedCount).toBe(1)
  })

  it("#82: Track B multi-objective constraint spells thrill correctly with zero thril typos", () => {
    const text = buildTrackBMultiObjectiveConstraint()
    expect(text).toContain("不得为抬 thrill 而牺牲")
    expect(text).toContain("放弃廉价 thrill 堆料")
    expect(text).not.toMatch(/\bthril\b/)
  })
})
