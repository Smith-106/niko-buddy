/**
 * Duplicate-entity / -concept detection and merge for wiki maintenance.
 *
 * Problem: across re-ingests, the LLM names the same underlying
 * topic differently — `paos` vs `聚磷菌`, `dpao` vs `dpaos` (plural)
 * vs `反硝化除磷菌`, `vfa` vs `volatile-fatty-acids`. Each becomes a
 * separate page even though they're the same entity. The page-merge
 * layer only catches *exact* slug collisions; this module catches
 * the soft-collision case via an LLM-driven self-check.
 *
 * Three stages, each independently testable:
 *
 *   1. extractEntitySummaries: walk wiki/entities and wiki/concepts,
 *      pull (slug, title, description, tags) per page. Pure-data;
 *      no LLM.
 *   2. detectDuplicateGroups: hand the summary list to an LLM, ask
 *      it to identify groups of slugs likely to refer to the same
 *      thing. Returns parsed JSON groups with reason + confidence.
 *      The LLM call is injected so unit tests don't hit a model.
 *   3. mergeDuplicateGroup: given a confirmed group + chosen
 *      canonical slug, merge bodies (LLM call), union frontmatter
 *      array fields (deterministic), rewrite every wikilink /
 *      `related:` reference / index.md entry across the wiki, and
 *      package up a result the caller writes to disk + backs up.
 *
 * The caller (UI) is responsible for filesystem reads/writes and
 * for showing the user the candidate groups. This module only
 * transforms data.
 */

import { pinyin } from "pinyin-pro"
import { parseFrontmatter } from "./frontmatter"
import { todayStamp } from "./utils"
import {
  parseFrontmatterArray,
  mergeArrayFieldsIntoContent,
  writeFrontmatterArray,
} from "./sources-merge"

// ──────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────

export interface EntitySummary {
  /** kebab-case slug (basename without `.md`). */
  slug: string
  /** Path relative to project root, e.g. `wiki/entities/foo.md`. */
  path: string
  /** entity | concept | source | ... — frontmatter `type` field. */
  type: string
  title: string
  /** Optional one-line description from frontmatter `description`,
   *  or the first non-empty body paragraph as a fallback. Truncated
   *  to ~200 chars to keep the detector prompt small. */
  description?: string
  tags: string[]
  /** Canonical aliases declared by the page frontmatter. */
  aliases?: string[]
}

export interface DuplicateGroup {
  /** Two or more slugs from the input list. */
  slugs: string[]
  /** Why the model believes these are duplicates. Short prose. */
  reason: string
  confidence: "high" | "medium" | "low"
}

export interface MergeRequest {
  /** Pages in the duplicate group, with their full content loaded. */
  group: { slug: string; path: string; content: string }[]
  /** Slug to keep. Must be one of group[].slug. The other pages
   *  are deleted; their wikilinks/related entries get rewritten
   *  to point here. */
  canonicalSlug: string
  /** Every other .md under the project's wiki/ tree. Used to
   *  rewrite cross-references when the merge replaces multiple
   *  pages with one. */
  otherWikiPages: { path: string; content: string }[]
}

export interface MergeResult {
  /** Final content of the canonical page (frontmatter + body),
   *  after LLM body merge + deterministic frontmatter unification. */
  canonicalContent: string
  /** Path of the canonical page on disk (one of the group's). */
  canonicalPath: string
  /** Cross-reference rewrites in other wiki pages. Caller writes
   *  each (path → newContent) back to disk. */
  rewrites: { path: string; newContent: string }[]
  /** Paths to delete after canonical + rewrites are written.
   *  Excludes the canonical path. */
  pagesToDelete: string[]
  /** Snapshot of every file the merge touches BEFORE the merge
   *  was computed. Caller persists this to .niko-buddy/page-history/
   *  before writing changes so a bad merge can be rolled back. */
  backup: { path: string; content: string }[]
}

/**
 * Generic two-prompt LLM call. Both detector and merger use it.
 * Production wraps `streamChat`; tests use mocks.
 */
export type DedupLlmCall = (
  systemPrompt: string,
  userMessage: string,
  signal?: AbortSignal,
) => Promise<string>

// ──────────────────────────────────────────────────────────────────
// Stage 1: extract summaries (no LLM)
// ──────────────────────────────────────────────────────────────────

