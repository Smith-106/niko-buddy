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

import yaml from "js-yaml"
import {
  archiveAndRemoveEntityPage,
  createDirectory,
  fileExists,
  readFile,
  writeFileAtomic,
} from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { deleteWikiFtsNative, upsertWikiFtsNative } from "../context/wiki-fts-native"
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

function parseFrontmatterData(content: string): {
  data: Record<string, unknown>
  body: string
} {
  const parsed = parseFrontmatter(content)
  let data: Record<string, unknown> = {}
  if (parsed.rawBlock) {
    const innerMatch = parsed.rawBlock.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---/)
    if (innerMatch?.[1] !== undefined) {
      try {
        const loaded = yaml.load(innerMatch[1], { schema: yaml.JSON_SCHEMA })
        if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) {
          data = { ...(loaded as Record<string, unknown>) }
        }
      } catch (err) {
        logger.warn("EntityAliasMerge", "js-yaml raw frontmatter load failed, falling back to normalized map", {
          error: toErrorMessage(err),
        })
        if (parsed.frontmatter) data = { ...parsed.frontmatter }
      }
    }
  } else if (parsed.frontmatter) {
    data = { ...parsed.frontmatter }
  }
  return { data, body: parsed.body }
}

function readStringArrayField(data: Record<string, unknown>, key: string): string[] {
  const val = data[key]
  if (Array.isArray(val)) {
    return val.map((item) => String(item ?? "").trim()).filter(Boolean)
  }
  if (typeof val === "string" && val.trim()) {
    return [val.trim()]
  }
  return []
}

function serializeFrontmatterAndBody(data: Record<string, unknown>, body: string): string {
  const dumped = yaml.dump(data, { lineWidth: -1, noRefs: true, quotingType: "\"" }).trimEnd()
  const trimmedBody = body.replace(/^\r?\n+/, "")
  return trimmedBody ? `---\n${dumped}\n---\n\n${trimmedBody.trimEnd()}\n` : `---\n${dumped}\n---\n`
}

