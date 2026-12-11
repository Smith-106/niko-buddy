// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { Foreshadowing, ForeshadowingStatus } from "@/lib/novel/memory"
import {
  FORESHADOWING_MAX_CHAPTER,
  FORESHADOWING_MAX_LIST_ITEMS,
  FORESHADOWING_MAX_NAME_CHARS,
  FORESHADOWING_MAX_TEXT_CHARS,
  abandonForeshadowingInItems,
  advanceForeshadowingInItems,
  createEmptyFormDraft,
  deleteForeshadowingFromItems,
  filterForeshadowings,
  foreshadowingToFormDraft,
  generateForeshadowingId,
  resolveForeshadowingInItems,
  updateForeshadowingInItems,
  validateAndNormalizeForeshadowingDraft,
  type ForeshadowingFormDraft,
} from "./foreshadowing-helpers"

function makeItem(overrides: Partial<Foreshadowing> = {}): Foreshadowing {
  return {
    id: "fs_00000001",
    name: "古玉裂缝",
    description: "第一章出现的异常玉佩",
    status: "planted",
    plantedChapter: 1,
    advancedChapters: [],
    relatedCharacters: [],
    relatedEvents: [],
    notes: "",
    ...overrides,
  }
}

function makeDraft(overrides: Partial<ForeshadowingFormDraft> = {}): ForeshadowingFormDraft {
  return {
    ...createEmptyFormDraft(1),
    name: "新伏笔",
    ...overrides,
  }
}

