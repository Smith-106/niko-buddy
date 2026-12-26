// M10-2 切片：review-adapter prompt 纯组装块（单轮收敛）。
// 内容：门控键解析（CORR108 legacy 常量 + resolveReviewGateKey）/ 审查维度与阶段常量 /
// 章节分段（splitChapterForReview，ISS-20260711-001 截断语义）/ canon 模态上下文 /
// buildReviewPrompt / 题材激活段（buildGenreActivationSection）。
// 纯函数零 IO 零 LLM；依赖均为 review-adapter 原有依赖，未引入新依赖。
// review-adapter.ts 经同目录 import + re-export 保对外 import 面（符号名与签名不变）。

import i18n from "@/i18n"
import { contextPackToPrompt, type ContextPack } from "../context/context-engine"
import type { TemporalFact } from "../memory/temporal-memory"
import { sliceChapterForReview } from "../chapter/chapter-window"
import { buildStyle07ReviewPromptFragment } from "./style07-immersion"
// T24 (TASK-P3-24): 审查 type → 门控键映射改读 T22 GATE_MAPPING（唯一真源）。
// getGateForDimension / ALL_AUDIT_DIMENSION_IDS 均为 audit-taxonomy 纯常量/纯函数
// 导出，零 IO 零 LLM，不破坏本模块依赖纪律。
import {
  ALL_AUDIT_DIMENSION_IDS,
  AUDIT_TAXONOMY,
  GATE_MAPPING,
  getAllAuditDimensions,
  getGateForDimension,
  selectAuditDimensions,
  type AuditDimensionDefinition,
  type AuditDimensionId,
  type GateKey,
} from "./audit-taxonomy"

// ==========================================================================
// T24 (TASK-P3-24): 审查 type → 门控键解析（改读 T22 GATE_MAPPING，唯一真源）
// ==========================================================================

/**
 * CORR-108 历史对照常量（原 deep-chapter-generation.ts CONSISTENCY_REVIEW_TYPES /
 * ANTI_AI_REVIEW_TYPES 硬编码集，CORR-108 overall 裁定修复所依赖的 type→gate
 * 归类口径）。T24 后 37 维 id 归类走 GATE_MAPPING（上方 resolveReviewGateKey），
 * 本两常量仅作 legacy alias 对照保留防丢失历史口径（任务要求：CORR-108 映射
 * 保留为代码常量）；deep-chapter-generation.resolveDecisionGateKey 运行时消费方
 * 迁移由其后续任务承接（不在 T24 文件范围）。
 */
export const CORR108_LEGACY_CONSISTENCY_REVIEW_TYPES: readonly string[] = [
  "consistency",
  "character_consistency",
  "timeline",
  "foreshadowing",
  "setting",
  "consistency_mechanical",
  // §GAP-88-01 (ainovel chapter_contract 写后核对): 契约 finding type 归
  // consistency 门 — 与 audit-taxonomy GATE_MAPPING.quality 的 quality 门三维
  // (thrill_density/pacing_tension/reading_power) 无隶属冲突。
  "contract",
]

/** CORR-108 历史对照常量（anti-AI legacy alias 集，见上注）。 */
export const CORR108_LEGACY_ANTI_AI_REVIEW_TYPES: readonly string[] = [
  "anti_ai",
  "style",
  "de_ai",
  "slop",
]

const AUDIT_DIMENSION_ID_SET: ReadonlySet<string> = new Set<string>(ALL_AUDIT_DIMENSION_IDS)

/**
 * 生产者 type 别名 → T22 37 维注册表规范 id 的前置归一表（只登记已知生产者别名）。
 *
 * 现存唯一别名：review-adapter 机械层 `detectCharacterActions` 产 raw type
 * `character_behavior`，其机械信号在 T22 注册表里的规范 id 是 `behavioral_repetition`
 * （gate anti_ai = P1，severity warning，detectionMethod mechanical）。别名本身未注册，
 * 若不归一会落到 quality 缺省：P1 finding 混进 P2 的题材级 warn→fail 计数，同时 P1
 * 看起来是干净的（finding 挂在 P2 名下）。
 *
 * 本表只做身份归一，**不**携带门控键 —— 门归属恒定由 GATE_MAPPING（唯一真源，经
 * getGateForDimension）决定，别名不硬编码自己属于哪个门。表内目标 id 必须已注册，
 * 注册关系由 review-adapter.spec.ts 独立钉住（别名非规范 / 目标已注册且归 anti_ai）。
 *
 * 只翻译本表列出的别名：未列出的 type 原样进入既有解析序（registered → CORR108
 * legacy consistency → CORR108 legacy anti_ai → quality 缺省）。
 */
