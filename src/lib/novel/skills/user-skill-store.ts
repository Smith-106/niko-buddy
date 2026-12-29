import { readFile, writeFileAtomic, listDirectory, createDirectory } from "@/commands/fs"
import { join,} from "@tauri-apps/api/path"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  normalizeUserSkill,
  type SkillCategory,
  type SkillKind,
  type SkillMode,
  type SkillStage,
  type UserSkill,
} from "@/lib/novel/skills/skill-library"
import {
  ALL_OPTIONAL_WRITING_SKILLS,
  DEFAULT_BUILTIN_WRITING_SKILLS,
  OPTIONAL_GENRE_SKILL_PACKS,
  getBuiltinSkillIds,
  getOptionalSkillPackSkills,
  loadOptionalSkillPackSkills,
  type OptionalSkillPackId,
} from "./skill-seed"
import {
  DEFAULT_SKILL_ROUTE_CATEGORIES,
  inferSkillRoute,
  SKILL_ROUTE_CATEGORY_IDS,
} from "./skill-route"
import {
  exportSkillToSkillMd,
  importSkillFromSkillMd,
  type SkillMdExportOptions,
  type SkillMdImportOptions,
} from "./skill-md-exporter"

// G7 (39 号修复): 配置迁入 .niko-buddy/ 治理目录; 旧根路径回退 + 惰性迁移。
export const USER_SKILL_CONFIG_FILE = ".niko-buddy/writing-skills.json"
const USER_SKILL_LEGACY_ROOT_FILE = "writing-skills.json"

export interface UserSkillConfig {
  version: 1
  selectedSkillId: string | null
  disabledSkillIds: string[]
  skills: UserSkill[]
  categories: SkillCategory[]
}

function uniqueStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const result: string[] = []
  for (const value of values) {
    if (typeof value !== "string") continue
    const trimmed = value.trim()
    if (trimmed && !result.includes(trimmed)) {
      result.push(trimmed)
    }
  }
  return result
}

function normalizeSkillCategory(value: unknown): SkillCategory | null {
  if (!value || typeof value !== "object") return null
  const raw = value as Partial<SkillCategory>
  if (typeof raw.id !== "string" || !raw.id.trim()) return null
  if (typeof raw.name !== "string" || !raw.name.trim()) return null
  return {
    id: raw.id.trim(),
    name: raw.name.trim(),
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : undefined,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : undefined,
  }
}

/**
 * 受信任内置技能真源表（核心 15 条 + 可选扩展包注册表）。
 * 绝不盲信项目 JSON 中的 `source: "built-in"`：仅当 ID、名称与正文严格匹配受信任内置真源（或本运行时由应用内打包资源懒加载验证过的完整正文）时才允许保留 `built-in`，
 * 否则一律降级为 `project` 以强制走 DISC-010 不可信围栏与 Layer-8 注入审计。
 */
const TRUSTED_BUILTIN_REGISTRY: Map<string, { name: string; contents: Set<string> }> = (() => {
  const map = new Map<string, { name: string; contents: Set<string> }>()
  for (const skill of [...DEFAULT_BUILTIN_WRITING_SKILLS, ...ALL_OPTIONAL_WRITING_SKILLS]) {
    map.set(skill.id, {
      name: skill.name.trim(),
      contents: new Set([skill.content.trim()]),
    })
  }
  return map
})()

const OPTIONAL_PACK_ID_BY_SKILL_ID: Map<string, OptionalSkillPackId> = (() => {
  const map = new Map<string, OptionalSkillPackId>()
  for (const pack of OPTIONAL_GENRE_SKILL_PACKS) {
    if (pack.id === "extended-core") continue
    for (const skill of pack.skills) {
      map.set(skill.id, pack.id)
    }
  }
  return map
})()

const hydratedOptionalPackIds = new Set<OptionalSkillPackId>()

