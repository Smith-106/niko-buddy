import { logger, toErrorMessage } from "@/lib/utils"
import type { ContextBudget } from "@/lib/context-budget"
import type { EmbeddingConfig, LlmConfig, NovelConfig, RerankConfig, RevisionFeedbackWindowConfig } from "@/types/app-config"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { WorkflowConfig } from "../control-plane/workflow-config-store"

/**
 * 上下文数据源抽象层
 * 用于统一管理和加载各种上下文数据源
 */

/**
 * ContextGap.reason 的字面量联合类型 (IC-02: gaps 可靠语义)。
 * 定义在此处 (而非 context-engine.ts) 以避免 context-data-source → context-engine
 * 反向 import 加重循环依赖 (ARCH F-007)。context-engine.ts 的 ContextGap.reason
 * 复用此类型, recordGap 注入契约也用它, 使调用方传非 union 字符串时编译期报错。
 */
export type ContextGapReason = "budget_exceeded" | "tier_compressible" | "datasource_error" | "temporal_history_unavailable"

export type SourceTier = "protected" | "compressible"

export interface ContextGap {
  type: "compressed" | "truncated" | "load_failed" | "unavailable"
  ref: string
  reason: ContextGapReason
  originalLength: number
  retainedLength: number
}

/**
 * Per-build 隔离会话契约（R2-W06）：卸载模块级全局可变态，使并发 buildContextPack
 * 拥有独立 gaps / budget 槽位，零串包、零串行 mutex 阻塞。
 */
export interface ContextBuildSession {
  readonly gaps: ContextGap[]
  readonly budget: ContextBudget | null
  recordGap: (ref: string, reason?: ContextGapReason) => void
  recordTruncated: (ref: string, tier: SourceTier, originalLength: number, retainedLength: number) => void
  tieredSlice: (content: string, tier: SourceTier, cap: number, ref: string) => string
  collectGaps: () => ContextGap[]
}

/**
 * 上下文加载配置
 */
export interface ContextLoadContext {
  projectPath: string
  task: string
  chapterNumber?: number
  /**
   * LLM max context window (chars). TASK-007 (PERF-011): wired through from
   * useWikiStore.llmConfig.maxContextSize so computeContextBudget's adaptive
   * scaling (chapterAdaptiveScale) is live on the read path. Optional — when
   * absent, computeContextBudget falls back to DEFAULT_MAX_CTX (backward
   * compatible with callers that don't supply it).
   */
  maxContextSize?: number
  config: {
    recentSummaryWindow: number
    searchTopK: number
    snapshotLookback: number
    revisionFeedbackWindowConfig: RevisionFeedbackWindowConfig
  }
  /**
   * ISS-20260709-033: 已解析的 novel 配置（注入优先 / 缺省回退 store 的解析结果），
   * 供 build 内的二级加载函数（如社区摘要）复用，避免 lib 层再直读 UI store。
   */
  novelConfig?: NovelConfig
  /** R2-W06：按需透传的 llm / embedding / rerank 与离线模式配置，避免下游回退全局 store。 */
  llmConfig?: LlmConfig
  embeddingConfig?: EmbeddingConfig
  rerankConfig?: RerankConfig
  offlineMode?: boolean
  /** 参考包路径（显式传入时透传至搜索数据源与双轨检索）。 */
  referencePackPath?: string
  /** #169 Slot 2：透传已加载的工作流配置快照，避免检索层重复读盘。 */
  workflowConfig?: WorkflowConfig | null
  /** R2-W06：per-build 隔离会话（gaps + budget）。 */
  buildSession?: ContextBuildSession
  /**
   * DC-8 (odyssey-improve): optional gap recorder injected by buildContextPack.
   * Data sources call this in their `catch` block (instead of a bare `catch {}`)
   * so a failed load surfaces in `pack.gaps` (IC-02: every context omission
   * visible). No-op when absent (backward compatible with callers that don't
   * supply it — e.g. tests, direct DataSource.load invocations).
   */
  recordGap?: (ref: string, reason?: ContextGapReason) => void
  /**
   * TASK-006: per-build 懒加载快照共享闭包，供 cognitionTextDataSource 与
   * loadProjectionTexts（emotional_arc / resource_ledger）复用单次磁盘读取。
   */
  getSharedValidSnapshots?: () => Promise<readonly ChapterSnapshot[]>
}

/**
 * ISS-20260709-035: 类型化 DataSource 载荷契约。
 *
 * 替代裸字典（未知值 any）/ 纯未知字典：每个已知
 * 数据源 key 显式声明（全部可选，向后兼容缺失/未知 key）。继承
 * `Record<string, unknown>` 使未知扩展 key 仍可携带，且既有
 * `Record<string, unknown>` 生产者（DataSourceRegistry.loadAll）可直接传入。
 * 消费方一律经本契约访问，由入口收窄 helper 保证缺失/非 string → ""/[]
 *（与 any 时代字节级一致）。
 */
