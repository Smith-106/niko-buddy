/**
 * ISS-20260712-ARCH-1 (Wave 1, 第 2 文件): 可绑定角色列表集群 (outline 角色解析)。
 *
 * 从 character-aura.ts 抽出——该集群是独立抽象层 (从 wiki/entities + wiki/outlines
 * markdown 树解析可绑定角色名, 供 aura 绑定下拉用), 与 character-aura.ts 的 aura
 * store CRUD / aura 匹配 / 自定义 aura 生成流水线正交。守 S-20260720-86pp
 * (SRP 巨文件拆分按抽象层分文件, 非按函数数量机械分)。
 *
 * listBindableNovelCharacters 由 character-aura.ts re-export 保持向后兼容
 * (3 个组件 use-library-operations / character-aura-view / book-analysis-result-viewer
 * 的 import 路径不变, 守 Never break backward compatibility)。
 */
import { listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter, type FrontmatterValue } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { getOptionalWikiState } from "../host-port"

const BINDABLE_CHARACTERS_SCAN_CONCURRENCY = 16
const BINDABLE_CHARACTERS_CACHE_TTL_MS = 30_000

interface BindableCharactersCacheEntry {
  dataVersion: number
  expiresAt: number
  names: string[]
}

const bindableCharactersCache = new Map<string, BindableCharactersCacheEntry>()

/** 主动失效可绑定角色列表缓存（供写操作或测试调用）。 */
export function invalidateBindableCharactersCache(projectPath?: string): void {
  if (!projectPath) {
    bindableCharactersCache.clear()
    return
  }
  bindableCharactersCache.delete(normalizePath(projectPath).replace(/\/+$/, ""))
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  const workerCount = Math.min(concurrency, items.length)
  let nextIndex = 0
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const current = nextIndex
        nextIndex += 1
        if (current >= items.length) return
        results[current] = await mapper(items[current], current)
      }
    }),
  )
  return results
}

function extractEntityTags(fm: Record<string, FrontmatterValue>): string[] {
  const tags = fm.tags
  if (!tags) return []
  if (Array.isArray(tags)) return tags.map((t) => String(t).trim().toLowerCase())
  return String(tags).split(",").map((t) => t.trim().toLowerCase())
}

function isCharacterEntityContent(content: string): boolean {
  const { frontmatter } = parseFrontmatter(content)
  if (!frontmatter) return false
  if (frontmatter.type !== "entity") return false
  const tags = extractEntityTags(frontmatter)
  return tags.includes("character")
}

const IGNORE_BINDABLE_CHARACTER_NAMES = new Set([
  "人物小传",
  "人物设定",
  "角色设定",
  "角色小传",
  "主要人物",
  "配角",
  "人物关系",
  "角色关系",
  "总大纲",
  "章节细纲",
])

function stripFileExtension(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, "")
}

