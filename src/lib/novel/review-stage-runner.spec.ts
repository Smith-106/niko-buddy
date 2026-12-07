// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"

const mockState = vi.hoisted(() => ({
  parseJsonResponseWithGate: vi.fn(),
}))

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    parseJsonResponseWithGate: (...args: Parameters<typeof actual.parseJsonResponseWithGate>) =>
      mockState.parseJsonResponseWithGate(...args),
  }
})

import { SalvageGateError } from "@/lib/llm-client"
import { parseReviewChunkResult, ReviewParseError } from "./review-stage-runner"

describe("review-stage-runner parseReviewChunkResult", () => {
  beforeEach(() => {
    mockState.parseJsonResponseWithGate.mockReset()
  })

  it("wraps SalvageGateError into ReviewParseError", () => {
    mockState.parseJsonResponseWithGate.mockImplementation(() => {
      throw new SalvageGateError("salvage_failed_gate", "consistency", "salvage rejected", false)
    })
    expect(() => parseReviewChunkResult("[{}]", 0)).toThrow(ReviewParseError)
  })

  it("rethrows non-parse errors untouched", () => {
    mockState.parseJsonResponseWithGate.mockImplementation(() => {
      throw new Error("unexpected runtime error")
    })
    expect(() => parseReviewChunkResult("[{}]", 0)).toThrow("unexpected runtime error")
  })

  it("rejects non-array decoded payloads when not wrapped in an envelope", () => {
    mockState.parseJsonResponseWithGate.mockReturnValue({ value: { notArray: true } })
    expect(() => parseReviewChunkResult("[{}]", 0)).toThrow("returned a non-array JSON payload")
  })

  it("rejects envelope payloads whose issues field is not an array or items are non-objects", () => {
    mockState.parseJsonResponseWithGate.mockReturnValueOnce({ value: { issues: "not-array" } })
    expect(() => parseReviewChunkResult("{\"issues\":\"not-array\"}", 0)).toThrow(
      "did not return a JSON array or { issues } object",
    )

    mockState.parseJsonResponseWithGate.mockReturnValueOnce({ value: [null] })
    expect(() => parseReviewChunkResult("[null]", 1)).toThrow("returned a non-object finding")
  })
})
