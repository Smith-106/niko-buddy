/**
 * deterministic-continuity-extended-detectors.ts — 37 维 Consistency 扩展确定性检测器
 *
 * 为 T22 audit-taxonomy Consistency 15 维补齐原先缺席的 8 个确定性检测器，使
 * Consistency 15/15 维均具代码级接线且不突破 deterministic-continuity-engine.ts
 * 的 1200 行棘轮红线：
 *   1. plot_continuity（情节连贯性：跨章快照剧情断层 / 支线起止章倒置）
 *   2. causal_chain（因果链完整性：未来果倒置 / 亡者后续行动触发）
 *   3. location_consistency（地理/空间一致性：角色当前位置与在场记录互斥）
 *   4. ability_consistency（能力体系一致性：已废除/缺失能力在正文中被直接施展）
 *   5. canon_alignment（设定一致：角色状态与快照核心变更矛盾）
 *   6. memory_consistency（记忆一致性：已遗忘/销毁事项在后续快照或正文被完整复现）
 *   7. secret_guarding（秘密守卫：保密条目在正文或台账中被未授权角色泄露）
 *   8. emotional_arc_consistency（情感弧线一致性：相邻章情绪极端反转且无转折事件）
 *
 * 纯函数零 IO 零 LLM（守 ADR-29）：只读 ReadonlyStore，脱敏 message（守 CWE-532）。
 *
 * @license MIT © Niko Buddy
 */

import type { AuditDimensionId } from "./audit-taxonomy"
import type {
  ContinuityEngineConfig,
  ContinuityFinding,
  ReadonlyStore,
} from "./deterministic-continuity-engine"
import { resolveCharacterDeathChapter } from "./deterministic-continuity-core-detectors"

// ============================================================================
// 常量与维度声明
// ============================================================================

export type ExtendedContinuityDimensionId = Extract<
  AuditDimensionId,
  | "plot_continuity"
  | "causal_chain"
  | "location_consistency"
  | "ability_consistency"
  | "canon_alignment"
  | "memory_consistency"
  | "secret_guarding"
  | "emotional_arc_consistency"
>

const DISABLED_ABILITY_RE = /(?:已废|废除|失去|封印|耗尽|无法使用|被毁)/
const MEMORY_ERASED_RE = /(?:失忆|遗忘|抹除记忆|销毁|焚毁|彻底忘却)/
const MEMORY_RECALLED_RE = /(?:回忆起|清晰记得|翻出原件|取出那份|娓娓道来当年)/
const NEGATIVE_EMOTION_RE = /(?:绝望|崩溃|痛恨|暴怒|悲痛欲绝|死敌|决裂)/
const POSITIVE_EMOTION_RE = /(?:狂喜|欣喜若狂|亲密无间|欢笑|释然大笑|恩爱)/
const EMOTION_BRIDGE_RE = /(?:和解|解释|澄清|道歉|冰释|顿悟|转机|获救|反转)/
const CANON_IRREVERSIBLE_RE = /(?:已死亡|断臂|毁容|灭门|已销毁)/
const CANON_CONTRADICT_RE = /(?:完好无损|双手健全|安然无恙|复活归来|全家团聚)/

// ============================================================================
// 1. plot_continuity — 情节连贯性检测
// ============================================================================

