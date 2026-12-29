/**
 * S2b (roadmap R07): chase_debt 债务台账纯函数（webnovel 契约移植）。
 *
 * Extracted from `novel-session-status.ts`: pure chase-debt computation,
 * interest accrual, hook creation, and status transition helpers.
 */
import type { NovelSessionStatus } from "../novel-session-status"
import type { ChaseDebt, ChaseDebtEvent, ChaseDebtStatus } from "./novel-session-status-types"

/** 计算某债务在给定章节的未偿状态 (interest 累加 + 到期判定)。 */
export function computeChaseDebtState(
  debt: ChaseDebt,
  currentChapter: number,
  events: readonly ChaseDebtEvent[],
): { current_amount: number; status: ChaseDebtStatus } {
  if (debt.status === "paid" || debt.status === "written_off") {
    return { current_amount: debt.current_amount, status: debt.status }
  }
  // 计息: 从 source_chapter 起每章利息率累加 (interest_accrued 事件防重复计息)
  const accruedEvents = events.filter((e) => e.debt_id === debt.id && e.event_type === "interest_accrued")
  let amount = debt.original_amount
  for (const e of accruedEvents) {
    amount += e.amount
  }
  // 部分还款减少
  for (const e of events) {
    if (e.debt_id !== debt.id) continue
    if (e.event_type === "partial_payment" || e.event_type === "full_payment") {
      amount -= e.amount
    }
  }
  amount = Math.max(0, amount)
  // 到期判定: currentChapter >= due_chapter 且未偿清 → overdue
  const status: ChaseDebtStatus =
    currentChapter >= debt.due_chapter && amount > 0 ? "overdue" : debt.status
  return { current_amount: amount, status }
}

/**
 * 记录计息事件 (防重复计息: 同一 debt 在同一 chapter 只计一次)。
 * 返回新增事件; 已存在相同 debt_id+chapter 的 interest_accrued 则返回 null。
 */
export function accrueChaseDebtInterest(
  events: readonly ChaseDebtEvent[],
  debtId: string,
  chapter: number,
  interestAmount: number,
): ChaseDebtEvent | null {
  const existing = events.some(
    (e) => e.debt_id === debtId && e.event_type === "interest_accrued" && e.chapter === chapter,
  )
  if (existing) return null
  return { debt_id: debtId, event_type: "interest_accrued", amount: interestAmount, chapter }
}

/** 活跃/未结清追读债务滚动上限（防 300 章连载 O(N²) 膨胀）。 */
export const MAX_ACTIVE_CHASE_DEBTS = 20
/** 债务台账保留总记录上限（优先保留活跃/逾期，其余保留最近已结清/核销）。 */
export const MAX_CHASE_DEBT_RECORDS = 60
/** 债务事件日志滚动上限（优先保留活跃债务事件，防止 status.json 平方级膨胀）。 */
export const MAX_CHASE_DEBT_EVENTS = 200
/** 逾期宽限章数：超过 due_chapter + 宽限章仍未手动结清则自动归档为 written_off。 */
export const OVERDUE_AUTO_WRITEOFF_GRACE_CHAPTERS = 10

function isOpenChaseDebt(debt: ChaseDebt): boolean {
  return debt.status === "active" || debt.status === "overdue"
}

function nextChaseDebtOrdinal(debts: readonly ChaseDebt[]): number {
  let maxOrdinal = 0
  for (const debt of debts) {
    const match = /^chase-\d+-(\d+)$/.exec(debt.id)
    if (match) {
      const ordinal = Number(match[1])
      if (Number.isSafeInteger(ordinal) && ordinal > maxOrdinal) {
        maxOrdinal = ordinal
      }
    }
  }
  return Math.max(maxOrdinal, debts.length) + 1
}