/**
 * Build an EntitySummary from a single page's path + content.
 * `pathRelativeToProject` should be the canonical wiki-relative
 * form (`wiki/entities/foo.md`) so callers downstream can derive
 * slugs consistently.
 */
export function extractEntitySummary(
  pathRelativeToProject: string,
  content: string,
): EntitySummary | null {
  const { frontmatter, body } = parseFrontmatter(content)
  if (!frontmatter) return null
  const type = stringField(frontmatter.type) ?? "unknown"
  const title = stringField(frontmatter.title) ?? slugFromPath(pathRelativeToProject)
  const description = stringField(frontmatter.description) ?? firstBodyParagraph(body)
  const tags = arrayField(frontmatter.tags)
  const aliases = arrayField(frontmatter.aliases)
  return {
    slug: slugFromPath(pathRelativeToProject),
    path: pathRelativeToProject,
    type,
    title,
    description: description ? truncate(description, 200) : undefined,
    tags,
    aliases,
  }
}

function slugFromPath(path: string): string {
  /* v8 ignore next */
  const base = path.split("/").pop() ?? path
  return base.replace(/\.md$/, "")
}

function stringField(v: unknown): string | undefined {
  if (typeof v === "string" && v.trim() !== "") return v.trim()
  return undefined
}

function arrayField(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "")
}

function firstBodyParagraph(body: string): string | undefined {
  const lines = body.split("\n").map((l) => l.trim()).filter(Boolean)
  // Skip leading h1/h2 lines so the description isn't just the title again.
  for (const line of lines) {
    if (line.startsWith("#")) continue
    if (line.startsWith("|")) continue // table — too noisy
    return line
  }
  return undefined
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max - 1) + "…"
}

export interface EntityLinkCandidate {
  type: "character" | "location" | "organization" | "item"
  canonicalName: string
  aliases: string[]
  source: "title" | "alias" | "slug"
}

export interface EntityLinkIndex {
  /** Names that resolve uniquely within an entity kind; ambiguous same-kind keys are omitted. */
  byNormalizedName: Record<string, EntityLinkCandidate[]>
}