function detectPlotContinuity(store: ReadonlyStore): ContinuityFinding[] {
  const findings: ContinuityFinding[] = []
  for (const subplot of store.subplots) {
    if (
      subplot.resolvedChapter !== undefined &&
      subplot.startChapter !== undefined &&
      subplot.resolvedChapter < subplot.startChapter
    ) {
      findings.push({
        type: "timeline_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: `subplot:${subplot.id}`,
        message: `支线「${subplot.title}」结案章(${subplot.resolvedChapter})早于起始章(${subplot.startChapter})，情节连贯性倒置。`,
        chapter: store.currentChapter,
        evidence: `subplot=${subplot.id}; start=${subplot.startChapter}; resolved=${subplot.resolvedChapter}`,
        taxonomyDimId: "plot_continuity",
        canonicalFamily: "plot_continuity",
      })
    }
  }
  const ordered = [...store.snapshots].sort((a, b) => a.chapterNumber - b.chapterNumber)
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1]!
    const curr = ordered[i]!
    const gap = curr.chapterNumber - prev.chapterNumber
    const hasUnresolvedCliff = (prev.events ?? []).some((ev) => /(?:悬念未解|命悬一线|陷入绝境|被俘)/.test(ev))
    const mentionedNext = (curr.events ?? []).some((ev) => /(?:脱险|获救|延续|解决|后续|逃出)/.test(ev))
    if (gap >= 3 && hasUnresolvedCliff && !mentionedNext) {
      findings.push({
        type: "timeline_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: `chapter:${curr.chapterNumber}`,
        message: `第 ${prev.chapterNumber} 章遗留高危悬念但跨越 ${gap} 章至第 ${curr.chapterNumber} 章未见情节承接。`,
        chapter: curr.chapterNumber,
        evidence: `prevCh=${prev.chapterNumber}; currCh=${curr.chapterNumber}; gap=${gap}`,
        taxonomyDimId: "plot_continuity",
        canonicalFamily: "plot_continuity",
      })
    }
  }
  return findings
}

// ============================================================================
// 2. causal_chain — 因果链完整性检测
// ============================================================================

function detectCausalChain(
  store: ReadonlyStore,
  config: ContinuityEngineConfig,
): ContinuityFinding[] {
  const findings: ContinuityFinding[] = []
  const deadByName = new Map<string, number>()
  for (const ch of store.characters) {
    const deathCh = resolveCharacterDeathChapter(
      ch,
      store.currentChapter,
      config.deadCharacterPatterns,
    )
    if (deathCh !== undefined) deadByName.set(ch.characterName, deathCh)
  }
  for (const ev of store.presenceEvents ?? []) {
    const name = ev.ref.replace(/^character:/, "")
    const deathCh = deadByName.get(name)
    if (deathCh !== undefined && ev.chapter > deathCh) {
      findings.push({
        type: "dead_character_state",
        subtype: "consistency_mechanical",
        severity: "critical",
        ref: ev.ref,
        message: `角色 ${name} 已于第 ${deathCh} 章标记死亡，但在第 ${ev.chapter} 章仍有在场行动（因果链断裂）。`,
        chapter: ev.chapter,
        evidence: `deadAtCh=${deathCh}; activeAtCh=${ev.chapter}`,
        taxonomyDimId: "causal_chain",
        canonicalFamily: "causal_chain",
      })
    }
  }
  for (const ev of store.timelineEvents ?? []) {
    if (ev.referencedChapter > ev.chapter) {
      findings.push({
        type: "timeline_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: ev.ref,
        message: `事件 ${ev.ref} 在第 ${ev.chapter} 章引用尚未发生的第 ${ev.referencedChapter} 章结果（因果倒置）。`,
        chapter: ev.chapter,
        evidence: `ch=${ev.chapter}; refCh=${ev.referencedChapter}`,
        taxonomyDimId: "causal_chain",
        canonicalFamily: "causal_chain",
      })
    }
  }
  return findings
}

// ============================================================================
// 3. location_consistency — 地理与空间位置一致性
// ============================================================================

function detectLocationConsistency(store: ReadonlyStore): ContinuityFinding[] {
  const events = store.presenceEvents
  if (!events || events.length === 0 || store.characters.length === 0) return []
  const findings: ContinuityFinding[] = []
  const locByChar = new Map<string, { loc: string; ch: number }>()
  for (const ch of store.characters) {
    const loc = (ch.currentLocation ?? "").trim()
    if (loc.length > 0) {
      locByChar.set(ch.characterName, { loc, ch: ch.lastUpdatedChapter })
    }
  }
  for (const ev of events) {
    const name = ev.ref.replace(/^character:/, "")
    const state = locByChar.get(name)
    if (!state || ev.chapter !== state.ch) continue
    if (ev.location.trim() && ev.location.trim() !== state.loc) {
      findings.push({
        type: "presence_path",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: `character:${name}`,
        message: `角色 ${name} 在第 ${ev.chapter} 章状态位置为「${state.loc}」，但同章在场记录为「${ev.location}」（位置冲突）。`,
        chapter: ev.chapter,
        evidence: `stateLoc=${state.loc}; presenceLoc=${ev.location}`,
        taxonomyDimId: "location_consistency",
        canonicalFamily: "location_consistency",
      })
    }
  }
  return findings
}

