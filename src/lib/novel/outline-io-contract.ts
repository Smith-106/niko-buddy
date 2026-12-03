/**
 * outline-io-contract.ts — 卷/弧/章进出口合同树与跨节点确定性校验（零 IO 零 LLM）。
 *
 * MOD-02:
 *   - 入口要求 (entryRequirements): 持有物 / 前置事实 / 在场人物
 *   - 出口交付 (exitDeliverables): 产出物品 / 线头开启 / 状态跃迁
 *   - 线头交接 (threadHandovers): threadId / dueChapter / status
 *   - 跨卷/弧/章相邻节点校验 (validateOutlineIoContractTree):
 *       悬空依赖 / 重复开启未闭合线头 / dueChapter 逾期伏笔
 */

import type { OutlineModel, OutlineModelChapter, OutlineModelVolume } from "./outline-model"

export type ThreadHandoverStatus = "open" | "advanced" | "closed" | "abandoned"

export interface OutlineEntryRequirements {
  heldItems?: string[]
  prerequisiteFacts?: string[]
  presentCharacters?: string[]
}

export interface OutlineExitDeliverables {
  producedItems?: string[]
  openedThreads?: string[]
  stateTransitions?: string[]
}

export interface OutlineThreadHandover {
  threadId: string
  dueChapter?: number
  status: ThreadHandoverStatus
}

export interface OutlineIoContract {
  entryRequirements?: OutlineEntryRequirements
  exitDeliverables?: OutlineExitDeliverables
  threadHandovers?: OutlineThreadHandover[]
}

export interface OutlineArcContractNode {
  arc: string
  chapterRange?: [number, number]
  ioContract?: OutlineIoContract
}

export type OutlineIoContractIssueCode =
  | "invalid_shape"
  | "dangling_dependency"
  | "duplicate_open_thread"
  | "dangling_thread_handover"
  | "overdue_thread"

export interface OutlineIoContractIssue {
  code: OutlineIoContractIssueCode
  scope: "volume" | "arc" | "chapter"
  nodeId: string
  chapter?: number
  message: string
  ref?: string
}

export interface OutlineIoContractValidationResult {
  ok: boolean
  issues: OutlineIoContractIssue[]
  summary: string
}

const VALID_HANDOVER_STATUS = new Set<ThreadHandoverStatus>(["open", "advanced", "closed", "abandoned"])
const DEAD_TRANSITION_RE = /(?:死亡|已死|身亡|殒命|退场|离队)/
const REVIVE_TRANSITION_RE = /(?:复活|归来|重返|现身)/

function isStringArrayField(value: unknown): boolean {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
}

/**
 * 校验单个节点 ioContract 的字段形状（供 validateOutlineModel 复用，绝不抛异常）。
 */
export function validateOutlineIoContractNodeShape(raw: unknown, where: string): string[] {
  const issues: string[] = []
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return [`${where} 的 ioContract 必须是对象`]
  }
  const obj = raw as Record<string, unknown>

  if (obj.entryRequirements !== undefined) {
    const entry = obj.entryRequirements
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      issues.push(`${where} 的 ioContract.entryRequirements 必须是对象`)
    } else {
      const rec = entry as Record<string, unknown>
      if (rec.heldItems !== undefined && !isStringArrayField(rec.heldItems)) {
        issues.push(`${where} 的 ioContract.entryRequirements.heldItems 必须是 string[]`)
      }
      if (rec.prerequisiteFacts !== undefined && !isStringArrayField(rec.prerequisiteFacts)) {
        issues.push(`${where} 的 ioContract.entryRequirements.prerequisiteFacts 必须是 string[]`)
      }
      if (rec.presentCharacters !== undefined && !isStringArrayField(rec.presentCharacters)) {
        issues.push(`${where} 的 ioContract.entryRequirements.presentCharacters 必须是 string[]`)
      }
    }
  }

  if (obj.exitDeliverables !== undefined) {
    const exit = obj.exitDeliverables
    if (!exit || typeof exit !== "object" || Array.isArray(exit)) {
      issues.push(`${where} 的 ioContract.exitDeliverables 必须是对象`)
    } else {
      const rec = exit as Record<string, unknown>
      if (rec.producedItems !== undefined && !isStringArrayField(rec.producedItems)) {
        issues.push(`${where} 的 ioContract.exitDeliverables.producedItems 必须是 string[]`)
      }
      if (rec.openedThreads !== undefined && !isStringArrayField(rec.openedThreads)) {
        issues.push(`${where} 的 ioContract.exitDeliverables.openedThreads 必须是 string[]`)
      }
      if (rec.stateTransitions !== undefined && !isStringArrayField(rec.stateTransitions)) {
        issues.push(`${where} 的 ioContract.exitDeliverables.stateTransitions 必须是 string[]`)
      }
    }
  }

  if (obj.threadHandovers !== undefined) {
    if (!Array.isArray(obj.threadHandovers)) {
      issues.push(`${where} 的 ioContract.threadHandovers 必须是数组`)
    } else {
      obj.threadHandovers.forEach((item, idx) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          issues.push(`${where} 的 ioContract.threadHandovers[${idx}] 必须是对象`)
          return
        }
        const rec = item as Record<string, unknown>
        if (typeof rec.threadId !== "string" || !rec.threadId.trim()) {
          issues.push(`${where} 的 ioContract.threadHandovers[${idx}].threadId 必须是非空字符串`)
        }
        if (!VALID_HANDOVER_STATUS.has(rec.status as ThreadHandoverStatus)) {
          issues.push(`${where} 的 ioContract.threadHandovers[${idx}].status 非法：${String(rec.status)}`)
        }
        if (rec.dueChapter !== undefined && (!Number.isInteger(rec.dueChapter) || (rec.dueChapter as number) <= 0)) {
          issues.push(`${where} 的 ioContract.threadHandovers[${idx}].dueChapter 必须是正整数`)
        }
      })
    }
  }

  return issues
}

