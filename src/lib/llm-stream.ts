import * as llmClient from "./llm-client"
import type {
  ChatMessage,
  ResilientRequestOverrides,
  StreamCallbacks,
  StreamChatFailoverOptions,
} from "./llm-client"
import { logger } from "./utils"

type LlmConfig = Parameters<typeof llmClient.streamChat>[0]
export type ManagedStreamChatFn = typeof llmClient.streamChat

export interface ManagedStreamOptions {
  /** 调用方日志标签，未传自定义 onStatus 时用于输出状态变更日志 */
  source?: string
  /** 显式覆写 failover 开关；缺省时严格遵循 config.claudeCliFailoverEnabled ?? false（B-7） */
  failoverEnabled?: boolean
}

function withDefaultStatusLogger(callbacks: StreamCallbacks, source: string): StreamCallbacks {
  if (callbacks.onStatus) return callbacks
  return {
    ...callbacks,
    onStatus: (status) => {
      if (!status.startsWith("claude-cli:")) {
        logger.info(source, status)
      }
    },
  }
}

type BaseStreamFn = (
  config: LlmConfig,
  messages: ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: ResilientRequestOverrides,
  failoverOpts?: StreamChatFailoverOptions,
) => Promise<void>

/** 保留尾部可选参数的原始实参个数，避免未传 signal/requestOverrides 时被填充 undefined 破坏精确参数断言 */
function invokeStreamPreservingArity(
  fn: BaseStreamFn,
  config: LlmConfig,
  messages: ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: ResilientRequestOverrides,
  failoverOpts?: StreamChatFailoverOptions,
): Promise<void> {
  if (failoverOpts !== undefined) {
    return fn(config, messages, callbacks, signal, requestOverrides, failoverOpts)
  }
  if (requestOverrides !== undefined) {
    return fn(config, messages, callbacks, signal, requestOverrides)
  }
  if (signal !== undefined) {
    return fn(config, messages, callbacks, signal)
  }
  return fn(config, messages, callbacks)
}

/**
 * 统一受控流式调用门面（R5-A03）：
 * - `failoverEnabled`（或 `config?.claudeCliFailoverEnabled === true`）开启时路由到 `streamChatWithFailover`；
 * - 默认关闭时走 `streamChat`（严格遵守 B-7 成本边界，并兼容仅局部 mock `streamChat` 或传入 null config 的既有单测）；
 * - 缺省 `onStatus` 时自动写入结构化日志，避免故障切换或思考降级静默发生。
 */
export async function streamChatManaged(
  config: LlmConfig,
  messages: ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: ResilientRequestOverrides,
  options?: ManagedStreamOptions,
): Promise<void> {
  const wantFailover = options?.failoverEnabled ?? config?.claudeCliFailoverEnabled === true
  const effectiveCallbacks = withDefaultStatusLogger(callbacks, options?.source ?? "LlmStream")
  if (
    wantFailover &&
    "streamChatWithFailover" in llmClient &&
    typeof llmClient.streamChatWithFailover === "function"
  ) {
    const failoverOpts: StreamChatFailoverOptions | undefined =
      options?.failoverEnabled !== undefined ? { failoverEnabled: options.failoverEnabled } : undefined
    return invokeStreamPreservingArity(
      llmClient.streamChatWithFailover,
      config,
      messages,
      effectiveCallbacks,
      signal,
      requestOverrides,
      failoverOpts,
    )
  }
  return invokeStreamPreservingArity(
    llmClient.streamChat,
    config,
    messages,
    effectiveCallbacks,
    signal,
    requestOverrides,
  )
}

/** 为依赖注入（DI）默认参数生成带日志来源标签的受控流式函数 */
export function createManagedStreamChat(source: string): ManagedStreamChatFn {
  return (config, messages, callbacks, signal, requestOverrides) =>
    streamChatManaged(config, messages, callbacks, signal, requestOverrides, { source })
}
