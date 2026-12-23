// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * W2-2: 设定增量拓扑排序（别名解析）与实体改名事务级预览/确认传播。
 *
 * - 拓扑序固定分层：`character / worldview (0) → organization (1) → relation (2)`，
 *   并在层内做依赖排序与别名归一化，消除批量抽取前向引用失效；
 * - 实体改名严格遵守 Draft-first：先生成逐文件逐字段带 before/after 与 CAS 摘要的预览包，
 *   必须经作者显式确认（`confirmedByAuthor: true`）后才经 `writeFilesAtomic(..., expectedContents)`
 *   一次性原子落盘。
 */

import { writeFilesAtomic } from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"
import { computeSourceReceiptHash } from "./source-taint-tracker"

export type SettingEntityCategory = "character" | "worldview" | "organization" | "relation"

export interface SettingIncrementItem {
  id: string
  category: SettingEntityCategory
  name: string
  aliases?: string[]
  references?: string[]
  payload?: unknown
}

export interface SettingTopoSortResult {
  sorted: SettingIncrementItem[]
  aliasToCanonicalId: Record<string, string>
  unresolvedRefs: Array<{ itemId: string; reference: string }>
}

const CATEGORY_TIER: Record<SettingEntityCategory, number> = {
  character: 0,
  worldview: 0,
  organization: 1,
  relation: 2,
}

function normalizeLookupKey(raw: string): string {
  return raw.trim().toLowerCase()
}

function buildSettingAliasIndex(items: readonly SettingIncrementItem[]): {
  aliasToCanonicalId: Record<string, string>
  idToIndex: Map<string, number>
} {
  const aliasToCanonicalId: Record<string, string> = {}
  const idToIndex = new Map<string, number>()

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    idToIndex.set(item.id, i)
    aliasToCanonicalId[normalizeLookupKey(item.id)] = item.id
    if (item.name.trim()) {
      aliasToCanonicalId[normalizeLookupKey(item.name)] = item.id
    }
    for (const alias of item.aliases ?? []) {
      const key = normalizeLookupKey(alias)
      if (key && !aliasToCanonicalId[key]) {
        aliasToCanonicalId[key] = item.id
      }
    }
  }
  return { aliasToCanonicalId, idToIndex }
}

function collectIntraTierDeps(
  items: readonly SettingIncrementItem[],
  aliasToCanonicalId: Readonly<Record<string, string>>,
  idToIndex: ReadonlyMap<string, number>,
): {
  depsById: Map<string, Set<string>>
  dependentsById: Map<string, Set<string>>
  unresolvedRefs: Array<{ itemId: string; reference: string }>
} {
  const unresolvedRefs: Array<{ itemId: string; reference: string }> = []
  const depsById = new Map<string, Set<string>>()
  const dependentsById = new Map<string, Set<string>>()

  for (const item of items) {
    depsById.set(item.id, new Set())
    dependentsById.set(item.id, new Set())
  }

  for (const item of items) {
    for (const rawRef of item.references ?? []) {
      const key = normalizeLookupKey(rawRef)
      if (!key) continue
      const targetId = aliasToCanonicalId[key]
      if (!targetId) {
        unresolvedRefs.push({ itemId: item.id, reference: rawRef })
        continue
      }
      if (targetId === item.id) continue
      // 仅同层内建立有向依赖边；跨层已由 CATEGORY_TIER 严格保证先后
      const targetItem = items[idToIndex.get(targetId)!]!
      if (CATEGORY_TIER[targetItem.category] === CATEGORY_TIER[item.category]) {
        depsById.get(item.id)!.add(targetId)
        dependentsById.get(targetId)!.add(item.id)
      }
    }
  }
  return { depsById, dependentsById, unresolvedRefs }
}

