// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 极简零依赖文本裁剪原语。
 *
 * 从 character-aura-utils 抽离，供 novel/kernel 直接复用，避免入口热路径静态拉入 pinyin-pro。
 */
export function clipText(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, " ").trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, maxLength)}……`
}
