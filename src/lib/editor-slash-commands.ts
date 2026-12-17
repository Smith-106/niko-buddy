// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 写作编辑器（WritingTextarea）的 `/` Slash Command 纯逻辑层。
 *
 * 严格遵守 Draft-first 边界：
 * - `insert` 类命令只做局部写作结构模板插入（零 AI / 零正式章写盘）；
 * - `selection-ai` 类命令只委托给编辑器已有 `onSelectionAction`（润色 / 去 AI 味），
 *   经既有 Draft-first 预览确认流程，绝不直接覆写正式章。
 */

import type { ChapterBodySelection, ChapterSelectionAction } from "@/lib/chapter-selection"

export interface ActiveSlashTrigger {
  readonly start: number
  readonly end: number
  readonly query: string
}

export type EditorSlashCategory = "structure" | "ai"

export interface EditorSlashCommand {
  readonly id: string
  readonly command: string
  readonly category: EditorSlashCategory
  readonly labelKey: string
  readonly descriptionKey: string
  readonly keywords: readonly string[]
  readonly snippet?: string
  readonly caretOffsetFromSnippetStart?: number
  readonly aiAction?: ChapterSelectionAction
}

const MAX_SLASH_QUERY_LENGTH = 32

export const EDITOR_SLASH_COMMANDS: readonly EditorSlashCommand[] = [
  {
    id: "scene",
    command: "/scene",
    category: "structure",
    labelKey: "editor.slash.cmd.scene.label",
    descriptionKey: "editor.slash.cmd.scene.desc",
    keywords: ["scene", "changjing", "场景", "转场", "分镜"],
    snippet: "\n---\n\n### 场景：\n\n",
    caretOffsetFromSnippetStart: 11,
  },
  {
    id: "dialogue",
    command: "/dialogue",
    category: "structure",
    labelKey: "editor.slash.cmd.dialogue.label",
    descriptionKey: "editor.slash.cmd.dialogue.desc",
    keywords: ["dialogue", "duihua", "对话", "台词"],
    snippet: "「」\n\n「」",
    caretOffsetFromSnippetStart: 1,
  },
  {
    id: "foreshadow",
    command: "/foreshadow",
    category: "structure",
    labelKey: "editor.slash.cmd.foreshadow.label",
    descriptionKey: "editor.slash.cmd.foreshadow.desc",
    keywords: ["foreshadow", "fubi", "伏笔", "草蛇灰线", "埋线"],
    snippet: "<!-- 伏笔： -->",
    caretOffsetFromSnippetStart: 8,
  },
  {
    id: "beat",
    command: "/beat",
    category: "structure",
    labelKey: "editor.slash.cmd.beat.label",
    descriptionKey: "editor.slash.cmd.beat.desc",
    keywords: ["beat", "jiepai", "节拍", "冲突", "爽点"],
    snippet: "<!-- 节拍：目标 / 阻力 / 转折 -->\n",
    caretOffsetFromSnippetStart: 18,
  },
  {
    id: "sensory",
    command: "/sensory",
    category: "structure",
    labelKey: "editor.slash.cmd.sensory.label",
    descriptionKey: "editor.slash.cmd.sensory.desc",
    keywords: ["sensory", "ganguan", "感官", "细节", "描写"],
    snippet: "<!-- 感官锚点：视觉 / 听觉 / 气味 / 触感 -->\n",
    caretOffsetFromSnippetStart: 25,
  },
  {
    id: "polish",
    command: "/polish",
    category: "ai",
    labelKey: "editor.slash.cmd.polish.label",
    descriptionKey: "editor.slash.cmd.polish.desc",
    keywords: ["polish", "runse", "润色", "打磨", "文笔"],
    aiAction: "polish",
  },
  {
    id: "deai",
    command: "/deai",
    category: "ai",
    labelKey: "editor.slash.cmd.deai.label",
    descriptionKey: "editor.slash.cmd.deai.desc",
    keywords: ["deai", "de-ai", "quai", "去ai", "去味", "人味"],
    aiAction: "de-ai",
  },
]

function isInsideUnclosedWikilink(prefix: string): boolean {
  const lastOpen = prefix.lastIndexOf("[[")
  if (lastOpen < 0) return false
  const lastClose = prefix.lastIndexOf("]]")
  return lastOpen > lastClose
}

