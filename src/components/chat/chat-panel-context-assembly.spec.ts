/**
 * assembleChatContext — 系统上下文装配契约（chat-panel 拆分 T6）。
 * 覆盖：打招呼短路、Soul 弹窗取消、Soul 弹窗确认、项目为空时回退。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import i18n from "@/i18n"
import type { LlmConfig } from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"
import { assembleChatContext, type AssembleChatContextParams } from "./chat-panel-context-assembly"

const mocks = vi.hoisted(() => ({
  searchWiki: vi.fn(),
  readFile: vi.fn(),
  buildContextPack: vi.fn(),
  contextPackToPrompt: vi.fn(() => "mock-preamble"),
  // G6：base 渲染成稳定缓存段——spec 里按「无世界规则」返回空串，
  // 既有断言（动态段内容、systemMessages 结构）不受影响。
  renderCanonRulesBaseForStablePrefix: vi.fn(() => ""),
  buildRetrievalGraph: vi.fn(),
  getRelatedNodes: vi.fn(() => []),
  setLastQueryPages: vi.fn(),
  toastInfo: vi.fn(),
}))

vi.mock("@/lib/toast", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: mocks.toastInfo,
  },
}))

vi.mock("@/lib/search", () => ({
  searchWiki: mocks.searchWiki,
  tokenizeQuery: (q: string) => q.split(" "),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
  }
})

vi.mock("@/lib/graph-relevance", () => ({
  buildRetrievalGraph: mocks.buildRetrievalGraph,
  getRelatedNodes: mocks.getRelatedNodes,
}))

vi.mock("@/lib/novel/context-engine", () => ({
  buildContextPack: mocks.buildContextPack,
  contextPackToPrompt: mocks.contextPackToPrompt,
  renderCanonRulesBaseForStablePrefix: mocks.renderCanonRulesBaseForStablePrefix,
}))

vi.mock("./chat-shared", () => ({
  setLastQueryPages: mocks.setLastQueryPages,
}))

const LLM_CONFIG: LlmConfig = {
  provider: "custom",
  model: "deepseek-v3",
  customEndpoint: "https://api.deepseek.com",
  ollamaUrl: "",
  maxContextSize: 120000,
  apiKey: "key",
  apiMode: "chat_completions",
}

const PROJECT: WikiProject = {
  name: "demo-project",
  path: "D:/project",
} as unknown as WikiProject

function makeParams(overrides: Partial<AssembleChatContextParams> = {}): {
  params: AssembleChatContextParams
  requestSoulDialog: ReturnType<typeof vi.fn>
  setReplayContextPack: ReturnType<typeof vi.fn>
} {
  const requestSoulDialog = vi.fn().mockResolvedValue(true)
  const setReplayContextPack = vi.fn()
  const params: AssembleChatContextParams = {
    text: "你好",
    project: PROJECT,
    novelMode: false,
    effectiveTaskRoute: null,
    goldenThreeChapter: undefined,
    dismantlingDirective: "",
    llmConfig: LLM_CONFIG,
    requestSoulDialog,
    setReplayContextPack,
    ...overrides,
  }
  return { params, requestSoulDialog, setReplayContextPack }
}

describe("assembleChatContext", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.readFile.mockResolvedValue("")
    mocks.searchWiki.mockResolvedValue([])
    mocks.buildRetrievalGraph.mockResolvedValue({})
  })

  it("纯问候短路：不执行知识库检索，返回单条问候 system message 且 queryRefs 为空", async () => {
    const { params } = makeParams({ text: "你好", novelMode: false })
    const res = await assembleChatContext(params)

    expect(res.cancelled).toBe(false)
    if (res.cancelled) return
    expect(res.systemMessages).toHaveLength(1)
    expect(res.systemMessages[0].role).toBe("system")
    expect(res.systemMessages[0].content).toContain("你是项目「demo-project」的资料库问答助手。")
    expect(res.queryRefs).toEqual([])
    expect(mocks.searchWiki).not.toHaveBeenCalled()
  })

  it("Soul 对话框取消：当角色灵魂文本存在且用户取消时，返回 cancelled: true 及取消文案", async () => {
    mocks.buildContextPack.mockResolvedValue({
      characterAuras: "李四性格偏执冷酷",
    })
    const { params, requestSoulDialog, setReplayContextPack } = makeParams({
      text: "写第2章",
      novelMode: true,
      effectiveTaskRoute: { chapterNumber: 2, intent: "write_chapter", confidence: 1, extractedParams: {} },
    })
    requestSoulDialog.mockResolvedValue(false)

    const res = await assembleChatContext(params)

    expect(requestSoulDialog).toHaveBeenCalledWith("李四性格偏执冷酷")
    expect(setReplayContextPack).toHaveBeenCalledTimes(1)
    expect(res.cancelled).toBe(true)
    if (!res.cancelled) return
    expect(res.message).toBe("已取消本次生成，角色灵魂上下文未发送给模型。")

    await i18n.changeLanguage("en")
    try {
      const resEn = await assembleChatContext(params)
      expect(resEn.cancelled).toBe(true)
      if (resEn.cancelled) {
        expect(resEn.message).toBe("Generation cancelled; character soul context was not sent to the model.")
      }
    } finally {
      await i18n.changeLanguage("zh")
    }
  })

  it("Soul 对话框确认：当用户确认后，正常装配并返回 systemMessages", async () => {
    mocks.buildContextPack.mockResolvedValue({
      characterAuras: "张三觉醒记忆",
    })
    const { params, requestSoulDialog } = makeParams({
      text: "写第2章",
      novelMode: true,
      effectiveTaskRoute: { chapterNumber: 2, intent: "write_chapter", confidence: 1, extractedParams: {} },
    })
    requestSoulDialog.mockResolvedValue(true)

    const res = await assembleChatContext(params)

    expect(requestSoulDialog).toHaveBeenCalledWith("张三觉醒记忆")
    expect(res.cancelled).toBe(false)
    if (res.cancelled) return
    expect(res.systemMessages.length).toBeGreaterThan(0)
    expect(mocks.contextPackToPrompt).toHaveBeenCalledTimes(1)
  })

  it("project 为空时：返回空 systemMessages 与空 queryRefs", async () => {
    const { params } = makeParams({ text: "任意文本", project: null })
    const res = await assembleChatContext(params)

    expect(res.cancelled).toBe(false)
    if (res.cancelled) return
    expect(res.systemMessages).toEqual([])
    expect(res.queryRefs).toEqual([])
  })

  it("小说上下文装配失败 → 降级继续生成（无 novelContextPreamble，systemMessages 结构不缩水）", async () => {
    mocks.buildContextPack.mockResolvedValue({ characterAuras: "" })
    const route = { chapterNumber: 2, intent: "write_chapter" as const, confidence: 1, extractedParams: {} }
    const hasPreamble = (messages: Array<{ content: unknown }>) =>
      messages.some((m) => JSON.stringify(m.content).includes("mock-preamble"))

    // 对照组：装配正常 → 上下文前置段进入 prompt
    const control = await assembleChatContext(
      makeParams({ text: "写第2章", novelMode: true, effectiveTaskRoute: route }).params,
    )
    expect(control.cancelled).toBe(false)
    if (control.cancelled) return
    expect(hasPreamble(control.systemMessages)).toBe(true)

    // 实验组：装配环节抛错（真实来源：context-engine 字段形态变化 / 预算计算异常）
    mocks.renderCanonRulesBaseForStablePrefix.mockImplementationOnce(() => {
      throw new Error("context engine exploded")
    })
    const res = await assembleChatContext(
      makeParams({ text: "写第2章", novelMode: true, effectiveTaskRoute: route }).params,
    )

    expect(res.cancelled).toBe(false)
    if (res.cancelled) return
    // 降级而非中断：消息条数不变（稳定前缀与动态段照常装配），只丢上下文前置段
    expect(res.systemMessages).toHaveLength(control.systemMessages.length)
    expect(hasPreamble(res.systemMessages)).toBe(false)
    expect(res.queryRefs).toEqual(control.queryRefs)
  })

  it("R2-U01/U06 中止信号：入口已中止或在检索/上下文装配异步边界中止时立即返回 cancelled", async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    const immediate = await assembleChatContext(
      makeParams({ text: "写第2章", signal: preAborted.signal }).params,
    )
    expect(immediate).toEqual({ cancelled: true, message: "已停止生成。" })
    expect(mocks.readFile).not.toHaveBeenCalled()
    expect(mocks.searchWiki).not.toHaveBeenCalled()

    // 在 searchWiki 等待期间触发中止
    const midController = new AbortController()
    mocks.searchWiki.mockImplementationOnce(async () => {
      midController.abort()
      return [{ path: "D:/project/wiki/a.md", title: "A", snippet: "s", score: 1 }]
    })
    const midRes = await assembleChatContext(
      makeParams({ text: "查一下设定", novelMode: false, signal: midController.signal }).params,
    )
    expect(midRes).toEqual({ cancelled: true, message: "已停止生成。" })
    expect(mocks.setLastQueryPages).not.toHaveBeenCalled()
  })

  it("契约 3：buildContextPack 透传 novelMode/novelConfig/llmConfig；失败时 toast.info 告警并保留 load_failed gap", async () => {
    mocks.buildContextPack.mockRejectedValueOnce(new Error("db read failed"))
    const route = { chapterNumber: 5, intent: "write_chapter" as const, confidence: 1, extractedParams: {} }
    const { params, setReplayContextPack } = makeParams({
      text: "写第5章",
      novelMode: true,
      effectiveTaskRoute: route,
    })

    const res = await assembleChatContext(params)

    expect(res.cancelled).toBe(false)
    expect(mocks.buildContextPack).toHaveBeenCalledWith(
      "D:/project",
      "写第5章",
      5,
      expect.objectContaining({
        novelMode: true,
        llmConfig: LLM_CONFIG,
        novelConfig: expect.any(Object),
      }),
    )
    expect(mocks.toastInfo).toHaveBeenCalledTimes(1)
    expect(setReplayContextPack).toHaveBeenCalledWith(
      expect.objectContaining({
        gaps: expect.arrayContaining([
          expect.objectContaining({
            type: "load_failed",
            ref: "chat_context_pack",
            reason: "datasource_error",
          }),
        ]),
      }),
    )
  })

  it("K-05: 同一项目先问设定(qa)再写章(write_chapter)，两轮 system[0] base 缓存块逐字节一致", async () => {
    mocks.buildContextPack.mockResolvedValue({ characterAuras: "" })
    mocks.renderCanonRulesBaseForStablePrefix.mockReturnValue("## 世界规则基线\n正史铁律不可违背")

    const qaRes = await assembleChatContext(
      makeParams({
        text: "请解释一下青石镇的历史设定",
        novelMode: true,
        effectiveTaskRoute: { intent: "general_qa" as never, confidence: 1, extractedParams: {} },
      }).params,
    )
    const writeRes = await assembleChatContext(
      makeParams({
        text: "请写第3章正文",
        novelMode: true,
        effectiveTaskRoute: { chapterNumber: 3, intent: "write_chapter", confidence: 1, extractedParams: {} },
      }).params,
    )

    expect(qaRes.cancelled).toBe(false)
    expect(writeRes.cancelled).toBe(false)
    if (qaRes.cancelled || writeRes.cancelled) return
    const qaBlocks = qaRes.systemMessages[0]!.content as Array<{ type: string; text: string; cacheControl?: boolean }>
    const writeBlocks = writeRes.systemMessages[0]!.content as Array<{ type: string; text: string; cacheControl?: boolean }>
    expect(Array.isArray(qaBlocks)).toBe(true)
    expect(Array.isArray(writeBlocks)).toBe(true)
    expect(qaBlocks[0]).toEqual(writeBlocks[0])
    expect(qaBlocks[0]!.cacheControl).toBe(true)
    expect(writeBlocks.length).toBeGreaterThanOrEqual(3)
    expect(writeBlocks[1]!.cacheControl).toBe(true)
    expect(writeBlocks[writeBlocks.length - 1]!.cacheControl).toBeUndefined()
  })
})
