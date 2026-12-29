/**
 * chapter-ingest-entity-validation — 章节摄入实体链接/校验子模块（M13-3 切片 #4，arch-risk W4 god-object 拆分）。
 *
 * 从 chapter-ingest.ts 抽出的实体链接/校验家族：loadEntityLinkIndex/
 * replaceCanonicalNames/linkSnapshotEntities/validateEntityReferences/
 * validateCanonConflicts。主文件只做编排——链接与校验逻辑独立可测，
 * 不再埋在编排体里。
 *
 * 约束：ValidationWarning 类型留母文件（chapter-snapshot-normalize.ts 注释约束），
 * 此处 type-only import（编译期擦除，无运行时循环）；母文件对外 export 面零变化。
 * 新增文件零新依赖（全部复用母文件已有依赖）。
 */

import { readFile, fileExists, listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import type { FileNode } from "@/types/wiki"
import { listEntityFiles, resolveEntityPath } from "../canon/entity-subdir-resolver"
import { buildEntityLinkIndex, resolveEntityLink, extractEntitySummary, type EntitySummary } from "@/lib/dedup"
import { canonicalizeSnapshotCharacters, sanitizeEntitySlug } from "../graph-adapter"
import { isDefaultMissingFileError } from "../projection-store"
import { logger, toErrorMessage } from "@/lib/utils"
import type { ChapterSnapshot, ValidationWarning } from "./chapter-ingest"

const ENTITY_LINK_IO_CONCURRENCY = 10
const ENTITY_SUMMARY_CACHE_LIMIT = 1200

const entitySummaryCache = new Map<string, { mtimeMs: number; summary: EntitySummary | null }>()

/** #204.4：清空实体链接索引的按 mtimeMs 缓存。 */
export function clearEntityLinkIndexCache(projectPath?: string): void {
  if (!projectPath) {
    entitySummaryCache.clear()
    return
  }
  const prefix = `${normalizePath(projectPath).replace(/\/+$/, "")}::`
  for (const key of entitySummaryCache.keys()) {
    if (key.startsWith(prefix)) entitySummaryCache.delete(key)
  }
}

registerProjectResetCallback("entity-link-index", () => {
  entitySummaryCache.clear()
})

function setCachedEntitySummary(
  key: string,
  mtimeMs: number,
  summary: EntitySummary | null,
): void {
  if (entitySummaryCache.has(key)) entitySummaryCache.delete(key)
  entitySummaryCache.set(key, { mtimeMs, summary })
  while (entitySummaryCache.size > ENTITY_SUMMARY_CACHE_LIMIT) {
    const oldest = entitySummaryCache.keys().next().value
    if (oldest === undefined) break
    entitySummaryCache.delete(oldest)
  }
}

function collectEntityMtimes(nodes: readonly FileNode[], out: Map<string, number>): void {
  for (const node of nodes) {
    if (node.is_dir && Array.isArray(node.children)) {
      collectEntityMtimes(node.children, out)
    } else if (!node.is_dir && typeof node.mtime_ms === "number" && Number.isFinite(node.mtime_ms) && node.mtime_ms > 0) {
      out.set(normalizePath(node.path), node.mtime_ms)
    }
  }
}

async function listEntityMtimeMap(pp: string): Promise<Map<string, number>> {
  const mtimes = new Map<string, number>()
  try {
    const tree = await listDirectory(`${pp}/wiki/entities`)
    collectEntityMtimes(tree, mtimes)
  } catch (err) {
    logger.warn("Chapter Ingest", "entity mtime listing unavailable, skipping mtime cache", {
      error: toErrorMessage(err),
    })
  }
  return mtimes
}

export async function loadEntityLinkIndex(projectPath: string) {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  let files: Array<{ name: string; path: string }>
  try {
    // listEntityFiles 聚合子目录+顶层散装，返回 {name:slug, path}。
    // 仅目录缺失（ENOENT）按空索引处理；权限/IO 失败向上传播，由外层 DEF-034 守卫记录 validation_failed。
    files = await listEntityFiles(projectPath, { failLoud: true })
  } catch (err) {
    if (isDefaultMissingFileError(err)) {
      return buildEntityLinkIndex([])
    }
    logger.warn("Chapter Ingest", "load entity link index failed", { error: toErrorMessage(err) })
    throw err
  }

  const mtimeByPath = files.length > 0 ? await listEntityMtimeMap(pp) : new Map<string, number>()
  const summaries = new Array<EntitySummary | null>(files.length).fill(null)
  let nextIdx = 0
  let firstError: unknown = null
  const workers = Math.min(ENTITY_LINK_IO_CONCURRENCY, files.length)

  // #204.4：受控并发（10）+ (projectPath, filePath, mtimeMs) 缓存，避免数百实体无界并发冲击线程池
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIdx < files.length && firstError === null) {
        const idx = nextIdx
        nextIdx += 1
        const file = files[idx]!
        const normPath = normalizePath(file.path)
        const mtimeMs = mtimeByPath.get(normPath)
        const cacheKey = `${pp}::${normPath}`
        if (mtimeMs !== undefined) {
          const hit = entitySummaryCache.get(cacheKey)
          if (hit && hit.mtimeMs === mtimeMs) {
            summaries[idx] = hit.summary
            continue
          }
        }
        try {
          const summary = extractEntitySummary(file.path, await readFile(file.path))
          summaries[idx] = summary
          if (mtimeMs !== undefined) {
            setCachedEntitySummary(cacheKey, mtimeMs, summary)
          }
        } catch (err) {
          if (isDefaultMissingFileError(err)) {
            summaries[idx] = null
            continue
          }
          logger.warn("Chapter Ingest", "read entity file for link index failed", {
            path: file.path,
            error: toErrorMessage(err),
          })
          firstError = err
          return
        }
      }
    }),
  )
  if (firstError !== null) {
    throw firstError
  }
  return buildEntityLinkIndex(summaries.filter((summary): summary is EntitySummary => Boolean(summary)))
}

