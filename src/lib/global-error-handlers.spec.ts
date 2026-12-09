// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { clearRecentLogs, getRecentLogs } from "@/lib/utils"
import { installGlobalErrorHandlers } from "./global-error-handlers"

describe("installGlobalErrorHandlers (AUD-O09)", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    clearRecentLogs()
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
    clearRecentLogs()
  })

  it("records window error events via structured logger with secret redaction", () => {
    const dispose = installGlobalErrorHandlers(window)
    try {
      const evt = new ErrorEvent("error", {
        message: "Boom Bearer sk-secret-token-1234567890",
        filename: "app.js",
        lineno: 42,
        colno: 7,
        error: new TypeError("Boom Bearer sk-secret-token-1234567890"),
      })
      window.dispatchEvent(evt)

      const logs = getRecentLogs()
      expect(logs).toHaveLength(1)
      expect(logs[0]?.level).toBe("error")
      expect(logs[0]?.scope).toBe("global.error")
      expect(logs[0]?.message).not.toContain("sk-secret-token-1234567890")
      expect(logs[0]?.context).toMatchObject({
        filename: "app.js",
        lineno: 42,
        colno: 7,
        name: "TypeError",
      })
    } finally {
      dispose()
    }
  })

  it("records unhandledrejection events and stops after dispose", () => {
    const dispose = installGlobalErrorHandlers(window)
    const rejectionEvent = Object.assign(new Event("unhandledrejection"), {
      reason: new Error("async failure"),
      promise: Promise.resolve(),
    }) as PromiseRejectionEvent

    window.dispatchEvent(rejectionEvent)
    expect(getRecentLogs()).toHaveLength(1)
    expect(getRecentLogs()[0]?.scope).toBe("global.unhandledrejection")
    expect(getRecentLogs()[0]?.message).toContain("async failure")

    dispose()
    dispose() // idempotent
    window.dispatchEvent(rejectionEvent)
    expect(getRecentLogs()).toHaveLength(1)
  })
})