const PRODUCER_TYPE_ALIASES: Readonly<Record<string, AuditDimensionId>> = {
  character_behavior: "behavioral_repetition",
  // R2-W05：StateDelta 轻检属于角色状态与存亡一致性检查，归位 P0 consistency 门（不再落默认 quality 门）。
  state_delta_light_check: "character_consistency",
}

/**
 * 解析审查 finding type → 三门控键（consistency / anti_ai / quality）。
 *
 * 解析序（与 CORR-108 时代 resolveDecisionGateKey 优先级一致）：
 *   0. normalize（trim + lowercase）后先查生产者别名归一表 PRODUCER_TYPE_ALIASES，
 *      命中则把 type 换成已注册的规范 id（如 character_behavior → behavioral_repetition）；
 *   1. type ∈ T22 37 维注册表 → 经 GATE_MAPPING/AUDIT_TAXONOMY 取归属门
 *      （getGateForDimension，唯一真源路径）；
 *   2. type ∈ CORR108_LEGACY_CONSISTENCY_REVIEW_TYPES → "consistency"；
 *   3. type ∈ CORR108_LEGACY_ANTI_AI_REVIEW_TYPES → "anti_ai"；
 *   4. 其余（含未知 type）→ "quality"（保守缺省，P2 永不覆盖 P0/P1）。
 *
 * 别名归一不改变 raw finding（type/severity/evidence/suggestion 原样保留），
 * 只改归属；legacy alias 集合与 shape 保持不变。
 *
 * 纯函数零副作用；normalize 口径（trim + lowercase）与 resolveDecisionGateKey 一致。
 */
export function resolveReviewGateKey(type: string): GateKey {
  const normalized = type.trim().toLowerCase()
  // 生产者别名前置归一：未登记别名原样透传，随后统一走注册表查门（不返回硬编码门）。
  const canonicalType = PRODUCER_TYPE_ALIASES[normalized] ?? normalized
  if (AUDIT_DIMENSION_ID_SET.has(canonicalType)) {
    return getGateForDimension(canonicalType as AuditDimensionId)
  }
  if (CORR108_LEGACY_CONSISTENCY_REVIEW_TYPES.includes(normalized)) return "consistency"
  if (CORR108_LEGACY_ANTI_AI_REVIEW_TYPES.includes(normalized)) return "anti_ai"
  return "quality"
}

/**
 * 无歧义历史 legacy finding type → 规范 37 维 AuditDimensionId 映射表。
 * 仅收录与 `resolveReviewGateKey` 门归属严格一致且一对一明确的历史别名；
 * 通用宽口径类型（`consistency` / `consistency_mechanical` / `contract` /
 * `anti_ai` / `style` / `plot`）故意不映射，避免误将通用告警坍缩为具体单维或跨门错配。
 */
const LEGACY_TYPE_TO_DIMENSION_ID: Readonly<Record<string, AuditDimensionId>> = {
  timeline: "timeline_consistency",
  setting: "setting_consistency",
  foreshadowing: "foreshadowing_integrity",
  de_ai: "de_ai_residual",
  slop: "slop_mechanical",
}

/**
 * 将审查结果解析为规范 37 维 `AuditDimensionId`（纯函数，无循环依赖）。
 *
 * 解析优先级：
 *   1. `result.dimensionId` 已显式提供且在 37 维注册表内 → 直接返回；
 *   2. 归一化 `result.type` 经 `PRODUCER_TYPE_ALIASES` 前置归一后若在 37 维注册表内 → 返回规范 ID；
 *   3. 命中无歧义 `LEGACY_TYPE_TO_DIMENSION_ID` → 返回对应规范 ID；
 *   4. 通用/未知类型返回 `undefined`。
 */
export function resolveAuditDimensionId(
  result: { type: string; dimensionId?: AuditDimensionId },
): AuditDimensionId | undefined {
  if (result.dimensionId && AUDIT_DIMENSION_ID_SET.has(result.dimensionId)) {
    return result.dimensionId
  }
  const normalized = (result.type || "").trim().toLowerCase()
  if (!normalized) return undefined
  const canonicalType = Object.prototype.hasOwnProperty.call(PRODUCER_TYPE_ALIASES, normalized)
    ? PRODUCER_TYPE_ALIASES[normalized]
    : normalized
  if (AUDIT_DIMENSION_ID_SET.has(canonicalType)) {
    return canonicalType as AuditDimensionId
  }
  return Object.prototype.hasOwnProperty.call(LEGACY_TYPE_TO_DIMENSION_ID, normalized)
    ? LEGACY_TYPE_TO_DIMENSION_ID[normalized]
    : undefined
}

