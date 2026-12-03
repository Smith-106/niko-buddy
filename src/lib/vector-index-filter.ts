/**
 * Vector-index content filtering and Matryoshka dimension helpers.
 *
 * Excludes structural aggregate views and rolling tracker pages under `memory/`
 * from LanceDB chunk embeddings (rolling trackers remain indexed in Rust FTS5
 * and Canon instead of flooding semantic chunks), and normalizes Matryoshka
 * prefix slices (e.g. 4096 -> 1024 dims) with L2 renormalization.
 */

export const DEFAULT_MATRYOSHKA_DIM = 1024

export const STRUCTURAL_WIKI_PAGE_IDS = new Set([
  "index",
  "log",
  "overview",
  "purpose",
  "schema",
])

export const EXCLUDED_VECTOR_SUBDIRS = new Set(["memory"])

export const EXCLUDED_VECTOR_PAGE_IDS = new Set([
  "chapter-snapshots",
  "foreshadowing-tracker",
  "canon-facts",
  "character-cognition",
  "character-states",
  "conflicts",
  "timeline",
])

const LOCAL_DRAFT_FILENAME_SUFFIXES = ["-去AI味稿.md", ".draft.md", ".tmp"] as const

export function isLocalDraftFilename(name: string): boolean {
  const lower = name.trim().toLowerCase()
  return LOCAL_DRAFT_FILENAME_SUFFIXES.some((s) => lower.endsWith(s.toLowerCase()))
}

export function isExcludedVectorSubdir(dirName: string): boolean {
  return EXCLUDED_VECTOR_SUBDIRS.has(dirName.trim().toLowerCase())
}

export function isExcludedVectorPageId(pageId: string): boolean {
  const normalized = pageId.trim().toLowerCase()
  if (!normalized) return true
  return STRUCTURAL_WIKI_PAGE_IDS.has(normalized) || EXCLUDED_VECTOR_PAGE_IDS.has(normalized)
}

export function isVectorIndexablePath(filePath: string, pageId: string): boolean {
  if (isExcludedVectorPageId(pageId)) return false
  const slashPath = filePath.replace(/\\/g, "/").toLowerCase()
  const base = slashPath.slice(slashPath.lastIndexOf("/") + 1)
  if (isLocalDraftFilename(base)) return false
  const segments = slashPath.split("/").filter(Boolean)
  for (let i = 0; i < segments.length - 1; i++) {
    if (EXCLUDED_VECTOR_SUBDIRS.has(segments[i])) return false
  }
  return true
}

export function resolveEmbeddingTargetDim(cfg: { outputDimensionality?: number }): number | undefined {
  const raw = cfg.outputDimensionality
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return undefined
  }
  return Math.floor(raw)
}

export function normalizeMatryoshkaVector(vec: number[], targetDim?: number): number[] {
  if (typeof targetDim !== "number" || !Number.isFinite(targetDim) || targetDim <= 0) {
    return vec
  }
  const dim = Math.floor(targetDim)
  if (dim >= vec.length) {
    return vec
  }
  const sliced = vec.slice(0, dim)
  let sqSum = 0
  for (let i = 0; i < sliced.length; i++) {
    sqSum += sliced[i] * sliced[i]
  }
  if (sqSum <= 0 || !Number.isFinite(sqSum)) {
    return sliced
  }
  const norm = Math.sqrt(sqSum)
  return sliced.map((v) => v / norm)
}
