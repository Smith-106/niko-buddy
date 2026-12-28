// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issue #72：`entity.merge_aliases` 领域执行器。
 *
 * 将称谓分裂的多张实体页安全合并至同一规范实体页，并把别名登记至
 * `.novel/entity-aliases.json`（供未来章节入库自动归一）。
 *
 * SA-05 无损防线：合并前先将每份别名实体页原文原子归档至
 * `.novel/archived-entity-aliases/<stamp>-<alias>.md`，并将完整正文追加至规范页
 * `## 合并别称档案（来源：<alias>）`，绝不销毁任何内容。
 */

import {
  archiveAndRemoveEntityPage,
  createDirectory,
  fileExists,
  readFile,
  writeFileAtomic,
} from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { listEntityFiles, resolveEntityPath } from "./entity-subdir-resolver"
import {
  loadEntityAliases,
  mergeEntityAliasesIntoStore,
  saveEntityAliases,
} from "./entity-alias-store"
import { syncWikiIndex } from "./wiki-index-sync"
import {
  resolveProjectKnowledgeDirName,
  toProjectKnowledgeDisplayPath,
} from "./wiki-root-display"

export interface MergeEntityAliasesInput {
  canonicalName: string
  aliasNames: string[]
  entityType?: string
  archiveAliasPages?: boolean
}

export interface MergeEntityAliasesResult {
  ok: true
  canonicalName: string
  canonicalPath: string
  entityType: string
  registeredAliases: string[]
  mergedAliasPages: string[]
  archivedPaths: string[]
  rewrittenBacklinks: number
  indexUpdated: boolean
}

const VALID_ENTITY_TYPES = new Set([
  "character",
  "location",
  "organization",
  "faction",
  "item",
  "event",
  "concept",
])

function normalizeEntityType(raw?: string): string {
  const lower = (raw ?? "character").trim().toLowerCase()
  if (lower === "faction") return "organization"
  if (!VALID_ENTITY_TYPES.has(lower)) {
    throw new Error(
      `entity.merge_aliases: 不支持的 entityType「${lower}」（仅接受 character/location/organization/faction/item/event/concept）`,
    )
  }
  return lower
}

