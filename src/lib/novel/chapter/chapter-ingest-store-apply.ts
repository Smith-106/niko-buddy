/**
 * chapter-ingest-store-apply — 快照→store fold 应用子模块（arch-risk W4 god-object 拆分）。
 *
 * 从 chapter-ingest.ts 抽出的 store-apply 纯函数：applyEmotionalArcsToStore/
 * applyResourceLedgerToStore/applySubplotChangesToStore。主文件只做编排——
 * fold 应用逻辑独立可测，不再埋在编排体里。
 */

import type { CharacterStateStore } from "../character/character-state"
import type { EmotionalArcStore } from "../planning/emotional-arcs"
import type { Foreshadowing, ForeshadowingStore } from "../planning/foreshadowing-tracker"
import type { ResourceLedgerStore } from "../memory/resource-ledger"
import type { SubplotBoardStore } from "../planning/subplot-board"
import type { FoldContext } from "../projection-store"
import type { ChapterSnapshot } from "./chapter-ingest"
import type { NameAliasMap } from "../book-analysis/types"
import { resolveCanonicalName, resolveMatchingMap } from "../character/character-cognition"

function textField(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string").join("、").trim()
  return ""
}

/**
 * ISS-20260708-003：fold 时间戳公共合一（character/foreshadowing/emotional/resource/subplot 五处同模板）。
 * 语义等价：`ctx?.now ?? store.lastUpdated`——有 ctx.now 则推进，无则保留原值（E-03 fold 纯性）。
 */
export function touchFoldTimestamp<S extends { lastUpdated: string }>(store: S, ctx?: FoldContext): S {
  store.lastUpdated = ctx?.now ?? store.lastUpdated
  return store
}

/**
 * ISS-20260708-003：章节号去重追加公共合一（foreshadowing advancedChapters 等复用）。
 * 已含该章则不重复追加，保证 fold_rebuildable 幂等。
 */
export function appendChapterOnce(chapters: number[], chapterNumber: number): number[] {
  if (!chapters.includes(chapterNumber)) chapters.push(chapterNumber)
  return chapters
}

/**
 * ISS-20260708-003 / M2-07：fold 备注行追加公共合一（`[第N章XX] detail` 累积而非覆盖，
 * 并按行精确去重保证重复 fold 幂等）。空 detail 不写行，保持原 notes 不变。
 */
export function appendFoldNote(notes: string, chapterNumber: number, verb: string, detail: string): string {
  if (!detail) return notes
  const line = `[第${chapterNumber}章${verb}] ${detail}`
  if (notes && notes.split("\n").includes(line)) return notes
  return notes ? `${notes}\n${line}` : line
}

export function applyEmotionalArcsToStore(
  arcStore: EmotionalArcStore,
  snapshot: ChapterSnapshot,
  aliasMaps?: readonly NameAliasMap[],
  ctx?: FoldContext,
): EmotionalArcStore {
  const details = snapshot.characterDetails ?? {}
  for (const [rawName, detail] of Object.entries(details)) {
    const arcChange = textField(detail?.arcChange)
    if (!arcChange) continue
    const canonical = resolveCanonicalName(rawName, resolveMatchingMap(rawName, aliasMaps))
    // fold_rebuildable idempotency (CORR-103): a beat is keyed by
    // (character, chapterNumber). Re-ingesting the same snapshot (or re-running
    // the fold over a store that already holds this chapter's beat) MUST update
    // the existing beat rather than append a duplicate — otherwise live re-ingest
    // diverges from a clean rebuild (which folds each snapshot exactly once).
    const existing = arcStore.beats.find(
      b => b.character === canonical && b.chapterNumber === snapshot.chapterNumber,
    )
    if (existing) {
      existing.emotion = arcChange
    } else {
      arcStore.beats.push({
        character: canonical,
        chapterNumber: snapshot.chapterNumber,
        emotion: arcChange,
        intensity: 0,
        trigger: "",
        notes: "",
      })
    }
  }
  // E-03 (C-3): fold 纯性 — 缺省保留输入 store 时间戳（ISS-20260708-003 公共合一）。
  touchFoldTimestamp(arcStore, ctx)
  return arcStore
}

/**
 * R4 (S4 / ANL-013): fold resource-ledger entries from a snapshot's
 * itemDetails.holder / previousHolders. Shared by ingest + rebuild so the
 * fold is deterministic (fold_rebuildable contract). Each chapter's holder
 * becomes a transfer entry; the first holder seeds acquiredChapter.
 */
