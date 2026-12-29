import { describe, expect, it } from "vitest"
import { getTemplate, templates, type WikiTemplate } from "./templates"

describe("templates", () => {
  it("exports all seven registered templates with stable ids", () => {
    expect(templates.map((t) => t.id)).toEqual([
      "novel-blank",
      "novel-demo",
      "research",
      "reading",
      "personal",
      "business",
      "general",
    ])
  })

  it("#194.1a: novel-blank provides clean novel scaffolding with zero demo seed files", () => {
    const blank = getTemplate("novel-blank")
    expect(blank.seedFiles ?? []).toEqual([])
    expect(blank.extraDirs).toEqual(["wiki/chapters", "wiki/characters"])
    expect(blank.schema).not.toContain("林晚")
    expect(blank.schema).not.toContain("雾港旧信")
    expect(blank.purpose).not.toContain("演示样例")
  })

  it("F3 (Round-1): novel-demo ships seed files for zero-API trial", () => {
    const demo = getTemplate("novel-demo")
    expect(demo.seedFiles?.length).toBe(3)
    const paths = demo.seedFiles!.map((s) => s.path)
    expect(paths).toEqual([
      "wiki/outline.md",
      "wiki/characters/lin-wan.md",
      "wiki/chapters/chapter-001.md",
    ])
    for (const seed of demo.seedFiles!) {
      expect(seed.content).toContain("演示样例")
    }
    // P1-02：演示第 1 章必须含规范 YAML frontmatter
    const ch1 = demo.seedFiles!.find((s) => s.path === "wiki/chapters/chapter-001.md")
    expect(ch1?.content.startsWith("---\n")).toBe(true)
    expect(ch1?.content).toContain("type: chapter")
    expect(ch1?.content).toContain("chapter_number: 1")
    expect(ch1?.content).toContain("chapter_status: draft")
    // 普通模板无种子文件
    expect(getTemplate("general").seedFiles ?? []).toEqual([])
  })

  it("bundles schema, purpose, icon and extra dirs per template", () => {
    const research = getTemplate("research")
    expect(research.name).toBe("Research")
    expect(research.icon).toBe("🔍")
    expect(research.schema).toContain("Wiki Schema — Research Deep-Dive")
    expect(research.schema).toContain("| entity | wiki/entities/ |")
    expect(research.purpose).toContain("# Project Purpose — Research Deep-Dive")
    expect(research.extraDirs).toEqual(["wiki/methodology", "wiki/findings", "wiki/thesis"])

    const general = getTemplate("general")
    expect(general.extraDirs).toEqual([])
    expect(general.schema).toContain("## Naming Conventions")
  })

  it("returns the reading template with its schema sections", () => {
    const reading = getTemplate("reading")
    expect(reading.schema).toContain("Reading a Book")
    expect(reading.schema).toContain("| character | wiki/characters/ |")
    expect(reading.purpose).toContain("## Book Details")
  })

  it("returns the personal and business templates", () => {
    expect(getTemplate("personal").schema).toContain("Personal Growth")
    expect(getTemplate("business").schema).toContain("Business / Team")
  })

  it("throws for unknown template ids", () => {
    expect(() => getTemplate("nope")).toThrow('Unknown template id: "nope"')
    expect(() => getTemplate("")).toThrow('Unknown template id: ""')
  })

  it("every template satisfies the WikiTemplate contract", () => {
    for (const t of templates) {
      expect(t).toMatchObject<WikiTemplate>({
        id: expect.any(String),
        name: expect.any(String),
        description: expect.any(String),
        icon: expect.any(String),
        schema: expect.any(String),
        purpose: expect.any(String),
        extraDirs: expect.any(Array),
      })
      expect(t.schema.length).toBeGreaterThan(100)
      expect(t.purpose.length).toBeGreaterThan(50)
    }
  })
})