function registerTrustedBundledSkills(skills: readonly UserSkill[]): void {
  for (const skill of skills) {
    if (skill.source !== "built-in") continue
    const entry = TRUSTED_BUILTIN_REGISTRY.get(skill.id)
    if (entry) {
      entry.contents.add(skill.content.trim())
    }
  }
}

/**
 * 重启冷加载阶段按需补载可选扩展包的完整内置正文进 TRUSTED_BUILTIN_REGISTRY，
 * 避免合法安装的 SkillHub / WebNovelCraft 内置技能在重启后被误降级为 project，
 * 同时保持对伪造 ID 或篡改正文的 fail-safe 降级拦截。
 */
async function hydrateTrustedOptionalPacksForRawConfig(value: unknown): Promise<void> {
  if (!value || typeof value !== "object") return
  const rawSkills = (value as { skills?: unknown }).skills
  if (!Array.isArray(rawSkills)) return
  const packsToLoad = new Set<OptionalSkillPackId>()
  for (const item of rawSkills) {
    if (!item || typeof item !== "object") continue
    const raw = item as Partial<UserSkill>
    if (raw.source !== "built-in") continue
    const rawId = typeof raw.id === "string" ? raw.id.trim() : ""
    const rawContent = typeof raw.content === "string" ? raw.content.trim() : ""
    const trusted = rawId ? TRUSTED_BUILTIN_REGISTRY.get(rawId) : undefined
    if (!trusted || trusted.contents.has(rawContent)) continue
    const packId = OPTIONAL_PACK_ID_BY_SKILL_ID.get(rawId)
    if (packId && !hydratedOptionalPackIds.has(packId)) {
      packsToLoad.add(packId)
    }
  }
  if (packsToLoad.size === 0) return
  await Promise.all(
    [...packsToLoad].map(async (packId) => {
      try {
        const packSkills = await loadOptionalSkillPackSkills(packId)
        registerTrustedBundledSkills(packSkills)
        hydratedOptionalPackIds.add(packId)
      } catch (err) {
        logger.warn("user-skill-store", "failed to hydrate optional built-in pack for trust verification", {
          packId,
          error: toErrorMessage(err),
        })
      }
    }),
  )
}

function resolveTrustedSkillSource(raw: Partial<UserSkill>): UserSkill["source"] {
  if (raw.source === "linked") return "linked"
  if (raw.source === "project") return "project"
  if (raw.source === "uploaded") return "uploaded"
  if (raw.source === "built-in") {
    const rawId = typeof raw.id === "string" ? raw.id.trim() : ""
    const rawName = typeof raw.name === "string" ? raw.name.trim() : ""
    const rawContent = typeof raw.content === "string" ? raw.content.trim() : ""
    const trusted = rawId ? TRUSTED_BUILTIN_REGISTRY.get(rawId) : undefined
    if (trusted && rawName === trusted.name && trusted.contents.has(rawContent)) {
      return "built-in"
    }
    logger.warn("user-skill-store", "downgraded untrusted or tampered built-in skill claim to project scope", {
      skillId: rawId || "(missing)",
      name: rawName,
    })
    return "project"
  }
  return "uploaded"
}

function normalizeWritingSkill(value: unknown): UserSkill | null {
  if (!value || typeof value !== "object") return null
  const raw = value as Partial<UserSkill>
  if (typeof raw.name !== "string" || !raw.name.trim()) return null
  const isLinked = raw.source === "linked"
  if (!isLinked) {
    if (typeof raw.content !== "string" || !raw.content.trim()) return null
  }
  return normalizeUserSkill({
    ...raw,
    source: resolveTrustedSkillSource(raw),
    content: typeof raw.content === "string" ? raw.content : "",
  })
}

function mergeDefaultSkillCategories(categories: SkillCategory[]): SkillCategory[] {
  const byId = new Map(categories.map((category) => [category.id, category]))
  const merged = [...categories]
  for (const defaultCategory of DEFAULT_SKILL_ROUTE_CATEGORIES) {
    if (!byId.has(defaultCategory.id)) {
      merged.push(defaultCategory)
    }
  }
  return merged
}