function extractPrimaryTitle(content: string, fallbackFileName: string): string {
  const frontmatterTitle = content.match(/^title:\s*["']?(.+?)["']?\s*$/m)?.[1]?.trim()
  if (frontmatterTitle) return frontmatterTitle
  const headingTitle = content.match(/^#\s+(.+)$/m)?.[1]?.trim()
  if (headingTitle) return headingTitle
  return stripFileExtension(fallbackFileName)
}

function flattenMarkdownNodes(nodes: { name: string; path: string; is_dir: boolean; children?: unknown[] }[]): { name: string; path: string }[] {
  const files: { name: string; path: string }[] = []
  for (const node of nodes) {
    if (node.is_dir && Array.isArray(node.children)) {
      files.push(...flattenMarkdownNodes(node.children as { name: string; path: string; is_dir: boolean; children?: unknown[] }[]))
      continue
    }
    if (!node.is_dir && node.name.toLowerCase().endsWith(".md")) {
      files.push({ name: node.name, path: normalizePath(node.path) })
    }
  }
  return files
}

function isCharacterOutlineFile(filePath: string, pageTitle: string, content: string): boolean {
  const normalizedPath = normalizePath(filePath)
  return (
    /人物|角色/.test(normalizedPath)
    || /人物|角色/.test(pageTitle)
    || /^outline_category:\s*characters\s*$/m.test(content)
  )
}

type OutlineCharacterSection = {
  level: number
  title: string
  body: string
}

const NON_CHARACTER_OUTLINE_TITLE_PATTERNS = [
  /总览$/,
  /整体状态$/,
  /关系$/,
  /线$/,
  /小队$/,
  /残部$/,
]

const NON_CHARACTER_SECTION_HEADING_PATTERNS = [
  /^[一二三四五六七八九十百千]+[、.．:：\s]/,
  /^第[一二三四五六七八九十百千\d]+[部分篇卷类组章回节]/,
  /^[SABCD][+-]?\s*级/i,
  /^\d+[、.．)）]\s*(?:[SABCD][+-]?\s*级|核心|主要|重要|次要|反派|配角|主角|阵营|势力|人物|角色|档案|汇总|总览|附录)/i,
  /(?:人物表|角色表|角色总览|人物总览|人物档案|角色档案|人物关系|角色关系|关系网|阵营分布|势力分布|出场人物|人物小传|角色设定|设定总览|出版级档案|附录|备注|说明|目录|更新日志|修订记录|待定|归档|废弃)/,
  /(?:核心|主要|重要|次要|特级|顶级).*(?:主角|配角|反派|人物|角色|势力|阵营)/,
]

const TABLE_CHARACTER_HEADER_PATTERN = /^(?:角色|角色名|姓名|人物|人物名|名字|名称|name|character)$/i
const PLACEHOLDER_CELL_PATTERN = /^(?:待定|无|未知|暂无|略|—|–|-+|n\/a|none|\?)$/i
const ARCHIVED_OUTLINE_PATH_PATTERN = /(?:^|\/)(?:archive|archived|backup|bak|old|deprecated|legacy|归档|废弃|旧版|历史|备份)(?:\/|$)|(?:[._-])(?:archive|archived|backup|bak|old|deprecated|legacy)(?:[._-]|$)|\.(?:bak|old)\.md$/i

function isArchivedCharacterOutlinePath(filePath: string): boolean {
  return ARCHIVED_OUTLINE_PATH_PATTERN.test(normalizePath(filePath))
}

function isNonCharacterSectionHeading(raw: string): boolean {
  const title = raw.trim()
  if (!title) return true
  if (IGNORE_BINDABLE_CHARACTER_NAMES.has(title)) return true
  if (NON_CHARACTER_OUTLINE_TITLE_PATTERNS.some((pattern) => pattern.test(title))) return true
  if (NON_CHARACTER_SECTION_HEADING_PATTERNS.some((pattern) => pattern.test(title))) return true
  if (/[。；;]/.test(title)) return true
  return false
}

function sanitizeCandidateCharacterName(raw: string): string | null {
  const cleaned = raw
    .replace(/[*_`~]/g, "")
    .replace(/^\s*(?:[-+•·]\s*|\d+[.、)）]\s*|[①②③④⑤⑥⑦⑧⑨⑩]\s*)/, "")
    .replace(/[（(][^（）()]*[）)]\s*$/, "")
    .trim()
  if (!cleaned || cleaned.length > 40) return null
  if (PLACEHOLDER_CELL_PATTERN.test(cleaned)) return null
  if (isNonCharacterSectionHeading(cleaned)) return null
  return cleaned
}

function parseMarkdownTableCells(line: string): string[] {
  const trimmed = line.trim()
  if (!trimmed.includes("|")) return []
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "")
  return inner.split("|").map((cell) => cell.trim())
}

function isMarkdownTableSeparator(line: string): boolean {
  const cells = parseMarkdownTableCells(line)
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell))
}

function extractCharacterNamesFromMarkdownTables(content: string): string[] {
  const lines = content.split(/\r?\n/)
  const names = new Set<string>()
  let i = 0
  while (i < lines.length - 1) {
    const headerCells = parseMarkdownTableCells(lines[i] ?? "")
    const sepLine = lines[i + 1] ?? ""
    if (headerCells.length === 0 || !isMarkdownTableSeparator(sepLine)) {
      i += 1
      continue
    }
    const nameColIdx = headerCells.findIndex((cell) =>
      TABLE_CHARACTER_HEADER_PATTERN.test(cell.replace(/[*_`~\s]/g, "")),
    )
    i += 2
    if (nameColIdx < 0) continue
    while (i < lines.length) {
      const rowLine = (lines[i] ?? "").trim()
      if (!rowLine || !rowLine.includes("|")) break
      const cells = parseMarkdownTableCells(rowLine)
      const candidate = sanitizeCandidateCharacterName(cells[nameColIdx] ?? "")
      if (candidate) names.add(candidate)
      i += 1
    }
  }
  return [...names]
}

function isBindableCharacterOutlineSection(section: OutlineCharacterSection): boolean {
  const title = section.title.trim()
  if (!title) return false
  if (isNonCharacterSectionHeading(title)) return false
  if (/性格与群像定位/.test(section.body)) return false
  return true
}

function pickCharacterHeadingLevel(
  headingMatches: Array<{ level: number; title: string }>,
): number {
  const byLevel = new Map<number, string[]>()
  for (const match of headingMatches) {
    const list = byLevel.get(match.level) ?? []
    list.push(match.title)
    byLevel.set(match.level, list)
  }
  const levels = [2, 3, 4, 5, 6].filter((level) => (byLevel.get(level)?.length ?? 0) > 0)
  const nonGroupLevels = levels.filter((level) => {
    const titles = byLevel.get(level) ?? []
    const groupCount = titles.filter((t) => isNonCharacterSectionHeading(t)).length
    return groupCount * 2 < titles.length
  })
  const candidates = nonGroupLevels.length > 0 ? nonGroupLevels : levels
  const repeated = candidates.find((level) => (byLevel.get(level)?.length ?? 0) >= 2)
  if (repeated !== undefined) return repeated
  return candidates[0] ?? headingMatches[0]!.level
}

