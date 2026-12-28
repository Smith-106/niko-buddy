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
  // 54 终验（hy3 P2）：同章重新生成会重复创建 chase-<ch>-N 债务——按 source_chapter 去重
  if (ledger.debts.some((d) => d.source_chapter === chapter)) return status
  const debt: ChaseDebt = {
    id: `chase-${chapter}-${ledger.debts.length + 1}`,
    debt_type: "hook_strength",
    original_amount: 1,
    current_amount: 1,
    interest_rate: interestRate,
    source_chapter: chapter,
    due_chapter: chapter + dueIn,
    status: "active",
    ref: "ending-hook",
  }
  return {
    ...status,
    chase_debt: {
      debts: [...ledger.debts, debt],
      debt_events: [
        ...ledger.debt_events,
        { debt_id: debt.id, event_type: "created", amount: 1, chapter, note: "ending-hook commitment" },
      ],
      updated_at: new Date().toISOString(),
    },
  }
}

/**
 * 54 号设计 ④: 章节提交时对既有未偿债务计息 (防重复计息事件溯源)。
 * additive: 无 chase_debt 字段原样返回。
 */
export function accrueAllChaseDebtInterest(
  status: NovelSessionStatus,
  chapter: number,
): NovelSessionStatus {
  const ledger = status.chase_debt
  if (!ledger) return status
  const newEvents: ChaseDebtEvent[] = []
  for (const debt of ledger.debts) {
    if (debt.status !== "active") continue
    if (chapter <= debt.source_chapter) continue
    const event = accrueChaseDebtInterest(
      ledger.debt_events,
      debt.id,
      chapter,
      Math.round(debt.original_amount * debt.interest_rate * 100) / 100,
    )
    if (event) newEvents.push(event)
  }
  if (newEvents.length === 0) return status
  return {
    ...status,
    chase_debt: {
      ...ledger,
      debt_events: [...ledger.debt_events, ...newEvents],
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