function assignDefaultCategory(skill: UserSkill, categoryIds: Set<string>): UserSkill {
  if (skill.categoryId && categoryIds.has(skill.categoryId)) return skill
  const route = inferSkillRoute(skill)
  if (!route) return skill
  return {
    ...skill,
    categoryId: SKILL_ROUTE_CATEGORY_IDS[route],
  }
}

export function normalizeUserSkillConfig(value: unknown): UserSkillConfig {
  const raw = value && typeof value === "object" ? value as Partial<UserSkillConfig> : {}
  const skills = Array.isArray(raw.skills)
    ? raw.skills
      .map(normalizeWritingSkill)
      .filter((skill): skill is UserSkill => Boolean(skill))
      .filter((skill, index, all) => all.findIndex((item) => item.id === skill.id) === index)
    : []
  const categories = Array.isArray(raw.categories)
    ? raw.categories
      .map(normalizeSkillCategory)
      .filter((cat): cat is SkillCategory => Boolean(cat))
      .filter((cat, index, all) => all.findIndex((item) => item.id === cat.id) === index)
    : []
  const categoryIds = new Set(categories.map((cat) => cat.id))
  const normalizedSkills = skills.map((skill) => ({
    ...skill,
    categoryId: skill.categoryId && categoryIds.has(skill.categoryId) ? skill.categoryId : "",
  }))
  const skillIds = new Set(normalizedSkills.map((skill) => skill.id))
  const selectedSkillId = typeof raw.selectedSkillId === "string" && skillIds.has(raw.selectedSkillId)
    ? raw.selectedSkillId
    : normalizedSkills[0]?.id ?? null
  return {
    version: 1,
    selectedSkillId,
    disabledSkillIds: uniqueStrings(raw.disabledSkillIds),
    skills: normalizedSkills,
    categories,
  }
}

export function createBlankWritingSkill(config: UserSkillConfig, now = Date.now()): UserSkillConfig {
  const skill = normalizeUserSkill({
    id: `skill:${now}`,
    name: "新建写作技能",
    description: "",
    kind: ["structure", "planning"],
    stages: ["planning", "drafting"],
    modes: ["standard", "strict"],
    content: [
      "# 写作 Skill",
      "",
      "## 使用场景",
      "",
      "说明这个 Skill 适合哪些写作任务。",
      "",
      "## 执行规则",
      "",
      "写下具体规则，例如三次转折、四次信息冲击、章节结尾钩子等。",
      "",
      "## 输出要求",
      "",
      "只让 AI 将本 Skill 用于内部写作决策，不要在最终正文中解释 Skill。",
    ].join("\n"),
    source: "uploaded",
    createdAt: now,
    updatedAt: now,
  })
  return normalizeUserSkillConfig({
    ...config,
    selectedSkillId: skill.id,
    skills: [skill, ...config.skills],
  })
}

export function importWritingSkill(
  config: UserSkillConfig,
  params: { name: string; content: string; description?: string },
  now = Date.now(),
): UserSkillConfig {
  const { name, content, description } = params
  const trimmedName = name.trim()
  const trimmedContent = content.trim()
  if (!trimmedName || !trimmedContent) return config

  const skill = normalizeUserSkill({
    id: `skill:${now}`,
    name: trimmedName,
    description: description?.trim() ?? "",
    kind: ["style", "structure"],
    stages: ["planning", "drafting"],
    modes: ["standard", "strict"],
    content: trimmedContent,
    source: "uploaded",
    createdAt: now,
    updatedAt: now,
  })
  return normalizeUserSkillConfig({
    ...config,
    selectedSkillId: skill.id,
    skills: [skill, ...config.skills],
  })
}

