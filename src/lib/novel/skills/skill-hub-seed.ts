import { normalizeUserSkill, type SkillKind, type SkillStage, type UserSkill } from "./skill-library"
import { SKILL_ROUTE_CATEGORY_IDS } from "./skill-route"
import { validateSkillRouteRegistry } from "./skill-route-registry"
import { parseFrontmatter } from "@/lib/frontmatter"
import { SKILL_HUB_METADATA, type SkillHubMetadataEntry } from "./skill-hub-metadata"

export { SKILL_HUB_METADATA, type SkillHubMetadataEntry }

/**
 * Phase 3 Wave 3C：按需懒加载映射（eager: false），避免将 99 份 SkillHub SKILL.md
 * 正文打入主 JS bundle；路由校验与目录列表由轻量 `SKILL_HUB_METADATA` 提供。
 */
function getSkillHubModuleLoaders(): Record<string, () => Promise<string>> {
  try {
    const globbed = import.meta.glob("../../../../skills/SkillHub/**/SKILL.md", {
      eager: false,
      query: "?raw",
      import: "default",
    }) as Record<string, () => Promise<string>>
    if (Object.keys(globbed).length > 0) return globbed
  } catch (err) {
    console.warn("[skill-hub-seed] import.meta.glob unavailable, falling back to fs loader", err)
  }
  return {}
}

const skillHubModuleLoaders = getSkillHubModuleLoaders()

async function readSkillHubFileFromFs(globKey: string): Promise<string | null> {
  /* v8 ignore start -- 运行时分区：Vite bundle 下上方 lazy glob 恒非空，仅 Node/tsx 脚本运行时走此 fs 兜底。 */
  try {
    const { readFile } = await import("node:fs/promises")
    const targetUrl = new URL(globKey, import.meta.url)
    return await readFile(targetUrl, "utf8")
  } catch (err) {
    console.warn("[skill-hub-seed] fs fallback unavailable for SkillHub entry", { globKey, err })
    return null
  }
  /* v8 ignore stop */
}

// 收敛 canonical frontmatter（arch-risk W3）——私有 regex → parseFrontmatter
// （BOM/容错由 canonical locateFrontmatterBlock 统一处理，不再手写 \\uFEFF regex）。
function parseSkillFrontmatter(content: string): {
  name: string
  description: string
} | null {
  // mock 兼容：spec 可能 mock parseFrontmatter 返回 undefined（review-center-
  // sidebar-panel.spec 顶层 mock 拦截共享模块）。防御性解构降级 null。
  const { frontmatter } = parseFrontmatter(content) ?? { frontmatter: null }
  if (!frontmatter) return null
  const name = (frontmatter.name as string | undefined)?.trim()
  const description = (frontmatter.description as string | undefined)?.trim()
  if (!name || !description) return null
  return { name, description }
}

