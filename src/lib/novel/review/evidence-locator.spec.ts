// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import {
  locateEvidenceCandidates,
  locateEvidenceSpanNormalized,
  locateMultiQuoteEvidenceSpan,
} from "./evidence-locator"

describe("evidence-locator (W1-3)", () => {
  const sampleChapter = [
    "第一段：暴雨砸在青石瓦檐上，林渊低声说道：“钥匙还在我手里！”",
    "第二段：他推开石门，冷风卷起满地灰尘，青铜锁发出嘶哑的响声。",
    "第三段：走廊尽头，陈默缓缓举起长刀，说道：“钥匙还在我手里！”",
    "第四段：远处的钟声敲了三下，黑雾迅速吞没了半个山谷。",
  ].join("\n")

  it("Tier 1 exact：精确子串定位并计算正确段落号与偏移", () => {
    const res = locateEvidenceCandidates(sampleChapter, "青铜锁发出嘶哑的响声", 5)
    expect(res.matchTier).toBe("exact")
    expect(res.candidates).toHaveLength(1)
    const span = res.candidates[0]!
    expect(span.chapterNumber).toBe(5)
    expect(span.paragraphIndex).toBe(2)
    expect(sampleChapter.slice(span.charStart, span.charEnd)).toBe("青铜锁发出嘶哑的响声")
  })

  it("Tier 2 normalized：剥离空白与标点漂移，1:1 偏移还原并对称回扩成对引号与句末标点", () => {
    // 含英文标点、额外空格与全半角漂移
    const drifted = "钥匙 还在我手里!"
    const res = locateEvidenceCandidates(sampleChapter, drifted, 3)
    expect(res.matchTier).toBe("normalized")
    expect(res.candidates).toHaveLength(2)
    // 首尾回扩包含句末叹号与成对中文双引号
    expect(sampleChapter.slice(res.candidates[0]!.charStart, res.candidates[0]!.charEnd)).toBe("“钥匙还在我手里！”")
    expect(res.candidates[0]!.paragraphIndex).toBe(1)
    expect(res.candidates[1]!.paragraphIndex).toBe(3)
  })

  it("Tier 3 clause：长子句 (>=6 字符降序) 与短事实 (>=2 字符) 回退匹配", () => {
    const longFallback = locateEvidenceCandidates(
      sampleChapter,
      "完全不存在的前缀，黑雾迅速吞没了半个山谷，另一个未出现片段",
      4,
    )
    expect(longFallback.matchTier).toBe("clause")
    expect(longFallback.candidates).toHaveLength(1)
    expect(longFallback.candidates[0]!.paragraphIndex).toBe(4)

    // 长子句需经归一化匹配
    const normClause = locateEvidenceCandidates(
      sampleChapter,
      "不存在的句子；黑雾 迅速吞没了 半个山谷！",
      4,
    )
    expect(normClause.matchTier).toBe("clause")
    expect(normClause.candidates[0]!.paragraphIndex).toBe(4)

    // 短事实回退（无 >=6 字符子句时退回 >=2 字符）
    const shortFallback = locateEvidenceSpanNormalized(sampleChapter, "无，青铜锁", 4)
    expect(shortFallback).not.toBeNull()
    expect(shortFallback!.paragraphIndex).toBe(2)

    // 首尾不对称引号且句尾无标点边界（覆盖 expandBoundaryPunctuation 非闭合与结尾分支）
    const noClose = locateEvidenceSpanNormalized("「测试句子无右引号", "测试句子无右引号", 1)
    expect(noClose?.charStart).toBe(1)
    expect(noClose?.charEnd).toBe(9)
    const diffPair = locateEvidenceSpanNormalized("「测试句子不对称”", "测试句子不对称", 1)
    expect(diffPair?.charStart).toBe(1)
    expect(diffPair?.charEnd).toBe(8)
  })

  it("多引文严格段落交集消歧：同句重复出现时借第二引文锁定唯一段落", () => {
    const disambiguated = locateMultiQuoteEvidenceSpan(
      sampleChapter,
      ["钥匙还在我手里", "陈默缓缓举起长刀"],
      6,
    )
    expect(disambiguated.status).toBe("matched")
    expect(disambiguated.candidates).toHaveLength(1)
    expect(disambiguated.primary?.paragraphIndex).toBe(3)
  })

  it("多引文段落交集为空时绝不静默丢弃，返回 ambiguous + 全部去重排序候选", () => {
    const ambiguous = locateMultiQuoteEvidenceSpan(
      sampleChapter,
      ["暴雨砸在青石瓦檐上", "黑雾迅速吞没了半个山谷"],
      6,
    )
    expect(ambiguous.status).toBe("ambiguous")
    expect(ambiguous.candidates).toHaveLength(2)
    expect(ambiguous.candidates[0]!.paragraphIndex).toBe(1)
    expect(ambiguous.candidates[1]!.paragraphIndex).toBe(4)
    expect(ambiguous.primary).toEqual(ambiguous.candidates[0])
  })

  it("单引文多处重复命中或同段多次交集命中返回 ambiguous", () => {
    const singleAmbiguous = locateMultiQuoteEvidenceSpan(sampleChapter, ["钥匙还在我手里"], 2)
    expect(singleAmbiguous.status).toBe("ambiguous")
    expect(singleAmbiguous.candidates).toHaveLength(2)

    const dupInSamePara = "第一段：青铜钥匙在桌上，林渊拿走青铜钥匙后转身离去。"
    const sameParaMulti = locateMultiQuoteEvidenceSpan(dupInSamePara, ["青铜钥匙", "转身离去"], 1)
    expect(sameParaMulti.status).toBe("ambiguous")
    expect(sameParaMulti.candidates).toHaveLength(2)
  })

  it("非法参数、空文本、纯标点与未命中返回 not_found / null", () => {
    expect(locateEvidenceSpanNormalized("", "abc", 1)).toBeNull()
    expect(locateEvidenceSpanNormalized(sampleChapter, "   ", 1)).toBeNull()
    expect(locateEvidenceSpanNormalized(sampleChapter, "青铜锁", 0)).toBeNull()
    expect(locateEvidenceSpanNormalized(sampleChapter, "！！！", 1)).toBeNull()
    expect(locateEvidenceSpanNormalized(sampleChapter, "完全不存在的剧情段落内容", 1)).toBeNull()

    expect(locateMultiQuoteEvidenceSpan("", ["abc"], 1)).toEqual({
      status: "not_found",
      primary: null,
      candidates: [],
    })
    expect(locateMultiQuoteEvidenceSpan(sampleChapter, [undefined, "   "], 1).status).toBe("not_found")
    expect(locateMultiQuoteEvidenceSpan(sampleChapter, ["绝不存在的句子"], 1).status).toBe("not_found")
    expect(locateMultiQuoteEvidenceSpan(sampleChapter, ["青铜锁发出嘶哑的响声"], 1).status).toBe("matched")
    // 多条等价漂移引文命中同一区间但跨段交集为空时去重
    const overlapAmbig = locateMultiQuoteEvidenceSpan(
      "第一段：甲乙丙丁戊己。\n第二段：庚辛壬癸子丑。",
      ["甲乙丙丁戊己", "甲乙丙丁戊己", "庚辛壬癸子丑"],
      1,
    )
    expect(overlapAmbig.status).toBe("ambiguous")
    expect(overlapAmbig.candidates).toHaveLength(2)
    // 超长引文大于整章文本时返回 null
    expect(locateEvidenceSpanNormalized("短文", "比整章原文还要长出很多的引文内容字符串", 1)).toBeNull()
  })
})
