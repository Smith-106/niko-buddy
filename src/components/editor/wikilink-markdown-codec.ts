// SPDX-License-Identifier: MIT
// Lossless codec protecting Obsidian-style `[[target]]` / `[[target|alias]]` wikilinks
// across Milkdown ProseMirror parse/serialize round-trips.

import { logger, toErrorMessage } from "@/lib/utils"

const WIKILINK_HREF_PREFIX = "#qmai-wikilink:"
const WIKILINK_ALIAS_SUFFIX = "?alias=1"
const WIKILINK_SOURCE_RE = /\[\[([^\]|\n]+)(?:\|((?:(?!\]\])[^\n])*))?\]\]/g
const WIKILINK_ENCODED_RE = /\[((?:\\.|[^\]\\\n])*)\]\(<?#qmai-wikilink:([^)\s>]+?)>?\)/g

interface OpenFence {
  char: "`" | "~"
  length: number
}

function matchOpeningFence(line: string): OpenFence | null {
  let i = 0
  while (i < line.length && i < 3 && line[i] === " ") i += 1
  const ch = line[i]
  if (ch !== "`" && ch !== "~") return null
  let j = i
  while (j < line.length && line[j] === ch) j += 1
  const length = j - i
  if (length < 3) return null
  if (ch === "`" && line.indexOf("`", j) !== -1) return null
  return { char: ch, length }
}

function isClosingFence(line: string, fence: OpenFence): boolean {
  let i = 0
  while (i < line.length && i < 3 && line[i] === " ") i += 1
  if (line[i] !== fence.char) return false
  let j = i
  while (j < line.length && line[j] === fence.char) j += 1
  if (j - i < fence.length) return false
  while (j < line.length) {
    if (line[j] !== " " && line[j] !== "\t") return false
    j += 1
  }
  return true
}

function findClosingBackticks(text: string, start: number, runLen: number): number {
  let idx = start
  while (idx < text.length) {
    const pos = text.indexOf("`", idx)
    if (pos === -1) return -1
    let end = pos
    while (end < text.length && text[end] === "`") end += 1
    if (end - pos === runLen) return end
    idx = end
  }
  return -1
}

function transformOutsideInlineCode(text: string, transform: (prose: string) => string): string {
  if (!text.includes("`")) return transform(text)
  const out: string[] = []
  let proseStart = 0
  let i = 0
  while (i < text.length) {
    if (text[i] !== "`") {
      i += 1
      continue
    }
    let tickEnd = i
    while (tickEnd < text.length && text[tickEnd] === "`") tickEnd += 1
    const closeEnd = findClosingBackticks(text, tickEnd, tickEnd - i)
    if (closeEnd !== -1) {
      if (i > proseStart) out.push(transform(text.slice(proseStart, i)))
      out.push(text.slice(i, closeEnd))
      i = closeEnd
      proseStart = closeEnd
    } else {
      i = tickEnd
    }
  }
  if (proseStart < text.length) out.push(transform(text.slice(proseStart)))
  return out.join("")
}

function transformMarkdownProse(markdown: string, transform: (prose: string) => string): string {
  const out: string[] = []
  let proseStart = 0
  let fence: OpenFence | null = null
  let pos = 0

  while (pos < markdown.length) {
    const nl = markdown.indexOf("\n", pos)
    const lineEnd = nl === -1 ? markdown.length : nl + 1
    const contentEnd = nl === -1 ? markdown.length : nl > pos && markdown[nl - 1] === "\r" ? nl - 1 : nl
    const lineContent = markdown.slice(pos, contentEnd)

    if (fence !== null) {
      out.push(markdown.slice(pos, lineEnd))
      if (isClosingFence(lineContent, fence)) {
        fence = null
        proseStart = lineEnd
      }
      pos = lineEnd
      continue
    }

    const opened = matchOpeningFence(lineContent)
    if (opened !== null) {
      if (pos > proseStart) out.push(transformOutsideInlineCode(markdown.slice(proseStart, pos), transform))
      out.push(markdown.slice(pos, lineEnd))
      fence = opened
      pos = lineEnd
      continue
    }

    pos = lineEnd
  }

  if (fence === null && proseStart < markdown.length) {
    out.push(transformOutsideInlineCode(markdown.slice(proseStart), transform))
  }
  return out.join("")
}

function escapeLinkLabel(label: string): string {
  return label.replace(/([\\[\]*_~`])/g, "\\$1")
}

function unescapeLinkLabel(label: string): string {
  return label.replace(/\\([\\[\]*_~`!()<>#+-])/g, "$1")
}

function encodeWikilinkTargetPayload(target: string): string {
  return encodeURIComponent(target).replace(/\(/g, "%28").replace(/\)/g, "%29")
}

function encodeWikilinksInProse(prose: string): string {
  if (!prose.includes("[[")) return prose
  return prose.replace(WIKILINK_SOURCE_RE, (match, rawTarget: string, rawAlias: string | undefined, offset: number) => {
    // 保留 Obsidian 嵌入语法 ![[...]]，避免被编码为 Markdown 图片链接
    if (offset > 0 && prose[offset - 1] === "!") return match
    if (!rawTarget.trim()) return match
    const hasAlias = rawAlias !== undefined
    const label = hasAlias ? rawAlias : rawTarget
    const payload = encodeWikilinkTargetPayload(rawTarget)
    const href = `${WIKILINK_HREF_PREFIX}${payload}${hasAlias ? WIKILINK_ALIAS_SUFFIX : ""}`
    return `[${escapeLinkLabel(label)}](${href})`
  })
}

function decodeWikilinksInProse(prose: string): string {
  if (!prose.includes(WIKILINK_HREF_PREFIX)) return prose
  return prose.replace(WIKILINK_ENCODED_RE, (match, rawLabel: string, rawPayload: string, offset: number) => {
    if (offset > 0 && prose[offset - 1] === "!") return match
    const hasAliasFlag = rawPayload.endsWith(WIKILINK_ALIAS_SUFFIX)
    const encodedTarget = hasAliasFlag ? rawPayload.slice(0, -WIKILINK_ALIAS_SUFFIX.length) : rawPayload
    let target: string
    try {
      target = decodeURIComponent(encodedTarget)
    } catch (err) {
      logger.warn("wikilink-markdown-codec", "decodeURIComponent failed for malformed wikilink href", {
        error: toErrorMessage(err),
      })
      return match
    }
    const label = unescapeLinkLabel(rawLabel)
    if (!hasAliasFlag && label === target) {
      return `[[${target}]]`
    }
    return `[[${target}|${label}]]`
  })
}

/**
 * 将 `[[target]]` / `[[target|alias]]` 安全编码为标准行内 Markdown 链接（`#qmai-wikilink:` 协议），
 * 使 Milkdown ProseMirror 以可编辑行内链接渲染而非原始双括号，同时跳过代码块与行内代码。
 */
export function encodeWikilinksForMilkdown(markdown: string): string {
  if (!markdown.includes("[[")) return markdown
  return transformMarkdownProse(markdown, encodeWikilinksInProse)
}

/**
 * 将 Milkdown 序列化输出的 `#qmai-wikilink:` 行内链接 100% 无损还原为 `[[target]]` / `[[target|alias]]`。
 * 若用户在所见即所得模式下修改了链接显示文本，则自动升级为 `[[target|新显示名]]`。
 */
export function decodeWikilinksFromMilkdown(markdown: string): string {
  if (!markdown.includes(WIKILINK_HREF_PREFIX)) return markdown
  return transformMarkdownProse(markdown, decodeWikilinksInProse)
}