// ============================================================================
// 4. ability_consistency — 能力体系一致性
// ============================================================================

function extractDisabledAbilityToken(ability: string): string | null {
  if (!DISABLED_ABILITY_RE.test(ability)) return null
  const cleaned = ability
    .replace(DISABLED_ABILITY_RE, "")
    .replace(/[（()）【】\[\]：:，,\s]/g, "")
    .trim()
  return cleaned.length >= 2 ? cleaned : null
}

function detectAbilityConsistency(store: ReadonlyStore): ContinuityFinding[] {
  const body = store.chapterText
  if (!body || body.trim().length === 0 || store.characters.length === 0) return []
  const findings: ContinuityFinding[] = []
  for (const ch of store.characters) {
    if (!ch.characterName || !body.includes(ch.characterName)) continue
    for (const ability of ch.abilities ?? []) {
      const token = extractDisabledAbilityToken(ability)
      if (!token) continue
      const castRe = new RegExp(`(?:施展|催动|动用|使出|祭出)[^。！？\\n]{0,8}${token}`)
      if (castRe.test(body)) {
        findings.push({
          type: "lost_item",
          subtype: "consistency_mechanical",
          severity: "warning",
          ref: `character:${ch.characterName}`,
          message: `角色 ${ch.characterName} 的能力「${token}」在状态台账中已失效，但本章正文仍出现施展描写（能力体系冲突）。`,
          chapter: store.currentChapter,
          evidence: `character=${ch.characterName}; disabledAbility=${token}`,
          taxonomyDimId: "ability_consistency",
          canonicalFamily: "ability_consistency",
        })
      }
    }
  }
  return findings
}

// ============================================================================
// 5. canon_alignment — 正史设定一致性
// ============================================================================

function detectCanonAlignment(store: ReadonlyStore): ContinuityFinding[] {
  const body = store.chapterText
  if (!body || body.trim().length === 0 || store.characters.length === 0) return []
  const findings: ContinuityFinding[] = []
  for (const ch of store.characters) {
    const status = ch.status ?? ""
    if (!CANON_IRREVERSIBLE_RE.test(status)) continue
    if (!ch.characterName || !body.includes(ch.characterName)) continue
    const nearRe = new RegExp(`${ch.characterName}[^。！？\\n]{0,18}${CANON_CONTRADICT_RE.source}`)
    if (nearRe.test(body)) {
      findings.push({
        type: "set_count_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: `character:${ch.characterName}`,
        message: `角色 ${ch.characterName} 正史设定为不可逆状态，但本章正文出现矛盾恢复描写（设定背离）。`,
        chapter: store.currentChapter,
        evidence: `character=${ch.characterName}; canonStatus=${ch.status}`,
        taxonomyDimId: "canon_alignment",
        canonicalFamily: "canon_alignment",
      })
    }
  }
  return findings
}

// ============================================================================
// 6. memory_consistency — 记忆与回忆一致性
// ============================================================================

function detectMemoryConsistency(store: ReadonlyStore): ContinuityFinding[] {
  if (store.snapshots.length < 2) return []
  const ordered = [...store.snapshots].sort((a, b) => a.chapterNumber - b.chapterNumber)
  const erasedCh = ordered.find((s) =>
    [s.summary ?? "", ...(s.events ?? []), ...(s.characterStateChanges ?? [])].some((line) => MEMORY_ERASED_RE.test(line)),
  )
  if (!erasedCh) return []
  const findings: ContinuityFinding[] = []
  for (const later of ordered) {
    if (later.chapterNumber <= erasedCh.chapterNumber) continue
    const lines = [later.summary ?? "", ...(later.events ?? []), ...(later.characterStateChanges ?? [])]
    const recalled = lines.some((line) => MEMORY_RECALLED_RE.test(line))
    if (recalled) {
      findings.push({
        type: "timeline_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: `chapter:${later.chapterNumber}`,
        message: `第 ${erasedCh.chapterNumber} 章已记录遗忘/销毁事件，但第 ${later.chapterNumber} 章出现直接回忆或原件复现（记忆一致性冲突）。`,
        chapter: later.chapterNumber,
        evidence: `erasedAtCh=${erasedCh.chapterNumber}; recalledAtCh=${later.chapterNumber}`,
        taxonomyDimId: "memory_consistency",
        canonicalFamily: "memory_consistency",
      })
    }
  }
  return findings
}

