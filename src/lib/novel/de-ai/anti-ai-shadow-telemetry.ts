/**
 * anti-ai-shadow-telemetry.ts — T24-01 影子遥测接线（#34 ≥200 章累积钟）
 *
 * 定位：生产评审调用方层（runFullReviewWithSixDim）跑 mech 四因子仅供 sink 记录，
 *      **不并入 reviewResults/gate**——门裁语义零变更（影子模式）。
 *      强制态（四因子 findings 进 anti_ai 门）待 ≥200 章遥测数据验证后再接。
 *
 * node:fs 地雷隔离（ISS-020 同类）：AntiAiCandidatePool 的可选 FS 扫描路径已隔离至
 *      anti-ai-corpus-fs.ts（动态 import）。本模块继续用 **动态 import** 把池构造隔离到独立
 *      chunk，静态导入本模块不会拖入 node:fs（保 deep-chapter-generation 主链干净）。
 *      生产打包无需本地 docs/p0/corpus：loadCorpus() 默认直接加载随包内嵌语料与统计索引；
 *      仅当意外抛错时才被 try/catch 吞并降级为空语料模式（PL CV/熵正常算，n-gram/标点中性）。
 *
 * 内嵌语料与统计索引说明（P1-C 已闭环）：生产包已内置 60 条自研种子
 *      （anti-ai-seeds.generated.json，batch-20260821-001）与不可逆校准统计索引
 *      （anti-ai-calibrated-index.generated.json，聚合 1035 human + 400 ai 授权批次，零原文），
 *      脱离本地 docs/p0/corpus 亦可零 fs 产出非中性的 nGramOverlap 与 punctuationFingerprint 分值。
 */
import { combinePacks, runRuleStack } from "../governance/rule-stack"
import { composeCoreRulePacks } from "../packs/shared-text-features"
import { getAntiAiTelemetrySink, recordPoolReport } from "./anti-ai-telemetry-sink"
import type { AntiAiAnalysisReport } from "./anti-ai-candidate-pool"

// 池单例：undefined=未初始化, null=构造/载入失败, AntiAiCandidatePool=可用
type PoolLike = { analyze(text: string): AntiAiAnalysisReport; loadCorpus(): unknown | Promise<unknown> }
let _shadowPool: PoolLike | null | undefined
let _shadowPoolInitPromise: Promise<PoolLike | null> | null = null

/**
 * 影子遥测记录：fire-and-forget，永不抛、永不阻塞主评审流。
 * 仅当 F-34 同意（sink 已 init）且池可用时才真正记录。
 */
export async function recordAntiAiShadowTelemetry(
  content: string,
  chapterNumber: number | undefined,
): Promise<void> {
  const sink = getAntiAiTelemetrySink()
  if (!sink) return // F-34 未同意 → 不记
  const pool = await getShadowPool()
  if (!pool) return // 池构造失败 → 不记（非致命）

  let captured: AntiAiAnalysisReport | null = null
  const packs = composeCoreRulePacks({
    chapterContent: content,
    origin: "ai_draft",
    pool: pool as never, // PoolLike 满足 AntiAiPoolLike 的 analyze 契约
    onPoolReport: (r) => {
      captured = r
    },
  })
  // 跑规则栈触发 mech 包规则求值 → getPoolReport memo → onPoolReport 回调
  runRuleStack(combinePacks(packs), { isFinale: false })
  if (captured) {
    recordPoolReport(captured, {
      chapter: chapterNumber ?? 0,
      text: content,
    })
  }
}

/**
 * 获取生产共享内嵌反 AI 统计候选池（单飞惰性初始化，零 fs 加载内嵌 60 条种子 + 1035/400 校准索引）。
 * 供影子遥测与 review-adapter 跨模态协同门控共用。
 */
export async function getBuiltInAntiAiPool(): Promise<PoolLike | null> {
  return getShadowPool()
}

/** 动态 import 池模块（隔离 node:fs），best-effort 单飞构造 + 异步载入语料。 */
async function getShadowPool(): Promise<PoolLike | null> {
  if (_shadowPool !== undefined) return _shadowPool
  _shadowPoolInitPromise ??= (async (): Promise<PoolLike | null> => {
    try {
      const mod = await import("./anti-ai-candidate-pool")
      const pool = new mod.AntiAiCandidatePool()
      try {
        await pool.loadCorpus() // 生产默认加载内嵌 60 条种子 + 1035/400 不可逆校准统计索引（零 fs）
      } catch {
        /* 异常兜底：语料不可用时池仍可 analyze（PL/熵正常，n-gram/标点中性） */
      }
      _shadowPool = pool as PoolLike
    } catch {
      _shadowPool = null // 模块 import/构造失败（node:fs 不可达）→ 永久降级
    }
    return _shadowPool
  })().finally(() => {
    _shadowPoolInitPromise = null
  })
  return _shadowPoolInitPromise
}

/** 仅测试用：重置池单例与单飞初始化锁。 */
export function __resetShadowPoolForTest(): void {
  _shadowPool = undefined
  _shadowPoolInitPromise = null
}