function isFileByPath(path: string): boolean {
  const lower = path.toLowerCase()
  return lower.endsWith(".md") || lower.endsWith(".txt") || lower.endsWith(".json")
}

const MAX_LINKED_DOCS_CHARS = 16000
export const USER_ASSET_ROOT_TOKEN = "${USER_ASSET_ROOT}"
export const PROJECT_ROOT_TOKEN = "${PROJECT_ROOT}"

export interface LoadLinkedSkillOptions {
  projectPath?: string
  userAssetRoot?: string
}

async function resolveLinkedSkillPath(rawPath: string, options?: LoadLinkedSkillOptions): Promise<string> {
  let resolved = rawPath.trim()
  if (resolved.includes(PROJECT_ROOT_TOKEN) && options?.projectPath) {
    resolved = resolved.split(PROJECT_ROOT_TOKEN).join(options.projectPath.replace(/[\\/]+$/, ""))
  }
  if (resolved.includes(USER_ASSET_ROOT_TOKEN)) {
    let assetRoot = options?.userAssetRoot?.replace(/[\\/]+$/, "")
    if (!assetRoot) {
      try {
        const { appDataDir } = await import("@tauri-apps/api/path")
        const base = await appDataDir()
        assetRoot = await join(base, ".niko-buddy", "user-assets")
      } catch (err) {
        logger.warn("user-skill-store", "resolve appDataDir for user-assets failed", { error: toErrorMessage(err) })
        assetRoot = ""
      }
    }
    if (assetRoot) {
      resolved = resolved.split(USER_ASSET_ROOT_TOKEN).join(assetRoot.replace(/[\\/]+$/, ""))
    }
  }
  return resolved
}

export async function loadLinkedSkillContent(
  skill: UserSkill,
  options?: LoadLinkedSkillOptions,
): Promise<string> {
  if (skill.source !== "linked" || !skill.linkedPath) {
    return skill.content
  }

  const linkedPath = await resolveLinkedSkillPath(skill.linkedPath, options)
  const isFile = isFileByPath(linkedPath)

  try {
    if (isFile) {
      const fileText = await readFile(linkedPath)
      return fileText.trim() ? fileText : (skill.contentCache ?? "")
    }

    const skillMdPath = await join(linkedPath, "SKILL.md")
    let content = await readFile(skillMdPath)

    try {
      const docsPath = await join(linkedPath, "docs")
      const files = await listDirectory(docsPath)
      const mdFiles = files.filter((f) => f.name.toLowerCase().endsWith(".md") && !f.is_dir)
      if (mdFiles.length > 0) {
        const docContents: string[] = []
        let totalDocChars = 0
        for (const file of mdFiles) {
          if (totalDocChars >= MAX_LINKED_DOCS_CHARS) break
          const filePath = await join(docsPath, file.name)
          try {
            const docContent = await readFile(filePath)
            const remaining = MAX_LINKED_DOCS_CHARS - totalDocChars
            if (docContent.length > remaining) {
              docContents.push(`${docContent.slice(0, remaining)}\n…（附加文档已按 ${MAX_LINKED_DOCS_CHARS} 字上限截断）`)
              totalDocChars = MAX_LINKED_DOCS_CHARS
            } else {
              docContents.push(docContent)
              totalDocChars += docContent.length
            }
          } catch {
            logger.warn("user-skill-store", "user-skill-store: 读取附加文档/技能目录失败跳过（吞错已标记）")
          }
        }
        if (docContents.length > 0) {
          content += `\n---\n# 附加文档\n---\n\n${docContents.join("\n\n---\n\n")}`
        }
      }
    } catch {
      logger.warn("user-skill-store", "user-skill-store: 读取附加文档/技能目录失败跳过（吞错已标记）")
    }

    return content.trim() ? content : (skill.contentCache ?? "")
  } catch (err) {
    logger.warn("user-skill-store", "loadLinkedSkillContent failed, fallback to cache", { skillId: skill.id, error: toErrorMessage(err) })
    return skill.contentCache ?? ""
  }
}

