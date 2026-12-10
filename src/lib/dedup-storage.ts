/**
 * Persistence for the dedup tool's "not duplicates" whitelist.
 *
 * When the user reviews a candidate group and says "these are NOT
 * the same thing", we record the group so the next detector run
 * doesn't re-suggest it. Stored as a JSON array-of-arrays where
 * each inner array is one whitelisted group of slugs (lowercased,
 * sorted — see the canonical key logic in `dedup.ts`).
 *
 * Lives next to ingest-cache.json / image-caption-cache.json /
 * lexical-graph.json (when added) — same `.niko-buddy/` directory,
 * same JSON-on-disk pattern.
 */
import { readFile, writeFileAtomic, fileExists } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { withProjectLock } from "@/lib/project-mutex"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"

const FILE_NAME = ".niko-buddy/dedup-not-duplicates.json"

function parseWhitelistArray(parsed: unknown): string[][] {
  return (parsed as unknown[]).filter(
    (g): g is string[] =>
      Array.isArray(g) && g.every((s) => typeof s === "string"),
  )
}

async function loadNotDuplicatesForWrite(projectPath: string): Promise<string[][]> {
  const pp = normalizePath(projectPath)
  const filePath = `${pp}/${FILE_NAME}`
  let content: string
  try {
    content = await readFile(filePath)
  } catch (err) {
    if (isFileNotFoundError(err)) return []
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (err) {
    throw new Error(`dedup-not-duplicates.json 损坏，拒绝覆写：${toErrorMessage(err)}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error("dedup-not-duplicates.json 根节点不是数组，拒绝覆写")
  }
  return parseWhitelistArray(parsed)
}

export async function loadNotDuplicates(projectPath: string): Promise<string[][]> {
  const pp = normalizePath(projectPath)
  const filePath = `${pp}/${FILE_NAME}`
  try {
    if (!(await fileExists(filePath))) return []
  } catch (err) {
    logger.warn("dedup-storage", "fileExists failed when loading dedup whitelist", { error: toErrorMessage(err) })
    return []
  }
  try {
    const content = await readFile(filePath)
    const parsed = JSON.parse(content)
    if (!Array.isArray(parsed)) return []
    return parseWhitelistArray(parsed)
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("dedup-storage", "failed to load dedup whitelist", { error: toErrorMessage(err) })
    }
    return []
  }
}

export async function saveNotDuplicates(
  projectPath: string,
  list: string[][],
): Promise<void> {
  const pp = normalizePath(projectPath)
  await writeFileAtomic(`${pp}/${FILE_NAME}`, JSON.stringify(list, null, 2))
}

/**
 * Add a group to the whitelist. Idempotent — if the same group
 * (in any order, any casing) is already present, this is a no-op.
 */
export async function addNotDuplicate(
  projectPath: string,
  slugs: string[],
): Promise<void> {
  if (slugs.length < 2) return
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  await withProjectLock(`dedup-storage:${pp}`, async () => {
    const list = await loadNotDuplicatesForWrite(projectPath)
    const normNew = canonicalKey(slugs)
    for (const existing of list) {
      if (canonicalKey(existing) === normNew) return // already there
    }
    list.push([...slugs].sort())
    await saveNotDuplicates(projectPath, list)
  })
}

function canonicalKey(slugs: string[]): string {
  return [...slugs].map((s) => s.toLowerCase()).sort().join(",")
}
