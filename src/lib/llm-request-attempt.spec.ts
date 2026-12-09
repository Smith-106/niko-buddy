// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import { readResponseErrorDetail, redactEndpointUrl } from "./llm-request-attempt"

describe("AUD-O05 error detail & endpoint redaction", () => {
  it("redacts secrets and truncates oversized HTTP error bodies", async () => {
    const longNoise = "x".repeat(2000)
    const resp = new Response(
      `Authorization: Bearer tok-secret-999 apiKey=sk-ant-abcdef1234567890 ${longNoise}`,
      { status: 401, statusText: "Unauthorized" },
    )
    const detail = await readResponseErrorDetail(resp)
    expect(detail).toContain("HTTP 401: Unauthorized")
    expect(detail).not.toContain("tok-secret-999")
    expect(detail).not.toContain("sk-ant-abcdef1234567890")
    expect(detail).toContain("…[truncated]")
    expect(detail.length).toBeLessThan(1120)
  })

  it("strips userinfo and query secrets from endpoint URLs", () => {
    expect(redactEndpointUrl("https://user:pass@generativelanguage.googleapis.com/v1beta/models?key=AIzaSecret1234567890"))
      .toBe("https://generativelanguage.googleapis.com/v1beta/models")
    expect(redactEndpointUrl("https://api.openai.com/v1/chat/completions"))
      .toBe("https://api.openai.com/v1/chat/completions")
  })
})
