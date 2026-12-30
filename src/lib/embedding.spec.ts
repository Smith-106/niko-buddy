import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { EmbeddingConfig } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"

const fsState = vi.hoisted(() => ({
  readFile: vi.fn(),
  listDirectory: vi.fn(),
  writeFileAtomic: vi.fn(),
}))
const invokeMock = vi.hoisted(() => vi.fn())
const fetchMock = vi.hoisted(() => vi.fn())

vi.mock("@/commands/fs", () => fsState)
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }))
vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
      getHttpFetch: async () => fetchMock,
      isFetchNetworkError: (err: unknown) =>
        err instanceof Error && /network|failed to fetch|load failed/i.test(err.message),
    
  }
})

import {
  dropLegacyVectorTable,
  embedAllPages,
  embedPage,
  fetchEmbedding,
  getEmbeddingAdapter,
  getEmbeddingCount,
  getLastEmbeddingError,
  getLastReconcileOutcome,
  indexCommunitySummary,
  legacyVectorRowCount,
  listExpectedVectorPageIds,
  looksLikeOversizeError,
  reconcileStartupVectorsOnOpen,
  removePageEmbedding,
  searchByEmbedding,
  triggerIdleCompaction,
} from "./embedding"
import { ChunkFingerprintIndex, chunkFingerprint } from "@/lib/chunk-fingerprint"
import {
  registerCloudAiConsentPromptHandler,
  revokeCloudAiConsent,
} from "@/lib/privacy-consent"
import { chunkMarkdown } from "@/lib/text-chunker"
import { chunkTextsViaSimdOrJs } from "@/lib/embedding-simd-bridge"
import { useWikiStore } from "@/stores/wiki-store"

function cfg(overrides: Partial<EmbeddingConfig> = {}): EmbeddingConfig {
  return {
    enabled: true,
    endpoint: "http://127.0.0.1:1234/v1/embeddings",
    apiKey: "sk-test",
    model: "text-embedding-model",
    ...overrides,
  }
}

function okJsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })
}

function wikiTree(projectPath: string): FileNode[] {
  return [
    {
      name: "entities",
      path: `${projectPath}/wiki/entities`,
      is_dir: true,
      children: [
        { name: "alpha.md", path: `${projectPath}/wiki/entities/alpha.md`, is_dir: false },
        { name: "beta.md", path: `${projectPath}/wiki/entities/beta.md`, is_dir: false },
      ],
    },
    { name: "empty-dir", path: `${projectPath}/wiki/empty-dir`, is_dir: true },
    { name: "index.md", path: `${projectPath}/wiki/index.md`, is_dir: false },
    { name: "log.md", path: `${projectPath}/wiki/log.md`, is_dir: false },
  ]
}

beforeEach(() => {
  fetchMock.mockReset()
  invokeMock.mockReset()
  fsState.readFile.mockReset()
  fsState.listDirectory.mockReset()
  fsState.writeFileAtomic.mockReset()
})

afterEach(() => {
  vi.mocked(fetchMock).mockReset()
})

// ── looksLikeOversizeError ────────────────────────────────────────────────────

describe("looksLikeOversizeError", () => {
  it("flags 413 always", () => {
    expect(looksLikeOversizeError(413, "")).toBe(true)
  })

  it("flags known message patterns", () => {
    expect(looksLikeOversizeError(400, "input is too long")).toBe(true)
    expect(looksLikeOversizeError(400, "maximum context length exceeded")).toBe(true)
    expect(looksLikeOversizeError(400, "max_tokens exceeded")).toBe(true)
    expect(looksLikeOversizeError(400, "max tokens")).toBe(true)
    expect(looksLikeOversizeError(400, "context length")).toBe(true)
    expect(looksLikeOversizeError(400, "token limit")).toBe(true)
    expect(looksLikeOversizeError(400, "value exceeds limits")).toBe(true)
    expect(looksLikeOversizeError(400, "input length")).toBe(true)
  })

  it("does not flag unrelated errors", () => {
    expect(looksLikeOversizeError(401, "invalid api key")).toBe(false)
    expect(looksLikeOversizeError(500, "internal server error")).toBe(false)
  })
})

// ── fetchEmbedding: OpenAI-compatible default path ────────────────────────────