/**
 * Phase 2：按 id 做 upsert 合并技能列表（解决重复导入时 first-wins 丢弃新版本的问题）。
 */
export function upsertWritingSkills(
  config: UserSkillConfig,
  incomingSkills: readonly UserSkill[],
): UserSkillConfig {
  if (incomingSkills.length === 0) return config
  const incomingById = new Map<string, UserSkill>()
  for (const item of incomingSkills) {
    incomingById.set(item.id, item)
  }
  const mergedSkills = config.skills.map((existing) => {
    const replacement = incomingById.get(existing.id)
    if (!replacement) return existing
    incomingById.delete(existing.id)
    return replacement
  })
  for (const fresh of incomingById.values()) {
    mergedSkills.push(fresh)
  }
  return normalizeUserSkillConfig({
    ...config,
    skills: mergedSkills,
  })
}

/**
 * Phase 2：将 linked / built-in 技能一键复制为独立可编辑的 uploaded 技能。
 */
export function cloneSkillAsEditable(
  config: UserSkillConfig,
  skillId: string,
  resolvedContent: string,
  now = Date.now(),
): { config: UserSkillConfig; cloned: UserSkill | null } {
  const source = config.skills.find((s) => s.id === skillId)
  const content = (resolvedContent || source?.content || source?.contentCache || "").trim()
  if (!source || !content) return { config, cloned: null }
  const cloned = normalizeUserSkill({
    ...source,
    id: `skill:${now}`,
    name: `${source.name}（可编辑副本）`,
    content,
    source: "uploaded",
    linkedPath: undefined,
    contentCache: undefined,
    createdAt: now,
    updatedAt: now,
  })
  return {
    cloned,
    config: normalizeUserSkillConfig({
      ...config,
      selectedSkillId: cloned.id,
      skills: [cloned, ...config.skills],
    }),
  }
}

export async function loadAllLinkedSkillsContent(config: UserSkillConfig): Promise<UserSkillConfig> {
  const linkedSkills = config.skills.filter((s) => s.source === "linked")
  if (linkedSkills.length === 0) {
    return config
  }

  const contents = await Promise.all(
    linkedSkills.map((skill) => loadLinkedSkillContent(skill))
  )

  const contentMap = new Map<string, string>()
  linkedSkills.forEach((skill, index) => {
    contentMap.set(skill.id, contents[index])
  })

  const updatedSkills = config.skills.map((skill) => {
    const content = contentMap.get(skill.id)
    if (content !== undefined) {
      return { ...skill, content }
    }
    return skill
  })

  return {
    ...config,
    skills: updatedSkills,
  }
}

export function updateWritingSkill(
  config: UserSkillConfig,
  skillId: string,
  patch: Partial<Pick<UserSkill, "name" | "description" | "kind" | "stages" | "modes" | "content" | "priority" | "tags" | "categoryId">>,
  now = Date.now(),
): UserSkillConfig {
  return normalizeUserSkillConfig({
    ...config,
    skills: config.skills.map((skill) =>
      skill.id === skillId
        ? normalizeUserSkill({
          ...skill,
          ...patch,
          id: skill.id,
          source: skill.source,
          updatedAt: now,
        })
        : skill,
    ),
  })
}

export function touchSkillUsage(
  config: UserSkillConfig,
  skillId: string,
  now = Date.now(),
): UserSkillConfig {
  const skill = config.skills.find((s) => s.id === skillId)
  if (!skill || skill.source === "built-in") return config
  return normalizeUserSkillConfig({
    ...config,
    skills: config.skills.map((s) =>
      s.id === skillId
        ? normalizeUserSkill({ ...s, updatedAt: now })
        : s,
    ),
  })
}

