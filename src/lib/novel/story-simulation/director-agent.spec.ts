import { describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { StoryNode, TimelineEvent, DirectorEvaluation, DirectorScore } from "./types"
import {
  shouldInjectEvent,
  directorEvaluate,
} from "./director-agent"

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
      streamChat: vi.fn(),
    
  }
})

const mockLlmConfig: LlmConfig = {
  provider: "openai",
  apiKey: "test-key",
  model: "test-model",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 4096,
}

const mockNode: StoryNode = {
  index: 0,
  phase: "起",
  title: "初入宗门",
  coreConflict: "主角初入宗门，面临身份危机",
  involvedCharacters: ["张三", "李四"],
  goal: "主角成功拜入宗门",
  causeFromPrev: "",
  expectedOutcome: "主角通过考验，正式成为宗门弟子",
}

const mockTimelineEvents: TimelineEvent[] = [
  {
    id: "evt_1",
    round: 0,
    nodeIndex: 0,
    actorId: "char_1",
    actorName: "张三",
    actionType: "pushPlot",
    content: "张三来到宗门门口报名",
    observableBy: ["char_1", "char_2"],
    impacts: [],
    timestamp: "2024-01-01T00:00:00.000Z",
  },
]

function buildMockScores(overrides: Partial<DirectorScore> = {}): DirectorScore {
  return {
    tension: 3,
    pace: 3,
    characterUtilization: 3,
    characterArc: 3,
    infoDensity: 3,
    emotionalResonance: 3,
    logicConsistency: 3,
    ...overrides,
  }
}

describe("shouldInjectEvent", () => {
  it("shouldInjectEvent 为 true 且有 injectEvent 时返回 true", () => {
    const eval_: DirectorEvaluation = {
      scores: buildMockScores({ tension: 2 }),
      totalScore: 2.5,
      highlights: ["亮点1"],
      issues: ["问题1"],
      suggestion: "建议增加冲突",
      shouldInjectEvent: true,
      injectEvent: "一位长老突然出现，质疑主角的身份。",
    }
    expect(shouldInjectEvent(eval_)).toBe(true)
  })

  it("shouldInjectEvent 为 false 时返回 false，即使有 injectEvent", () => {
    const eval_: DirectorEvaluation = {
      scores: buildMockScores(),
      totalScore: 3.0,
      highlights: ["亮点1"],
      issues: [],
      suggestion: "",
      shouldInjectEvent: false,
      injectEvent: "一位长老突然出现，质疑主角的身份。",
    }
    expect(shouldInjectEvent(eval_)).toBe(false)
  })

  it("shouldInjectEvent 为 true 但没有 injectEvent 时返回 false", () => {
    const eval_: DirectorEvaluation = {
      scores: buildMockScores({ tension: 2 }),
      totalScore: 2.0,
      highlights: ["亮点1"],
      issues: ["问题1"],
      suggestion: "建议增加冲突",
      shouldInjectEvent: true,
    }
    expect(shouldInjectEvent(eval_)).toBe(false)
  })

  it("totalScore < 3 且 shouldInjectEvent 为 true 且有 injectEvent 时返回 true", () => {
    const eval_: DirectorEvaluation = {
      scores: buildMockScores({ tension: 1, pace: 1, characterUtilization: 1 }),
      totalScore: 2.0,
      highlights: [],
      issues: ["剧情太拖沓", "张力不足"],
      suggestion: "剧情太拖沓，需要增加冲突",
      shouldInjectEvent: true,
      injectEvent: "意外事件发生",
    }
    expect(shouldInjectEvent(eval_)).toBe(true)
  })

  it("totalScore >= 3 时 shouldInjectEvent 应为 false，返回 false", () => {
    const eval_: DirectorEvaluation = {
      scores: buildMockScores({ tension: 4 }),
      totalScore: 3.5,
      highlights: ["节奏紧凑", "角色鲜明"],
      issues: [],
      suggestion: "保持当前节奏",
      shouldInjectEvent: false,
    }
    expect(shouldInjectEvent(eval_)).toBe(false)
  })
})