describe("fetchEmbedding — default (OpenAI-compatible) endpoint", () => {
  it("returns null when no endpoint is configured", async () => {
    expect(await fetchEmbedding("hello", cfg({ endpoint: "" }))).toBeNull()
  })

  it("POSTs {model, input} with Bearer auth and returns data[0].embedding", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [0.1, 0.2, 0.3] }] }))
    const vec = await fetchEmbedding("hello", cfg())
    expect(vec).toEqual([0.1, 0.2, 0.3])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("http://127.0.0.1:1234/v1/embeddings")
    expect(init.headers.Authorization).toBe("Bearer sk-test")
    expect(JSON.parse(init.body)).toEqual({ model: "text-embedding-model", input: "hello" })
    expect(getLastEmbeddingError()).toBeNull()
  })

  it("auto-suffixes a bare OpenAI-style base with /embeddings", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [0.5] }] }))
    const vec = await fetchEmbedding("hello", cfg({ endpoint: "https://api.siliconflow.cn/v1" }))
    expect(vec).toEqual([0.5])
    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe("https://api.siliconflow.cn/v1/embeddings")
  })

  it("keeps an explicit /embeddings URL unchanged", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [0.5] }] }))
    await fetchEmbedding("hello", cfg({ endpoint: "https://x.com/v1/embeddings/" }))
    expect(fetchMock.mock.calls[0][0]).toBe("https://x.com/v1/embeddings")
  })

  it("accepts a non-finite-free numeric array", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [0] }] }))
    expect(await fetchEmbedding("x", cfg())).toEqual([0])
  })

  it("rejects a malformed embedding shape", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: "nope" }] }))
    expect(await fetchEmbedding("x", cfg())).toBeNull()
    expect(getLastEmbeddingError()).toContain("Embedding response missing data[0].embedding")
  })

  it("rejects a response with an empty embedding array", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [] }] }))
    expect(await fetchEmbedding("x", cfg())).toBeNull()
  })

  it("rejects a response with an empty data array", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [] }))
    expect(await fetchEmbedding("x", cfg())).toBeNull()
    expect(getLastEmbeddingError()).toContain("missing data[0].embedding")
  })

  it("rejects embeddings containing non-finite numbers", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [1, Number.NaN] }] }))
    expect(await fetchEmbedding("x", cfg())).toBeNull()
  })

  it("auto-halves text on oversize errors and succeeds on a smaller attempt", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("input is too long", { status: 400 }))
      .mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [7] }] }))
    const long = "a".repeat(200)
    const vec = await fetchEmbedding(long, cfg())
    expect(vec).toEqual([7])
    const bodies = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).input)
    expect(bodies[1].length).toBe(100)
  })

  it("gives up halving when the text hits the 64-char floor", async () => {
    fetchMock.mockResolvedValue(new Response("context length exceeded", { status: 400 }))
    const short = "a".repeat(64)
    expect(await fetchEmbedding(short, cfg(), 2)).toBeNull()
    expect(getLastEmbeddingError()).toContain("Endpoint rejected input even at")
  })

  it("falls through to the exhausted-retries tail when maxRetries is negative", async () => {
    // while (attempts <= maxRetries) is false from the start → the loop body
    // never runs and the final exhausted-retries branch reports the original
    // size. Defensive edge case for a caller passing a bogus retry budget.
    expect(await fetchEmbedding("hello", cfg(), -1)).toBeNull()
    expect(getLastEmbeddingError()).toContain("rejected every size down to 5 chars")
  })

  it("exhausts the retry budget and reports the smallest failing size", async () => {
    fetchMock.mockImplementation(async () => new Response("too long", { status: 400 }))
    // maxRetries=1: attempt 1 (300 chars) halves to 150; attempt 2 has no
    // retry budget left → "Endpoint rejected input even at 150 chars".
    expect(await fetchEmbedding("a".repeat(300), cfg(), 1)).toBeNull()
    expect(getLastEmbeddingError()).toContain("Endpoint rejected input even at 150 chars")
  })

  it("reports a definitive non-oversize HTTP failure", async () => {
    fetchMock.mockResolvedValueOnce(new Response("bad key", { status: 401, statusText: "Unauthorized" }))
    expect(await fetchEmbedding("x", cfg())).toBeNull()
    expect(getLastEmbeddingError()).toContain("API 401 Unauthorized")
    expect(getLastEmbeddingError()).toContain("http://127.0.0.1:1234/v1/embeddings")
  })

  it("surfaces network errors distinctly", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    expect(await fetchEmbedding("x", cfg())).toBeNull()
    expect(getLastEmbeddingError()).toContain("Network error reaching")
  })

  it("surfaces non-network thrown errors with their message", async () => {
    fetchMock.mockRejectedValueOnce(new Error("boom"))
    expect(await fetchEmbedding("x", cfg())).toBeNull()
    expect(getLastEmbeddingError()).toBe("boom")
  })

  it("stringifies non-Error thrown values", async () => {
    fetchMock.mockRejectedValueOnce("plain string failure")
    expect(await fetchEmbedding("x", cfg())).toBeNull()
    expect(getLastEmbeddingError()).toBe("plain string failure")
  })

  it("does not attach auth headers when no api key is set", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [1] }] }))
    await fetchEmbedding("x", cfg({ apiKey: "" }))
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined()
  })
})

// ── fetchEmbedding: Google native endpoint ────────────────────────────────────

describe("fetchEmbedding — Google native endpoint", () => {
  const googleCfg = (endpoint: string) =>
    cfg({ endpoint, apiKey: "gkey", model: "models/text-embedding-004", outputDimensionality: 256 })

  it("uses x-goog-api-key header and reads embedding.values", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ embedding: { values: [0.5] } }))
    const vec = await fetchEmbedding("hi", googleCfg("https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent"))
    expect(vec).toEqual([0.5])
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toContain(":embedContent")
    expect(init.headers["x-goog-api-key"]).toBe("gkey")
    const body = JSON.parse(init.body)
    expect(body.content.parts[0].text).toBe("hi")
    expect(body.output_dimensionality).toBe(256)
  })

  it("rewrites a batchEmbedContents endpoint to embedContent", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ embedding: { values: [1] } }))
    await fetchEmbedding("hi", googleCfg("https://generativelanguage.googleapis.com/v1beta/models/x:batchEmbedContents"))
    expect(fetchMock.mock.calls[0][0]).toContain(":embedContent")
  })

  it("appends :embedContent to a /models/<id> endpoint", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ embedding: { values: [1] } }))
    await fetchEmbedding("hi", googleCfg("https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004"))
    expect(fetchMock.mock.calls[0][0]).toBe("https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent")
  })

  it("builds the full /models path when the endpoint is a bare host", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ embedding: { values: [1] } }))
    // bare model name (no models/ prefix) → prefixed by googleModelPath
    await fetchEmbedding("hi", { ...googleCfg("https://generativelanguage.googleapis.com/v1beta"), model: "text-embedding-004" })
    expect(fetchMock.mock.calls[0][0]).toContain("/models/text-embedding-004:embedContent")
  })

  it("strips a ?key= query from the endpoint before use", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ embedding: { values: [1] } }))
    await fetchEmbedding("hi", googleCfg("https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent?key=SECRET"))
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).not.toContain("SECRET")
    expect(url).not.toContain("?")
  })

  it("falls back to regex stripping when the endpoint is not a valid URL", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ embedding: { values: [1] } }))
    await fetchEmbedding("hi", googleCfg("http://localhost:port with spaces/models/x:embedContent?key=SECRET"))
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).not.toContain("SECRET")
  })

  it("strips a non-leading &key= query param in the regex fallback", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ embedding: { values: [1] } }))
    await fetchEmbedding("hi", googleCfg("http://localhost:port with spaces/models/x:embedContent?a=1&key=SECRET"))
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).not.toContain("SECRET")
    expect(url).toContain("a=1")
  })

  it("skips output_dimensionality when invalid", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ embedding: { values: [1] } }))
    const noDim = { ...googleCfg("https://generativelanguage.googleapis.com/v1beta/models/x:embedContent"), outputDimensionality: undefined }
    await fetchEmbedding("hi", noDim)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).output_dimensionality).toBeUndefined()
  })

  it("reports a missing embedding.values shape", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ embedding: { values: "bad" } }))
    expect(await fetchEmbedding("hi", googleCfg("https://generativelanguage.googleapis.com/v1beta/models/x:embedContent"))).toBeNull()
    expect(getLastEmbeddingError()).toContain("embedding.values")
  })

  it("handles a completely empty google embedding payload", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ embedding: {} }))
    expect(await fetchEmbedding("hi", googleCfg("https://generativelanguage.googleapis.com/v1beta/models/x:embedContent"))).toBeNull()
    expect(getLastEmbeddingError()).toContain("missing embedding.values")
  })
})

// ── fetchEmbedding: DashScope endpoint ────────────────────────────────────────

