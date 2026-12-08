import { normalizePath } from "@/lib/path-utils"
import { flattenMdFiles } from "@/lib/novel/chapter"
import type { MemoryCenterFilePreview } from "@/lib/novel/memory"
import { fileExists, listDirectory, readFile } from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"

export function inferModeFromPath(path: string): "knowledge" | "files" {
  const normalized = normalizePath(path)
  if (normalized.includes("/wiki/outlines/")) return "files"
  return "knowledge"
}

/**
 * 次级侧栏模式：wiki=章节树，sources=大纲树；
 * 只有 lint（非小说模式的通用页面视图）依据当前文件推断；
 * 其余视图没有专属面板时一律回到章节树，避免沿用上一次的大纲面板。
 */
export function resolveSidebarMode(
  activeView: string,
  selectedFile: string | null,
): "knowledge" | "files" | null {
  if (activeView === "sources") return "files"
  if (activeView === "lint") return selectedFile ? inferModeFromPath(selectedFile) : null
  return "knowledge"
}

export interface PendingPageInfo {
  path: string
  title: string
  type: "chapter" | "outline"
  tags: string[]
  origin?: string
}

export type ImportMemoryDecision = "extract" | "import-only" | "cancel"
export type ChapterImportDecision = "draft" | "final-only" | "final-and-batch-extract" | "cancel"

export type ImportMemoryDecisionRequest =
  | {
      kind: "outline"
      count: number
    }
  | {
      kind: "chapter"
      count: number
      sourceSummary?: string
    }

export const MEMORY_LABEL_KEYS: Record<string, string> = {
  snapshots: "novel.memoryCenter.snapshots.title",
  "character-states": "novel.memoryCenter.sections.characterStates",
  "character-cognition": "novel.memoryCenter.sections.cognition",
  "foreshadowing-tracker": "novel.memoryCenter.sections.foreshadowing",
  timeline: "novel.memoryCenter.sections.timeline",
  "canon-facts": "novel.memoryCenter.sections.canonFacts",
  conflicts: "novel.memoryCenter.sections.conflicts",
}

export function countMemoryFileEntries(file: MemoryCenterFilePreview | null | undefined): number {
  if (!file) return 0
  return file.sections.reduce(
    (sum, section) => sum + section.items.length + section.groups.length,
    0,
  )
}


export async function getExistingChapterTitles(projectPath: string): Promise<Set<string>> {
  const titles = new Set<string>()
  try {
    const tree = await listDirectory(`${projectPath}/wiki/chapters`)
    const files = flattenMdFiles(tree)
    // PAT-IM1: 独立项并行 IPC —— 先 Promise.all 并发读（map+索引回填保序），再按原序串行解析，语义/顺序零变化。
    const contents = await Promise.all(
      files.map((file) => readFile(file.path).then(
        (content) => ({ ok: true as const, content }),
        (err) => {
          logger.warn("sidebar-helpers", "failed to read chapter file for title lookup, falling back to filename", {
            path: file.path,
            error: toErrorMessage(err),
          })
          return { ok: false as const, content: "" }
        },
      )),
    )
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index]
      const read = contents[index]
      if (!read.ok) {
        titles.add(file.name.replace(/\.md$/, "").replace(/-/g, " ").trim())
        continue
      }
      try {
        const content = read.content
        const titleMatch = content.match(/^title:\s*["']?(.+?)["']?\s*$/m)
        if (titleMatch?.[1]) {
          titles.add(titleMatch[1].trim())
        } else {
          titles.add(file.name.replace(/\.md$/, "").replace(/-/g, " ").trim())
        }
      } catch (err) {
        logger.warn("sidebar-helpers", "failed to parse chapter title, falling back to filename", {
          path: file.path,
          error: toErrorMessage(err),
        })
        titles.add(file.name.replace(/\.md$/, "").replace(/-/g, " ").trim())
      }
    }
  } catch (err) {
    // Ignore missing chapter directories.
    logger.warn("sidebar-helpers", "failed to list chapters directory for existing titles", {
      error: toErrorMessage(err),
    })
  }
  return titles
}

export async function getUniqueWikiPagePath(dir: string, fileName: string): Promise<string> {
  const firstPath = `${dir}/${fileName}`
  if (!(await fileExists(firstPath))) return firstPath

  const extensionIndex = fileName.lastIndexOf(".")
  const stem = extensionIndex > 0 ? fileName.slice(0, extensionIndex) : fileName
  const extension = extensionIndex > 0 ? fileName.slice(extensionIndex) : ""
  for (let index = 2; index <= 99; index += 1) {
    const candidate = `${dir}/${stem}-${index}${extension}`
    if (!(await fileExists(candidate))) return candidate
  }

  return `${dir}/${stem}-${Date.now()}${extension}`
}
