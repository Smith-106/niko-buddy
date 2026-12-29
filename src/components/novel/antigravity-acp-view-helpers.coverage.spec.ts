// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { AcpPendingPermission, LocalMcpStaleReason } from "@/lib/antigravity-acp-client"
import {
  RAW_INPUT_PREVIEW_MAX_CHARS,
  extractPermissionRawInput,
  inferDraftChapterName,
  isValidLocalMcpStatus,
  redactBearerInPreview,
  resolveStaleReasonI18nKey,
  truncateSurrogateSafe,
} from "./antigravity-acp-view-helpers"

function makePerm(overrides: Partial<AcpPendingPermission> = {}): AcpPendingPermission {
  return {
    requestId: "req-1",
    sessionId: "sess-1",
    title: "Confirm tool",
    options: [],
    ...overrides,
  }
}

describe("antigravity-acp-view-helpers coverage", () => {
  it("truncateSurrogateSafe handles non-positive maxChars, lone high surrogates, and pairs", () => {
    expect(truncateSurrogateSafe("abc", 0)).toEqual({ text: "", truncated: true })
    expect(truncateSurrogateSafe("", 0)).toEqual({ text: "", truncated: false })
    expect(truncateSurrogateSafe("abc", -3)).toEqual({ text: "", truncated: true })
    expect(truncateSurrogateSafe("abc", 5)).toEqual({ text: "abc", truncated: false })

    // 合法代理对：不能从中间切开
    expect(truncateSurrogateSafe("a\ud83d\ude00b", 2)).toEqual({ text: "a", truncated: true })
    // 孤立高代理后跟普通字符：保留该高代理码元
    expect(truncateSurrogateSafe("a\ud800b", 2)).toEqual({ text: "a\ud800", truncated: true })
  })

  it("extractPermissionRawInput covers rawInputSummary, rawParams validation, fallback keys, truncation, and circular JSON", () => {
    expect(
      extractPermissionRawInput(
        makePerm({ rawInputSummary: "  Bearer secretToken12345  " }),
      ),
    ).toBe("Bearer [REDACTED]")

    expect(extractPermissionRawInput(makePerm({ rawParams: null }))).toBeNull()
    expect(extractPermissionRawInput(makePerm({ rawParams: "plain-string" }))).toBeNull()
    expect(extractPermissionRawInput(makePerm({ rawParams: ["arr"] }))).toBeNull()

    // toolCall.rawInput 优先（字符串分支 + 脱敏）
    expect(
      extractPermissionRawInput(
        makePerm({
          rawParams: { toolCall: { rawInput: "auth Bearer token_abcdef99" } },
        }),
      ),
    ).toBe("auth Bearer [REDACTED]")

    // toolCall 非对象 → 回退到 params.rawInput（对象 JSON 序列化分支）
    expect(
      extractPermissionRawInput(
        makePerm({
          rawParams: { toolCall: "invalid", rawInput: { key: "value" } },
        }),
      ),
    ).toBe(JSON.stringify({ key: "value" }, null, 2))

    // toolCall 为数组 → 回退到 params.input
    expect(
      extractPermissionRawInput(
        makePerm({
          rawParams: { toolCall: [1, 2], input: "from-input" },
        }),
      ),
    ).toBe("from-input")

    // 回退到 params.arguments
    expect(
      extractPermissionRawInput(
        makePerm({
          rawParams: { arguments: "from-arguments" },
        }),
      ),
    ).toBe("from-arguments")

    // 无任何候选键 → null
    expect(extractPermissionRawInput(makePerm({ rawParams: {} }))).toBeNull()

    // 空白字符串 → null
    expect(extractPermissionRawInput(makePerm({ rawParams: { rawInput: "   \t\n  " } }))).toBeNull()

    // 超长文本截断并追加省略号
    const longInput = "a".repeat(RAW_INPUT_PREVIEW_MAX_CHARS + 25)
    const preview = extractPermissionRawInput(makePerm({ rawParams: { rawInput: longInput } }))
    expect(preview).toBe(`${"a".repeat(RAW_INPUT_PREVIEW_MAX_CHARS)}…`)

    // 循环引用触发 JSON.stringify catch → null
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(extractPermissionRawInput(makePerm({ rawParams: { rawInput: circular } }))).toBeNull()
  })

  it("inferDraftChapterName covers default formatter, blank lines, and English chapter ordinals", () => {
    expect(inferDraftChapterName("普通段落内容", 7)).toBe("第7章")
    expect(inferDraftChapterName("\n   \n#   \nChapter 03: Storm", 9)).toBe("第3章")
    expect(inferDraftChapterName("Chapter 0", 5)).toBe("第5章")
    expect(inferDraftChapterName("Chapter 999999999999999999999", 6)).toBe("第6章")
    expect(inferDraftChapterName("# 第十二章 破局", 2, (c) => `Ch-${c}`)).toBe("Ch-12")
  })

  it("resolveStaleReasonI18nKey, isValidLocalMcpStatus, and redactBearerInPreview cover fallback and valid paths", () => {
    expect(resolveStaleReasonI18nKey("token_rotated")).toBe(
      "antigravityAcp.mcpStrip.staleReasons.token_rotated",
    )
    expect(resolveStaleReasonI18nKey(null)).toBe("antigravityAcp.mcpStrip.staleReasons.unknown")
    expect(resolveStaleReasonI18nKey(undefined)).toBe("antigravityAcp.mcpStrip.staleReasons.unknown")
    expect(
      resolveStaleReasonI18nKey("unrecognized_reason" as unknown as LocalMcpStaleReason),
    ).toBe("antigravityAcp.mcpStrip.staleReasons.unknown")

    expect(isValidLocalMcpStatus(null)).toBe(false)
    expect(isValidLocalMcpStatus([])).toBe(false)
    expect(isValidLocalMcpStatus({ running: true, tool_count: 10, scope: "project" })).toBe(true)
    expect(isValidLocalMcpStatus({ running: true, tool_count: 54, scope: "auto" })).toBe(true)
    expect(isValidLocalMcpStatus({ running: true, tool_count: 54, scope: "full" })).toBe(true)
    expect(isValidLocalMcpStatus({ running: true, tool_count: 54, scope: "admin" })).toBe(false)
    expect(redactBearerInPreview("Bearer short")).toBe("Bearer short")
  })
})