export function applyResourceLedgerToStore(
  ledger: ResourceLedgerStore,
  snapshot: ChapterSnapshot,
  aliasMaps?: readonly NameAliasMap[],
  ctx?: FoldContext,
): ResourceLedgerStore {
  const details = snapshot.itemDetails ?? {}
  for (const [itemName, detail] of Object.entries(details)) {
    const rawHolder = textField(detail?.holder)
    if (!itemName) continue
    const entry = ledger.entries.find((e) => e.item === itemName)
    const canonicalHolder = rawHolder
      ? resolveCanonicalName(rawHolder, resolveMatchingMap(rawHolder, aliasMaps))
      : ""

    // PAT-M1 (odyssey sibling) analysis: this store IS idempotent on re-fold
    // of the same snapshot — the `canonicalHolder !== entry.currentHolder`
    // guard prevents duplicate transition pushes (re-fold sees an equal
    // currentHolder and skips), and the seed branch only fires when the entry
    // does not yet exist (so live re-ingest matches clean rebuild, which also
    // seeds only once per item). The earlier semantic-scan suspicion of a
    // missing (item, chapterNumber) dedup key was a false positive: holder
    // equality is the correct idempotency signal here because a holder that
    // does not change produces no new transfer row by design. Left as-is.

    if (!entry) {
      ledger.entries.push({
        item: itemName,
        currentHolder: canonicalHolder,
        acquiredChapter: snapshot.chapterNumber,
        transferredFrom: textField(detail?.previousHolders) || undefined,
        transferHistory: canonicalHolder
          ? [{ fromChapter: snapshot.chapterNumber, fromHolder: "", toHolder: canonicalHolder }]
          : [],
      })
    } else if (canonicalHolder && canonicalHolder !== entry.currentHolder) {
      entry.transferHistory.push({
        fromChapter: snapshot.chapterNumber,
        fromHolder: entry.currentHolder,
        toHolder: canonicalHolder,
      })
      entry.currentHolder = canonicalHolder
    }
  }
  // E-03 (C-3): fold 纯性 — 缺省保留输入 store 时间戳（ISS-20260708-003 公共合一）。
  touchFoldTimestamp(ledger, ctx)
  return ledger
}

// ============================================================================
// Phase 3 (LE-1): Subplot 结构化逾期标记写入端
// ============================================================================

/**
 * Phase 3 (LE-1): applySubplotChangesToStore — 从 snapshot 情节线解决/废弃事件
 * 解析结构化标记，写入 SubplotBoard。
 *
 * 数据源:
 *   - foreshadowingChanges "回收伏笔：name" → targetResolutionChapter = current chapter
 *   - foreshadowingChanges "废弃：name" / "废弃伏笔：name" → abandoned = true
 *   - events 含 "废弃" + subplot title → abandoned = true
 *
 * 匹配方式: 按 subplot.title substring 匹配（name 含 title 或 title 含 name），
 * 与 foreshadowing 匹配风格一致。
 *
 * fold_rebuildable: 对同一 snapshot 重复调用零行为变更 (idempotent — 同章号
 * 重复写入 targetResolutionChapter/abandoned 相同值)。
 */