export function setWritingSkillEnabled(
  config: UserSkillConfig,
  skillId: string,
  enabled: boolean,
): UserSkillConfig {
  const disabledSkillIds = enabled
    ? config.disabledSkillIds.filter((id) => id !== skillId)
    : [...new Set([...config.disabledSkillIds, skillId])]
  return normalizeUserSkillConfig({ ...config, disabledSkillIds })
}

export function deleteWritingSkill(config: UserSkillConfig, skillId: string): UserSkillConfig {
  const builtinIds = getBuiltinSkillIds()
  if (builtinIds.has(skillId)) return config
  const skills = config.skills.filter((skill) => skill.id !== skillId)
  return normalizeUserSkillConfig({
    ...config,
    selectedSkillId: config.selectedSkillId === skillId ? skills[0]?.id ?? null : config.selectedSkillId,
    disabledSkillIds: config.disabledSkillIds.filter((id) => id !== skillId),
    skills,
  })
}

export function createSkillCategory(
  config: UserSkillConfig,
  name: string,
  now = Date.now(),
): UserSkillConfig {
  const trimmedName = name.trim()
  if (!trimmedName) return config
  const category: SkillCategory = {
    id: `cat:${now}`,
    name: trimmedName,
    createdAt: now,
    updatedAt: now,
  }
  return normalizeUserSkillConfig({
    ...config,
    categories: [...config.categories, category],
  })
}

export function renameSkillCategory(
  config: UserSkillConfig,
  categoryId: string,
  newName: string,
  now = Date.now(),
): UserSkillConfig {
  const trimmedName = newName.trim()
  if (!trimmedName) return config
  return normalizeUserSkillConfig({
    ...config,
    categories: config.categories.map((cat) =>
      cat.id === categoryId
        ? { ...cat, name: trimmedName, updatedAt: now }
        : cat,
    ),
  })
}

export function deleteSkillCategory(
  config: UserSkillConfig,
  categoryId: string,
): UserSkillConfig {
  const skills = config.skills.map((skill) =>
    skill.categoryId === categoryId
      ? { ...skill, categoryId: "" }
      : skill,
  )
  return normalizeUserSkillConfig({
    ...config,
    skills,
    categories: config.categories.filter((cat) => cat.id !== categoryId),
  })
}

export function reorderSkillCategories(
  config: UserSkillConfig,
  fromIndex: number,
  toIndex: number,
): UserSkillConfig {
  const categories = [...config.categories]
  const [moved] = categories.splice(fromIndex, 1)
  categories.splice(toIndex, 0, moved)
  return normalizeUserSkillConfig({
    ...config,
    categories,
  })
}

export function moveSkillToCategory(
  config: UserSkillConfig,
  skillId: string,
  categoryId: string,
): UserSkillConfig {
  return normalizeUserSkillConfig({
    ...config,
    skills: config.skills.map((skill) =>
      skill.id === skillId
        ? { ...skill, categoryId }
        : skill,
    ),
  })
}

export function resolveEnabledWritingSkills(config: UserSkillConfig): UserSkill[] {
  const disabled = new Set(config.disabledSkillIds)
  return config.skills.filter((skill) => !disabled.has(skill.id))
}