/** Conservative key for deterministic entity linking (case/width/punctuation agnostic). */
export function normalizeEntityLinkKey(value: string): string {
  return value
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase()
    .replace(/[\s\-_·・,，。.!！?？:：'"`]/g, "")
}

export function buildEntityLinkIndex(summaries: EntitySummary[]): EntityLinkIndex {
  const candidates = new Map<string, EntityLinkCandidate[]>()
  const add = (name: string, candidate: EntityLinkCandidate) => {
    const key = normalizeEntityLinkKey(name)
    if (!key) return
    const list = candidates.get(key) ?? []
    if (!list.some((item) => item.canonicalName === candidate.canonicalName && item.type === candidate.type)) {
      list.push(candidate)
    }
    candidates.set(key, list)
  }

  for (const summary of summaries) {
    if (!(summary.type === "entity" || summary.type === "character" || summary.type === "location" || summary.type === "organization" || summary.type === "item")) continue
    const type = summary.type === "entity" ? inferEntityLinkType(summary.tags) : summary.type
    const candidate: EntityLinkCandidate = {
      type,
      canonicalName: summary.title,
      aliases: summary.aliases ?? [],
      source: "title",
    }
    add(summary.title, candidate)
    add(summary.slug, { ...candidate, source: "slug" })
    for (const alias of summary.aliases ?? []) add(alias, { ...candidate, source: "alias" })
  }

  const byNormalizedName: Record<string, EntityLinkCandidate[]> = {}
  for (const [key, values] of candidates) {
    const byType = new Map<EntityLinkCandidate["type"], EntityLinkCandidate[]>()
    for (const value of values) {
      const sameType = byType.get(value.type) ?? []
      /* v8 ignore next */
      if (!sameType.some((item) => item.canonicalName === value.canonicalName)) sameType.push(value)
      byType.set(value.type, sameType)
    }
    const unique = Array.from(byType.values()).flatMap((sameType) => sameType.length === 1 ? sameType : [])
    if (unique.length > 0) byNormalizedName[key] = unique
  }
  return { byNormalizedName }
}

export function resolveEntityLink(index: EntityLinkIndex, name: string, type: EntityLinkCandidate["type"]): EntityLinkCandidate | null {
  return index.byNormalizedName[normalizeEntityLinkKey(name)]?.find((candidate) => candidate.type === type) ?? null
}

function inferEntityLinkType(tags: string[]): EntityLinkCandidate["type"] {
  if (tags.includes("location")) return "location"
  if (tags.includes("organization")) return "organization"
  if (tags.includes("item")) return "item"
  return "character"
}



const DETECTOR_SYSTEM_PROMPT = `You are a wiki maintenance assistant. You will receive a list of entity / concept pages from a wiki. Identify groups of slugs that likely refer to the same underlying topic under different names — for example:

- Same name in two languages (English vs Chinese, etc.)
- Plural vs singular form (e.g. "dpao" vs "dpaos")
- Abbreviation vs full form (e.g. "vfa" vs "volatile-fatty-acids")
- Synonyms in the same language
- The same proper noun spelled differently

Output ONLY valid JSON. No prose, no markdown fences, no explanation outside the JSON. The schema is:

{
  "groups": [
    {
      "slugs": ["slug-a", "slug-b"],
      "reason": "Both refer to X; first is English, second is Chinese.",
      "confidence": "high"
    }
  ]
}

Rules:
- Only include groups of 2 or more slugs from the input list.
- "high" = clearly the same entity, only naming differs.
- "medium" = likely the same but context-dependent.
- "low" = uncertain; user should review carefully.
- Never invent slugs that aren't in the input.
- If no duplicates exist, output {"groups": []}.
- Pages of different \`type\` (e.g. an entity and a concept) usually should NOT be grouped — only group across types when they're unambiguously the same thing.`

// ──────────────────────────────────────────────────────────────────
// Zero-LLM Pre-Clustering: 2/3-gram Dice/Jaccard + Pinyin Phonetic
// ──────────────────────────────────────────────────────────────────

export interface DuplicateCandidatePair {
  slugA: string
  slugB: string
  score: number
  ngramScore: number
  phoneticScore: number
  acronymScore: number
}

export interface PreClusterOptions {
  /** 候选对最低综合相似度阈值（默认 0.38） */
  minScore?: number
}

export interface PreClusterResult {
  pairs: DuplicateCandidatePair[]
  clusters: EntitySummary[][]
  candidateSlugs: Set<string>
}

export interface DetectDuplicateGroupsOptions {
  signal?: AbortSignal
  notDuplicates?: string[][]
  /** 显式启用/关闭零 LLM 预聚类；缺省在条目数 >= preClusterThreshold (默认 20) 时自动开启 */
  preCluster?: boolean
  preClusterThreshold?: number
  preClusterMinScore?: number
}

export function buildCharNgrams(text: string, sizes: readonly number[] = [2, 3]): Set<string> {
  const norm = normalizeEntityLinkKey(text)
  const out = new Set<string>()
  if (!norm) return out
  const chars = Array.from(norm)
  if (chars.length < 2) {
    out.add(norm)
    return out
  }
  for (const n of sizes) {
    if (chars.length < n) continue
    for (let i = 0; i <= chars.length - n; i += 1) {
      out.add(chars.slice(i, i + n).join(""))
    }
  }
  if (out.size === 0) out.add(norm)
  return out
}

export function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  for (const item of smaller) {
    if (larger.has(item)) inter += 1
  }
  const union = a.size + b.size - inter
  return union === 0 ? 0 : inter / union
}

export function diceSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  for (const item of smaller) {
    if (larger.has(item)) inter += 1
  }
  return (2 * inter) / (a.size + b.size)
}

function toDedupPinyin(text: string): { full: string; initials: string } {
  const cleaned = text.trim()
  if (!cleaned) return { full: "", initials: "" }
  try {
    const syllables = pinyin(cleaned, { toneType: "none", type: "array" })
      .map((s) => s.toLowerCase().replace(/[^a-z0-9]/g, ""))
      .filter(Boolean)
    if (syllables.length === 0) {
      const ascii = normalizeEntityLinkKey(cleaned)
      return { full: ascii, initials: ascii }
    }
    const full = syllables.join("")
    const initials = syllables.map((s) => s[0] ?? "").join("")
    return { full, initials }
  } catch {
    const fallback = normalizeEntityLinkKey(cleaned)
    return { full: fallback, initials: fallback }
  }
}

function asciiInitialsOf(text: string): string {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  if (words.length <= 1) return words[0] ?? ""
  return words.map((w) => w[0] ?? "").join("")
}