describe("foreshadowing-helpers coverage", () => {
  it("filterForeshadowings returns planted, advanced, and resolved buckets", () => {
    const planted = makeItem({ id: "fs_p", status: "planted" })
    const advanced = makeItem({ id: "fs_a", status: "advanced", advancedChapters: [3] })
    const resolved = makeItem({ id: "fs_r", status: "resolved", resolvedChapter: 8 })
    const abandoned = makeItem({ id: "fs_x", status: "abandoned" })
    const items = [planted, advanced, resolved, abandoned]

    expect(filterForeshadowings(items, "planted")).toEqual([planted])
    expect(filterForeshadowings(items, "advanced")).toEqual([advanced])
    expect(filterForeshadowings(items, "resolved")).toEqual([resolved])
    expect(filterForeshadowings(items, "abandoned")).toEqual([abandoned])
  })

  it("createEmptyFormDraft and foreshadowingToFormDraft cover invalid/missing snapshot fields", () => {
    expect(createEmptyFormDraft(0).plantedChapter).toBe("1")
    expect(createEmptyFormDraft(-5).plantedChapter).toBe("1")
    expect(createEmptyFormDraft(2.5).plantedChapter).toBe("1")
    expect(createEmptyFormDraft(FORESHADOWING_MAX_CHAPTER + 10).plantedChapter).toBe(
      String(FORESHADOWING_MAX_CHAPTER),
    )

    const partialItem = {
      id: "fs_legacy",
      name: undefined,
      description: undefined,
      status: undefined,
      plantedChapter: Number.NaN,
      advancedChapters: undefined,
      resolvedChapter: undefined,
      relatedCharacters: undefined,
      relatedEvents: undefined,
      notes: undefined,
    } as unknown as Foreshadowing

    expect(foreshadowingToFormDraft(partialItem)).toEqual({
      name: "",
      description: "",
      status: "planted",
      plantedChapter: "1",
      advancedChaptersText: "",
      resolvedChapter: "",
      relatedCharactersText: "",
      relatedEventsText: "",
      notes: "",
    })
  })

  it("generateForeshadowingId appends deterministic numeric suffix on collisions", () => {
    const first = generateForeshadowingId("黑塔密室", new Set())
    const second = generateForeshadowingId("黑塔密室", new Set([first]))
    const third = generateForeshadowingId("黑塔密室", new Set([first, second]))
    expect(second).toBe(`${first}_2`)
    expect(third).toBe(`${first}_3`)
  })

  it("validateAndNormalizeForeshadowingDraft covers control chars, length limits, chapter/tag caps, and status transitions", () => {
    // 非法状态转移：abandoned 不能改回非 abandoned
    expect(
      validateAndNormalizeForeshadowingDraft(
        makeDraft({ status: "planted" }),
        [],
        { editingId: "fs_1", currentStatus: "abandoned" },
      ),
    ).toEqual({ ok: false, code: "invalidTransition" })

    // name 含控制字符 / 超长 / undefined
    expect(
      validateAndNormalizeForeshadowingDraft(makeDraft({ name: "第一行\n第二行" }), []),
    ).toEqual({ ok: false, code: "nameSingleLine" })
    expect(
      validateAndNormalizeForeshadowingDraft(
        makeDraft({ name: "a".repeat(FORESHADOWING_MAX_NAME_CHARS + 1) }),
        [],
      ),
    ).toEqual({ ok: false, code: "nameTooLong" })
    expect(
      validateAndNormalizeForeshadowingDraft(
        { name: undefined } as unknown as ForeshadowingFormDraft,
        [],
      ),
    ).toEqual({ ok: false, code: "nameRequired" })

    // plantedChapter / advancedChaptersText / resolvedChapter / description / notes / tagLists 为 undefined 兜底
    expect(
      validateAndNormalizeForeshadowingDraft(
        {
          name: "缺少章号",
          status: "planted",
          plantedChapter: undefined,
        } as unknown as ForeshadowingFormDraft,
        [],
      ),
    ).toEqual({ ok: false, code: "plantedChapterInvalid" })

    const nullishOptional = validateAndNormalizeForeshadowingDraft(
      {
        name: "最小有效伏笔",
        status: "resolved",
        plantedChapter: "3",
        advancedChaptersText: undefined,
        resolvedChapter: undefined,
        description: undefined,
        notes: undefined,
        relatedCharactersText: undefined,
        relatedEventsText: undefined,
      } as unknown as ForeshadowingFormDraft,
      [],
    )
    expect(nullishOptional).toEqual({
      ok: true,
      value: {
        name: "最小有效伏笔",
        description: "",
        status: "resolved",
        plantedChapter: 3,
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
    })

    // resolvedChapter 非法
    expect(
      validateAndNormalizeForeshadowingDraft(
        makeDraft({ status: "resolved", resolvedChapter: "0" }),
        [],
      ),
    ).toEqual({ ok: false, code: "resolvedChapterInvalid" })

    // advancedChapters 超过 200 个唯一章号
    const over200 = Array.from({ length: 201 }, (_, i) => String(i + 1)).join(",")
    expect(
      validateAndNormalizeForeshadowingDraft(makeDraft({ advancedChaptersText: over200 }), []),
    ).toEqual({ ok: false, code: "advancedChaptersInvalid" })

    // advancedChapters token 数超过 FORESHADOWING_MAX_CHAPTER
    const overTokens = "1 ".repeat(FORESHADOWING_MAX_CHAPTER + 1)
    expect(
      validateAndNormalizeForeshadowingDraft(makeDraft({ advancedChaptersText: overTokens }), []),
    ).toEqual({ ok: false, code: "advancedChaptersInvalid" })

    // description 与 notes 超长
    expect(
      validateAndNormalizeForeshadowingDraft(
        makeDraft({ description: "x".repeat(FORESHADOWING_MAX_TEXT_CHARS + 1) }),
        [],
      ),
    ).toEqual({ ok: false, code: "descriptionTooLong" })
    expect(
      validateAndNormalizeForeshadowingDraft(
        makeDraft({ notes: "y".repeat(FORESHADOWING_MAX_TEXT_CHARS + 1) }),
        [],
      ),
    ).toEqual({ ok: false, code: "notesTooLong" })

    // parseTagList 去空、去重、截断 100 项上限
    const manyChars = [
      "主角",
      " ",
      "\x07",
      "主角",
      ...Array.from({ length: FORESHADOWING_MAX_LIST_ITEMS + 5 }, (_, i) => `角色${i}`),
    ].join(", ")
    const tagRes = validateAndNormalizeForeshadowingDraft(
      makeDraft({ relatedCharactersText: manyChars }),
      [],
    )
    expect(tagRes.ok).toBe(true)
    if (tagRes.ok) {
      expect(tagRes.value.relatedCharacters).toHaveLength(FORESHADOWING_MAX_LIST_ITEMS)
      expect(tagRes.value.relatedCharacters[0]).toBe("主角")
    }
  })

  it("update/resolve/abandon/delete helpers cover non-string/empty/missing IDs and status transition guards", () => {
    const nonStringId = 42 as unknown as string
    const planted = makeItem({ id: "fs_1", name: "玉佩", status: "planted", plantedChapter: 2 })
    const zeroChapter = makeItem({ id: "fs_0", name: "旧快照", status: "planted", plantedChapter: 0 })
    const resolved = makeItem({ id: "fs_r", name: "已回收", status: "resolved", resolvedChapter: 4 })
    const abandoned = makeItem({ id: "fs_a", name: "已废弃", status: "abandoned" })
    const legacyUnknown = makeItem({
      id: "fs_u",
      name: "历史未知态",
      status: "legacy_unknown" as unknown as ForeshadowingStatus,
    })
    const items = [planted, zeroChapter, resolved, abandoned, legacyUnknown]

    // updateForeshadowingInItems
    expect(updateForeshadowingInItems(items, nonStringId, makeDraft())).toEqual({
      ok: false,
      code: "invalidId",
    })
    expect(updateForeshadowingInItems(items, "   ", makeDraft())).toEqual({
      ok: false,
      code: "invalidId",
    })
    expect(updateForeshadowingInItems(items, "fs_missing", makeDraft())).toEqual({
      ok: false,
      code: "notFound",
    })
    // 合法 planted -> abandoned
    const abandonedUpdate = updateForeshadowingInItems(
      items,
      "fs_1",
      makeDraft({ name: "玉佩", status: "abandoned" }),
    )
    expect(abandonedUpdate.ok).toBe(true)
    if (abandonedUpdate.ok) {
      expect(abandonedUpdate.value.updated.status).toBe("abandoned")
    }
    // 历史未知态 -> abandoned 被 tryMarkAbandoned 拦截
    expect(
      updateForeshadowingInItems(
        items,
        "fs_u",
        makeDraft({ name: "历史未知态", status: "abandoned" }),
      ),
    ).toEqual({ ok: false, code: "invalidTransition" })

    // resolveForeshadowingInItems
    expect(resolveForeshadowingInItems(items, nonStringId)).toEqual({
      ok: false,
      code: "invalidId",
    })
    expect(resolveForeshadowingInItems(items, "  ")).toEqual({ ok: false, code: "invalidId" })
    expect(resolveForeshadowingInItems(items, "fs_missing")).toEqual({
      ok: false,
      code: "notFound",
    })
    expect(resolveForeshadowingInItems(items, "fs_r")).toEqual({
      ok: false,
      code: "invalidTransition",
    })
    expect(resolveForeshadowingInItems(items, "fs_a")).toEqual({
      ok: false,
      code: "invalidTransition",
    })
    const clamped = resolveForeshadowingInItems(items, "fs_1", FORESHADOWING_MAX_CHAPTER + 50)
    expect(clamped.ok).toBe(true)
    if (clamped.ok) {
      expect(clamped.value.updated.resolvedChapter).toBe(FORESHADOWING_MAX_CHAPTER)
    }
    const fractional = resolveForeshadowingInItems([zeroChapter], "fs_0", 1.5)
    expect(fractional.ok).toBe(true)
    if (fractional.ok) {
      expect(fractional.value.updated.resolvedChapter).toBe(1)
    }
    const zeroResolved = resolveForeshadowingInItems([zeroChapter], "fs_0", 0)
    expect(zeroResolved.ok).toBe(true)
    if (zeroResolved.ok) {
      expect(zeroResolved.value.updated.resolvedChapter).toBe(1)
    }

    // abandonForeshadowingInItems
    expect(abandonForeshadowingInItems(items, nonStringId)).toEqual({
      ok: false,
      code: "invalidId",
    })
    expect(abandonForeshadowingInItems(items, "fs_r")).toEqual({
      ok: false,
      code: "invalidTransition",
    })

    // deleteForeshadowingFromItems
    expect(deleteForeshadowingFromItems(items, nonStringId)).toEqual({
      ok: false,
      code: "invalidId",
    })
    expect(deleteForeshadowingFromItems(items, "fs_missing")).toEqual({
      ok: false,
      code: "notFound",
    })
  })

  it("REV2-033: advanceForeshadowingInItems 覆盖合法推进、去重排序、章号钳位与状态转移守卫", () => {
    const nonStringId = 99 as unknown as string
    const planted = makeItem({ id: "fs_p", status: "planted", plantedChapter: 4, advancedChapters: [] })
    const advanced = makeItem({
      id: "fs_adv",
      status: "advanced",
      plantedChapter: 2,
      advancedChapters: [15, 7],
    })
    const resolved = makeItem({ id: "fs_r", status: "resolved", resolvedChapter: 20 })
    const abandoned = makeItem({ id: "fs_x", status: "abandoned" })
    const items = [planted, advanced, resolved, abandoned]

    expect(advanceForeshadowingInItems(items, nonStringId, 10)).toEqual({ ok: false, code: "invalidId" })
    expect(advanceForeshadowingInItems(items, "  ", 10)).toEqual({ ok: false, code: "invalidId" })
    expect(advanceForeshadowingInItems(items, "fs_missing", 10)).toEqual({ ok: false, code: "notFound" })
    expect(advanceForeshadowingInItems(items, "fs_r", 25)).toEqual({
      ok: false,
      code: "invalidTransition",
    })
    expect(advanceForeshadowingInItems(items, "fs_x", 25)).toEqual({
      ok: false,
      code: "invalidTransition",
    })

    // planted -> advanced，缺省章号回退到全书水位（此处为 20）
    const fromPlanted = advanceForeshadowingInItems(items, "fs_p")
    expect(fromPlanted.ok).toBe(true)
    if (fromPlanted.ok) {
      expect(fromPlanted.value.updated.status).toBe("advanced")
      expect(fromPlanted.value.updated.advancedChapters).toEqual([20])
      expect(planted.status).toBe("planted")
    }
    const explicitChapter = advanceForeshadowingInItems(items, "fs_p", 9)
    expect(explicitChapter.ok).toBe(true)
    if (explicitChapter.ok) {
      expect(explicitChapter.value.updated.advancedChapters).toEqual([9])
    }

    // advanced 追加并去重排序
    const appended = advanceForeshadowingInItems(items, "fs_adv", 10)
    expect(appended.ok).toBe(true)
    if (appended.ok) {
      expect(appended.value.updated.advancedChapters).toEqual([7, 10, 15])
    }

    // 重复章号去重 + 异常超大章号钳位至 FORESHADOWING_MAX_CHAPTER
    const deduped = advanceForeshadowingInItems(items, "fs_adv", 15)
    expect(deduped.ok).toBe(true)
    if (deduped.ok) {
      expect(deduped.value.updated.advancedChapters).toEqual([7, 15])
    }
    const clamped = advanceForeshadowingInItems(items, "fs_p", FORESHADOWING_MAX_CHAPTER + 999)
    expect(clamped.ok).toBe(true)
    if (clamped.ok) {
      expect(clamped.value.updated.advancedChapters).toEqual([FORESHADOWING_MAX_CHAPTER])
    }
  })
})
