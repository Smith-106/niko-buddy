// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

const DEFAULT_BREAKPOINT_FAILURE_THRESHOLD = 3

export interface BreakpointFailureOutcome {
  trippedNow: boolean
  shouldNotify: boolean
  consecutiveFailures: number
  lastError: string
}

/**
 * 连续断点落盘失败熔断器：
 * 当磁盘满/只读/权限异常导致断点连续写入失败达到阈值时自动熔断并触发一次性降级告警，
 * 避免每轮工具循环反复刷写失败与日志风暴；清理或成功后自动复位。
 */
export class BreakpointCircuitBreaker {
  private consecutiveFailures = 0
  private tripped = false
  private notifiedDegraded = false
  private readonly threshold: number

  constructor(threshold = DEFAULT_BREAKPOINT_FAILURE_THRESHOLD) {
    this.threshold = Math.max(1, Math.floor(threshold))
  }

  isTripped(): boolean {
    return this.tripped
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0
  }

  recordFailure(errorMessage: string): BreakpointFailureOutcome {
    this.consecutiveFailures += 1
    if (!this.tripped && this.consecutiveFailures >= this.threshold) {
      this.tripped = true
      const shouldNotify = !this.notifiedDegraded
      this.notifiedDegraded = true
      return {
        trippedNow: true,
        shouldNotify,
        consecutiveFailures: this.consecutiveFailures,
        lastError: errorMessage,
      }
    }
    return {
      trippedNow: false,
      shouldNotify: false,
      consecutiveFailures: this.consecutiveFailures,
      lastError: errorMessage,
    }
  }

  reset(): void {
    this.consecutiveFailures = 0
    this.tripped = false
    this.notifiedDegraded = false
  }
}

/**
 * 对单轮工具调用按非空 `id` 去重（保留首次出现顺序，防御上游重复 finish/重复 tool_call_id）。
 */
export function dedupeRoundToolCalls<T extends { id?: string }>(
  toolCalls: readonly T[],
): { unique: T[]; droppedIds: string[] } {
  const seenIds = new Set<string>()
  const unique: T[] = []
  const droppedIds: string[] = []
  for (const tc of toolCalls) {
    const id = typeof tc.id === "string" ? tc.id.trim() : ""
    if (id) {
      if (seenIds.has(id)) {
        droppedIds.push(id)
        continue
      }
      seenIds.add(id)
    }
    unique.push(tc)
  }
  return { unique, droppedIds }
}