interface IoWalkState {
  heldItems: Set<string>
  facts: Set<string>
  deadCharacters: Set<string>
  openThreads: Map<string, { openedAtChapter: number; dueChapter?: number; status: ThreadHandoverStatus; nodeId: string }>
  reportedOverdue: Set<string>
  issues: OutlineIoContractIssue[]
}

function normalizeToken(value: string): string {
  return value.trim()
}

function checkEntryRequirements(
  state: IoWalkState,
  contract: OutlineIoContract | undefined,
  scope: "volume" | "arc" | "chapter",
  nodeId: string,
  chapter?: number,
): void {
  const req = contract?.entryRequirements
  if (!req) return

  for (const rawItem of req.heldItems ?? []) {
    const item = normalizeToken(rawItem)
    if (item && !state.heldItems.has(item)) {
      state.issues.push({
        code: "dangling_dependency",
        scope,
        nodeId,
        chapter,
        ref: `item:${item}`,
        message: `${nodeId} 入口要求持有物「${item}」，但前置卷/弧/章未产出（悬空依赖）`,
      })
    }
  }

  for (const rawFact of req.prerequisiteFacts ?? []) {
    const fact = normalizeToken(rawFact)
    if (!fact) continue
    const satisfied =
      state.facts.has(fact) ||
      state.heldItems.has(fact) ||
      state.openThreads.has(fact) ||
      [...state.facts].some((f) => f.includes(fact) || fact.includes(f))
    if (!satisfied) {
      state.issues.push({
        code: "dangling_dependency",
        scope,
        nodeId,
        chapter,
        ref: `fact:${fact}`,
        message: `${nodeId} 入口前置事实「${fact}」无前置节点交付（悬空依赖）`,
      })
    }
  }

  for (const rawChar of req.presentCharacters ?? []) {
    const ch = normalizeToken(rawChar)
    if (ch && state.deadCharacters.has(ch)) {
      state.issues.push({
        code: "dangling_dependency",
        scope,
        nodeId,
        chapter,
        ref: `character:${ch}`,
        message: `${nodeId} 要求在场人物「${ch}」，但前置状态跃迁已标记其死亡/离场（悬空依赖）`,
      })
    }
  }
}

