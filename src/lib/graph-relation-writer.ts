// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Nowledge Mem (nmem) 风格「建立实体连线（Connect Memories）」持久化写入器：
 * - 将两节点间的显式关系写入源节点 Wiki 档案（单真源，兼容 wiki-graph.ts 的 extractRelationLinks 正则）
 * - 关系行标准格式：`- [[目标名称]] — 关系标签`（备注可选，独立附加在行尾括号内以免干扰关系解析）
 * - 幂等防重复 + 原子写入（writeFileAtomic），绝不破坏既有正文内容。
 */

import { createDirectory, fileExists, readFile, writeFileAtomic } from "@/commands/fs"
import { buildEditableGraphNodePage } from "./graph-node-page"
import type { GraphNode } from "./wiki-graph"
import { NOVEL_RELATION_LABELS } from "@/lib/novel/kernel"

export interface ConnectGraphNodesInput {
  readonly projectPath: string
  readonly sourceNode: GraphNode
  readonly targetNode: GraphNode
  readonly relation: string
  readonly reason?: string
}

export interface ConnectGraphNodesResult {
  readonly path: string
  readonly createdFile: boolean
  readonly alreadyExists: boolean
  readonly relationLine: string
}

/** 将内部 relation key（如 ENEMY_OF）或已知中文标签规范为受 wiki-graph.ts 识别的标准标签 */
export function resolveRelationDisplayLabel(raw: string): string {
  const clean = raw.replace(/[\r\n[\]]+/g, " ").trim()
  if (!clean) return NOVEL_RELATION_LABELS.AFFECTS ?? "影响"
  const upper = clean.toUpperCase()
  if (NOVEL_RELATION_LABELS[upper]) return NOVEL_RELATION_LABELS[upper]
  for (const label of Object.values(NOVEL_RELATION_LABELS)) {
    if (clean === label) return label
  }
  return clean
}

function resolveCanonicalRelationForWiki(
  raw: string,
  reason?: string,
): { canonicalLabel: string; combinedReason: string } {
  const clean = raw.replace(/[\r\n[\]]+/g, " ").trim()
  const cleanReason = reason?.replace(/[\r\n]+/g, " ").trim() ?? ""
  const upper = clean.toUpperCase()
  if (NOVEL_RELATION_LABELS[upper]) {
    return { canonicalLabel: NOVEL_RELATION_LABELS[upper], combinedReason: cleanReason }
  }
  for (const label of Object.values(NOVEL_RELATION_LABELS)) {
    if (clean === label) return { canonicalLabel: label, combinedReason: cleanReason }
  }
  const fallback = NOVEL_RELATION_LABELS.AFFECTS ?? "影响"
  if (!clean) return { canonicalLabel: fallback, combinedReason: cleanReason }
  const combinedReason = cleanReason ? `${clean} — ${cleanReason}` : clean
  return { canonicalLabel: fallback, combinedReason }
}

/**
 * 构造符合 `wiki-graph.ts` `extractRelationLinks` 解析规则的关系行。
 * - 若传入 `targetId` 且与标题不同，写出 `[[id|标题]]` 避免同名/特殊字符断链；
 * - 主行关系名始终落在 `NOVEL_RELATION_LABELS` 词表内，非词表自定义文本保留在缩进备注中以免重载丢边。
 */
export function formatRelationMarkdownEntry(
  targetLabel: string,
  relation: string,
  reason?: string,
  targetId?: string,
): { mainLine: string; block: string } {
  const safeLabel = targetLabel.replace(/[\r\n[\]|]+/g, " ").trim()
  const safeId = targetId?.replace(/[\r\n[\]|]+/g, "").trim() ?? ""
  if (!safeId && !safeLabel) {
    throw new Error("Target node identifier and label cannot both be empty")
  }
  const wikiTarget = safeId && safeLabel && safeId !== safeLabel
    ? `${safeId}|${safeLabel}`
    : (safeId || safeLabel)
  const { canonicalLabel, combinedReason } = resolveCanonicalRelationForWiki(relation, reason)
  const mainLine = `- [[${wikiTarget}]] — ${canonicalLabel}`
  const block = combinedReason ? `${mainLine}\n  - 关联说明：${combinedReason}` : mainLine
  return { mainLine, block }
}