export async function loadUserSkillConfig(projectPath: string | null | undefined): Promise<UserSkillConfig> {
  if (!projectPath) return ensureBuiltinSkills(normalizeUserSkillConfig(null))
  const configPath = await join(projectPath, USER_SKILL_CONFIG_FILE)
  try {
    const content = await readFile(configPath)
    const parsed: unknown = JSON.parse(content)
    await hydrateTrustedOptionalPacksForRawConfig(parsed)
    return ensureBuiltinSkills(normalizeUserSkillConfig(parsed))
  } catch (err) {
    // 新路径缺失, 尝试旧根路径回退 + 惰性迁移
    logger.warn("user-skill-store", "load writing-skills.json failed, trying legacy root path", { configPath, error: toErrorMessage(err) })
  }
  try {
    const legacyPath = await join(projectPath, USER_SKILL_LEGACY_ROOT_FILE)
    const legacyContent = await readFile(legacyPath)
    const legacyParsed: unknown = JSON.parse(legacyContent)
    await hydrateTrustedOptionalPacksForRawConfig(legacyParsed)
    const legacyConfig = ensureBuiltinSkills(normalizeUserSkillConfig(legacyParsed))
    try {
      await createDirectory(await join(projectPath, ".niko-buddy"))
      await writeFileAtomic(configPath, JSON.stringify(legacyConfig, null, 2))
    } catch (err) {
      // 迁移写失败不阻断, 下次再试
      logger.warn("user-skill-store", "lazy migration of legacy writing-skills.json failed", { configPath, error: toErrorMessage(err) })
    }
    return legacyConfig
  } catch (err) {
    logger.warn("user-skill-store", "legacy writing-skills.json unavailable, using defaults", { projectPath, error: toErrorMessage(err) })
    return ensureBuiltinSkills(normalizeUserSkillConfig(null))
  }
}

export async function saveUserSkillConfig(projectPath: string, config: UserSkillConfig): Promise<void> {
  const configPath = await join(projectPath, USER_SKILL_CONFIG_FILE)
  try {
    await createDirectory(await join(projectPath, ".niko-buddy"))
  } catch (err) {
    // .niko-buddy 已存在或创建失败均继续
    logger.warn("user-skill-store", "createDirectory .niko-buddy failed before save", { projectPath, error: toErrorMessage(err) })
  }
  await writeFileAtomic(configPath, JSON.stringify(normalizeUserSkillConfig(config), null, 2))
}

/**
 * Ensure built-in writing skills are always present (15 core pack skills).
 */
export function ensureBuiltinSkills(config: UserSkillConfig): UserSkillConfig {
  const categories = mergeDefaultSkillCategories(config.categories)
  const categoryIds = new Set(categories.map((category) => category.id))
  const existingBuiltinIds = new Set(
    config.skills.filter((s) => s.source === "built-in").map((s) => s.id)
  );
  const missing = DEFAULT_BUILTIN_WRITING_SKILLS
    .filter((s) => !existingBuiltinIds.has(s.id))
    .map((skill) => assignDefaultCategory(skill, categoryIds));
  const skills = [...missing, ...config.skills].map((skill) =>
    skill.source === "built-in" ? assignDefaultCategory(skill, categoryIds) : skill
  );
  return normalizeUserSkillConfig({
    ...config,
    skills,
    categories,
  });
}

/** 按需装载指定可选题材/工艺扩展包（同步轻量元数据版本，不自动污染新建项目默认核心包）。 */
export function installOptionalSkillPack(
  config: UserSkillConfig,
  packId: OptionalSkillPackId,
): UserSkillConfig {
  const packSkills = getOptionalSkillPackSkills(packId)
  if (packSkills.length === 0) return config
  const merged = upsertWritingSkills(config, packSkills)
  return ensureBuiltinSkills(merged)
}

/**
 * Phase 3 Wave 3C：按需异步装载指定可选扩展包（懒加载完整 Markdown 正文后再合并写入配置）。
 */
export async function installOptionalSkillPackAsync(
  config: UserSkillConfig,
  packId: OptionalSkillPackId,
): Promise<UserSkillConfig> {
  const packSkills = await loadOptionalSkillPackSkills(packId)
  if (packSkills.length === 0) return config
  registerTrustedBundledSkills(packSkills)
  const merged = upsertWritingSkills(config, packSkills)
  return ensureBuiltinSkills(merged)
}

/**
 * 清理旧版 174 条 `writing-skills.json` 中未启用的非核心 `built-in` 技能，
 * 保留全部 15 条默认核心包、用户自定义（uploaded/linked）技能与 `keepNames` 中显式引用的技能。
 */