function extractCharacterNamesFromOutline(content: string): string[] {
  const names = new Set<string>()
  const addName = (value: string | null) => {
    if (!value) return
    names.add(value)
  }

  for (const tableName of extractCharacterNamesFromMarkdownTables(content)) {
    addName(tableName)
  }

  const headingMatches = [...content.matchAll(/^(#{2,6})\s+(.+)$/gm)].map((match) => ({
    level: match[1].length,
    title: match[2].replace(/[：:].*$/, "").trim(),
    index: match.index ?? 0,
    rawLength: match[0].length,
  }))

  if (headingMatches.length === 0) return [...names]

  const primaryHeadingLevel = pickCharacterHeadingLevel(headingMatches)

  const primarySections: OutlineCharacterSection[] = headingMatches
    .filter((match) => match.level === primaryHeadingLevel)
    .map((match, index, matches) => {
      const nextMatch = matches[index + 1]
      const bodyStart = match.index + match.rawLength
      const bodyEnd = nextMatch?.index ?? content.length
      return {
        level: match.level,
        title: match.title,
        body: content.slice(bodyStart, bodyEnd),
      }
    })

  for (const section of primarySections) {
    if (isBindableCharacterOutlineSection(section)) {
      addName(sanitizeCandidateCharacterName(section.title))
    }
  }

  return [...names]
}

export async function listBindableNovelCharacters(projectPath: string): Promise<string[]> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const wikiState = getOptionalWikiState()
  const activeProjectPath = wikiState?.project?.path
    ? normalizePath(wikiState.project.path).replace(/\/+$/, "")
    : null
  const dataVersion =
    activeProjectPath === pp && typeof wikiState?.dataVersion === "number"
      ? wikiState.dataVersion
      : null
  const now = Date.now()
  if (dataVersion !== null) {
    const cached = bindableCharactersCache.get(pp)
    if (cached && cached.dataVersion === dataVersion && cached.expiresAt > now) {
      return [...cached.names]
    }
  }

  const names = new Set<string>()
  const addName = (value: string | null | undefined) => {
    const trimmed = value?.trim()
    if (!trimmed || trimmed.length > 40) return
    if (isNonCharacterSectionHeading(trimmed)) return
    names.add(trimmed)
  }

  const [entityContents, outlineContents] = await Promise.all([
    listDirectory(`${pp}/wiki/entities`)
      .then((entityTree) => {
        const entityFiles = flattenMarkdownNodes(entityTree)
        return mapWithConcurrency(entityFiles, BINDABLE_CHARACTERS_SCAN_CONCURRENCY, async (file) => {
          try {
            return { file, content: await readFile(file.path) }
          } catch (err) {
            logger.warn("bindable-characters", "failed to read entity page, skipping", {
              path: file.path,
              error: toErrorMessage(err),
            })
            return null
          }
        })
      })
      .catch((err) => {
        // Projects may not have entity pages yet.
        logger.warn("bindable-characters", "failed to list entity pages directory, skipping", {
          error: toErrorMessage(err),
        })
        return [] as Array<{ file: { name: string; path: string }; content: string } | null>
      }),
    listDirectory(`${pp}/wiki/outlines`)
      .then((outlineTree) => {
        const outlineFiles = flattenMarkdownNodes(outlineTree)
        return mapWithConcurrency(outlineFiles, BINDABLE_CHARACTERS_SCAN_CONCURRENCY, async (file) => {
          try {
            return { file, content: await readFile(file.path) }
          } catch (err) {
            logger.warn("bindable-characters", "failed to read outline page, skipping", {
              path: file.path,
              error: toErrorMessage(err),
            })
            return null
          }
        })
      })
      .catch((err) => {
        // Projects may not have outline pages yet.
        logger.warn("bindable-characters", "failed to list outline pages directory, skipping", {
          error: toErrorMessage(err),
        })
        return [] as Array<{ file: { name: string; path: string }; content: string } | null>
      }),
  ])

  for (const item of entityContents) {
    if (!item) continue
    if (!isCharacterEntityContent(item.content)) continue
    addName(extractPrimaryTitle(item.content, item.file.name))
  }

  const activeOutlineItems = outlineContents.filter(
    (item) => item !== null && !isArchivedCharacterOutlinePath(item.file.path),
  )
  const outlineItemsToScan = activeOutlineItems.length > 0 ? activeOutlineItems : outlineContents

  for (const item of outlineItemsToScan) {
    if (!item) continue
    const pageTitle = extractPrimaryTitle(item.content, item.file.name)
    if (!isCharacterOutlineFile(item.file.path, pageTitle, item.content)) continue
    const extractedNames = extractCharacterNamesFromOutline(item.content)
    if (extractedNames.length === 0) {
      addName(sanitizeCandidateCharacterName(pageTitle))
      continue
    }
    for (const characterName of extractedNames) {
      addName(characterName)
    }
  }

  const sorted = [...names].sort((left, right) => left.localeCompare(right, "zh-CN"))
  if (dataVersion !== null) {
    bindableCharactersCache.set(pp, {
      dataVersion,
      expiresAt: Date.now() + BINDABLE_CHARACTERS_CACHE_TTL_MS,
      names: sorted,
    })
  }
  return [...sorted]
}
