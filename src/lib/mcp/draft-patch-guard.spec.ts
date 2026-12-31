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

  it("#208-7: 放行权威词正常代词化润色、严查高危原话与显式锚点（防正文子串绕过）、修复多段增删邻域原稿下标错位", () => {
    const terms: CanonicalTermsStore = {
      version: "1.0",
      terms: [
        {
          id: "t-title",
          category: "official_title",
          canonical: "大理寺卿",
          forbiddenVariants: ["大理寺长官"],
        },
        {
          id: "t-oath",
          category: "oath_contract",
          canonical: "玄铁血契",
          forbiddenVariants: [],
          verbatimPhrase: "天地共鉴，违盟者魂销骨散",
        },
      ],
    }

    // 1. 正常代词化润色（删去「大理寺卿」改为「他」，未引入禁用词）-> strict 必须放行
    const origPronoun = [
      "第12章 暗潮",
      "雨落庭院，石阶湿滑，林澈收好密信准备出发，远处长街隐约传来三更梆子声。",
      "大理寺卿站在檐下，沉默片刻后抬手示意众人退下。",
      "夜风拂过长廊，灯笼微微摇晃，檐角积水顺着瓦沟落进水槽。",
      "院墙外马蹄声渐远，枯叶在青石地上打着旋儿。",
    ].join("\n")
    const patchedPronoun = origPronoun.replace("大理寺卿站在檐下", "他站在檐下")
    const pronounReport = evaluateDraftPatchGuard({
      originalContent: origPronoun,
      patchedContent: patchedPronoun,
      mode: "strict",
      canonicalTerms: terms,
    })
    expect(pronounReport.blocked).toBe(false)
    expect(pronounReport.anchorCheck.droppedAnchors).toEqual([])

    // 2. 删掉高危 verbatimPhrase 原话 -> strict 必须拦截
    const origVerbatim = [
      "第12章 暗潮",
      "林澈展开玄铁血契，沉声念道：“天地共鉴，违盟者魂销骨散。”",
      "殿内烛火摇曳，无人敢言，唯有雨点拍打窗棂。",
      "三更鼓响，远处长街隐约传来巡夜脚步声。",
      "片刻后，堂中众人纷纷落印画押。",
    ].join("\n")
    const patchedDropVerbatim = origVerbatim.replace("天地共鉴，违盟者魂销骨散", "天地为证，违者必究")
    const verbatimReport = evaluateDraftPatchGuard({
      originalContent: origVerbatim,
      patchedContent: patchedDropVerbatim,
      mode: "strict",
      canonicalTerms: terms,
    })
    expect(verbatimReport.blocked).toBe(true)
    expect(verbatimReport.anchorCheck.droppedAnchors).toContain("天地共鉴，违盟者魂销骨散")

    // 3. 删掉显式锚点 <!-- anchor:密信 --> 但正文仍含普通词「密信」 -> 严禁被正文子串绕过
    const origExplicit = [
      "第12章 暗潮",
      "<!-- anchor:密信 -->",
      "林澈将密信收入袖中，转身走入雨夜。",
      "远处更夫敲响三更，青石巷口灯火摇曳。",
      "长街尽头隐约有一道黑影一闪而过。",
    ].join("\n")
    const patchedDropExplicit = origExplicit.replace("<!-- anchor:密信 -->\n", "")
    const explicitReport = evaluateDraftPatchGuard({
      originalContent: origExplicit,
      patchedContent: patchedDropExplicit,
      mode: "strict",
    })
    expect(explicitReport.blocked).toBe(true)
    expect(explicitReport.anchorCheck.droppedAnchors).toContain("密信")

    // 4. 多段删除场景：原稿末段自带旧禁用词（位于原稿邻域外但在下标错位时会落入错位区间），
    //    以及删除中间 4 段时保留尾部既有上下文不应误报新引入禁用词；
    //    插入 4 段并在插入段新引入禁用词时，不应被原稿远段既有禁用词掩盖。
    const longOrig = [
      "第12章 暗潮",
      "P1：长街细雨初落，青石微凉。",
      "P2：林澈立于檐下静候消息。",
      "P3：待删段落甲，描写街市灯火。",
      "P4：待删段落乙，描写茶楼喧嚣。",
      "P5：待删段落丙，描写马车驶过。",
      "P6：待删段落丁，描写巡夜更夫。",
      "P7：紧随其后的尾部既有段落，包含原有未改写的大理寺长官旧称。",
      "P8：再往后一段保持原样，风声渐紧。",
      "P9：收尾段保持原样，烛火摇曳。",
      "P10：尾声段保持原样，夜色深沉。",
    ].join("\n")
    const deletedMiddle = [
      "第12章 暗潮",
      "P1：长街细雨初落，青石微凉。",
      "P2：林澈立于檐下静候消息。",
      "P7：紧随其后的尾部既有段落，包含原有未改写的大理寺长官旧称。",
      "P8：再往后一段保持原样，风声渐紧。",
      "P9：收尾段保持原样，烛火摇曳。",
      "P10：尾声段保持原样，夜色深沉。",
    ].join("\n")
    const deleteReport = evaluateDraftPatchGuard({
      originalContent: longOrig,
      patchedContent: deletedMiddle,
      mode: "warn",
      canonicalTerms: terms,
    })
    // P7 原本就在原稿变更点后的 +2 邻域中，对齐 origEnd 后不应误报为「新引入禁用变体」
    expect(
      deleteReport.neighborhoodCheck.issues.some(
        (v) => v.code === "NEIGHBORHOOD_FORBIDDEN_TERM_INTRODUCED",
      ),
    ).toBe(false)

    // 插入 4 段并在其中新引入「大理寺长官」：原稿仅在远端 P9 才出现旧词，对齐 origEnd 后绝不能被远端掩盖！
    const origForInsert = [
      "第12章 暗潮",
      "P1：雨落长街，石阶湿滑。",
      "P2：林澈立于檐下思索。",
      "P3：灯笼随风轻晃。",
      "P4：屋瓦滴水成线。",
      "P5：巷口脚步稀疏。",
      "P6：远方钟声低沉。",
      "P7：茶肆早已打烊。",
      "P8：风声穿过长廊。",
      "P9：遥远尾段里原稿自带大理寺长官旧称。",
      "P10：夜色沉沉落幕。",
    ].join("\n")
    const insertedWithForbidden = [
      "第12章 暗潮",
      "P1：雨落长街，石阶湿滑。",
      "P2：林澈立于檐下思索。",
      "新增1：大理寺长官此时正登门拜访。",
      "新增2：随从撑伞立在石阶外。",
      "新增3：雨滴顺着伞骨滑落。",
      "新增4：院门吱呀一声推开。",
      "P3：灯笼随风轻晃。",
      "P4：屋瓦滴水成线。",
      "P5：巷口脚步稀疏。",
      "P6：远方钟声低沉。",
      "P7：茶肆早已打烊。",
      "P8：风声穿过长廊。",
      "P9：遥远尾段里原稿自带大理寺长官旧称。",
      "P10：夜色沉沉落幕。",
    ].join("\n")
    const insertReport = evaluateDraftPatchGuard({
      originalContent: origForInsert,
      patchedContent: insertedWithForbidden,
      mode: "strict",
      canonicalTerms: terms,
    })
    expect(insertReport.blocked).toBe(true)
    expect(
      insertReport.neighborhoodCheck.issues.some(
        (v) => v.code === "NEIGHBORHOOD_FORBIDDEN_TERM_INTRODUCED",
      ),
    ).toBe(true)
  })
})
