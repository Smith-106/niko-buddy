// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"
import { runSkillsGet, runSkillsList } from "@/lib/mcp/skills-read-tools"
import { DEFAULT_SKILL_HUB_SKILLS } from "./skill-hub-seed"
import { DEFAULT_BUILTIN_WRITING_SKILLS, OPTIONAL_GENRE_SKILL_PACKS } from "./skill-seed"
import { SKILL_ROUTE_CATEGORY_IDS } from "./skill-route"
import { USER_SKILL_CONFIG_FILE, ensureBuiltinSkills, installOptionalSkillPackAsync, normalizeUserSkillConfig } from "./user-skill-store"
import { DEFAULT_WEB_NOVEL_CRAFT_SKILLS, loadWebNovelCraftSkillContent } from "./web-novel-craft-seed"

describe("web-novel-craft-seed", () => {
  it("loads all 51 craft guides across 7 subdirectories with valid metadata and unique craft:* ids", () => {
    expect(DEFAULT_WEB_NOVEL_CRAFT_SKILLS).toHaveLength(51)
    const ids = new Set(DEFAULT_WEB_NOVEL_CRAFT_SKILLS.map((skill) => skill.id))
    expect(ids.size).toBe(51)

    const folders = new Set<string>()
    for (const skill of DEFAULT_WEB_NOVEL_CRAFT_SKILLS) {
      expect(skill.id.startsWith("craft:")).toBe(true)
      expect(skill.source).toBe("built-in")
      expect(skill.description.length).toBeGreaterThan(0)
      expect(skill.content.length).toBeGreaterThan(0)
      expect(skill.tags).toContain("web-novel-craft")
      folders.add(skill.tags[1])
    }

    expect([...folders].sort()).toEqual([
      "_shared",
      "architecture",
      "editorial-deai",
      "genres",
      "scene-craft",
      "serialization-ops",
      "templates",
    ])

    const byName = new Map(DEFAULT_WEB_NOVEL_CRAFT_SKILLS.map((skill) => [skill.name, skill]))
    expect(byName.get("worldbuilding-constitution-guide")?.categoryId).toBe(SKILL_ROUTE_CATEGORY_IDS.worldbuilding)
    expect(byName.get("faction-conflict-matrix")?.categoryId).toBe(SKILL_ROUTE_CATEGORY_IDS.faction)
    expect(byName.get("power-system-balancing")?.categoryId).toBe(SKILL_ROUTE_CATEGORY_IDS.setting)
    expect(byName.get("timeline-canon-continuity")?.categoryId).toBe(SKILL_ROUTE_CATEGORY_IDS.foreshadowing)
    expect(byName.get("longform-book-volume-outline")?.categoryId).toBe(SKILL_ROUTE_CATEGORY_IDS.outline)
  })

  it("keeps DEFAULT_BUILTIN_WRITING_SKILLS lean (15 core skills) and registers the 51 guides in optional extension pack", () => {
    expect(DEFAULT_SKILL_HUB_SKILLS).toHaveLength(99)
    expect(DEFAULT_BUILTIN_WRITING_SKILLS).toHaveLength(15)
    const pack = OPTIONAL_GENRE_SKILL_PACKS.find((p) => p.id === "web-novel-craft")?.skills ?? []
    expect(pack).toHaveLength(51)
    for (const skill of DEFAULT_WEB_NOVEL_CRAFT_SKILLS) {
      expect(pack.some((item) => item.id === skill.id)).toBe(true)
      expect(DEFAULT_BUILTIN_WRITING_SKILLS.some((item) => item.id === skill.id)).toBe(false)
    }
  })

  it("surfaces guides via read-only MCP skills.list and skills.get with frontmatter stripped when pack is installed", async () => {
    const installedConfig = await installOptionalSkillPackAsync(
      ensureBuiltinSkills(normalizeUserSkillConfig(null)),
      "web-novel-craft",
    )
    const readFileText = async (path: string) => {
      if (path.endsWith(USER_SKILL_CONFIG_FILE)) return JSON.stringify(installedConfig)
      throw new Error("not found")
    }
    const listAll = await runSkillsList(
      "/project",
      { query: "web-novel-craft", limit: 100 },
      { readFileText },
    )
    expect(listAll.total).toBe(51)
    expect(listAll.returned).toBe(51)
    expect(listAll.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })

    const listZh = await runSkillsList(
      "/project",
      { query: "分卷大纲", limit: 20 },
      { readFileText },
    )
    expect(listZh.items.some((item) => item.id === "craft:longform-book-volume-outline")).toBe(true)

    const fetched = await runSkillsGet(
      "/project",
      { names: ["longform-book-volume-outline"], stripFrontmatter: true },
      { readFileText },
    )
    expect(fetched.returned).toBe(1)
    expect(fetched.skills[0].id).toBe("craft:longform-book-volume-outline")
    expect(fetched.skills[0].frontmatterStripped).toBe(true)
    expect(fetched.skills[0].content.startsWith("---")).toBe(false)
    expect(fetched.skills[0].content).toContain("百万字长篇总纲与分卷大纲架构手册")
    expect(fetched.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })

    const lazyBody = await loadWebNovelCraftSkillContent("longform-book-volume-outline")
    expect(lazyBody).toContain("百万字长篇总纲与分卷大纲架构手册")
    expect(await loadWebNovelCraftSkillContent("nonexistent-craft-guide")).toBeNull()
  })

  it("degrades cleanly to an empty list when parseFrontmatter is mocked with undefined or incomplete payloads", async () => {
    try {
      vi.resetModules()
      vi.doMock("@/lib/frontmatter", () => ({
        parseFrontmatter: () => undefined,
      }))
      const undefMod = await import("./web-novel-craft-seed")
      expect(await undefMod.loadWebNovelCraftSkills()).toEqual([])

      vi.resetModules()
      vi.doMock("@/lib/frontmatter", () => ({
        parseFrontmatter: () => ({ frontmatter: { title: "t" }, body: "", rawBlock: "" }),
      }))
      const incompleteMod = await import("./web-novel-craft-seed")
      expect(await incompleteMod.loadWebNovelCraftSkills()).toEqual([])

      vi.resetModules()
      vi.doMock("@/lib/frontmatter", () => ({
        parseFrontmatter: () => ({ frontmatter: { name: "n", description: 123 }, body: "", rawBlock: "" }),
      }))
      const badDescMod = await import("./web-novel-craft-seed")
      expect(await badDescMod.loadWebNovelCraftSkills()).toEqual([])

      vi.resetModules()
      vi.doMock("@/lib/frontmatter", () => ({
        parseFrontmatter: () => ({ frontmatter: { name: "n", description: "d", tags: "not-array" }, body: "", rawBlock: "" }),
      }))
      const badTagsMod = await import("./web-novel-craft-seed")
      expect(await badTagsMod.loadWebNovelCraftSkills()).toEqual([])
    } finally {
      vi.doUnmock("@/lib/frontmatter")
      vi.resetModules()
    }
  })
})
