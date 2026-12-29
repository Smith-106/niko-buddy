// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockFiles = new Map<string, string>()
const mockReadErrors = new Map<string, Error>()

vi.mock("@/commands/fs", () => ({
  createDirectory: vi.fn(async () => undefined),
  readFile: vi.fn(async (filePath: string) => {
    const err = mockReadErrors.get(filePath)
    if (err) throw err
    const hit = mockFiles.get(filePath)
    if (hit === undefined) {
      const notFound = new Error(`ENOENT: no such file or directory, open '${filePath}'`)
      throw notFound
    }
    return hit
  }),
  writeFileAtomic: vi.fn(async (filePath: string, content: string) => {
    mockFiles.set(filePath, content)
  }),
}))

import {
  EDITORIAL_ANNOTATIONS_FILE,
  MAX_EDITORIAL_PATCH_EDITS,
  analyzeTtsReadability,
  compileEditorialPatchPlan,
  listEditorialAnnotations,
  loadEditorialAnnotations,
  resolveEditorialAnnotation,
  saveEditorialAnnotations,
  upsertEditorialAnnotation,
} from "./editorial-annotations"

const PROJECT = "/tmp/niko-editorial-test"
const STORE_PATH = `${PROJECT}/${EDITORIAL_ANNOTATIONS_FILE}`

