import type { Tool } from "../types"
import { toErrorMessage } from "@/lib/utils"

export const MAX_DRAFT_REVISION_ROUNDS = 5

export interface LoadedChapterDraft {
  id: string
  chapterName: string
  content: string
  sha256: string
  revisionRound?: number
}

export interface SavedRevisedDraftReceipt {
  id: string
  chapterName: string
  sha256: string
  words: number
  revisionRound: number
}

export interface QualityToolDeps {
  /** 六维评分：返回维度 → 分数（0-10）。实现方自行决定走 LLM 还是本地启发式。 */
  scoreChapter: (content: string) => Promise<Record<string, number>>
  /** 定向重写：按 brief 只改未达标维度，返回重写后的正文（content 模式不落盘，draftId 模式派生新 pending 草稿）。 */
  reviseChapter: (content: string, brief: string) => Promise<string>
  /** K-04: 按草稿 ID 读盘并返回正文与 sha256，避免主控上下文搬运整章正文。 */
  loadDraft?: (draftId: string) => Promise<LoadedChapterDraft | null>
  /** K-04: 将改稿正文派生为新的 pending 草稿（Draft-first），仅返回紧凑回执。 */
  saveRevisedDraft?: (input: {
    parentDraftId: string
    chapterName: string
    content: string
    revisionRound: number
  }) => Promise<SavedRevisedDraftReceipt>
}

function shaMatchesExpected(actualSha256: string, expected: string): boolean {
  const normActual = actualSha256.trim().toLowerCase()
  const normExpected = expected.trim().toLowerCase()
  if (!normExpected) return true
  if (normActual === normExpected) return true
  return normExpected.length >= 8 && normActual.startsWith(normExpected)
}

/**
 * `score_chapter`：给一段正文打六维分。
 *
 * 只读工具（不写盘）。支持直接传 `content` 或按 `draftId`（+ 可选 `expectedSha256`）读盘，
 * 让主控 Agent 自己判断「该不该继续改」且无需把整章正文回灌主控上下文。
 */
export function createScoreChapterTool(deps: QualityToolDeps): Tool {
  const supportsDraftHandle = typeof deps.loadDraft === "function"
  return {
    name: "score_chapter",
    description: supportsDraftHandle
      ? "给章节正文打六维分（thrill/consistency/pacing/character/continuity/pull，0-10）。优先传 draftId（可选 expectedSha256）按引用读盘，也可直接传 content。返回各维分数与中位分。"
      : "给一段章节正文打六维分（thrill/consistency/pacing/character/continuity/pull，0-10）。参数 content 为正文全文。返回各维分数与中位分。",
    category: "read",
    permission: "auto",
    // 六维 = 每维一次两阶段真实评审，30s 默认超时远不够（实测会全部超时）。
    executeTimeoutMs: 600_000,
    parameters: {
      content: { type: "string", description: "待评分的正文全文（未传 draftId 时必填）", required: !supportsDraftHandle },
      draftId: { type: "string", description: "待评分的草稿 ID（推荐：免正文搬运）", required: false },
      expectedSha256: { type: "string", description: "可选：草稿内容 sha256 校验值（完整或前 16 位）", required: false },
    },
    execute: async (params) => {
      const draftId = typeof params.draftId === "string" ? params.draftId.trim() : ""
      const expectedSha256 = typeof params.expectedSha256 === "string" ? params.expectedSha256.trim() : ""
      let content = String(params.content ?? "")

      if (draftId) {
        if (!deps.loadDraft) {
          return "错误：当前上下文未启用按 draftId 读盘能力"
        }
        try {
          const loaded = await deps.loadDraft(draftId)
          if (!loaded) return `错误：找不到草稿 ${draftId}`
          if (expectedSha256 && !shaMatchesExpected(loaded.sha256, expectedSha256)) {
            return "错误：草稿已变更（expectedSha256 不匹配）"
          }
          content = loaded.content
        } catch (err) {
          return `错误：读取草稿失败 — ${toErrorMessage(err)}`
        }
      }

      if (!content.trim()) return "错误：content 为空"
      try {
        const dims = await deps.scoreChapter(content)
        const values = Object.values(dims).filter((v) => Number.isFinite(v))
        const sorted = [...values].sort((a, b) => a - b)
        const mid = Math.floor(sorted.length / 2)
        const median =
          sorted.length === 0
            ? 0
            : sorted.length % 2 === 0
              ? (sorted[mid - 1] + sorted[mid]) / 2
              : sorted[mid]
        return `${JSON.stringify({
          ...(draftId ? { draftId } : {}),
          dims,
          median: Math.round(median * 100) / 100,
        })}`
      } catch (err) {
        return `错误：评分失败 — ${toErrorMessage(err)}`
      }
    },
  }
}