describe("fetchEmbedding — DashScope endpoint", () => {
  const dashScopeCfg = () =>
    cfg({ endpoint: "https://dashscope.aliyuncs.com/api/v1/services/embeddings/text-embedding/text-embedding", apiKey: "ds-key", model: "text-embedding-v4" })

  it("sends the DashScope body shape and reads output.embeddings[0].embedding", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ output: { embeddings: [{ embedding: [3, 4] }] } }))
    const vec = await fetchEmbedding("你好", dashScopeCfg())
    expect(vec).toEqual([3, 4])
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toContain("dashscope.aliyuncs.com")
    expect(init.headers.Authorization).toBe("Bearer ds-key")
    const body = JSON.parse(init.body)
    expect(body.input).toEqual({ texts: ["你好"] })
    expect(body.model.trim()).toBe("text-embedding-v4")
  })

  it("reports a missing DashScope shape", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ output: {} }))
    expect(await fetchEmbedding("hi", dashScopeCfg())).toBeNull()
    expect(getLastEmbeddingError()).toContain("output.embeddings[0].embedding")
  })
})

// ── embedPage ─────────────────────────────────────────────────────────────────

describe("embedPage", () => {
  it("returns early when disabled or model missing", async () => {
    await embedPage("/P", "page", "Title", "content", cfg({ enabled: false }))
    await embedPage("/P", "page", "Title", "content", cfg({ model: "" }))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("returns early when the page chunks to nothing", async () => {
    await embedPage("/P", "page", "Title", "", cfg())
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("embeds every chunk and upserts rows into LanceDB", async () => {
    fetchMock.mockImplementation(async () => okJsonResponse({ data: [{ embedding: [1, 2] }] }))
    const content = "---\ntitle: Alpha Page\n---\n\n# Alpha Page\n\n" + "body text ".repeat(200)
    await embedPage("/P", "alpha", "Alpha Page", content, cfg({ maxChunkChars: 300, overlapChunkChars: 50 }))
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
    const upsert = invokeMock.mock.calls.find((c) => c[0] === "vector_upsert_chunks")
    expect(upsert).toBeTruthy()
    const [, args] = upsert!
    expect(args.projectPath).toBe("/P")
    expect(args.pageId).toBe("alpha")
    expect(args.chunks.length).toBeGreaterThan(1)
    for (const row of args.chunks) {
      expect(row.chunk_index).toBeTypeOf("number")
      expect(typeof row.embedding[0]).toBe("number")
    }
  })

  it("skips failed chunks and logs when nothing was indexed", async () => {
    fetchMock.mockResolvedValue(new Response("no", { status: 500 }))
    const onFailure = vi.fn()
    const content = "---\ntitle: T\n---\n\n# T\n\n" + "body text ".repeat(200)
    await embedPage("/P", "alpha", "T", content, cfg({ maxChunkChars: 300 }), onFailure)
    // 全部失败且无任何覆盖 → 一次失败回调。
    expect(onFailure).toHaveBeenCalledTimes(1)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it.each([0, 1])("does not report a failed duplicate at index %i when its fingerprint is covered", async failedIndex => {
    const repeated = "Identical passage. ".repeat(20).trim()
    // 两个同文 chunk（同标题同正文 → 同指纹）：一个失败请求被成功行覆盖。
    const content = `## First\n\n${repeated}\n\n## First\n\n${repeated}\n`
    const onFailure = vi.fn()
    let i = 0
    fetchMock.mockImplementation(async () =>
      i++ === failedIndex
        ? new Response("unavailable", { status: 503 })
        : okJsonResponse({ data: [{ embedding: [1, 2] }] }),
    )
    await embedPage("/P", "alpha", "Alpha", content, cfg(), onFailure)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // 同文指纹已被成功行覆盖 → 失败请求计 deduped，不上报。
    expect(onFailure).not.toHaveBeenCalled()
    const upsert = invokeMock.mock.calls.find((c) => c[0] === "vector_upsert_chunks")
    expect(upsert?.[1].chunks).toHaveLength(1)
    expect(upsert?.[1].chunks[0]).toEqual(
      expect.objectContaining({ chunk_index: 1 - failedIndex }),
    )
    expect(String(upsert?.[1].chunks[0].chunk_text)).toContain(repeated)
  })

  it("handles empty title and headingless content gracefully", async () => {
    fetchMock.mockResolvedValue(okJsonResponse({ data: [{ embedding: [1] }] }))
    await embedPage("/P", "alpha", "", "plain content without frontmatter or headings ".repeat(10), cfg())
    expect(fetchMock).toHaveBeenCalled()
  })
})

// ── embedAllPages ─────────────────────────────────────────────────────────────

describe("embedAllPages", () => {
  it("returns 0 when disabled or model missing", async () => {
    expect(await embedAllPages("/P", cfg({ enabled: false }))).toBe(0)
    expect(await embedAllPages("/P", cfg({ model: "" }))).toBe(0)
  })

  it("returns 0 when the wiki listing fails", async () => {
    fsState.listDirectory.mockRejectedValueOnce(new Error("ENOENT"))
    expect(await embedAllPages("/P", cfg())).toBe(0)
  })

  it("walks the tree, skips structural pages, and reports progress", async () => {
    fsState.listDirectory.mockResolvedValue(wikiTree("/P"))
    fsState.readFile.mockImplementation(async (path: string) =>
      String(path).endsWith("alpha.md")
        ? "---\ntitle: Alpha\n---\n\n# Alpha\n\ncontent ".repeat(50)
        : "---\ntitle: Beta\n---\n\n# Beta\n\ncontent ".repeat(50),
    )
    fetchMock.mockImplementation(async () => okJsonResponse({ data: [{ embedding: [1] }] }))
    const progress: Array<[number, number]> = []
    const done = await embedAllPages("/P", cfg(), (d, t) => progress.push([d, t]))
    expect(done).toBe(2)
    expect(progress).toEqual([[1, 2], [2, 2]])
    // structural pages never embedded
    const upserts = invokeMock.mock.calls.filter((c) => c[0] === "vector_upsert_chunks")
    expect(upserts).toHaveLength(2)
    expect(upserts.map((c) => c[1].pageId)).toEqual(["alpha", "beta"])
  })

  it("skips individual files that fail to read", async () => {
    fsState.listDirectory.mockResolvedValue(wikiTree("/P"))
    fsState.readFile.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce("content ".repeat(30))
    fetchMock.mockResolvedValue(okJsonResponse({ data: [{ embedding: [1] }] }))
    const done = await embedAllPages("/P", cfg())
    expect(done).toBe(2)
  })

  it("uses the file id as title when no frontmatter title exists", async () => {
    fsState.listDirectory.mockResolvedValue(wikiTree("/P"))
    fsState.readFile.mockImplementation(async (path: string) => `no frontmatter here for ${path} `.repeat(20))
    fetchMock.mockImplementation(async () => okJsonResponse({ data: [{ embedding: [1] }] }))
    await embedAllPages("/P", cfg())
    // both files still embedded (title fell back to id)
    expect(invokeMock.mock.calls.filter((c) => c[0] === "vector_upsert_chunks")).toHaveLength(2)
  })

  it("配置在批次进行中被关闭 → collectPageChunkRows 早退返回全零行集", async () => {
    // embedAllPages 入口只查一次 cfg；若运行途中（读文件时）embedding 被用户关掉，
    // collectPageChunkRows 自己的 !cfg.enabled 守卫必须拦住该页：不嵌入、不产出行。
    let enabled = true
    const dynamic = {
      endpoint: "http://127.0.0.1:1234/v1/embeddings",
      apiKey: "sk-test",
      model: "text-embedding-model",
      get enabled() { return enabled },
    } as unknown as EmbeddingConfig
    fsState.listDirectory.mockResolvedValue([
      { name: "alpha.md", path: "/P/wiki/alpha.md", is_dir: false },
    ])
    fsState.readFile.mockImplementation(async () => {
      enabled = false
      return "# Alpha\n\nbody text"
    })
    fetchMock.mockImplementation(async () => okJsonResponse({ data: [{ embedding: [1] }] }))
    invokeMock.mockResolvedValue({})
    const done = await embedAllPages("/P", dynamic)
    expect(done).toBe(1)
    // 可观察行为：没有任何 embedding 请求，且对账清单为空（chunksTotal=0 的行集不贡献 expected）
    expect(fetchMock).not.toHaveBeenCalled()
    const reconcile = invokeMock.mock.calls.find((c) => c[0] === "vector_run_startup_reconcile")
    expect(reconcile).toBeTruthy()
    expect(reconcile![1].expected).toEqual([])
  })
})

// ── searchByEmbedding ─────────────────────────────────────────────────────────

describe("searchByEmbedding", () => {
  function chunkSearchResult(overrides: Partial<{ page_id: string; score: number; chunk_text: string; heading_path: string; chunk_index: number }> = {}) {
    return {
      chunk_id: "c1",
      page_id: "alpha",
      chunk_index: 0,
      chunk_text: "matched text",
      heading_path: "# Alpha",
      score: 0.9,
      ...overrides,
    }
  }

  it("returns [] when disabled or model missing", async () => {
    expect(await searchByEmbedding("/P", "q", cfg({ enabled: false }))).toEqual([])
    expect(await searchByEmbedding("/P", "q", cfg({ model: "" }))).toEqual([])
  })

  it("returns [] when the query fails to embed", async () => {
    fetchMock.mockResolvedValueOnce(new Response("no", { status: 500 }))
    expect(await searchByEmbedding("/P", "q", cfg())).toEqual([])
  })

  it("returns [] when the vector search throws", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [1] }] }))
    invokeMock.mockRejectedValueOnce(new Error("lancedb down"))
    expect(await searchByEmbedding("/P", "q", cfg())).toEqual([])
  })

  it("returns [] when the vector search throws a non-Error", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [1] }] }))
    invokeMock.mockRejectedValueOnce("lancedb down string")
    expect(await searchByEmbedding("/P", "q", cfg())).toEqual([])
  })

  it("DEF-048: invokes onError and rethrows when throwOnError=true on vector search failure", async () => {
    const onError = vi.fn()
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [1] }] }))
    invokeMock.mockRejectedValueOnce(new Error("lancedb io error"))
    await expect(
      searchByEmbedding("/P", "q", cfg(), 5, { onError, throwOnError: true }),
    ).rejects.toThrow("lancedb io error")
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it("returns [] when no chunks match", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [1] }] }))
    invokeMock.mockResolvedValueOnce([])
    expect(await searchByEmbedding("/P", "q", cfg())).toEqual([])
  })

  it("blends per-page scores (max + capped tail) and returns topK", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [1] }] }))
    invokeMock.mockResolvedValueOnce([
      chunkSearchResult({ page_id: "alpha", score: 0.9, chunk_text: "a1", heading_path: "# A" }),
      chunkSearchResult({ page_id: "alpha", score: 0.8, chunk_text: "a2" }),
      chunkSearchResult({ page_id: "alpha", score: 0.7, chunk_text: "a3" }),
      chunkSearchResult({ page_id: "beta", score: 0.5, chunk_text: "b1" }),
    ])
    const results = await searchByEmbedding("/P", "q", cfg(), 5)
    expect(results[0].id).toBe("alpha")
    // tail capped at 1 - top: 0.9 + min(0.3*1.5, 0.1) = 0.9 + 0.1
    expect(results[0].score).toBeCloseTo(1.0)
    expect(results[0].matchedChunks).toHaveLength(3)
    expect(results[1].id).toBe("beta")
    expect(results[1].score).toBeCloseTo(0.5)
  })

  it("uses the 30-chunk floor for small topK and slices the final result", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [1] }] }))
    invokeMock.mockResolvedValueOnce([chunkSearchResult({ page_id: "alpha", score: 0.6 }), chunkSearchResult({ page_id: "beta", score: 0.4 }), chunkSearchResult({ page_id: "gamma", score: 0.3 })])
    const results = await searchByEmbedding("/P", "q", cfg(), 2)
    expect(invokeMock.mock.calls[0][1].topK).toBe(30)
    expect(results).toHaveLength(2)
  })

  it("passes an inflated topK when topK*3 exceeds the floor", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [1] }] }))
    invokeMock.mockResolvedValueOnce([chunkSearchResult()])
    await searchByEmbedding("/P", "q", cfg(), 100)
    expect(invokeMock.mock.calls[0][1].topK).toBe(300)
  })
})

