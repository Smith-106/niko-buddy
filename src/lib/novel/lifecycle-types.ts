export type DraftStatus = "draft" | "confirming" | "saving" | "saved" | "failed"

export type DraftGateStatus = "passed" | "unassessed" | "blocked" | "manual_review" | "partial"
export interface DraftAdoptionGate {
  status: DraftGateStatus
  bodySha256?: string
}

export interface ChapterDraft {
  id: string
  chapterName: string
  content: string
  createdAt: number
  status: DraftStatus
  sourceConversationId?: string
  sourceMessageId?: string
  errorMessage?: string
  /**
   * 修订链父草稿 ID（由 `draft.patch` 派生时写入；缺省 undefined 保持旧草稿零差异）。
   */
  parentDraftId?: string
  /**
   * 修订轮次（1 起正整数；与 HARD_FUSE_LIMIT 硬熔断对齐，缺省 undefined 视为 0 轮）。
   */
  revisionRound?: number
  /**
   * 草稿生成时对应正式章内容的 SHA-256 基底快照指纹（64 位小写 hex）。
   * 若存在则在采纳时校验正式章未被外部并发改写，避免陈旧草稿静默覆写。
   */
  baseSnapshotId?: string
  /**
   * 截断稿（含 transport 超时截断）：正文可用但不能当完整章。
   * 只影响呈现与提醒，不新增 DraftStatus 取值 —— 采纳与否仍由用户在确认块决定。
   */
  partial?: boolean
  /**
   * 确认态/落盘态锁定的目标正式章路径（用于崩溃重启后 `recoverInterruptedDrafts` 精确对账）。
   */
  targetPath?: string
  adoptionGate?: DraftAdoptionGate
}

export const DRAFTS_DIR = ".qm-drafts"
