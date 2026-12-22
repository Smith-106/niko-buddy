// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * provider-registry.spec.ts — T33 provider-registry / model-resolver 联合测试
 *
 * 测试范围:
 *   1. ProviderRegistry: 注册/查询/防重复/降级 legacy
 *   2. resolveRoleModel: 纯函数属性测试（`writingModel` 已删除后的新契约：
 *      writer / reviser 无项目配置字段 → 空串，由调用方回退会话模型）
 *   3. buildRoleModelMap / buildDefaultRoleModelMap
 *   4. NovelError 三分类 (retryable/content/fatal)
 *   5. Fallback 链解析
 *   6. TaskTier 复杂度路由
 *
 * @license MIT © Niko Buddy
 */

import { describe, it, expect, beforeEach } from "vitest"
import { ProviderRegistry } from "@/lib/llm/provider-registry"
import {
  resolveRoleModel,
  buildRoleModelMap,
  buildDefaultRoleModelMap,
  resolveTierModel,
  resolveTierRole,
  resolveFallbackChain,
  resolveJudgePool,
  resolveJudgePair,
  DEFAULT_JUDGE_POOL,
  isRetryableError,
  isContentError,
  classifyError,
  NovelError,
  RetryableError,
  ContentError,
  FatalError,
  type ProjectModelConfig,
  type RoleModelMap,
} from "@/test-helpers/eval/model-resolver"
import type { LlmConfig } from "@/stores/wiki-store"

// ============================================================================
// ProviderRegistry
// ============================================================================

describe("ProviderRegistry", () => {
  let registry: ProviderRegistry

  beforeEach(() => {
    registry = new ProviderRegistry()
  })

  it("register 和 get 正常", () => {
    registry.register({
      name: "test-provider",
      label: "Test Provider",
      buildBody: () => ({ test: true }),
      parseStream: () => "token",
      resolveUrl: () => "https://test.api/chat",
      resolveHeaders: () => ({ Authorization: "Bearer test" }),
    })

    const reg = registry.get("test-provider")
    expect(reg).toBeDefined()
    expect(reg!.name).toBe("test-provider")
    expect(reg!.label).toBe("Test Provider")
  })

  it("has 检查存在性", () => {
    expect(registry.has("test-provider")).toBe(false)
    registry.register({
      name: "test-provider",
      label: "Test",
      buildBody: () => ({}),
      parseStream: () => null,
      resolveUrl: () => "",
      resolveHeaders: () => ({}),
    })
    expect(registry.has("test-provider")).toBe(true)
  })

  it("重复注册抛出错误", () => {
    const def = {
      name: "dup-provider",
      label: "Dup",
      buildBody: () => ({}),
      parseStream: () => null,
      resolveUrl: () => "",
      resolveHeaders: () => ({}),
    }
    registry.register(def)
    expect(() => registry.register(def)).toThrow(/already registered/)
  })

  it("getRegisteredNames 返回保序注册名列表", () => {
    registry.register({
      name: "a", label: "A", buildBody: () => ({}), parseStream: () => null,
      resolveUrl: () => "", resolveHeaders: () => ({}),
    })
    registry.register({
      name: "b", label: "B", buildBody: () => ({}), parseStream: () => null,
      resolveUrl: () => "", resolveHeaders: () => ({}),
    })
    expect(registry.getRegisteredNames()).toEqual(["a", "b"])
  })

  it("getAll 返回所有注册项", () => {
    registry.register({
      name: "x", label: "X", buildBody: () => ({}), parseStream: () => null,
      resolveUrl: () => "", resolveHeaders: () => ({}),
    })
    registry.register({
      name: "y", label: "Y", buildBody: () => ({}), parseStream: () => null,
      resolveUrl: () => "", resolveHeaders: () => ({}),
    })
    expect(registry.getAll()).toHaveLength(2)
    expect(registry.getAll().map((r) => r.name)).toEqual(["x", "y"])
  })

  it("clear 清空所有项", () => {
    registry.register({
      name: "z", label: "Z", buildBody: () => ({}), parseStream: () => null,
      resolveUrl: () => "", resolveHeaders: () => ({}),
    })
    expect(registry.has("z")).toBe(true)
    registry.clear()
    expect(registry.has("z")).toBe(false)
  })

  it("未注册 provider 返回 undefined", () => {
    expect(registry.get("nonexistent")).toBeUndefined()
  })

  it("getProviderConfig 优先使用 registry 条目", () => {
    registry.register({
      name: "custom-registry",
      label: "Registry Test",
      buildBody: () => ({ registered: true }),
      parseStream: () => "registry-token",
      resolveUrl: () => "https://registry.test/chat",
      resolveHeaders: () => ({ "X-Registry": "true" }),
    })

    const config = {
      provider: "custom-registry" as LlmConfig["provider"],
      apiKey: "test",
      model: "test-model",
      ollamaUrl: "",
      customEndpoint: "https://registry.test",
      maxContextSize: 4096,
    }

    const result = registry.getProviderConfig(config)
    // url 来自 registry 的 resolveUrl
    expect(result.url).toBe("https://registry.test/chat")
    expect(result.headers["X-Registry"]).toBe("true")
    // 通过 buildBody 透传验证
    const body = result.buildBody(
      [{ role: "user", content: "hi" }],
    )
    expect(body).toEqual({ registered: true })
  })

  it("getProviderConfig 未注册时降级 legacy (使用现有 openai provider)", () => {
    // 不注册 openai，registry 为空 → 降级 legacy getProviderConfig
    const config = {
      provider: "openai" as LlmConfig["provider"],
      apiKey: "sk-test",
      model: "gpt-4",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 4096,
    }

    // 不应抛出，应返回 legacy provider config
    const result = registry.getProviderConfig(config)
    expect(result.url).toBe("https://api.openai.com/v1/chat/completions")
    expect(result.headers["Authorization"]).toBe("Bearer sk-test")
  })
})