/** 角色一致性专项审查使用的 5 个规范维度 ID，用于 characterOnly 轻量审查模式。 */
const CHARACTER_AUDIT_DIMENSION_IDS: readonly AuditDimensionId[] = [
  "character_consistency",
  "knowledge_boundary",
  "memory_consistency",
  "secret_guarding",
  "emotional_arc_consistency",
]

function formatAuditChecklistItem(dim: AuditDimensionDefinition, index: number): string {
  const hint = dim.checks.length > 0 ? ` [要点：${dim.checks.slice(0, 2).join("；")}]` : ""
  return `${index + 1}. ${dim.id} (${dim.label}): ${dim.description}${hint}`
}

function buildAuditChecklistSection(characterOnly: boolean): string {
  if (characterOnly) {
    return CHARACTER_AUDIT_DIMENSION_IDS.map((id, index) =>
      formatAuditChecklistItem(AUDIT_TAXONOMY[id], index),
    ).join("\n")
  }
  const allDimensions = getAllAuditDimensions()
  const sections: string[] = []
  let index = 0
  for (const gateKey of ["consistency", "anti_ai", "quality"] as const) {
    const gate = GATE_MAPPING[gateKey]
    const gateDims = allDimensions.filter((dim) => dim.gate === gateKey)
    const header = `### P${gate.priority} ${gate.label}（${gate.key}，${gateDims.length}维）`
    const items = gateDims.map((dim) => formatAuditChecklistItem(dim, index++))
    sections.push(`${header}\n${items.join("\n")}`)
  }
  return sections.join("\n\n")
}

const REVIEW_STAGES = [
  "阶段1：审查任务识别",
  "阶段2：上下文检索",
  "阶段3：章节目标对齐",
  "阶段4：事实与记忆核对",
  "阶段5：逐维度审查",
  "阶段6：阻断判定",
  "阶段7：二次复核",
]

const REVIEW_CHUNK_SIZE = 8000
const REVIEW_MAX_CHUNKS = 3

/**
 * 把超长章节分段用于审查。章节 ≤ 8000 字时返回单段；
 * 超过时按 8000 字一段切分，最多 3 段（覆盖 24000 字）。
 *
 * ISS-20260711-001: 超出 24000 字的部分**截断**而非追加到最后一段。
 * 之前 `chunks[REVIEW_MAX_CHUNKS - 1] += content.slice(totalCovered)` 会让第 3 段
 * 膨胀到任意长度（超长 UAT 稿可达 25 万字 → 第 3 段 24 万字），LLM 在如此
 * 长的输入上要么 token 上限截断要么直接放弃 JSON 输出，导致 review chunk parse
 * 失败 → fix-loop 死循环 → watchdog paused。审查只需覆盖足够正文即可，丢掉
 * 远超 24000 字的尾部比让 LLM 输出崩成非 JSON 更安全。
 */
// M10-2 过渡公开导出：原 review-adapter 私有 helper，reviewChapter 仍经此分段。
export function splitChapterForReview(content: string): string[] {
  if (content.length <= REVIEW_CHUNK_SIZE) return [content]
  const chunks: string[] = []
  for (let i = 0; i < content.length && chunks.length < REVIEW_MAX_CHUNKS; i += REVIEW_CHUNK_SIZE) {
    chunks.push(content.slice(i, i + REVIEW_CHUNK_SIZE))
  }
  return chunks
}

/**
 * 落点③：把 canon 图投影的时序事实（携带 modality）组装为审查上下文片段，
 * 仅渲染 belief/hypothesis（角色认知，非事实陈述）与 retconned（回溯改写）这两类
 * 「非 Assertive」模态事实。assertive（叙述者断言）与无 modality 旧数据已由
 * context-engine 独立分块呈现，此处不重复注入，避免写放大与模态段重复。
 *
 * 纯函数零 IO 零 LLM：输入来自 ContextPack.temporalFacts / formerFacts（已由
 * context-engine 经 fromCanonGraph 折叠，modality 随 canon 边流入）。供
 * buildReviewPrompt 注入，使审稿模型区分「角色认为的事实」与「客观事实」，避免把
 * 角色误信（belief）当作客观矛盾去判 setting_conflict。
 *
 * 仅当存在 belief/hypothesis/retconned 事实时返回非空串；全 assertive（含无模态）
 * 或空输入均返回 ""（不污染 prompt，字节级等价未注入时的原行为）。
 */