describe("directorEvaluate", () => {
  it("LLM 返回有效 JSON 时应正确解析 7 维度评分并计算总分", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    vi.mocked(streamChat).mockImplementationOnce(
      (_config, _messages, callbacks) => {
        callbacks.onToken(
          JSON.stringify({
            scores: {
              tension: 2,
              pace: 2,
              characterUtilization: 3,
              characterArc: 2,
              infoDensity: 2,
              emotionalResonance: 2,
              logicConsistency: 3,
            },
            totalScore: 2.29,
            highlights: ["角色互动自然"],
            issues: ["节奏偏慢", "张力不足"],
            suggestion: "当前节点节奏偏慢，建议增加冲突事件提升张力",
            shouldInjectEvent: true,
            injectEvent: "一位神秘长老突然出现，当众质疑主角的身份来历。",
          }),
        )
        callbacks.onDone()
        return Promise.resolve()
      },
    )

    const result = await directorEvaluate({
      node: mockNode,
      nodeTimelineEvents: mockTimelineEvents,
      worldRules: "这是一个玄幻世界",
      llmConfig: mockLlmConfig,
    })

    expect(result.scores.tension).toBe(2)
    expect(result.scores.pace).toBe(2)
    expect(result.scores.characterUtilization).toBe(3)
    expect(result.scores.characterArc).toBe(2)
    expect(result.scores.infoDensity).toBe(2)
    expect(result.scores.emotionalResonance).toBe(2)
    expect(result.scores.logicConsistency).toBe(3)
    expect(result.totalScore).toBeCloseTo(
      (2 + 2 + 3 + 2 + 2 + 2 + 3) / 7,
      2,
    )
    expect(result.highlights).toEqual(["角色互动自然"])
    expect(result.issues).toEqual(["节奏偏慢", "张力不足"])
    expect(result.suggestion).toBe(
      "当前节点节奏偏慢，建议增加冲突事件提升张力",
    )
    expect(result.shouldInjectEvent).toBe(true)
    expect(result.injectEvent).toBe(
      "一位神秘长老突然出现，当众质疑主角的身份来历。",
    )
  })

  it("LLM 未返回 totalScore 时应自动计算 7 项平均", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    vi.mocked(streamChat).mockImplementationOnce(
      (_config, _messages, callbacks) => {
        callbacks.onToken(
          JSON.stringify({
            scores: {
              tension: 4,
              pace: 5,
              characterUtilization: 4,
              characterArc: 5,
              infoDensity: 4,
              emotionalResonance: 5,
              logicConsistency: 4,
            },
            highlights: ["节奏紧凑", "角色弧光完整"],
            issues: [],
            suggestion: "保持当前节奏和质量",
            shouldInjectEvent: false,
          }),
        )
        callbacks.onDone()
        return Promise.resolve()
      },
    )

    const result = await directorEvaluate({
      node: mockNode,
      nodeTimelineEvents: mockTimelineEvents,
      worldRules: "这是一个玄幻世界",
      llmConfig: mockLlmConfig,
    })

    const expectedTotal = (4 + 5 + 4 + 5 + 4 + 5 + 4) / 7
    expect(result.totalScore).toBeCloseTo(expectedTotal, 2)
  })

  it("LLM 返回带 markdown 代码块的 JSON 时也能解析", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    vi.mocked(streamChat).mockImplementationOnce(
      (_config, _messages, callbacks) => {
        callbacks.onToken(
          "```json\n" +
            JSON.stringify({
              scores: {
                tension: 4,
                pace: 3,
                characterUtilization: 4,
                characterArc: 4,
                infoDensity: 3,
                emotionalResonance: 4,
                logicConsistency: 4,
              },
              totalScore: 3.71,
              highlights: ["节奏不错", "角色塑造成功"],
              issues: [],
              suggestion: "节奏不错",
              shouldInjectEvent: false,
            }) +
            "\n```",
        )
        callbacks.onDone()
        return Promise.resolve()
      },
    )

    const result = await directorEvaluate({
      node: mockNode,
      nodeTimelineEvents: mockTimelineEvents,
      worldRules: "这是一个玄幻世界",
      llmConfig: mockLlmConfig,
    })

    expect(result.scores.tension).toBe(4)
    expect(result.scores.pace).toBe(3)
    expect(result.scores.characterUtilization).toBe(4)
    expect(result.scores.characterArc).toBe(4)
    expect(result.scores.infoDensity).toBe(3)
    expect(result.scores.emotionalResonance).toBe(4)
    expect(result.scores.logicConsistency).toBe(4)
    expect(result.highlights).toEqual(["节奏不错", "角色塑造成功"])
    expect(result.suggestion).toBe("节奏不错")
    expect(result.shouldInjectEvent).toBe(false)
    expect(result.injectEvent).toBeUndefined()
  })

  it("LLM 失败时应向上抛出错误而非伪造默认 3.0 评分（DEF-W2-079）", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    vi.mocked(streamChat).mockImplementationOnce(
      (_config, _messages, callbacks) => {
        callbacks.onError(new Error("网络连接失败"))
        return Promise.resolve()
      },
    )

    await expect(
      directorEvaluate({
        node: mockNode,
        nodeTimelineEvents: mockTimelineEvents,
        worldRules: "这是一个玄幻世界",
        llmConfig: mockLlmConfig,
      }),
    ).rejects.toThrow("网络连接失败")
  })

  it("LLM 返回无效 JSON 时应抛出解析错误（DEF-W2-079）", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    vi.mocked(streamChat).mockImplementationOnce(
      (_config, _messages, callbacks) => {
        callbacks.onToken("这不是一个有效的 JSON，只是一段评价文字。")
        callbacks.onDone()
        return Promise.resolve()
      },
    )

    await expect(
      directorEvaluate({
        node: mockNode,
        nodeTimelineEvents: mockTimelineEvents,
        worldRules: "这是一个玄幻世界",
        llmConfig: mockLlmConfig,
      }),
    ).rejects.toThrow("no parseable JSON")
  })

  it("各维度分数超出范围时应钳制到 1-5 并取整", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    vi.mocked(streamChat).mockImplementationOnce(
      (_config, _messages, callbacks) => {
        callbacks.onToken(
          JSON.stringify({
            scores: {
              tension: 10,
              pace: -1,
              characterUtilization: 5.6,
              characterArc: 2.3,
              infoDensity: 100,
              emotionalResonance: 0,
              logicConsistency: 3.7,
            },
            highlights: [],
            issues: [],
            suggestion: "",
            shouldInjectEvent: false,
          }),
        )
        callbacks.onDone()
        return Promise.resolve()
      },
    )

    const result = await directorEvaluate({
      node: mockNode,
      nodeTimelineEvents: mockTimelineEvents,
      worldRules: "这是一个玄幻世界",
      llmConfig: mockLlmConfig,
    })

    expect(result.scores.tension).toBe(5)
    expect(result.scores.pace).toBe(1)
    expect(result.scores.characterUtilization).toBe(5)
    expect(result.scores.characterArc).toBe(2)
    expect(result.scores.infoDensity).toBe(5)
    expect(result.scores.emotionalResonance).toBe(1)
    expect(result.scores.logicConsistency).toBe(4)
  })

  it("highlights 和 issues 不是数组时应容错为空数组", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    vi.mocked(streamChat).mockImplementationOnce(
      (_config, _messages, callbacks) => {
        callbacks.onToken(
          JSON.stringify({
            scores: buildMockScores(),
            totalScore: 3.0,
            highlights: "这是亮点",
            issues: 123,
            suggestion: "测试容错",
            shouldInjectEvent: false,
          }),
        )
        callbacks.onDone()
        return Promise.resolve()
      },
    )

    const result = await directorEvaluate({
      node: mockNode,
      nodeTimelineEvents: mockTimelineEvents,
      worldRules: "这是一个玄幻世界",
      llmConfig: mockLlmConfig,
    })

    expect(result.highlights).toEqual([])
    expect(result.issues).toEqual([])
  })
})

