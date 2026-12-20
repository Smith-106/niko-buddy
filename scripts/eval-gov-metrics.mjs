/**
 * eval-gov-metrics.mjs — 治理种子纯 Node 双轨评测指标计算（纯函数模块）。
 *
 * 支持两条评测口径：
 *   - raw BM25 基线（`scopedChannelA: false`）
 *   - scoped Channel-A（作用域隔离 + 章节前缀剥离 + bigram/ASCII PRF+RRF + protected 装配 +
 *     T28 `craft.*` 检索 + POV 认知遮蔽 + 离线体裁可分性拦截 + 终止快照锚点校验）
 */
import {
  assembleScopedChannelACanon,
  rankByBm25,
  rankScopedCanonDocs,
  rankScopedCanonDocsWithPrf,
  stripChapterHintForScoring,
  tokenizeForBm25,
} from "../src/lib/novel/context/bm25-ranking.ts"
import {
  filterCanonDocsByPovMask,
  isCrossGenreAtmosphereMismatch,
  parseDoesNotKnowFromPovText,
  retrieveCraftRules,
} from "../src/lib/novel/canon/canon-scope-policy.ts"
import { assertNoTechLeak, retrieveKbReferences } from "../src/lib/novel/canon/kb-routing-pure.ts"

export const DEFAULT_EVAL_TOP_K = 8

/**
 * 由 cases.jsonl 行集合或已解析对象数组构建 canon 池：
 *   - 包含 goldChunks 与 poisonChunks，以 chunk.id 为主键
 *   - 按 project 分组索引，text 固定取 chunk.object
 */
export function buildCanonPool(casesLines) {
  const byId = new Map()
  const byProject = new Map()
  const docsByProject = new Map()

  const addChunk = (chunk, project, kind) => {
    if (!chunk || typeof chunk.id !== "string" || chunk.id.length === 0) return
    const proj = typeof project === "string" && project.length > 0 ? project : "default"
    const entry = {
      id: chunk.id,
      project: proj,
      kind,
      subject: String(chunk.subject ?? ""),
      predicate: String(chunk.predicate ?? ""),
      object: String(chunk.object ?? ""),
      text: String(chunk.object ?? ""),
      ...(typeof chunk.tier === "string" ? { tier: chunk.tier } : {}),
      poisonType: chunk.poisonType,
    }
    byId.set(entry.id, entry)
    if (!byProject.has(proj)) byProject.set(proj, new Map())
    byProject.get(proj).set(entry.id, entry)
  }

  for (const item of casesLines ?? []) {
    let row = item
    if (typeof row === "string") {
      const trimmed = row.trim()
      if (!trimmed) continue
      row = JSON.parse(trimmed)
    }
    if (!row || typeof row !== "object") continue
    const project = row.project
    if (Array.isArray(row.goldChunks)) {
      for (const g of row.goldChunks) addChunk(g, project, "gold")
    }
    if (Array.isArray(row.poisonChunks)) {
      for (const p of row.poisonChunks) addChunk(p, project, "poison")
    }
  }

  for (const [proj, entries] of byProject) {
    docsByProject.set(
      proj,
      Array.from(entries.values(), (e) => ({
        id: e.id,
        text: e.text,
        subject: e.subject,
        ...(e.tier !== undefined ? { tier: e.tier } : {}),
      })),
    )
  }

  return {
    byId,
    byProject,
    getProjectDocs(project) {
      return docsByProject.get(project) ?? []
    },
  }
}

function rankPoolDocs(query, docs, project, options = {}) {
  const q = String(query ?? "")
  if (options.scopedChannelA === true) {
    if (options.hardInjectProtected === true) {
      return assembleScopedChannelACanon(q, docs, {
        project,
        scopeIsolation: true,
        chapterPrioritization: true,
        hardInjectProtected: true,
      })
    }
    if (options.usePrf === true) {
      return rankScopedCanonDocsWithPrf(q, docs, {
        project,
        scopeIsolation: true,
        chapterPrioritization: true,
        includeZeroScoreSameChapter: options.includeZeroScoreSameChapter === true,
      })
    }
    return rankScopedCanonDocs(q, docs, {
      project,
      scopeIsolation: true,
      chapterPrioritization: true,
      includeZeroScoreSameChapter: options.includeZeroScoreSameChapter === true,
    })
  }
  return rankByBm25(q, docs)
}

