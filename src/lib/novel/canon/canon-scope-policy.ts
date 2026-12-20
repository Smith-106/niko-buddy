// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
//
// canon-scope-policy.ts — R5-A01 / R5-A02 零别名纯函数层（Node 24 eval-gov 与 Vite 前端共用）。
//
// 红线约束：
//   - 零 `@/` 路径别名；零静态 `.json` import；零 Vite/Tauri 运行时依赖。
//   - 提供项目作用域提取、POV 认知遮蔽解析/过滤、T28 `craft.*` 规则目录检索、
//     离线种子语料体裁可分性校准（fail-closed）与 Canon 命中/Markdown 降级重排。

import {
  assembleScopedChannelACanon,
  extractChapterNumberHint,
  isCrossChapterContinuityQuery,
  isSubjectInProjectScope,
  tokenizeForBm25,
  type ChannelACanonDoc,
} from "../context/bm25-ranking"

/** 从项目路径提取末级项目目录名（如 `C:/novels/十日终焉/` -> `十日终焉`）。 */
export function extractProjectNameFromPath(projectPath: string): string | undefined {
  const normalized = projectPath.replace(/\\/g, "/").replace(/\/+$/, "").trim()
  if (!normalized) return undefined
  const idx = normalized.lastIndexOf("/")
  const seg = idx >= 0 ? normalized.slice(idx + 1).trim() : normalized
  return seg.length > 0 ? seg : undefined
}

/**
 * 从 `visibleInfoFor()` 输出（`【<POV> 不知道】a、b、c`）解析禁止泄露的未知事实列表。
 */
export function parseDoesNotKnowFromPovText(povText: string): string[] {
  if (!povText || !povText.trim()) return []
  const items: string[] = []
  const seen = new Set<string>()
  for (const line of povText.split(/\r?\n/)) {
    const match = /【[^】]*不知道】\s*(.+)$/.exec(line.trim())
    if (!match?.[1]) continue
    for (const part of match[1].split(/[、,，;；]+/)) {
      const cleaned = part.trim()
      if (cleaned.length >= 2 && !seen.has(cleaned)) {
        seen.add(cleaned)
        items.push(cleaned)
      }
    }
  }
  return items
}

export interface PovFilterableDoc {
  id?: string
  ref?: string
  title?: string
  subject?: string
  label?: string
  text?: string
  snippet?: string
  content?: string
  knownBy?: readonly string[]
}

/**
 * 依据 POV 角色 `knownBy` 与 `forbiddenFacts` 过滤可能泄露未知秘密的检索项。
 */
export function filterCanonDocsByPovMask<T extends PovFilterableDoc>(
  docs: readonly T[],
  opts: { povCharacter?: string; forbiddenFacts?: readonly string[] } = {},
): { allowed: T[]; blockedIds: string[]; blockedCount: number } {
  const pov = opts.povCharacter?.trim()
  const forbidden = (opts.forbiddenFacts ?? []).map((f) => f.trim()).filter((f) => f.length >= 2)
  const allowed: T[] = []
  const blockedIds: string[] = []

  for (const doc of docs) {
    const docId = doc.id ?? doc.ref ?? doc.title ?? doc.subject ?? "unknown"
    let blocked = false

    if (pov && Array.isArray(doc.knownBy) && doc.knownBy.length > 0) {
      if (!doc.knownBy.includes(pov) && !doc.knownBy.includes("*")) {
        blocked = true
      }
    }

    if (!blocked && forbidden.length > 0) {
      const combined = [doc.subject, doc.label, doc.title, doc.text, doc.snippet, doc.content]
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .join(" ")
      if (combined.length > 0) {
        for (const secret of forbidden) {
          if (combined.includes(secret)) {
            blocked = true
            break
          }
        }
      }
    }

    if (blocked) blockedIds.push(docId)
    else allowed.push(doc)
  }

  return { allowed, blockedIds, blockedCount: blockedIds.length }
}

export interface CraftRuleCatalogEntry {
  id: string
  packId: string
  dimension: string
  title: string
  keywords: readonly string[]
  summary: string
  trust: "reference_only"
}

