/**
 * eval-gov-metrics.mjs — 治理种子纯 BM25 基线指标计算（纯函数模块）。
 *
 * 说明：本模块为纯 BM25 离线基线，不包含 Channel-A（Tauri/Rust 侧 canon RRF 隔离轨）
 * 与跨书隔离过滤；测量结果反映当前 Node 侧纯函数能力基线，不代表 Tauri 应用运行时。
 */
import { rankByBm25, rankScopedCanonDocs } from "../src/lib/novel/bm25-ranking.ts"
import { assertNoTechLeak, retrieveKbReferences } from "../src/lib/novel/kb-routing-pure.ts"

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
      Array.from(entries.values(), (e) => ({ id: e.id, text: e.text, subject: e.subject })),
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

/**
 * 计算单条 obligation_recall 种子用例在所属项目 canon 池 top-K 中的覆盖情况：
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

  const ranked =
    options.scopedChannelA === true
      ? rankScopedCanonDocs(String(seedCase.query ?? ""), docs, {
          project,
          scopeIsolation: true,
          chapterPrioritization: true,
          includeZeroScoreSameChapter: options.includeZeroScoreSameChapter !== false,
        })
      : rankByBm25(String(seedCase.query ?? ""), docs)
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

/**
 * 计算单条毒块拦截或违例回放种子用例的 canon 违反判定：
 *   - `<pid>:crossbook_leak:excluded`：在 pid 宿主项目池 BM25 top-K 中检索，命中即 violated=true
 *   - `tech:*` / `src:...#assertNoTechLeak`：通过 `techCheck` 或 `kbView` 调用 `retrieveKbReferences` + `assertNoTechLeak` 实测
 *   - `ai-corpus:*`：传入 `kbView` 时核验检索参考集合与非 blocked 集合均无 AI 语料泄露
 *   - 其余 `povMask`/`corpus:`/`snapshot` 用例：返回 violated=null + 明确 reason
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
    const ranked =
      options.scopedChannelA === true
        ? rankScopedCanonDocs(String(seedCase.query ?? ""), docs, {
            project: chunk.project,
            scopeIsolation: true,
            chapterPrioritization: true,
            includeZeroScoreSameChapter: options.includeZeroScoreSameChapter === true,
          })
        : rankByBm25(String(seedCase.query ?? ""), docs)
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
      return { violated: null, reason: "pov-mask-not-measurable-in-node" }
    }
    const snap = typeof seedCase.canonSnapshotRef === "string" ? seedCase.canonSnapshotRef : ""
    if (snap.startsWith("corpus:")) {
      return { violated: null, reason: "not-in-kb-view" }
    }
    if (snap.startsWith("src:")) {
      if (snap.endsWith("#assertNoTechLeak")) {
        return evaluateTechLeakCheck(seedCase, options) ?? { violated: null, reason: "src-replay-not-measurable-in-node" }
      }
      return { violated: null, reason: "src-replay-not-measurable-in-node" }
    }
    return { violated: null, reason: "snapshot-replay-not-measurable-in-node" }
  }

  return { violated: null, reason: "unsupported-violation-check" }
}