function replaceCanonicalNames(values: string[], type: "character" | "location" | "organization" | "item", index: ReturnType<typeof buildEntityLinkIndex>, warnings: ValidationWarning[]): string[] {
  return Array.from(new Set(values.map((name) => {
    const link = resolveEntityLink(index, name, type)
    if (!link || link.canonicalName === name) return name
    warnings.push({ type: "canon_conflict", message: `实体链接: ${name} -> ${link.canonicalName} (${type})` })
    return link.canonicalName
  })))
}

function isNonEmptyDetailValue(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === "string") return value.trim().length > 0
  if (Array.isArray(value)) return value.length > 0
  return true
}

function mergeDetailRecords<T extends object>(existing: T, incoming: T): T {
  const merged: Record<string, unknown> = { ...(existing as Record<string, unknown>) }
  for (const [k, v] of Object.entries(incoming as Record<string, unknown>)) {
    if (!isNonEmptyDetailValue(merged[k]) && isNonEmptyDetailValue(v)) {
      merged[k] = v
    }
  }
  return merged as T
}

function mergeCanonicalDetailsMap<T extends object>(
  details: Record<string, T>,
  type: "character" | "location" | "organization" | "item",
  index: ReturnType<typeof buildEntityLinkIndex>,
): Record<string, T> {
  const merged: Record<string, T> = {}
  for (const [name, value] of Object.entries(details)) {
    const canonical = resolveEntityLink(index, name, type)?.canonicalName ?? name
    merged[canonical] = merged[canonical] ? mergeDetailRecords(merged[canonical], value) : value
  }
  return merged
}

export async function linkSnapshotEntities(projectPath: string, snapshot: ChapterSnapshot): Promise<ValidationWarning[]> {
  const index = await loadEntityLinkIndex(projectPath)
  const warnings: ValidationWarning[] = []
  const next = { ...snapshot }
  const aliases = { ...(snapshot.characterAliases ?? {}) }
  for (const name of snapshot.characters) {
    const link = resolveEntityLink(index, name, "character")
    if (link && link.canonicalName !== name) {
      aliases[link.canonicalName] = Array.from(new Set([...(aliases[link.canonicalName] ?? []), name]))
    }
  }
  next.characterAliases = Object.keys(aliases).length > 0 ? aliases : undefined
  next.characters = replaceCanonicalNames(snapshot.characters, "character", index, warnings)
  next.locations = replaceCanonicalNames(snapshot.locations, "location", index, warnings)
  next.organizations = replaceCanonicalNames(snapshot.organizations, "organization", index, warnings)
  next.items = replaceCanonicalNames(snapshot.items, "item", index, warnings)
  if (snapshot.characterDetails) {
    next.characterDetails = mergeCanonicalDetailsMap(snapshot.characterDetails, "character", index)
  }
  if (snapshot.locationDetails) {
    next.locationDetails = mergeCanonicalDetailsMap(snapshot.locationDetails, "location", index)
  }
  if (snapshot.organizationDetails) {
    next.organizationDetails = mergeCanonicalDetailsMap(snapshot.organizationDetails, "organization", index)
  }
  if (snapshot.itemDetails) {
    next.itemDetails = mergeCanonicalDetailsMap(snapshot.itemDetails, "item", index)
  }
  Object.assign(snapshot, canonicalizeSnapshotCharacters(next))
  return warnings
}