// ── vector helpers ────────────────────────────────────────────────────────────

describe("vector wrapper functions", () => {
  it("removePageEmbedding deletes the page", async () => {
    invokeMock.mockResolvedValueOnce(undefined)
    await removePageEmbedding("/P", "alpha")
    expect(invokeMock).toHaveBeenCalledWith("vector_delete_page", { projectPath: "/P", pageId: "alpha" })
  })

  it("removePageEmbedding swallows invoke failures", async () => {
    invokeMock.mockRejectedValueOnce(new Error("down"))
    await expect(removePageEmbedding("/P", "alpha")).resolves.toBeUndefined()
  })

  it("getEmbeddingCount returns the count", async () => {
    invokeMock.mockResolvedValueOnce(42)
    expect(await getEmbeddingCount("/P")).toBe(42)
  })

  it("getEmbeddingCount falls back to 0 on failure", async () => {
    invokeMock.mockRejectedValueOnce(new Error("down"))
    expect(await getEmbeddingCount("/P")).toBe(0)
  })

  it("legacyVectorRowCount returns the legacy count", async () => {
    invokeMock.mockResolvedValueOnce(7)
    expect(await legacyVectorRowCount("/P")).toBe(7)
  })

  it("legacyVectorRowCount falls back to 0 on failure", async () => {
    invokeMock.mockRejectedValueOnce(new Error("down"))
    expect(await legacyVectorRowCount("/P")).toBe(0)
  })

  it("dropLegacyVectorTable invokes the drop command", async () => {
    invokeMock.mockResolvedValueOnce(undefined)
    await dropLegacyVectorTable("/P")
    expect(invokeMock).toHaveBeenCalledWith("vector_drop_legacy", { projectPath: "/P" })
  })
})

