// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { GateOutcome, PendingGate } from "@/lib/novel/kernel"
import type { Foreshadowing, ForeshadowingStatus } from "@/lib/novel/memory"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"

const gateMocks = vi.hoisted(() => ({
  classifyGate: vi.fn(),
  confirmGate: vi.fn(),
  rejectGate: vi.fn(),
}))

vi.mock("@/lib/novel/kernel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/kernel")>()
  return {
    ...actual,
    classifyGate: (...args: unknown[]) => gateMocks.classifyGate(...args),
    confirmGate: (...args: unknown[]) => gateMocks.confirmGate(...args),
    rejectGate: (...args: unknown[]) => gateMocks.rejectGate(...args),
  }
})

import { ConfirmGateDialog, GateHaltBanner } from "@/components/gate/ConfirmGateDialog"
import {
  buildForeshadowingChainIndex,
  buildForeshadowingChainModel,
  filterForeshadowingChainModel,
  resolveForeshadowingWatermark,
} from "./foreshadowing-visual-model"

const NOW = 1_700_000_000_000
const nowMs = () => NOW

function makePending(overrides: Partial<PendingGate> = {}): PendingGate {
  return {
    request_id: "req-ratchet-1",
    op: "write_file",
    target: "wiki/chapters/c01.md",
    class: "irreversible",
    hit_criteria: ["protected_prefix"],
    actor: "agent",
    created_at_ms: NOW - 1000,
    deadline_ms: NOW + 60_000,
    diff_summary: "-old\n+new",
    ...overrides,
  }
}

const OUTCOME = {
  decision: "allowed",
  class: "rebuildable",
  hit_criteria: [],
} as unknown as GateOutcome