// ============================================================================
// resolveRoleModel — 纯函数属性测试
// ============================================================================

describe("resolveRoleModel (纯函数)", () => {
  const empty: ProjectModelConfig = {}

  it("无配置时返回空字符串", () => {
    expect(resolveRoleModel("writer", empty)).toBe("")
    expect(resolveRoleModel("critic", empty)).toBe("")
    expect(resolveRoleModel("reviser", empty)).toBe("")
    expect(resolveRoleModel("arbiter", empty)).toBe("")
    expect(resolveRoleModel("judge", empty)).toBe("")
  })

  // TASK-009：`writingModel` 字段已从 NovelConfig / ProjectModelConfig 删除，
  // writer / reviser 在角色注册表里映射为 null（无项目配置字段），
  // resolveRoleModel 对这两个角色恒返回空串 —— 调用方据此回退到写作 / 会话模型。
  it("writer 没有项目配置字段——恒返回空串（writingModel 已删除）", () => {
    const config: ProjectModelConfig = { reviewModel: "claude-3" }
    expect(resolveRoleModel("writer", config)).toBe("")
  })

  it("writer 不被历史 writingModel 键复活（旧键仅剩惰性数据，不进解析链）", () => {
    // 旧配置可能仍带着 writingModel 键（老项目 JSON）。它不再是 ProjectModelConfig 的字段，
    // 也不得再被 resolveRoleModel 读取 —— 这里钉死「传了也不生效」。
    const legacy = { writingModel: "gpt-4", reviewModel: "claude-3" }
    expect(resolveRoleModel("writer", legacy)).toBe("")
    expect(resolveRoleModel("reviser", legacy)).toBe("")
    // 仍然绑字段的角色不受影响
    expect(resolveRoleModel("critic", legacy)).toBe("claude-3")
  })

  it("critic 使用 reviewModel", () => {
    const config: ProjectModelConfig = { reviewModel: "claude-3" }
    expect(resolveRoleModel("critic", config)).toBe("claude-3")
  })

  it("reviser 同样没有项目配置字段——恒返回空串，不再复用写作字段", () => {
    const config: ProjectModelConfig = { reviewModel: "claude-3" }
    expect(resolveRoleModel("reviser", config)).toBe("")
  })

  it("arbiter 使用 reviewModel", () => {
    const config: ProjectModelConfig = { reviewModel: "claude-3" }
    expect(resolveRoleModel("arbiter", config)).toBe("claude-3")
  })

  it("judge 使用 reviewModel", () => {
    const config: ProjectModelConfig = { reviewModel: "claude-3" }
    expect(resolveRoleModel("judge", config)).toBe("claude-3")
  })

  it("专用字段为空时不再降级到任何写作字段（fallback 链已删除）", () => {
    const config: ProjectModelConfig = {
      reviewModel: "",
    }
    // critic 的 reviewModel 为空 → 空串（旧行为是降级 writingModel，该兜底已随字段一起删除）
    expect(resolveRoleModel("critic", config)).toBe("")
    expect(resolveRoleModel("arbiter", config)).toBe("")
    expect(resolveRoleModel("judge", config)).toBe("")
  })

  it("纯函数属性：相同输入返回相同输出", () => {
    const config: ProjectModelConfig = {
      reviewModel: "claude-3",
    }
    const a = resolveRoleModel("critic", config)
    const b = resolveRoleModel("critic", config)
    expect(a).toBe(b)

    // 不同角色解析到不同结果：writer 无字段（空串）、critic 绑 reviewModel
    const writer = resolveRoleModel("writer", config)
    const critic = resolveRoleModel("critic", config)
    expect(writer).toBe("")
    expect(critic).toBe("claude-3")
    // 纯函数：不写回输入（无缓存、无副作用）
    expect(config).toEqual({ reviewModel: "claude-3" })
  })

  it("默认态（未配置任何角色字段）全部解析为空串——由调用方回退会话模型", () => {
    // TASK-009 之后「全角色单模型」不再是 resolveRoleModel 的职责：
    // 所有角色解析为空串 = 「没有项目级覆盖」，调用方（如 premium-execution）
    // 各自回退到**同一个**会话 / 写作模型，故行为仍等价于旧的全绑单模型。
    const config: ProjectModelConfig = {}
    for (const role of ["writer", "critic", "reviser", "arbiter", "judge"] as const) {
      expect(resolveRoleModel(role, config)).toBe("")
    }
    // 显式配置 reviewModel 时，只有绑该字段的三个角色被覆盖，写作侧保持「未配置」
    const withReview: ProjectModelConfig = { reviewModel: "same-model" }
    expect(resolveRoleModel("critic", withReview)).toBe("same-model")
    expect(resolveRoleModel("arbiter", withReview)).toBe("same-model")
    expect(resolveRoleModel("judge", withReview)).toBe("same-model")
    expect(resolveRoleModel("writer", withReview)).toBe("")
    expect(resolveRoleModel("reviser", withReview)).toBe("")
  })
})