export function applySubplotChangesToStore(
  board: SubplotBoardStore,
  snapshot: ChapterSnapshot,
  ctx?: FoldContext,
): SubplotBoardStore {
  for (const change of snapshot.foreshadowingChanges) {
    const trimmed = change.trim()

    // 回收 (resolve) → targetResolutionChapter = current chapter
    if (/^(回收伏笔|回收)[:：]/.test(trimmed)) {
      const content = trimmed.replace(/^(回收伏笔|回收)[:：]?\s*/, "")
      const name = content.split("-")[0]?.trim() || content.trim()
      if (!name) continue
      for (const subplot of board.items) {
        if (subplot.title.includes(name) || name.includes(subplot.title)) {
          subplot.targetResolutionChapter = snapshot.chapterNumber
          if (subplot.status !== "resolved") {
            subplot.status = "resolved"
            subplot.resolvedChapter = snapshot.chapterNumber
          }
        }
      }
    }

    // 废弃 (abandon) → abandoned = true
    if (/^(废弃|废弃伏笔)[:：]/.test(trimmed)) {
      const content = trimmed.replace(/^(废弃|废弃伏笔)[:：]?\s*/, "")
      const name = content.split("-")[0]?.trim() || content.trim()
      if (!name) continue
      for (const subplot of board.items) {
        if (subplot.title.includes(name) || name.includes(subplot.title)) {
          subplot.abandoned = true
          if (subplot.status !== "resolved") {
            subplot.status = "resolved"
            subplot.resolvedChapter = snapshot.chapterNumber
          }
        }
      }
    }
  }

  // 同时检查 events 中 "废弃" + subplot title 组合
  for (const event of snapshot.events) {
    if (!event.includes("废弃")) continue
    for (const subplot of board.items) {
      if (event.includes(subplot.title)) {
        subplot.abandoned = true
        if (subplot.status !== "resolved") {
          subplot.status = "resolved"
          subplot.resolvedChapter = snapshot.chapterNumber
        }
      }
    }
  }

  // E-03 (C-3): fold 纯性 — 缺省保留输入 store 时间戳（ISS-20260708-003 公共合一）。
  touchFoldTimestamp(board, ctx)
  return board
}

// ── applyCharacterStateChangesToStore / applyForeshadowingChangesToStore（arch-risk W4 补）──
// 同 fold 家族并入本模块（原在主文件），使 projection 块可完整抽离不依赖主文件。
export function parseCharacterStateChange(change: string): { charName: string; changeDesc: string } | null {
  const colonIdx = change.search(/[:：]/)
  if (colonIdx <= 0) return null
  return {
    charName: change.slice(0, colonIdx).trim(),
    changeDesc: change.slice(colonIdx + 1).trim(),
  }
}

/**
 * CORR-001/002 fix: shared colon parser for foreshadowing change lines.
 * Accepts both ASCII ":" and fullwidth "：" (Chinese LLM default). Classifies
 * the line as add/advance/resolve via the /^(新增伏笔|新增|推进伏笔|推进|回收伏笔|回收)[:：]/
 * guards. Shared by the live ingest path and applyForeshadowingChangesToStore
 * so the fold is deterministic (fold_rebuildable contract — ingest == rebuild
 * for fullwidth-colon lines). Returns null for unrecognized lines.
 */
export function parseForeshadowingChange(change: string):
  | { kind: "add"; name: string; desc: string }
  | { kind: "advance"; name: string; desc: string }
  | { kind: "resolve"; name: string; desc: string }
  | null {
  const trimmed = change.trim()
  if (/^(新增伏笔|新增)[:：]/.test(trimmed)) {
    const content = trimmed.replace(/^(新增伏笔|新增)[:：]?\s*/, "")
    const dashIdx = content.indexOf("-")
    return {
      kind: "add",
      name: dashIdx > 0 ? content.slice(0, dashIdx).trim() : content.trim(),
      desc: dashIdx > 0 ? content.slice(dashIdx + 1).trim() : "",
    }
  }
  if (/^(推进伏笔|推进)[:：]/.test(trimmed)) {
    // CORR-105: capture the post-colon detail (LLM-provided advance reason)
    // instead of discarding it. The add branch splits on '-'; advance/resolve
    // names are typically bare, so capture the whole remainder as desc.
    const content = trimmed.replace(/^(推进伏笔|推进)[:：]?\s*/, "")
    const dashIdx = content.indexOf("-")
    return {
      kind: "advance",
      name: dashIdx > 0 ? content.slice(0, dashIdx).trim() : content.trim(),
      desc: dashIdx > 0 ? content.slice(dashIdx + 1).trim() : "",
    }
  }
  if (/^(回收伏笔|回收)[:：]/.test(trimmed)) {
    // CORR-105: capture the post-colon detail (LLM-provided resolution reason).
    const content = trimmed.replace(/^(回收伏笔|回收)[:：]?\s*/, "")
    const dashIdx = content.indexOf("-")
    return {
      kind: "resolve",
      name: dashIdx > 0 ? content.slice(0, dashIdx).trim() : content.trim(),
      desc: dashIdx > 0 ? content.slice(dashIdx + 1).trim() : "",
    }
  }
  return null
}