function applyDeliverablesAndHandovers(
  state: IoWalkState,
  contract: OutlineIoContract | undefined,
  scope: "volume" | "arc" | "chapter",
  nodeId: string,
  chapterNum: number,
): void {
  const openedInThisNode = new Set<string>()
  const exit = contract?.exitDeliverables
  if (exit) {
    for (const rawItem of exit.producedItems ?? []) {
      const item = normalizeToken(rawItem)
      if (item) state.heldItems.add(item)
    }
    for (const rawTr of exit.stateTransitions ?? []) {
      const tr = normalizeToken(rawTr)
      if (!tr) continue
      state.facts.add(tr)
      const subject = tr.split(/[：:]/)[0]?.trim()
      if (subject) {
        if (DEAD_TRANSITION_RE.test(tr)) state.deadCharacters.add(subject)
        else if (REVIVE_TRANSITION_RE.test(tr)) state.deadCharacters.delete(subject)
      }
    }
    for (const rawTid of exit.openedThreads ?? []) {
      const tid = normalizeToken(rawTid)
      if (!tid) continue
      if (state.openThreads.has(tid)) {
        state.issues.push({
          code: "duplicate_open_thread",
          scope,
          nodeId,
          chapter: chapterNum,
          ref: `thread:${tid}`,
          message: `${nodeId} 重复开启未闭合线头「${tid}」（前序已于第 ${state.openThreads.get(tid)!.openedAtChapter} 章开启）`,
        })
      } else {
        state.openThreads.set(tid, { openedAtChapter: chapterNum, status: "open", nodeId })
        state.facts.add(tid)
        openedInThisNode.add(tid)
      }
    }
  }

  for (const handover of contract?.threadHandovers ?? []) {
    const tid = normalizeToken(handover.threadId)
    if (!tid) continue
    const existing = state.openThreads.get(tid)

    if (handover.status === "open") {
      if (existing && !openedInThisNode.has(tid)) {
        state.issues.push({
          code: "duplicate_open_thread",
          scope,
          nodeId,
          chapter: chapterNum,
          ref: `thread:${tid}`,
          message: `${nodeId} 重复开启未闭合线头「${tid}」（原开启章 ${existing.openedAtChapter}）`,
        })
      } else {
        state.openThreads.set(tid, {
          openedAtChapter: existing?.openedAtChapter ?? chapterNum,
          dueChapter: handover.dueChapter ?? existing?.dueChapter,
          status: "open",
          nodeId,
        })
        state.facts.add(tid)
        openedInThisNode.add(tid)
      }
      if (handover.dueChapter !== undefined && handover.dueChapter < chapterNum) {
        state.reportedOverdue.add(tid)
        state.issues.push({
          code: "overdue_thread",
          scope,
          nodeId,
          chapter: chapterNum,
          ref: `thread:${tid}`,
          message: `${nodeId} 线头「${tid}」截止章号 dueChapter=${handover.dueChapter} 早于开启章号 ${chapterNum}（逾期）`,
        })
      }
    } else if (handover.status === "advanced") {
      if (!existing) {
        state.issues.push({
          code: "dangling_thread_handover",
          scope,
          nodeId,
          chapter: chapterNum,
          ref: `thread:${tid}`,
          message: `${nodeId} 推进了未开启的悬空线头「${tid}」`,
        })
      } else {
        const nextDue = handover.dueChapter ?? existing.dueChapter
        state.openThreads.set(tid, { ...existing, status: "advanced", dueChapter: nextDue })
        if (nextDue !== undefined && chapterNum > nextDue && !state.reportedOverdue.has(tid)) {
          state.reportedOverdue.add(tid)
          state.issues.push({
            code: "overdue_thread",
            scope,
            nodeId,
            chapter: chapterNum,
            ref: `thread:${tid}`,
            message: `${nodeId} 线头「${tid}」在第 ${chapterNum} 章仍未闭合，已超过 dueChapter=${nextDue}`,
          })
        }
      }
    } else {
      // closed | abandoned
      if (!existing) {
        state.issues.push({
          code: "dangling_thread_handover",
          scope,
          nodeId,
          chapter: chapterNum,
          ref: `thread:${tid}`,
          message: `${nodeId} 试图闭合/废弃未开启的悬空线头「${tid}」`,
        })
      } else {
        const due = handover.dueChapter ?? existing.dueChapter
        if (due !== undefined && chapterNum > due && !state.reportedOverdue.has(tid)) {
          state.reportedOverdue.add(tid)
          state.issues.push({
            code: "overdue_thread",
            scope,
            nodeId,
            chapter: chapterNum,
            ref: `thread:${tid}`,
            message: `${nodeId} 线头「${tid}」逾期闭合：实际闭合于第 ${chapterNum} 章 > dueChapter=${due}`,
          })
        }
        state.openThreads.delete(tid)
      }
    }
  }
}

function checkOverdueAtChapter(
  state: IoWalkState,
  chapterNum: number,
  scope: "volume" | "arc" | "chapter",
  nodeId: string,
): void {
  for (const [tid, info] of state.openThreads) {
    if (info.dueChapter !== undefined && chapterNum > info.dueChapter && !state.reportedOverdue.has(tid)) {
      state.reportedOverdue.add(tid)
      state.issues.push({
        code: "overdue_thread",
        scope,
        nodeId,
        chapter: chapterNum,
        ref: `thread:${tid}`,
        message: `线头「${tid}」（于第 ${info.openedAtChapter} 章开启）已逾期：当前到达第 ${chapterNum} 章，超过 dueChapter=${info.dueChapter}`,
      })
    }
  }
}