/**
 * `revise_chapter`：按评分缺口定向重写。
 * - `draftId` 模式（推荐）：按草稿 ID 读盘，改写后派生新的 pending 草稿（Draft-first，≤5 轮熔断），仅返回紧凑回执，零正文回灌主控。
 * - `content` 模式（兼容旧调用）：直接返回重写后的文本（不落盘）。
 */
export function createReviseChapterTool(deps: QualityToolDeps): Tool {
  const supportsDraftHandle = typeof deps.loadDraft === "function" && typeof deps.saveRevisedDraft === "function"
  return {
    name: "revise_chapter",
    description: supportsDraftHandle
      ? "按未达标维度定向重写章节。优先传 draftId（可选 expectedSha256）+ brief，按引用读盘并派生新草稿仅返回草稿回执（最多 5 轮）；也可直接传 content + brief 返回文本。"
      : "按未达标维度定向重写正文，返回重写后的文本（不会写盘）。参数 content 为原文，brief 为重写指令（可用 score_chapter 的缺口信息自行撰写）。",
    category: "action",
    permission: "auto",
    // 正文重写是长时 LLM 调用，默认 30s 会误报超时。
    executeTimeoutMs: 300_000,
    parameters: {
      content: { type: "string", description: "待重写的正文全文（未传 draftId 时必填）", required: !supportsDraftHandle },
      draftId: { type: "string", description: "待重写的源草稿 ID（推荐：免正文搬运并派生新草稿）", required: false },
      expectedSha256: { type: "string", description: "可选：源草稿 sha256 校验值（完整或前 16 位）", required: false },
      brief: { type: "string", description: "定向重写指令：要改哪些维度、保留什么", required: true },
    },
    execute: async (params) => {
      const draftId = typeof params.draftId === "string" ? params.draftId.trim() : ""
      const expectedSha256 = typeof params.expectedSha256 === "string" ? params.expectedSha256.trim() : ""
      const brief = String(params.brief ?? "")
      if (draftId) {
        if (!brief.trim()) return "错误：brief 为空"
        if (!deps.loadDraft || !deps.saveRevisedDraft) {
          return "错误：当前上下文未启用按 draftId 派生草稿能力"
        }
        try {
          const loaded = await deps.loadDraft(draftId)
          if (!loaded) return `错误：找不到草稿 ${draftId}`
          if (expectedSha256 && !shaMatchesExpected(loaded.sha256, expectedSha256)) {
            return "错误：草稿已变更（expectedSha256 不匹配）"
          }
          const nextRound = (loaded.revisionRound ?? 0) + 1
          if (nextRound > MAX_DRAFT_REVISION_ROUNDS) {
            return `错误：改稿轮次已达上限（${MAX_DRAFT_REVISION_ROUNDS}）`
          }
          const revised = await deps.reviseChapter(loaded.content, brief)
          const saved = await deps.saveRevisedDraft({
            parentDraftId: loaded.id,
            chapterName: loaded.chapterName,
            content: revised,
            revisionRound: nextRound,
          })
          return [
            `已生成章节草稿「${saved.chapterName}」，等待确认保存。`,
            `草稿ID: ${saved.id}`,
            `sha256: ${saved.sha256.slice(0, 16)}`,
            `字数：${saved.words}字`,
            `改稿轮次：${saved.revisionRound}/${MAX_DRAFT_REVISION_ROUNDS}`,
            `来源草稿：${loaded.id}`,
          ].join("\n")
        } catch (err) {
          return `错误：重写失败 — ${toErrorMessage(err)}`
        }
      }

      const content = String(params.content ?? "")
      if (!content.trim()) return "错误：content 为空"
      if (!brief.trim()) return "错误：brief 为空"
      try {
        return await deps.reviseChapter(content, brief)
      } catch (err) {
        return `错误：重写失败 — ${toErrorMessage(err)}`
      }
    },
  }
}
