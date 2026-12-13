/**
 * corkboard-dnd-canvas.tsx — 基于 @dnd-kit 的排序网格与自由 2D 软木板画布。
 *
 * 严格遵循 Draft-first：拖拽或移动卡片只生成排序/坐标草案预览，
 * 不直接改写正式章节文件，也不向 `.novel/` 写入未登记文件。
 *
 * @license MIT © Niko Buddy
 */
import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useDraggable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core"
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import { ArrowDown, ArrowUp, Check, FileText, GripVertical, Move, Trash2, X } from "lucide-react"

export interface CorkboardCard {
  chapterNumber: number
  title?: string
  summary: string
  wordCount?: number
  emotions: string[]
}

export type CorkboardViewMode = "grid" | "canvas"

export interface CorkboardCardPosition {
  readonly x: number
  readonly y: number
}

export interface CorkboardReorderDraft {
  readonly version: 1
  readonly status: "pending" | "saved"
  readonly originalOrder: readonly number[]
  readonly draftOrder: readonly number[]
  readonly positions: Readonly<Record<number, CorkboardCardPosition>>
  readonly updatedAt: string
}

export function defaultCanvasPosition(index: number): CorkboardCardPosition {
  const col = index % 3
  const row = Math.floor(index / 3)
  return { x: 16 + col * 256, y: 16 + row * 188 }
}

interface CardActionsProps {
  readonly card: CorkboardCard
  readonly pendingDelete: number | null
  readonly busyChapter: number | null
  readonly onOpenChapter: (chapterNumber: number) => void
  readonly onDeleteChapter: (chapterNumber: number) => void
  readonly onSetPendingDelete: (chapterNumber: number | null) => void
}

function CardHeaderActions({
  card,
  pendingDelete,
  busyChapter,
  onOpenChapter,
  onDeleteChapter,
  onSetPendingDelete,
}: CardActionsProps) {
  const { t } = useTranslation()
  if (pendingDelete === card.chapterNumber) {
    return (
      <>
        <button
          type="button"
          onClick={() => onDeleteChapter(card.chapterNumber)}
          disabled={busyChapter === card.chapterNumber}
          title={t("novel.corkboard.confirmDelete", { defaultValue: "确认删除" })}
          className="rounded bg-destructive p-1 text-destructive-foreground hover:opacity-90 disabled:opacity-50"
        >
          <Check className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => onSetPendingDelete(null)}
          title={t("novel.corkboard.cancelDelete", { defaultValue: "取消" })}
          className="rounded bg-muted p-1 text-foreground hover:opacity-80"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </>
    )
  }
  return (
    <>
      <button
        type="button"
        onClick={() => onOpenChapter(card.chapterNumber)}
        title={t("novel.corkboard.openChapter", { defaultValue: "打开章节" })}
        className="rounded bg-muted p-1 text-foreground hover:bg-accent hover:text-foreground"
      >
        <FileText className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onClick={() => onSetPendingDelete(card.chapterNumber)}
        title={t("novel.corkboard.deleteChapter", { defaultValue: "删除" })}
        className="rounded bg-muted p-1 text-foreground hover:bg-destructive/20 hover:text-destructive"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </>
  )
}

function CardBody({
  card,
  draftSlotIndex,
}: {
  readonly card: CorkboardCard
  readonly draftSlotIndex?: number
}) {
  const { t } = useTranslation()
  return (
    <>
      <div className="flex items-center justify-between gap-2 pr-12">
        <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
          {t("novel.corkboard.chapter", { num: card.chapterNumber })}
        </span>
        <div className="flex items-center gap-1.5">
          {draftSlotIndex !== undefined && (
            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
              #{draftSlotIndex + 1}
            </span>
          )}
          {typeof card.wordCount === "number" && (
            <span className="text-xs text-muted-foreground">
              {t("novel.corkboard.words", { count: card.wordCount })}
            </span>
          )}
        </div>
      </div>
      {card.title && <h3 className="truncate text-sm font-semibold">{card.title}</h3>}
      <p className="line-clamp-4 text-xs leading-relaxed text-muted-foreground">
        {card.summary || t("novel.corkboard.noSummary")}
      </p>
      {card.emotions.length > 0 && (
        <div className="mt-auto flex flex-wrap gap-1 pt-1" data-corkboard-emotions={card.chapterNumber}>
          {card.emotions.map((emotion) => (
            <span key={emotion} className="rounded bg-accent px-1.5 py-0.5 text-xs text-accent-foreground">
              {emotion}
            </span>
          ))}
        </div>
      )}
    </>
  )
}

