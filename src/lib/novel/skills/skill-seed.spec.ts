import { describe, expect, it } from "vitest"
import {
  ALL_OPTIONAL_WRITING_SKILLS,
  DEFAULT_BUILTIN_WRITING_SKILLS,
  OPTIONAL_GENRE_SKILL_PACKS,
  getBuiltinSkillIds,
  getOptionalSkillPackSkills,
} from "./skill-seed"

describe("skill-seed.ts（Epic #100 15 条核心包 + 可选题材扩展包）", () => {
  it("DEFAULT_BUILTIN_WRITING_SKILLS 收敛至 15 条精选核心技能，序列化体积显著低于旧版 719 KB", () => {
    expect(DEFAULT_BUILTIN_WRITING_SKILLS).toHaveLength(15)
    expect(getBuiltinSkillIds().size).toBe(15)
    const serializedBytes = Buffer.byteLength(JSON.stringify(DEFAULT_BUILTIN_WRITING_SKILLS), "utf8")
    expect(serializedBytes).toBeLessThan(65_000)
  })

  it("可选题材/工艺扩展包独立注册，不污染默认核心包", () => {
    expect(OPTIONAL_GENRE_SKILL_PACKS.map((p) => p.id)).toEqual([
      "extended-core",
      "genre-skillhub",
      "web-novel-craft",
    ])
    expect(getOptionalSkillPackSkills("extended-core")).toHaveLength(9)
    expect(getOptionalSkillPackSkills("genre-skillhub")).toHaveLength(99)
    expect(getOptionalSkillPackSkills("web-novel-craft")).toHaveLength(51)
    expect(ALL_OPTIONAL_WRITING_SKILLS).toHaveLength(9 + 99 + 51)
  })
})