function compactChaseDebtLedger(
  debts: readonly ChaseDebt[],
  events: readonly ChaseDebtEvent[],
  currentChapter: number,
): { debts: ChaseDebt[]; debt_events: ChaseDebtEvent[]; mutated: boolean } {
  let mutated = false
  const nextDebts: ChaseDebt[] = debts.map((debt) => ({ ...debt }))
  const appendedEvents: ChaseDebtEvent[] = []

  // 1. 将超宽限期的历史逾期债务自动归档为 written_off，终止无限计息
  for (let i = 0; i < nextDebts.length; i += 1) {
    const debt = nextDebts[i]!
    if (!isOpenChaseDebt(debt)) continue
    if (currentChapter >= debt.due_chapter + OVERDUE_AUTO_WRITEOFF_GRACE_CHAPTERS) {
      const computed = computeChaseDebtState(debt, currentChapter, events)
      nextDebts[i] = {
        ...debt,
        current_amount: computed.current_amount,
        status: "written_off",
      }
      appendedEvents.push({
        debt_id: debt.id,
        event_type: "written_off",
        amount: 0,
        chapter: currentChapter,
        note: "auto-archived after overdue grace window",
      })
      mutated = true
    }
  }

  // 2. 若活跃/逾期债务仍超出滚动上限，自动归档最早的旧债务
  const openIndices: number[] = []
  for (let i = 0; i < nextDebts.length; i += 1) {
    if (isOpenChaseDebt(nextDebts[i]!)) openIndices.push(i)
  }
  if (openIndices.length > MAX_ACTIVE_CHASE_DEBTS) {
    openIndices.sort((a, b) => nextDebts[a]!.source_chapter - nextDebts[b]!.source_chapter || a - b)
    const overflowCount = openIndices.length - MAX_ACTIVE_CHASE_DEBTS
    for (let k = 0; k < overflowCount; k += 1) {
      const idx = openIndices[k]!
      const debt = nextDebts[idx]!
      const computed = computeChaseDebtState(debt, currentChapter, events)
      nextDebts[idx] = {
        ...debt,
        current_amount: computed.current_amount,
        status: "written_off",
      }
      appendedEvents.push({
        debt_id: debt.id,
        event_type: "written_off",
        amount: 0,
        chapter: currentChapter,
        note: "auto-archived by active debt cap",
      })
      mutated = true
    }
  }

  // 3. 限制总债务记录数：保留全部活跃/逾期 + 最近关闭记录
  let boundedDebts = nextDebts
  if (boundedDebts.length > MAX_CHASE_DEBT_RECORDS) {
    const openDebts = boundedDebts.filter(isOpenChaseDebt)
    const closedDebts = boundedDebts.filter((d) => !isOpenChaseDebt(d))
    const closedKeep = Math.max(0, MAX_CHASE_DEBT_RECORDS - openDebts.length)
    boundedDebts = [...closedDebts.slice(-closedKeep), ...openDebts]
    mutated = true
  }

  // 4. 限制事件日志总数：优先保留活跃债务事件与最近事件
  let boundedEvents = appendedEvents.length > 0 ? [...events, ...appendedEvents] : [...events]
  if (boundedEvents.length > MAX_CHASE_DEBT_EVENTS) {
    const openDebtIds = new Set(boundedDebts.filter(isOpenChaseDebt).map((d) => d.id))
    const openEvents: ChaseDebtEvent[] = []
    const closedEvents: ChaseDebtEvent[] = []
    for (const ev of boundedEvents) {
      if (openDebtIds.has(ev.debt_id)) openEvents.push(ev)
      else closedEvents.push(ev)
    }
    if (openEvents.length >= MAX_CHASE_DEBT_EVENTS) {
      boundedEvents = openEvents.slice(-MAX_CHASE_DEBT_EVENTS)
    } else {
      const remaining = MAX_CHASE_DEBT_EVENTS - openEvents.length
      boundedEvents = [...closedEvents.slice(-remaining), ...openEvents]
    }
    mutated = true
  }

  return { debts: boundedDebts, debt_events: boundedEvents, mutated }
}

/**
 * 54 号设计 ④: chase_debt 记账人纯函数 (webnovel-writer ChaseDebtMeta 吸收)。
 * 从章节结尾钩子创建追读债务——仅当结尾含明确承诺型悬念 (必须/承诺/三天后/回来等)
 * 才创建, 防误报。additive: 无 chase_debt 字段的 status 原样返回。
 */