export interface ContextRawData extends Record<string, unknown> {
  snapshots?: {
    recentSummaries?: unknown
    previousChapterEnding?: unknown
    characterStates?: unknown
    foreshadowingSignals?: unknown
    timeline?: unknown
    recentStateDeltas?: unknown
  }
  outline?: unknown
  chapterOutline?: unknown
  volumeContext?: unknown
  storySimulationBinding?: unknown
  recentChapterContents?: unknown
  fallbackRecentSummaries?: unknown
  fallbackPreviousEnding?: unknown
  fallbackCharacterStates?: unknown
  fallbackForeshadowingStates?: unknown
  fallbackTimeline?: unknown
  relatedSettings?: unknown
  canonRules?: unknown
  writingStyle?: unknown
  voiceStyleGuide?: unknown
  searchResults?: unknown
  graphSearchResults?: unknown
  revisionFeedback?: unknown
  cognitionText?: unknown
  soulDoc?: unknown
  segmentSummaries?: unknown
}

/**
 * 数据源接口
 */
export interface DataSource<T> {
  name: string
  priority: number
  load(context: ContextLoadContext): Promise<T>
  fallback?(context: ContextLoadContext): Promise<T>
  /**
   * Optional lazy gate evaluated after primary sources finish.
   * When present and returning false, the registry skips `load()` and fills the default value.
   */
  shouldLoad?(loaded: Readonly<Record<string, unknown>>, context: ContextLoadContext): boolean
}

/**
 * 数据源加载结果
 */
interface DataSourceResult {
  name: string
  value: unknown
  error: Error | null
}

/**
 * 数据源注册器
 * 负责管理所有数据源的注册、加载和错误处理
 */
export class DataSourceRegistry {
  private sources: Map<string, DataSource<unknown>> = new Map()

  /**
   * 注册数据源
   */
  register<T>(source: DataSource<T>): void {
    this.sources.set(source.name, source)
  }

  /**
   * 批量注册数据源
   */
  registerAll(sources: DataSource<unknown>[]): void {
    for (const source of sources) {
      this.register(source)
    }
  }

  private async loadOne(source: DataSource<unknown>, context: ContextLoadContext): Promise<DataSourceResult> {
    try {
      const loadedValue = await source.load(context)
      const value = loadedValue === undefined || loadedValue === null
        ? this.getDefaultValue(source.name)
        : loadedValue
      return { name: source.name, value, error: null }
    } catch (error) {
      logger.warn("DataSource", `${source.name} failed to load`, { error: toErrorMessage(error) })
      context.recordGap?.(source.name, "datasource_error")

      // 尝试使用降级策略
      try {
        const fallbackValue = source.fallback
          ? await source.fallback(context)
          : this.getDefaultValue(source.name)
        return { name: source.name, value: fallbackValue, error: error as Error }
      } catch (fallbackError) {
        logger.warn("DataSource", `${source.name} fallback also failed`, { error: toErrorMessage(fallbackError) })
        return {
          name: source.name,
          value: this.getDefaultValue(source.name),
          error: fallbackError as Error,
        }
      }
    }
  }

  /**
   * 并发加载所有数据源
   * 单个数据源失败不会影响整体加载；声明了 shouldLoad 的降级源在主源完成后按需触发。
   */
  async loadAll(context: ContextLoadContext): Promise<Record<string, unknown>> {
    const sources = Array.from(this.sources.values())
    const primarySources: DataSource<unknown>[] = []
    const deferredSources: DataSource<unknown>[] = []
    for (const source of sources) {
      if (source.shouldLoad) deferredSources.push(source)
      else primarySources.push(source)
    }

    const primaryResults = await Promise.all(primarySources.map((source) => this.loadOne(source, context)))
    const acc: Record<string, unknown> = {}
    for (const { name, value } of primaryResults) {
      acc[name] = value
    }

    if (deferredSources.length > 0) {
      const toRun: DataSource<unknown>[] = []
      for (const source of deferredSources) {
        if (source.shouldLoad!(acc, context)) {
          toRun.push(source)
        } else {
          acc[source.name] = this.getDefaultValue(source.name)
        }
      }
      if (toRun.length > 0) {
        const deferredResults = await Promise.all(toRun.map((source) => this.loadOne(source, context)))
        for (const { name, value } of deferredResults) {
          acc[name] = value
        }
      }
    }

    return acc
  }

  /**
   * 获取数据源的默认值
   */
  private getDefaultValue(sourceName: string): unknown {
    const defaults: Record<string, unknown> = {
      outline: "",
      chapterOutline: "",
      volumeContext: "",
      snapshots: {
        recentSummaries: [],
        previousChapterEnding: "",
        characterStates: "",
        foreshadowingSignals: [],
        timeline: "",
      },
      recentChapterContents: [],
      fallbackRecentSummaries: [],
      fallbackPreviousEnding: "",
      fallbackCharacterStates: "",
      fallbackForeshadowingStates: "",
      fallbackTimeline: "",
      relatedSettings: "",
      canonRules: "",
      writingStyle: "",
      searchResults: "",
      graphSearchResults: "",
      revisionFeedback: [],
      cognitionText: "",
      soulDoc: "",
      characterAuras: "",
    }
    return defaults[sourceName] ?? null
  }

  /**
   * 获取已注册的数据源数量
   */
  size(): number {
    return this.sources.size
  }

  /**
   * 清空所有数据源
   */
  clear(): void {
    this.sources.clear()
  }
}