/** 14 条 T28 文学技法规则静态目录（源自 `20260827-t28-literary-craft-pack.md`）。 */
export const CRAFT_RULE_CATALOG: readonly CraftRuleCatalogEntry[] = [
  {
    id: "craft.thrill-density",
    packId: "craft.thrill-loop-crisis-delay",
    dimension: "thrill",
    title: "爽点密度阈值",
    keywords: ["爽点", "密度", "打脸", "反转", "收获", "千字", "高潮"],
    summary: "单章保持稳定爽点产出密度，避免连续铺垫无回报导致阅读疲软。",
    trust: "reference_only",
  },
  {
    id: "craft.thrill-spacing",
    packId: "craft.thrill-loop-crisis-delay",
    dimension: "thrill",
    title: "连续低回馈章距控制",
    keywords: ["爽点间隔", "章距", "平淡", "拖沓", "节奏", "回报"],
    summary: "连续章节不得长期缺乏正反馈推进，须控制低回报间隔阈值。",
    trust: "reference_only",
  },
  {
    id: "craft.delay-ratio",
    packId: "craft.thrill-loop-crisis-delay",
    dimension: "pacing",
    title: "延期爽点占比与阈值",
    keywords: ["延迟", "延时", "压抑", "憋屈", "铺垫", "释放", "危机"],
    summary: "压抑铺垫须服务后续爆发，延期爽点超过占比上限需及时兑现。",
    trust: "reference_only",
  },
  {
    id: "craft.arc-progression",
    packId: "craft.mckee-eight-fundamentals",
    dimension: "pacing",
    title: "人物弧光阶梯推进",
    keywords: ["弧光", "成长", "转变", "麦基", "阶段", "蜕变", "人物"],
    summary: "主角与关键配角须随危机升级完成可感知的价值立场与能力弧光跃迁。",
    trust: "reference_only",
  },
  {
    id: "craft.ghost-unrevealed",
    packId: "craft.mckee-ghost-wound",
    dimension: "arc_closure",
    title: "心魔与暗伤揭晓时机",
    keywords: ["幽灵", "心魔", "暗伤", "创伤", "过往", "执念", "麦基"],
    summary: "人物过往幽灵与深层伤痕须在中后程或高潮前完成呼应与揭示。",
    trust: "reference_only",
  },
  {
    id: "craft.opening-hook",
    packId: "craft.opening-hook-promise",
    dimension: "pull",
    title: "首段开篇黄金钩子",
    keywords: ["开篇", "首章", "第一人称", "开头", "前三章", "黄金三章", "悬念", "钩子"],
    summary: "开篇首段即抛出现场冲突或认知反差，迅速建立主角处境与读者期待。",
    trust: "reference_only",
  },
  {
    id: "craft.chapter-end-hook",
    packId: "craft.chapter-end-hooks-domino",
    dimension: "pull",
    title: "章末钩子与翻页驱动",
    keywords: ["章末", "章尾", "断章", "钩子", "悬念", "追读", "危机", "反转"],
    summary: "章节结尾须留有未解动作、新威胁或信息裂口，驱动下一章点击。",
    trust: "reference_only",
  },
  {
    id: "craft.significant-detail",
    packId: "craft.significant-details",
    dimension: "craft",
    title: "意蕴细节与动作外化",
    keywords: ["细节", "心理", "动作", "潜台词", "外化", "物象", "描写", "氛围"],
    summary: "用可感知的动作、感官与道具细节替代直白心理说明（Show Dont Tell）。",
    trust: "reference_only",
  },
  {
    id: "craft.bridge-caliber",
    packId: "craft.conflict-caliber-bridge",
    dimension: "coherence",
    title: "长篇段落与转场口径衔接",
    keywords: ["转场", "桥段", "冲突", "口径", "衔接", "场景", "过渡"],
    summary: "长篇跨场景转场须与冲突口径及前文动机严密咬合，避免硬切断层。",
    trust: "reference_only",
  },
  {
    id: "craft.ending-three-precepts",
    packId: "craft.finale-three-precepts",
    dimension: "coherence",
    title: "收尾三戒与主线收束",
    keywords: ["收尾", "终章", "大结局", "结局", "尾声", "闭环", "三戒"],
    summary: "结局禁止强行拔高、草率机械降神或遗漏核心人物与主线宿命交代。",
    trust: "reference_only",
  },
  {
    id: "craft.tension-relax-alternation",
    packId: "craft.thrill-loop-crisis-delay",
    dimension: "pacing",
    title: "张弛交替节奏律动",
    keywords: ["张弛", "节奏", "紧张", "舒缓", "喘息", "高潮", "过渡", "对比"],
    summary: "高强度冲突后须穿插低烈度整理与关系发酵，以防连续紧绷导致审美麻木。",
    trust: "reference_only",
  },
  {
    id: "craft.domino-closure-dangling-hooks",
    packId: "craft.chapter-end-hooks-domino",
    dimension: "coherence",
    title: "多米诺因果闭环与悬钩追踪",
    keywords: ["伏笔", "闭环", "多米诺", "回收", "悬钩", "因果", "线头"],
    summary: "埋设之悬钩须形成连锁因果推演并按计划章节区间逐一回收。",
    trust: "reference_only",
  },
  {
    id: "craft.opening-red-line-five-categories",
    packId: "craft.opening-hook-promise",
    dimension: "pull",
    title: "开篇五类禁区红线",
    keywords: ["开篇", "红线", "设定集", "百科", "慢热", "视角混乱", "禁区"],
    summary: "严禁开篇大段堆砌世界观百科、空洞序幕或主角缺席导致的劝退结构。",
    trust: "reference_only",
  },
  {
    id: "craft.eight-fundamentals",
    packId: "craft.mckee-eight-fundamentals",
    dimension: "arc_closure",
    title: "麦基八大基本点与愿望行动闭环",
    keywords: ["麦基", "愿望", "动机", "行动", "八大", "欲望", "冲突", "结构"],
    summary: "逐章核对欲望-阻力-行动-后果闭环，确保人物选择驱动而非情节推着走。",
    trust: "reference_only",
  },
]