/** 纯函数：向 Wiki Markdown 文本的「关系」段落中幂等注入关系行 */
export function appendRelationToMarkdown(
  markdown: string,
  targetLabel: string,
  relation: string,
  reason?: string,
  targetId?: string,
): { content: string; alreadyExists: boolean; relationLine: string } {
  const { mainLine, block } = formatRelationMarkdownEntry(targetLabel, relation, reason, targetId)
  const lines = markdown.replace(/\r\n/g, "\n").split("\n")

  const safeLabel = targetLabel.replace(/[\r\n[\]|]+/g, " ").trim()
  const safeId = targetId?.replace(/[\r\n[\]|]+/g, "").trim() ?? ""
  const { canonicalLabel } = resolveCanonicalRelationForWiki(relation, reason)
  const duplicateCandidates = new Set<string>([mainLine.trim().toLowerCase()])
  if (safeLabel) duplicateCandidates.add(`- [[${safeLabel}]] — ${canonicalLabel}`.toLowerCase())
  if (safeId) duplicateCandidates.add(`- [[${safeId}]] — ${canonicalLabel}`.toLowerCase())
  if (lines.some((line) => duplicateCandidates.has(line.trim().toLowerCase()))) {
    return { content: markdown, alreadyExists: true, relationLine: mainLine }
  }

  const sectionPattern = /^##\s*(?:人物关系|关联关系|关系网络|关系|Relations)\s*$/i
  const headingIdx = lines.findIndex((line) => sectionPattern.test(line.trim()))

  if (headingIdx >= 0) {
    let sectionEnd = lines.length
    for (let i = headingIdx + 1; i < lines.length; i += 1) {
      if (/^##\s+/.test(lines[i])) {
        sectionEnd = i
        break
      }
    }
    // 清除段尾仅占位用的空列表项 `- `
    let lastContentIdx = sectionEnd - 1
    while (lastContentIdx > headingIdx && lines[lastContentIdx].trim() === "") lastContentIdx -= 1
    if (lastContentIdx > headingIdx && lines[lastContentIdx].trim() === "-") {
      lines.splice(lastContentIdx, 1)
      sectionEnd -= 1
      lastContentIdx -= 1
      while (lastContentIdx > headingIdx && lines[lastContentIdx].trim() === "") lastContentIdx -= 1
    }
    if (lastContentIdx > headingIdx) {
      const insertPos = lastContentIdx + 1
      lines.splice(insertPos, 0, block)
      if (insertPos + 1 < lines.length && /^##\s+/.test(lines[insertPos + 1])) {
        lines.splice(insertPos + 1, 0, "")
      }
    } else if (headingIdx + 1 < lines.length && lines[headingIdx + 1].trim() === "") {
      const insertPos = headingIdx + 2
      lines.splice(insertPos, 0, block)
      if (insertPos + 1 < lines.length && /^##\s+/.test(lines[insertPos + 1])) {
        lines.splice(insertPos + 1, 0, "")
      }
    } else {
      const insertPos = headingIdx + 1
      lines.splice(insertPos, 0, "", block)
      if (insertPos + 2 < lines.length && /^##\s+/.test(lines[insertPos + 2])) {
        lines.splice(insertPos + 2, 0, "")
      }
    }
    return {
      content: lines.join("\n").replace(/\n{3,}/g, "\n\n"),
      alreadyExists: false,
      relationLine: mainLine,
    }
  }

  const trimmed = markdown.replace(/\r\n/g, "\n").trimEnd()
  const appended = `${trimmed}\n\n## 关联关系\n\n${block}\n`
  return { content: appended, alreadyExists: false, relationLine: mainLine }
}

/** 将两个图谱节点的关系持久化到源节点的真实 Wiki 档案页 */
export async function connectGraphNodesInWiki(
  input: ConnectGraphNodesInput,
): Promise<ConnectGraphNodesResult> {
  if (input.sourceNode.id === input.targetNode.id) {
    throw new Error("Cannot connect a node to itself")
  }
  const hasAbsoluteSourcePath = /^(?:[a-zA-Z]:[/\\]|\/)/.test(input.sourceNode.path.trim())
  if (!input.projectPath.trim() && !hasAbsoluteSourcePath) {
    throw new Error("Project path is required to persist graph relation")
  }
  const page = buildEditableGraphNodePage(input.projectPath, input.sourceNode)
  if (!page.path.trim()) {
    throw new Error("Resolved Wiki path is empty")
  }
  const existed = await fileExists(page.path)
  const currentContent = existed ? await readFile(page.path) : page.content
  const { content, alreadyExists, relationLine } = appendRelationToMarkdown(
    currentContent,
    input.targetNode.label,
    input.relation,
    input.reason,
    input.targetNode.id,
  )

  if (!alreadyExists || !existed) {
    const dir = page.path.split(/[/\\]/).slice(0, -1).join("/")
    if (dir) await createDirectory(dir)
    await writeFileAtomic(page.path, content)
  }

  return {
    path: page.path,
    createdFile: !existed,
    alreadyExists,
    relationLine,
  }
}