export function createChaseDebtFromHook(
  status: NovelSessionStatus,
  chapter: number,
  endingHook: string,
  opts: { dueIn?: number; interestRate?: number } = {},
): NovelSessionStatus {
  const ledger = status.chase_debt
  if (!ledger) return status
  const hook = endingHook.trim()
  if (!hook) return status
  // 承诺型悬念信号: 明确指向「后续必须发生」的表述
  const COMMITMENT_HOOK_RE = /(必须|承诺|答应|三天后|明天|回来|找到|救出|揭开|真相|秘密|危险|危机|来不及|倒计时)/
  if (!COMMITMENT_HOOK_RE.test(hook)) return status
  const dueIn = opts.dueIn ?? 3
  const interestRate = opts.interestRate ?? 0.1
  // 54 终验（hy3 P2）：同章重新生成会重复创建 chase-<ch>-N 债务——按 source_chapter Set 索引去重
  const sourceChapters = new Set(ledger.debts.map((d) => d.source_chapter))
  if (sourceChapters.has(chapter)) return status
  const debt: ChaseDebt = {
    id: `chase-${chapter}-${nextChaseDebtOrdinal(ledger.debts)}`,
    debt_type: "hook_strength",
    original_amount: 1,
    current_amount: 1,
    interest_rate: interestRate,
    source_chapter: chapter,
    due_chapter: chapter + dueIn,
    status: "active",
    ref: "ending-hook",
  }
  const compacted = compactChaseDebtLedger(
    [...ledger.debts, debt],
    [
      ...ledger.debt_events,
      { debt_id: debt.id, event_type: "created", amount: 1, chapter, note: "ending-hook commitment" },
    ],
    chapter,
  )
  return {
    ...status,
    chase_debt: {
      debts: compacted.debts,
      debt_events: compacted.debt_events,
      updated_at: new Date().toISOString(),
    },
  }
}

/**
 * 54 号设计 ④: 章节提交时对既有未偿债务计息 (Set 索引 O(1) 防重复计息 + 滚动归档裁剪)。
 * additive: 无 chase_debt 字段原样返回。
 */
export function accrueAllChaseDebtInterest(
  status: NovelSessionStatus,
  chapter: number,
): NovelSessionStatus {
  const ledger = status.chase_debt
  if (!ledger) return status
  // 先执行逾期归档与滚动上限收敛，避免对超期旧债务继续无效计息
  const compactedBefore = compactChaseDebtLedger(ledger.debts, ledger.debt_events, chapter)
  const accruedKeys = new Set<string>()
  for (const ev of compactedBefore.debt_events) {
    if (ev.event_type === "interest_accrued") {
      accruedKeys.add(`${ev.debt_id}:${ev.chapter}`)
    }
  }
  const newEvents: ChaseDebtEvent[] = []
  for (const debt of compactedBefore.debts) {
    if (debt.status !== "active") continue
    if (chapter <= debt.source_chapter) continue
    const key = `${debt.id}:${chapter}`
    if (accruedKeys.has(key)) continue
    accruedKeys.add(key)
    newEvents.push({
      debt_id: debt.id,
      event_type: "interest_accrued",
      amount: Math.round(debt.original_amount * debt.interest_rate * 100) / 100,
      chapter,
    })
  }
  if (newEvents.length === 0 && !compactedBefore.mutated) return status
  const compactedAfter = compactChaseDebtLedger(
    compactedBefore.debts,
    newEvents.length > 0 ? [...compactedBefore.debt_events, ...newEvents] : compactedBefore.debt_events,
    chapter,
  )
  return {
    ...status,
    chase_debt: {
      ...ledger,
      debts: compactedAfter.debts,
      debt_events: compactedAfter.debt_events,
      updated_at: new Date().toISOString(),
    },
  }
}

/** 更新 status.json 中某债务的状态 (additive: 无 chase_debt 字段或未命中 debtId 则不动；支持可选核销理由 note)。 */
export function updateChaseDebtStatus(
  status: NovelSessionStatus,
  debtId: string,
  newStatus: ChaseDebtStatus,
  chapter: number,
  note?: string,
): NovelSessionStatus {
  const ledger = status.chase_debt
  if (!ledger) return status
  const isClosing = newStatus === "paid" || newStatus === "written_off"
  const debts = ledger.debts.map((d) =>
    d.id === debtId
      ? {
          ...d,
          status: newStatus,
          ...(isClosing ? { current_amount: 0 } : {}),
        }
      : d,
  )
  const trimmedNote = typeof note === "string" && note.trim() ? note.trim() : `status → ${newStatus}`
  return {
    ...status,
    chase_debt: {
      debts,
      debt_events: [
        ...ledger.debt_events,
        {
          debt_id: debtId,
          event_type:
            newStatus === "paid"
              ? "full_payment"
              : newStatus === "written_off"
                ? "written_off"
                : newStatus === "overdue"
                  ? "overdue"
                  : "created",
          amount: 0,
          chapter,
          note: trimmedNote,
        },
      ],
      updated_at: new Date().toISOString(),
    },
  }
}