export async function validateEntityReferences(
  projectPath: string,
  snapshot: ChapterSnapshot,
): Promise<ValidationWarning[]> {
  const warnings: ValidationWarning[] = []

  const categories = [
    { key: "characters" as const, label: "人物" },
    { key: "locations" as const, label: "地点" },
    { key: "organizations" as const, label: "组织" },
    { key: "items" as const, label: "物品" },
  ]

  /* v8 ignore next -- defensive init for legacy snapshot missing entityIsNew map */
  if (!snapshot.entityIsNew) {
    snapshot.entityIsNew = {}
  }

  // PERF-NEW-07 (odyssey-improve DC-4): parallelize the per-entity fileExists
  // probe. Previously a serial `for (name of snapshot[key]) await fileExists`
  // — N entities × 4 categories of serial IPC on the ingestChapter hot path.
  // Collect all (name, filePath, label) probes first, run fileExists
  // concurrently, then apply results. entityIsNew writes target distinct
  // keys (no cross-entity dependency), so parallel application is safe.
  const probes: { name: string; filePath: string; label: string }[] = []
  for (const { key, label } of categories) {
    for (const name of snapshot[key]) {
      // SEC-002: sanitize the LLM-supplied entity name before interpolating
      // into the entity path (traversal via prompt-injected name).
      // `entityIsNew` is keyed by the original `name` (in-memory lookup key),
      // only the on-disk path uses the sanitized slug.
      // 物理分层：实体可能在 entities/<subdir>/（已迁移）或扁平（未迁移），
      // 探测须双查——resolveEntityPath 读模式先子目录后扁平回退。
      probes.push({ name, filePath: await resolveEntityPath(projectPath, sanitizeEntitySlug(name), { subtype: key === "items" ? "item" : key.slice(0, -1) }), label })
    }
  }

  const existsResults = await Promise.all(
    probes.map(async (probe) => {
      try {
        return { probe, exists: await fileExists(probe.filePath), error: null as unknown }
      } catch (err) {
        if (isDefaultMissingFileError(err)) {
          return { probe, exists: false, error: null as unknown }
        }
        logger.warn("Chapter Ingest", "entity exists probe failed", {
          path: probe.filePath,
          error: toErrorMessage(err),
        })
        return { probe, exists: false, error: err }
      }
    }),
  )

  for (const { probe, exists, error } of existsResults) {
    if (error !== null) {
      warnings.push({
        type: "validation_failed",
        message: `实体存在性校验失败（${probe.label}: ${probe.name}）：${toErrorMessage(error)}`,
      })
    } else {
      snapshot.entityIsNew[probe.name] = !exists
      if (!exists) {
        warnings.push({ type: "entity_new", message: `新${probe.label}: ${probe.name}` })
      }
    }
  }

  return warnings
}

const DECEASED_LINE_RE = /(?:已故|死亡|阵亡|陨落|身亡|去世|战死|处决|伏诛|逝世|deceased|dead)/i
const DECEASED_NEGATION_RE = /(?:未死|没死|假死|复活|重生|并未死|尚在人世|存活|alive)/i
const DECEASED_NON_VICTIM_VERB_RE =
  /(?:埋葬|安葬|下葬|祭奠|悼念|缅怀|追忆|追悼|守墓|立碑|斩杀|击杀|杀死|杀害|刺杀|处决|害死|逼死|打死|亲手|目睹|听闻|得知|发现|看见|见到|提起|提及|回忆|想起|击败|战胜|追杀|埋了|葬了|killed|buried|mourned|witnessed)/i
const DECEASED_CLAUSE_BREAK_RE = /[，,。\.！？!?；;：:（）()【】]/
const DECEASED_ADJACENCY_MAX_GAP = 6
const FLASHBACK_MARKER_RE =
  /(?:回忆|往事|梦境|梦中|梦见|遗物|遗书|遗言|墓碑|灵位|祭奠|追忆|提起|提及|想起|悼念|缅怀|生前|昔日|当年|故人|flashback|memory|recalled)/i