describe("editorial-annotations store & draft.patch compiler", () => {
  beforeEach(() => {
    mockFiles.clear()
    mockReadErrors.clear()
  })

  it("缺失文件时返回空存储，损坏 JSON 与权限错误均 fail-closed 抛错", async () => {
    const empty = await loadEditorialAnnotations(PROJECT)
    expect(empty.schemaVersion).toBe(1)
    expect(empty.annotations).toEqual([])

    mockFiles.set(STORE_PATH, "{corrupt json")
    await expect(loadEditorialAnnotations(PROJECT)).rejects.toThrow(/Corrupt/)

    mockFiles.delete(STORE_PATH)
    mockReadErrors.set(STORE_PATH, new Error("EACCES: permission denied"))
    await expect(loadEditorialAnnotations(PROJECT)).rejects.toThrow(/Failed to read/)
  })

  it("支持新增、更新（保留 createdAt）、按条件筛选与状态流转", async () => {
    const first = await upsertEditorialAnnotation(PROJECT, {
      id: "ann-1",
      chapterNumber: 12,
      lineStart: 8,
      lineEnd: 8,
      quote: "裴玄度沉默片刻，转身离去。",
      category: "logic",
      severity: "p0",
      comment: "此处裴玄度降智，改为冷酷逼宫",
      suggestedReplacement: "裴玄度指节扣案，冷声道：「今日不签押，谁也别出此门。」",
    })
    expect(first.status).toBe("open")

    await upsertEditorialAnnotation(PROJECT, {
      id: "ann-2",
      chapterNumber: 12,
      lineStart: 20,
      lineEnd: 21,
      quote: "窗外雨声渐密。",
      category: "pacing",
      severity: "p2",
      comment: "可顺手点出更鼓声压节奏",
    })

    await upsertEditorialAnnotation(PROJECT, {
      id: "ann-3",
      chapterNumber: 13,
      lineStart: 3,
      lineEnd: 3,
      quote: "案卷已经封存。",
      category: "continuity",
      severity: "p1",
      comment: "第 12 章末尾尚未落印",
    })

    const updated = await upsertEditorialAnnotation(PROJECT, {
      id: "ann-1",
      chapterNumber: 12,
      lineStart: 8,
      lineEnd: 8,
      quote: "裴玄度沉默片刻，转身离去。",
      category: "tone",
      severity: "p0",
      comment: "强化冷酷逼宫压迫感",
      suggestedReplacement: "裴玄度指节扣案，冷声道：「今日不签押，谁也别出此门。」",
    })
    expect(updated.createdAt).toBe(first.createdAt)
    expect(updated.category).toBe("tone")

    const ch12 = await listEditorialAnnotations(PROJECT, { chapterNumber: 12 })
    expect(ch12.map((a) => a.id)).toEqual(["ann-1", "ann-2"])

    const resolved = await resolveEditorialAnnotation(PROJECT, "ann-2", "resolved")
    expect(resolved.status).toBe("resolved")

    const openOnly = await listEditorialAnnotations(PROJECT, { chapterNumber: 12, status: "open" })
    expect(openOnly.map((a) => a.id)).toEqual(["ann-1"])

    const p1Only = await listEditorialAnnotations(PROJECT, { severity: "p1" })
    expect(p1Only.map((a) => a.id)).toEqual(["ann-3"])
  })

  it("compileEditorialPatchPlan 仅对唯一命中原文生成 draft.patch 严格 { find, replace } 编辑项，并 fail-closed 拦截 0 命中/重复歧义/重叠", async () => {
    const draftContent = [
      "第十二章 暗潮",
      "",
      "裴玄度沉默片刻，转身离去。",
      "堂下众人面面相觑。",
      "堂下众人面面相觑。",
      "雨落青阶，冷意透骨。",
    ].join("\n")

    await saveEditorialAnnotations(PROJECT, {
      schemaVersion: 1,
      updatedAt: "2026-12-29T00:00:00.000Z",
      annotations: [
        {
          id: "ann-unique",
          chapterNumber: 12,
          lineStart: 3,
          lineEnd: 3,
          quote: "裴玄度沉默片刻，转身离去。",
          category: "logic",
          severity: "p0",
          comment: "改冷酷逼宫",
          suggestedReplacement: "裴玄度按剑缓步上前，逼视阶下。",
          status: "open",
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
        {
          id: "ann-dup",
          chapterNumber: 12,
          lineStart: 4,
          lineEnd: 4,
          quote: "堂下众人面面相觑。",
          category: "wording",
          severity: "p1",
          comment: "出现两次有歧义",
          suggestedReplacement: "满堂官吏皆屏息垂首。",
          status: "open",
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
        {
          id: "ann-missing",
          chapterNumber: 12,
          lineStart: 6,
          lineEnd: 6,
          quote: "完全不存在的一句正文",
          category: "wording",
          severity: "p1",
          comment: "过时批注",
          suggestedReplacement: "替换内容",
          status: "open",
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
        {
          id: "ann-guidance",
          chapterNumber: 12,
          lineStart: 6,
          lineEnd: 6,
          quote: "雨落青阶，冷意透骨。",
          category: "pacing",
          severity: "p2",
          comment: "结尾补一笔铜漏滴水声",
          status: "open",
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      ],
    })

    const sha = "a".repeat(64)
    const fullPlan = await compileEditorialPatchPlan(PROJECT, {
      chapterNumber: 12,
      draftContent,
      draftSha256: sha,
    })
    expect(fullPlan.expectedSha256).toBe(sha)
    expect(fullPlan.edits).toEqual([
      {
        find: "裴玄度沉默片刻，转身离去。",
        replace: "裴玄度按剑缓步上前，逼视阶下。",
      },
    ])
    expect(fullPlan.editOrigins).toEqual([
      {
        annotationId: "ann-unique",
        lineStart: 3,
        lineEnd: 3,
        severity: "p0",
      },
    ])
    expect(fullPlan.manualGuidance).toHaveLength(1)
    expect(fullPlan.manualGuidance[0]?.annotationId).toBe("ann-guidance")
    expect(fullPlan.unmatchedAnnotations).toEqual(["ann-dup", "ann-missing"])
    expect(fullPlan.readyForDraftPatch).toBe(false)

    const cleanSubset = await compileEditorialPatchPlan(PROJECT, {
      chapterNumber: 12,
      draftContent,
      draftSha256: sha,
      annotationIds: ["ann-unique"],
      includeUnreplacedAsGuidance: false,
    })
    expect(cleanSubset.readyForDraftPatch).toBe(true)
    expect(cleanSubset.unmatchedAnnotations).toEqual([])
    expect(cleanSubset.edits).toEqual([
      {
        find: "裴玄度沉默片刻，转身离去。",
        replace: "裴玄度按剑缓步上前，逼视阶下。",
      },
    ])
    expect(cleanSubset.editOrigins).toHaveLength(1)
  })

  it("Issue #151: compileEditorialPatchPlan 校验 25 条编辑上限并归一 Windows CRLF 多行划词", async () => {
    // 1) CRLF 多行草稿 + LF 划词 quote 能够准确命中并输出与原草稿一致的 find 切片
    const crlfDraft = "第十二章 暗潮\r\n\r\n裴玄度沉默片刻。\r\n窗外暴雨倾盆。\r\n结尾收束。"
    await saveEditorialAnnotations(PROJECT, {
      schemaVersion: 1,
      updatedAt: "2026-12-29T00:00:00.000Z",
      annotations: [
        {
          id: "ann-crlf",
          chapterNumber: 12,
          lineStart: 3,
          lineEnd: 4,
          quote: "裴玄度沉默片刻。\n窗外暴雨倾盆。",
          category: "pacing",
          severity: "p1",
          comment: "合并两行动作增强节奏",
          suggestedReplacement: "裴玄度按剑而立。\n雷声滚过檐角。",
          status: "open",
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      ],
    })

    const crlfPlan = await compileEditorialPatchPlan(PROJECT, {
      chapterNumber: 12,
      draftContent: crlfDraft,
      draftSha256: "b".repeat(64),
    })
    expect(crlfPlan.readyForDraftPatch).toBe(true)
    expect(crlfPlan.unmatchedAnnotations).toEqual([])
    expect(crlfPlan.edits).toHaveLength(1)
    expect(crlfDraft.includes(crlfPlan.edits[0]!.find)).toBe(true)
    expect(crlfPlan.edits[0]!.find).toBe("裴玄度沉默片刻。\r\n窗外暴雨倾盆。")
    expect(crlfPlan.edits[0]!.replace).toBe("裴玄度按剑而立。\r\n雷声滚过檐角。")

    // 2) 超过 MAX_EDITORIAL_PATCH_EDITS (25) 时 readyForDraftPatch 必须为 false；恰好 25 条时为 true
    const lines26 = Array.from({ length: MAX_EDITORIAL_PATCH_EDITS + 1 }, (_, i) => `唯一句段_${i + 1}_原文。`)
    await saveEditorialAnnotations(PROJECT, {
      schemaVersion: 1,
      updatedAt: "2026-12-29T00:00:00.000Z",
      annotations: lines26.map((line, i) => ({
        id: `ann-lim-${i + 1}`,
        chapterNumber: 13,
        lineStart: i + 1,
        lineEnd: i + 1,
        quote: line,
        category: "wording" as const,
        severity: "p2" as const,
        comment: `修改 #${i + 1}`,
        suggestedReplacement: `唯一句段_${i + 1}_新版。`,
        status: "open" as const,
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
      })),
    })

    const overLimit = await compileEditorialPatchPlan(PROJECT, {
      chapterNumber: 13,
      draftContent: lines26.join("\n"),
      draftSha256: "c".repeat(64),
    })
    expect(overLimit.edits).toHaveLength(MAX_EDITORIAL_PATCH_EDITS + 1)
    expect(overLimit.unmatchedAnnotations).toEqual([])
    expect(overLimit.readyForDraftPatch).toBe(false)

    const atLimit = await compileEditorialPatchPlan(PROJECT, {
      chapterNumber: 13,
      draftContent: lines26.join("\n"),
      draftSha256: "c".repeat(64),
      annotationIds: lines26.slice(0, MAX_EDITORIAL_PATCH_EDITS).map((_, i) => `ann-lim-${i + 1}`),
    })
    expect(atLimit.edits).toHaveLength(MAX_EDITORIAL_PATCH_EDITS)
    expect(atLimit.readyForDraftPatch).toBe(true)
  })
})

describe("analyzeTtsReadability", () => {
  it("顺滑正文高分通过且不误报", () => {
    const clean = [
      "---",
      "chapter: 12",
      "title: 听雨",
      "---",
      "檐外细雨敲打青瓦，烛火微微一晃。",
      "周守业合上账册，指腹在朱砂印泥上停了半息。",
    ].join("\n")

    const report = analyzeTtsReadability(clean)
    expect(report.passed).toBe(true)
    expect(report.score).toBe(100)
    expect(report.issues).toEqual([])
    expect(report.estimatedReadSeconds).toBeGreaterThan(0)
  })

  it("检出拗口绕口令、连续结巴叠词、超 45 字断气长句与同音错字并保留准确行号", () => {
    const noisy = [
      "---",
      "chapter: 12",
      "---",
      "他口中念着四是四十是十，神情愈发古怪。",
      "忽然忽然之间，门外的脚步声的的停住了。",
      "这是一句完全没有标点停顿且故意写得非常非常长直到让人一口气根本念不完非得喘气不可的超长中文测试分句用来验证听书换气预警功能。",
      "他以经不在犹豫，因该立刻动身。",
    ].join("\n")

    const report = analyzeTtsReadability(noisy)
    expect(report.passed).toBe(false)
    expect(report.issueCounts.tongue_twister).toBeGreaterThanOrEqual(1)
    expect(report.issueCounts.stutter_repeat).toBeGreaterThanOrEqual(2)
    expect(report.issueCounts.long_breath_clause).toBeGreaterThanOrEqual(1)
    expect(report.issueCounts.homophone_confusion).toBeGreaterThanOrEqual(3)

    const homophoneLines = report.issues
      .filter((item) => item.kind === "homophone_confusion")
      .map((item) => item.lineNumber)
    expect(homophoneLines).toEqual([7, 7, 7])
  })
})
