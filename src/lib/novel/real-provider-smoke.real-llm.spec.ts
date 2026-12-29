/**
 * #44 真实Provider联合补证包(J05+#40合并) — 受控验证 spec。
 *
 * 链路: 配置→健康检查→最小生成→流式→Agent提问→回答→门控→续跑→持久化→重启(读回+中断恢复)。
 * 凭据从环境变量读取(STEP0_REAL_LLM_KEY/BASE/MODEL，与 .env.test.local 同名)，
 * 缺则整文件 skip；key 只进内存 Authorization 头，永不写盘/日志/trace。
 *
 * fs 用内存 mock（与 j06-j09-real-transport.spec.ts 同法，等价 Tauri invoke 语义）；
 * 真实网络仅一步：streamChat 经 custom provider 打真实 BASE。
 * 取消/超时用纯本地确定性断言（llm-client.spec.ts 已有全覆盖，此处做存在性复核，
 * 不烧真实 token）。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { beforeEach, describe, expect, it, vi } from "vitest"

const fsState = vi.hoisted(() => {
  const fileMap = new Map<string, string>()
  return {
    fileMap,
    createDirectory: vi.fn(async (_path: string) => {}),
    readFile: vi.fn(async (path: string) => {
      const c = fileMap.get(path)
      if (c === undefined) throw new Error(`ENOENT: ${path}`)
      return c
    }),
    writeFileAtomic: vi.fn(async (path: string, content: string) => {
      fileMap.set(path, content)
    }),
    writeFilesAtomic: vi.fn(async (files: Array<[string, string]>) => {
      for (const [path, content] of files) {
        fileMap.set(path, content)
      }
    }),
  }
})
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: fsState.createDirectory,
    readFile: fsState.readFile,
    writeFileAtomic: fsState.writeFileAtomic,
    writeFilesAtomic: fsState.writeFilesAtomic,
  }
})
// streamChat 顶部 import writing-wake-lock → 其内部 import platform 的 isTauri 在
// 非 Tauri 下直接走 operation()，无需 mock。运行时若抛错再处理。

import { streamChat } from "../llm-client"
import type { LlmConfig } from "@/stores/wiki-store"
import { hasUsableLlm } from "../has-usable-llm"
import { assessLlmHealth } from "../llm-health"
import { testSettingsLlmModel } from "../settings-model-test"
import { buildLlmRequestCacheTrace } from "../llm-request-trace"
import {
  startDeepChapterSession,
  completeDeepChapterSession,
  persistDeepChapterCheckpoint,
  acceptDeepChapterDraft,
  loadNovelSessionStatus,
  loadNovelDraftArtifact,
  markSessionInterrupted,
  resolveInterruptedSessionResumeCheckpoint,
} from "./novel-session-status"

const REAL_KEY = process.env.STEP0_REAL_LLM_KEY ?? ""
const REAL_BASE = process.env.STEP0_REAL_LLM_BASE ?? ""
const REAL_MODEL = process.env.STEP0_REAL_LLM_MODEL ?? ""
const hasRealCreds = REAL_KEY.length > 0 && REAL_BASE.length > 0 && REAL_MODEL.length > 0
const describeOrSkip = hasRealCreds ? describe : describe.skip

const REAL_LLM: LlmConfig = {
  provider: "custom",
  apiKey: REAL_KEY,
  model: REAL_MODEL,
  ollamaUrl: "",
  customEndpoint: REAL_BASE,
  maxContextSize: 131072,
  apiMode: "chat_completions",
  reasoning: { mode: "off" },
}
const PROJECT = "C:/QM-P44/test-book"

beforeEach(() => fsState.fileMap.clear())

describeOrSkip("#44 真实Provider联网冒烟（仅真实联网用例，需 STEP0_REAL_LLM_*）", () => {
  it("配置→健康检查→最小生成（真实联网）", async () => {
    // 配置可用性（静态，不联网）
    expect(hasUsableLlm(REAL_LLM)).toBe(true)
    expect(assessLlmHealth(REAL_LLM).status).not.toBe("unconfigured")
    // 健康检查：真实最小生成（testSettingsLlmModel 内部 streamChat 连通性短测试，失败即抛错）
    const health = await testSettingsLlmModel(REAL_LLM)
    expect(health.model).toBe(REAL_MODEL.trim())
    expect(health.content.length).toBeGreaterThan(0)
  }, 120000)

  it("流式→Agent提问→回答(多片流式+真实内容)", async () => {
    let acc = ""
    let chunks = 0
    let done = false
    let streamErr: Error | null = null
    await streamChat(
      REAL_LLM,
      [
        { role: "system", content: "你是写作助手，只输出正文。" },
        { role: "user", content: "用一句话描写雾中的灯塔，不超过30字。" },
      ],
      {
        onToken: (t) => { acc += t; chunks++ },
        onDone: () => { done = true },
        onError: (e) => { streamErr = e },
      },
      undefined,
      { max_tokens: 2048 },
    )
    expect(streamErr).toBeNull()
    expect(done).toBe(true)
    expect(chunks).toBeGreaterThanOrEqual(1)
    expect(acc.trim().length).toBeGreaterThan(0)
  }, 120000)
})

describe("#203.8 多厂商 Wire 协议本地 HTTP Stub 契约验证（Anthropic / Google / Responses）", () => {
  async function withLocalStubServer(
    handler: (req: IncomingMessage, body: string, res: ServerResponse) => void,
    fn: (baseUrl: string) => Promise<void>,
  ) {
    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (chunk) => {
        body += String(chunk)
      })
      req.on("end", () => {
        handler(req, body, res)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    const addr = server.address() as AddressInfo
    try {
      await fn(`http://127.0.0.1:${addr.port}`)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  it("Anthropic Messages Wire 协议序列化与 SSE 解析", async () => {
    const captured: { url?: string; apiKey?: string; version?: string; body?: Record<string, unknown> } = {}
    await withLocalStubServer(
      (req, body, res) => {
        captured.url = req.url
        captured.apiKey = String(req.headers["x-api-key"] ?? "")
        captured.version = String(req.headers["anthropic-version"] ?? "")
        captured.body = JSON.parse(body) as Record<string, unknown>
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        res.write(
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"灯塔微光。"}}\n\n',
        )
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
        res.end()
      },
      async (baseUrl) => {
        let out = ""
        let done = false
        let err: Error | null = null
        await streamChat(
          {
            provider: "custom",
            apiKey: "ant-test-key",
            model: "claude-sonnet-4-5",
            ollamaUrl: "",
            customEndpoint: `${baseUrl}/v1/messages`,
            maxContextSize: 131072,
            apiMode: "anthropic_messages",
            reasoning: { mode: "off" },
          },
          [
            { role: "system", content: "只输出正文" },
            { role: "user", content: "描写灯塔" },
          ],
          { onToken: (t) => { out += t }, onDone: () => { done = true }, onError: (e) => { err = e } },
        )
        expect(err).toBeNull()
        expect(done).toBe(true)
        expect(out).toBe("灯塔微光。")
        expect(captured.url).toContain("/messages")
        expect(captured.apiKey).toBe("ant-test-key")
        expect((captured.version ?? "").length).toBeGreaterThan(0)
        expect(captured.body?.stream).toBe(true)
      },
    )
  })

  it("Google Gemini Wire 协议序列化与 SSE 解析", async () => {
    const captured: { url?: string; apiKey?: string; body?: Record<string, unknown> } = {}
    await withLocalStubServer(
      (req, body, res) => {
        captured.url = req.url
        captured.apiKey = String(req.headers["x-goog-api-key"] ?? "")
        captured.body = JSON.parse(body) as Record<string, unknown>
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        res.write(
          'data: {"candidates":[{"content":{"parts":[{"text":"海雾漫过礁石。"}]},"finishReason":"STOP"}]}\n\n',
        )
        res.end()
      },
      async (baseUrl) => {
        const origFetch = globalThis.fetch
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
          const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
          const rewritten = rawUrl.replace(/^https:\/\/generativelanguage\.googleapis\.com/, baseUrl)
          return origFetch(rewritten, init)
        })
        let out = ""
        let done = false
        let err: Error | null = null
        try {
          await streamChat(
            {
              provider: "google",
              apiKey: "goog-test-key",
              model: "gemini-2.5-flash",
              ollamaUrl: "",
              customEndpoint: "",
              maxContextSize: 131072,
              reasoning: { mode: "off" },
            },
            [{ role: "user", content: "描写海雾" }],
            { onToken: (t) => { out += t }, onDone: () => { done = true }, onError: (e) => { err = e } },
          )
        } finally {
          fetchSpy.mockRestore()
        }
        expect(err).toBeNull()
        expect(done).toBe(true)
        expect(out).toBe("海雾漫过礁石。")
        expect(captured.url).toContain("streamGenerateContent")
        expect(captured.apiKey).toBe("goog-test-key")
        expect(Array.isArray(captured.body?.contents)).toBe(true)
      },
    )
  })

  it("OpenAI Responses API Wire 协议序列化与 SSE 解析", async () => {
    const captured: { url?: string; auth?: string; body?: Record<string, unknown> } = {}
    await withLocalStubServer(
      (req, body, res) => {
        captured.url = req.url
        captured.auth = String(req.headers.authorization ?? "")
        captured.body = JSON.parse(body) as Record<string, unknown>
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        res.write('data: {"type":"response.output_text.delta","delta":"潮声渐远。"}\n\n')
        res.write('data: {"type":"response.completed"}\n\n')
        res.end()
      },
      async (baseUrl) => {
        let out = ""
        let done = false
        let err: Error | null = null
        await streamChat(
          {
            provider: "custom",
            apiKey: "resp-test-key",
            model: "gpt-5.2",
            ollamaUrl: "",
            customEndpoint: `${baseUrl}/v1`,
            maxContextSize: 131072,
            apiMode: "responses",
            reasoning: { mode: "off" },
          },
          [{ role: "user", content: "描写潮声" }],
          { onToken: (t) => { out += t }, onDone: () => { done = true }, onError: (e) => { err = e } },
        )
        expect(err).toBeNull()
        expect(done).toBe(true)
        expect(out).toBe("潮声渐远。")
        expect(captured.url).toContain("/responses")
        expect(captured.auth).toBe("Bearer resp-test-key")
        expect(captured.body?.stream).toBe(true)
      },
    )
  })
})

describe("#44 本地确定性门控与持久化复核（内存 FS，与真实 LLM 冒烟计数分离）", () => {
  it("取消与超时映射(本地确定性复核,不烧token)", async () => {
    // 超时文案存在性（llm-client.spec.ts 已全覆盖，此处复核映射不断）
    const { readFileSync } = await import("node:fs")
    const src = readFileSync("src/lib/llm-client.ts", "utf8")
    expect(src).toContain("Request timed out after")
    expect(src).toContain("DEFAULT_LLM_REQUEST_TIMEOUT_MS")
    expect(src).toContain("isRequestCancelledError")
    // LL-2: 已中止信号 → 可识别的取消错误（AbortError），不再走 onDone 成功路径。
    // 「取消=错误」是本仓既有设计契约：isRequestCancelledError 早已存在（HEAD），
    // 且被 chapter-ingest.ts / deep-chapter-generation.ts / de-ai-batch 消费为
    // “取消不当作成功/不计失败”的分支；此处断言语义与之一致。
    const ctrl = new AbortController()
    ctrl.abort()
    let done = false
    const errors: Error[] = []
    // 用不可达端点+已中止信号：取消优先，不会真正建连
    await streamChat(
      { ...REAL_LLM, customEndpoint: "https://127.0.0.1:9/v1" },
      [{ role: "user", content: "hi" }],
      { onToken: () => {}, onDone: () => { done = true }, onError: (e) => { errors.push(e) } },
      ctrl.signal,
    )
    expect(errors).toHaveLength(1)
    expect(errors[0].name).toBe("AbortError")
    expect(done).toBe(false)
  }, 60000)

  it("门控→accept→持久化→重启读回一致性", async () => {
    // 启动 running
    const s = await startDeepChapterSession({
      projectPath: PROJECT,
      conversationId: "conv-p44",
      userRequest: "P44补证生成",
      chapterNumber: 1,
    })
    expect(s.status).toBe("running")
    // 续跑检查点（门控 pending 写入）
    const gates = {
      consistency: { status: "passed" as const, verdict: "pass" as const, findings: [], repair_suggestions: [], retry_count: 0 },
      anti_ai: { status: "passed" as const, verdict: "pass" as const, findings: [], repair_suggestions: [], retry_count: 0 },
      quality: { status: "passed" as const, verdict: "pass" as const, findings: [], repair_suggestions: [], retry_count: 0 },
      overall: "pass" as const,
    }
    const cp = await persistDeepChapterCheckpoint({
      projectPath: PROJECT,
      conversationId: "conv-p44",
      userRequest: "P44补证生成",
      chapterNumber: 1,
      sessionId: s.session_id,
      checkpoint: {
        version: 1,
        originalRequest: "P44补证生成",
        chapterNumber: 1,
        stage: "after_draft",
        draftContent: "雾中灯塔一豆火。",
        decisionGates: gates,
      },
    })
    expect(cp.decision_gates.overall).toBe("pass")
    expect(cp.draft.draft_status).toBe("pending")
    // 完成 → ready
    const finalContent = "雾中灯塔一豆火，归人影影绰绰。"
    const done = await completeDeepChapterSession({
      projectPath: PROJECT,
      conversationId: "conv-p44",
      userRequest: "P44补证生成",
      chapterNumber: 1,
      sessionId: s.session_id,
      finalContent,
      decisionGates: gates,
      finalConsistencyReviewed: true,
    })
    expect(done.status).toBe("completed")
    expect(done.draft.draft_status).toBe("ready")
    // 门控 accept（ready 才可 accept）
    const acc = await acceptDeepChapterDraft({
      projectPath: PROJECT,
      conversationId: "conv-p44",
      userRequest: "P44补证生成",
      chapterNumber: 1,
      sessionId: s.session_id,
      formalChapterPath: `${PROJECT}/wiki/chapters/chapter-001.md`,
      finalChapterContent: `---
type: chapter
chapter_number: 1
chapter_status: final
---
${finalContent}`,
      writeVerifiedChapter: async () => async () => undefined,
    })
    expect(acc.draft.draft_status).toBe("accepted")
    // 重启读回一致性
    const disk = await loadNovelSessionStatus(PROJECT)
    expect(disk?.status).toBe("completed")
    expect(disk?.session_id).toBe(s.session_id)
    expect(disk?.draft.draft_status).toBe("accepted")
    const draft = await loadNovelDraftArtifact(PROJECT, "conv-p44")
    expect(draft?.draft_status).toBe("accepted")
    // completed 不被中断复活
    const marked = await markSessionInterrupted(PROJECT)
    expect(marked?.status).toBe("completed")
  })

  it("中断→续跑恢复点可达", async () => {
    const s = await startDeepChapterSession({
      projectPath: PROJECT,
      conversationId: "conv-p44i",
      userRequest: "P44中断续跑",
      chapterNumber: 2,
    })
    await persistDeepChapterCheckpoint({
      projectPath: PROJECT,
      conversationId: "conv-p44i",
      userRequest: "P44中断续跑",
      chapterNumber: 2,
      sessionId: s.session_id,
      checkpoint: {
        version: 1,
        originalRequest: "P44中断续跑",
        chapterNumber: 2,
        stage: "after_task_brief",
      },
    })
    const marked = await markSessionInterrupted(PROJECT)
    expect(marked?.status).toBe("interrupted")
    const disk = await loadNovelSessionStatus(PROJECT)
    const resume = resolveInterruptedSessionResumeCheckpoint(disk, {
      conversationId: "conv-p44i",
      userRequest: "P44中断续跑",
    })
    expect(resume?.stage).toBe("after_task_brief")
    expect(resume?.chapterNumber).toBe(2)
  })

  it("凭据不进trace/日志/落盘", async () => {
    const sampleKey = REAL_KEY || "sk-local-synthetic-secret-check"
    const sampleConfig = { ...REAL_LLM, apiKey: sampleKey, customEndpoint: REAL_BASE || "https://example.invalid/v1", model: REAL_MODEL || "test-model" }
    // trace 只携带 provider/model/apiMode/用量，无 key 字段
    const trace = buildLlmRequestCacheTrace({
      config: sampleConfig,
      startedAt: 1,
      finishedAt: 2,
      status: "success",
    })
    expect(JSON.stringify(trace)).not.toContain(sampleKey)
    expect(JSON.stringify(trace).toLowerCase()).not.toContain("apikey")
    // 内存 status.json 快照无凭据
    const s = await startDeepChapterSession({
      projectPath: PROJECT,
      conversationId: "conv-p44s",
      userRequest: "P44脱敏检查",
      chapterNumber: 9,
    })
    const disk = await loadNovelSessionStatus(PROJECT)
    expect(JSON.stringify(disk)).not.toContain(sampleKey)
    expect(s.session_id.length).toBeGreaterThan(0)
    // 落盘文件全量扫描：无 key
    for (const [, content] of fsState.fileMap) {
      expect(content).not.toContain(sampleKey)
    }
  })
})