// LE-2 Phase 2: 死亡状态检测模式 — 与 deterministic-continuity-engine.ts
// DEFAULT_CONTINUITY_CONFIG.deadCharacterPatterns 保持一致，确保生产端写入与引擎
// 读端同源。正则 fallback 保留（结构化缺失时降级匹配，行为向后兼容）。
const DEATH_PATTERNS = ["死", "亡", "殒", "逝", "毙"] as const
const NON_DEATH_SURVIVAL_IDIOMS_RE =
  /死里逃生|九死一生|生死|装死|假死|诈死|免死|不死|未死|未亡|逃亡|流亡|存亡|拼死|死守|死战|死盯|死磕|死活|死咬|死死|差点死|险些死|死局|死路|死地|死罪|死契|死线|死角|死结|死敌|死士|死命令|死忠|死心|死寂|死灰|死水|死账|死扣|死抓|死扛/gu
const ACTIVE_TRANSITIVE_KILL_RE =
  /(?<![被遭受])(?:逼死|害死|打死|杀死|弄死|钉死|勒死|毒死|掐死|处死|吓死|气死|笑死|累死|烦死|恨死|坑死|卡死|堵死|锁死|封死|咬死|碾死|压死|烧死|淹死|摔死|砍死|刺死|射死)/gu
const ALIVE_RECOVERY_RE =
  /(?:存活|脱困|活跃|生还|苏醒|复活|重生|复生|归来|无恙|平安|健康|恢复正常|行动正常)/u

export function isDeathStatus(status: string): boolean {
  if (!status) return false
  const stripped = status
    .replace(NON_DEATH_SURVIVAL_IDIOMS_RE, "")
    .replace(ACTIVE_TRANSITIVE_KILL_RE, "")
  return stripped.length > 0 && DEATH_PATTERNS.some((p) => stripped.includes(p))
}

function isAliveRecoveryStatus(status: string): boolean {
  return status.length > 0 && !isDeathStatus(status) && ALIVE_RECOVERY_RE.test(status)
}

function applyVitalTransitionToCharacter(
  target: CharacterStateStore["characters"][number],
  statusText: string,
  chapterNumber: number,
): void {
  if (isDeathStatus(statusText)) {
    target.isAlive = false
    target.deathChapter = chapterNumber
    return
  }
  if (isAliveRecoveryStatus(statusText) || (target.isAlive === true && target.deathChapter != null)) {
    target.isAlive = true
    delete target.deathChapter
  }
}

function isBareCharacterNameStatus(statusText: string, characterName: string): boolean {
  const cleanStatus = statusText.trim().replace(/^[\s:：\-—·，。、；;]+|[\s:：\-—·，。、；;]+$/gu, "")
  if (!cleanStatus) return true
  const cleanName = characterName.trim()
  if (!cleanName) return false
  return cleanStatus === cleanName
}

function applyCharacterStatusEntry(
  existingChars: CharacterStateStore,
  canonical: string,
  statusText: string,
  snapshot: ChapterSnapshot,
  ctx?: FoldContext,
): void {
  const trimmedStatus = statusText.trim()
  if (isBareCharacterNameStatus(trimmedStatus, canonical)) return
  const existing = existingChars.characters.find((c) => c.characterName === canonical)
  if (existing) {
    // Issue #83 P0 时序护栏：历史章重放（snapshot.chapterNumber < existing.lastUpdatedChapter）
    // 绝不允许覆盖更新章节的状态、章号水位或生死标记，避免角色记忆倒退。
    if (snapshot.chapterNumber < existing.lastUpdatedChapter) {
      return
    }
    existing.status = trimmedStatus
    existing.lastUpdatedChapter = snapshot.chapterNumber
    existing.lastSeenChapter = Math.max(existing.lastSeenChapter ?? 0, snapshot.chapterNumber)
    // E-03 (C-3): fold 纯性 — 缺省保留输入值, 不引入隐式时钟。
    existing.lastUpdatedAt = ctx?.now ?? existing.lastUpdatedAt
    applyVitalTransitionToCharacter(existing, trimmedStatus, snapshot.chapterNumber)
    return
  }
  const isDead = isDeathStatus(trimmedStatus)
  existingChars.characters.push({
    characterName: canonical,
    currentLocation: "",
    status: trimmedStatus,
    equipment: [],
    abilities: [],
    relationships: {},
    lastUpdatedChapter: snapshot.chapterNumber,
    lastSeenChapter: snapshot.chapterNumber,
    // E-03 (C-3): 新条目无 ctx 时写 ""（不引入隐式时钟）。
    lastUpdatedAt: ctx?.now ?? "",
    // LE-2 Phase 2: 新角色死亡结构化标记
    ...(isDead ? { isAlive: false as const, deathChapter: snapshot.chapterNumber } : {}),
  })
}

