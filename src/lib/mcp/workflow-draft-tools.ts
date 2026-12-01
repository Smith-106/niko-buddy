// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * workflow-draft-tools.ts — Phase 2 确定性工作流路由与草稿精准修订闭环（P2-B3）命名重导出门面。
 *
 * 保持非 `index` 具名导出契约（满足 `state-bridge.ts` 与 `main-control-mcp-tools.ts` 既有导入路径），
 * 底层按单一职责拆分为：
 * - `./workflow-draft-shared`（叶子共享原语）
 * - `./workflow-next-tool`（`workflow.next` 路由）
 * - `./draft-patch-tool`（`draft.patch` 派生修订）
 * - `./draft-record-review-tool`（`draft.record_review` 门控落盘）
 * - `./workflow-settle-arc-tool`（`workflow.settle_arc` 弧/卷结算）
 */

export {
  runWorkflowNext,
  type RecommendedMcpProfile,
  type WorkflowNextDeps,
  type WorkflowNextResult,
} from "./workflow-next-tool"
export {
  MAX_DRAFT_PATCH_EDITS,
  MAX_DRAFT_PATCH_NOTE_CHARS,
  MAX_DRAFT_PATCH_RESULT_CHARS,
  MAX_DRAFT_PATCH_TOTAL_EDIT_CHARS,
  runDraftPatch,
  type DraftPatchDeps,
  type DraftPatchEdit,
  type DraftPatchResult,
} from "./draft-patch-tool"
export {
  MAX_DRAFT_REVIEW_BLOCKING_ISSUE_CHARS,
  runDraftRecordReview,
  type BinaryReviewGateInput,
  type DraftRecordReviewDeps,
  type DraftRecordReviewResult,
  type DraftRecordReviewStatusJsonReason,
  type QualityReviewGateInput,
} from "./draft-record-review-tool"
export {
  runWorkflowSettleArc,
  type WorkflowSettleArcDeps,
  type WorkflowSettleArcResult,
} from "./workflow-settle-arc-tool"