function getSkillHubFolder(path: string): string {
  return path.replace(/\\/g, "/").match(/SkillHub\/([^/]+)\//)?.[1] ?? ""
}

function getSkillRouteCategory(path: string, name: string): string {
  const folder = getSkillHubFolder(path)
  if (folder === "DagangSkill") return SKILL_ROUTE_CATEGORY_IDS.outline
  if (folder === "ZhanggangSkill") return SKILL_ROUTE_CATEGORY_IDS.outline
  if (folder === "QualitySkill") return SKILL_ROUTE_CATEGORY_IDS.outline
  if (folder === "TicaiSkill") return SKILL_ROUTE_CATEGORY_IDS.topic
  if (folder === "JueseSkill") return SKILL_ROUTE_CATEGORY_IDS.character
  if (folder === "ZhengwenSkill") return SKILL_ROUTE_CATEGORY_IDS.writing
  if (folder === "SheDingSkill") {
    if (name.includes("world-rules")) return SKILL_ROUTE_CATEGORY_IDS.worldbuilding
    if (name.includes("faction")) return SKILL_ROUTE_CATEGORY_IDS.faction
    if (name.includes("foreshadowing")) return SKILL_ROUTE_CATEGORY_IDS.foreshadowing
    if (name.includes("power")) return SKILL_ROUTE_CATEGORY_IDS.setting
    if (name.includes("map")) return SKILL_ROUTE_CATEGORY_IDS.map
    return SKILL_ROUTE_CATEGORY_IDS.setting
  }
  return ""
}

function getSkillShape(path: string): {
  kind: SkillKind[]
  stages: SkillStage[]
  priority: number
} {
  const folder = getSkillHubFolder(path)
  if (folder === "DagangSkill") {
    return { kind: ["planning", "structure"], stages: ["planning", "output"], priority: 12 }
  }
  if (folder === "ZhanggangSkill") {
    return { kind: ["planning", "structure"], stages: ["planning", "output"], priority: 14 }
  }
  if (folder === "TicaiSkill") {
    return { kind: ["knowledge", "planning"], stages: ["planning"], priority: 18 }
  }
  if (folder === "QualitySkill") {
    return { kind: ["planning", "review", "output"], stages: ["planning", "review", "output"], priority: 16 }
  }
  if (folder === "ZhengwenSkill") {
    return { kind: ["style", "output"], stages: ["drafting", "output"], priority: 28 }
  }
  return { kind: ["knowledge", "structure"], stages: ["planning"], priority: 24 }
}

function buildSkillHubSkill(path: string, name: string, description: string, content: string): UserSkill {
  const shape = getSkillShape(path)
  return normalizeUserSkill({
    id: `skillhub:${name}`,
    name,
    description,
    kind: shape.kind,
    stages: shape.stages,
    modes: ["standard", "strict"],
    content,
    source: "built-in",
    priority: shape.priority,
    tags: [getSkillHubFolder(path), name],
    categoryId: getSkillRouteCategory(path, name),
  })
}

/**
 * 轻量元数据构造的 SkillHub 技能目录（不含 99 份完整 Markdown 正文，避免打入主 JS bundle）。
 * 需要加载完整正文时请调用 `loadSkillHubSkills()` 或 `loadSkillHubSkillContent(nameOrId)`。
 */
export const DEFAULT_SKILL_HUB_SKILLS: UserSkill[] = SKILL_HUB_METADATA
  .map((entry) =>
    buildSkillHubSkill(
      entry.path,
      entry.name,
      entry.description,
      `# ${entry.name}\n\n${entry.description}`,
    ),
  )
  .sort((left, right) => left.id.localeCompare(right.id))

/** 按需懒加载单条 SkillHub 技能的完整 SKILL.md 正文。 */
export async function loadSkillHubSkillContent(nameOrId: string): Promise<string | null> {
  const normalized = nameOrId.startsWith("skillhub:") ? nameOrId.slice("skillhub:".length) : nameOrId
  const entry = SKILL_HUB_METADATA.find((item) => item.name === normalized)
  if (!entry) return null
  const loader = skillHubModuleLoaders[entry.path]
  if (loader) return loader()
  return readSkillHubFileFromFs(entry.path)
}

/** 按需懒加载全部 SkillHub 技能（含完整 SKILL.md 正文，实时校验 frontmatter）。 */
export async function loadSkillHubSkills(): Promise<UserSkill[]> {
  const loaded = await Promise.all(
    SKILL_HUB_METADATA.map(async (entry) => {
      const loader = skillHubModuleLoaders[entry.path]
      const content = loader ? await loader() : await readSkillHubFileFromFs(entry.path)
      if (!content) return null
      const parsed = parseSkillFrontmatter(content)
      if (!parsed) return null
      return buildSkillHubSkill(entry.path, parsed.name, parsed.description, content)
    }),
  )
  return loaded
    .filter((skill): skill is UserSkill => Boolean(skill))
    .sort((left, right) => left.id.localeCompare(right.id))
}

const SKILL_ROUTE_REGISTRY_MISSING_NAMES = validateSkillRouteRegistry(SKILL_HUB_METADATA)

if (SKILL_ROUTE_REGISTRY_MISSING_NAMES.length > 0) {
  // ISS-20260709-050: 脱敏 — 名称清单非密钥但仍收敛为计数+清单字符串（禁错误对象透出）。
  console.error(
    "Skill 路由注册表包含不存在的 SkillHub 名称：",
    `${SKILL_ROUTE_REGISTRY_MISSING_NAMES.length} missing: ${SKILL_ROUTE_REGISTRY_MISSING_NAMES.join(", ")}`,
  )
}
