// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化 — 场景预设切换与 P0/P1/P2 质量门门槛配置卡片。
 */

import { useRef, useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { BookOpenCheck, ChevronDown, ChevronRight, Lock, ShieldCheck, SlidersHorizontal } from "lucide-react"
import {
  BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP,
  BOOK_OPTIMIZATION_MAX_RETRIES_HARD_CAP,
  BOOK_OPTIMIZATION_SLOP_PENALTY_WARN_DEFAULT,
  type BookOptimizationChapterScope,
  type BookOptimizationFactLockMode,
  type BookOptimizationFailureAction,
  type BookOptimizationPolicy,
} from "@/lib/novel/book-optimization"
import { SIX_REVIEW_DIMENSION_ORDER, type SixReviewDimensionKey } from "@/lib/novel/review"

interface BookOptimizationPolicyCardProps {
  policy: BookOptimizationPolicy
  disabled: boolean
  onApplyPreset: (preset: "legacy_polish" | "serial_threshold_repair") => void
  onUpdatePolicy: (patch: Partial<BookOptimizationPolicy>) => void
}

function P2DimensionFloorsGrid({
  policy,
  disabled,
  onUpdatePolicy,
}: Pick<BookOptimizationPolicyCardProps, "policy" | "disabled" | "onUpdatePolicy">) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)

  const handleFloorChange = (key: SixReviewDimensionKey, rawValue: string) => {
    const nextFloors: Partial<Record<SixReviewDimensionKey, number>> = {
      ...(policy.p2.dimensionFloors ?? {}),
    }
    if (!rawValue.trim()) {
      delete nextFloors[key]
    } else {
      const parsed = Number(rawValue)
      if (Number.isFinite(parsed)) nextFloors[key] = parsed
    }
    onUpdatePolicy({ p2: { ...policy.p2, dimensionFloors: nextFloors } })
  }

  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <span>{t("reviewCenter.bookOptimization.dimFloorsToggle")}</span>
      </button>
      {expanded && (
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
          {SIX_REVIEW_DIMENSION_ORDER.map((key) => (
            <label key={key} className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">{t(`reviewCenter.dimension.${key}`)}</span>
              <input
                type="number"
                step={0.1}
                min={5}
                max={9.5}
                disabled={disabled}
                placeholder={String(policy.p2.minDimensionScore)}
                value={policy.p2.dimensionFloors?.[key] ?? ""}
                onChange={(e) => handleFloorChange(key, e.target.value)}
                className="rounded-md border border-input bg-background px-2 py-1 text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              />
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

function ScopeAndBudgetSection({
  policy,
  disabled,
  onUpdatePolicy,
}: Pick<BookOptimizationPolicyCardProps, "policy" | "disabled" | "onUpdatePolicy">) {
  const { t } = useTranslation()
  return (
    <div className="grid grid-cols-1 gap-3 border-t border-border/65 pt-3 sm:grid-cols-2 @[54rem]/main:grid-cols-4">
      <label className="flex flex-col gap-1 text-xs">
        <span className="font-semibold text-muted-foreground">{t("reviewCenter.bookOptimization.scopeLabel")}</span>
        <select
          aria-label={t("reviewCenter.bookOptimization.scopeLabel")}
          value={policy.scope}
          disabled={disabled}
          onChange={(e) => onUpdatePolicy({ scope: e.target.value as BookOptimizationChapterScope })}
          className="rounded-md border border-input bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          <option value="flagged">{t("reviewCenter.bookOptimization.scopeFlagged")}</option>
          <option value="range">{t("reviewCenter.bookOptimization.scopeRange")}</option>
          <option value="all">{t("reviewCenter.bookOptimization.scopeAll")}</option>
        </select>
      </label>

      {policy.scope === "range" ? (
        <div className="flex items-end gap-1.5 text-xs">
          <label className="flex flex-1 flex-col gap-1">
            <span className="text-muted-foreground">{t("reviewCenter.bookOptimization.startChapter")}</span>
            <input
              type="number"
              min={1}
              disabled={disabled}
              value={policy.startChapter ?? ""}
              onChange={(e) =>
                onUpdatePolicy({ startChapter: e.target.value ? Number(e.target.value) : undefined })
              }
              className="rounded-md border border-input bg-background px-2 py-1.5 text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            />
          </label>
          <span className="pb-2 text-muted-foreground">-</span>
          <label className="flex flex-1 flex-col gap-1">
            <span className="text-muted-foreground">{t("reviewCenter.bookOptimization.endChapter")}</span>
            <input
              type="number"
              min={1}
              disabled={disabled}
              value={policy.endChapter ?? ""}
              onChange={(e) =>
                onUpdatePolicy({ endChapter: e.target.value ? Number(e.target.value) : undefined })
              }
              className="rounded-md border border-input bg-background px-2 py-1.5 text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            />
          </label>
        </div>
      ) : null}

      <label className="flex flex-col gap-1 text-xs">
        <span className="font-semibold text-muted-foreground">{t("reviewCenter.bookOptimization.budgetCap")}</span>
        <input
          type="number"
          min={1}
          max={BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP}
          disabled={disabled}
          value={policy.maxChaptersPerRun}
          onChange={(e) => onUpdatePolicy({ maxChaptersPerRun: Number(e.target.value) })}
          className="rounded-md border border-input bg-background px-2 py-1.5 text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        />
      </label>

      <label className="flex flex-col gap-1 text-xs">
        <span className="font-semibold text-muted-foreground">{t("reviewCenter.bookOptimization.maxRetries")}</span>
        <input
          type="number"
          min={1}
          max={BOOK_OPTIMIZATION_MAX_RETRIES_HARD_CAP}
          disabled={disabled}
          value={policy.maxRetriesPerChapter}
          onChange={(e) => onUpdatePolicy({ maxRetriesPerChapter: Number(e.target.value) })}
          className="rounded-md border border-input bg-background px-2 py-1.5 text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        />
      </label>

      <label className="flex flex-col gap-1 text-xs">
        <span className="font-semibold text-muted-foreground">{t("reviewCenter.bookOptimization.onGateFailure")}</span>
        <select
          aria-label={t("reviewCenter.bookOptimization.onGateFailure")}
          value={policy.onGateFailure}
          disabled={disabled}
          onChange={(e) => onUpdatePolicy({ onGateFailure: e.target.value as BookOptimizationFailureAction })}
          className="rounded-md border border-input bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          <option value="mark_manual_review">{t("reviewCenter.bookOptimization.failureMarkManual")}</option>
          <option value="pause_batch">{t("reviewCenter.bookOptimization.failurePauseBatch")}</option>
        </select>
      </label>
    </div>
  )
}

function QualityGateThresholdsGrid({
  policy,
  disabled,
  onUpdatePolicy,
}: Pick<BookOptimizationPolicyCardProps, "policy" | "disabled" | "onUpdatePolicy">) {
  const { t } = useTranslation()
  return (
    <div className="grid grid-cols-1 divide-y divide-border/65 border-t border-border/65 pt-4 @[60rem]/main:grid-cols-3 @[60rem]/main:divide-x @[60rem]/main:divide-y-0">
      <div className="py-3 first:pt-0 @[60rem]/main:py-0 @[60rem]/main:pr-4">
        <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Lock className="h-3.5 w-3.5 text-destructive" />
          <span>{t("reviewCenter.bookOptimization.p0Title")}</span>
        </div>
        <p className="mb-2.5 text-xs leading-relaxed text-muted-foreground">{t("reviewCenter.bookOptimization.p0ImmutableHint")}</p>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("reviewCenter.bookOptimization.factLockLabel")}</span>
          <select
            aria-label={t("reviewCenter.bookOptimization.factLockLabel")}
            value={policy.p0.factLockMode}
            disabled={disabled}
            onChange={(e) =>
              onUpdatePolicy({
                p0: { requireZeroErrors: true, factLockMode: e.target.value as BookOptimizationFactLockMode },
              })
            }
            className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            <option value="strict">{t("reviewCenter.bookOptimization.factLockStrict")}</option>
            <option value="consistency_repair">{t("reviewCenter.bookOptimization.factLockRepair")}</option>
          </select>
        </label>
        {policy.p0.factLockMode === "consistency_repair" && (
          <p className="mt-1.5 text-xs text-warning-foreground">
            {t("reviewCenter.bookOptimization.serialForcedHint")}
          </p>
        )}
      </div>

      <div className="py-3 @[60rem]/main:px-4 @[60rem]/main:py-0">
        <div className="mb-2 text-xs font-semibold text-foreground">{t("reviewCenter.bookOptimization.p1Title")}</div>
        <div className="space-y-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">{t("reviewCenter.bookOptimization.p1ModeLabel")}</span>
            <select
              aria-label={t("reviewCenter.bookOptimization.p1ModeLabel")}
              value={policy.p1.mode}
              disabled={disabled}
              onChange={(e) =>
                onUpdatePolicy({ p1: { ...policy.p1, mode: e.target.value as "off" | "warn" | "block" } })
              }
              className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="block">{t("reviewCenter.bookOptimization.p1Block")}</option>
              <option value="warn">{t("reviewCenter.bookOptimization.p1Warn")}</option>
              <option value="off">{t("reviewCenter.bookOptimization.p1Off")}</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">{t("reviewCenter.bookOptimization.maxSlopLabel")}</span>
            <input
              type="number"
              step={0.5}
              min={0}
              max={10}
              disabled={disabled || policy.p1.mode === "off"}
              value={policy.p1.maxSlopPenalty ?? BOOK_OPTIMIZATION_SLOP_PENALTY_WARN_DEFAULT}
              onChange={(e) =>
                onUpdatePolicy({ p1: { ...policy.p1, maxSlopPenalty: Number(e.target.value) } })
              }
              className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            />
          </label>
        </div>
      </div>

      <div className="py-3 last:pb-0 @[60rem]/main:py-0 @[60rem]/main:pl-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-foreground">
          <span className="whitespace-nowrap">{t("reviewCenter.bookOptimization.p2Title")}</span>
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap font-normal text-muted-foreground">
            <input
              type="checkbox"
              checked={policy.p2.enabled}
              disabled={disabled}
              onChange={(e) => onUpdatePolicy({ p2: { ...policy.p2, enabled: e.target.checked } })}
              className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <span>{t("reviewCenter.bookOptimization.p2Enable")}</span>
          </label>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">{t("reviewCenter.bookOptimization.targetMedian")}</span>
            <input
              type="number"
              step={0.1}
              min={6}
              max={9.5}
              disabled={disabled || !policy.p2.enabled}
              value={policy.p2.targetMedianScore}
              onChange={(e) =>
                onUpdatePolicy({ p2: { ...policy.p2, targetMedianScore: Number(e.target.value) } })
              }
              className="rounded-md border border-input bg-background px-2 py-1 text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">{t("reviewCenter.bookOptimization.minDimFloor")}</span>
            <input
              type="number"
              step={0.1}
              min={5}
              max={9.5}
              disabled={disabled || !policy.p2.enabled}
              value={policy.p2.minDimensionScore}
              onChange={(e) =>
                onUpdatePolicy({ p2: { ...policy.p2, minDimensionScore: Number(e.target.value) } })
              }
              className="rounded-md border border-input bg-background px-2 py-1 text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            />
          </label>
        </div>
        {policy.p2.enabled && (
          <P2DimensionFloorsGrid policy={policy} disabled={disabled} onUpdatePolicy={onUpdatePolicy} />
        )}
      </div>
    </div>
  )
}

export function BookOptimizationPolicyCard({
  policy,
  disabled,
  onApplyPreset,
  onUpdatePolicy,
}: BookOptimizationPolicyCardProps) {
  const { t } = useTranslation()
  const legacyRef = useRef<HTMLButtonElement | null>(null)
  const serialRef = useRef<HTMLButtonElement | null>(null)

  const handlePresetKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "ArrowUp" &&
      event.key !== "ArrowDown"
    ) {
      return
    }
    event.preventDefault()
    const next = policy.preset === "legacy_polish" ? "serial_threshold_repair" : "legacy_polish"
    onApplyPreset(next)
    if (next === "legacy_polish") legacyRef.current?.focus()
    else serialRef.current?.focus()
  }

  return (
    <section className="editorial-paper-sheet space-y-5 p-5 sm:p-6" aria-label={t("reviewCenter.bookOptimization.policyTitle")}>
      <div
        data-testid="book-opt-priority-banner"
        className="flex items-center gap-2 border-b border-border/65 pb-3 text-xs text-muted-foreground"
      >
        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span>{t("reviewCenter.bookOptimization.priorityOrderBanner")}</span>
      </div>

      <div
        className="grid grid-cols-1 divide-y divide-border/65 overflow-hidden rounded-lg border border-border/70 sm:grid-cols-2 sm:divide-x sm:divide-y-0"
        role="radiogroup"
        aria-label={t("reviewCenter.bookOptimization.presetGroup")}
      >
        <button
          ref={legacyRef}
          type="button"
          role="radio"
          aria-checked={policy.preset === "legacy_polish"}
          tabIndex={policy.preset === "legacy_polish" ? 0 : -1}
          disabled={disabled}
          data-testid="book-opt-preset-legacy"
          onClick={() => onApplyPreset("legacy_polish")}
          onKeyDown={handlePresetKeyDown}
          className={`flex flex-col gap-1.5 p-3.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 ${
            policy.preset === "legacy_polish"
              ? "bg-accent/55 text-foreground"
              : "bg-transparent text-muted-foreground hover:bg-accent/25"
          }`}
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <BookOpenCheck className="h-4 w-4 text-primary" />
            <span>{t("reviewCenter.bookOptimization.presetLegacyTitle")}</span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("reviewCenter.bookOptimization.presetLegacyDesc")}
          </p>
        </button>

        <button
          ref={serialRef}
          type="button"
          role="radio"
          aria-checked={policy.preset === "serial_threshold_repair"}
          tabIndex={policy.preset === "serial_threshold_repair" ? 0 : -1}
          disabled={disabled}
          data-testid="book-opt-preset-serial"
          onClick={() => onApplyPreset("serial_threshold_repair")}
          onKeyDown={handlePresetKeyDown}
          className={`flex flex-col gap-1.5 p-3.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 ${
            policy.preset === "serial_threshold_repair"
              ? "bg-accent/55 text-foreground"
              : "bg-transparent text-muted-foreground hover:bg-accent/25"
          }`}
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <SlidersHorizontal className="h-4 w-4 text-primary" />
            <span>{t("reviewCenter.bookOptimization.presetSerialTitle")}</span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("reviewCenter.bookOptimization.presetSerialDesc")}
          </p>
        </button>
      </div>

      <QualityGateThresholdsGrid policy={policy} disabled={disabled} onUpdatePolicy={onUpdatePolicy} />
      <ScopeAndBudgetSection policy={policy} disabled={disabled} onUpdatePolicy={onUpdatePolicy} />

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/65 pt-2.5 text-xs">
        <label className="inline-flex cursor-pointer items-center gap-2 text-muted-foreground">
          <input
            type="checkbox"
            checked={policy.ingestAfterAccept}
            disabled={disabled}
            onChange={(e) => onUpdatePolicy({ ingestAfterAccept: e.target.checked })}
            className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <span>{t("reviewCenter.bookOptimization.ingestAfterAccept")}</span>
        </label>
        <input
          type="text"
          disabled={disabled}
          value={policy.extraInstruction ?? ""}
          placeholder={t("reviewCenter.bookOptimization.extraInstructionPlaceholder")}
          onChange={(e) => onUpdatePolicy({ extraInstruction: e.target.value })}
          className="min-w-[220px] flex-1 rounded-md border border-input bg-background px-2.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        />
      </div>
    </section>
  )
}