// ── 覆盖补齐：适配器分发 / 离线 / 压实 / 去重 / 对账 ───────────────────────────

describe("getEmbeddingAdapter 覆盖补齐", () => {
  it("按 Google → DashScope → 通用顺序分发", () => {
    expect(getEmbeddingAdapter(cfg({ endpoint: "https://generativelanguage.googleapis.com/v1beta/models/x:embedContent" })).expectedShapeName).toBe("embedding.values")
    expect(getEmbeddingAdapter(cfg({ endpoint: "https://dashscope.aliyuncs.com/api/v1/services/embeddings/text-embedding" })).expectedShapeName).toBe("output.embeddings[0].embedding")
    expect(getEmbeddingAdapter(cfg()).expectedShapeName).toBe("data[0].embedding")
  })

  it("所有 adapter 都拒绝时仍回退通用 adapter（dispatch 不落空）", () => {
    // 通用 adapter 的 matches 恒为 true，因此循环内 return 是常态；
    // 这里临时把它改成「不认领」，命中函数尾部兜底 return，验证兜底返回的是
    // 同一个通用 adapter（契约：绝不返回 undefined 给调用方）。
    const generic = getEmbeddingAdapter(cfg())
    const original = generic.matches
    generic.matches = () => false
    try {
      const fallback = getEmbeddingAdapter(cfg())
      expect(fallback).toBe(generic)
      expect(fallback.expectedShapeName).toBe("data[0].embedding")
    } finally {
      generic.matches = original
    }
    // 还原后正常配置仍走通用 adapter
    expect(getEmbeddingAdapter(cfg()).expectedShapeName).toBe("data[0].embedding")
  })
})

describe("fetchEmbedding 覆盖补齐", () => {
  it("中间路径为非对象时返回缺失形态错误", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ output: { embeddings: "nope" } }))
    const dashCfg = cfg({ endpoint: "https://dashscope.aliyuncs.com/api/v1/services/embeddings/text-embedding", model: "m" })
    expect(await fetchEmbedding("hi", dashCfg)).toBeNull()
    expect(getLastEmbeddingError()).toContain("output.embeddings[0].embedding")
  })

  it("离线模式短路且不上报全局错误", async () => {
    useWikiStore.getState().setOfflineMode(true)
    try {
      const before = getLastEmbeddingError()
      expect(await fetchEmbedding("hello", cfg())).toBeNull()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(getLastEmbeddingError()).toBe(before)
    } finally {
      useWikiStore.getState().setOfflineMode(false)
    }
  })
})

describe("triggerIdleCompaction 覆盖补齐", () => {
  it("透传后端的压实报告", async () => {
    invokeMock.mockResolvedValueOnce({ chunks_compacted: 3, old_fragments_cleared: 1 })
    await expect(triggerIdleCompaction("/P")).resolves.toEqual({ chunks_compacted: 3, old_fragments_cleared: 1 })
    expect(invokeMock).toHaveBeenCalledWith("vector_trigger_idle_compaction", { projectPath: "/P" })
  })

  it("后端无压实任务时返回 null", async () => {
    invokeMock.mockResolvedValueOnce(null)
    await expect(triggerIdleCompaction("/P")).resolves.toBeNull()
  })
})

describe("跨页去重与对账 覆盖补齐", () => {
  function singleChunkContent(): string {
    return `plain content without frontmatter or headings ${"x".repeat(50)}`
  }

  it("已被他页拥有的 chunk 跳过取数且不上报", async () => {
    const content = singleChunkContent()
    const chunks = chunkMarkdown(content, { targetChars: 1000, overlapChars: 200 })
    expect(chunks.length).toBeGreaterThan(0)
    const fingerprints: Record<string, string[]> = {}
    for (const chunk of chunks) fingerprints[chunkFingerprint(chunk.text)] = ["other-page"]
    fsState.readFile.mockResolvedValue(JSON.stringify({ version: 2, fingerprints }))

    await embedPage("/P", "alpha", "Alpha", content, cfg())

    expect(fetchMock).not.toHaveBeenCalled()
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("部分 chunk 失败时对账跳过并记录失败页", async () => {
    fsState.listDirectory.mockResolvedValue(wikiTree("/P"))
    fsState.readFile.mockImplementation(async (path: string) =>
      String(path).endsWith("alpha.md")
        ? "---\ntitle: Alpha\n---\n\n# Alpha\n\n## A\n\n" + "alpha-a ".repeat(40) + "\n\n## B\n\n" + "alpha-b ".repeat(40)
        : "---\ntitle: Beta\n---\n\n# Beta\n\ncontent ".repeat(50),
    )
    fetchMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementation(async () => okJsonResponse({ data: [{ embedding: [1] }] }))

    const done = await embedAllPages("/P", cfg())

    expect(done).toBe(2)
    // alpha 至少一个 chunk 失败 → 失败页；beta 全部成功仍被写入
    expect(getLastReconcileOutcome()).toEqual({ status: "skipped", failedPageIds: ["alpha"] })
    const upserts = invokeMock.mock.calls.filter((c) => c[0] === "vector_upsert_chunks")
    expect(upserts.length).toBeGreaterThanOrEqual(1)
  })

  it("整批失败导致行集为空时告警且不对账", async () => {
    fsState.listDirectory.mockResolvedValue(wikiTree("/P"))
    fsState.readFile.mockResolvedValue("content ".repeat(60))
    fetchMock.mockResolvedValue(new Response("no", { status: 500 }))

    const done = await embedAllPages("/P", cfg())

    expect(done).toBe(2)
    expect(invokeMock.mock.calls.filter((c) => c[0] === "vector_upsert_chunks")).toHaveLength(0)
    expect(getLastReconcileOutcome()).toEqual({ status: "skipped", failedPageIds: ["alpha", "beta"] })
  })

  it("全部成功时对账执行并透传报告", async () => {
    fsState.listDirectory.mockResolvedValue(wikiTree("/P"))
    fsState.readFile.mockResolvedValue("content ".repeat(60))
    fetchMock.mockImplementation(async () => okJsonResponse({ data: [{ embedding: [1] }] }))
    const report = { upserted_pages: ["alpha", "beta"], deleted_pages: [], unchanged_pages: [], failed_pages: [], drifted: 0, pending_consumed: 0, skipped: false }
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "vector_run_startup_reconcile" ? report : undefined,
    )

    await embedAllPages("/P", cfg())

    const reconcileCall = invokeMock.mock.calls.find((c) => c[0] === "vector_run_startup_reconcile")
    expect(reconcileCall).toBeTruthy()
    const expectedRows = (reconcileCall![1] as { expected: Array<{ chunk_text: string; embedding: number[] }> }).expected
    expect(expectedRows.length).toBeGreaterThan(0)
    expect(expectedRows.every((r) => r.chunk_text === "" && r.embedding.length === 0)).toBe(true)
    expect(getLastReconcileOutcome()).toEqual({ status: "ran", report })
  })

  it("对账命令失败时记录 failed 而不静默", async () => {
    fsState.listDirectory.mockResolvedValue(wikiTree("/P"))
    fsState.readFile.mockResolvedValue("content ".repeat(60))
    fetchMock.mockImplementation(async () => okJsonResponse({ data: [{ embedding: [1] }] }))
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "vector_run_startup_reconcile") throw new Error("reconcile-down-UNIQUE")
      return undefined
    })

    await embedAllPages("/P", cfg())

    const outcome = getLastReconcileOutcome()
    expect(outcome?.status).toBe("failed")
    if (outcome?.status === "failed") {
      expect(outcome.error).toContain("reconcile-down-UNIQUE")
    }
  })
})

