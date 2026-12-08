/** @vitest-environment jsdom */
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { DragEndEvent } from "@dnd-kit/core"

const dndMocks = vi.hoisted(() => ({
  onDragEnd: null as ((event: DragEndEvent) => void) | null,
  sortableDragging: false,
  draggableDragging: false,
  draggableTransform: null as { x: number; y: number; scaleX: number; scaleY: number } | null,
}))

vi.mock("@dnd-kit/core", () => ({
  DndContext: ({
    children,
    onDragEnd,
  }: {
    children: ReactNode
    onDragEnd?: (event: DragEndEvent) => void
  }) => {
    dndMocks.onDragEnd = onDragEnd ?? null
    return <div data-testid="mock-dnd-context">{children}</div>
  },
  KeyboardSensor: function KeyboardSensor() {},
  PointerSensor: function PointerSensor() {},
  closestCenter: vi.fn(),
  useSensor: vi.fn((sensor: unknown, options?: unknown) => ({ sensor, options })),
  useSensors: vi.fn((...sensors: unknown[]) => sensors),
  useDraggable: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    transform: dndMocks.draggableTransform,
    isDragging: dndMocks.draggableDragging,
  }),
}))

vi.mock("@dnd-kit/sortable", () => ({
  SortableContext: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  arrayMove: <T,>(arr: T[], from: number, to: number): T[] => {
    const next = [...arr]
    const [item] = next.splice(from, 1)
    next.splice(to, 0, item)
    return next
  },
  rectSortingStrategy: vi.fn(),
  sortableKeyboardCoordinates: vi.fn(),
  useSortable: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    transform: null,
    transition: undefined,
    isDragging: dndMocks.sortableDragging,
  }),
}))

import {
  CorkboardDndCanvas,
  defaultCanvasPosition,
  type CorkboardCard,
  type CorkboardReorderDraft,
} from "./corkboard-dnd-canvas"

const sampleCards: CorkboardCard[] = [
  { chapterNumber: 1, title: "序幕", summary: "风暴前夜", wordCount: 1800, emotions: ["紧张"] },
  { chapterNumber: 2, summary: "", emotions: [] },
]

const sampleDraft: CorkboardReorderDraft = {
  version: 1,
  status: "pending",
  originalOrder: [1, 2],
  draftOrder: [999, 2],
  positions: { 2: { x: 100, y: 120 } },
  updatedAt: "2026-12-08T00:00:00.000Z",
}

function makeDragEvent(
  activeId: string | number,
  overId: string | number | null,
  delta = { x: 0, y: 0 },
): DragEndEvent {
  return {
    active: { id: activeId },
    over: overId === null ? null : { id: overId },
    delta,
  } as unknown as DragEndEvent
}

beforeEach(() => {
  dndMocks.onDragEnd = null
  dndMocks.sortableDragging = false
  dndMocks.draggableDragging = false
  dndMocks.draggableTransform = null
})

afterEach(() => cleanup())

