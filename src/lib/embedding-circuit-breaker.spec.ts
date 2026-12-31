// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { EmbeddingConfig } from "@/stores/wiki-store"

const fetchMock = vi.fn()
const invokeMock = vi.fn()
const fsState = {
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
}

vi.mock("@/lib/tauri-fetch", () => ({
  getHttpFetch: async () => fetchMock,
  isFetchNetworkError: (err: unknown) => err instanceof TypeError,
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}))

vi.mock("@/commands/fs", () => ({
  readFile: (...args: unknown[]) => fsState.readFile(...args),
  writeFileAtomic: (...args: unknown[]) => fsState.writeFileAtomic(...args),
  listDirectory: vi.fn(async () => []),
}))

import { embedPage, getLastEmbeddingError } from "./embedding"
import { checkEmbeddingCircuit, isEmbeddingCircuitOpen, resetEmbeddingCircuitBreaker } from "./embedding-circuit-breaker"

function makeEmbCfg(overrides: Partial<EmbeddingConfig> = {}): EmbeddingConfig {
  return {
    enabled: true,
    endpoint: "http://127.0.0.1:19999/v1/embeddings",
    apiKey: "sk-test",
    model: "bge-m3",
    maxChunkChars: 300,
    overlapChunkChars: 20,
    ...overrides,
  }
}

function okEmbeddingResponse(vec: number[] = [0.25, 0.75]): Response {
  return new Response(JSON.stringify({ data: [{ embedding: vec }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })
}

describe("Issue #215-5: Embedding 连续失败熔断与健康探测恢复", () => {
  beforeEach(() => {
    fetchMock.mockReset()
    invokeMock.mockReset()
    fsState.readFile.mockReset().mockRejectedValue(new Error("ENOENT"))
    fsState.writeFileAtomic.mockReset().mockResolvedValue(undefined)
    resetEmbeddingCircuitBreaker()
  })

  it("连续 3 次全页嵌入失败后熔断器跳闸：后续章节零 HTTP 请求并透出明确失败原因与 fts_only 降级", async () => {
    const cfg = makeEmbCfg()
    const baseNow = 1_700_000_000_000
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"))

    const errors: string[] = []
    for (let ch = 1; ch <= 3; ch++) {
      await embedPage(
        "/proj-cb",
        `chapter-00${ch}`,
        `第${ch}章`,
        `第${ch}章正文内容。`.repeat(10),
        cfg,
        (err) => errors.push(err instanceof Error ? err.message : String(err)),
        { nowMs: baseNow + ch * 1000 },
      )
    }

    expect(errors).toHaveLength(3)
    expect(errors[0]).toContain("Embedding failed for")
    expect(errors[0]).toContain("Reason:")
    expect(errors[0]).toContain("Network error reaching")
    expect(isEmbeddingCircuitOpen(cfg, baseNow + 4000)).toBe(true)

    // 第 4 章命中熔断器：零 HTTP 请求，立即降级并透出上次失败原因
    const callsBefore = fetchMock.mock.calls.length
    const trippedErrors: string[] = []
    await embedPage(
      "/proj-cb",
      "chapter-004",
      "第4章",
      "第4章正文内容。".repeat(10),
      cfg,
      (err) => trippedErrors.push(err instanceof Error ? err.message : String(err)),
      { nowMs: baseNow + 5000 },
    )
    expect(fetchMock.mock.calls.length).toBe(callsBefore)
    expect(trippedErrors).toHaveLength(1)
    expect(trippedErrors[0]).toContain("circuit breaker open")
    expect(trippedErrors[0]).toContain("fts_only")
    expect(trippedErrors[0]).toContain("Network error reaching")
    expect(getLastEmbeddingError()).toContain("circuit breaker open")
  })

  it("熔断冷却期满进入 half_open：先做单次健康探测，失败续熔断不打爆分块，成功则恢复并闭闸", async () => {
    const cfg = makeEmbCfg()
    const baseNow = 1_700_000_000_000
    fetchMock.mockResolvedValue(new Response("service down", { status: 502, statusText: "Bad Gateway" }))

    for (let ch = 1; ch <= 3; ch++) {
      await embedPage("/proj-probe", `ch-${ch}`, `T${ch}`, "正文片段。".repeat(15), cfg, vi.fn(), {
        nowMs: baseNow,
      })
    }
    expect(checkEmbeddingCircuit(cfg, baseNow + 1000).state).toBe("open")

    // 5 分钟冷却到期 -> half_open
    const afterCooldown = baseNow + 5 * 60 * 1000 + 1
    expect(checkEmbeddingCircuit(cfg, afterCooldown).state).toBe("half_open")

    // 1) 探测依然失败：仅发 1 次 healthcheck HTTP 请求即续熔断（10 分钟退避），不发正文多块请求
    fetchMock.mockClear()
    const probeFailErrors: string[] = []
    await embedPage(
      "/proj-probe",
      "ch-4",
      "T4",
      "很长的多块正文。".repeat(80),
      cfg,
      (err) => probeFailErrors.push(err instanceof Error ? err.message : String(err)),
      { nowMs: afterCooldown },
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(probeFailErrors[0]).toContain("health probe failed")
    expect(probeFailErrors[0]).toContain("502")
    expect(checkEmbeddingCircuit(cfg, afterCooldown + 1000).state).toBe("open")

    // 2) 10 分钟退避到期后探测恢复：闭闸并正常完成向量落盘
    const afterSecondCooldown = afterCooldown + 10 * 60 * 1000 + 1
    expect(checkEmbeddingCircuit(cfg, afterSecondCooldown).state).toBe("half_open")
    fetchMock.mockReset().mockImplementation(async () => okEmbeddingResponse([0.6, 0.8]))
    const recoverErrors: string[] = []
    await embedPage(
      "/proj-probe",
      "ch-5",
      "T5",
      "恢复后的正文。",
      cfg,
      (err) => recoverErrors.push(err instanceof Error ? err.message : String(err)),
      { nowMs: afterSecondCooldown },
    )
    expect(recoverErrors).toEqual([])
    expect(checkEmbeddingCircuit(cfg, afterSecondCooldown + 1000).state).toBe("closed")
    expect(invokeMock).toHaveBeenCalledWith(
      "vector_upsert_chunks",
      expect.objectContaining({ pageId: "ch-5" }),
    )
  })
})
