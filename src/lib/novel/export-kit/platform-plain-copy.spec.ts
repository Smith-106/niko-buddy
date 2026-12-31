// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  PLATFORM_COPY_PRESETS,
  formatChapterForPlatformCopy,
  verifyZeroMarkupLeak,
} from "./platform-plain-copy"

const RICH_CHAPTER_MD = `\uFEFF---
title: 第一章 青云雪夜
chapter_number: 1
status: final
---

<!-- 伏笔：玉佩暗纹将在第三卷回应 -->
<!-- 节拍：目标 / 阻力 / 转折 -->
<!-- 感官锚点：视觉 / 听觉 / 气味 / 触感 -->

# 第一章 青云雪夜

---

### 场景：山门夜雨

> 旧日传闻，**青霜剑**曾斩断*百丈冰崖*，详见[宗门志](https://example.com/lore)。

[[林渊|少年]]站在[[青云宗#山门]]石阶前,低声问道:"师兄,你听见了吗?"...

1. 他压低呼吸--不敢惊动檐下铜铃!
- 袖中` + "`灵符`" + `微微发烫(温度约3.14度,Lv.5灵压)。

| 物品 | 状态 |
| --- | --- |
| 玉佩 | 微裂 |

\`\`\`text
代码围栏内正文
\`\`\`
`

describe("platform-plain-copy (#173.2)", () => {
  it("彻底剥离 Frontmatter、/foreshadow /beat /sensory HTML 注释、Markdown 与 [[wikilink|别名]] 并通过零泄漏校验", () => {
    const res = formatChapterForPlatformCopy(RICH_CHAPTER_MD, { preset: "fanqie" })

    expect(res.presetId).toBe("fanqie")
    expect(res.plainText).not.toContain("chapter_number")
    expect(res.plainText).not.toContain("<!--")
    expect(res.plainText).not.toContain("伏笔")
    expect(res.plainText).not.toContain("节拍")
    expect(res.plainText).not.toContain("感官锚点")
    expect(res.plainText).not.toContain("[[")
    expect(res.plainText).not.toContain("]]")
    expect(res.plainText).not.toContain("**")
    expect(res.plainText).not.toContain("###")
    expect(res.plainText).not.toContain("```")

    expect(res.plainText).toContain("少年站在青云宗石阶前，低声问道：“师兄，你听见了吗？”……")
    expect(res.plainText).toContain("青霜剑曾斩断百丈冰崖，详见宗门志。")
    expect(res.plainText).toContain("他压低呼吸——不敢惊动檐下铜铃！")
    expect(res.plainText).toContain("温度约3.14度，Lv.5灵压")
    expect(res.plainText).toContain("玉佩 微裂")
    expect(res.plainText).toContain("代码围栏内正文")

    expect(res.stripped.frontmatter).toBe(1)
    expect(res.stripped.htmlComments).toBe(3)
    expect(res.stripped.wikilinks).toBe(2)
    expect(res.stripped.markdownMarkers).toBeGreaterThan(0)
    expect(res.leakReport.clean).toBe(true)
    expect(res.leakReport.issues).toEqual([])
    expect(res.wordCount).toBe(res.plainText.replace(/[\s\u3000]+/g, "").length)
  })

  it("按平台预设输出不同缩进、段间空行、标点规范与标题包含策略", () => {
    const sample = "---\ntitle: 第二章 风起\n---\n\n第一段,雨声渐密.\n\n第二段!灯火摇曳."

    const fanqie = formatChapterForPlatformCopy(sample, { preset: "fanqie" })
    expect(fanqie.plainText).toBe("第一段，雨声渐密.\n\n第二段！灯火摇曳.")

    const qidian = formatChapterForPlatformCopy(sample, { preset: "qidian" })
    expect(qidian.plainText).toBe("第一段，雨声渐密.\n\n第二段！灯火摇曳.")

    const zongheng = formatChapterForPlatformCopy(sample, { preset: "zongheng" })
    expect(zongheng.plainText).toBe("\u3000\u3000第一段，雨声渐密.\n\n\u3000\u3000第二段！灯火摇曳.")

    const plain = formatChapterForPlatformCopy(sample, { preset: "plain" })
    expect(plain.plainText).toBe("第二章 风起\n第一段,雨声渐密.\n第二段!灯火摇曳.")
    expect(plain.paragraphCount).toBe(3)
    expect(Object.keys(PLATFORM_COPY_PRESETS)).toEqual(["fanqie", "qidian", "zongheng", "plain"])
  })

  it("能剥离多行注释、未闭合残余注释与零宽字符并确保原字符串不被修改", () => {
    const input = "正文甲<!-- 多行\n伏笔注释 -->\u200B正文乙\n<!-- 未闭合尾巴"
    const res = formatChapterForPlatformCopy(input, { preset: "qidian" })
    expect(input).toContain("<!--")
    expect(res.plainText).toBe("正文甲正文乙")
    expect(res.stripped.htmlComments).toBe(2)
    expect(res.stripped.unclosedHtmlComments).toBe(1)
    expect(res.stripped.zeroWidthChars).toBe(1)
    expect(res.warnings?.length).toBe(1)
    expect(res.leakReport.clean).toBe(true)
  })

  it("#208-8: 章节中段出现未闭合 HTML 注释仅剥离当前行并输出高危告警，绝不吞噬后续正文", () => {
    const input = [
      "第一段正常开篇。",
      "<!-- TODO: 这里忘了写闭合标签",
      "第二段重要冲突必须完整保留。",
      "",
      "第三段高潮收束也必须完整保留。",
    ].join("\n")

    const res = formatChapterForPlatformCopy(input, { preset: "fanqie" })
    expect(res.plainText).toContain("第一段正常开篇。")
    expect(res.plainText).toContain("第二段重要冲突必须完整保留。")
    expect(res.plainText).toContain("第三段高潮收束也必须完整保留。")
    expect(res.plainText).not.toContain("TODO")
    expect(res.plainText).not.toContain("<!--")
    expect(res.stripped.unclosedHtmlComments).toBe(1)
    expect(res.warnings).toHaveLength(1)
    expect(res.warnings?.[0]).toContain("未闭合 HTML 注释")
    expect(res.leakReport.clean).toBe(true)

    const cleanRes = formatChapterForPlatformCopy("正常一段。\n<!-- 已闭合注释 -->\n正常二段。", {
      preset: "fanqie",
    })
    expect(cleanRes.stripped.unclosedHtmlComments).toBe(0)
    expect(cleanRes.warnings).toBeUndefined()
  })

  it("verifyZeroMarkupLeak 能精准拦截 BOM、CRLF、残余注释、维基链与 Markdown 泄漏", () => {
    const dirty = "\uFEFF---\ntitle: x\n---\r\n<!-- 泄漏 -->\r\n**加粗** [[角色]]"
    const report = verifyZeroMarkupLeak(dirty)
    expect(report.clean).toBe(false)
    expect(report.hasBom).toBe(true)
    expect(report.hasCr).toBe(true)
    expect(report.residualFrontmatter).toBe(true)
    expect(report.residualHtmlComments).toBe(2)
    expect(report.residualWikilinks).toBe(2)
    expect(report.markdownLeaks.length).toBeGreaterThan(0)
    expect(report.issues.length).toBeGreaterThanOrEqual(5)
  })
})
