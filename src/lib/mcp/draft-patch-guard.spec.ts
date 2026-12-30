// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { CanonicalTermsStore } from "@/lib/novel/planning"
import { evaluateDraftPatchGuard } from "./draft-patch-guard"
import { runDraftPatch, type DraftPatchDeps } from "./draft-patch-tool"

function makeDraft(content: string, overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_f2_1",
    chapterName: "第12章 暗潮",
    content,
    createdAt: 1000,
    status: "draft",
    revisionRound: 2,
    ...overrides,
  }
}

function makeDeps(draft: ChapterDraft, overrides: Partial<DraftPatchDeps> = {}): Partial<DraftPatchDeps> {
  return {
    listDrafts: async () => [draft],
    loadStatus: async () => null,
    syncExternalDraft: vi.fn(async () => null),
    writeDraft: vi.fn(async (_pp, chapterName, content, meta) => ({
      id: "draft_f2_next",
      chapterName,
      content,
      createdAt: 2000,
      status: "draft" as const,
      sourceConversationId: meta?.sourceConversationId,
      parentDraftId: meta?.parentDraftId,
      revisionRound: meta?.revisionRound,
    })),
    ...overrides,
  }
}

describe("draft-patch-guard (#167 F2 锚点保真、±2段快检与改动半径差分门)", () => {
  it("检测未豁免锚点丢失、支持 allowDropAnchors 豁免并执行 ±2 段增量快检", () => {
    const terms: CanonicalTermsStore = {
      version: "1.0",
      terms: [
        {
          id: "t1",
          category: "official_title",
          canonical: "大理寺卿",
          forbiddenVariants: ["大理寺长官"],
        },
      ],
    }
    const original = [
      "第12章 暗潮",
      "<!-- anchor:scene-courtyard -->",
      "雨落庭院，石阶湿滑，林澈收好密信准备出发，远处长街隐约传来三更梆子声。",
      "大理寺卿站在檐下，轻声说：“此去凶险万分。”",
      "夜风拂过长廊，灯笼微微摇晃，檐角积水顺着瓦沟一滴滴落进青石水槽里。",
      "院墙外马蹄声由远及近，又很快折向西市方向，留下满地被雨水打散的枯叶。",
      "林澈回头望了一眼亮着微光的书房窗纸，确认暗记无误后悄然翻出后门。",
    ].join("\n")

    const patchedDropAnchor = [
      "第12章 暗潮",
      "雨落庭院，石阶湿滑，林澈收好密信准备出发，远处长街隐约传来三更梆子声。",
      "大理寺长官站在檐下，轻声说：“此去凶险万分。",
      "夜风拂过长廊，灯笼微微摇晃，檐角积水顺着瓦沟一滴滴落进青石水槽里。",
      "院墙外马蹄声由远及近，又很快折向西市方向，留下满地被雨水打散的枯叶。",
      "林澈回头望了一眼亮着微光的书房窗纸，确认暗记无误后悄然翻出后门。",
    ].join("\n")

    const strictReport = evaluateDraftPatchGuard({
      originalContent: original,
      patchedContent: patchedDropAnchor,
      mode: "strict",
      canonicalTerms: terms,
    })
    expect(strictReport.blocked).toBe(true)
    expect(strictReport.consumeFuse).toBe(false)
    expect(strictReport.anchorCheck.droppedAnchors).toContain("scene-courtyard")
    expect(strictReport.anchorCheck.droppedAnchors).toContain("大理寺卿")
    expect(strictReport.violations.some((v) => v.code === "ANCHOR_DROPPED")).toBe(true)
    expect(strictReport.violations.some((v) => v.code === "NEIGHBORHOOD_FORBIDDEN_TERM_INTRODUCED")).toBe(true)
    expect(strictReport.violations.some((v) => v.code === "NEIGHBORHOOD_UNBALANCED_PUNCTUATION")).toBe(true)
    expect(strictReport.rejection).toMatchObject({
      code: "DRAFT_PATCH_GUARD_REJECTED",
      mode: "strict",
      fuseConsumed: false,
    })

    // allowDropAnchors 豁免被删锚点，且不引入禁用词时通过
    const patchedWithExempt = [
      "第12章 暗潮",
      "雨落庭院，石阶湿滑，林澈收好密信准备出发，远处长街隐约传来三更梆子声。",
      "大理寺卿站在檐下，轻声说：“此去务必小心。”",
      "夜风拂过长廊，灯笼微微摇晃，檐角积水顺着瓦沟一滴滴落进青石水槽里。",
      "院墙外马蹄声由远及近，又很快折向西市方向，留下满地被雨水打散的枯叶。",
      "林澈回头望了一眼亮着微光的书房窗纸，确认暗记无误后悄然翻出后门。",
    ].join("\n")
    const exemptedReport = evaluateDraftPatchGuard({
      originalContent: original,
      patchedContent: patchedWithExempt,
      mode: "strict",
      allowDropAnchors: ["scene-courtyard"],
      canonicalTerms: terms,
    })
    expect(exemptedReport.blocked).toBe(false)
    expect(exemptedReport.allowed).toBe(true)
    expect(exemptedReport.anchorCheck.exemptedDroppedAnchors).toEqual(["scene-courtyard"])
  })

  it("改动比例 > 35% 触发 BLAST_RADIUS_HIGH；<= 35% 正常放行；off 模式跳过检查", () => {
    const paragraphs = Array.from({ length: 10 }, (_, idx) => `第${idx + 1}段：秋风吹过青石板路，远山轮廓渐隐于暮色之中。`)
    const original = paragraphs.join("\n")

    // 修改 1 段（约 10% <= 35%）
    const minorPatched = [
      ...paragraphs.slice(0, 4),
      "第5段：细雨洒在青石板路，远山轮廓渐隐于薄雾之中。",
      ...paragraphs.slice(5),
    ].join("\n")
    const minorReport = evaluateDraftPatchGuard({
      originalContent: original,
      patchedContent: minorPatched,
      mode: "strict",
    })
    expect(minorReport.blastRadius.highBlastRadius).toBe(false)
    expect(minorReport.blastRadius.changeRatio).toBeLessThanOrEqual(0.35)
    expect(minorReport.blocked).toBe(false)

    // 重写 6 段（约 60% > 35%）
    const majorPatched = [
      ...paragraphs.slice(0, 4),
      ...Array.from({ length: 6 }, (_, idx) => `重写段落${idx + 5}：全新剧烈冲突瞬间爆发，彻底改变整段走向与场景描写。`),
    ].join("\n")
    const majorReport = evaluateDraftPatchGuard({
      originalContent: original,
      patchedContent: majorPatched,
      mode: "strict",
    })
    expect(majorReport.blastRadius.highBlastRadius).toBe(true)
    expect(majorReport.blastRadius.changeRatio).toBeGreaterThan(0.35)
    expect(majorReport.violations.some((v) => v.code === "BLAST_RADIUS_HIGH")).toBe(true)
    expect(majorReport.blocked).toBe(true)
    expect(majorReport.consumeFuse).toBe(false)

    const offReport = evaluateDraftPatchGuard({
      originalContent: original,
      patchedContent: majorPatched,
      mode: "off",
    })
    expect(offReport.allowed).toBe(true)
    expect(offReport.blocked).toBe(false)
    expect(offReport.violations).toEqual([])
  })

  it("runDraftPatch strict 拒写返回结构化拒绝且绝不写盘、绝不递增或扣减 HARD_FUSE_LIMIT", async () => {
    const original = [
      "第12章 暗潮",
      "<!-- anchor:oath-seal -->",
      "第一段正文保持清晰叙事，记录夜色中的长街与巡夜更夫。",
      "第二段正文延续节奏，交代密函交接的具体地点与暗号。",
      "第三段正文推进悬念，窗外传来细微瓦片轻响。",
      "第四段正文收束场景，烛火摇曳间人影一闪而逝。",
    ].join("\n")
    const draft = makeDraft(original, { revisionRound: 2 })
    const sha = await computeCheckpointDigest(original)
    const writeSpy = vi.fn()
    const syncSpy = vi.fn()

    const strictRes = await runDraftPatch(
      "/proj",
      {
        draftId: draft.id,
        expectedSha256: sha,
        guardMode: "strict",
        edits: [
          {
            find: "<!-- anchor:oath-seal -->\n第一段正文保持清晰叙事，记录夜色中的长街与巡夜更夫。",
            replace: "第一段正文保持清晰叙事，记录夜色中的长街与巡夜更夫。",
          },
        ],
      },
      makeDeps(draft, { writeDraft: writeSpy, syncExternalDraft: syncSpy }),
    )

    expect(strictRes.rejected).toBe(true)
    expect(strictRes.fuseConsumed).toBe(false)
    expect(strictRes.rejection?.code).toBe("DRAFT_PATCH_GUARD_REJECTED")
    expect(strictRes.rejection?.fuseConsumed).toBe(false)
    expect(strictRes.rejection?.droppedAnchors).toContain("oath-seal")
    expect(strictRes.revisionRound).toBe(2)
    expect(strictRes.remainingRounds).toBe(3)
    expect(strictRes.editsApplied).toBe(0)
    expect(strictRes.draftId).toBe(draft.id)
    expect(writeSpy).not.toHaveBeenCalled()
    expect(syncSpy).not.toHaveBeenCalled()
  })

  it("runDraftPatch 支持 warn 放行带诊断与 strict + allowDropAnchors 显式豁免落盘", async () => {
    const original = [
      "第12章 暗潮",
      "<!-- anchor:temp-mark -->",
      "第一段正文记录庭院骤雨与远方钟声。",
      "第二段正文交代密信内容与时间节点。",
      "第三段正文描写角色神色微动。",
    ].join("\n")
    const draft = makeDraft(original, { revisionRound: 1 })
    const sha = await computeCheckpointDigest(original)

    // warn 模式放行并附带诊断
    const warnDeps = makeDeps(draft)
    const warnRes = await runDraftPatch(
      "/proj",
      {
        draftId: draft.id,
        expectedSha256: sha,
        guardMode: "warn",
        edits: [
          {
            find: "<!-- anchor:temp-mark -->\n第一段正文记录庭院骤雨与远方钟声。",
            replace: "第一段正文记录庭院骤雨与远方钟声。",
          },
        ],
      },
      warnDeps,
    )
    expect(warnRes.rejected).toBe(false)
    expect(warnRes.fuseConsumed).toBe(true)
    expect(warnRes.revisionRound).toBe(2)
    expect(warnRes.guardReport?.violations.some((v) => v.code === "ANCHOR_DROPPED")).toBe(true)
    expect(warnRes.workflowHint).toContain("ANCHOR_DROPPED")
    expect(warnDeps.writeDraft).toHaveBeenCalledTimes(1)

    // strict + allowDropAnchors 豁免放行
    const exemptDeps = makeDeps(draft)
    const exemptRes = await runDraftPatch(
      "/proj",
      {
        draftId: draft.id,
        expectedSha256: sha,
        guardMode: "strict",
        allowDropAnchors: ["temp-mark"],
        edits: [
          {
            find: "<!-- anchor:temp-mark -->\n第一段正文记录庭院骤雨与远方钟声。",
            replace: "第一段正文记录庭院骤雨与远方钟声。",
          },
        ],
      },
      exemptDeps,
    )
    expect(exemptRes.rejected).toBe(false)
    expect(exemptRes.fuseConsumed).toBe(true)
    expect(exemptRes.guardReport?.anchorCheck.exemptedDroppedAnchors).toEqual(["temp-mark"])
    expect(exemptDeps.writeDraft).toHaveBeenCalledTimes(1)
  })

  it("±2 段快检复用权威词遮蔽保护与 exemptContexts 上下文豁免，不误杀权威词与豁免语境，真引入裸禁用词仍拦截且 fuseConsumed=false", () => {
    const terms: CanonicalTermsStore = {
      version: "1.0",
      terms: [
        {
          id: "t-court-sub",
          category: "official_title",
          canonical: "大理寺卿",
          forbiddenVariants: ["大理寺"],
          exemptContexts: ["民间俗称"],
        },
      ],
    }
    const base = [
      "第12章 暗潮",
      "第一段：雨夜寂静，青石巷口灯火微弱。",
      "第二段：林澈立于廊下思索案情。",
      "第三段：远方更鼓敲响三声。",
      "第四段：微风拂过檐角铜铃。",
    ].join("\n")

    // 1. 合法引入权威词「大理寺卿」（包含子串「大理寺」）-> strict 模式必须放行不误杀
    const patchedCanonical = base.replace(
      "第二段：林澈立于廊下思索案情。",
      "第二段：林澈拜见大理寺卿共商案情。",
    )
    const canonReport = evaluateDraftPatchGuard({
      originalContent: base,
      patchedContent: patchedCanonical,
      mode: "strict",
      canonicalTerms: terms,
    })
    expect(canonReport.allowed).toBe(true)
    expect(canonReport.blocked).toBe(false)
    expect(
      canonReport.violations.some((v) => v.code === "NEIGHBORHOOD_FORBIDDEN_TERM_INTRODUCED"),
    ).toBe(false)

    // 2. 在 exemptContexts（「民间俗称」）语境窗口内出现「大理寺」-> strict 模式必须放行
    const patchedExempt = base.replace(
      "第二段：林澈立于廊下思索案情。",
      "第二段：百姓民间俗称此处为大理寺旧衙。",
    )
    const exemptReport = evaluateDraftPatchGuard({
      originalContent: base,
      patchedContent: patchedExempt,
      mode: "strict",
      canonicalTerms: terms,
    })
    expect(exemptReport.allowed).toBe(true)
    expect(exemptReport.blocked).toBe(false)

    // 3. 真实引入裸「大理寺」（非权威词且无豁免语境）-> strict 模式拦截且 fuseConsumed=false
    const patchedBare = base.replace(
      "第二段：林澈立于廊下思索案情。",
      "第二段：林澈连夜赶往大理寺递交卷宗。",
    )
    const bareReport = evaluateDraftPatchGuard({
      originalContent: base,
      patchedContent: patchedBare,
      mode: "strict",
      canonicalTerms: terms,
    })
    expect(bareReport.allowed).toBe(false)
    expect(bareReport.blocked).toBe(true)
    expect(bareReport.consumeFuse).toBe(false)
    expect(bareReport.rejection?.fuseConsumed).toBe(false)
    expect(
      bareReport.violations.some((v) => v.code === "NEIGHBORHOOD_FORBIDDEN_TERM_INTRODUCED"),
    ).toBe(true)
  })
})
