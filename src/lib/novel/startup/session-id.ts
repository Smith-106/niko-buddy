// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { pad } from "@/lib/utils"

/**
 * 零引擎依赖的纯会话 ID 生成器。
 * 供 startup / anti-ai-telemetry-wiring / novel-session-status 共享，避免轻量启动链路
 * 静态拉入重型引擎或 canon-dual-write 枢纽。
 */
export function createNovelSessionId(now: Date = new Date()): string {
  return `novel-${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
}