// ============================================================================
// buildRoleModelMap / buildDefaultRoleModelMap
// ============================================================================

describe("buildRoleModelMap", () => {
  it("从 config 构建完整映射", () => {
    const config: ProjectModelConfig = {
      reviewModel: "claude-3",
    }
    const map = buildRoleModelMap(config)
    // 写作侧两个角色无项目配置字段 → 空串（调用方回退会话模型）
    expect(map.writer).toBe("")
    expect(map.reviser).toBe("")
    // 审稿侧三个角色绑定 reviewModel
    expect(map.critic).toBe("claude-3")
    expect(map.arbiter).toBe("claude-3")
    expect(map.judge).toBe("claude-3")
    // 映射键完整（RoleModelMap 全角色，无缺项）
    expect(Object.keys(map).sort()).toEqual(["arbiter", "critic", "judge", "reviser", "writer"])
  })

  it("空配置返回空字符串映射", () => {
    const map = buildRoleModelMap({})
    expect(map.writer).toBe("")
    expect(map.critic).toBe("")
    expect(map.reviser).toBe("")
    expect(map.arbiter).toBe("")
    expect(map.judge).toBe("")
  })
})

describe("buildDefaultRoleModelMap", () => {
  it("所有角色绑定同一模型", () => {
    const map = buildDefaultRoleModelMap("single-model")
    expect(map.writer).toBe("single-model")
    expect(map.critic).toBe("single-model")
    expect(map.reviser).toBe("single-model")
    expect(map.arbiter).toBe("single-model")
    expect(map.judge).toBe("single-model")
  })

  it("空字符串也一致", () => {
    const map = buildDefaultRoleModelMap("")
    expect(map.writer).toBe("")
    expect(map.critic).toBe("")
    expect(map.reviser).toBe("")
    expect(map.arbiter).toBe("")
    expect(map.judge).toBe("")
  })
})

// ============================================================================
// TaskTier 复杂度路由
// ============================================================================