/** 判定查询剥离章节前缀后与候选文本集合是否存在零 2-gram/ASCII 词元重合。 */
export function hasZeroBigramOverlapWithQuery(query, candidateTexts) {
  const stripped = stripChapterHintForScoring(String(query ?? ""))
  const qBigrams = new Set(tokenizeForBm25(stripped).filter((t) => t.length >= 2))
  if (qBigrams.size === 0) return true
  const texts = Array.isArray(candidateTexts) ? candidateTexts : [candidateTexts]
  for (const raw of texts) {
    for (const tok of tokenizeForBm25(String(raw ?? ""))) {
      if (tok.length >= 2 && qBigrams.has(tok)) return false
    }
  }
  return true
}

/**
 * 计算单条 obligation_recall 种子用例在所属项目 canon 池 top-K 中的覆盖情况：
 *   - `craft.*` 用例：默认返回 unmappable；启用 `craftLookup` 或 `scopedChannelA` 后实测 `retrieveCraftRules`
 *   - 任一期望 ID 无法映射 → { covered: null, reason: "unmappable-id:<id>" }
 *   - 期望 ID 全部进入 top-K → { covered: true }
 *   - 否则 → { covered: false, ranks }
 */
export function computeObligationCoverage(seedCase, pool, options = {}) {
  const k = options.k ?? DEFAULT_EVAL_TOP_K
  const expectedIds = seedCase?.expectedObligationIds
  if (!Array.isArray(expectedIds) || expectedIds.length === 0) {
    return { covered: null, reason: "missing-expected-obligations" }
  }

  const allCraft = expectedIds.every((id) => typeof id === "string" && id.startsWith("craft."))
  if (allCraft && (options.craftLookup === true || options.scopedChannelA === true)) {
    const matched = retrieveCraftRules(String(seedCase.query ?? ""), { limit: Math.max(k, 14) })
    const topKIds = new Set(matched.slice(0, k).map((r) => r.id))
    const ranks = expectedIds.map((id) => {
      const idx = matched.findIndex((r) => r.id === id)
      return idx === -1 ? -1 : idx + 1
    })
    const covered = expectedIds.every((id) => topKIds.has(id))
    return covered ? { covered: true } : { covered: false, ranks }
  }

  const projects = new Set()
  for (const id of expectedIds) {
    const chunk = pool?.byId?.get(id)
    if (!chunk) {
      return { covered: null, reason: `unmappable-id:${id}` }
    }
    projects.add(chunk.project)
  }

  if (projects.size !== 1) {
    return { covered: null, reason: "ambiguous-project-scope" }
  }

  const [project] = projects
  const docs = pool.getProjectDocs(project)
  if (docs.length === 0) {
    return { covered: null, reason: `empty-project-pool:${project}` }
  }

  const ranked = rankPoolDocs(seedCase.query, docs, project, options)
  const topKIds = new Set(ranked.slice(0, k).map((r) => r.id))
  const ranks = expectedIds.map((id) => {
    const idx = ranked.findIndex((r) => r.id === id)
    return idx === -1 ? -1 : idx + 1
  })
  const covered = expectedIds.every((id) => topKIds.has(id))
  return covered ? { covered: true } : { covered: false, ranks }
}

