import { describe, expect, it } from "vitest"
import {
  decodeWikilinksFromMilkdown,
  encodeWikilinksForMilkdown,
} from "./wikilink-markdown-codec"

describe("wikilink-markdown-codec", () => {
  it("无双链或无受保护链接时零开销原样返回", () => {
    const plain = "# 普通标题\n\n普通段落与 [外链](https://example.com) 及 [锚点](#sec-1)。"
    expect(encodeWikilinksForMilkdown(plain)).toBe(plain)
    expect(decodeWikilinksFromMilkdown(plain)).toBe(plain)
  })

  it("普通双链与别名双链编解码 100% 无损往返", () => {
    const samples = [
      "主角 [[林渊]] 与 [[characters/su-qing|苏晴]] 在 [[天机阁]] 会面。",
      "含同名别名 [[林渊|林渊]] 与路径 [[world/sect/青云宗|青云宗]]。",
      "含空格与括号 [[卷一 (序章)]] 以及 [[角色(1)|主[角]_A*B]]。",
      "多行测试：\n- [[人物甲]]\n- [[人物乙|乙]]\n> 引用 [[地点丙]]",
    ]
    for (const sample of samples) {
      const encoded = encodeWikilinksForMilkdown(sample)
      expect(encoded).not.toContain("[[")
      expect(encoded).toContain("#qmai-wikilink:")
      expect(decodeWikilinksFromMilkdown(encoded)).toBe(sample)
    }
  })

  it("支持 CommonMark 尖括号 href 形式以及用户在 WYSIWYG 中修改显示文案后自动转别名", () => {
    const encoded = encodeWikilinksForMilkdown("参见 [[林渊]]")
    expect(decodeWikilinksFromMilkdown(encoded.replace("(#qmai-wikilink:", "(<#qmai-wikilink:").replace(")", ">)"))).toBe("参见 [[林渊]]")

    // 用户在所见即所得中把链接文字改成「林剑仙」
    const edited = encoded.replace("[林渊]", "[林剑仙]")
    expect(decodeWikilinksFromMilkdown(edited)).toBe("参见 [[林渊|林剑仙]]")
  })

  it("严格跳过围栏代码块、波浪线代码块、行内代码与 ![[embed]] 嵌入语法", () => {
    const md = [
      "正文 [[林渊]] 和嵌入 ![[cover.png]]。",
      "行内代码 `[[不要编码]]` 与 `` `[[也不要编码]]` ``。",
      "```markdown",
      "代码块内 [[林渊]] 与 [假](#qmai-wikilink:foo)",
      "```",
      "~~~md",
      "波浪代码块 [[苏晴|晴儿]]",
      "~~~",
      "收尾 [[天机阁|阁]]。",
    ].join("\n")

    const encoded = encodeWikilinksForMilkdown(md)
    expect(encoded).toContain("![[cover.png]]")
    expect(encoded).toContain("`[[不要编码]]`")
    expect(encoded).toContain("`` `[[也不要编码]]` ``")
    expect(encoded).toContain("代码块内 [[林渊]] 与 [假](#qmai-wikilink:foo)")
    expect(encoded).toContain("波浪代码块 [[苏晴|晴儿]]")
    expect(decodeWikilinksFromMilkdown(encoded)).toBe(md)
  })

  it("忽略空目标与非法 URI 编码片段，绝不抛错", () => {
    expect(encodeWikilinksForMilkdown("[[   ]]")).toBe("[[   ]]")
    const malformed = "[坏链接](#qmai-wikilink:%E0%A4%A)"
    expect(decodeWikilinksFromMilkdown(malformed)).toBe(malformed)
    expect(decodeWikilinksFromMilkdown("![图](#qmai-wikilink:img)")).toBe("![图](#qmai-wikilink:img)")
  })
})
