// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * BookRulesStagedSection — 分阶段创作红线编辑器子组件。
 *
 * 以外部受控子组件挂载于 `BookRulesPanel`，避免抬升主面板组件体积与圈复杂度。
 */

import { useTranslation } from "react-i18next"
import { Plus, Trash2 } from "lucide-react"
import type { StagedProhibitionRule } from "@/lib/novel/canon"

export interface BookRulesStagedSectionProps {
  readonly items: readonly StagedProhibitionRule[]
  readonly disabled: boolean
  readonly onChange: (next: StagedProhibitionRule[]) => void
}

const INPUT_CLS =
  "h-8 w-full min-w-0 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"

function parseOptionalChapterInput(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const num = Number.parseInt(trimmed, 10)
  return Number.isFinite(num) && num >= 1 ? num : undefined
}

export function BookRulesStagedSection({
  items,
  disabled,
  onChange,
}: BookRulesStagedSectionProps) {
  const { t } = useTranslation()

  const handleAdd = () => {
    const nextIdx = items.length + 1
    const existing = new Set(items.map((item) => item.id))
    let candidateId = `staged-${nextIdx}`
    let seq = nextIdx + 1
    while (existing.has(candidateId)) {
      candidateId = `staged-${seq}`
      seq += 1
    }
    onChange([...items, { id: candidateId, rule: "", phaseLabel: "" }])
  }

  const handlePatch = (index: number, patch: Partial<StagedProhibitionRule>) => {
    onChange(items.map((item, idx) => (idx === index ? { ...item, ...patch } : item)))
  }

  const handleRemove = (index: number) => {
    onChange(items.filter((_, idx) => idx !== index))
  }

  return (
    <div
      data-testid="book-rules-staged-section"
      className="space-y-3 rounded-xl bg-secondary/30 p-3.5 md:col-span-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-foreground">
            {t("canon.bookRules.stagedTitle")}
          </div>
          <p className="text-[0.6875rem] text-muted-foreground">
            {t("canon.bookRules.stagedSubtitle")}
          </p>
        </div>
        <button
          type="button"
          data-testid="book-rules-staged-add"
          disabled={disabled}
          onClick={handleAdd}
          className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          <span>{t("canon.bookRules.stagedAdd")}</span>
        </button>
      </div>

      {items.length === 0 ? (
        <p data-testid="book-rules-staged-empty" className="text-xs text-muted-foreground">
          {t("canon.bookRules.stagedEmpty")}
        </p>
      ) : (
        <div className="space-y-2">
          {items.map((item, idx) => (
            <div
              key={item.id}
              data-testid={`book-rules-staged-row-${idx}`}
              className="grid grid-cols-1 gap-2 rounded-lg border border-border/65 bg-background/70 p-2.5 sm:grid-cols-[120px_88px_88px_minmax(0,1fr)_auto]"
            >
              <input
                type="text"
                disabled={disabled}
                aria-label={t("canon.bookRules.stagedPhaseLabel")}
                placeholder={t("canon.bookRules.stagedPhasePlaceholder")}
                value={item.phaseLabel ?? ""}
                onChange={(e) => handlePatch(idx, { phaseLabel: e.target.value })}
                className={INPUT_CLS}
              />
              <input
                type="number"
                min={1}
                disabled={disabled}
                aria-label={t("canon.bookRules.stagedFromChapter")}
                placeholder={t("canon.bookRules.stagedFromPlaceholder")}
                value={item.fromChapter ?? ""}
                onChange={(e) => handlePatch(idx, { fromChapter: parseOptionalChapterInput(e.target.value) })}
                className={INPUT_CLS}
              />
              <input
                type="number"
                min={1}
                disabled={disabled}
                aria-label={t("canon.bookRules.stagedToChapter")}
                placeholder={t("canon.bookRules.stagedToPlaceholder")}
                value={item.toChapter ?? ""}
                onChange={(e) => handlePatch(idx, { toChapter: parseOptionalChapterInput(e.target.value) })}
                className={INPUT_CLS}
              />
              <input
                type="text"
                disabled={disabled}
                aria-label={t("canon.bookRules.stagedRuleLabel")}
                placeholder={t("canon.bookRules.stagedRulePlaceholder")}
                value={item.rule}
                onChange={(e) => handlePatch(idx, { rule: e.target.value })}
                className={INPUT_CLS}
              />
              <button
                type="button"
                disabled={disabled}
                data-testid={`book-rules-staged-remove-${idx}`}
                aria-label={t("canon.bookRules.stagedRemove")}
                onClick={() => handleRemove(idx)}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border/75 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