function applyCharacterDetailsArcChanges(
  existingChars: CharacterStateStore,
  snapshot: ChapterSnapshot,
  updatedCanonicalNames: ReadonlySet<string>,
  bareNamedInStateChanges: ReadonlySet<string>,
  aliasMaps?: readonly NameAliasMap[],
  ctx?: FoldContext,
): void {
  const details = snapshot.characterDetails
  if (!details || typeof details !== "object") return
  for (const [rawName, detail] of Object.entries(details)) {
    const arcChange = typeof detail?.arcChange === "string" ? detail.arcChange.trim() : ""
    if (!arcChange) continue
    const canonical = resolveCanonicalName(rawName, resolveMatchingMap(rawName, aliasMaps))
    if (updatedCanonicalNames.has(canonical)) continue
    const existsInStore = existingChars.characters.some((c) => c.characterName === canonical)
    if (!existsInStore && !bareNamedInStateChanges.has(canonical)) continue
    applyCharacterStatusEntry(existingChars, canonical, arcChange, snapshot, ctx)
  }
}

export function applyCharacterStateChangesToStore(
  existingChars: CharacterStateStore,
  snapshot: ChapterSnapshot,
  aliasMaps?: readonly NameAliasMap[],
  ctx?: FoldContext,
): CharacterStateStore {
  const updatedCanonicalNames = new Set<string>()
  const bareNamedInStateChanges = new Set<string>()
  const detailKeys = snapshot.characterDetails ? new Set(Object.keys(snapshot.characterDetails)) : null
  for (const change of snapshot.characterStateChanges) {
    const parsed = parseCharacterStateChange(change)
    if (parsed) {
      const { charName, changeDesc } = parsed
      const canonical = resolveCanonicalName(charName, resolveMatchingMap(charName, aliasMaps))
      applyCharacterStatusEntry(existingChars, canonical, changeDesc, snapshot, ctx)
      if (!isBareCharacterNameStatus(changeDesc, canonical)) {
        updatedCanonicalNames.add(canonical)
      } else {
        bareNamedInStateChanges.add(canonical)
      }
    } else {
      const trimmed = change.trim()
      if (detailKeys && detailKeys.has(trimmed)) {
        bareNamedInStateChanges.add(resolveCanonicalName(trimmed, resolveMatchingMap(trimmed, aliasMaps)))
      }
      const matched = existingChars.characters.find((c) => change.includes(c.characterName))
      if (matched && !isBareCharacterNameStatus(change, matched.characterName)) {
        applyCharacterStatusEntry(existingChars, matched.characterName, change, snapshot, ctx)
        updatedCanonicalNames.add(matched.characterName)
      }
    }
  }
  applyCharacterDetailsArcChanges(
    existingChars,
    snapshot,
    updatedCanonicalNames,
    bareNamedInStateChanges,
    aliasMaps,
    ctx,
  )
  // E-03 (C-3): fold 纯性 — 缺省保留输入 store 时间戳（ISS-20260708-003 公共合一）。
  touchFoldTimestamp(existingChars, ctx)
  return existingChars
}

/**
 * P2-IMP-09：伏笔名归一——trim + 连续空白折叠（「归一全等」的归一）。
 */
export function normalizeForeshadowName(name: string): string {
  return name.trim().replace(/\s+/g, " ")
}

/**
 * P2-IMP-09：伏笔名匹配——双向裸 includes 改「归一全等 ∥ (最短名≥2 且词界判定)」，
 * 禁裸互含（「剑」⊂「剑意」反例：单字名不再命中有词边的长名）。
 * 词界判定：最短名≥2 且为长名的前缀或后缀（词界锚定；长名中缀包含不再视为匹配，
 * 「九剑法门」不命中「剑法」），keep 既有部分名推进/回收的合理场景（「黑剑」↔「黑剑碎片」）。
 */