function entityVariants(summary: EntitySummary): string[] {
  const raw = [summary.title, summary.slug, ...(summary.aliases ?? [])]
  const unique = new Set<string>()
  for (const item of raw) {
    const trimmed = item.trim()
    if (trimmed) unique.add(trimmed)
  }
  return [...unique]
}

export function scoreDuplicatePair(a: EntitySummary, b: EntitySummary): DuplicateCandidatePair {
  const variantsA = entityVariants(a)
  const variantsB = entityVariants(b)

  let maxNgram = 0
  let maxPhonetic = 0
  let maxAcronym = 0

  for (const va of variantsA) {
    const normA = normalizeEntityLinkKey(va)
    const ngA = buildCharNgrams(va)
    const pyA = toDedupPinyin(va)
    const pyNgA = buildCharNgrams(pyA.full)
    const initA = asciiInitialsOf(va)

    for (const vb of variantsB) {
      const normB = normalizeEntityLinkKey(vb)
      if (normA && normA === normB) {
        maxNgram = 1
      } else {
        const ngB = buildCharNgrams(vb)
        const sim = Math.max(diceSimilarity(ngA, ngB), jaccardSimilarity(ngA, ngB))
        if (sim > maxNgram) maxNgram = sim
      }

      const pyB = toDedupPinyin(vb)
      if (pyA.full && pyB.full) {
        if (pyA.full === pyB.full) {
          maxPhonetic = 1
        } else {
          const pyNgB = buildCharNgrams(pyB.full)
          const pySim = Math.max(diceSimilarity(pyNgA, pyNgB), jaccardSimilarity(pyNgA, pyNgB))
          if (pySim > maxPhonetic) maxPhonetic = pySim
        }
      }

      const initB = asciiInitialsOf(vb)
      if (
        (normA.length >= 2 && initB.length >= 2 && normA === initB) ||
        (normB.length >= 2 && initA.length >= 2 && normB === initA)
      ) {
        maxAcronym = 1
      }
    }
  }

  const score = Math.max(maxNgram, maxPhonetic * 0.95, maxAcronym * 0.9)
  return {
    slugA: a.slug,
    slugB: b.slug,
    score,
    ngramScore: maxNgram,
    phoneticScore: maxPhonetic,
    acronymScore: maxAcronym,
  }
}

/**
 * 零 LLM 候选对预聚类：组合 2/3-gram 字符相似度与 pinyin-pro 音近相似度，
 * 使用并查集产出待 LLM 终审的连通候选簇。
 */
export function preClusterDuplicateCandidates(
  summaries: readonly EntitySummary[],
  options: PreClusterOptions = {},
): PreClusterResult {
  const minScore = options.minScore ?? 0.38
  const n = summaries.length
  const parent = Array.from({ length: n }, (_, i) => i)
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!
      x = parent[x]!
    }
    return x
  }
  const union = (x: number, y: number) => {
    const rx = find(x)
    const ry = find(y)
    if (rx !== ry) parent[ry] = rx
  }

  const pairs: DuplicateCandidatePair[] = []
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const pair = scoreDuplicatePair(summaries[i]!, summaries[j]!)
      if (pair.score >= minScore) {
        pairs.push(pair)
        union(i, j)
      }
    }
  }

  pairs.sort((x, y) => y.score - x.score)
  const groups = new Map<number, EntitySummary[]>()
  for (let i = 0; i < n; i += 1) {
    const root = find(i)
    const list = groups.get(root) ?? []
    list.push(summaries[i]!)
    groups.set(root, list)
  }

  const clusters = [...groups.values()].filter((g) => g.length >= 2)
  const candidateSlugs = new Set<string>()
  for (const c of clusters) {
    for (const s of c) candidateSlugs.add(s.slug)
  }

  return { pairs, clusters, candidateSlugs }
}

/**
 * Run the LLM duplicate-detector. The caller hands in summaries
 * (typically every entity + concept page in the wiki) and a
 * function that wraps an LLM call. When pre-clustering is active,
 * low-similarity unrelated entries are filtered before LLM adjudication.
 */