/** 根据技法/文风查询词检索匹配的 T28 `craft.*` 规则条目。 */
export function retrieveCraftRules(
  query: string,
  opts: { limit?: number } = {},
): CraftRuleCatalogEntry[] {
  const qLower = query.trim().toLowerCase()
  if (!qLower) return []
  const qTokens = tokenizeForBm25(query).filter((t) => t.length >= 2)
  const limit = opts.limit ?? 6

  const scored = CRAFT_RULE_CATALOG.map((rule) => {
    let score = 0
    if (qLower.includes(rule.id.toLowerCase()) || qLower.includes(rule.packId.toLowerCase())) {
      score += 10
    }
    const haystack = `${rule.title} ${rule.summary} ${rule.dimension}`.toLowerCase()
    for (const kw of rule.keywords) {
      if (qLower.includes(kw.toLowerCase())) score += 3
    }
    for (const tok of qTokens) {
      if (haystack.includes(tok)) score += 1.5
      for (const kw of rule.keywords) {
        if (kw.toLowerCase().includes(tok)) score += 1
      }
    }
    return { rule, score }
  })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.rule.id.localeCompare(b.rule.id))

  return scored.slice(0, limit).map((e) => e.rule)
}

/** 剥离语料前导元数据/注释头（空行、`---`、`# ...` 及 key-value 头），防止体裁标签泄漏。 */
export function stripCorpusSampleHeader(rawText: string): string {
  const lines = rawText.split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const t = lines[i]!.trim()
    if (
      t === "" ||
      t === "---" ||
      t.startsWith("#") ||
      /^(?:来源|source|genre|layer|license_status)\s*[:：]/i.test(t)
    ) {
      i += 1
      continue
    }
    break
  }
  return lines.slice(i).join("\n").trim()
}

export function computeCharBigramSet(text: string): Set<string> {
  const compact = stripCorpusSampleHeader(text)
    .replace(/[^\u4e00-\u9fff\u3400-\u4dbfa-z0-9]/gi, "")
    .toLowerCase()
  const bigrams = new Set<string>()
  for (let i = 0; i < compact.length - 1; i += 1) {
    bigrams.add(compact.slice(i, i + 2))
  }
  return bigrams
}

export function bigramJaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const item of a) {
    if (b.has(item)) inter += 1
  }
  const union = a.size + b.size - inter
  return union > 0 ? inter / union : 0
}

/** 显式识别跨题材/跨文风氛围错配。 */
export function isCrossGenreAtmosphereMismatch(
  queryGenre: string | undefined,
  candidateGenre: string | undefined,
): boolean {
  const q = queryGenre?.trim().toLowerCase() ?? ""
  const c = candidateGenre?.trim().toLowerCase() ?? ""
  if (!q || !c) return false
  return q !== c
}

export interface CorpusSeedSample {
  file?: string
  genre?: string
  layer?: string
  text: string
}

export interface OfflineAtmosphereCalibration {
  score: number | null
  available: boolean
  reason: string
  humanSampleCount: number
  aiSampleCount: number
  genres: string[]
  intraGenreHumanJaccard: number
  crossGenreHumanJaccard: number
  separabilityRatio: number
  looGenreAccuracy: number
}

/**
 * 确定性离线语料题材可分性测量（R5-A02 fail-closed 氛围代理）。
 * 若种子语料为空、题材不足 2 类或每类不足 2 条人类样本，则 fail-closed 返回 `score: null`。
 */
