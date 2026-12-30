import { describe, expect, it } from "vitest"
import {
  ALL_OPTIONAL_WRITING_SKILLS,
  DEFAULT_BUILTIN_WRITING_SKILLS,
  OPTIONAL_GENRE_SKILL_PACKS,
  getBuiltinSkillIds,
  loadOptionalSkillPackSkills,
} from "./skill-seed"

describe("skill-seed.ts（Epic #100/115 15 条核心包 + 可选题材扩展包懒加载）", () => {
  it("DEFAULT_BUILTIN_WRITING_SKILLS 收敛至 15 条核心技能，且 writing-skills.json 体积严格 < 40 KB", () => {
    expect(DEFAULT_BUILTIN_WRITING_SKILLS).toHaveLength(15)
    expect(getBuiltinSkillIds().size).toBe(15)
    const payloadBytes = Buffer.byteLength(
      JSON.stringify({ version: 1, skills: DEFAULT_BUILTIN_WRITING_SKILLS }),
      "utf8",
    )
    expect(payloadBytes).toBeLessThan(40 * 1024)
  })

  it("可选题材/工艺扩展包独立注册，且支持按需异步懒加载完整正文", async () => {
    expect(OPTIONAL_GENRE_SKILL_PACKS.map((p) => p.id)).toEqual([
      "extended-core",
      "genre-skillhub",
      "web-novel-craft",
    ])
    expect(OPTIONAL_GENRE_SKILL_PACKS.find((p) => p.id === "extended-core")?.skills).toHaveLength(9)
    expect(OPTIONAL_GENRE_SKILL_PACKS.find((p) => p.id === "genre-skillhub")?.skills).toHaveLength(99)
    expect(OPTIONAL_GENRE_SKILL_PACKS.find((p) => p.id === "web-novel-craft")?.skills).toHaveLength(51)
    expect(ALL_OPTIONAL_WRITING_SKILLS).toHaveLength(9 + 99 + 51)

    const craftLoaded = await loadOptionalSkillPackSkills("web-novel-craft")
    expect(craftLoaded).toHaveLength(51)
    expect(craftLoaded.find((s) => s.name === "longform-book-volume-outline")?.content).toContain("百万字长篇总纲与分卷大纲架构手册")

    const hubLoaded = await loadOptionalSkillPackSkills("genre-skillhub")
    expect(hubLoaded).toHaveLength(99)
    expect((hubLoaded.find((s) => s.name === "outline-master-builder")?.content.length ?? 0)).toBeGreaterThan(200)
  })
})
