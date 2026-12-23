// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import {
  formatDiagnosticAcpEvent,
  isPermissionTimeoutResolved,
} from "./antigravity-acp-extension-events"

describe("antigravity-acp-extension-events (W0-6)", () => {
  it("格式化 stderr / protocol_warning 与 session/* 扩展通知并排除非法方法名", () => {
    expect(formatDiagnosticAcpEvent({ kind: "stderr", message: "   \r\n" })).toBeNull()
    expect(formatDiagnosticAcpEvent({ kind: "stderr", message: "warn line\n", slot: "writer" })).toEqual({
      line: "warn line",
      hintSlot: "writer",
      sessionId: null,
      isExtension: false,
    })
    expect(
      formatDiagnosticAcpEvent({
        kind: "protocol_warning",
        code: "line_overflow",
        message: "oversized",
        bytes: 120,
        limitBytes: 64,
        preview: "head",
      }),
    ).toEqual({
      line: "[protocol_warning:line_overflow] oversized (120/64 bytes) | preview: head",
      hintSlot: null,
      sessionId: null,
      isExtension: false,
    })
    expect(
      formatDiagnosticAcpEvent({
        kind: "protocol_warning",
        code: "line_overflow",
        message: "oversized",
        bytes: 120,
        limitBytes: 64,
        preview: "",
      })?.line,
    ).toBe("[protocol_warning:line_overflow] oversized (120/64 bytes)")

    expect(
      formatDiagnosticAcpEvent({ kind: "extension_notification", method: "session/update", params: {} }),
    ).toBeNull()
    expect(
      formatDiagnosticAcpEvent({ kind: "extension_notification", method: "notifications/ping", params: {} }),
    ).toBeNull()
    expect(
      formatDiagnosticAcpEvent({ kind: "extension_notification", method: "session/", params: {} }),
    ).toBeNull()
    expect(
      formatDiagnosticAcpEvent({ kind: "extension_notification", method: "   ", params: {} }),
    ).toBeNull()

    const formatted = formatDiagnosticAcpEvent({
      kind: "extension_notification",
      method: "session/progress",
      params: { sessionId: " sid-1 ", message: "  正在检索章节  " },
      slot: "reviewer",
    })
    expect(formatted).toEqual({
      line: "[extension:session/progress] 正在检索章节",
      hintSlot: "reviewer",
      sessionId: "sid-1",
      isExtension: true,
    })
  })

  it("支持数字/布尔摘要、长文本截断、JSON 兜底及非对象 params", () => {
    const numeric = formatDiagnosticAcpEvent({
      kind: "extension_notification",
      method: "session/step",
      params: { step: 3 },
    })
    expect(numeric?.line).toBe("[extension:session/step] step=3")

    const longDetail = formatDiagnosticAcpEvent({
      kind: "extension_notification",
      method: "session/status",
      params: { detail: "a".repeat(300) },
    })
    expect(longDetail?.line).toContain("…")

    const fallbackJson = formatDiagnosticAcpEvent({
      kind: "extension_notification",
      method: "session/custom",
      params: { sessionId: "s1", foo: "bar" },
    })
    expect(fallbackJson?.line).toBe('[extension:session/custom] {"foo":"bar"}')

    const emptySummary = formatDiagnosticAcpEvent({
      kind: "extension_notification",
      method: "session/ping",
      params: "not-an-object" as unknown as Record<string, unknown>,
    })
    expect(emptySummary?.line).toBe("[extension:session/ping]")

    const circular: Record<string, unknown> = {}
    circular.self = circular
    const unserializable = formatDiagnosticAcpEvent({
      kind: "extension_notification",
      method: "session/circular",
      params: circular,
    })
    expect(unserializable?.line).toBe("[extension:session/circular]")
  })

  it("识别 Fail-Closed 权限超时解决事件", () => {
    expect(
      isPermissionTimeoutResolved({
        kind: "permission_resolved",
        timedOut: true,
      }),
    ).toBe(true)
    expect(
      isPermissionTimeoutResolved({
        kind: "permission_resolved",
        reason: "permission_timeout",
      }),
    ).toBe(true)
    expect(
      isPermissionTimeoutResolved({
        kind: "permission_resolved",
        timedOut: false,
        reason: null,
      }),
    ).toBe(false)
    expect(
      isPermissionTimeoutResolved({
        kind: "stderr",
        timedOut: true,
      }),
    ).toBe(false)
  })
})