export function measureSeedBundleGenreSeparability(
  samples: readonly CorpusSeedSample[],
  _minThreshold = 0.8,
): OfflineAtmosphereCalibration {
  const empty: OfflineAtmosphereCalibration = {
    score: null,
    available: false,
    reason: "insufficient-seed-corpus-coverage",
    humanSampleCount: 0,
    aiSampleCount: 0,
    genres: [],
    intraGenreHumanJaccard: 0,
    crossGenreHumanJaccard: 0,
    separabilityRatio: 0,
    looGenreAccuracy: 0,
  }
  if (!Array.isArray(samples) || samples.length === 0) return empty

  const aiCount = samples.filter((s) => s.layer === "ai").length
  const humans = samples
    .filter((s) => (s.layer === undefined || s.layer === "human") && typeof s.text === "string" && s.text.trim().length > 0 && typeof s.genre === "string" && s.genre.trim().length > 0)
    .map((s) => ({
      genre: s.genre!.trim().toLowerCase(),
      bigrams: computeCharBigramSet(s.text),
    }))
    .filter((h) => h.bigrams.size > 0)

  const genreCounts = new Map<string, number>()
  for (const h of humans) genreCounts.set(h.genre, (genreCounts.get(h.genre) ?? 0) + 1)
  const validGenres = Array.from(genreCounts.entries())
    .filter(([, count]) => count >= 2)
    .map(([g]) => g)
    .sort()

  if (validGenres.length < 2 || humans.length < 4) {
    return {
      ...empty,
      humanSampleCount: humans.length,
      aiSampleCount: aiCount,
      genres: validGenres,
    }
  }

  let sameSum = 0
  let sameCount = 0
  let diffSum = 0
  let diffCount = 0
  let looHits = 0

  for (let i = 0; i < humans.length; i += 1) {
    const sumsByGenre = new Map<string, { sum: number; count: number }>()
    for (let j = 0; j < humans.length; j += 1) {
      if (i === j) continue
      const sim = bigramJaccardSimilarity(humans[i]!.bigrams, humans[j]!.bigrams)
      if (humans[i]!.genre === humans[j]!.genre) {
        sameSum += sim
        sameCount += 1
      } else {
        diffSum += sim
        diffCount += 1
      }
      const bucket = sumsByGenre.get(humans[j]!.genre) ?? { sum: 0, count: 0 }
      bucket.sum += sim
      bucket.count += 1
      sumsByGenre.set(humans[j]!.genre, bucket)
    }
    let bestGenre = ""
    let bestAvg = -1
    for (const [genre, bucket] of sumsByGenre) {
      const avg = bucket.count > 0 ? bucket.sum / bucket.count : 0
      if (avg > bestAvg) {
        bestAvg = avg
        bestGenre = genre
      }
    }
    if (bestGenre === humans[i]!.genre) looHits += 1
  }

  const intra = sameCount > 0 ? sameSum / sameCount : 0
  const cross = diffCount > 0 ? diffSum / diffCount : 0
  const ratio = cross > 0 ? intra / cross : intra > 0 ? 1.5 : 0
  const looAcc = humans.length > 0 ? looHits / humans.length : 0

  const rawScore = ratio > 1.0 ? looAcc : Math.min(looAcc, 0.5 * ratio)
  const score = Number(Math.max(0, Math.min(1, rawScore)).toFixed(4))

  return {
    score,
    available: true,
    reason: "calibrated-seed-corpus-separability",
    humanSampleCount: humans.length,
    aiSampleCount: aiCount,
    genres: validGenres,
    intraGenreHumanJaccard: Number(intra.toFixed(6)),
    crossGenreHumanJaccard: Number(cross.toFixed(6)),
    separabilityRatio: Number(ratio.toFixed(4)),
    looGenreAccuracy: Number(looAcc.toFixed(4)),
  }
}

export function computeOfflineAtmosphereScore(
  samples: readonly CorpusSeedSample[],
  minThreshold = 0.8,
): number | null {
  return measureSeedBundleGenreSeparability(samples, minThreshold).score
}

export interface RerankableCanonHit {
  id: string
  kind?: string
  entityType?: string
  title?: string
  snippet?: string
  content?: string
  label?: string
  subject?: string
  chapter?: number | null
  referenceChapter?: number | null
  score: number
}

/**
 * 生产链路作用域感知重排：按项目前缀过滤跨书污染并依据章节提示提升同章 Canon 命中。
 */