export function buildCanonModalityContext(facts: readonly TemporalFact[]): string {
  const lines: string[] = []
  for (const f of facts) {
    const tail = f.object ? f.predicate + " " + f.object : ""
    const stmt = tail ? f.subject + " " + tail : f.subject
    if (f.modality === "belief" || f.modality === "hypothesis") {
      lines.push("- [角色认知·" + f.modality + "] " + stmt + "（角色所信，非客观事实，审稿勿视为矛盾）")
    } else if (f.modality === "retconned") {
      lines.push("- [回溯改写] " + stmt)
    }
    // assertive / 无模态事实已由 context-engine 独立分块呈现，此处不重复注入
  }
  if (lines.length === 0) return ""
  return "# canon 图事实（模态区分）\n" + lines.join("\n")
}

export function buildReviewPrompt(
  pack: ContextPack,
  chapterContent: string,
  characterOnly = false,
  genre?: string,
  /** P2-IMP-07: hardInject 渲染门穿参（缺省 undefined → flag 默认 false，零行为变化）。 */
  hardInjectEnabled?: boolean,
): string {
  const checklistSection = buildAuditChecklistSection(characterOnly)
  const modeTitle = characterOnly ? "角色一致性专项审查" : "阶段式深度审查工作流"
  const modeStages = characterOnly
    ? ["阶段1：角色提取", "阶段2：记忆库对照", "阶段3：脱离判定", "阶段4：二次复核"]
    : REVIEW_STAGES
  const typeGuidance = characterOnly
    ? "<必须使用上方审查维度清单中的规范维度 ID，如 character_consistency / knowledge_boundary / memory_consistency / secret_guarding / emotional_arc_consistency>"
    : "<必须使用上方 37 维审查清单中的规范维度 ID，如 timeline_consistency / character_consistency / slop_explanation / thrill_density>"
  // 落点③：把 canon 图投影时序事实（携带 modality）组装为审查上下文，仅注入
  // belief/hypothesis/retconned 非 Assertive 模态；formerFacts 仅由 context-engine
  // 独立分块呈现（P0 护栏），不在此 spread。全 Assertive 或空 → 空串不注入。
  const canonModalityContext = buildCanonModalityContext(pack.temporalFacts ?? [])
  return `${contextPackToPrompt(pack, undefined, { hardInjectEnabled })}

${canonModalityContext ? canonModalityContext + "\n\n" : ""}${modeTitle}：
${modeStages.map((stage) => `- ${stage}：必须使用高级 thinking，先分析证据，再给结论。`).join("\n")}

${characterOnly ? "角色一致性专项审查要求：" : "阶段要求："}
${characterOnly
  ? [
      "1. 角色提取：从本章正文中提取所有出现的角色名（含别名、昵称），列出角色清单。",
      "2. 记忆库对照：逐个角色对照上下文中的角色光环/灵魂、人物状态、角色认知状态字段，标注命中状态。",
      "3. 脱离判定：角色行为若违背光环设定、人物状态、认知状态、大纲人物小传，视为脱离记忆库，按严重程度标为 error 或 warning。",
      "4. 二次复核：删除没有正文证据或没有记忆/大纲依据的主观评价，补上遗漏的阻断问题。",
    ].join("\n")
  : [
      "1. 审查任务识别：确认目标章节、章纲节点、正文范围、是否缺少必要上下文。",
      "2. 上下文检索：结合大纲、节点、上一章结尾、下一章建议、记忆库、人物信息、伏笔、时间线、角色认知状态。",
      "3. 章节目标对齐：判断正文是否完成本章必须推进项，是否偏离章纲或反向推进。",
      "4. 事实与记忆核对：逐项对照已登记设定、人物认知、伏笔状态、历史事件和相关检索结果。",
      "5. 逐维度审查：每个维度都必须有 pass 或 issue，不要只检查明显错误。",
      "6. 阻断判定：把会影响正式章节保存、后续生成、主线事实或人物一致性的问题标为 error。",
      "7. 二次复核：删除没有正文证据或没有记忆/大纲依据的主观评价，补上遗漏的阻断问题。",
    ].join("\n")}

${i18n.t("novel.reviewPrompt.reviewChapterInstruction")}
${checklistSection}

${characterOnly ? "" : `${i18n.t("novel.reviewPrompt.specialChecksTitle")}
- ${i18n.t("novel.reviewPrompt.specialChecks.mustDo")}
- ${i18n.t("novel.reviewPrompt.specialChecks.mustAvoid")}
- ${i18n.t("novel.reviewPrompt.specialChecks.nextChapterAdvice")}

`}

角色命中记忆库检查（必须执行）：
1. 角色提取：先从本章正文中提取所有出现的角色名（含别名、昵称），列出角色清单。
2. 记忆库对照：逐个角色对照上下文中的"角色光环/灵魂"、"人物状态"、"角色认知状态"字段：
   - 标注该角色是否命中记忆库（已注入光环 / 仅有状态 / 完全缺失）。
   - 若角色已命中记忆库，检查正文行为是否符合光环设定（说话方式、心智模型、决策启发式、价值观反模式、诚实边界）。
   - 若角色未命中记忆库但在大纲/人物小传中存在，标注"未命中但应命中"。
3. 脱离判定：角色行为若违背光环设定、人物状态、认知状态（知道/不知道什么）、大纲人物小传，视为"脱离记忆库"，按严重程度标为 error 或 warning。
4. 输出要求：在审查 JSON 中，角色相关问题 type 使用 "character_consistency"，relatedMemory 必须引用对应的光环/状态/认知/大纲原文。

${i18n.t("novel.reviewPrompt.chapterContent")}
${sliceChapterForReview(chapterContent)}

${i18n.t("novel.reviewPrompt.outputFormat")}
{
  "issues": [
    {
      "severity": "error|warning|info",
      "type": "${typeGuidance}",
      "message": "问题描述",
      "evidence": "正文片段",
      "relatedMemory": "相关记忆引用",
      "suggestion": "修改建议"
    }
  ]
}

${i18n.t("novel.reviewPrompt.emptyArrayFallback")}${characterOnly ? "" : `\n\n${buildStyle07ReviewPromptFragment()}`}${buildGenreActivationSection(genre, characterOnly)}`
}