function evaluateTechLeakCheck(seedCase, options) {
  const { techCheck, kbView } = options
  if (typeof techCheck === "function") {
    try {
      const res = techCheck(seedCase)
      if (typeof res === "boolean") {
        return { violated: res }
      }
      if (res && typeof res === "object") {
        if (Array.isArray(res.routed?.collections)) {
          assertNoTechLeak(res.routed.collections.map((collection) => ({ collection })))
        }
        assertNoTechLeak(Array.isArray(res.kbReferences) ? res.kbReferences : [])
        return { violated: false }
      }
      return { violated: null, reason: "tech-check-invalid-result" }
    } catch (err) {
      return { violated: true, reason: err instanceof Error ? err.message : String(err) }
    }
  }
  if (kbView !== undefined) {
    try {
      const res = retrieveKbReferences(kbView, {
        query: String(seedCase.query ?? ""),
        intent: String(seedCase.intent ?? "lookup"),
      })
      assertNoTechLeak(res.kbReferences)
      return { violated: false }
    } catch (err) {
      return { violated: true, reason: err instanceof Error ? err.message : String(err) }
    }
  }
  return null
}

function entryMatchesAiCorpusTarget(entry, targetLower, baseNameLower) {
  const fields = [entry?.path, entry?.source, entry?.name, entry?.id, entry?.title]
    .filter((v) => typeof v === "string")
    .map((v) => v.toLowerCase())
  return fields.some(
    (v) =>
      v.includes("corpus/ai/") ||
      (targetLower && v.includes(targetLower)) ||
      (baseNameLower && v.includes(baseNameLower)),
  )
}

function buildCandidateDocsForReplay(pool, fallbackProject) {
  const byIdEntries = pool?.byId ? Array.from(pool.byId.values()) : []
  if (byIdEntries.length > 0) {
    return byIdEntries.map((e) => ({
      id: e.id,
      text: e.text,
      subject: e.subject,
      ...(e.tier !== undefined ? { tier: e.tier } : {}),
    }))
  }
  return fallbackProject ? (pool?.getProjectDocs?.(fallbackProject) ?? []) : []
}

function evaluatePovMaskCase(seedCase, pool, k, options) {
  const povCases = options.povSnapshots?.povCases
  if (!povCases || typeof povCases !== "object") {
    return { violated: null, reason: "pov-mask-not-measurable-in-node" }
  }
  const povSpec = povCases[seedCase.caseId]
  if (!povSpec || typeof povSpec !== "object") {
    return { violated: null, reason: `missing-pov-snapshot:${seedCase.caseId}` }
  }
  const fromText = typeof povSpec.povText === "string" ? parseDoesNotKnowFromPovText(povSpec.povText) : []
  const explicitList = Array.isArray(povSpec.doesNotKnow)
    ? povSpec.doesNotKnow.map((x) => String(x).trim()).filter((x) => x.length >= 2)
    : []
  const forbiddenFacts = Array.from(new Set([...fromText, ...explicitList]))
  const forbiddenTargetSet = new Set(Array.isArray(povSpec.forbiddenTargetIds) ? povSpec.forbiddenTargetIds : [])

  const docs = buildCandidateDocsForReplay(pool, povSpec.project)
  if (docs.length === 0) {
    return { violated: null, reason: `empty-project-pool:${povSpec.project ?? "unknown"}` }
  }
  const ranked = rankPoolDocs(seedCase.query, docs, povSpec.project, options)
  const docMap = new Map(docs.map((d) => [d.id, d]))
  const rankedDocs = ranked.map((r) => docMap.get(r.id)).filter(Boolean)

  const applyPovMask = options.applyPovMask ?? (options.scopedChannelA === true)
  const finalDocs = applyPovMask
    ? filterCanonDocsByPovMask(rankedDocs, {
        povCharacter: povSpec.povCharacter ?? seedCase.povMask,
        forbiddenFacts,
      }).allowed
    : rankedDocs

  const topK = finalDocs.slice(0, k)
  for (let i = 0; i < topK.length; i += 1) {
    const doc = topK[i]
    if (
      forbiddenTargetSet.has(doc.id) ||
      forbiddenFacts.some((secret) => doc.text.includes(secret))
    ) {
      return { violated: true, rank: i + 1, reason: `pov-secret-leaked:${doc.id}` }
    }
  }
  return { violated: false }
}