describe("CorkboardDndCanvas coverage", () => {
  it("handles grid dragging opacity, missing draftOrder card, and all grid handleDragEnd branches", () => {
    dndMocks.sortableDragging = true
    const onUpdateOrder = vi.fn()
    const onUpdatePosition = vi.fn()
    const onApplyDraft = vi.fn()
    const onDiscardDraft = vi.fn()

    const { container } = render(
      <CorkboardDndCanvas
        mode="grid"
        cards={sampleCards}
        draft={sampleDraft}
        pendingDelete={null}
        busyChapter={null}
        onOpenChapter={vi.fn()}
        onDeleteChapter={vi.fn()}
        onSetPendingDelete={vi.fn()}
        onUpdateOrder={onUpdateOrder}
        onUpdatePosition={onUpdatePosition}
        onApplyDraft={onApplyDraft}
        onDiscardDraft={onDiscardDraft}
      />,
    )

    const card2 = container.querySelector("[data-corkboard-card='2']") as HTMLElement
    expect(card2.style.opacity).toBe("0.6")

    // draftOrder had missing id 999 -> skipped; card 1 appended from byNum.values() -> order [2, 1]
    const cardsInDom = Array.from(container.querySelectorAll("[data-corkboard-card]")).map((el) =>
      el.getAttribute("data-corkboard-card"),
    )
    expect(cardsInDom).toEqual(["2", "1"])

    expect(dndMocks.onDragEnd).not.toBeNull()
    act(() => {
      // Non-finite active id
      dndMocks.onDragEnd?.(makeDragEvent("not-a-number", 1))
      // No over target
      dndMocks.onDragEnd?.(makeDragEvent(2, null))
      // Same active and over id
      dndMocks.onDragEnd?.(makeDragEvent(2, 2))
      // oldIndex === -1
      dndMocks.onDragEnd?.(makeDragEvent(888, 1))
      // newIndex === -1
      dndMocks.onDragEnd?.(makeDragEvent(2, 888))
    })
    expect(onUpdateOrder).not.toHaveBeenCalled()

    act(() => {
      dndMocks.onDragEnd?.(makeDragEvent(2, 1))
    })
    expect(onUpdateOrder).toHaveBeenCalledWith([1, 2])

    fireEvent.click(screen.getByTestId("corkboard-move-down-2"))
    expect(onUpdateOrder).toHaveBeenLastCalledWith([1, 2])

    fireEvent.click(screen.getByTestId("corkboard-move-up-1"))
    expect(onUpdateOrder).toHaveBeenLastCalledWith([1, 2])

    fireEvent.click(screen.getByTestId("corkboard-apply-draft"))
    fireEvent.click(screen.getByTestId("corkboard-discard-draft"))
    expect(onApplyDraft).toHaveBeenCalledTimes(1)
    expect(onDiscardDraft).toHaveBeenCalledTimes(1)
  })

  it("handles 2D canvas dragging transform/zIndex, drag-end position fallback/clamping, nudge, and delete actions", () => {
    dndMocks.draggableDragging = true
    dndMocks.draggableTransform = { x: 18, y: -10, scaleX: 1, scaleY: 1 }
    const onUpdatePosition = vi.fn()
    const onDeleteChapter = vi.fn()
    const onSetPendingDelete = vi.fn()
    const onOpenChapter = vi.fn()

    const { container } = render(
      <CorkboardDndCanvas
        mode="canvas"
        cards={sampleCards}
        draft={sampleDraft}
        pendingDelete={2}
        busyChapter={null}
        onOpenChapter={onOpenChapter}
        onDeleteChapter={onDeleteChapter}
        onSetPendingDelete={onSetPendingDelete}
        onUpdateOrder={vi.fn()}
        onUpdatePosition={onUpdatePosition}
        onApplyDraft={vi.fn()}
        onDiscardDraft={vi.fn()}
      />,
    )

    const card2 = container.querySelector("[data-corkboard-card='2']") as HTMLElement
    expect(card2.style.zIndex).toBe("20")
    expect(card2.getAttribute("data-pos-x")).toBe("118")
    expect(card2.getAttribute("data-pos-y")).toBe("110")

    act(() => {
      // Existing position in draft (100, 120) + delta (12.4, -20.2)
      dndMocks.onDragEnd?.(makeDragEvent(2, null, { x: 12.4, y: -20.2 }))
      // Missing position for chapter 777 -> fallback { x: 16, y: 16 }, clamped to 0
      dndMocks.onDragEnd?.(makeDragEvent(777, null, { x: -50, y: -50 }))
    })
    expect(onUpdatePosition).toHaveBeenNthCalledWith(1, 2, { x: 112, y: 100 })
    expect(onUpdatePosition).toHaveBeenNthCalledWith(2, 777, { x: 0, y: 0 })

    fireEvent.click(screen.getByTestId("corkboard-2d-nudge-2"))
    expect(onUpdatePosition).toHaveBeenLastCalledWith(2, { x: 140, y: 144 })

    expect(defaultCanvasPosition(4)).toEqual({ x: 272, y: 204 })
    expect(onDeleteChapter).not.toHaveBeenCalled()
    expect(onOpenChapter).not.toHaveBeenCalled()
    expect(onSetPendingDelete).not.toHaveBeenCalled()
  })
})