function kahnSortTier(
  items: readonly SettingIncrementItem[],
  tierItems: readonly SettingIncrementItem[],
  idToIndex: ReadonlyMap<string, number>,
  depsById: ReadonlyMap<string, Set<string>>,
  dependentsById: ReadonlyMap<string, Set<string>>,
): SettingIncrementItem[] {
  const inDegree = new Map<string, number>()
  for (const item of tierItems) {
    inDegree.set(item.id, depsById.get(item.id)!.size)
  }

  const cmpIdx = (a: SettingIncrementItem, b: SettingIncrementItem) =>
    (idToIndex.get(a.id) ?? 0) - (idToIndex.get(b.id) ?? 0)
  const ready = tierItems.filter((item) => (inDegree.get(item.id) ?? 0) === 0).sort(cmpIdx)

  const emitted = new Set<string>()
  const out: SettingIncrementItem[] = []
  while (ready.length > 0) {
    const current = ready.shift()!
    emitted.add(current.id)
    out.push(current)
    for (const depId of dependentsById.get(current.id) ?? []) {
      const nextDeg = (inDegree.get(depId) ?? 1) - 1
      inDegree.set(depId, nextDeg)
      if (nextDeg === 0) {
        ready.push(items[idToIndex.get(depId)!]!)
        ready.sort(cmpIdx)
      }
    }
  }

  // 若同层存在环依赖，按原序补齐避免丢项
  for (const item of tierItems) {
    if (!emitted.has(item.id)) out.push(item)
  }
  return out
}

/**
 * 确定性拓扑排序：按 `character / worldview (0) → organization (1) → relation (2)` 分层，
 * 同层内按依赖边 Kahn 排序（环/无依赖保持原序），并解析别名映射，消除前向引用失效。
 */
export function topologicalSortSettingItems(
  items: readonly SettingIncrementItem[],
): SettingTopoSortResult {
  const { aliasToCanonicalId, idToIndex } = buildSettingAliasIndex(items)
  const { depsById, dependentsById, unresolvedRefs } = collectIntraTierDeps(
    items,
    aliasToCanonicalId,
    idToIndex,
  )

  const sorted: SettingIncrementItem[] = []
  for (const tier of [0, 1, 2]) {
    const tierItems = items.filter((item) => CATEGORY_TIER[item.category] === tier)
    sorted.push(...kahnSortTier(items, tierItems, idToIndex, depsById, dependentsById))
  }

  return { sorted, aliasToCanonicalId, unresolvedRefs }
}

export type RenameTargetFileKind = "entity" | "chapter" | "structured_json"

export interface RenameFileTarget {
  path: string
  content: string
  kind: RenameTargetFileKind
}

export interface RenameHunkPreview {
  line: number
  matchType: "structured" | "free_text"
  field?: string
  before: string
  after: string
}

export interface FileRenamePreview {
  path: string
  kind: RenameTargetFileKind
  beforeContent: string
  afterContent: string
  beforeSha256: string
  afterSha256: string
  hunks: RenameHunkPreview[]
}

export interface EntityRenamePreviewBundle {
  oldName: string
  newName: string
  totalMatches: number
  fileChanges: FileRenamePreview[]
}

export interface BuildEntityRenamePreviewInput {
  oldName: string
  newName: string
  files: readonly RenameFileTarget[]
  structuredFields?: readonly string[]
  excludeCompounds?: readonly string[]
}

const DEFAULT_STRUCTURED_FIELDS = [
  "name",
  "title",
  "character",
  "characters",
  "subject",
  "target",
  "actor",
  "aliases",
] as const

function sha256Text(text: string): string {
  return computeSourceReceiptHash([{ sourceId: "cas", versionOrHash: text }])
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isPureAsciiIdentifier(value: string): boolean {
  return /^[A-Za-z0-9_]+$/.test(value)
}

function replaceFreeTextLine(
  line: string,
  oldName: string,
  newName: string,
  excludeCompounds: readonly string[],
): { replaced: string; count: number } {
  const escaped = escapeRegExp(oldName)
  const pattern = isPureAsciiIdentifier(oldName)
    ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "g")
    : new RegExp(escaped, "g")

  const protectedSpans: Array<[number, number]> = []
  for (const compound of excludeCompounds) {
    if (!compound || compound === oldName || !compound.includes(oldName)) continue
    let from = 0
    while (from < line.length) {
      const idx = line.indexOf(compound, from)
      if (idx === -1) break
      protectedSpans.push([idx, idx + compound.length])
      from = idx + compound.length
    }
  }

  let count = 0
  const replaced = line.replace(pattern, (match, offset: number) => {
    const end = offset + match.length
    const insideCompound = protectedSpans.some(([s, e]) => offset >= s && end <= e)
    if (insideCompound) return match
    count += 1
    return newName
  })
  return { replaced, count }
}