function collectChapterLegacySeeds(state: IoWalkState, ch: OutlineModelChapter): void {
  for (const plantId of ch.foreshadow?.plant ?? []) {
    if (plantId.trim()) state.facts.add(plantId.trim())
  }
}

function buildArcMap(vol: OutlineModelVolume): Map<number, OutlineArcContractNode[]> {
  const byStartChapter = new Map<number, OutlineArcContractNode[]>()
  for (const arcNode of vol.arcs ?? []) {
    const firstMatch = arcNode.chapterRange?.[0]
      ?? vol.chapters.find((c) => c.arc === arcNode.arc)?.chapter
      ?? vol.chapters[0]?.chapter
      ?? 1
    const list = byStartChapter.get(firstMatch) ?? []
    list.push(arcNode)
    byStartChapter.set(firstMatch, list)
  }
  return byStartChapter
}

/**
 * 跨卷/弧/章进出口合同树校验：
 *   - 悬空依赖（entryRequirements 引用前置未交付物品/事实或已死亡人物）
 *   - 重复开启未闭合线头（openedThreads / threadHandovers）
 *   - dueChapter 逾期伏笔
 */
export function validateOutlineIoContractTree(model: OutlineModel): OutlineIoContractValidationResult {
  const state: IoWalkState = {
    heldItems: new Set<string>(),
    facts: new Set<string>(),
    deadCharacters: new Set<string>(),
    openThreads: new Map(),
    reportedOverdue: new Set(),
    issues: [],
  }

  const volumes = [...(model.volumes ?? [])].sort((a, b) => a.number - b.number)
  let maxChapterSeen = 0

  for (const vol of volumes) {
    const volId = `volume:${vol.number}`
    const chapters = [...(vol.chapters ?? [])].sort((a, b) => a.chapter - b.chapter)
    const firstVolChapter = chapters[0]?.chapter ?? 1
    const lastVolChapter = chapters[chapters.length - 1]?.chapter ?? firstVolChapter

    checkEntryRequirements(state, vol.ioContract, "volume", volId, firstVolChapter)
    const arcByStart = buildArcMap(vol)
    const activeArcEndMap = new Map<number, OutlineArcContractNode[]>()

    for (const ch of chapters) {
      maxChapterSeen = Math.max(maxChapterSeen, ch.chapter)
      for (const arcNode of arcByStart.get(ch.chapter) ?? []) {
        const arcId = `${volId}/arc:${arcNode.arc}`
        checkEntryRequirements(state, arcNode.ioContract, "arc", arcId, ch.chapter)
        const endCh = arcNode.chapterRange?.[1] ?? ch.chapter
        const endList = activeArcEndMap.get(endCh) ?? []
        endList.push(arcNode)
        activeArcEndMap.set(endCh, endList)
      }

      checkEntryRequirements(state, ch.ioContract, "chapter", ch.id, ch.chapter)
      applyDeliverablesAndHandovers(state, ch.ioContract, "chapter", ch.id, ch.chapter)
      collectChapterLegacySeeds(state, ch)
      checkOverdueAtChapter(state, ch.chapter, "chapter", ch.id)

      for (const arcNode of activeArcEndMap.get(ch.chapter) ?? []) {
        const arcId = `${volId}/arc:${arcNode.arc}`
        applyDeliverablesAndHandovers(state, arcNode.ioContract, "arc", arcId, ch.chapter)
      }
    }

    applyDeliverablesAndHandovers(state, vol.ioContract, "volume", volId, lastVolChapter)
    checkOverdueAtChapter(state, Math.max(maxChapterSeen, lastVolChapter), "volume", volId)
  }

  const ok = state.issues.length === 0
  return {
    ok,
    issues: state.issues,
    summary: ok
      ? "进出口合同树校验通过"
      : `发现 ${state.issues.length} 处进出口合同冲突`,
  }
}

/**
 * 从合并大纲文本或 JSON 块中尝试解析 OutlineModel（供多 Agent 编排门控与质量检查消费）。
 */
export function tryExtractOutlineModelForIoGate(text: string): OutlineModel | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? trimmed
  const jsonStart = fence.indexOf("{")
  const jsonEnd = fence.lastIndexOf("}")
  if (jsonStart < 0 || jsonEnd <= jsonStart) return null
  try {
    const parsed = JSON.parse(fence.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>
    if (parsed && Array.isArray(parsed.volumes)) {
      return parsed as unknown as OutlineModel
    }
  } catch {
    return null
  }
  return null
}