export async function detectDuplicateGroups(
  summaries: EntitySummary[],
  llmCall: DedupLlmCall,
  options: DetectDuplicateGroupsOptions = {},
): Promise<DuplicateGroup[]> {
  if (summaries.length < 2) return []

  const validSlugs = new Set(summaries.map((s) => s.slug))
  const notDupSet = new Set(
    (options.notDuplicates ?? []).map((g) => normalizeGroupKey(g)),
  )

  const threshold = options.preClusterThreshold ?? 20
  const usePreCluster =
    options.preCluster === true ||
    (options.preCluster !== false && summaries.length >= threshold)

  if (usePreCluster) {
    const pre = preClusterDuplicateCandidates(summaries, { minScore: options.preClusterMinScore })
    if (pre.clusters.length === 0) return []
    const collected: DuplicateGroup[] = []
    const seenKeys = new Set<string>()
    for (const cluster of pre.clusters) {
      const userMessage = buildDetectorUserMessage(cluster)
      const response = await llmCall(DETECTOR_SYSTEM_PROMPT, userMessage, options.signal)
      for (const g of parseDetectorResponse(response)) {
        const filtered = g.slugs.filter((s) => validSlugs.has(s))
        if (filtered.length < 2) continue
        const key = normalizeGroupKey(filtered)
        if (notDupSet.has(key) || seenKeys.has(key)) continue
        seenKeys.add(key)
        collected.push({ ...g, slugs: filtered })
      }
    }
    return collected
  }

  const userMessage = buildDetectorUserMessage(summaries)
  const response = await llmCall(DETECTOR_SYSTEM_PROMPT, userMessage, options.signal)
  const parsed = parseDetectorResponse(response)

  return parsed
    .map((g) => ({ ...g, slugs: g.slugs.filter((s) => validSlugs.has(s)) }))
    .filter((g) => g.slugs.length >= 2)
    .filter((g) => !notDupSet.has(normalizeGroupKey(g.slugs)))
}

function buildDetectorUserMessage(summaries: EntitySummary[]): string {
  const lines = summaries.map((s) => {
    const tagPart = s.tags.length > 0 ? ` [${s.tags.join(", ")}]` : ""
    const descPart = s.description ? ` — ${s.description}` : ""
    return `- type=${s.type}, slug=${s.slug}, title=${JSON.stringify(s.title)}${tagPart}${descPart}`
  })
  return `## Wiki pages to scan (${summaries.length} entries)\n\n${lines.join("\n")}\n\nReturn duplicate groups as JSON only.`
}

/**
 * Tolerant JSON extraction. The LLM might wrap output in code
 * fences (\`\`\`json), prepend "Sure, here you go:", or trail
 * with a polite "Let me know if...". Pull the first {…} block
 * with balanced braces and parse it. Returns [] for any failure
 * — the caller treats "no duplicates found" identically to "LLM
 * output garbled".
 */
export function parseDetectorResponse(raw: string): DuplicateGroup[] {
  const jsonText = extractFirstJsonObject(raw)
  if (!jsonText) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return []
  }
  /* v8 ignore next */
  if (!parsed || typeof parsed !== "object") return []
  const groupsRaw = (parsed as { groups?: unknown }).groups
  if (!Array.isArray(groupsRaw)) return []

  const out: DuplicateGroup[] = []
  for (const g of groupsRaw) {
    if (!g || typeof g !== "object") continue
    const obj = g as Record<string, unknown>
    const slugs = Array.isArray(obj.slugs)
      ? obj.slugs.filter((s): s is string => typeof s === "string")
      : []
    if (slugs.length < 2) continue
    const reason = typeof obj.reason === "string" ? obj.reason : ""
    const confidence: DuplicateGroup["confidence"] =
      obj.confidence === "high" || obj.confidence === "medium"
        ? obj.confidence
        : "low"
    out.push({ slugs, reason, confidence })
  }
  return out
}

