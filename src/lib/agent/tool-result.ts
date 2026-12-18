import { estimateTokens } from "@/lib/token-estimator"

const TOOL_ERROR_PREFIX = /^\s*错误\s*[：:]/

export const DEFAULT_TOOL_RESULT_CONTEXT_LIMIT = 10000
export const DRAFT_RECEIPT_MAX_TOKENS = 400

/**
 * 这些工具的返回值就是给用户的交付物（章节终稿），不是给模型当「证据摘录」的资料。
 * 头尾截断会先切掉任务书、丢掉正文中段，外层模型只能按残片另写一章。
 */
const FULL_TOOL_RESULT_FOR_MODEL = new Set(["run_chapter_workflow"])

export function isToolErrorResult(result: string): boolean {
  return TOOL_ERROR_PREFIX.test(result)
}

export function keepsFullToolResultForModel(toolName: string): boolean {
  return FULL_TOOL_RESULT_FOR_MODEL.has(toolName)
}

const DRAFT_ID_LINE_RE = /^草稿ID[:：]\s*\S+/m
const DRAFT_RECEIPT_MAX_CHARS = 380
const DRAFT_RECEIPT_SECTION_MAX_CHARS = 60
const DRAFT_RECEIPT_HINT = "正文已存入草稿，如需评分/改稿请以 draftId 调用 score_chapter / revise_chapter。"

function truncateReceiptField(text: string, maxChars: number): string {
  const clean = text.trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`
}

/**
 * K-04: 把包含「草稿ID」的章节工作流/草稿写回结果收敛为紧凑句柄回执（DraftHandleReceipt，<=400 tokens），
 * 剥离「最终正文：」整章正文段，防止正文回灌主控上下文触发 82%→55% 压缩雪崩。
 * 无草稿 ID（非 draftMode）时原样返回以兼容非草稿直写路径。
 */
export function buildDraftHandleReceipt(result: string): string {
  if (!DRAFT_ID_LINE_RE.test(result)) return result

  // 剥离「最终正文：」及其之后的整章正文
  const bodyIdx = result.search(/\r?\n最终正文[:：]/)
  const withoutBody = bodyIdx >= 0 ? result.slice(0, bodyIdx) : result

  // 将可能很长的「任务书：」「执行报告：」「计划履约度：」分段按上限截断
  const lines = withoutBody.split(/\r?\n/)
  const outLines: string[] = []
  let activeSection: { prefix: string; parts: string[] } | null = null

  const flushSection = () => {
    if (!activeSection) return
    const merged = activeSection.parts.join(" ").replace(/\s+/g, " ").trim()
    if (merged) {
      outLines.push(`${activeSection.prefix}${truncateReceiptField(merged, DRAFT_RECEIPT_SECTION_MAX_CHARS)}`)
    }
    activeSection = null
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const sectionMatch = /^(任务书[:：]|执行报告[:：]|计划履约度[:：])\s*(.*)$/.exec(line)
    if (sectionMatch) {
      flushSection()
      activeSection = { prefix: sectionMatch[1]!, parts: sectionMatch[2] ? [sectionMatch[2]] : [] }
      continue
    }
    if (
      line.startsWith("章节工作流完成") ||
      line.startsWith("已生成章节草稿") ||
      DRAFT_ID_LINE_RE.test(line) ||
      /^sha256[:：]/i.test(line) ||
      /^字数[:：]/.test(line) ||
      /^是否返修[:：]/.test(line) ||
      /^改稿轮次[:：]/.test(line) ||
      /^来源草稿[:：]/.test(line)
    ) {
      flushSection()
      outLines.push(line)
      continue
    }
    if (activeSection) {
      activeSection.parts.push(line)
    } else {
      outLines.push(truncateReceiptField(line, DRAFT_RECEIPT_SECTION_MAX_CHARS))
    }
  }
  flushSection()

  if (!outLines.some((l) => l.includes("draftId"))) {
    outLines.push(DRAFT_RECEIPT_HINT)
  }

  let receipt = outLines.join("\n")
  if (receipt.length > DRAFT_RECEIPT_MAX_CHARS || estimateTokens(receipt) > DRAFT_RECEIPT_MAX_TOKENS) {
    const mustKeep = outLines.filter(
      (l) =>
        l.startsWith("章节工作流完成") ||
        l.startsWith("已生成章节草稿") ||
        DRAFT_ID_LINE_RE.test(l) ||
        /^sha256[:：]/i.test(l) ||
        /^字数[:：]/.test(l) ||
        /^是否返修[:：]/.test(l) ||
        l === DRAFT_RECEIPT_HINT,
    )
    receipt = mustKeep.join("\n")
    while (receipt.length > 80 && estimateTokens(receipt) > DRAFT_RECEIPT_MAX_TOKENS) {
      receipt = `${receipt.slice(0, Math.floor(receipt.length * 0.85))}…`
    }
  }
  return receipt
}

export function formatToolResultForModel(
  toolName: string,
  result: string,
  limit = DEFAULT_TOOL_RESULT_CONTEXT_LIMIT,
): string {
  if (toolName === "run_chapter_workflow" && DRAFT_ID_LINE_RE.test(result)) {
    return buildDraftHandleReceipt(result)
  }
  if (toolName === "write_chapter" && DRAFT_ID_LINE_RE.test(result) && result.length > DRAFT_RECEIPT_MAX_CHARS) {
    return buildDraftHandleReceipt(result)
  }
  if (keepsFullToolResultForModel(toolName)) return result
  if (result.length <= limit) return result

  const safeLimit = Math.max(200, limit)
  const header = `工具 ${toolName} 返回内容较长，已压缩给模型使用。原始长度：${result.length} 字。`
  const bodyLimit = Math.max(120, safeLimit - header.length - 80)
  const headLength = Math.floor(bodyLimit * 0.6)
  const tailLength = Math.max(60, bodyLimit - headLength)
  const head = result.slice(0, headLength).trim()
  const tail = result.slice(-tailLength).trim()

  return [
    header,
    "",
    "## 开头片段",
    head,
    "",
    "## 结尾片段",
    tail,
  ].join("\n")
}
