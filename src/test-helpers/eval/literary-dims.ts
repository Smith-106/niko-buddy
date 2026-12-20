/**
 * literary-dims.ts — T22 文学提升维（offline-eval / Track B / L9 书稿质量评估辅助模块）
 *
 * 定位（P1-E / P1-3 收口迁移至 `src/test-helpers/eval/`）：
 *   从 `src/lib/novel/review/audit-taxonomy.ts` 迁出：生产 37 维核心审计注册表与查询函数留在
 *   `src/lib/novel/review/audit-taxonomy.ts`，本模块承接零生产消费者的文学提升维（LITERARY_DIMS），
 *   供离线评测与命名空间互斥契约测试消费。
 *
 * 与 37 维无重叠保证:
 *   1. 命名空间互斥: LiteraryDimId 与 AuditDimensionId 类型不交叉
 *   2. 关注层面不同: 37 维检测"有无问题"，文学维评估"有多好"
 *   3. 对照表: 详见 docs/decision-log/2026-08-21-t22-audit-taxonomy.md
 *
 * 机械层零模型调用 (ADR-19): 本文件只含纯数据常量与类型契约，
 * 无 IO / 无网络 / 无模型调用 / 无 Tauri 命令调用。
 *
 * @license MIT © Niko Buddy
 */

/** 文学提升维 ID (独立于 37 维)。 */
export type LiteraryDimId =
  | "payoff_closure"             // 爽点闭环
  | "arc_consistency"            // 弧光一致性
  | "hook_strength"              // 钩子强度
  | "significant_detail"         // 显著细节
  | "emotional_resonance"        // 情绪共鸣

export interface LiteraryDimDefinition {
  /** 文学维唯一 ID。 */
  id: LiteraryDimId
  /** 人类可读标签。 */
  label: string
  /** 维度描述。 */
  description: string
  /** 评估检查项。 */
  checks: string[]
}

// ============================================================================
// LITERARY_DIMS — 文学提升维 (独立于 37 维，≥4)
// ============================================================================

/**
 * 文学提升维 — 独立于 37 维审计注册表，用于 Track B / L9 书稿质量评估。
 */
export const LITERARY_DIMS: Record<LiteraryDimId, LiteraryDimDefinition> = {
  payoff_closure: {
    id: "payoff_closure",
    label: "爽点闭环",
    description: "评估爽点（压抑-释放链）是否完成闭环，读者获得完整的情绪释放体验。",
    checks: [
      "压抑是否有足够的累积强度",
      "释放是否有具体的动作/对话/事件",
      "闭环后是否有余韵（非立即进入下一场景）",
      "闭环是否服务于角色成长而非单纯爽",
    ],
  },
  arc_consistency: {
    id: "arc_consistency",
    label: "弧光一致性",
    description: "评估角色弧线在全卷/全书层面的连贯性和成长轨迹的可信度。",
    checks: [
      "角色弧线是否有明确的起点和终点",
      "弧线转变是否在全卷分布合理",
      "弧线主题是否与全书主题共振",
      "多角色弧线是否有机交织",
    ],
  },
  hook_strength: {
    id: "hook_strength",
    label: "钩子强度",
    description: "评估章节末尾钩子的情感冲击力和读者继续阅读的迫切感。",
    checks: [
      "钩子是否击中人性的核心欲望（好奇/恐惧/共情/正义）",
      "钩子是否与全书主线直接相关",
      "钩子是否留有合理的信息缺口",
      "钩子是否被后续章节有效承接",
    ],
  },
  significant_detail: {
    id: "significant_detail",
    label: "显著细节",
    description: "评估作品中令人印象深刻的细节密度，这些细节是读者记忆和传播的锚点。",
    checks: [
      "是否存在可被读者记住的'金句'或标志性场景",
      "细节是否服务于角色塑造或主题表达",
      "细节是否具有不可替代性（换一个故事就不成立）",
      "细节密度是否在关键场景中更高",
    ],
  },
  emotional_resonance: {
    id: "emotional_resonance",
    label: "情绪共鸣",
    description: "评估作品引发读者共情的深度和持久度，超越即时爽感的深层情感链接。",
    checks: [
      "角色困境是否具有普遍人类经验的基础",
      "情绪渲染是否克制而非煽情",
      "读者是否能从角色身上看到自己",
      "情绪记忆是否在阅读后仍然持续",
    ],
  },
}

/** 文学提升维 ID 列表 (保序)。 */
export const ALL_LITERARY_DIM_IDS: LiteraryDimId[] = [
  "payoff_closure",
  "arc_consistency",
  "hook_strength",
  "significant_detail",
  "emotional_resonance",
]
