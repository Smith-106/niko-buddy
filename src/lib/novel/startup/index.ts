// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/startup 轻量启动编排子入口（显式具名导出，禁止通配符重导出）。
 *
 * 专供组合根（composition-root.ts）按需动态导入，避免拉入顶层 novel barrel 或膨胀 novel-deferred 白名单。
 */

export { createNovelSessionId } from "./session-id"
export { shutdownAntiAiTelemetrySink } from "../de-ai/anti-ai-telemetry-sink"
export { applyAntiAiTelemetryConsentOnProjectOpen } from "../de-ai/anti-ai-telemetry-wiring"
export { loadNovelSessionStatus, markSessionInterrupted } from "../novel-session-status"
export { loadTaskSummaries, attachTaskPersistence } from "../book-analysis/task-persistence"