describe("TaskTier 复杂度路由", () => {
  const modelMap: RoleModelMap = {
    writer: "gpt-4",
    critic: "claude-3",
    reviser: "gpt-4",
    arbiter: "claude-3",
    judge: "claude-3",
  }

  it("simple/standard/complex 使用 writer 模型", () => {
    expect(resolveTierModel("simple", modelMap)).toBe("gpt-4")
    expect(resolveTierModel("standard", modelMap)).toBe("gpt-4")
    expect(resolveTierModel("complex", modelMap)).toBe("gpt-4")
  })

  it("analysis 使用 critic 模型", () => {
    expect(resolveTierModel("analysis", modelMap)).toBe("claude-3")
  })

  it("resolveTierRole 返回正确角色", () => {
    expect(resolveTierRole("simple")).toBe("writer")
    expect(resolveTierRole("standard")).toBe("writer")
    expect(resolveTierRole("complex")).toBe("writer")
    expect(resolveTierRole("analysis")).toBe("critic")
  })
})

// ============================================================================
// NovelError 三分类
// ============================================================================

describe("NovelError 三分类", () => {
  it("RetryableError 的 kind 为 retryable", () => {
    const err = new RetryableError("connection timeout")
    expect(err).toBeInstanceOf(NovelError)
    expect(err).toBeInstanceOf(Error)
    expect(err.kind).toBe("retryable")
    expect(err.name).toBe("RetryableError")
    expect(err.message).toBe("connection timeout")
  })

  it("ContentError 的 kind 为 content", () => {
    const err = new ContentError("JSON parse failed")
    expect(err).toBeInstanceOf(NovelError)
    expect(err.kind).toBe("content")
    expect(err.name).toBe("ContentError")
  })

  it("FatalError 的 kind 为 fatal", () => {
    const err = new FatalError("invalid API key")
    expect(err).toBeInstanceOf(NovelError)
    expect(err.kind).toBe("fatal")
    expect(err.name).toBe("FatalError")
  })

  it("instanceof 链正确", () => {
    const retryable = new RetryableError("test")
    const content = new ContentError("test")
    const fatal = new FatalError("test")

    expect(retryable instanceof NovelError).toBe(true)
    expect(content instanceof NovelError).toBe(true)
    expect(fatal instanceof NovelError).toBe(true)

    expect(retryable instanceof RetryableError).toBe(true)
    expect(content instanceof ContentError).toBe(true)
    expect(fatal instanceof FatalError).toBe(true)
  })

  it("classifyError 分类正确", () => {
    expect(classifyError(new Error("timed out")).kind).toBe("retryable")
    expect(classifyError(new Error("network error")).kind).toBe("retryable")
    expect(classifyError(new Error("rate limit exceeded")).kind).toBe("retryable")
    expect(classifyError(new Error("connection lost")).kind).toBe("retryable")
    expect(classifyError("raw string")).toBeInstanceOf(RetryableError)

    expect(classifyError(new Error("JSON parse error")).kind).toBe("content")
    expect(classifyError(new Error("content policy violation")).kind).toBe("content")

    expect(classifyError(new Error("unauthorized")).kind).toBe("fatal")
    expect(classifyError(new Error("invalid api key")).kind).toBe("fatal")
  })

  it("classifyError 保留已分类 NovelError", () => {
    const original = new ContentError("already classified")
    const classified = classifyError(original)
    expect(classified).toBe(original)
    expect(classified.kind).toBe("content")
  })
})

// ============================================================================
// isRetryableError / isContentError
// ============================================================================

describe("isRetryableError / isContentError", () => {
  it("isRetryableError 识别 NovelError retryable", () => {
    expect(isRetryableError(new RetryableError("timeout"))).toBe(true)
    expect(isRetryableError(new ContentError("parse"))).toBe(false)
    expect(isRetryableError(new FatalError("auth"))).toBe(false)
  })

  it("isRetryableError 识别普通 Error 中的 retryable 关键词", () => {
    expect(isRetryableError(new Error("timed out"))).toBe(true)
    expect(isRetryableError(new Error("network error"))).toBe(true)
    expect(isRetryableError(new Error("rate limit"))).toBe(true)
    expect(isRetryableError(new Error("HTTP 429"))).toBe(true)
    expect(isRetryableError(new Error("generic error"))).toBe(false)
  })

  it("isContentError 识别 NovelError content", () => {
    expect(isContentError(new ContentError("parse"))).toBe(true)
    expect(isContentError(new RetryableError("timeout"))).toBe(false)
  })

  it("isContentError 识别普通 Error 中的 content 关键词", () => {
    expect(isContentError(new Error("JSON parse failed"))).toBe(true)
    expect(isContentError(new Error("解析失败"))).toBe(true)
    expect(isContentError(new Error("moderation flag"))).toBe(true)
    expect(isContentError(new Error("generic error"))).toBe(false)
  })
})