/**
 * 检测光标处是否存在合法的 `/` Slash 触发区间。
 * 仅在行首或空白字符后的 `/` 触发，避免 URL（`https://`）或路径（`a/b`）误触。
 */
export function detectActiveSlashTrigger(text: string, cursor: number): ActiveSlashTrigger | null {
  if (cursor <= 0 || cursor > text.length) return null
  const prefix = text.slice(0, cursor)
  if (isInsideUnclosedWikilink(prefix)) return null

  const lineStart = prefix.lastIndexOf("\n") + 1
  const currentLine = prefix.slice(lineStart)
  const slashIndexInLine = currentLine.lastIndexOf("/")
  if (slashIndexInLine < 0) return null

  const charBeforeSlash = slashIndexInLine > 0 ? currentLine[slashIndexInLine - 1] : ""
  if (charBeforeSlash !== "" && !/\s/.test(charBeforeSlash)) {
    return null
  }

  const query = currentLine.slice(slashIndexInLine + 1)
  if (query.length > MAX_SLASH_QUERY_LENGTH) return null
  if (/[\s/\[\]]/.test(query)) return null

  return {
    start: lineStart + slashIndexInLine,
    end: cursor,
    query,
  }
}

export function filterSlashCommands(
  query: string,
  options: { readonly allowAiActions: boolean },
): readonly EditorSlashCommand[] {
  const pool = options.allowAiActions
    ? EDITOR_SLASH_COMMANDS
    : EDITOR_SLASH_COMMANDS.filter((cmd) => cmd.category !== "ai")
  const needle = query.trim().toLowerCase()
  if (!needle) return pool
  return pool.filter((cmd) => {
    if (cmd.id.includes(needle) || cmd.command.slice(1).includes(needle)) return true
    return cmd.keywords.some((kw) => kw.toLowerCase().includes(needle))
  })
}

export function applySlashCommandInsert(
  text: string,
  trigger: ActiveSlashTrigger,
  command: EditorSlashCommand,
): { readonly nextText: string; readonly nextCaret: number } {
  const snippet = command.snippet ?? ""
  const nextText = `${text.slice(0, trigger.start)}${snippet}${text.slice(trigger.end)}`
  const caretOffset = command.caretOffsetFromSnippetStart ?? snippet.length
  const nextCaret = trigger.start + Math.max(0, Math.min(caretOffset, snippet.length))
  return { nextText, nextCaret }
}

/**
 * 为 `/polish`、`/deai` 等 Draft-first AI 命令清除 `/` 触发串并提取当前段落（或相邻非空段）作为选区。
 */
export function buildParagraphSelectionAfterSlashStrip(
  text: string,
  trigger: ActiveSlashTrigger,
): { readonly strippedText: string; readonly selection: ChapterBodySelection | null } {
  const strippedText = `${text.slice(0, trigger.start)}${text.slice(trigger.end)}`
  if (!strippedText.trim()) {
    return { strippedText, selection: null }
  }

  const caret = Math.min(trigger.start, strippedText.length)
  let blockStart = strippedText.lastIndexOf("\n\n", Math.max(0, caret - 1))
  blockStart = blockStart >= 0 ? blockStart + 2 : 0
  let blockEnd = strippedText.indexOf("\n\n", caret)
  if (blockEnd < 0) blockEnd = strippedText.length

  let segment = strippedText.slice(blockStart, blockEnd)
  if (!segment.trim()) {
    // 光标处于独立空行时，回退到前一段非空正文
    const before = strippedText.slice(0, caret).trimEnd()
    if (!before) {
      const start = strippedText.search(/\S/)
      const end = strippedText.trimEnd().length
      segment = strippedText.slice(start, end)
      blockStart = start
      blockEnd = end
    } else {
      const prevBreak = before.lastIndexOf("\n\n")
      blockStart = prevBreak >= 0 ? prevBreak + 2 : 0
      blockEnd = before.length
      segment = strippedText.slice(blockStart, blockEnd)
    }
  }

  if (!segment.trim()) {
    return { strippedText, selection: null }
  }

  return {
    strippedText,
    selection: {
      start: blockStart,
      end: blockEnd,
      text: segment,
      bodySnapshot: strippedText,
    },
  }
}