describe("coverage-ratchet: components/novel/foreshadowing-visual-model", () => {
  it("覆盖水位下限、缺省数组/非数字章号、无回收章号、非活跃自定义状态、债务乱序映射与分卷窗口命中分支", () => {
    // 1. 水位钳制（锚点 <= 0 / NaN）
    expect(resolveForeshadowingWatermark([], -5)).toBe(1)
    expect(resolveForeshadowingWatermark([], Number.NaN)).toBe(1)

    // 2. 覆盖 safeList(undefined)、非数字 plantedChapter、resolved 无 resolvedChapter/advancedChapters、
    //    自定义状态无 debtItem（命中 L351/L360）、以及两条活跃伏笔按相反紧迫度排列（命中 L503 debtById 回查）
    const items: Foreshadowing[] = [
      {
        id: "fs-recent-normal",
        name: "新埋伏笔",
        description: "刚埋下",
        plantedChapter: 55,
        status: "planted",
        advancedChapters: undefined as unknown as number[],
        relatedCharacters: undefined as unknown as string[],
        relatedEvents: undefined as unknown as string[],
        notes: "",
      },
      {
        id: "fs-old-critical",
        name: "久未推进伏笔",
        description: "很久以前埋下",
        plantedChapter: 1,
        status: "planted",
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "fs-resolved-minimal",
        name: "无显式回收章号伏笔",
        description: "",
        plantedChapter: "bad-chapter" as unknown as number,
        status: "resolved",
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "fs-custom-with-adv",
        name: "异常状态含推进",
        description: "",
        plantedChapter: 5,
        status: "custom_status" as unknown as ForeshadowingStatus,
        advancedChapters: [12],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "fs-custom-no-adv",
        name: "异常状态无推进",
        description: "",
        plantedChapter: 8,
        status: "custom_status" as unknown as ForeshadowingStatus,
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
    ]

    const index = buildForeshadowingChainIndex({ items, anchor: 60 })
    expect(index.allRows).toHaveLength(5)
    // 选中分卷窗口 vol-1-30：起点在 [1, 30] 内的行命中 rowIntersectsWindow L420[0]
    const volPreset = index.presets.find((p) => p.kind === "volume")
    expect(volPreset).toBeDefined()
    const filteredByVol = filterForeshadowingChainModel({
      index,
      windowId: volPreset!.id,
    })
    expect(filteredByVol.rows.length).toBeGreaterThan(0)

    // 3. 空 presets 索引触发 viewStartChapter / viewEndChapter ?? fallback（L576 / L577）
    const noPresetModel = filterForeshadowingChainModel({
      index: { ...index, presets: [] },
      windowId: "missing",
    })
    expect(noPresetModel.viewStartChapter).toBe(index.minChapter)
    expect(noPresetModel.viewEndChapter).toBe(index.maxChapter)

    // 4. 直接调用 buildForeshadowingChainModel 确认端到端
    const fullModel = buildForeshadowingChainModel({
      items,
      anchor: 60,
      windowId: volPreset!.id,
    })
    expect(fullModel.rows.length).toBeGreaterThan(0)
  })
})

describe("coverage-ratchet: components/gate/ConfirmGateDialog", () => {
  beforeEach(() => {
    setupDomGlobals()
    gateMocks.classifyGate.mockReset().mockResolvedValue("require_confirm")
    gateMocks.confirmGate.mockReset().mockResolvedValue(OUTCOME)
    gateMocks.rejectGate.mockReset().mockResolvedValue(OUTCOME)
  })

  afterEach(() => {
    cleanup()
    document.querySelectorAll('[data-testid="app-lock-overlay"]').forEach((el) => el.remove())
  })

  it("覆盖非高危门、derived_rebuildable+destructive_op、未知/空 class 与空 diff_summary 分支", async () => {
    // 1. 非高危 rebuildable（覆盖 dangerous=false：L93 / L279 / L296 / L308）
    const { rerender } = render(
      <ConfirmGateDialog
        pending={makePending({
          class: "rebuildable",
          hit_criteria: ["rebuildable"],
          diff_summary: undefined as unknown as string,
        })}
        nowMs={nowMs}
      />,
    )
    expect(screen.getByTestId("confirm-gate-accept").className).toContain("bg-primary")
    expect(screen.getByTestId("confirm-gate-diff").textContent).toBe("")

    // 2. derived_rebuildable + destructive_op（覆盖 L104[1]）
    rerender(
      <ConfirmGateDialog
        pending={makePending({
          request_id: "req-2",
          class: "derived_rebuildable",
          hit_criteria: ["destructive_op"],
        })}
        nowMs={nowMs}
      />,
    )
    expect(screen.getByTestId("confirm-gate-accept").className).toContain("bg-destructive")

    // 3. 未知 class 与 undefined class（覆盖 L297 全部三元/空值分支）
    rerender(
      <ConfirmGateDialog
        pending={makePending({
          request_id: "req-3",
          class: "mystery_class" as PendingGate["class"],
        })}
        nowMs={nowMs}
      />,
    )
    expect(screen.getByTestId("confirm-gate-class").textContent).toContain("mystery_class")

    rerender(
      <ConfirmGateDialog
        pending={makePending({
          request_id: "req-4",
          class: undefined as unknown as PendingGate["class"],
        })}
        nowMs={nowMs}
      />,
    )
    expect(screen.getByTestId("confirm-gate-class")).toBeTruthy()
  })

  it("覆盖 normalizePolicyDecision 各类对象返回值、卸载取消竞态、锁屏遮罩拦截 Escape 与 GateHaltBanner resuming", async () => {
    // 1. classifyGate 返回对象 { decision: "allow" }
    gateMocks.classifyGate.mockResolvedValueOnce({ decision: "allow" })
    const { rerender, unmount } = render(
      <ConfirmGateDialog pending={makePending({ request_id: "pol-1" })} nowMs={nowMs} />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("confirm-gate-policy-decision").textContent).toBe("allow")
    })

    // 2. 返回 { decision: "" } / { decision: 123 } / {} / null
    for (const [idx, val] of [
      [2, { decision: "" }],
      [3, { decision: 123 }],
      [4, {}],
      [5, null],
    ] as const) {
      gateMocks.classifyGate.mockResolvedValueOnce(val)
      rerender(
        <ConfirmGateDialog pending={makePending({ request_id: `pol-${idx}` })} nowMs={nowMs} />,
      )
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.queryByTestId("confirm-gate-policy-decision")).toBeNull()
    }

    // 3. app-lock-overlay 存在时 Escape 不触发拒绝（L249）
    const lockOverlay = document.createElement("div")
    lockOverlay.setAttribute("data-testid", "app-lock-overlay")
    document.body.appendChild(lockOverlay)
    fireEvent.keyDown(window, { key: "Escape" })
    expect(gateMocks.rejectGate).not.toHaveBeenCalled()
    lockOverlay.remove()
    unmount()

    // 4. classifyGate resolve/reject 前卸载 -> 命中 L138 / L145 cancelled 分支
    let resolveDeferred: ((v: unknown) => void) | undefined
    gateMocks.classifyGate.mockImplementationOnce(
      () => new Promise((resolve) => { resolveDeferred = resolve }),
    )
    const u1 = render(
      <ConfirmGateDialog pending={makePending({ request_id: "cancel-res" })} nowMs={nowMs} />,
    )
    await act(async () => {
      await Promise.resolve()
    })
    u1.unmount()
    await act(async () => {
      resolveDeferred?.("late_decision")
      await Promise.resolve()
    })

    let rejectDeferred: ((err: Error) => void) | undefined
    gateMocks.classifyGate.mockImplementationOnce(
      () => new Promise((_res, reject) => { rejectDeferred = reject }),
    )
    const u2 = render(
      <ConfirmGateDialog pending={makePending({ request_id: "cancel-rej" })} nowMs={nowMs} />,
    )
    await act(async () => {
      await Promise.resolve()
    })
    u2.unmount()
    await act(async () => {
      rejectDeferred?.(new Error("late failure"))
      await Promise.resolve()
    })

    // 5. GateHaltBanner resuming=true（L402）
    render(<GateHaltBanner halted resuming onResume={vi.fn()} />)
    expect(screen.getByTestId("gate-halt-resume")).toBeDisabled()
  })
})