// ============================================================================
// 7. secret_guarding — 秘密信息守卫
// ============================================================================

function detectSecretGuarding(store: ReadonlyStore): ContinuityFinding[] {
  const body = store.chapterText
  if (!body || body.trim().length === 0 || store.characters.length === 0) return []
  const findings: ContinuityFinding[] = []
  for (const ch of store.characters) {
    if (!ch.characterName) continue
    for (const [relKey, relVal] of Object.entries(ch.relationships ?? {})) {
      const valStr = typeof relVal === "string" ? relVal : ""
      if (!relKey.startsWith("秘密:") && !valStr.includes("保密:")) continue
      const secretFact = (relKey.startsWith("秘密:") ? relKey.slice(3) : valStr.split("保密:")[1] ?? "").trim()
      if (secretFact.length < 2) continue
      const leakRe = new RegExp(`${ch.characterName}[^。！？\\n]{0,20}(?:说破|道出|脱口而出|揭穿)[^。！？\\n]{0,16}${secretFact}`)
      if (leakRe.test(body)) {
        findings.push({
          type: "knowledge_boundary",
          subtype: "consistency_mechanical",
          severity: "critical",
          ref: `character:${ch.characterName}`,
          message: `角色 ${ch.characterName} 触碰秘密守卫红线：未经揭示条件即在正文中泄露秘密项。`,
          chapter: store.currentChapter,
          evidence: `character=${ch.characterName}; secretKey=${relKey}`,
          taxonomyDimId: "secret_guarding",
          canonicalFamily: "secret_guarding",
        })
      }
    }
  }
  return findings
}

// ============================================================================
// 8. emotional_arc_consistency — 情感弧线一致性
// ============================================================================

function detectEmotionalArcConsistency(store: ReadonlyStore): ContinuityFinding[] {
  if (store.snapshots.length < 2) return []
  const ordered = [...store.snapshots].sort((a, b) => a.chapterNumber - b.chapterNumber)
  const findings: ContinuityFinding[] = []
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1]!
    const curr = ordered[i]!
    if (curr.chapterNumber - prev.chapterNumber > 2) continue
    const prevText = [prev.summary ?? "", ...(prev.characterStateChanges ?? [])].join(" ")
    const currText = [curr.summary ?? "", ...(curr.characterStateChanges ?? [])].join(" ")
    const currEvents = (curr.events ?? []).join(" ")
    const sharpFlip =
      (NEGATIVE_EMOTION_RE.test(prevText) && POSITIVE_EMOTION_RE.test(currText)) ||
      (POSITIVE_EMOTION_RE.test(prevText) && NEGATIVE_EMOTION_RE.test(currText))
    if (sharpFlip && !EMOTION_BRIDGE_RE.test(currEvents) && !EMOTION_BRIDGE_RE.test(currText)) {
      findings.push({
        type: "timeline_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: `chapter:${curr.chapterNumber}`,
        message: `第 ${prev.chapterNumber} 章至第 ${curr.chapterNumber} 章角色情感状态极端反转且缺乏过渡事件（情感弧线断层）。`,
        chapter: curr.chapterNumber,
        evidence: `prevCh=${prev.chapterNumber}; currCh=${curr.chapterNumber}`,
        taxonomyDimId: "emotional_arc_consistency",
        canonicalFamily: "emotional_arc_consistency",
      })
    }
  }
  return findings
}

// ============================================================================
// 聚合入口
// ============================================================================

export function runExtendedContinuityDetectors(
  store: ReadonlyStore,
  config: ContinuityEngineConfig,
): ContinuityFinding[] {
  return [
    ...detectPlotContinuity(store),
    ...detectCausalChain(store, config),
    ...detectLocationConsistency(store),
    ...detectAbilityConsistency(store),
    ...detectCanonAlignment(store),
    ...detectMemoryConsistency(store),
    ...detectSecretGuarding(store),
    ...detectEmotionalArcConsistency(store),
  ]
}
