"use client"

import { useState, useMemo, type MutableRefObject } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import type { RecognizedCharacter } from "@/lib/novel/character"
import { Check, Search } from "lucide-react"

export interface CharacterSelectionPanelProps {
  characters: RecognizedCharacter[]
  selectedIds: string[]
  onToggle: (id: string) => void
  onSelectAllMain: () => void
  onClear: () => void
  onDeepExtract: () => void
  onSimpleExtract: () => void
  onCancel: () => void
  /** 关闭弹窗（X / 返回）：应回到章节选择页，而不是取消整个任务。默认回退到 onCancel。 */
  onClose?: () => void
  /**
   * UAT C7-2：同一次 Escape 派发中，若 Radix 工作台（外层）已先行关闭并同步重渲染，
   * 本弹窗（Base UI 独立监听）仍会收到 escape-key —— 通过 ref 传递"已消费"标志：
   * 置位时本次 Esc 不关闭弹窗，且消费后复位（下一次 Esc 恢复默认行为）。
   */
  escapeSuppressRef?: MutableRefObject<boolean>
  /** UAT C7-2 反向：本弹窗因 escape-key 关闭时（dismiss 前）回调，父层面板用于在同次派发中阻止自身级联关闭。 */
  onEscapedDismiss?: () => void
  /** UAT C7-2：工作台打开期间弹窗非模态，释放焦点陷阱与 scroll lock。 */
  nonModal?: boolean
  // 受控搜索词和排序（默认内部 state）
  search?: string
  sortBy?: "importance" | "appearances"
}

function CharacterSelectionRow({
  character: c,
  checked,
  onToggle,
}: {
  character: CharacterSelectionPanelProps["characters"][number]
  checked: boolean
  onToggle: (id: string) => void
}) {
  const { t } = useTranslation()
  const isProtagonist = /^主角$/.test(c.category)
  const isSupporting = /^配角$/.test(c.category)
  const categoryLabel = isProtagonist
    ? t("components.novelB.characterSelectionPanel.categoryProtagonist")
    : isSupporting
    ? t("components.novelB.characterSelectionPanel.categorySupporting")
    : /^次要$/.test(c.category)
    ? t("components.novelB.characterSelectionPanel.categoryMinor")
    : c.category
  return (
    <li
      tabIndex={0}
      role="checkbox"
      aria-checked={checked}
      aria-label={c.name}
      className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      onClick={() => onToggle(c.id)}
      onKeyDown={(e) => {
        // UX-G3-D6: 整行此前鼠标独占；Enter/Space 与 mindmap-views 同口径可达。
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault()
          onToggle(c.id)
        }
      }}
      data-testid={`character-row-${c.id}`}
    >
      <span
        aria-hidden="true"
        data-testid={`character-checkbox-visual-${c.id}`}
        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
          checked
            ? "border-primary bg-primary text-primary-foreground"
            : "border-input bg-background"
        }`}
      >
        {checked ? <Check className="h-3 w-3" /> : null}
      </span>
      <span className="font-medium">{c.name}</span>
      <span
        className={`text-xs px-2 py-0.5 rounded ${
          isProtagonist
            ? "bg-primary text-primary-foreground"
            : isSupporting
            ? "bg-secondary text-secondary-foreground"
            : "bg-muted text-muted-foreground"
        }`}
      >
        {categoryLabel}
      </span>
      <span className="text-xs text-muted-foreground ml-auto">
        {t("components.novelB.characterSelectionPanel.rowStats", { appearances: c.appearances, score: c.importanceScore })}
      </span>
    </li>
  )
}

export function CharacterSelectionPanel(props: CharacterSelectionPanelProps) {
  const { t } = useTranslation()
  const {
    characters,
    selectedIds,
    onToggle,
    onSelectAllMain,
    onClear,
    onDeepExtract,
    onSimpleExtract,
    onCancel,
    onClose,
    escapeSuppressRef,
    onEscapedDismiss,
    nonModal = false,
  } = props
  const dismiss = onClose ?? onCancel
  const [search, setSearch] = useState("")
  const [sortBy, setSortBy] = useState<"importance" | "appearances">("importance")

  const filtered = useMemo(() => {
    const list = characters.filter(
      (c) => !search || c.name.includes(search)
    )
    return list.sort((a, b) =>
      sortBy === "importance"
        ? b.importanceScore - a.importanceScore
        : b.appearances - a.appearances
    )
  }, [characters, search, sortBy])

  const selectedCount = selectedIds.length
  const canExtract = selectedCount > 0

  return (
    <Dialog
      open
      modal={nonModal ? false : undefined}
      onOpenChange={(o, details) => {
        // UAT C7-2：同一次 Esc 派发中 Radix 工作台已先行关闭时，本次 Esc 不关闭弹窗。
        if (!o && details?.reason === "escape-key" && escapeSuppressRef?.current) {
          escapeSuppressRef.current = false
          return
        }
        if (!o) {
          // UAT C7-2 反向：通知父层"本弹窗被 Esc 关闭"，同次派发中阻止外层面板级联取消
          if (details?.reason === "escape-key") onEscapedDismiss?.()
          dismiss()
        }
      }}
    >
      <DialogContent className="max-w-2xl max-h-[80vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>{t("components.novelB.characterSelectionPanel.dialogTitle", { count: characters.length })}</DialogTitle>
        </DialogHeader>

        <div className="flex items-center gap-2 mb-3">
          <div className="relative flex-1">
            <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder={t("novel.searchCharacterName")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-8"
            />
          </div>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as "importance" | "appearances")}
            className="border rounded px-2 py-1 text-sm"
          >
            <option value="importance">{t("novel.sortByImportance")}</option>
            <option value="appearances">{t("novel.sortByAppearances")}</option>
          </select>
          <Button variant="outline" size="sm" onClick={onSelectAllMain}>
            {t("components.novelB.characterSelectionPanel.selectAllMain")}
          </Button>
          <Button variant="ghost" size="sm" onClick={onClear}>
            {t("components.novelB.characterSelectionPanel.clearSelection")}
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto border rounded min-h-0">
          {filtered.length === 0 ? (
            <p className="p-4 text-center text-muted-foreground">{t("novel.noMatchingCharacter")}</p>
          ) : (
            <ul>
              {filtered.map((c) => (
                <CharacterSelectionRow
                  key={c.id}
                  character={c}
                  checked={selectedIds.includes(c.id)}
                  onToggle={onToggle}
                />
              ))}
            </ul>
          )}
        </div>

        <div className="mt-2 text-sm text-muted-foreground">
          {t("components.novelB.characterSelectionPanel.selectedSummary", { count: selectedCount })}
        </div>

        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={dismiss}>{t("novel.backToChapter")}</Button>
          <Button
            disabled={!canExtract}
            onClick={onDeepExtract}
            variant="default"
          >
            {t("components.novelB.characterSelectionPanel.deepExtractButton", { count: selectedCount })}
          </Button>
          <Button
            disabled={!canExtract}
            onClick={onSimpleExtract}
            variant="outline"
            className="border-warning/50 bg-warning/15 text-warning-foreground hover:bg-warning/25"
          >
            {t("components.novelB.characterSelectionPanel.simpleExtractButton", { count: selectedCount })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