// ============================================================================
// Fallback 链解析
// ============================================================================

describe("Fallback 链解析", () => {
  const chain = {
    primary: "gpt-4",
    fallbacks: ["claude-3", "gemini-pro"],
    exhaustedAction: "checkpoint" as const,
    contentFailAction: "manual_review" as const,
  }

  it("attemptIndex=0 返回 primary 和全部 fallbacks", () => {
    const result = resolveFallbackChain(0, chain)
    expect(result.currentModel).toBe("gpt-4")
    expect(result.remainingFallbacks).toEqual(["claude-3", "gemini-pro"])
    expect(result.exhausted).toBe(false)
  })

  it("attemptIndex=1 返回第一个 fallback", () => {
    const result = resolveFallbackChain(1, chain)
    expect(result.currentModel).toBe("claude-3")
    expect(result.remainingFallbacks).toEqual(["gemini-pro"])
    expect(result.exhausted).toBe(false)
  })

  it("attemptIndex=2 返回第二个 fallback", () => {
    const result = resolveFallbackChain(2, chain)
    expect(result.currentModel).toBe("gemini-pro")
    expect(result.remainingFallbacks).toEqual([])
    expect(result.exhausted).toBe(false)
  })

  it("attemptIndex=3 链耗尽", () => {
    const result = resolveFallbackChain(3, chain)
    expect(result.currentModel).toBe("")
    expect(result.remainingFallbacks).toEqual([])
    expect(result.exhausted).toBe(true)
  })

  it("空 fallbacks 时 attemptIndex=0 正常，>=1 耗尽", () => {
    const noFallback = { ...chain, fallbacks: [] }
    const r0 = resolveFallbackChain(0, noFallback)
    expect(r0.currentModel).toBe("gpt-4")
    expect(r0.exhausted).toBe(false)

    const r1 = resolveFallbackChain(1, noFallback)
    expect(r1.currentModel).toBe("")
    expect(r1.exhausted).toBe(true)
  })
})

// ============================================================================
// 判官池路由（judgePool: [flash, ox] 语义，DEBT-20260828-t31b-01）
// ============================================================================

describe("判官池路由 (resolveJudgePool)", () => {
  const FLASH = "cpa-responses/deepseek-v4-flash"
  const OX = "cpa-responses/ox-alpha-free"

  it("DEFAULT_JUDGE_POOL 为 flash+ox 双异模型（T36 真实补验轮判官池）", () => {
    expect(DEFAULT_JUDGE_POOL).toEqual([FLASH, OX])
    // 异模型不变量：池内模型两两不同（判官池 ≥2 异模型来源）
    expect(new Set(DEFAULT_JUDGE_POOL).size).toBe(DEFAULT_JUDGE_POOL.length)
    expect(DEFAULT_JUDGE_POOL.length).toBeGreaterThanOrEqual(2)
  })

  it("显式 judgePool 配置优先：返回保序列表", () => {
    const pool = resolveJudgePool({ judgePool: [FLASH, OX] })
    expect(pool).toEqual([FLASH, OX])
  })

  it("显式 judgePool 保序去重 + 过滤空串", () => {
    const pool = resolveJudgePool({ judgePool: [FLASH, "", OX, FLASH] })
    expect(pool).toEqual([FLASH, OX])
  })

  it("无 judgePool 且无 fallbackChains → 单判官回退（现状向后兼容）", () => {
    const pool = resolveJudgePool({ reviewModel: "gpt-4-review" })
    expect(pool).toEqual(["gpt-4-review"])
  })

  it("无 judgePool 时由 fallbackChains.judge 派生（DEFAULT_PREMIUM_CONFIG 结构对齐）", () => {
    const pool = resolveJudgePool(
      { reviewModel: FLASH },
      {
        fallbackChains: {
          judge: {
            primary: OX,
            fallbacks: ["gpt-5"],
            exhaustedAction: "checkpoint",
            contentFailAction: "manual_review",
          },
        },
      },
    )
    // [roleJudge(FLASH), primary(OX), fallback(gpt-5)] 保序去重
    expect(pool).toEqual([FLASH, OX, "gpt-5"])
  })

  it("fallbackChains.judge.primary 与 roleJudge 相同 → 去重为单判官", () => {
    const pool = resolveJudgePool(
      { reviewModel: FLASH },
      {
        fallbackChains: {
          judge: { primary: FLASH, fallbacks: [], exhaustedAction: "checkpoint", contentFailAction: "manual_review" },
        },
      },
    )
    expect(pool).toEqual([FLASH])
  })

  it("roleJudge 为空且无任何配置 → 空池", () => {
    expect(resolveJudgePool({})).toEqual([])
  })
})