function buildMinimalCanonicalPage(
  canonicalName: string,
  entityType: string,
  aliases: readonly string[],
  today: string,
): string {
  return serializeFrontmatterAndBody(
    {
      type: "entity",
      entity_subtype: entityType,
      title: canonicalName,
      aliases: [...aliases],
      tags: [entityType],
      related: [],
      created: today,
      updated: today,
    },
    `# ${canonicalName}`,
  )
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** 仅在 Markdown 正文非代码块区域替换 `[[alias]]` 双链，跳过 YAML frontmatter、围栏代码块与行内代码。 */
function replaceWikilinks(content: string, aliases: readonly string[], canonicalName: string): {
  next: string
  count: number
} {
  if (aliases.length === 0) return { next: content, count: 0 }
  const { rawBlock, body } = parseFrontmatter(content)
  const sortedAliases = [...aliases].sort((a, b) => b.length - a.length)
  let count = 0

  const replaceInProseSegment = (segment: string): string => {
    let out = segment
    for (const alias of sortedAliases) {
      const re = new RegExp(`\\[\\[${escapeRegExp(alias)}(\\|[^\\]]+)?\\]\\]`, "g")
      out = out.replace(re, (_full, display?: string) => {
        count++
        return display ? `[[${canonicalName}${display}]]` : `[[${canonicalName}]]`
      })
    }
    return out
  }

  // 分离围栏代码块 (```...``` / ~~~...~~~) 与行内代码 (`...`)，仅对非代码段做替换
  const CODE_SPAN_RE = /(^[ \t]*(?:```|~~~)[^\r\n]*\r?\n[\s\S]*?^[ \t]*(?:```|~~~)[ \t]*$|`[^`\r\n]+`)/gm
  let nextBody = ""
  let lastIndex = 0
  for (const m of body.matchAll(CODE_SPAN_RE)) {
    const start = m.index ?? 0
    if (start > lastIndex) {
      nextBody += replaceInProseSegment(body.slice(lastIndex, start))
    }
    nextBody += m[0]
    lastIndex = start + m[0].length
  }
  if (lastIndex < body.length) {
    nextBody += replaceInProseSegment(body.slice(lastIndex))
  }

  return { next: `${rawBlock}${nextBody}`, count }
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
  const canon = parseFrontmatterData(canonicalRaw)
  const alias = parseFrontmatterData(aliasRaw)

  const mergedAliases = Array.from(
    new Set([
      ...readStringArrayField(canon.data, "aliases"),
      ...readStringArrayField(alias.data, "aliases"),
      ...allAliases,
      aliasName,
    ]),
  ).filter((a) => a && a !== canonicalName)

  const mergedTags = Array.from(
    new Set([
      ...readStringArrayField(canon.data, "tags"),
      ...readStringArrayField(alias.data, "tags"),
    ]),
  )

  const mergedRelated = Array.from(
    new Set([
      ...readStringArrayField(canon.data, "related"),
      ...readStringArrayField(alias.data, "related"),
    ]),
  ).filter((r) => r && r !== canonicalName && r !== aliasName)

  const nextData: Record<string, unknown> = {
    ...canon.data,
    aliases: mergedAliases,
    ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
    ...(mergedRelated.length > 0 ? { related: mergedRelated } : {}),
    updated: today,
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

  return serializeFrontmatterAndBody(nextData, nextBody)
}

async function syncMergedEntityCrossStores(params: {
  pp: string
  canonicalPath: string
  rewrittenPaths: readonly string[]
  mergedAliasPages: readonly string[]
  archiveAliasPages: boolean
}): Promise<boolean> {
  const { pp, canonicalPath, rewrittenPaths, mergedAliasPages, archiveAliasPages } = params
  let indexUpdated = false
  try {
    const idxRes = await syncWikiIndex(pp)
    indexUpdated = idxRes.updated
  } catch (err) {
    logger.warn("EntityAliasMerge", "syncWikiIndex failed (non-fatal)", {
      error: toErrorMessage(err),
    })
  }
  try {
    await upsertWikiFtsNative(pp, canonicalPath)
    for (const updatedPath of rewrittenPaths) {
      await upsertWikiFtsNative(pp, updatedPath)
    }
    if (archiveAliasPages) {
      for (const removedAliasPath of mergedAliasPages) {
        await deleteWikiFtsNative(pp, removedAliasPath)
      }
    }
  } catch (err) {
    logger.warn("EntityAliasMerge", "FTS cross-store sync failed (non-fatal)", {
      error: toErrorMessage(err),
    })
  }
  return indexUpdated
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
      const parsed = parseFrontmatterData(canonicalContent)
      const mergedAliasList = Array.from(
        new Set([...readStringArrayField(parsed.data, "aliases"), ...registeredAliases]),
      ).filter((a) => a && a !== canonicalName)
      canonicalContent = serializeFrontmatterAndBody(
        { ...parsed.data, aliases: mergedAliasList, updated: today },
        parsed.body,
      )
    }

    await writeFileAtomic(canonicalPath, canonicalContent)

    // 4. 更新其余实体页指向旧别称的 `[[alias]]` 双链为 `[[canonicalName]]`
    let rewrittenBacklinks = 0
    const rewrittenPaths: string[] = []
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
          rewrittenPaths.push(file.path)
        }
      } catch (err) {
        logger.warn("EntityAliasMerge", "rewrite backlinks skipped (non-fatal)", {
          path: file.path,
          error: toErrorMessage(err),
        })
      }
    }

    // 5. 同步 `wiki/index.md` 与 FTS 索引（规范页 + 改写回链页 + 移除归档别名页）
    const indexUpdated = await syncMergedEntityCrossStores({
      pp,
      canonicalPath,
      rewrittenPaths,
      mergedAliasPages,
      archiveAliasPages,
    })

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