export function pruneUnusedOptionalBuiltinSkills(
  config: UserSkillConfig,
  keepNames: readonly string[] = [],
): UserSkillConfig {
  const coreIds = getBuiltinSkillIds()
  const keepSet = new Set(keepNames.map((name) => name.trim()).filter(Boolean))
  const keptSkills = config.skills.filter((skill) => {
    if (skill.source !== "built-in") return true
    if (coreIds.has(skill.id)) return true
    return keepSet.has(skill.id) || keepSet.has(skill.name)
  })
  const keptIds = new Set(keptSkills.map((s) => s.id))
  return ensureBuiltinSkills(
    normalizeUserSkillConfig({
      ...config,
      skills: keptSkills,
      disabledSkillIds: config.disabledSkillIds.filter((id) => keptIds.has(id)),
    }),
  )
}

export function exportSkillToJson(skill: UserSkill): string {
  const data = {
    "niko-buddy-skill": true,
    version: 1,
    name: skill.name,
    description: skill.description,
    kind: skill.kind,
    stages: skill.stages,
    modes: skill.modes,
    content: skill.content,
    priority: skill.priority,
    tags: skill.tags,
  }
  return JSON.stringify(data, null, 2)
}

export function importSkillFromJson(jsonStr: string): UserSkill | null {
  try {
    const parsed = JSON.parse(jsonStr)
    if (!parsed || typeof parsed !== "object") return null
    const raw = parsed as Record<string, unknown>
    if (typeof raw.name !== "string" || !raw.name.trim()) return null
    if (typeof raw.content !== "string" || !raw.content.trim()) return null
    const now = Date.now()
    return normalizeUserSkill({
      id: `skill:${now}`,
      name: raw.name,
      description: typeof raw.description === "string" ? raw.description : "",
      kind: Array.isArray(raw.kind) ? raw.kind : undefined,
      stages: Array.isArray(raw.stages) ? raw.stages : undefined,
      modes: Array.isArray(raw.modes) ? raw.modes : undefined,
      content: raw.content,
      source: "uploaded",
      priority: typeof raw.priority === "number" ? raw.priority : undefined,
      tags: Array.isArray(raw.tags) ? raw.tags : undefined,
      createdAt: now,
      updatedAt: now,
    })
  } catch (err) {
    logger.warn("user-skill-store", "importSkillFromJson failed, returning null", { error: toErrorMessage(err) })
    return null
  }
}

/** 将写作技能无损导出为标准 `SKILL.md`（YAML frontmatter + Markdown 正文）。 */
export function exportSkillToMarkdown(skill: UserSkill, options?: SkillMdExportOptions): string {
  return exportSkillToSkillMd(skill, options)
}

/** 从标准 `SKILL.md` 解析并导入写作技能（校验失败返回 null）。 */
export function importSkillFromMarkdown(
  markdown: string,
  options?: SkillMdImportOptions,
): UserSkill | null {
  return importSkillFromSkillMd(markdown, options)
}

/** 解析 `SKILL.md` 并合并写入 `UserSkillConfig`（按 id upsert 并置为选中）。 */
export function importSkillMarkdownIntoConfig(
  config: UserSkillConfig,
  markdown: string,
  options?: SkillMdImportOptions,
): UserSkillConfig {
  const imported = importSkillFromSkillMd(markdown, options)
  if (!imported) return config
  const merged = upsertWritingSkills(config, [imported])
  return normalizeUserSkillConfig({
    ...merged,
    selectedSkillId: imported.id,
  })
}

export const WRITING_SKILL_KIND_OPTIONS: SkillKind[] = [
  "style",
  "structure",
  "planning",
  "review",
  "rewrite",
  "output",
  "knowledge",
]

export const WRITING_SKILL_STAGE_OPTIONS: SkillStage[] = [
  "planning",
  "drafting",
  "review",
  "rewrite",
  "output",
]

export const WRITING_SKILL_MODE_OPTIONS: SkillMode[] = ["fast", "standard", "strict"]