describe("directorEvaluate 提示词与解析兜底", () => {
  it("节点无预期结果且无事件时，用户提示词回退到占位文案", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    let userPrompt = ""
    vi.mocked(streamChat).mockImplementationOnce((_config, messages, callbacks) => {
      userPrompt = String(messages[1].content)
      callbacks.onToken(
        JSON.stringify({
          scores: buildMockScores(),
          suggestion: "保持",
          shouldInjectEvent: false,
        }),
      )
      callbacks.onDone()
      return Promise.resolve()
    })

    const result = await directorEvaluate({
      node: { ...mockNode, expectedOutcome: "" },
      nodeTimelineEvents: [],
      worldRules: "这是一个玄幻世界",
      llmConfig: mockLlmConfig,
    })

    // 空 expectedOutcome 落 `|| "无"`；空事件列表落 `|| "（无事件）"`
    expect(userPrompt).toContain("预期结果：无")
    expect(userPrompt).toContain("（无事件）")
    expect(userPrompt).not.toContain("预期结果：无无")
    expect(result.suggestion).toBe("保持")
  })

  it("LLM 输出夹带叙述文本时，抽取最外层 JSON 对象解析", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    vi.mocked(streamChat).mockImplementationOnce((_config, _messages, callbacks) => {
      callbacks.onToken(
        "以下是本节点的评估结果，请查收：" +
          JSON.stringify({
            scores: buildMockScores({ tension: 5, pace: 4 }),
            totalScore: 4.5,
            highlights: ["张力充足"],
            issues: [],
            suggestion: "保持张力",
            shouldInjectEvent: false,
          }) +
          " 以上。",
      )
      callbacks.onDone()
      return Promise.resolve()
    })

    const result = await directorEvaluate({
      node: mockNode,
      nodeTimelineEvents: mockTimelineEvents,
      worldRules: "这是一个玄幻世界",
      llmConfig: mockLlmConfig,
    })

    // 前后夹带散文，既非合法 JSON 也非代码块，只能靠 `{...}` 兜底抽取
    expect(result.scores.tension).toBe(5)
    expect(result.scores.pace).toBe(4)
    expect(result.totalScore).toBe(4.5)
    expect(result.highlights).toEqual(["张力充足"])
    expect(result.suggestion).toBe("保持张力")
  })

  it("signal 已中止时应抛出 aborted 错误（调用前与流中中止均不采用输出，DEF-W2-079）", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      directorEvaluate({
        node: mockNode,
        nodeTimelineEvents: mockTimelineEvents,
        worldRules: "这是一个玄幻世界",
        llmConfig: mockLlmConfig,
        signal: preAborted.signal,
      }),
    ).rejects.toThrow("aborted")

    const midController = new AbortController()
    vi.mocked(streamChat).mockImplementationOnce((_config, _messages, callbacks) => {
      callbacks.onToken(
        JSON.stringify({
          scores: buildMockScores({ tension: 5 }),
          totalScore: 5,
          highlights: ["不应采用"],
        }),
      )
      midController.abort()
      callbacks.onDone()
      return Promise.resolve()
    })

    await expect(
      directorEvaluate({
        node: mockNode,
        nodeTimelineEvents: mockTimelineEvents,
        worldRules: "这是一个玄幻世界",
        llmConfig: mockLlmConfig,
        signal: midController.signal,
      }),
    ).rejects.toThrow("aborted")
  })

  it("scores 缺失时各维度回退默认分，suggestion 缺失时为空串", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    vi.mocked(streamChat).mockImplementationOnce((_config, _messages, callbacks) => {
      callbacks.onToken(
        JSON.stringify({
          highlights: ["只有亮点"],
          issues: [],
          shouldInjectEvent: false,
        }),
      )
      callbacks.onDone()
      return Promise.resolve()
    })

    const result = await directorEvaluate({
      node: mockNode,
      nodeTimelineEvents: mockTimelineEvents,
      worldRules: "这是一个玄幻世界",
      llmConfig: mockLlmConfig,
    })

    expect(result.scores).toEqual(buildMockScores())
    expect(result.totalScore).toBe(3)
    expect(result.highlights).toEqual(["只有亮点"])
    expect(result.suggestion).toBe("")
  })

  it("DEF-W2-079: 非有限分数（NaN / Infinity）与非法 totalScore 不得污染评估结果", async () => {
    const { streamChat } = await import("@/lib/llm-client")
    vi.mocked(streamChat).mockImplementationOnce((_config, _messages, callbacks) => {
      callbacks.onToken('{"placeholder":true}')
      callbacks.onDone()
      return Promise.resolve()
    })
    const parseSpy = vi.spyOn(JSON, "parse").mockReturnValueOnce({
      scores: {
        tension: Number.NaN,
        pace: Number.POSITIVE_INFINITY,
        characterUtilization: Number.NEGATIVE_INFINITY,
        characterArc: "NaN",
        infoDensity: 4,
        emotionalResonance: 4,
        logicConsistency: 4,
      },
      totalScore: Number.NaN,
      highlights: [],
      issues: [],
      suggestion: "ok",
      shouldInjectEvent: false,
    })
    try {
      const result = await directorEvaluate({
        node: mockNode,
        nodeTimelineEvents: mockTimelineEvents,
        worldRules: "这是一个玄幻世界",
        llmConfig: mockLlmConfig,
      })
      expect(Number.isFinite(result.scores.tension)).toBe(true)
      expect(result.scores.tension).toBe(3)
      expect(result.scores.pace).toBe(3)
      expect(result.scores.characterUtilization).toBe(3)
      expect(result.scores.characterArc).toBe(3)
      expect(Number.isFinite(result.totalScore)).toBe(true)
      expect(result.totalScore).toBeGreaterThanOrEqual(1)
      expect(result.totalScore).toBeLessThanOrEqual(5)
    } finally {
      parseSpy.mockRestore()
    }
  })

  it("覆盖坏代码块回退、坏对象抽取失败与非对象 JSON 根节点拒绝分支", async () => {
    const { streamChat } = await import("@/lib/llm-client")

    // 1) 代码块内 JSON 损坏但后续对象合法 → 命中 code block catch 后由对象扫描恢复
    vi.mocked(streamChat).mockImplementationOnce((_config, _messages, callbacks) => {
      callbacks.onToken('```json\nnot-valid-json\n```\n{"scores":{"tension":4,"pace":4,"characterUtilization":4,"characterArc":4,"infoDensity":4,"emotionalResonance":4,"logicConsistency":4},"highlights":["ok"],"issues":[],"suggestion":"ok","shouldInjectEvent":false}')
      callbacks.onDone()
      return Promise.resolve()
    })
    const recovered = await directorEvaluate({
      node: mockNode,
      nodeTimelineEvents: mockTimelineEvents,
      worldRules: "这是一个玄幻世界",
      llmConfig: mockLlmConfig,
    })
    expect(recovered.scores.tension).toBe(4)

    // 2) 花括号对象损坏 → 命中 object scan catch 并抛出 no parseable JSON
    vi.mocked(streamChat).mockImplementationOnce((_config, _messages, callbacks) => {
      callbacks.onToken("说明文字 {not: valid json} 结束")
      callbacks.onDone()
      return Promise.resolve()
    })
    await expect(
      directorEvaluate({
        node: mockNode,
        nodeTimelineEvents: mockTimelineEvents,
        worldRules: "这是一个玄幻世界",
        llmConfig: mockLlmConfig,
      }),
    ).rejects.toThrow("no parseable JSON")

    // 3) 合法 JSON 但根节点为数组 → 命中非对象根节点守卫并记录告警
    vi.mocked(streamChat).mockImplementationOnce((_config, _messages, callbacks) => {
      callbacks.onToken("[1, 2, 3]")
      callbacks.onDone()
      return Promise.resolve()
    })
    await expect(
      directorEvaluate({
        node: mockNode,
        nodeTimelineEvents: mockTimelineEvents,
        worldRules: "这是一个玄幻世界",
        llmConfig: mockLlmConfig,
      }),
    ).rejects.toThrow("root must be an object")
  })
})