function SortableCorkboardCard({
  card,
  index,
  total,
  hasDraft,
  onMoveByOffset,
  ...actions
}: CardActionsProps & {
  readonly index: number
  readonly total: number
  readonly hasDraft: boolean
  readonly onMoveByOffset: (chapterNumber: number, offset: -1 | 1) => void
}) {
  const { t } = useTranslation()
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: card.chapterNumber,
  })
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
  }
  return (
    <div
      ref={setNodeRef}
      style={style}
      data-corkboard-card={card.chapterNumber}
      className="group relative flex flex-col gap-2 rounded-lg border bg-card p-3 transition-colors hover:border-primary/40"
    >
      <div className="absolute right-2 top-2 flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <button
          type="button"
          aria-label={t("novel.corkboard.dragCard", { num: card.chapterNumber, defaultValue: `拖拽第${card.chapterNumber}章` })}
          className="cursor-grab rounded bg-muted p-1 text-muted-foreground hover:text-foreground"
          {...attributes}
          {...listeners}
        >
          <GripVertical className="h-3.5 w-3.5" />
        </button>
        {total > 1 && (
          <>
            <button
              type="button"
              data-testid={`corkboard-move-up-${card.chapterNumber}`}
              disabled={index === 0}
              onClick={() => onMoveByOffset(card.chapterNumber, -1)}
              title={t("novel.corkboard.moveUp", { defaultValue: "前移草案序位" })}
              className="rounded bg-muted p-1 text-foreground hover:bg-accent disabled:opacity-40"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid={`corkboard-move-down-${card.chapterNumber}`}
              disabled={index === total - 1}
              onClick={() => onMoveByOffset(card.chapterNumber, 1)}
              title={t("novel.corkboard.moveDown", { defaultValue: "后移草案序位" })}
              className="rounded bg-muted p-1 text-foreground hover:bg-accent disabled:opacity-40"
            >
              <ArrowDown className="h-3.5 w-3.5" />
            </button>
          </>
        )}
        <CardHeaderActions card={card} {...actions} />
      </div>
      <CardBody card={card} draftSlotIndex={hasDraft ? index : undefined} />
    </div>
  )
}

function Draggable2DCorkboardCard({
  card,
  position,
  onNudgePosition,
  ...actions
}: CardActionsProps & {
  readonly position: CorkboardCardPosition
  readonly onNudgePosition: (chapterNumber: number, dx: number, dy: number) => void
}) {
  const { t } = useTranslation()
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: card.chapterNumber,
  })
  const tx = transform ? transform.x : 0
  const ty = transform ? transform.y : 0
  const style = {
    left: `${position.x}px`,
    top: `${position.y}px`,
    transform: CSS.Translate.toString(transform),
    zIndex: isDragging ? 20 : 1,
  }
  return (
    <div
      ref={setNodeRef}
      style={style}
      data-corkboard-card={card.chapterNumber}
      data-pos-x={Math.round(position.x + tx)}
      data-pos-y={Math.round(position.y + ty)}
      className="group absolute flex w-60 flex-col gap-2 rounded-lg border bg-card p-3 elevation-1 transition-colors hover:border-primary/40"
    >
      <div className="absolute right-2 top-2 flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <button
          type="button"
          data-testid={`corkboard-2d-drag-${card.chapterNumber}`}
          aria-label={t("novel.corkboard.move2d", { num: card.chapterNumber, defaultValue: `移动第${card.chapterNumber}章坐标` })}
          className="cursor-grab rounded bg-muted p-1 text-muted-foreground hover:text-foreground"
          {...attributes}
          {...listeners}
        >
          <Move className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          data-testid={`corkboard-2d-nudge-${card.chapterNumber}`}
          onClick={() => onNudgePosition(card.chapterNumber, 40, 24)}
          title={t("novel.corkboard.nudge2d", { defaultValue: "偏移卡片位置" })}
          className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground hover:bg-accent"
        >
          +XY
        </button>
        <CardHeaderActions card={card} {...actions} />
      </div>
      <CardBody card={card} />
      <div className="text-[10px] font-mono text-muted-foreground">
        ({Math.round(position.x)}, {Math.round(position.y)})
      </div>
    </div>
  )
}

function CorkboardDraftPreviewBanner({
  draft,
  onApplyDraft,
  onDiscardDraft,
}: {
  readonly draft: CorkboardReorderDraft
  readonly onApplyDraft: () => void
  readonly onDiscardDraft: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="corkboard-draft-preview"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
    >
      <div className="space-y-0.5">
        <p className="font-medium text-foreground">
          {t("novel.corkboard.draftTitle", { defaultValue: "章节重排草案预览（Draft-first · 未改动正式正文）" })}
        </p>
        <p className="font-mono text-[11px] text-muted-foreground">
          {t("novel.corkboard.draftCompare", {
            before: draft.originalOrder.join(" → "),
            after: draft.draftOrder.join(" → "),
            defaultValue: `重排前：${draft.originalOrder.join(" → ")} ｜ 重排后：${draft.draftOrder.join(" → ")}`,
          })}
        </p>
      </div>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          data-testid="corkboard-apply-draft"
          onClick={onApplyDraft}
          className="rounded bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:opacity-90"
        >
          {t("novel.corkboard.applyDraft", { defaultValue: "应用排序草案" })}
        </button>
        <button
          type="button"
          data-testid="corkboard-discard-draft"
          onClick={onDiscardDraft}
          className="rounded border bg-background px-2.5 py-1 text-xs text-foreground hover:bg-accent"
        >
          {t("novel.corkboard.discardDraft", { defaultValue: "放弃草案" })}
        </button>
      </div>
    </div>
  )
}

