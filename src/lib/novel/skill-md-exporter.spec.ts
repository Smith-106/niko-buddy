import { describe, expect, it } from "vitest"
import { normalizeUserSkill } from "./skill-library"
import {
  SKILL_MD_SCHEMA_ID,
  exportSkillToSkillMd,
  importSkillFromSkillMd,
  parseSkillMdDocument,
} from "./skill-md-exporter"

describe("skill-md-exporter (P2-1 SKILL.md 双向无损导出与导入)", () => {
  it("无损往返：保留中英文名称、特殊字符转义、全部 UserSkill 元数据与 Markdown 正文", () => {
    const original = normalizeUserSkill({
      id: "skill:custom-suspense-1",
      name: '悬念模板: "黄金三章" #1',
      description: "开篇前三章建立核心冲突：信息差 & 钩子\n支持多行摘要",
      kind: ["structure", "planning"],
      stages: ["planning", "drafting"],
      modes: ["standard", "strict"],
      content: [
        "---",
        "# 黄金三章准则",
        "",
        "- 前 500 字抛核心异常",
        "- 章末保留未解悬念",
        "---",
        "不要在正文中解释技巧。",
      ].join("\n"),
      source: "project",
      priority: 88,
      tags: ["悬念", "节奏:快", "hook#1"],
      categoryId: "skill-category:structure",
      createdAt: 1_700_000_100_000,
      updatedAt: 1_700_000_200_000,
    })

    const markdown = exportSkillToSkillMd(original, {
      license: "MIT",
      compatibility: "niko-buddy>=2.40",
    })
    expect(markdown.startsWith("---\n")).toBe(true)
    expect(markdown).toContain(`schema: ${SKILL_MD_SCHEMA_ID}`)
    expect(markdown).toContain('name: "悬念模板:')

    const parsed = parseSkillMdDocument(markdown, { preserveSource: true })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    expect(parsed.skill).toEqual(original)
    expect(parsed.frontmatter.license).toBe("MIT")
    expect(parsed.frontmatter.compatibility).toBe("niko-buddy>=2.40")
  })

  it("兼容导入仅含标准 name/description 的极简第三方 SKILL.md", () => {
    const externalMd = [
      "---",
      "name: minimal-dialogue-guide",
      "description: Keep dialogue subtext sharp",
      "---",
      "",
      "# Dialogue Rules",
      "",
      "Show conflict through subtext rather than exposition.",
    ].join("\n")

    const imported = importSkillFromSkillMd(externalMd, {
      categoryId: "cat-ext",
      now: 123456,
    })
    expect(imported).not.toBeNull()
    expect(imported).toMatchObject({
      id: "skill:123456",
      name: "minimal-dialogue-guide",
      description: "Keep dialogue subtext sharp",
      source: "uploaded",
      categoryId: "cat-ext",
      kind: ["style"],
      stages: ["rewrite", "output"],
      modes: ["standard", "strict"],
      priority: 50,
    })
    expect(imported?.content).toContain("Show conflict through subtext")
  })

  it("严格校验拒绝非法输入、YAML 语法错误、危险 hook/exec 键与控制字符", () => {
    expect(parseSkillMdDocument("no frontmatter").ok).toBe(false)
    expect(parseSkillMdDocument("---\nname: x\n").ok).toBe(false)
    expect(parseSkillMdDocument("---\n- list\n---\nbody").ok).toBe(false)
    expect(parseSkillMdDocument("---\nname: \"   \"\n---\nbody").ok).toBe(false)
    expect(parseSkillMdDocument("---\nname: test\n---\n   \n").ok).toBe(false)
    expect(parseSkillMdDocument("---\nname: test\n---\0body").ok).toBe(false)
    expect(parseSkillMdDocument("---\nname: test\nhooks:\n  pre: run\n---\nbody").ok).toBe(false)
    expect(parseSkillMdDocument("---\nname: test\nexec: rm -rf\n---\nbody").ok).toBe(false)
    expect(parseSkillMdDocument("---\nname: test\nmetadata:\n  nikoBuddy:\n    kind: [invalid]\n---\nbody").ok).toBe(false)
    expect(importSkillFromSkillMd("---\nname: bad: [unclosed\n---\nbody")).toBeNull()
  })

  it("导出时拒绝空名称、空正文或含 NUL/控制字符的 Skill", () => {
    const base = normalizeUserSkill({ name: "valid", content: "valid body" })
    expect(() => exportSkillToSkillMd({ ...base, name: "   " })).toThrow(/SKILL_MD_INVALID_FIELD/)
    expect(() => exportSkillToSkillMd({ ...base, name: "bad\nline" })).toThrow(/SKILL_MD_INVALID_FIELD/)
    expect(() => exportSkillToSkillMd({ ...base, content: "   " })).toThrow(/SKILL_MD_EMPTY_BODY/)
    expect(() => exportSkillToSkillMd({ ...base, content: "a\0b" })).toThrow(/SKILL_MD_INVALID_BODY/)
  })
})
