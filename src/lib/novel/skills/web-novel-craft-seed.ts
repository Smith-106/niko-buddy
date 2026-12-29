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
import { WEB_NOVEL_CRAFT_LOADERS } from "./web-novel-craft-raw"
import {
  WEB_NOVEL_CRAFT_METADATA,
  type WebNovelCraftMetadataEntry,
} from "./web-novel-craft-metadata"

export { WEB_NOVEL_CRAFT_METADATA, type WebNovelCraftMetadataEntry }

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
  const mapped = rawStages
    .map((item) => STAGE_ALIASES[String(item).trim()])
    .filter((stage): stage is SkillStage => Boolean(stage))
  return mapped.length > 0 ? mapped : fallback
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

function buildCraftSkillFromMeta(entry: WebNovelCraftMetadataEntry, content?: string): UserSkill | null {
  const meta = FOLDER_META[entry.folder]
  if (!meta) return null
  return normalizeUserSkill({
    id: `craft:${entry.name}`,
    name: entry.name,
    description: entry.description,
    kind: meta.kind,
    stages: resolveCraftStages(entry.stages, meta.stages),
    modes: ["standard", "strict"],
    content: content ?? `# ${entry.name}\n\n${entry.description}`,
    source: "built-in",
    priority: meta.priority,
    tags: ["web-novel-craft", entry.folder, ...entry.tags],
    categoryId: resolveCraftCategoryId(entry.folder, entry.name, meta.categoryId),
  })
}

/**
 * 轻量元数据构造的 web-novel-craft 目录列表（不含正文，避免主 JS bundle 膨胀）。
 * 需要完整 Markdown 正文时请调用 `loadWebNovelCraftSkills()` 或 `loadWebNovelCraftSkillContent(nameOrId)`。
 */
export const DEFAULT_WEB_NOVEL_CRAFT_SKILLS: UserSkill[] = WEB_NOVEL_CRAFT_METADATA
  .map((entry) => buildCraftSkillFromMeta(entry))
  .filter((skill): skill is UserSkill => Boolean(skill))
  .sort((left, right) => left.id.localeCompare(right.id))

/** 按需懒加载单条 web-novel-craft 指南完整 Markdown 正文。 */
export async function loadWebNovelCraftSkillContent(nameOrId: string): Promise<string | null> {
  const normalized = nameOrId.startsWith("craft:") ? nameOrId.slice("craft:".length) : nameOrId
  const entry = WEB_NOVEL_CRAFT_METADATA.find((item) => item.name === normalized)
  if (!entry) return null
  const loader = WEB_NOVEL_CRAFT_LOADERS[entry.path]
  if (!loader) return null
  return loader()
}

/** 按需懒加载全部 51 条 web-novel-craft 指南（含完整 Markdown 正文）。 */
export async function loadWebNovelCraftSkills(): Promise<UserSkill[]> {
  const entries = Object.entries(WEB_NOVEL_CRAFT_LOADERS)
  const loaded = await Promise.all(
    entries.map(async ([filePath, loader]) => {
      const folder = filePath.replace(/\\/g, "/").match(/web-novel-craft\/([^/]+)\//)?.[1]
      const meta = folder ? FOLDER_META[folder] : undefined
      if (!folder || !meta) return null
      const content = await loader()
      const parsed = parseCraftFrontmatter(content)
      if (!parsed) return null
      return normalizeUserSkill({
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
      })
    }),
  )
  return loaded
    .filter((skill): skill is UserSkill => Boolean(skill))
    .sort((left, right) => left.id.localeCompare(right.id))
}