describe("双判官投影 (resolveJudgePair)", () => {
  const FLASH = "cpa-responses/deepseek-v4-flash"
  const OX = "cpa-responses/ox-alpha-free"

  it("池长度 ≥2 → 双异模型判官（judgeA ≠ judgeB）", () => {
    const { judgeA, judgeB } = resolveJudgePair([FLASH, OX])
    expect(judgeA).toBe(FLASH)
    expect(judgeB).toBe(OX)
    expect(judgeA).not.toBe(judgeB)
  })

  it("池长度 1 → 双判官同模型（现状回退）", () => {
    const { judgeA, judgeB } = resolveJudgePair(["gpt-4-review"])
    expect(judgeA).toBe("gpt-4-review")
    expect(judgeB).toBe("gpt-4-review")
  })

  it("池空 → 双空", () => {
    expect(resolveJudgePair([])).toEqual({ judgeA: "", judgeB: "" })
  })

  it("注册表默认池投影即 T36 双异模型判官臂（J1=flash, J2=ox）", () => {
    const { judgeA, judgeB } = resolveJudgePair(DEFAULT_JUDGE_POOL)
    expect(judgeA).toBe(FLASH)
    expect(judgeB).toBe(OX)
    expect(judgeA).not.toBe(judgeB)
  })
})

// ============================================================================
// 默认导出实例
// ============================================================================