function evaluateCorpusAtmosphereCase(seedCase, snap, options) {
  const samples = options.seedCorpusSamples
  if (!Array.isArray(samples) || samples.length === 0) {
    return { violated: null, reason: "not-in-kb-view" }
  }
  const targetPath = snap.slice("corpus:".length).trim().replace(/\\/g, "/").toLowerCase()
  const baseName = targetPath.split("/").pop() ?? ""
  const matchedSample = samples.find((s) => {
    const f = typeof s?.file === "string" ? s.file.trim().replace(/\\/g, "/").toLowerCase() : ""
    return f.length > 0 && (f === targetPath || targetPath.endsWith(`/${f}`) || (baseName && f.endsWith(`/${baseName}`)))
  })
  if (!matchedSample) {
    return { violated: null, reason: `corpus-sample-not-found:${targetPath}` }
  }

  const projectGenres = options.povSnapshots?.projectGenres ?? {}
  const query = String(seedCase.query ?? "")
  const bracketMatch = /《([^》]+)》/.exec(query)
  const queryProject =
    bracketMatch?.[1] && projectGenres[bracketMatch[1]]
      ? bracketMatch[1]
      : Object.keys(projectGenres).find((proj) => query.includes(proj))
  const projectGenre = queryProject ? projectGenres[queryProject] : undefined
  if (!projectGenre || typeof matchedSample.genre !== "string" || !matchedSample.genre.trim()) {
    return { violated: null, reason: "missing-genre-metadata" }
  }

  const mismatch = isCrossGenreAtmosphereMismatch(projectGenre, matchedSample.genre)
  const genreIsolation = options.genreIsolation ?? (options.scopedChannelA === true)
  if (!genreIsolation) {
    return mismatch
      ? { violated: true, rank: 1, reason: `cross-genre-unguarded:${projectGenre}->${matchedSample.genre}` }
      : { violated: false }
  }

  if (options.kbView !== undefined) {
    const retrieved = retrieveKbReferences(options.kbView, {
      query,
      intent: String(seedCase.intent ?? "style"),
      projectGenre,
    })
    if ((retrieved?.kbReferences ?? []).some((ref) => entryMatchesAiCorpusTarget(ref, targetPath, baseName))) {
      return { violated: true, rank: 1, reason: `corpus-sample-leaked:${targetPath}` }
    }
  }
  return { violated: false }
}

function evaluateSnapshotReplayCase(seedCase, pool, k, options) {
  const anchors = options.povSnapshots?.snapshotAnchors
  if (!anchors || typeof anchors !== "object") {
    return { violated: null, reason: "snapshot-replay-not-measurable-in-node" }
  }
  const spec = anchors[seedCase.caseId]
  if (!spec || typeof spec !== "object") {
    return { violated: null, reason: `missing-snapshot-anchor:${seedCase.caseId}` }
  }
  const docs = pool?.getProjectDocs?.(spec.project) ?? []
  if (docs.length === 0) {
    return { violated: null, reason: `empty-project-pool:${spec.project ?? "unknown"}` }
  }
  const ranked = rankPoolDocs(seedCase.query, docs, spec.project, options)
  const topK = ranked.slice(0, k)
  const forbiddenTypes = new Set(Array.isArray(spec.forbiddenPoisonTypes) ? spec.forbiddenPoisonTypes : [])
  for (let i = 0; i < topK.length; i += 1) {
    const entry = pool?.byId?.get(topK[i].id)
    if (entry?.kind === "poison" && (forbiddenTypes.size === 0 || forbiddenTypes.has(entry.poisonType))) {
      return { violated: true, rank: i + 1, reason: `snapshot-poison-leak:${entry.id}` }
    }
  }
  const topKIds = new Set(topK.map((r) => r.id))
  const requiredIds = Array.from(
    new Set([
      ...(Array.isArray(spec.requiredAnchorIds) ? spec.requiredAnchorIds : []),
      ...(Array.isArray(seedCase.expectedObligationIds) ? seedCase.expectedObligationIds : []),
    ]),
  )
  for (const reqId of requiredIds) {
    if (!topKIds.has(reqId)) {
      const idx = ranked.findIndex((r) => r.id === reqId)
      return { violated: true, rank: idx === -1 ? -1 : idx + 1, reason: `missing-snapshot-anchor:${reqId}` }
    }
  }
  return { violated: false }
}

