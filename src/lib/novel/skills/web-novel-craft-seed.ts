// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { parseFrontmatter } from "@/lib/frontmatter"
import {
  normalizeUserSkill,
  type SkillKind,
  type SkillStage,
  type UserSkill,
} from "./skill-library"
import { SKILL_ROUTE_CATEGORY_IDS } from "./skill-route"

interface CraftFolderMeta {
  kind: SkillKind[]
  stages: SkillStage[]
  priority: number
  categoryId: string
}

const FOLDER_META: Record<string, CraftFolderMeta> = {
  _shared: {
    kind: ["knowledge", "structure"],
    stages: ["planning", "review"],
    priority: 50,
    categoryId: SKILL_ROUTE_CATEGORY_IDS.outline,
  },
  architecture: {
    kind: ["planning", "structure"],
    stages: ["planning", "review"],
    priority: 52,
    categoryId: SKILL_ROUTE_CATEGORY_IDS.outline,
  },
  "editorial-deai": {
    kind: ["review", "rewrite"],
    stages: ["review", "rewrite"],
    priority: 54,
    categoryId: SKILL_ROUTE_CATEGORY_IDS.writing,
  },
  genres: {
    kind: ["knowledge", "planning"],
    stages: ["planning"],
    priority: 56,
    categoryId: SKILL_ROUTE_CATEGORY_IDS.topic,
  },
  "scene-craft": {
    kind: ["style", "structure"],
    stages: ["drafting"],
    priority: 58,
    categoryId: SKILL_ROUTE_CATEGORY_IDS.writing,
  },
  "serialization-ops": {
    kind: ["planning", "review"],
    stages: ["planning", "review"],
    priority: 60,
    categoryId: SKILL_ROUTE_CATEGORY_IDS.outline,
  },
  templates: {
    kind: ["knowledge", "planning"],
    stages: ["planning"],
    priority: 62,
    categoryId: SKILL_ROUTE_CATEGORY_IDS.setting,
  },
}

const STAGE_ALIASES: Record<string, SkillStage> = {
  planning: "planning",
  drafting: "drafting",
  writing: "drafting",
  review: "review",
  rewrite: "rewrite",
  output: "output",
}

const webNovelCraftModules = import.meta.glob("../../../../skills/web-novel-craft/**/*.md", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>

function resolveCraftCategoryId(folder: string, name: string, fallback: string): string {
  if (folder !== "architecture") return fallback
  if (name.includes("worldbuilding")) return SKILL_ROUTE_CATEGORY_IDS.worldbuilding
  if (name.includes("faction")) return SKILL_ROUTE_CATEGORY_IDS.faction
  if (name.includes("power")) return SKILL_ROUTE_CATEGORY_IDS.setting
  if (name.includes("timeline")) return SKILL_ROUTE_CATEGORY_IDS.foreshadowing
  return fallback
}

function resolveCraftStages(rawStages: unknown, fallback: SkillStage[]): SkillStage[] {
  if (!Array.isArray(rawStages)) return fallback
  return rawStages.map((item) => STAGE_ALIASES[String(item).trim()])
}

function parseCraftFrontmatter(content: string): {
  name: string
  description: string
  tags: string[]
  stages: unknown
} | null {
  // mock 兼容：spec 可能 mock parseFrontmatter 返回 undefined 或缺少字段的桩对象。
  const { frontmatter } = parseFrontmatter(content) ?? { frontmatter: null }
  if (
    !frontmatter ||
    typeof frontmatter.name !== "string" ||
    typeof frontmatter.description !== "string" ||
    !Array.isArray(frontmatter.tags)
  ) {
    return null
  }
  return {
    name: frontmatter.name.trim(),
    description: frontmatter.description.trim(),
    tags: frontmatter.tags.map((tag) => String(tag).trim()),
    stages: frontmatter.stages,
  }
}

export const DEFAULT_WEB_NOVEL_CRAFT_SKILLS: UserSkill[] = Object.entries(webNovelCraftModules)
  .flatMap(([filePath, content]) => {
    const folder = filePath.replace(/\\/g, "/").match(/web-novel-craft\/([^/]+)\//)![1]
    const meta = FOLDER_META[folder]
    const parsed = parseCraftFrontmatter(content)
    if (!parsed) return []
    return [
      normalizeUserSkill({
        id: `craft:${parsed.name}`,
        name: parsed.name,
        description: parsed.description,
        kind: meta.kind,
        stages: resolveCraftStages(parsed.stages, meta.stages),
        modes: ["standard", "strict"],
        content,
        source: "built-in",
        priority: meta.priority,
        tags: ["web-novel-craft", folder, ...parsed.tags],
        categoryId: resolveCraftCategoryId(folder, parsed.name, meta.categoryId),
      }),
    ]
  })
  .sort((left, right) => left.id.localeCompare(right.id))
