import { useTranslation } from "react-i18next"
import { ArrowDown, ArrowUp, GripVertical, Pencil, Trash2 } from "lucide-react"
import type { SkillCategory } from "@/lib/novel/skills"

const CATEGORY_DRAG_MIME = "application/x-niko-skill-category"

function hasCategoryDragMime(dataTransfer: DataTransfer | null | undefined): boolean {
  const types = dataTransfer?.types
  if (!types) return false
  return Array.from(types).includes(CATEGORY_DRAG_MIME)
}

export function OptionCheckbox({
  label,
  checked,
  testId,
  onToggle,
}: {
  label: string
  checked: boolean
  testId: string
  onToggle: () => void
}) {
  return (
    <label className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs text-muted-foreground">
      <input
        data-testid={testId}
        type="checkbox"
        checked={checked}
        onChange={onToggle}
        className="h-3.5 w-3.5 accent-primary"
      />
      {label}
    </label>
  )
}

export interface SortableCategoryItemProps {
  category: SkillCategory
  count: number
  isSelected: boolean
  isEditing: boolean
  isHovered: boolean
  isDragging?: boolean
  canMoveUp?: boolean
  canMoveDown?: boolean
  editingCategoryName: string
  onSelect: () => void
  onDragStart?: () => void
  onDragEnd?: () => void
  onDropFrom?: (sourceCategoryId: string) => void
  onMoveUp?: () => void
  onMoveDown?: () => void
  onStartEdit: () => void
  onRename: () => void
  onCancelEdit: () => void
  onEditingNameChange: (name: string) => void
  onDelete: () => void
  onMouseEnter: () => void
  onMouseLeave: () => void
}

export function SortableCategoryItem({
  category,
  count,
  isSelected,
  isEditing,
  isHovered,
  isDragging = false,
  canMoveUp = false,
  canMoveDown = false,
  editingCategoryName,
  onSelect,
  onDragStart,
  onDragEnd,
  onDropFrom,
  onMoveUp,
  onMoveDown,
  onStartEdit,
  onRename,
  onCancelEdit,
  onEditingNameChange,
  onDelete,
  onMouseEnter,
  onMouseLeave,
}: SortableCategoryItemProps) {
  const { t } = useTranslation()

  return (
    <div
      data-category-id={category.id}
      draggable={!isEditing}
      onDragStart={(e) => {
        e.dataTransfer?.setData(CATEGORY_DRAG_MIME, category.id)
        onDragStart?.()
      }}
      onDragOver={(e) => {
        if (!hasCategoryDragMime(e.dataTransfer)) return
        e.preventDefault()
      }}
      onDrop={(e) => {
        if (!hasCategoryDragMime(e.dataTransfer)) return
        e.preventDefault()
        const sourceId = e.dataTransfer?.getData(CATEGORY_DRAG_MIME) || ""
        if (sourceId) onDropFrom?.(sourceId)
      }}
      onDragEnd={() => onDragEnd?.()}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className={`group relative ${isDragging ? "z-10 opacity-80 elevation-2" : ""}`}
    >
      {isEditing ? (
        <div className="flex items-center gap-1 rounded-md px-2 py-1">
          <input
            autoFocus
            type="text"
            aria-label={t("common.rename")}
            value={editingCategoryName}
            onChange={(e) => onEditingNameChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                onRename()
              } else if (e.key === "Escape") {
                onCancelEdit()
              }
            }}
            onBlur={onRename}
            className="flex-1 rounded-md border bg-background px-2 py-1 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
      ) : (
        <div
          className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-accent ${
            isSelected ? "bg-accent/60" : ""
          }`}
        >
          <button
            type="button"
            className="inline-flex min-h-6 min-w-6 shrink-0 cursor-grab items-center justify-center text-muted-foreground hover:text-foreground active:cursor-grabbing"
            onClick={(e) => e.stopPropagation()}
            title={t("common.dragSort")}
            aria-label={t("common.dragSort")}
          >
            <GripVertical className="h-4 w-4 shrink-0" />
          </button>
          <button type="button"
            onClick={onSelect}
            className="min-w-0 flex-1 cursor-pointer text-left"
          >
            <span className="block truncate">{category.name}</span>
          </button>
          <span className="shrink-0 text-xs text-muted-foreground">{count}</span>
          <div
            className={`flex shrink-0 items-center gap-1 transition-opacity ${
              isHovered || isSelected
                ? "opacity-100"
                : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              disabled={!canMoveUp}
              onClick={() => onMoveUp?.()}
              className="inline-flex min-h-6 min-w-6 items-center justify-center rounded p-1 text-muted-foreground hover:text-foreground disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title="↑"
              aria-label="move-category-up"
            >
              <ArrowUp className="h-3.5 w-3.5 shrink-0" />
            </button>
            <button
              type="button"
              disabled={!canMoveDown}
              onClick={() => onMoveDown?.()}
              className="inline-flex min-h-6 min-w-6 items-center justify-center rounded p-1 text-muted-foreground hover:text-foreground disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title="↓"
              aria-label="move-category-down"
            >
              <ArrowDown className="h-3.5 w-3.5 shrink-0" />
            </button>
            <button
              type="button"
              onClick={onStartEdit}
              className="inline-flex min-h-6 min-w-6 items-center justify-center rounded p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={t("common.rename")}
              aria-label={t("common.rename")}
            >
              <Pencil className="h-3.5 w-3.5 shrink-0" />
            </button>
            <button
              type="button"
              onClick={onDelete}
              className="inline-flex min-h-6 min-w-6 items-center justify-center rounded p-1 text-muted-foreground hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={t("common.delete")}
              aria-label={t("common.delete")}
            >
              <Trash2 className="h-3.5 w-3.5 shrink-0" />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