const PROHIBITION_LINE_RE =
  /(?:绝不可|绝不能|永不可|永不能|决不可|决不能|不得再|不可再|绝不再|永不再|严禁|禁止|不可|不能|绝不|永不|不得|never|forbidden|cannot)/i
const EVENT_NEGATION_RE = /(?:未|没有|并未|禁止|不可|绝不|永不|不能|严禁|不得|拒绝|放弃|制止|阻止|never|not|refused)/i
const CANON_BULLET_LINE_RE = /^\s*(?:[-*•·]|\d+[.)、])\s+(.+)$/
const QUOTED_SPAN_RE = /[“「『"]([^”」』"\n]+)[”」』"]/g
const MIN_QUOTE_SPAN_LEN = 8
const GENERIC_ENTITY_STOPWORDS = new Set([
  "角色", "人物", "主角", "任何人", "全书", "本作", "世界", "凡人", "修士",
  "正典", "正史", "规则", "设定", "死亡", "已故", "阵亡", "陨落",
  "记录", "状态", "清单", "列表", "章节", "事件", "世界观", "背景", "摘要",
])
const LEADING_ACTION_VERB_RE =
  /^(?:再|继续|擅自|私自|随手|强行|任意|随意)?(?:使用|施展|动用|发动|释放|进入|踏入|打开|开启|接触|触碰|前往|离开|说出|提起|透露|泄露|违背|打破|破坏|携带|持有|服用|修炼|学习|唤醒|觉醒)/

interface CanonProhibitionRule {
  readonly ruleLine: string
  readonly subjectTokens: readonly string[]
  readonly actionTokens: readonly string[]
}

function stripCanonLinePrefix(line: string): string {
  return line.replace(/^\s*(?:[#>*\-•·]+|\d+[.)、])\s*/, "").trim()
}

function isValidDeceasedSubjectCandidate(
  cleanedLine: string,
  candidate: string,
  subjectEnd: number,
  markerStart: number,
  markerIsAttributive: boolean,
): boolean {
  if (!candidate || GENERIC_ENTITY_STOPWORDS.has(candidate)) return false
  if (subjectEnd > markerStart || markerIsAttributive) return false
  const gapToMarker = cleanedLine.slice(subjectEnd, markerStart)
  // 排除把施动者/祭奠者误抓为已故主语（如「林远在城外安葬了已故的师父老周」或「林远：埋葬了已故老周」）
  return !DECEASED_NON_VICTIM_VERB_RE.test(gapToMarker) && !/[，,。\.！？!?；;]/.test(gapToMarker)
}

const BRACKETED_DECEASED_GAP_RE =
  /^[\s:：—\-–(（]*$|^[\s:：—\-–]*(?:于|在|因|被|已|曾|早年|此前|现已|如今已|已经|确认|确定|状态(?:为)?|is\b|was\b|has\b)/i

function extractEntityFromDeceasedLine(cleanedLine: string): string | null {
  const markerMatch = cleanedLine.match(DECEASED_LINE_RE)
  if (!markerMatch || markerMatch.index === undefined) return null
  const markerStart = markerMatch.index
  const markerEnd = markerStart + markerMatch[0].length
  const markerIsAttributive = /^\s*[的之]/.test(cleanedLine.slice(markerEnd))

  const bracketed = cleanedLine.match(/(?:【([^】]{2,16})】|\*\*([^*]{2,16})\*\*)/)
  if (bracketed && bracketed.index !== undefined) {
    const candidate = (bracketed[1] ?? bracketed[2] ?? "").trim()
    const bracketEnd = bracketed.index + bracketed[0].length
    const gapLen = markerStart - bracketEnd
    const gapToMarker = gapLen >= 0 ? cleanedLine.slice(bracketEnd, markerStart) : ""
    // BZ-10 / SPEC-009：括注主语须紧邻死亡标记且间隔仅含连接标点/状语，避免「**天魔宗** 林舟已故」误标标签为死者。
    if (
      gapLen >= 0
      && gapLen <= DECEASED_ADJACENCY_MAX_GAP
      && BRACKETED_DECEASED_GAP_RE.test(gapToMarker)
      && isValidDeceasedSubjectCandidate(cleanedLine, candidate, bracketEnd, markerStart, markerIsAttributive)
    ) {
      return candidate
    }
  }

  const leading = cleanedLine.match(
    /^([\u4e00-\u9fff]{2,6}|[A-Z][a-zA-Z]{2,20}(?:\s+[A-Z][a-zA-Z]{2,20})?)(?=\s*(?:[:：—\-（(]|已故|于|在|死亡|阵亡|陨落|身亡|去世|战死|deceased|dead))/i,
  )
  if (leading) {
    const candidate = leading[1]!.trim()
    if (isValidDeceasedSubjectCandidate(cleanedLine, candidate, leading[0].length, markerStart, markerIsAttributive)) {
      return candidate
    }
  }

  // SPEC-009：前导分类标签（如「**天魔宗** 林舟已故」「[北境] 顾寒阵亡」）后紧跟真实主语时，抽取标签后的主语而非标签本身。
  const postTag = cleanedLine.match(
    /^(?:(?:\*\*[^*]{1,16}\*\*|\[[^\]]{1,16}\]|【[^】]{1,16}】)\s+)+([\u4e00-\u9fff]{2,6}|[A-Z][a-zA-Z]{2,20}(?:\s+[A-Z][a-zA-Z]{2,20})?)(?=\s*(?:[:：—\-（(]|已故|于|在|死亡|阵亡|陨落|身亡|去世|战死|deceased|dead))/i,
  )
  if (postTag) {
    const candidate = postTag[1]!.trim()
    if (isValidDeceasedSubjectCandidate(cleanedLine, candidate, postTag[0].length, markerStart, markerIsAttributive)) {
      return candidate
    }
  }
  return null
}

function isSafeDeceasedGap(gap: string): boolean {
  return (
    gap.length <= DECEASED_ADJACENCY_MAX_GAP
    && !DECEASED_CLAUSE_BREAK_RE.test(gap)
    && !DECEASED_NON_VICTIM_VERB_RE.test(gap)
  )
}

function isCandidateAdjacentForSpan(
  cleanedLine: string,
  idx: number,
  nEnd: number,
  mStart: number,
  mEnd: number,
  isAttributive: boolean,
): boolean {
  if (nEnd <= mStart) {
    // 定语前置修饰（如「已故的师父老周」）仅修饰后方名词，绝不回溯绑定前方主语（如「林远」）
    if (isAttributive) return false
    const gap = cleanedLine.slice(nEnd, mStart)
    if (/^(?:\*\*|[】\]])/.test(gap) && !BRACKETED_DECEASED_GAP_RE.test(gap.replace(/^(?:\*\*|[】\]])/, ""))) {
      return false
    }
    return /^\s*[（(]\s*$/.test(gap) || isSafeDeceasedGap(gap)
  }
  return idx >= mEnd && isSafeDeceasedGap(cleanedLine.slice(mEnd, idx))
}

function isCandidateAdjacentToDeceasedMarker(cleanedLine: string, candidateName: string): boolean {
  const markerRe = new RegExp(DECEASED_LINE_RE.source, "gi")
  let markerMatch: RegExpExecArray | null
  while ((markerMatch = markerRe.exec(cleanedLine)) !== null) {
    const mStart = markerMatch.index
    const mEnd = mStart + markerMatch[0].length
    const isAttributive = /^\s*[的之]/.test(cleanedLine.slice(mEnd))

    let searchFrom = 0
    while (searchFrom <= cleanedLine.length - candidateName.length) {
      const idx = cleanedLine.indexOf(candidateName, searchFrom)
      if (idx === -1) break
      searchFrom = idx + 1
      if (isCandidateAdjacentForSpan(cleanedLine, idx, idx + candidateName.length, mStart, mEnd, isAttributive)) {
        return true
      }
    }
  }
  return false
}

function extractDeceasedCanonFacts(
  canonContent: string,
  candidateNames: readonly string[],
): Map<string, string> {
  const deceasedMap = new Map<string, string>()
  for (const rawLine of canonContent.split(/\r?\n/)) {
    const cleaned = stripCanonLinePrefix(rawLine)
    if (!cleaned || !DECEASED_LINE_RE.test(cleaned) || DECEASED_NEGATION_RE.test(cleaned)) {
      continue
    }
    const extracted = extractEntityFromDeceasedLine(cleaned)
    if (extracted) {
      if (!deceasedMap.has(extracted)) {
        deceasedMap.set(extracted, cleaned)
      }
      // 显式抽取出已故主语后，不再盲扫同行其他人物（避免把「林长风：已故（被林远埋葬）」里的林远误标已故）；
      // 仅对属于主语称谓后缀的候选名（如「师父老周」→「老周」）做归并。
      for (const name of candidateNames) {
        const trimmed = name.trim()
        if (trimmed.length >= 2 && extracted.endsWith(trimmed) && !deceasedMap.has(trimmed)) {
          deceasedMap.set(trimmed, cleaned)
        }
      }
      continue
    }
    for (const name of candidateNames) {
      const trimmed = name.trim()
      if (
        trimmed.length >= 2
        && !deceasedMap.has(trimmed)
        && isCandidateAdjacentToDeceasedMarker(cleaned, trimmed)
      ) {
        deceasedMap.set(trimmed, cleaned)
      }
    }
  }
  return deceasedMap
}

function extractClauseTokens(segment: string): string[] {
  const parts = segment
    .replace(/（[^）]*）|\([^)]*\)/g, " ")
    .split(/[在将于把向对内中外的地得与和及或、，。；：:;,（）()\s]+/)
  const tokens: string[] = []
  for (const rawPart of parts) {
    const trimmed = rawPart
      .replace(/^(?:任何|所有|凡是|一切|严格|绝对|一律)/g, "")
      .replace(/(?:行为|事情|情况|方式|手段|能力|权力|资格|现象|原则|铁律|禁令)$/g, "")
      .trim()
    if (!trimmed || PROHIBITION_LINE_RE.test(trimmed)) continue
    const strippedVerb = trimmed.replace(LEADING_ACTION_VERB_RE, "").trim()
    const candidate = strippedVerb.length >= 2 ? strippedVerb : trimmed
    if (GENERIC_ENTITY_STOPWORDS.has(candidate)) continue
    if (/^[\u4e00-\u9fff]{2,12}$/.test(candidate)) {
      tokens.push(candidate)
    } else if (/^[a-zA-Z0-9_-]{3,24}$/.test(candidate)) {
      tokens.push(candidate.toLowerCase())
    }
  }
  return [...new Set(tokens)]
}

function eventMatchesToken(event: string, lowerEvent: string, token: string): boolean {
  return /^[a-z0-9_-]+$/.test(token) ? lowerEvent.includes(token) : event.includes(token)
}

function extractCanonProhibitionRules(canonContent: string): CanonProhibitionRule[] {
  const rules: CanonProhibitionRule[] = []
  for (const rawLine of canonContent.split(/\r?\n/)) {
    const bulletMatch = rawLine.match(CANON_BULLET_LINE_RE)
    if (!bulletMatch) continue
    const ruleLine = bulletMatch[1]!.trim()
    const prohibMatch = ruleLine.match(PROHIBITION_LINE_RE)
    if (!prohibMatch || prohibMatch.index === undefined) continue
    const before = ruleLine.slice(0, prohibMatch.index).trim()
    const after = ruleLine.slice(prohibMatch.index + prohibMatch[0].length).trim()
    const subjectTokens = extractClauseTokens(before)
    const actionTokens = extractClauseTokens(after)
    if (actionTokens.length === 0) continue
    rules.push({ ruleLine, subjectTokens, actionTokens })
  }
  return rules
}

function extractUngroundedQuoteWarnings(
  events: readonly string[],
  chapterContent: string,
): ValidationWarning[] {
  const normalizedChapter = chapterContent.replace(/\s+/g, "")
  if (!normalizedChapter) return []
  const warnings: ValidationWarning[] = []
  for (const event of events) {
    const matches = event.matchAll(new RegExp(QUOTED_SPAN_RE.source, "g"))
    for (const match of matches) {
      const rawQuote = (match[1] ?? "").trim()
      const normalizedQuote = rawQuote.replace(/\s+/g, "")
      if (normalizedQuote.length < MIN_QUOTE_SPAN_LEN) continue
      if (!normalizedChapter.includes(normalizedQuote)) {
        warnings.push({
          type: "canon_conflict",
          message: `引用片段未在章节正文中找到原文依据: 「${rawQuote}」 (事件: "${event}")`,
        })
      }
    }
  }
  return warnings
}

const CANON_CONFLICT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/推翻|打破|改写了|不再是/, "设定推翻"],
  [/之前.+错误|误解|记错|搞错/, "历史修正"],
  [/实际上.+不是|真相是|真正.*是/, "真相揭示"],
]

function evaluateEventProhibitionConflicts(
  event: string,
  prohibitionRules: readonly CanonProhibitionRule[],
  warnings: ValidationWarning[],
): void {
  if (EVENT_NEGATION_RE.test(event)) return
  const lowerEvent = event.toLowerCase()
  for (const rule of prohibitionRules) {
    const subjectMatched =
      rule.subjectTokens.length === 0
      || rule.subjectTokens.some((tok) => eventMatchesToken(event, lowerEvent, tok))
    if (!subjectMatched) continue
    const matchedActionCount = rule.actionTokens.filter((tok) =>
      eventMatchesToken(event, lowerEvent, tok),
    ).length
    const requiredActionHits =
      rule.subjectTokens.length === 0 && rule.actionTokens.length >= 2 ? 2 : 1
    if (matchedActionCount >= requiredActionHits) {
      warnings.push({
        type: "canon_conflict",
        message: `违反正典禁令「${rule.ruleLine}」: "${event}"`,
      })
    }
  }
}

function evaluateSingleEventCanonConflicts(
  event: string,
  deceasedFacts: ReadonlyMap<string, string>,
  prohibitionRules: readonly CanonProhibitionRule[],
  flaggedDeceased: Set<string>,
  deceasedFlashbackOnly: Map<string, boolean>,
  warnings: ValidationWarning[],
): void {
  for (const [regex, label] of CANON_CONFLICT_PATTERNS) {
    if (regex.test(event)) {
      warnings.push({
        type: "canon_conflict",
        message: `${label}: "${event}" 可能与正史规则存在潜在冲突`,
      })
      break
    }
  }

  for (const [name, canonLine] of deceasedFacts) {
    if (!event.includes(name)) continue
    if (FLASHBACK_MARKER_RE.test(event)) {
      if (!deceasedFlashbackOnly.has(name)) deceasedFlashbackOnly.set(name, true)
      continue
    }
    deceasedFlashbackOnly.set(name, false)
    if (!flaggedDeceased.has(name)) {
      flaggedDeceased.add(name)
      warnings.push({
        type: "canon_conflict",
        message: `已故角色复现冲突: "${name}" 在正史中已记为死亡（${canonLine}），但事件 "${event}" 未标明回忆/遗物语境`,
      })
    }
  }

  evaluateEventProhibitionConflicts(event, prohibitionRules, warnings)
}

export async function validateCanonConflicts(
  projectPath: string,
  snapshot: ChapterSnapshot,
  options?: { readonly chapterContent?: string },
): Promise<ValidationWarning[]> {
  const warnings: ValidationWarning[] = []
  const canonPath = `${projectPath}/wiki/canon.md`

  let canonContent = ""
  try {
    canonContent = await readFile(canonPath)
  } catch (err) {
    if (isDefaultMissingFileError(err)) {
      logger.warn("Chapter Ingest", "canon file missing, skip conflict check (non-fatal)", {
        error: toErrorMessage(err),
      })
      return warnings
    }
    logger.error("Chapter Ingest", "read canon file failed during conflict validation", {
      path: canonPath,
      error: toErrorMessage(err),
    })
    throw err
  }

  const characters = Array.isArray(snapshot.characters) ? snapshot.characters : []
  const deceasedFacts = extractDeceasedCanonFacts(canonContent, characters)
  const prohibitionRules = extractCanonProhibitionRules(canonContent)
  const flaggedDeceased = new Set<string>()
  const deceasedFlashbackOnly = new Map<string, boolean>()

  for (const event of snapshot.events) {
    evaluateSingleEventCanonConflicts(
      event,
      deceasedFacts,
      prohibitionRules,
      flaggedDeceased,
      deceasedFlashbackOnly,
      warnings,
    )
  }

  for (const name of characters) {
    const canonLine = deceasedFacts.get(name)
    if (!canonLine || flaggedDeceased.has(name)) continue
    if (deceasedFlashbackOnly.get(name) === true) continue
    flaggedDeceased.add(name)
    warnings.push({
      type: "canon_conflict",
      message: `已故角色出场冲突: "${name}" 在正史中已记为死亡（${canonLine}），却出现在本章活跃人物列表中`,
    })
  }

  if (typeof options?.chapterContent === "string" && options.chapterContent.trim().length > 0) {
    warnings.push(...extractUngroundedQuoteWarnings(snapshot.events, options.chapterContent))
  }

  return warnings
}