/**
 * 53 号报告 P0-3 接线① additive: 按题材激活维度子集注入审查 prompt
 * (inkos selectAuditDimensions 模式, AGPL 只借模式)。Consistency(15)+
 * Anti-AI(10) 恒全激活 (守门控优先级), Quality 按题材子集裁剪。
 * genre 未传或 characterOnly → 空串 (零行为变更, 全量 37 维现状)。
 */
function buildGenreActivationSection(genre: string | undefined, characterOnly: boolean): string {
  if (!genre || characterOnly) return ""
  const active = selectAuditDimensions(genre)
  if (!active || active.length >= ALL_AUDIT_DIMENSION_IDS.length) {
    // 未注册题材 → 全量激活, 无需注入 (现状)
    return ""
  }
  const labels = active.map((id) => AUDIT_TAXONOMY[id]?.label ?? id).join("、")
  return `\n\n## 本轮审查维度激活集（按题材《${genre}》裁剪）\n仅以下维度参与阻断与修复路由（未列出的 Quality 维度本轮跳过）: ${labels}`
}

/**
 * 审稿 JSON Schema 的 `issues[].type` 严格枚举集（OpenAI `strict: true` 与 Gemini 兼容）：
 * 37 维规范 `AuditDimensionId` + 11 个 CORR-108 历史别名（去重重叠的 `character_consistency`）+ `'plot'` = 48 个唯一值。
 */
export const REVIEW_PAYLOAD_TYPE_ENUM: readonly string[] = [
  ...new Set([
    ...ALL_AUDIT_DIMENSION_IDS,
    ...CORR108_LEGACY_CONSISTENCY_REVIEW_TYPES,
    ...CORR108_LEGACY_ANTI_AI_REVIEW_TYPES,
    "plot",
  ]),
]

export const REVIEW_PAYLOAD_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    issues: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          severity: { type: "string", enum: ["error", "warning", "info"] },
          type: { type: "string", enum: [...REVIEW_PAYLOAD_TYPE_ENUM] },
          message: { type: "string" },
          evidence: { type: "string" },
          relatedMemory: { type: "string" },
          suggestion: { type: "string" },
        },
        required: ["severity", "type", "message", "evidence", "relatedMemory", "suggestion"],
      },
    },
  },
  required: ["issues"],
}

