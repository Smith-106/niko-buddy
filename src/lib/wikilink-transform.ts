/**
 * Convert Obsidian-style `[[target]]` and `[[target|alias]]` wiki
 * links inside a markdown body to standard markdown links so a
 * commonmark renderer (Milkdown / ReactMarkdown) styles them as
 * links instead of dumping the bracket syntax as raw text.
 *
 * Output format: `[label](#target)` — using a fragment href so
 * Tauri's webview doesn't try to navigate externally on click.
 * In-app navigation can be wired up later via a click intercept
 * on `<a href="#…">` elements; for now the goal is just to stop
 * the wikilinks from looking like "raw code".
 *
 * Skips content inside fenced code blocks (```…``` / ~~~…~~~,
 * including nested fences with >= 4 delimiter chars) and inline
 * code spans (`…`, ``…``, ```…```) so wikilinks shown as code
 * examples in documentation don't get mangled.
 */
interface OpenFence {
  char: "`" | "~"
  length: number
}

function matchOpeningFence(line: string): OpenFence | null {
  let i = 0
  while (i < line.length && i < 3 && line[i] === " ") {
    i += 1
  }
  const ch = line[i]
  if (ch !== "`" && ch !== "~") return null
  let j = i
  while (j < line.length && line[j] === ch) {
    j += 1
  }
  const length = j - i
  if (length < 3) return null
  // CommonMark §4.5: backtick code fence info strings cannot contain backticks.
  // Prevents a line starting with inline triple backticks (e.g. ```code```)
  // from being misclassified as a fenced code block.
  if (ch === "`" && line.indexOf("`", j) !== -1) {
    return null
  }
  return { char: ch, length }
}

function isClosingFence(line: string, fence: OpenFence): boolean {
  let i = 0
  while (i < line.length && i < 3 && line[i] === " ") {
    i += 1
  }
  if (line[i] !== fence.char) return false
  let j = i
  while (j < line.length && line[j] === fence.char) {
    j += 1
  }
  if (j - i < fence.length) return false
  while (j < line.length) {
    const c = line[j]
    if (c !== " " && c !== "\t") return false
    j += 1
  }
  return true
}

function isBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]
    if (c !== " " && c !== "\t") return false
  }
  return true
}

export function transformWikilinks(body: string): string {
  if (!body.includes("[[")) return body

  const out: string[] = []
  let proseStart = 0
  let fence: OpenFence | null = null
  let pos = 0

  while (pos < body.length) {
    const nl = body.indexOf("\n", pos)
    const lineEnd = nl === -1 ? body.length : nl + 1
    const contentEnd =
      nl === -1
        ? body.length
        : nl > pos && body[nl - 1] === "\r"
          ? nl - 1
          : nl
    const lineContent = body.slice(pos, contentEnd)

    if (fence !== null) {
      out.push(body.slice(pos, lineEnd))
      if (isClosingFence(lineContent, fence)) {
        fence = null
        proseStart = lineEnd
      }
      pos = lineEnd
      continue
    }

    const opened = matchOpeningFence(lineContent)
    if (opened !== null) {
      if (pos > proseStart) {
        out.push(transformOutsideCode(body.slice(proseStart, pos)))
      }
      out.push(body.slice(pos, lineEnd))
      fence = opened
      pos = lineEnd
      continue
    }

    if (isBlankLine(lineContent)) {
      if (pos > proseStart) {
        out.push(transformOutsideCode(body.slice(proseStart, pos)))
      }
      out.push(body.slice(pos, lineEnd))
      proseStart = lineEnd
      pos = lineEnd
      continue
    }

    pos = lineEnd
  }

  if (fence === null && proseStart < body.length) {
    out.push(transformOutsideCode(body.slice(proseStart)))
  }

  return out.join("")
}

const WIKILINK_RE = /\[\[([^\]|\n]+)(?:\|([^\]\n]*))?\]\]/g

function findClosingBackticks(text: string, start: number, runLen: number): number {
  let idx = start
  while (idx < text.length) {
    const pos = text.indexOf("`", idx)
    if (pos === -1) return -1
    let end = pos
    while (end < text.length && text[end] === "`") {
      end += 1
    }
    if (end - pos === runLen) return end
    idx = end
  }
  return -1
}

function transformOutsideCode(text: string): string {
  if (!text.includes("[[")) return text
  if (!text.includes("`")) return replaceWikilinks(text)

  const out: string[] = []
  let proseStart = 0
  let i = 0
  while (i < text.length) {
    if (text[i] !== "`") {
      i += 1
      continue
    }
    let tickEnd = i
    while (tickEnd < text.length && text[tickEnd] === "`") {
      tickEnd += 1
    }
    const runLen = tickEnd - i
    const closeEnd = findClosingBackticks(text, tickEnd, runLen)
    if (closeEnd !== -1) {
      if (i > proseStart) {
        out.push(replaceWikilinks(text.slice(proseStart, i)))
      }
      out.push(text.slice(i, closeEnd))
      i = closeEnd
      proseStart = closeEnd
    } else {
      i = tickEnd
    }
  }
  if (proseStart < text.length) {
    out.push(replaceWikilinks(text.slice(proseStart)))
  }
  return out.join("")
}

function replaceWikilinks(text: string): string {
  return text.replace(WIKILINK_RE, (_match, rawTarget: string, rawAlias?: string) => {
    const target = rawTarget.trim()
    const alias = rawAlias?.trim() ?? ""
    const label = alias.length > 0 ? alias : target
    // Encode the target so spaces / parens / hashes don't break the
    // markdown link parser. encodeURIComponent is overkill for a
    // fragment but it's the safe default.
    const href = `#${encodeURIComponent(target)}`
    // Escape any closing brackets in the label that would otherwise
    // terminate the markdown link text.
    const escapedLabel = label.replace(/\[/g, "\\[").replace(/\]/g, "\\]")
    return `[${escapedLabel}](${href})`
  })
}
