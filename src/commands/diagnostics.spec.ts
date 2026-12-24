// SPDX-License-Identifier: GPL-3.0-only

import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  invokeTyped: vi.fn(),
}))

vi.mock("@/lib/tauri-ipc-contracts.generated", () => ({
  invokeTyped: mocks.invokeTyped,
}))

import {
  getRecentDiagnosticLogs,
  type RecentDiagnosticLogsResponse,
} from "./diagnostics"

const sampleResponse: RecentDiagnosticLogsResponse = {
  appVersion: "2.51.0",
  os: "windows",
  arch: "x86_64",
  recentPanics: ["[panic_hook] panic at src/main.rs:12:5: sample"],
  logLines: ["INFO app started"],
}

describe("diagnostics commands", () => {
  beforeEach(() => {
    mocks.invokeTyped.mockReset()
  })

  it("invokes get_recent_diagnostic_logs with empty args when maxLines is omitted", async () => {
    mocks.invokeTyped.mockResolvedValueOnce(sampleResponse)
    const result = await getRecentDiagnosticLogs()
    expect(mocks.invokeTyped).toHaveBeenCalledWith("get_recent_diagnostic_logs", {})
    expect(result).toEqual(sampleResponse)
  })

  it("invokes get_recent_diagnostic_logs with camelCase maxLines when provided", async () => {
    mocks.invokeTyped.mockResolvedValueOnce(sampleResponse)
    const result = await getRecentDiagnosticLogs(80)
    expect(mocks.invokeTyped).toHaveBeenCalledWith("get_recent_diagnostic_logs", { maxLines: 80 })
    expect(result).toEqual(sampleResponse)
  })
})