describe("K-5 错误保留、局部日志与指纹索引并发 FIFO 队列", () => {
  it("部分 chunk 失败后后续 chunk 成功时，不覆盖已上报的最后一条错误；全成功时清零", async () => {
    const content = `## A\n\n${"alpha-part ".repeat(35)}\n\n## B\n\n${"beta-part ".repeat(35)}\n\n## C\n\n${"gamma-part ".repeat(35)}`
    let call = 0
    fetchMock.mockImplementation(async () => {
      const idx = call++
      if (idx === 0) return new Response("chunk-0-fail", { status: 500, statusText: "Internal Server Error" })
      if (idx === 1) return new Response("chunk-1-fail", { status: 502, statusText: "Bad Gateway" })
      return okJsonResponse({ data: [{ embedding: [1, 2] }] })
    })

    await embedPage("/P-partial-err", "p1", "Title", content, cfg({ maxChunkChars: 300, overlapChunkChars: 20 }))
    // 最后一个 chunk 成功，但前面有失败：应保留最后一条非 null 错误（502），不得被 null 覆盖
    expect(getLastEmbeddingError()).toContain("API 502 Bad Gateway")

    // 下一轮全部成功 → 清空 lastEmbeddingError 为 null
    fetchMock.mockImplementation(async () => okJsonResponse({ data: [{ embedding: [3, 4] }] }))
    await embedPage("/P-partial-err", "p2", "Title2", "fresh unique body ".repeat(20), cfg())
    expect(getLastEmbeddingError()).toBeNull()
  })

  it("fetchEmbedding 传 onError 时，console.warn 打印当次局部错误而不误读全局 lastEmbeddingError", async () => {
    // 先把全局 lastEmbeddingError 设为陈旧值
    fetchMock.mockResolvedValueOnce(new Response("stale-global-marker", { status: 401, statusText: "Unauthorized" }))
    await fetchEmbedding("seed", cfg())
    expect(getLastEmbeddingError()).toContain("stale-global-marker")

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const captured: Array<string | null> = []
    try {
      fetchMock.mockResolvedValueOnce(new Response("local-503-marker", { status: 503, statusText: "Service Unavailable" }))
      await fetchEmbedding("current", cfg(), 3, (msg) => captured.push(msg))

      expect(captured).toHaveLength(1)
      expect(captured[0]).toContain("local-503-marker")
      // 全局仍保留旧值（因为传了 onError）
      expect(getLastEmbeddingError()).toContain("stale-global-marker")
      // 警告日志必须是局部消息，而非陈旧全局消息
      const warnText = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(warnText).toContain("local-503-marker")
      expect(warnText).not.toContain("stale-global-marker")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("同项目并发 embedPage 与 removePageEmbedding 串行零丢写（含斜杠归一化）、异常后释放队列且跨项目不阻塞", async () => {
    // 用内存磁盘模拟 vector-fingerprints.json 持久化（折叠重复斜杠以贴近真实文件系统语义）
    const disk = new Map<string, string>()
    const diskKey = (p: string) => p.replace(/\\/g, "/").replace(/\/+/g, "/")
    fsState.readFile.mockImplementation(async (p: string) => {
      const k = diskKey(p)
      if (disk.has(k)) return disk.get(k)!
      throw new Error("ENOENT")
    })
    fsState.writeFileAtomic.mockImplementation(async (p: string, content: string) => {
      disk.set(diskKey(p), content)
    })

    // 1. 同项目并发（路径含反斜杠与尾斜杠变体）：embed(pageA) → embed(pageB) → remove(pageA)
    let releaseA!: () => void
    const gateA = new Promise<void>((r) => {
      releaseA = r
    })
    const events: string[] = []
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const input = String(JSON.parse(init.body).input)
      if (input.includes("PAGE_A_BODY")) {
        events.push("fetch-A-start")
        await gateA
        events.push("fetch-A-end")
      } else if (input.includes("PAGE_B_BODY")) {
        events.push("fetch-B")
      } else if (input.includes("OTHER_PROJ_BODY")) {
        events.push("fetch-other-proj")
      }
      return okJsonResponse({ data: [{ embedding: [1, 2] }] })
    })

    const pA = embedPage("/P-race/", "pageA", "A", "PAGE_A_BODY ".repeat(15), cfg())
    // 等待 A 进入临界区
    await vi.waitFor(() => expect(events).toContain("fetch-A-start"))

    // 同项目 B（用反斜杠路径）与 remove(pageA) 排队；另一项目 /P-other 应立即并发执行不阻塞
    const pB = embedPage("\\P-race", "pageB", "B", "PAGE_B_BODY ".repeat(15), cfg())
    const pRemoveA = removePageEmbedding("/P-race", "pageA")
    const pOther = embedPage("/P-other", "pageX", "X", "OTHER_PROJ_BODY ".repeat(15), cfg())

    // 跨项目不阻塞：A 尚未释放时 /P-other 已能独立完成，而同项目 B 仍在等待 A
    await pOther
    expect(events).toContain("fetch-other-proj")
    expect(events).not.toContain("fetch-B")

    releaseA()
    await Promise.all([pA, pB, pRemoveA])

    // 最终磁盘上：pageB 的指纹完整保留（未被 pageA 或 remove(pageA) 覆盖丢失），pageA 指纹已清理
    const raw = disk.get("/P-race/.niko-buddy/vector-fingerprints.json")
    expect(raw).toBeTruthy()
    const parsed = JSON.parse(raw!) as { fingerprints: Record<string, string[]> }
    const owners = Object.values(parsed.fingerprints).flat()
    expect(owners).toContain("pageB")
    expect(owners).not.toContain("pageA")

    // 2. 异常后释放队列：首次 load 抛错不卡死同项目后续 embedPage
    const loadSpy = vi.spyOn(ChunkFingerprintIndex, "load").mockRejectedValueOnce(new Error("index-boom"))
    try {
      await expect(
        embedPage("/P-race", "pageFail", "Fail", "FAIL_BODY ".repeat(15), cfg()),
      ).rejects.toThrow("index-boom")
    } finally {
      loadSpy.mockRestore()
    }
    await expect(
      embedPage("/P-race", "pageC", "C", "PAGE_C_BODY ".repeat(15), cfg()),
    ).resolves.toBeUndefined()
    const afterRaw = disk.get("/P-race/.niko-buddy/vector-fingerprints.json")
    const afterOwners = Object.values(
      (JSON.parse(afterRaw!) as { fingerprints: Record<string, string[]> }).fingerprints,
    ).flat()
    expect(afterOwners).toContain("pageB")
    expect(afterOwners).toContain("pageC")
  })

  it("Phase 1C: sends Matryoshka dimensions on OpenAI-compatible endpoints and normalizes 4096->1024 fallback", async () => {
    const raw4096 = Array.from({ length: 4096 }, (_, i) => (i === 0 ? 3 : i === 1 ? 4 : i < 1024 ? 0 : 99))
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: raw4096 }] }))

    const vec = await fetchEmbedding("hello", cfg({ outputDimensionality: 1024 }))
    expect(vec).not.toBeNull()
    expect(vec!).toHaveLength(1024)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.dimensions).toBe(1024)
    expect(vec![0]).toBeCloseTo(0.6, 5)
    expect(vec![1]).toBeCloseTo(0.8, 5)
  })

  it("Phase 1C: excludes rolling memory/* trackers and chapter-snapshots/foreshadowing-tracker, and supports QM/ fallback", async () => {
    await embedPage("/P-qm", "chapter-snapshots", "Snapshots", "body", cfg())
    await embedPage("/P-qm", "foreshadowing-tracker", "Tracker", "body", cfg())
    expect(fetchMock).not.toHaveBeenCalled()

    fsState.listDirectory.mockImplementation(async (dir: string) => {
      if (dir.endsWith("/wiki")) throw new Error("ENOENT")
      if (dir.endsWith("/QM")) {
        return [
          {
            name: "memory",
            path: "/P-qm/QM/memory",
            is_dir: true,
            children: [
              { name: "chapter-snapshots.md", path: "/P-qm/QM/memory/chapter-snapshots.md", is_dir: false },
              { name: "timeline.md", path: "/P-qm/QM/memory/timeline.md", is_dir: false },
            ],
          },
          {
            name: "chapters",
            path: "/P-qm/QM/chapters",
            is_dir: true,
            children: [
              { name: "chapter-001.md", path: "/P-qm/QM/chapters/chapter-001.md", is_dir: false },
              { name: "chapter-001.draft.md", path: "/P-qm/QM/chapters/chapter-001.draft.md", is_dir: false },
            ],
          },
          {
            name: "outlines",
            path: "/P-qm/QM/outlines",
            is_dir: true,
            children: [
              { name: "story-outline.md", path: "/P-qm/QM/outlines/story-outline.md", is_dir: false },
            ],
          },
        ]
      }
      return []
    })

    const expected = await listExpectedVectorPageIds("/P-qm")
    expect(expected).toEqual(["chapter-001", "story-outline"])
  })

  it("reconcileStartupVectorsOnOpen 归一化路径并通过 pruneStale=true 执行零 HTTP 向量对账", async () => {
    fsState.listDirectory.mockResolvedValueOnce(wikiTree("/P"))
    const expectedReport = {
      deleted_pages: ["stale"],
      missing_pages: [],
      unchanged_pages: ["alpha", "beta"],
      failed_pages: [],
      drifted: 0,
      pending_consumed: 1,
      skipped: false,
    }
    invokeMock.mockResolvedValueOnce(expectedReport)

    const report = await reconcileStartupVectorsOnOpen("/P\\")
    expect(report).toEqual(expectedReport)
    expect(invokeMock).toHaveBeenCalledWith("vector_reconcile_pages", {
      projectPath: "/P",
      expectedPageIds: ["alpha", "beta"],
      pruneStale: true,
    })
  })
})