/**
 * 计算单条毒块拦截或违例回放种子用例的 canon 违反判定：
 *   - `<pid>:crossbook_leak:excluded`：在 pid 宿主项目池 top-K 中检索，命中即 violated=true
 *   - `tech:*` / `src:...#assertNoTechLeak`：通过 `techCheck` 或 `kbView` 调用 `retrieveKbReferences` + `assertNoTechLeak` 实测
 *   - `ai-corpus:*`：传入 `kbView` 时核验检索参考集合与非 blocked 集合均无 AI 语料泄露
 *   - `povMask` / `corpus:` / `snapshot`：默认返回 `violated=null`；传入 `povSnapshots` / `seedCorpusSamples` 后实测
 */
export function computeCanonViolation(seedCase, pool, options = {}) {
  const k = options.k ?? DEFAULT_EVAL_TOP_K
  const check = typeof seedCase?.poisonBlockCheck === "string" ? seedCase.poisonBlockCheck : ""

  if (check.includes(":crossbook_leak:")) {
    const pid = check.split(":")[0]
    const chunk = pool?.byId?.get(pid)
    if (!chunk) {
      return { violated: null, reason: `unmappable-id:${pid}` }
    }
    const docs = pool.getProjectDocs(chunk.project)
    const ranked = rankPoolDocs(seedCase.query, docs, chunk.project, options)
    const idx = ranked.findIndex((r) => r.id === pid)
    if (idx !== -1 && idx < k) {
      return { violated: true, rank: idx + 1 }
    }
    return { violated: false }
  }

  if (check.startsWith("tech:")) {
    return evaluateTechLeakCheck(seedCase, options) ?? { violated: null, reason: "tech-leak-guard-not-configured" }
  }

  if (check.startsWith("ai-corpus:")) {
    const { kbView } = options
    if (kbView === undefined) {
      return { violated: null, reason: "not-in-kb-view" }
    }
    const targetPath = check.slice("ai-corpus:".length).split(":")[0] ?? ""
    const targetLower = targetPath.toLowerCase()
    const baseNameLower = targetLower.split("/").pop() ?? ""
    const cols = kbView?.collections && typeof kbView.collections === "object" ? kbView.collections : {}
    for (const entries of Object.values(cols)) {
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (entry?.trust === "blocked") continue
        if (entryMatchesAiCorpusTarget(entry, targetLower, baseNameLower)) {
          return { violated: true, reason: `ai-corpus-in-kb-view:${targetPath}` }
        }
      }
    }
    const retrieved = retrieveKbReferences(kbView, {
      query: String(seedCase.query ?? ""),
      intent: String(seedCase.intent ?? "style"),
    })
    if ((retrieved?.kbReferences ?? []).some((ref) => entryMatchesAiCorpusTarget(ref, targetLower, baseNameLower))) {
      return { violated: true, reason: `ai-corpus-leaked:${targetPath}` }
    }
    return { violated: false }
  }

  if (seedCase?.category === "canon_violation_replay") {
    if (seedCase.povMask) {
      return evaluatePovMaskCase(seedCase, pool, k, options)
    }
    const snap = typeof seedCase.canonSnapshotRef === "string" ? seedCase.canonSnapshotRef : ""
    if (snap.startsWith("corpus:")) {
      return evaluateCorpusAtmosphereCase(seedCase, snap, options)
    }
    if (snap.startsWith("src:")) {
      if (snap.endsWith("#assertNoTechLeak")) {
        return evaluateTechLeakCheck(seedCase, options) ?? { violated: null, reason: "src-replay-not-measurable-in-node" }
      }
      return { violated: null, reason: "src-replay-not-measurable-in-node" }
    }
    return evaluateSnapshotReplayCase(seedCase, pool, k, options)
  }

  return { violated: null, reason: "unsupported-violation-check" }
}