export interface CorkboardDndCanvasProps {
  readonly mode: CorkboardViewMode
  readonly cards: readonly CorkboardCard[]
  readonly draft: CorkboardReorderDraft | null
  readonly pendingDelete: number | null
  readonly busyChapter: number | null
  readonly onOpenChapter: (chapterNumber: number) => void
  readonly onDeleteChapter: (chapterNumber: number) => void
  readonly onSetPendingDelete: (chapterNumber: number | null) => void
  readonly onUpdateOrder: (nextOrder: number[]) => void
  readonly onUpdatePosition: (chapterNumber: number, nextPos: CorkboardCardPosition) => void
  readonly onApplyDraft: () => void
  readonly onDiscardDraft: () => void
}

export function CorkboardDndCanvas({
  mode,
  cards,
  draft,
  pendingDelete,
  busyChapter,
  onOpenChapter,
  onDeleteChapter,
  onSetPendingDelete,
  onUpdateOrder,
  onUpdatePosition,
  onApplyDraft,
  onDiscardDraft,
}: CorkboardDndCanvasProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  const orderedCards = useMemo(() => {
    if (!draft) return [...cards]
    const byNum = new Map(cards.map((c) => [c.chapterNumber, c]))
    const ordered: CorkboardCard[] = []
    for (const num of draft.draftOrder) {
      const card = byNum.get(num)
      if (card) {
        ordered.push(card)
        byNum.delete(num)
      }
    }
    return [...ordered, ...byNum.values()]
  }, [cards, draft])

  const orderedIds = useMemo(() => orderedCards.map((c) => c.chapterNumber), [orderedCards])
  const positions = useMemo(() => {
    const map: Record<number, CorkboardCardPosition> = {}
    orderedCards.forEach((c, idx) => {
      map[c.chapterNumber] = draft?.positions[c.chapterNumber] ?? defaultCanvasPosition(idx)
    })
    return map
  }, [orderedCards, draft])

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over, delta } = event
    const activeNum = Number(active.id)
    if (!Number.isFinite(activeNum)) return
    if (mode === "canvas") {
      const cur = positions[activeNum] ?? { x: 16, y: 16 }
      onUpdatePosition(activeNum, {
        x: Math.max(0, Math.round(cur.x + delta.x)),
        y: Math.max(0, Math.round(cur.y + delta.y)),
      })
      return
    }
    if (!over || active.id === over.id) return
    const overNum = Number(over.id)
    const oldIndex = orderedIds.indexOf(activeNum)
    const newIndex = orderedIds.indexOf(overNum)
    if (oldIndex !== -1 && newIndex !== -1) {
      onUpdateOrder(arrayMove(orderedIds, oldIndex, newIndex))
    }
  }

  const handleMoveByOffset = (chapterNumber: number, offset: -1 | 1) => {
    const idx = orderedIds.indexOf(chapterNumber)
    const target = idx + offset
    if (idx < 0 || target < 0 || target >= orderedIds.length) return
    onUpdateOrder(arrayMove(orderedIds, idx, target))
  }

  const handleNudge = (chapterNumber: number, dx: number, dy: number) => {
    const cur = positions[chapterNumber] ?? { x: 16, y: 16 }
    onUpdatePosition(chapterNumber, { x: Math.max(0, cur.x + dx), y: Math.max(0, cur.y + dy) })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col space-y-3">
      {draft && (
        <CorkboardDraftPreviewBanner
          draft={draft}
          onApplyDraft={onApplyDraft}
          onDiscardDraft={onDiscardDraft}
        />
      )}

      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        {mode === "canvas" ? (
          <div
            data-testid="corkboard-2d-canvas"
            className="relative min-h-[560px] flex-1 w-full overflow-auto rounded-lg border bg-muted/20"
          >
            {orderedCards.map((card) => (
              <Draggable2DCorkboardCard
                key={card.chapterNumber}
                card={card}
                position={positions[card.chapterNumber] ?? { x: 16, y: 16 }}
                pendingDelete={pendingDelete}
                busyChapter={busyChapter}
                onOpenChapter={onOpenChapter}
                onDeleteChapter={onDeleteChapter}
                onSetPendingDelete={onSetPendingDelete}
                onNudgePosition={handleNudge}
              />
            ))}
          </div>
        ) : (
          <SortableContext items={orderedIds} strategy={rectSortingStrategy}>
            <div data-testid="corkboard-grid" className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
              {orderedCards.map((card, idx) => (
                <SortableCorkboardCard
                  key={card.chapterNumber}
                  card={card}
                  index={idx}
                  total={orderedCards.length}
                  hasDraft={Boolean(draft)}
                  pendingDelete={pendingDelete}
                  busyChapter={busyChapter}
                  onOpenChapter={onOpenChapter}
                  onDeleteChapter={onDeleteChapter}
                  onSetPendingDelete={onSetPendingDelete}
                  onMoveByOffset={handleMoveByOffset}
                />
              ))}
            </div>
          </SortableContext>
        )}
      </DndContext>
    </div>
  )
}