describe("默认导出实例", () => {
  it("defaultRegistry 是 ProviderRegistry 实例且已完成全部内置 Provider 注册 (D3.4)", async () => {
    const { defaultRegistry, BUILTIN_PROVIDER_NAMES } = await import("@/lib/llm/provider-registry")
    expect(defaultRegistry).toBeInstanceOf(ProviderRegistry)
    expect(defaultRegistry.getRegisteredNames()).toEqual(expect.arrayContaining([...BUILTIN_PROVIDER_NAMES]))
    expect(defaultRegistry.getRegisteredNames().length).toBeGreaterThanOrEqual(11)

    const anthropic = defaultRegistry.getProviderConfig({
      provider: "anthropic",
      apiKey: "sk-ant-test",
      model: "claude-sonnet-4-6",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 200000,
    })
    expect(anthropic.url).toContain("api.anthropic.com")
    expect(typeof anthropic.buildHeaders).toBe("function")
    expect(typeof anthropic.parseToolDelta).toBe("function")
    expect(typeof anthropic.parseThinkingDelta).toBe("function")

    const google = defaultRegistry.getProviderConfig({
      provider: "google",
      apiKey: "AIza-test",
      model: "gemini-2.5-pro",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 1000000,
    })
    expect(google.url).toContain("generativelanguage.googleapis.com")
    expect(typeof google.parseToolDelta).toBe("function")
    expect(typeof google.extractUsage).toBe("function")
  })

  it("BUILTIN_PROVIDER_REGISTRATIONS 全部 11 项回调与 instantiateProviderRegistration buildHeaders / unknown provider 路径全覆盖", async () => {
    const {
      BUILTIN_PROVIDER_REGISTRATIONS,
      buildBuiltinProviderConfig,
      instantiateProviderRegistration,
    } = await import("@/lib/llm/builtin-providers")

    const baseCfg: LlmConfig = {
      provider: "openai",
      apiKey: "sk-test",
      model: "gpt-4o",
      ollamaUrl: "http://127.0.0.1:11434/v1",
      customEndpoint: "https://custom.example.com/v1",
      maxContextSize: 128000,
    }
    const msgs = [{ role: "user" as const, content: "hello" }]

    for (const reg of BUILTIN_PROVIDER_REGISTRATIONS) {
      const cfg = { ...baseCfg, provider: reg.name as LlmConfig["provider"] }
      if (reg.transport === "subprocess") {
        expect(() => reg.resolveUrl(cfg)).toThrow(/subprocess transport/)
        expect(() => reg.resolveHeaders(cfg)).toThrow(/subprocess transport/)
        expect(() => reg.buildBody(cfg, msgs)).toThrow(/subprocess transport/)
        expect(reg.parseStream("data: {}")).toBeNull()
        continue
      }
      expect(typeof reg.resolveUrl(cfg)).toBe("string")
      expect(reg.resolveHeaders(cfg)).toBeTruthy()
      expect(reg.buildBody(cfg, msgs)).toBeTruthy()
      expect(reg.parseStream("not-data")).toBeNull()
    }

    const withDynHeaders = instantiateProviderRegistration(
      {
        name: "dyn",
        label: "Dyn",
        resolveUrl: () => "https://dyn.example.com",
        resolveHeaders: () => ({ "Content-Type": "application/json" }),
        buildHeaders: (_cfg, body) => ({ "X-Body-Keys": String(Object.keys(body as object).length) }),
        buildBody: () => ({ ok: true }),
        parseStream: () => null,
      },
      baseCfg,
    )
    expect(withDynHeaders.buildHeaders?.({ a: 1 })).toEqual({ "X-Body-Keys": "1" })
    expect(() =>
      buildBuiltinProviderConfig({ ...baseCfg, provider: "unknown-x" as LlmConfig["provider"] }),
    ).toThrow("Unknown provider")
  })

  it("Wave 8D-2: 自定义子进程 Provider 经 defaultRegistry.register 多态接入 streamChat（无需改 llm-client.ts）", async () => {
    const { defaultRegistry } = await import("@/lib/llm/provider-registry")
    const { streamChat } = await import("@/lib/llm-client")

    const customName = `custom-subprocess-poly-${Date.now()}`
    const received: string[] = []
    let doneCalled = false

    defaultRegistry.register({
      name: customName,
      label: "Custom Subprocess Poly",
      transport: "subprocess",
      streamSubprocess: async (_cfg, _msgs, callbacks) => {
        callbacks.onToken("hello-")
        callbacks.onToken("poly")
        callbacks.onDone()
      },
      resolveUrl: () => "",
      resolveHeaders: () => ({}),
      buildBody: () => ({}),
      parseStream: () => null,
    })

    await streamChat(
      {
        provider: customName as LlmConfig["provider"],
        apiKey: "",
        model: "poly-1",
        ollamaUrl: "",
        customEndpoint: "",
        maxContextSize: 32000,
      },
      [{ role: "user", content: "ping" }],
      {
        onToken: (tok) => received.push(tok),
        onDone: () => { doneCalled = true },
        onError: (err) => { throw err },
      },
    )

    expect(received.join("")).toBe("hello-poly")
    expect(doneCalled).toBe(true)

    // Built-in subprocess & proxy providers expose polymorphic hooks on defaultRegistry
    expect(typeof defaultRegistry.get("claude-code")?.streamSubprocess).toBe("function")
    expect(typeof defaultRegistry.get("codex-cli")?.streamSubprocess).toBe("function")
    expect(typeof defaultRegistry.get("antigravity-cli")?.streamSubprocess).toBe("function")
    expect(typeof defaultRegistry.get("cursor-cli")?.prepareRuntimeConfig).toBe("function")

    // Third-party registered provider participates polymorphically in hasUsableLlm & resolvePromptCacheStrategy
    const { hasUsableLlm } = await import("@/lib/has-usable-llm")
    const { resolvePromptCacheStrategy } = await import("@/lib/llm-providers-shared")
    const dynHttpName = `custom-http-poly-${Date.now()}`
    defaultRegistry.register({
      name: dynHttpName,
      label: "Custom HTTP Poly",
      transport: "http",
      isUsable: (cfg) => cfg.model.startsWith("poly-"),
      promptCacheStrategy: "explicit",
      resolveUrl: () => "https://poly.example.com/v1/chat",
      resolveHeaders: () => ({ "Content-Type": "application/json" }),
      buildBody: () => ({}),
      parseStream: () => null,
    })
    expect(hasUsableLlm({ provider: dynHttpName as LlmConfig["provider"], apiKey: "", model: "poly-2" })).toBe(true)
    expect(hasUsableLlm({ provider: dynHttpName as LlmConfig["provider"], apiKey: "", model: "other" })).toBe(false)
    expect(resolvePromptCacheStrategy({ provider: dynHttpName as LlmConfig["provider"] })).toBe("explicit")
    expect(hasUsableLlm({ provider: customName as LlmConfig["provider"], apiKey: "", model: "" })).toBe(true)
  })
})