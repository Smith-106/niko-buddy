// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 去 AI 味工作模式纯常量叶模块（零依赖）。
 *
 * 供前端展示层（如 preview-panel.tsx）与 novel/de-ai 领域共同引用，
 * 避免仅因读取 DEFAULT_DE_AI_MODE 常量而静态拉入整个 de-ai barrel 与词库。
 */
export type DeAiMode = "detect" | "rewrite" | "edit"

export const DEFAULT_DE_AI_MODE: DeAiMode = "rewrite"