describe("W7-1 fetchEmbedding timeout/backoff/abort & embedAllPages signal", () => {
  it("retries 429 and 503-with-Retry-After using bounded exponential backoff", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("busy", { status: 503, headers: { "Retry-After": "0" } }))
      .mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [1, 0] }] }))

    const vec = await fetchEmbedding("hello", cfg(), 3, undefined, { retryBaseDelayMs: 1 })
    expect(vec).toEqual([1, 0])
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("aborts cleanly on timeoutMs and caller AbortSignal", async () => {
    fetchMock.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
        }),
    )
    const timedOut = await fetchEmbedding("hello", cfg(), 1, undefined, { timeoutMs: 15 })
    expect(timedOut).toBeNull()
    expect(getLastEmbeddingError()).toContain("timed out after 15ms")

    const preAborted = new AbortController()
    preAborted.abort()
    const cancelled = await fetchEmbedding("hello", cfg(), 1, undefined, { signal: preAborted.signal })
    expect(cancelled).toBeNull()
    expect(getLastEmbeddingError()).toContain("cancelled")
  })

  it("stops embedAllPages on abort signal and skips destructive vector reconcile", async () => {
    fsState.listDirectory.mockResolvedValue(wikiTree("/P"))
    const controller = new AbortController()
    fsState.readFile.mockImplementationOnce(async () => {
      controller.abort()
      return "# Alpha\n\nbody"
    })
    fetchMock.mockResolvedValue(okJsonResponse({ data: [{ embedding: [1] }] }))

    const processed = await embedAllPages("/P", cfg(), undefined, { signal: controller.signal })
    expect(processed).toBe(0)
    expect(invokeMock.mock.calls.filter((c) => c[0] === "vector_run_startup_reconcile")).toHaveLength(0)
    expect(getLastReconcileOutcome()).toEqual({ status: "skipped", failedPageIds: [] })
  })
})