function replaceMarkdownWithFrontmatter(
  content: string,
  oldName: string,
  newName: string,
  structuredSet: ReadonlySet<string>,
  excludeCompounds: readonly string[],
): { afterContent: string; hunks: RenameHunkPreview[]; matchCount: number } {
  const lines = content.split("\n")
  const outLines: string[] = []
  const hunks: RenameHunkPreview[] = []
  let matchCount = 0
  let inFrontmatter = lines[0]?.trim() === "---"

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const lineNo = i + 1
    if (i > 0 && inFrontmatter && line.trim() === "---") {
      inFrontmatter = false
      outLines.push(line)
      continue
    }

    if (inFrontmatter && i > 0) {
      const kv = line.match(/^(\s*([A-Za-z0-9_-]+)\s*:\s*)(.*)$/)
      if (kv && structuredSet.has(kv[2]!.toLowerCase())) {
        const prefix = kv[1]!
        const field = kv[2]!
        const val = kv[3]!
        const res = replaceFreeTextLine(val, oldName, newName, [])
        if (res.count > 0) {
          const nextLine = `${prefix}${res.replaced}`
          matchCount += res.count
          hunks.push({ line: lineNo, matchType: "structured", field, before: line, after: nextLine })
          outLines.push(nextLine)
          continue
        }
      }
      outLines.push(line)
      continue
    }

    const res = replaceFreeTextLine(line, oldName, newName, excludeCompounds)
    if (res.count > 0) {
      matchCount += res.count
      hunks.push({ line: lineNo, matchType: "free_text", before: line, after: res.replaced })
      outLines.push(res.replaced)
    } else {
      outLines.push(line)
    }
  }

  return { afterContent: outLines.join("\n"), hunks, matchCount }
}

function replaceStructuredJsonNode(
  node: unknown,
  oldName: string,
  newName: string,
  structuredSet: ReadonlySet<string>,
  pathPrefix: string,
  hunks: RenameHunkPreview[],
): { value: unknown; count: number } {
  if (Array.isArray(node)) {
    let total = 0
    const next = node.map((item, idx) => {
      const child = replaceStructuredJsonNode(
        item,
        oldName,
        newName,
        structuredSet,
        `${pathPrefix}[${idx}]`,
        hunks,
      )
      total += child.count
      return child.value
    })
    return { value: next, count: total }
  }
  if (!node || typeof node !== "object") {
    return { value: node, count: 0 }
  }
  let total = 0
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
    const fieldPath = pathPrefix ? `${pathPrefix}.${key}` : key
    if (typeof val === "string" && structuredSet.has(key.toLowerCase()) && val === oldName) {
      total += 1
      hunks.push({ line: 1, matchType: "structured", field: fieldPath, before: val, after: newName })
      out[key] = newName
    } else if (Array.isArray(val) && structuredSet.has(key.toLowerCase())) {
      out[key] = val.map((el, idx) => {
        if (typeof el === "string" && el === oldName) {
          total += 1
          hunks.push({
            line: 1,
            matchType: "structured",
            field: `${fieldPath}[${idx}]`,
            before: el,
            after: newName,
          })
          return newName
        }
        if (el && typeof el === "object") {
          const nested = replaceStructuredJsonNode(
            el,
            oldName,
            newName,
            structuredSet,
            `${fieldPath}[${idx}]`,
            hunks,
          )
          total += nested.count
          return nested.value
        }
        return el
      })
    } else {
      const child = replaceStructuredJsonNode(val, oldName, newName, structuredSet, fieldPath, hunks)
      total += child.count
      out[key] = child.value
    }
  }
  return { value: out, count: total }
}

