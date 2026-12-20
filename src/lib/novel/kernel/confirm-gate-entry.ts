// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 确认门 UI 窄入口：仅重导出 GateHost / ConfirmGateDialog 所需的 gate-client 与 gate-classify 符号，
 * 避免壳层确认门组件经由 `@/lib/novel` 总 barrel 拉入重型小说引擎。
 */
export { GATE_TIMEOUT_MS } from "../confirm-gate/gate-classify"
export type { GateDecision, GateOutcome, LoopState, PendingGate } from "../confirm-gate/gate-classify"
export {
  classifyGate,
  confirmGate,
  fetchLoopState,
  isExpired,
  listPendingGates,
  rejectGate,
  remainingWindowMs,
  resumeAfterHalt,
} from "../confirm-gate/gate-client"