export function foreshadowNamesMatch(a: string, b: string): boolean {
  const na = normalizeForeshadowName(a)
  const nb = normalizeForeshadowName(b)
  if (na === nb) return true
  const shorter = na.length <= nb.length ? na : nb
  const longer = na.length <= nb.length ? nb : na
  if (shorter.length < 2) return false
  return longer.startsWith(shorter) || longer.endsWith(shorter)
}

function nextForeshadowingIdForChapter(
  items: readonly Foreshadowing[],
  chapterNumber: number,
): string {
  const prefix = `fs-${chapterNumber}-`
  let maxOrdinal = 0
  for (const item of items) {
    if (!item.id.startsWith(prefix)) continue
    const ordinal = Number.parseInt(item.id.slice(prefix.length), 10)
    if (Number.isSafeInteger(ordinal) && ordinal > maxOrdinal) {
      maxOrdinal = ordinal
    }
  }
  return `${prefix}${maxOrdinal + 1}`
}

function isActiveForeshadowing(item: Foreshadowing): boolean {
  return item.status === "planted" || item.status === "advanced"
}

export function applyForeshadowingChangesToStore(existingForeshadows: ForeshadowingStore, snapshot: ChapterSnapshot, ctx?: FoldContext): ForeshadowingStore {
  for (const change of snapshot.foreshadowingChanges) {
    const parsed = parseForeshadowingChange(change)
    if (!parsed) continue
    if (parsed.kind === "add") {
      // fold_rebuildable idempotency (CORR-104): an "add" foreshadow is keyed
      // by (plantedChapter, name). Re-ingesting the same snapshot MUST NOT
      // append a duplicate with a fresh length+1 id — otherwise live re-ingest
      // diverges from a clean rebuild (which folds each snapshot exactly once)
      // and ids collide/drift. If an item with the same name was already
      // planted by this chapter, update it in place instead of pushing.
      const existing = existingForeshadows.items.find(
        f => f.name === parsed.name && f.plantedChapter === snapshot.chapterNumber,
      )
      if (existing) {
        existing.description = parsed.desc
      } else {
        // #201.14：取同章现存最大序号 + 1 生成无碰撞 ID，避免删章/裁剪后与历史 ID 撞号
        const newForeshadow: Foreshadowing = {
          id: nextForeshadowingIdForChapter(existingForeshadows.items, snapshot.chapterNumber),
          name: parsed.name,
          description: parsed.desc,
          status: "planted",
          plantedChapter: snapshot.chapterNumber,
          advancedChapters: [],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        }
        existingForeshadows.items.push(newForeshadow)
      }
    } else if (parsed.kind === "advance") {
      // #201.14：推进仅匹配活跃（planted/advanced）伏笔，防止跨卷同名/同前缀误改已完结历史伏笔
      const matched = existingForeshadows.items.find(
        f => isActiveForeshadowing(f) && foreshadowNamesMatch(f.name, parsed.name)
      )
      if (matched) {
        matched.status = "advanced"
        appendChapterOnce(matched.advancedChapters, snapshot.chapterNumber)
        // CORR-105: preserve the LLM-provided advance detail in notes (was
        // silently discarded by the prior `desc: ""` parser). Append with
        // chapter context so repeated advances accumulate rather than overwrite.
        // ISS-20260708-003：经 appendFoldNote 公共合一（语义等价）。
        matched.notes = appendFoldNote(matched.notes, snapshot.chapterNumber, "推进", parsed.desc)
      }
    /* v8 ignore next -- defensive guard: parsed foreshadowing directive is either add or resolve */
    } else if (parsed.kind === "resolve") {
      // #201.14：回收优先匹配活跃（planted/advanced）伏笔，避免覆写已完结/已废弃历史伏笔的 resolvedChapter
      const matched = existingForeshadows.items.find(
        f => isActiveForeshadowing(f) && foreshadowNamesMatch(f.name, parsed.name)
      )
      if (matched) {
        matched.status = "resolved"
        matched.resolvedChapter = snapshot.chapterNumber
        // CORR-105: preserve the LLM-provided resolution detail in notes.
        // ISS-20260708-003：经 appendFoldNote 公共合一（语义等价）。
        matched.notes = appendFoldNote(matched.notes, snapshot.chapterNumber, "回收", parsed.desc)
      }
    }
  }
  // E-03 (C-3): fold 纯性 — 缺省保留输入 store 时间戳（ISS-20260708-003 公共合一）。
  touchFoldTimestamp(existingForeshadows, ctx)
  return existingForeshadows
}