function sanitizeSlug(name: string): string {
  return name.trim().replace(/[\\/:*?"<>|]/g, "_")
}

function parseFrontmatterBlock(content: string): {
  frontmatter: string
  body: string
} {
  const norm = content.replace(/\r\n/g, "\n")
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(norm)
  if (!m) {
    return { frontmatter: "", body: norm }
  }
  return { frontmatter: m[1]!, body: m[2]! }
}

function extractYamlInlineArray(fm: string, key: string): string[] {
  const re = new RegExp(`^${key}:\\s*\\[(.*)\\]\\s*$`, "m")
  const m = re.exec(fm)
  if (!m) return []
  return m[1]!
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean)
}

function formatYamlArray(values: readonly string[]): string {
  return `[${values.map((v) => JSON.stringify(v)).join(", ")}]`
}

function upsertYamlInlineArray(fm: string, key: string, values: readonly string[]): string {
  const line = `${key}: ${formatYamlArray(values)}`
  const re = new RegExp(`^${key}:\\s*.*$`, "m")
  if (re.test(fm)) {
    return fm.replace(re, line)
  }
  return fm.trimEnd() ? `${fm.trimEnd()}\n${line}` : line
}

function buildMinimalCanonicalPage(
  canonicalName: string,
  entityType: string,
  aliases: readonly string[],
  today: string,
): string {
  return [
    "---",
    "type: entity",
    `entity_subtype: ${entityType}`,
    `title: ${JSON.stringify(canonicalName)}`,
    `aliases: ${formatYamlArray(aliases)}`,
    `tags: ${formatYamlArray([entityType])}`,
    "related: []",
    `created: ${today}`,
    `updated: ${today}`,
    "---",
    "",
    `# ${canonicalName}`,
    "",
  ].join("\n")
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function replaceWikilinks(content: string, aliases: readonly string[], canonicalName: string): {
  next: string
  count: number
} {
  let next = content
  let count = 0
  for (const alias of aliases) {
    const re = new RegExp(`\\[\\[${escapeRegExp(alias)}(\\|[^\\]]+)?\\]\\]`, "g")
    next = next.replace(re, (_full, display?: string) => {
      count++
      return display ? `[[${canonicalName}${display}]]` : `[[${canonicalName}]]`
    })
  }
  return { next, count }
}

function extractRelationBulletLines(body: string): string[] {
  const lines = body.split("\n")
  const bullets: string[] = []
  for (const line of lines) {
    if (/^\s*-\s+\[\[.+?\]\]/.test(line)) {
      bullets.push(line.trim())
    }
  }
  return bullets
}

function mergeAliasIntoCanonicalMarkdown(
  canonicalRaw: string,
  canonicalName: string,
  aliasName: string,
  aliasRaw: string,
  allAliases: readonly string[],
  today: string,
): string {
  const canon = parseFrontmatterBlock(canonicalRaw)
  const alias = parseFrontmatterBlock(aliasRaw)

  const mergedAliases = Array.from(
    new Set([
      ...extractYamlInlineArray(canon.frontmatter, "aliases"),
      ...extractYamlInlineArray(alias.frontmatter, "aliases"),
      ...allAliases,
      aliasName,
    ]),
  ).filter((a) => a && a !== canonicalName)

  const mergedTags = Array.from(
    new Set([
      ...extractYamlInlineArray(canon.frontmatter, "tags"),
      ...extractYamlInlineArray(alias.frontmatter, "tags"),
    ]),
  )

  const mergedRelated = Array.from(
    new Set([
      ...extractYamlInlineArray(canon.frontmatter, "related"),
      ...extractYamlInlineArray(alias.frontmatter, "related"),
    ]),
  ).filter((r) => r && r !== canonicalName && r !== aliasName)

  let nextFm = canon.frontmatter
  nextFm = upsertYamlInlineArray(nextFm, "aliases", mergedAliases)
  if (mergedTags.length > 0) {
    nextFm = upsertYamlInlineArray(nextFm, "tags", mergedTags)
  }
  if (mergedRelated.length > 0) {
    nextFm = upsertYamlInlineArray(nextFm, "related", mergedRelated)
  }
  if (/^updated:/m.test(nextFm)) {
    nextFm = nextFm.replace(/^updated:.*$/m, `updated: ${today}`)
  } else if (nextFm.trim()) {
    nextFm = `${nextFm.trimEnd()}\nupdated: ${today}`
  }

  let nextBody = canon.body.trimEnd()
  const sectionHeader = `## 合并别称档案（来源：${aliasName}）`
  const aliasBodyTrimmed = alias.body.trim()

  if (aliasBodyTrimmed && !nextBody.includes(sectionHeader)) {
    // 合并别名页中的关系行与正文，避免破坏原结构
    const relLines = extractRelationBulletLines(aliasBodyTrimmed)
    const missingRelLines = relLines.filter((line) => !nextBody.includes(line))
    if (missingRelLines.length > 0) {
      if (nextBody.includes("## 人物关系") || nextBody.includes("## 关联关系")) {
        nextBody = `${nextBody}\n${missingRelLines.join("\n")}`
      } else {
        nextBody = `${nextBody}\n\n## 关联关系\n\n${missingRelLines.join("\n")}`
      }
    }
    nextBody = `${nextBody}\n\n${sectionHeader}\n\n${aliasBodyTrimmed}`
  }

  return `---\n${nextFm}\n---\n\n${nextBody}\n`
}

async function safeEntityFileExists(path: string, role: string): Promise<boolean> {
  try {
    return await fileExists(path)
  } catch (err) {
    logger.info("EntityAliasMerge", `${role} entity existence check failed`, {
      path,
      error: toErrorMessage(err),
    })
    return false
  }
}

/**
 * 合并称谓分裂的同名实体页并登记项目级别称映射（Issue #72）。
 */
export async function mergeEntityAliases(
  projectPath: string,
  input: MergeEntityAliasesInput,
): Promise<MergeEntityAliasesResult> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const canonicalName = input.canonicalName.trim()
  if (!canonicalName) {
    throw new Error("entity.merge_aliases: 需要非空字符串参数 canonicalName")
  }
  const entityType = normalizeEntityType(input.entityType)
  const aliasNames = Array.from(
    new Set(
      (input.aliasNames ?? [])
        .map((a) => a.trim())
        .filter((a) => a.length > 0 && a !== canonicalName),
    ),
  )
  if (aliasNames.length === 0) {
    throw new Error("entity.merge_aliases: `aliasNames` 须至少包含 1 个与 canonicalName 不同的非空别称")
  }
  const archiveAliasPages = input.archiveAliasPages !== false
  const today = new Date().toISOString().split("T")[0]!
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")

  return withProjectLock(pp, async () => {
    // 1. 更新 `.novel/entity-aliases.json`
    const aliasStore = await loadEntityAliases(pp)
    const nextStore = mergeEntityAliasesIntoStore(aliasStore, canonicalName, aliasNames)
    await saveEntityAliases(pp, nextStore)
    const registeredAliases = nextStore.aliases[canonicalName] ?? aliasNames

    // 2. 加载或初始化规范实体页
    const canonicalSlug = sanitizeSlug(canonicalName)
    let canonicalPath = await resolveEntityPath(pp, canonicalSlug)
    const canonicalExists = await safeEntityFileExists(canonicalPath, "canonical")
    let canonicalContent: string
    if (canonicalExists) {
      canonicalContent = await readFile(canonicalPath)
    } else {
      canonicalPath = await resolveEntityPath(pp, canonicalSlug, {
        forWrite: true,
        subtype: entityType,
        tags: [entityType],
      })
      const parentDir = canonicalPath.slice(0, canonicalPath.lastIndexOf("/"))
      if (parentDir) await createDirectory(parentDir)
      canonicalContent = buildMinimalCanonicalPage(canonicalName, entityType, registeredAliases, today)
    }

    // 3. 逐个合并已存在的别名实体页（先无损归档备份再移出活跃目录）
    const mergedAliasPages: string[] = []
    const archivedPaths: string[] = []
    const archiveDir = `${pp}/.novel/archived-entity-aliases`

    for (const alias of aliasNames) {
      const aliasSlug = sanitizeSlug(alias)
      const aliasPath = await resolveEntityPath(pp, aliasSlug)
      if (normalizePath(aliasPath) === normalizePath(canonicalPath)) continue
      if (!(await safeEntityFileExists(aliasPath, "alias"))) continue

      const aliasContent = await readFile(aliasPath)
      canonicalContent = mergeAliasIntoCanonicalMarkdown(
        canonicalContent,
        canonicalName,
        alias,
        aliasContent,
        registeredAliases,
        today,
      )
      mergedAliasPages.push(aliasPath)

      if (archiveAliasPages) {
        await createDirectory(archiveDir)
        const archivePath = `${archiveDir}/${stamp}-${aliasSlug}.md`
        await archiveAndRemoveEntityPage(aliasPath, archivePath, "entity_alias_merge")
        archivedPaths.push(archivePath)
      }
    }

    // 即使没有现存别名实体页，也要确保规范页 frontmatter 的 aliases 已写入最新别称集合
    if (mergedAliasPages.length === 0) {
      const parsed = parseFrontmatterBlock(canonicalContent)
      const mergedAliasList = Array.from(
        new Set([...extractYamlInlineArray(parsed.frontmatter, "aliases"), ...registeredAliases]),
      ).filter((a) => a && a !== canonicalName)
      const nextFm = upsertYamlInlineArray(parsed.frontmatter, "aliases", mergedAliasList)
      canonicalContent = `---\n${nextFm}\n---\n\n${parsed.body.trimStart()}`
    }

    await writeFileAtomic(canonicalPath, canonicalContent)

    // 4. 更新其余实体页指向旧别称的 `[[alias]]` 双链为 `[[canonicalName]]`
    let rewrittenBacklinks = 0
    const allEntityFiles = await listEntityFiles(pp)
    const canonicalNorm = normalizePath(canonicalPath)
    for (const file of allEntityFiles) {
      if (normalizePath(file.path) === canonicalNorm) continue
      try {
        const raw = await readFile(file.path)
        const { next, count } = replaceWikilinks(raw, aliasNames, canonicalName)
        if (count > 0 && next !== raw) {
          await writeFileAtomic(file.path, next)
          rewrittenBacklinks += count
        }
      } catch (err) {
        logger.warn("EntityAliasMerge", "rewrite backlinks skipped (non-fatal)", {
          path: file.path,
          error: toErrorMessage(err),
        })
      }
    }

    // 5. 同步 `wiki/index.md`
    let indexUpdated = false
    try {
      const idxRes = await syncWikiIndex(pp)
      indexUpdated = idxRes.updated
    } catch (err) {
      logger.warn("EntityAliasMerge", "syncWikiIndex failed (non-fatal)", {
        error: toErrorMessage(err),
      })
    }

    const knowledgeDir = await resolveProjectKnowledgeDirName(pp)
    return {
      ok: true,
      canonicalName,
      canonicalPath: toProjectKnowledgeDisplayPath(pp, canonicalPath, knowledgeDir),
      entityType,
      registeredAliases,
      mergedAliasPages: mergedAliasPages.map((p) =>
        toProjectKnowledgeDisplayPath(pp, p, knowledgeDir),
      ),
      archivedPaths,
      rewrittenBacklinks,
      indexUpdated,
    }
  })
}