/**
 * 构建事务级实体改名预览包（零磁盘写入，附逐文件 SHA-256 CAS 摘要与逐行/字段 diff）。
 */
export function buildEntityRenamePreview(
  input: BuildEntityRenamePreviewInput,
): EntityRenamePreviewBundle {
  const oldName = input.oldName.trim()
  const newName = input.newName.trim()
  if (!oldName || !newName || oldName === newName) {
    throw new Error("实体改名需要非空且不同的 oldName 与 newName")
  }
  const structuredSet = new Set(
    (input.structuredFields ?? DEFAULT_STRUCTURED_FIELDS).map((f) => f.toLowerCase()),
  )
  const excludeCompounds = input.excludeCompounds ?? []

  const fileChanges: FileRenamePreview[] = []
  let totalMatches = 0

  for (const file of input.files) {
    if (file.kind === "structured_json") {
      let parsed: unknown
      try {
        parsed = JSON.parse(file.content)
      } catch (err) {
        logger.warn("entity-rename", "skip invalid structured_json file during rename preview", {
          path: file.path,
          error: toErrorMessage(err),
        })
        continue
      }
      const hunks: RenameHunkPreview[] = []
      const res = replaceStructuredJsonNode(parsed, oldName, newName, structuredSet, "", hunks)
      if (res.count === 0) continue
      const afterContent = JSON.stringify(res.value, null, 2)
      totalMatches += res.count
      fileChanges.push({
        path: file.path,
        kind: file.kind,
        beforeContent: file.content,
        afterContent,
        beforeSha256: sha256Text(file.content),
        afterSha256: sha256Text(afterContent),
        hunks,
      })
      continue
    }

    const res = replaceMarkdownWithFrontmatter(
      file.content,
      oldName,
      newName,
      structuredSet,
      excludeCompounds,
    )
    if (res.matchCount === 0) continue
    totalMatches += res.matchCount
    fileChanges.push({
      path: file.path,
      kind: file.kind,
      beforeContent: file.content,
      afterContent: res.afterContent,
      beforeSha256: sha256Text(file.content),
      afterSha256: sha256Text(res.afterContent),
      hunks: res.hunks,
    })
  }

  return { oldName, newName, totalMatches, fileChanges }
}

export interface ApplyEntityRenameOptions {
  /** 必须显式为 true 才允许落盘（Draft-first 硬边界）。 */
  confirmedByAuthor: boolean
  writeFilesAtomicFn?: (
    files: Array<[string, string]>,
    expectedContents?: readonly (string | null)[],
  ) => Promise<void>
}

export interface ApplyEntityRenameResult {
  appliedFiles: string[]
  totalMatches: number
}

/**
 * 经作者显式确认后，通过 `writeFilesAtomic(..., expectedContents)` 带 CAS 守卫原子提交全部改名文件。
 */
export async function applyEntityRenameBundle(
  bundle: EntityRenamePreviewBundle,
  options: ApplyEntityRenameOptions,
): Promise<ApplyEntityRenameResult> {
  if (options.confirmedByAuthor !== true) {
    throw new Error("实体改名批量落盘必须经作者显式确认（Draft-first 硬边界）")
  }
  if (bundle.fileChanges.length === 0) {
    return { appliedFiles: [], totalMatches: 0 }
  }
  const writeFn = options.writeFilesAtomicFn ?? writeFilesAtomic
  const files: Array<[string, string]> = bundle.fileChanges.map((change) => [
    change.path,
    change.afterContent,
  ])
  const expectedContents: string[] = bundle.fileChanges.map((change) => change.beforeContent)
  await writeFn(files, expectedContents)
  return {
    appliedFiles: bundle.fileChanges.map((change) => change.path),
    totalMatches: bundle.totalMatches,
  }
}
