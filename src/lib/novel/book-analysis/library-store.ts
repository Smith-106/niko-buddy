// library-store.ts
/**
 * 拆书作品库索引（feature/book-analysis-reuse）
 * 存于 {projectPath}/book-analysis/library.json
 */
import { readFile, writeFileAtomic, createDirectory } from "@/commands/fs"
import { joinPath, normalizePath } from "@/lib/path-utils"
import { withProjectLock } from "../novel-locks"
import { isDefaultMissingFileError } from "../projection-store"
import { logger, toErrorMessage } from "@/lib/utils"
import type { BookLibrary, BookLibraryEntry } from "./types"

const LIBRARY_FILE = "library.json"
const VERSION = 1

function libraryPath(projectPath: string): string {
  return normalizePath(joinPath(projectPath, "book-analysis", LIBRARY_FILE))
}

function emptyLibrary(): BookLibrary {
  return { version: VERSION, entries: [] }
}

export async function loadBookLibrary(
  projectPath: string,
  options?: { strict?: boolean },
): Promise<BookLibrary> {
  const strict = options?.strict === true
  let raw: string
  try {
    raw = await readFile(libraryPath(projectPath))
  } catch (err) {
    if (isDefaultMissingFileError(err)) {
      return emptyLibrary()
    }
    if (strict) {
      throw err
    }
    logger.warn("Library Store", "load failed, fallback to empty", { error: toErrorMessage(err) })
    return emptyLibrary()
  }
  if (!raw || !raw.trim()) {
    if (strict) {
      throw new Error("book-analysis/library.json 内容为空，拒绝覆写")
    }
    return emptyLibrary()
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    if (strict) {
      throw new Error(`book-analysis/library.json JSON 损坏，拒绝覆写：${toErrorMessage(err)}`)
    }
    logger.warn("Library Store", "corrupt library json, fallback to empty", { error: toErrorMessage(err) })
    return emptyLibrary()
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as Partial<BookLibrary>).version !== VERSION ||
    !Array.isArray((parsed as Partial<BookLibrary>).entries)
  ) {
    if (strict) {
      throw new Error("book-analysis/library.json 版本不匹配或结构无效，拒绝覆写")
    }
    logger.warn("Library Store", "invalid library schema or version, fallback to empty")
    return emptyLibrary()
  }
  return parsed as BookLibrary
}

export async function saveBookLibrary(projectPath: string, library: BookLibrary): Promise<void> {
  await createDirectory(normalizePath(joinPath(projectPath, "book-analysis")))
  await writeFileAtomic(libraryPath(projectPath), JSON.stringify(library, null, 2))
}

export async function upsertBookLibraryEntry(projectPath: string, entry: BookLibraryEntry): Promise<void> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  await withProjectLock(`book-library:${pp}`, async () => {
    const library = await loadBookLibrary(projectPath, { strict: true })
    const idx = library.entries.findIndex((e) => e.bookId === entry.bookId)
    if (idx >= 0) {
      library.entries[idx] = entry
    } else {
      library.entries.push(entry)
    }
    await saveBookLibrary(projectPath, library)
  })
}

export async function findBookLibraryEntry(
  projectPath: string,
  sourcePath: string,
  contentHash: string,
): Promise<BookLibraryEntry | undefined> {
  const library = await loadBookLibrary(projectPath)
  const normalized = normalizePath(sourcePath)
  return library.entries.find(
    (e) => normalizePath(e.sourcePath) === normalized && e.contentHash === contentHash,
  )
}