describe("W17 coverage — indexCommunitySummary & Retry-After / abort branches", () => {
  it("indexCommunitySummary indexes summary vector and throws when embedding is null", async () => {
    fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [0.6, 0.8] }] }))
    invokeMock.mockResolvedValueOnce(undefined)

    await indexCommunitySummary("/P", "community-1", "伏笔脉络", "三方势力围绕古玉展开暗斗", cfg())
    expect(invokeMock).toHaveBeenCalledWith("vector_upsert_chunks", {
      projectPath: "/P",
      pageId: "community-1",
      chunks: [
        {
          chunk_index: 0,
          chunk_text: "三方势力围绕古玉展开暗斗",
          heading_path: "",
          embedding: expect.arrayContaining([expect.any(Number)]),
        },
      ],
    })

    fetchMock.mockResolvedValueOnce(new Response("unauthorized", { status: 401, statusText: "Unauthorized" }))
    await expect(
      indexCommunitySummary("/P", "community-2", "标题", "摘要", cfg()),
    ).rejects.toThrow("Community summary embedding unavailable.")
  })

  it("handles HTTP-date Retry-After, invalid Retry-After fallback, mid-request abort and retry-sleep abort", async () => {
    const futureDate = new Date(Date.now() + 15).toUTCString()
    fetchMock
      .mockResolvedValueOnce(new Response("rate limited", { status: 429, headers: { "Retry-After": futureDate } }))
      .mockResolvedValueOnce(new Response("busy", { status: 503, headers: { "Retry-After": "not-a-date" } }))
      .mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [1, 0] }] }))

    const okVec = await fetchEmbedding("hello", cfg(), 3, undefined, { retryBaseDelayMs: 1 })
    expect(okVec).toEqual([1, 0])

    const midController = new AbortController()
    fetchMock.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
        }),
    )
    setTimeout(() => midController.abort(), 5)
    expect(await fetchEmbedding("hello", cfg(), 1, undefined, { signal: midController.signal, timeoutMs: 0 })).toBeNull()
    expect(getLastEmbeddingError()).toBe("Embedding request cancelled")

    const sleepController = new AbortController()
    fetchMock.mockResolvedValueOnce(new Response("rate limited", { status: 429, headers: { "Retry-After": "5" } }))
    setTimeout(() => sleepController.abort(), 10)
    expect(await fetchEmbedding("hello", cfg(), 2, undefined, { signal: sleepController.signal })).toBeNull()
    expect(getLastEmbeddingError()).toBe("Embedding request cancelled")
  })

  it("skips embedAllPages immediately when signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const processed = await embedAllPages("/P", cfg(), undefined, { signal: controller.signal })
    expect(processed).toBe(0)
    expect(getLastReconcileOutcome()).toEqual({ status: "skipped", failedPageIds: [] })
  })
})

describe("fetchEmbedding — cloud AI consent gate (AI-P0-1)", () => {
  afterEach(() => {
    revokeCloudAiConsent()
  })

  it("invokes ensureCloudAiConsentForUrl for cloud endpoints and aborts without retries when declined", async () => {
    revokeCloudAiConsent()
    const handler = vi.fn(async () => false)
    const unregister = registerCloudAiConsentPromptHandler(handler)
    const onError = vi.fn()
    try {
      const vec = await fetchEmbedding(
        "secret manuscript chunk",
        cfg({ endpoint: "https://api.openai.com/v1/embeddings" }),
        3,
        onError,
      )
      expect(vec).toBeNull()
      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith({
        endpointHost: "api.openai.com",
        endpointUrl: "https://api.openai.com/v1/embeddings",
      })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError.mock.calls[0]?.[0]).toContain("api.openai.com")
    } finally {
      unregister()
    }
  })

  it("proceeds to httpFetch once consent is granted and skips prompt for local loopback endpoints", async () => {
    revokeCloudAiConsent()
    const handler = vi.fn(async () => true)
    const unregister = registerCloudAiConsentPromptHandler(handler)
    try {
      fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [0.42] }] }))
      const localVec = await fetchEmbedding("local chunk", cfg({ endpoint: "http://127.0.0.1:1234/v1/embeddings" }))
      expect(localVec).toEqual([0.42])
      expect(handler).not.toHaveBeenCalled()

      fetchMock.mockResolvedValueOnce(okJsonResponse({ data: [{ embedding: [0.88] }] }))
      const cloudVec = await fetchEmbedding("cloud chunk", cfg({ endpoint: "https://api.openai.com/v1/embeddings" }))
      expect(cloudVec).toEqual([0.88])
      expect(handler).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      unregister()
    }
  })
})

describe("issue #177.1 — desktop SIMD batch chunking bridge and JS fallback", () => {
  it("non-Tauri runtime falls back to JS chunkMarkdown without invoking IPC", async () => {
    const content = "---\ntitle: Demo\n---\n\n# 章节\n\n第一段内容。第二段内容。"
    const map = await chunkTextsViaSimdOrJs([{ id: "doc-js", content }], {
      targetChars: 200,
      maxChars: 200,
      overlapChars: 20,
    })
    expect(invokeMock).not.toHaveBeenCalled()
    expect(map.get("doc-js")).toEqual(
      chunkMarkdown(content, { targetChars: 200, maxChars: 200, overlapChars: 20 }),
    )
  })

  it("Tauri runtime invokes chunk_texts_simd_batch via embedPage and falls back on IPC error", async () => {
    const origWindow = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = { __TAURI_INTERNALS__: {} }
    try {
      const content = "---\ntitle: 雨夜\n---\n\n# 第一章\n\n林渊推开石门。门后是幽深的古道！"
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === "chunk_texts_simd_batch") {
          return [
            {
              id: "ch1",
              chunks: [
                {
                  index: 0,
                  text: "# 第一章\n\n林渊推开石门。",
                  byteStart: 0,
                  byteEnd: 29,
                  charCount: 13,
                },
                {
                  index: 1,
                  text: "门后是幽深的古道！",
                  byteStart: 29,
                  byteEnd: 56,
                  charCount: 9,
                },
              ],
            },
          ]
        }
        return undefined
      })
      fetchMock.mockImplementation(async () => okJsonResponse({ data: [{ embedding: [0.5, 0.5] }] }))

      await embedPage("/P-simd", "ch1", "雨夜", content, cfg({ maxChunkChars: 300, overlapChunkChars: 20 }))

      const simdCall = invokeMock.mock.calls.find((c) => c[0] === "chunk_texts_simd_batch")
      expect(simdCall).toBeTruthy()
      expect(simdCall![1]).toEqual({
        items: [{ id: "ch1", text: "# 第一章\n\n林渊推开石门。门后是幽深的古道！" }],
        options: { targetChars: 300, maxChars: 300, overlapChars: 20 },
      })
      const upsertCall = invokeMock.mock.calls.find((c) => c[0] === "vector_upsert_chunks")
      expect(upsertCall?.[1].chunks).toHaveLength(2)
      expect(upsertCall?.[1].chunks[0].heading_path).toBe("# 第一章")

      // IPC 异常时自动回退 JS chunkMarkdown，不阻断分块
      invokeMock.mockRejectedValueOnce(new Error("simd ipc unavailable"))
      const fallbackMap = await chunkTextsViaSimdOrJs([{ id: "ch1", content }], {
        targetChars: 300,
        maxChars: 300,
        overlapChars: 20,
      })
      expect(fallbackMap.get("ch1")?.length).toBeGreaterThan(0)
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window
      } else {
        ;(globalThis as Record<string, unknown>).window = origWindow
      }
    }
  })
})