/** Extract the first balanced `{...}` substring from arbitrary text. */
function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{")
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escape = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (escape) {
      escape = false
      continue
    }
    if (ch === "\\") {
      escape = true
      continue
    }
    if (ch === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

/** Canonical key for a group — lowercased, sorted, comma-joined. */
function normalizeGroupKey(slugs: string[]): string {
  return [...slugs].map((s) => s.toLowerCase()).sort().join(",")
}

// ──────────────────────────────────────────────────────────────────
// Stage 3: merge a confirmed duplicate group
// ──────────────────────────────────────────────────────────────────

const MERGER_SYSTEM_PROMPT = `You are a wiki maintenance assistant. You will be given several wiki pages that all describe the same entity or concept under different names. Merge them into a single coherent wiki page.

Output the COMPLETE merged file (frontmatter + body). The first character of your response MUST be "-" (the opening of "---"). No preamble, no explanation outside the file.

Rules:
- Preserve every distinct factual claim from every input page.
- Eliminate redundancy (don't say the same thing twice across sections).
- Reorganize sections so the structure is logical for the unified topic, not a concatenation of inputs.
- Use [[wikilink]] syntax in the body where the inputs did.
- Frontmatter: keep the standard fields (type, title, created, updated, tags, related, sources). The caller will overwrite sources / tags / related / updated with deterministic unions afterward — your job is to produce a sensible body and reasonable frontmatter shape.
- Pick the most descriptive title. If the inputs use different languages, prefer the language that matches the majority of the body content.`

const FIELDS_TO_UNION = ["sources", "tags", "related"] as const

/**
 * Compute everything needed to merge a confirmed duplicate group:
 *   - LLM call to produce the merged canonical body
 *   - Deterministic frontmatter union (sources, tags, related)
 *   - Canonical slug enforcement on title path
 *   - Cross-reference rewrites across every other wiki page
 *   - Backup snapshot of all touched files
 *
 * Returns a MergeResult; the CALLER is responsible for actually
 * writing canonicalContent + each rewrite + deleting the merged-
 * away files + storing the backup. Splitting compute from I/O
 * keeps this testable.
 */
export async function mergeDuplicateGroup(
  req: MergeRequest,
  llmCall: DedupLlmCall,
  options: { signal?: AbortSignal; today?: () => string } = {},
): Promise<MergeResult> {
  const canonical = req.group.find((p) => p.slug === req.canonicalSlug)
  if (!canonical) {
    throw new Error(
      `canonicalSlug "${req.canonicalSlug}" is not in the group: ${req.group.map((p) => p.slug).join(", ")}`,
    )
  }
  if (req.group.length < 2) {
    throw new Error("mergeDuplicateGroup requires at least 2 pages in the group")
  }

  // 1. LLM body merge
  const userMessage = buildMergerUserMessage(req.group)
  const llmOutput = await llmCall(MERGER_SYSTEM_PROMPT, userMessage, options.signal)

  // 2. Frontmatter union (deterministic post-processing of LLM output).
  //    For each unioned field, fold every input page's values into
  //    the LLM output via mergeArrayFieldsIntoContent.
  let merged = llmOutput
  for (const page of req.group) {
    merged = mergeArrayFieldsIntoContent(merged, page.content, [...FIELDS_TO_UNION])
  }

  // 3. Stamp updated to today and force a sensible title.
  const today = (options.today ?? defaultToday)()
  merged = setFrontmatterScalar(merged, "updated", today)
  // If LLM output's frontmatter parses cleanly we leave its title;
  // if not, the application layer doesn't try to manufacture one.

  // 4. Cross-reference rewrites: every other wiki page that mentions
  //    a non-canonical slug needs its wikilinks / related entries
  //    rewritten to the canonical.
  const slugRedirects = new Map<string, string>()
  for (const page of req.group) {
    if (page.slug !== req.canonicalSlug) {
      slugRedirects.set(page.slug, req.canonicalSlug)
    }
  }
  const rewrites: MergeResult["rewrites"] = []
  for (const page of req.otherWikiPages) {
    const rewritten = rewriteCrossReferences(page.content, slugRedirects)
    if (rewritten !== page.content) {
      rewrites.push({ path: page.path, newContent: rewritten })
    }
  }

  // 5. Backup: every touched file's PRE-merge content.
  const backup: MergeResult["backup"] = []
  for (const page of req.group) {
    backup.push({ path: page.path, content: page.content })
  }
  for (const r of rewrites) {
    const orig = req.otherWikiPages.find((p) => p.path === r.path)
    /* v8 ignore next */
    if (orig) backup.push({ path: orig.path, content: orig.content })
  }

  // 6. Pages to delete: every group member except the canonical.
  const pagesToDelete = req.group
    .filter((p) => p.slug !== req.canonicalSlug)
    .map((p) => p.path)

  return {
    canonicalContent: merged,
    canonicalPath: canonical.path,
    rewrites,
    pagesToDelete,
    backup,
  }
}

function buildMergerUserMessage(
  group: { slug: string; content: string }[],
): string {
  const sections = group.map((p, i) => {
    return [
      `## Page ${i + 1} (slug: ${p.slug})`,
      "",
      p.content,
      "",
    ].join("\n")
  })
  return [
    `These ${group.length} wiki pages have been confirmed by the user to describe the same topic.`,
    `Merge them into a single coherent page (the canonical slug will be "${group[0].slug}" or whichever the caller chose).`,
    "",
    sections.join("\n---\n\n"),
    "",
    "Now output the merged file. First character must be `-`.",
  ].join("\n")
}

/**
 * Rewrite cross-references to merged-away slugs throughout one
 * page's content. Three forms get rewritten:
 *
 *   1. `[[old-slug]]` and `[[old-slug|alias]]` in the body
 *      — replace just the target portion, keep alias if present.
 *   2. `related: [..., old-slug, ...]` (inline form) — substitute
 *      old-slug with canonical inside the array, then dedup.
 *   3. `related:\n  - old-slug` (block form) — same substitution.
 *
 * `wiki/index.md`-style listings of files are out of scope here —
 * the caller handles index regeneration separately.
 */
export function rewriteCrossReferences(
  content: string,
  slugRedirects: Map<string, string>,
): string {
  let out = content

  // 1. Wikilinks in the body — both [[slug]] and [[slug|alias]].
  for (const [oldSlug, newSlug] of slugRedirects) {
    const escaped = escapeRegex(oldSlug)
    const re = new RegExp(`\\[\\[${escaped}(\\|[^\\]]+)?\\]\\]`, "g")
    out = out.replace(re, (_match, alias) => `[[${newSlug}${alias ?? ""}]]`)
  }

  // 2. & 3. `related` field — re-parse and rewrite.
  const existing = parseFrontmatterArray(out, "related")
  if (existing.length > 0) {
    const rewritten = existing.map((s) => slugRedirects.get(s) ?? s)
    // Deduplicate (case-insensitive, first-seen casing wins)
    const seen = new Set<string>()
    const unique: string[] = []
    for (const s of rewritten) {
      const k = s.toLowerCase()
      if (seen.has(k)) continue
      seen.add(k)
      unique.push(s)
    }
    if (
      unique.length !== existing.length ||
      unique.some((s, i) => s !== existing[i])
    ) {
      out = writeFrontmatterArray(out, "related", unique)
    }
  }

  return out
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function setFrontmatterScalar(
  content: string,
  field: string,
  value: string,
): string {
  const m = content.match(/^(---\n)([\s\S]*?)(\n---)/)
  if (!m) return content
  const [, open, body, close] = m
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const newLine = `${field}: ${value}`
  const lineRe = new RegExp(`^${escaped}:\\s*(?!\\[)([^\\n]*)`, "m")
  if (lineRe.test(body)) {
    const rewritten = body.replace(lineRe, newLine)
    return `${open}${rewritten}${close}${content.slice(m[0].length)}`
  }
  return `${open}${body}\n${newLine}${close}${content.slice(m[0].length)}`
}

function defaultToday(): string {
  return todayStamp()
}

// ──────────────────────────────────────────────────────────────────
// Index rewriter — wiki/index.md-specific
// ──────────────────────────────────────────────────────────────────

/**
 * Remove entries for merged-away slugs from `wiki/index.md`.
 * Index files are typically formatted as bullet / link lists
 * grouped by section. This is a CONSERVATIVE rewriter:
 *   - Removes any whole line that contains a markdown link or
 *     wikilink to a merged-away slug.
 *   - Preserves all other content verbatim (other sections,
 *     intros, the canonical entry).
 * The caller (UI) shows the user a diff before writing so any
 * over-removal is visible.
 */
export function rewriteIndexMd(
  content: string,
  removedSlugs: Set<string>,
): string {
  if (removedSlugs.size === 0) return content
  const lines = content.split("\n")
  const out: string[] = []
  for (const line of lines) {
    if (lineRefersToSlug(line, removedSlugs)) continue
    out.push(line)
  }
  return out.join("\n")
}

function lineRefersToSlug(line: string, slugs: Set<string>): boolean {
  for (const slug of slugs) {
    const escaped = escapeRegex(slug)
    // Wikilink form: [[slug]] or [[slug|alias]]
    if (new RegExp(`\\[\\[${escaped}(\\|[^\\]]*)?\\]\\]`).test(line)) return true
    // Markdown link form: [...](slug.md) or [...](path/slug.md)
    if (new RegExp(`\\(([^)]*\\/)?${escaped}\\.md\\)`).test(line)) return true
    // Bare slug.md mention (rare but seen in raw lists)
    if (new RegExp(`\\b${escaped}\\.md\\b`).test(line)) return true
  }
  return false
}