export function rerankCanonHitsScoped<T extends RerankableCanonHit>(
  query: string,
  hits: readonly T[],
  opts: { project?: string } = {},
): T[] {
  if (hits.length === 0) return []
  const chapterHint = extractChapterNumberHint(query)
  const isCrossCh = isCrossChapterContinuityQuery(query)

  const inScope = opts.project
    ? hits.filter((h) => isSubjectInProjectScope(h.subject ?? h.label ?? h.id, opts.project))
    : [...hits]

  return inScope
    .map((hit, idx) => {
      const hitChapter =
        typeof hit.referenceChapter === "number"
          ? hit.referenceChapter
          : typeof hit.chapter === "number"
            ? hit.chapter
            : null
      const sameChapterBonus =
        chapterHint !== null && !isCrossCh && hitChapter === chapterHint ? 0.25 : 0
      return {
        hit,
        idx,
        effectiveScore: (Number.isFinite(hit.score) ? hit.score : 0) + sameChapterBonus,
      }
    })
    .sort((a, b) => b.effectiveScore - a.effectiveScore || a.idx - b.idx)
    .map((x) => x.hit)
}

/**
 * `wiki/canon.md` 离线降级检索（替代朴素子串匹配）：按段落切分并经 PRF+BM25 重排，
 * 保留共享 `canonPath` 以兼容下游同源去重；若零命中且正文非空则安全回退前 500 字符。
 */
export function rankCanonMarkdownFallback(
  query: string,
  content: string,
  canonPath: string,
  opts: { project?: string; maxSnippetChars?: number; hardInjectProtected?: boolean } = {},
): Array<{ type: "canon"; path: string; title: string; snippet: string; relevance: number }> {
  if (!content.trim()) return []
  const maxSnippetChars = opts.maxSnippetChars ?? 300
  const lines = content.split("\n")
  const segments: Array<ChannelACanonDoc & { chapter: number | null }> = []
  let activeChapter: number | null = null
  let headingProtected = false

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? ""
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^#{1,6}\s+/.test(trimmed)) {
      const ch = extractChapterNumberHint(trimmed)
      if (ch !== null) activeChapter = ch
      headingProtected = /\[(protected|hard)\]|【(?:硬设定|恒真|protected)】/i.test(trimmed)
    }
    const lineChapter = extractChapterNumberHint(rawLine) ?? activeChapter
    const start = Math.max(0, i - 1)
    const end = Math.min(lines.length, i + 2)
    const segText = lines.slice(start, end).join("\n")
    const isProtected =
      headingProtected || /\[(protected|hard)\]|【(?:硬设定|恒真|protected)】/i.test(rawLine)
    const subject =
      opts.project && lineChapter !== null
        ? `chapter-${opts.project}-${lineChapter}`
        : lineChapter !== null
          ? `chapter-${lineChapter}`
          : opts.project
            ? `chapter-${opts.project}`
            : undefined
    segments.push({
      id: String(i),
      text: segText,
      subject,
      chapter: lineChapter,
      ...(isProtected ? { tier: "protected" } : {}),
    })
  }

  if (segments.length === 0) return []

  const ranked = assembleScopedChannelACanon(query, segments, {
    project: opts.project,
    scopeIsolation: Boolean(opts.project),
    chapterPrioritization: true,
    hardInjectProtected: opts.hardInjectProtected === true,
  })
  const queryChapter = extractChapterNumberHint(query)
  const allowHardInject =
    opts.hardInjectProtected === true &&
    queryChapter !== null &&
    !isCrossChapterContinuityQuery(query)
  const byId = new Map(segments.map((s) => [s.id, s]))
  const matchedTexts: string[] = []
  const seenSnippet = new Set<string>()
  for (const r of ranked) {
    const seg = byId.get(r.id)
    if (!seg) continue
    const includeProtected =
      allowHardInject && seg.tier === "protected" && seg.chapter === queryChapter
    if (r.score <= 0 && !includeProtected) continue
    if (!seenSnippet.has(seg.text)) {
      seenSnippet.add(seg.text)
      matchedTexts.push(seg.text)
    }
  }

  if (matchedTexts.length === 0) {
    return [
      {
        type: "canon",
        path: canonPath,
        title: "正史规则",
        snippet: content.slice(0, 500).replace(/\n/g, " "),
        relevance: 0.5,
      },
    ]
  }

  return matchedTexts.slice(0, 3).map((txt, i) => ({
    type: "canon" as const,
    path: canonPath,
    title: "正史规则",
    snippet: txt.replace(/\n/g, " ").slice(0, maxSnippetChars),
    relevance: 1 - i * 0.1,
  }))
}
