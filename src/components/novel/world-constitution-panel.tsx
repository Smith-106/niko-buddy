// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 世界宪法、写实基调与时代禁词联动面板（挂载于 WorldLibraryView「规则与起源」分组）。
 *
 * 严格单写手合规：
 * - 写实基调与结构化宪法公理经父级 `onSaveRealityPolicy` / `onUpsertAxiom` / `onRemoveAxiom`
 *   写入 `.novel/world-blueprint.json`；
 * - 折叠式时代违禁词联动卡片按需懒读并通过 `saveBookRules` 写入 `.novel/book-rules.json`；
 * - 零硬编码 CJK，所有展示文案与占位符均通过 i18n 渲染。
 */

import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowUpRight, Check, ChevronRight, Loader2, Pencil, Plus, RotateCcw, ShieldAlert, ShieldCheck, Trash2, X } from "lucide-react"
import {
  EMPTY_BOOK_RULES,
  loadBookRulesReadOnly,
  saveBookRules,
  type BookRules,
  type WorldAxiomAuthority,
  type WorldAxiomEnforcement,
  type WorldAxiomRule,
  type WorldBlueprint,
  type WorldConflictPriority,
  type WorldRealityMode,
  type WorldRealityPolicy,
} from "@/lib/novel/canon"
import { logger, toErrorMessage } from "@/lib/utils"
import { splitCsvTerms } from "./world-library-helpers"

export interface WorldConstitutionPanelProps {
  readonly blueprint: WorldBlueprint
  readonly projectPath: string | null
  readonly saving: boolean
  readonly onSaveRealityPolicy: (policy: WorldRealityPolicy | undefined) => Promise<boolean>
  readonly onUpsertAxiom: (axiom: WorldAxiomRule) => Promise<boolean>
  readonly onRemoveAxiom: (id: string) => Promise<boolean>
  readonly onOpenCanonEditor?: () => void
  readonly onBookRulesSaved?: () => void
}

interface AxiomDraft {
  id: string
  title: string
  statement: string
  layer?: WorldAxiomRule["layer"]
  authority: WorldAxiomAuthority
  enforcement: WorldAxiomEnforcement
  forbidTermsRaw: string
  exemptPhrasesRaw: string
  lockedAtChapterRaw: string
}

let axiomDraftSeq = 0

function createEmptyAxiomDraft(): AxiomDraft {
  axiomDraftSeq += 1
  const uid =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : `${Date.now().toString(36)}-${axiomDraftSeq}`
  return {
    id: `axiom-${uid}`,
    title: "",
    statement: "",
    authority: "fiction_overrides_reality",
    enforcement: "hard_block",
    forbidTermsRaw: "",
    exemptPhrasesRaw: "",
    lockedAtChapterRaw: "",
  }
}

function axiomToDraft(axiom: WorldAxiomRule): AxiomDraft {
  return {
    id: axiom.id,
    title: axiom.title,
    statement: axiom.statement,
    ...(axiom.layer ? { layer: axiom.layer } : {}),
    authority: axiom.authority,
    enforcement: axiom.enforcement,
    forbidTermsRaw: (axiom.forbidTerms ?? []).join(", "),
    exemptPhrasesRaw: (axiom.exemptPhrases ?? []).join(", "),
    lockedAtChapterRaw: axiom.lockedAtChapter !== undefined ? String(axiom.lockedAtChapter) : "",
  }
}

function RealityPolicyStrip({
  policy,
  saving,
  onSave,
}: {
  readonly policy: WorldRealityPolicy | undefined
  readonly saving: boolean
  readonly onSave: (next: WorldRealityPolicy | undefined) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const [mode, setMode] = useState<WorldRealityMode>(policy?.mode ?? "fantasy")
  const [priority, setPriority] = useState<WorldConflictPriority>(policy?.conflictPriority ?? "setting_first")
  const [note, setNote] = useState(policy?.note ?? "")
  const [confirmClear, setConfirmClear] = useState(false)

  useEffect(() => {
    setMode(policy?.mode ?? "fantasy")
    setPriority(policy?.conflictPriority ?? "setting_first")
    setNote(policy?.note ?? "")
    setConfirmClear(false)
  }, [policy])

  const dirty =
    !policy
    || policy.mode !== mode
    || policy.conflictPriority !== priority
    || (policy.note ?? "") !== note.trim()

  return (
    <div
      data-testid="world-constitution-reality-policy"
      className="flex flex-col gap-2.5 rounded-xl bg-secondary/35 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">
          {t("novel.worldLibrary.constitution.realityPolicyTitle")}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {policy ? (
            confirmClear ? (
              <div
                role="alertdialog"
                aria-label={t("novel.worldLibrary.constitution.clearPolicy")}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && !saving) {
                    e.stopPropagation()
                    setConfirmClear(false)
                  }
                }}
                className="flex items-center gap-1.5 rounded-full bg-destructive/10 px-2.5 py-1 text-xs"
              >
                <span className="text-destructive">{t("novel.worldLibrary.confirmDeletePrompt")}</span>
                <button
                  type="button"
                  disabled={saving}
                  data-testid="world-reality-policy-confirm-clear"
                  onClick={() => void onSave(undefined).then((ok) => { if (ok) setConfirmClear(false) })}
                  className="editorial-press rounded-full bg-destructive px-2 py-0.5 text-xs font-semibold text-destructive-foreground disabled:opacity-50"
                >
                  {t("novel.worldLibrary.constitution.clearPolicy")}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setConfirmClear(false)}
                  className="editorial-press rounded-full border border-border bg-background px-2 py-0.5 text-xs text-foreground"
                >
                  {t("novel.worldLibrary.cancel")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={saving}
                data-testid="world-reality-policy-clear-btn"
                onClick={() => setConfirmClear(true)}
                className="editorial-press rounded-full border border-border bg-background px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                {t("novel.worldLibrary.constitution.clearPolicy")}
              </button>
            )
          ) : null}
          <button
            type="button"
            disabled={saving || !dirty}
            data-testid="world-reality-policy-save-btn"
            onClick={() =>
              void onSave({
                mode,
                conflictPriority: priority,
                ...(note.trim() ? { note: note.trim() } : {}),
              })
            }
            className={`editorial-press inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-semibold transition-colors disabled:opacity-50 ${
              dirty
                ? "border-primary/45 bg-primary/12 text-primary hover:bg-primary/20"
                : "border-border bg-card text-muted-foreground"
            }`}
          >
            {saving ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Check className="h-3 w-3" aria-hidden="true" />}
            <span>{saving ? t("novel.worldLibrary.saving") : t("novel.worldLibrary.save")}</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 @md/main:grid-cols-2 @2xl/main:grid-cols-3">
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.realityModeLabel")}</span>
          <select
            data-testid="world-reality-mode-select"
            disabled={saving}
            value={mode}
            onChange={(e) => setMode(e.target.value as WorldRealityMode)}
            className={FIELD_INPUT_CLASS}
          >
            <option value="fantasy">{t("novel.worldLibrary.constitution.modeFantasy")}</option>
            <option value="altered_history">{t("novel.worldLibrary.constitution.modeAlteredHistory")}</option>
            <option value="historical">{t("novel.worldLibrary.constitution.modeHistorical")}</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.conflictPriorityLabel")}</span>
          <select
            data-testid="world-conflict-priority-select"
            disabled={saving}
            value={priority}
            onChange={(e) => setPriority(e.target.value as WorldConflictPriority)}
            className={FIELD_INPUT_CLASS}
          >
            <option value="setting_first">{t("novel.worldLibrary.constitution.prioritySettingFirst")}</option>
            <option value="balanced">{t("novel.worldLibrary.constitution.priorityBalanced")}</option>
            <option value="history_first">{t("novel.worldLibrary.constitution.priorityHistoryFirst")}</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs @md/main:col-span-2 @2xl/main:col-span-1">
          <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.policyNoteLabel")}</span>
          <input
            type="text"
            disabled={saving}
            data-testid="world-reality-note-input"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t("novel.worldLibrary.constitution.policyNotePlaceholder")}
            className={FIELD_INPUT_CLASS}
          />
        </label>
      </div>
    </div>
  )
}

const FIELD_INPUT_CLASS =
  "w-full min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

function AxiomEditorForm({
  draft,
  saving,
  errorCode,
  onChange,
  onSubmit,
  onCancel,
}: {
  readonly draft: AxiomDraft
  readonly saving: boolean
  readonly errorCode: string | null
  readonly onChange: (next: AxiomDraft) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="world-axiom-editor-form"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancel()
        }
      }}
      className="flex flex-col gap-3 rounded-xl bg-secondary/40 p-4 text-xs"
    >
      <div className="grid grid-cols-1 gap-2 @md/main:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.axiomTitleLabel")}</span>
          <input
            type="text"
            disabled={saving}
            data-testid="world-axiom-title-input"
            value={draft.title}
            onChange={(e) => onChange({ ...draft, title: e.target.value })}
            placeholder={t("novel.worldLibrary.constitution.axiomTitlePlaceholder")}
            className={FIELD_INPUT_CLASS}
          />
        </label>
        <div className="grid grid-cols-1 gap-2 @sm/main:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.enforcementLabel")}</span>
            <select
              disabled={saving}
              data-testid="world-axiom-enforcement-select"
              value={draft.enforcement}
              onChange={(e) => onChange({ ...draft, enforcement: e.target.value as WorldAxiomEnforcement })}
              className={FIELD_INPUT_CLASS}
            >
              <option value="hard_block">{t("novel.worldLibrary.constitution.enforceHardBlock")}</option>
              <option value="soft_warn">{t("novel.worldLibrary.constitution.enforceSoftWarn")}</option>
              <option value="prompt_only">{t("novel.worldLibrary.constitution.enforcePromptOnly")}</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.authorityLabel")}</span>
            <select
              disabled={saving}
              data-testid="world-axiom-authority-select"
              value={draft.authority}
              onChange={(e) => onChange({ ...draft, authority: e.target.value as WorldAxiomAuthority })}
              className={FIELD_INPUT_CLASS}
            >
              <option value="fiction_overrides_reality">{t("novel.worldLibrary.constitution.authorityFiction")}</option>
              <option value="reality_baseline">{t("novel.worldLibrary.constitution.authorityReality")}</option>
            </select>
          </label>
        </div>
      </div>

      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.statementLabel")}</span>
        <input
          type="text"
          disabled={saving}
          data-testid="world-axiom-statement-input"
          value={draft.statement}
          onChange={(e) => onChange({ ...draft, statement: e.target.value })}
          placeholder={t("novel.worldLibrary.constitution.statementPlaceholder")}
          className={FIELD_INPUT_CLASS}
        />
      </label>

      <div className="grid grid-cols-1 gap-2 @md/main:grid-cols-3">
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.forbidTermsLabel")}</span>
          <input
            type="text"
            disabled={saving}
            data-testid="world-axiom-forbid-input"
            value={draft.forbidTermsRaw}
            onChange={(e) => onChange({ ...draft, forbidTermsRaw: e.target.value })}
            placeholder={t("novel.worldLibrary.constitution.forbidTermsPlaceholder")}
            className={FIELD_INPUT_CLASS}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.exemptPhrasesLabel")}</span>
          <input
            type="text"
            disabled={saving}
            data-testid="world-axiom-exempt-input"
            value={draft.exemptPhrasesRaw}
            onChange={(e) => onChange({ ...draft, exemptPhrasesRaw: e.target.value })}
            placeholder={t("novel.worldLibrary.constitution.exemptPhrasesPlaceholder")}
            className={FIELD_INPUT_CLASS}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.lockedChapterLabel")}</span>
          <input
            type="number"
            min={1}
            disabled={saving}
            data-testid="world-axiom-chapter-input"
            value={draft.lockedAtChapterRaw}
            onChange={(e) => onChange({ ...draft, lockedAtChapterRaw: e.target.value })}
            placeholder={t("novel.worldLibrary.constitution.lockedChapterPlaceholder")}
            className={`${FIELD_INPUT_CLASS} tabular-nums`}
          />
        </label>
      </div>

      {errorCode ? <p role="alert" className="text-xs text-destructive" data-testid="world-axiom-form-error">{t(errorCode)}</p> : null}

      <div className="flex justify-end gap-2">
        <button
          type="button"
          disabled={saving}
          onClick={onCancel}
          className="editorial-press inline-flex items-center gap-1 rounded-full border border-border bg-background px-3.5 py-1.5 text-xs text-foreground hover:bg-accent"
        >
          <X className="h-3 w-3" aria-hidden="true" />
          <span>{t("novel.worldLibrary.cancel")}</span>
        </button>
        <button
          type="button"
          disabled={saving}
          data-testid="world-axiom-save-btn"
          onClick={onSubmit}
          className="editorial-press inline-flex items-center gap-1 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {saving ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Check className="h-3 w-3" aria-hidden="true" />}
          <span>{saving ? t("novel.worldLibrary.saving") : t("novel.worldLibrary.save")}</span>
        </button>
      </div>
    </div>
  )
}

function EraRulesInlineFields({
  canSave,
  savingRules,
  justSaved,
  enabled,
  period,
  severity,
  termsRaw,
  exemptRaw,
  saveError,
  onEnabledChange,
  onPeriodChange,
  onSeverityChange,
  onTermsChange,
  onExemptChange,
  onSave,
}: {
  readonly canSave: boolean
  readonly savingRules: boolean
  readonly justSaved: boolean
  readonly enabled: boolean
  readonly period: string
  readonly severity: "error" | "warn"
  readonly termsRaw: string
  readonly exemptRaw: string
  readonly saveError: string | null
  readonly onEnabledChange: (next: boolean) => void
  readonly onPeriodChange: (next: string) => void
  readonly onSeverityChange: (next: "error" | "warn") => void
  readonly onTermsChange: (next: string) => void
  readonly onExemptChange: (next: string) => void
  readonly onSave: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <div className="grid grid-cols-1 gap-2 @md/main:grid-cols-3">
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={enabled}
            disabled={savingRules}
            data-testid="world-era-enabled-checkbox"
            onChange={(e) => onEnabledChange(e.target.checked)}
            className="h-4 w-4 rounded border-border accent-primary"
          />
          <span>{t("novel.worldLibrary.constitution.eraEnabledLabel")}</span>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.eraPeriodLabel")}</span>
          <input
            type="text"
            disabled={savingRules}
            value={period}
            onChange={(e) => onPeriodChange(e.target.value)}
            placeholder={t("novel.worldLibrary.constitution.eraPeriodPlaceholder")}
            className={FIELD_INPUT_CLASS}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.eraSeverityLabel")}</span>
          <select
            disabled={savingRules}
            data-testid="world-era-severity-select"
            value={severity}
            onChange={(e) => onSeverityChange(e.target.value as "error" | "warn")}
            className={FIELD_INPUT_CLASS}
          >
            <option value="warn">{t("novel.worldLibrary.constitution.eraSeverityWarn")}</option>
            <option value="error">{t("novel.worldLibrary.constitution.eraSeverityError")}</option>
          </select>
        </label>
      </div>
      <div className="grid grid-cols-1 gap-2 @md/main:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.eraTermsLabel")}</span>
          <input
            type="text"
            disabled={savingRules}
            data-testid="world-era-terms-input"
            value={termsRaw}
            onChange={(e) => onTermsChange(e.target.value)}
            placeholder={t("novel.worldLibrary.constitution.eraTermsPlaceholder")}
            className={FIELD_INPUT_CLASS}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.constitution.eraExemptLabel")}</span>
          <input
            type="text"
            disabled={savingRules}
            data-testid="world-era-exempt-input"
            value={exemptRaw}
            onChange={(e) => onExemptChange(e.target.value)}
            placeholder={t("novel.worldLibrary.constitution.eraExemptPlaceholder")}
            className={FIELD_INPUT_CLASS}
          />
        </label>
      </div>
      {saveError ? <p role="alert" className="text-xs text-destructive">{saveError}</p> : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {justSaved ? (
          <span role="status" className="draft-celebrate rounded-full bg-success/15 px-2.5 py-0.5 text-xs font-semibold text-success-foreground">
            {t("novel.worldLibrary.savedConfirm")}
          </span>
        ) : null}
        <button
          type="button"
          disabled={savingRules || !canSave}
          data-testid="world-era-rules-save-btn"
          onClick={onSave}
          className="editorial-press inline-flex items-center gap-1 rounded-full border border-primary/45 bg-primary/12 px-3.5 py-1.5 text-xs font-semibold text-primary hover:bg-primary/20 disabled:opacity-50"
        >
          {savingRules ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Check className="h-3 w-3" aria-hidden="true" />}
          <span>{savingRules ? t("novel.worldLibrary.saving") : t("novel.worldLibrary.save")}</span>
        </button>
      </div>
    </>
  )
}

function useEraRulesController(projectPath: string | null, onBookRulesSaved?: () => void) {
  const [expanded, setExpanded] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [savingRules, setSavingRules] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [rules, setRules] = useState<BookRules | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [period, setPeriod] = useState("")
  const [severity, setSeverity] = useState<"error" | "warn">("warn")
  const [termsRaw, setTermsRaw] = useState("")
  const [exemptRaw, setExemptRaw] = useState("")
  const mountedRef = useRef(true)
  const epochRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      epochRef.current += 1
    }
  }, [])

  useEffect(() => {
    epochRef.current += 1
    setExpanded(false)
    setLoading(false)
    setSavingRules(false)
    setJustSaved(false)
    setRules(null)
    setEnabled(false)
    setPeriod("")
    setSeverity("warn")
    setTermsRaw("")
    setExemptRaw("")
    setLoadError(null)
    setSaveError(null)
  }, [projectPath])

  useEffect(() => {
    if (!expanded || !projectPath) {
      setLoading(false)
      return
    }
    let cancelled = false
    const startEpoch = epochRef.current
    setLoading(true)
    setLoadError(null)
    void loadBookRulesReadOnly(projectPath, undefined, { failOnCorrupt: true })
      .then((res) => {
        if (cancelled || !mountedRef.current || epochRef.current !== startEpoch) return
        if (res.loadError) {
          setLoadError(res.loadError)
          setRules(null)
          return
        }
        const loaded = res.rules ?? EMPTY_BOOK_RULES
        setRules(loaded)
        setEnabled(Boolean(loaded.eraConstraints?.enabled))
        setPeriod(loaded.eraConstraints?.period ?? "")
        setSeverity(loaded.eraConstraints?.severity === "error" ? "error" : "warn")
        setTermsRaw((loaded.eraConstraints?.anachronismTerms ?? []).join(", "))
        setExemptRaw((loaded.eraConstraints?.exemptContexts ?? []).join(", "))
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current || epochRef.current !== startEpoch) return
        const msg = toErrorMessage(err)
        logger.warn("WorldConstitutionPanel", "loadBookRulesReadOnly failed", { error: msg })
        setLoadError(msg)
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && epochRef.current === startEpoch) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [expanded, projectPath, reloadNonce])

  const handleSave = async () => {
    if (!projectPath || !rules || loadError || savingRules) return
    const startEpoch = epochRef.current
    setSavingRules(true)
    setSaveError(null)
    setJustSaved(false)
    try {
      const nextTerms = splitCsvTerms(termsRaw)
      const nextExempt = splitCsvTerms(exemptRaw)
      const nextRules: BookRules = {
        ...rules,
        eraConstraints: {
          enabled,
          anachronismTerms: nextTerms,
          ...(period.trim() ? { period: period.trim() } : {}),
          ...(rules.eraConstraints?.region ? { region: rules.eraConstraints.region } : {}),
          severity,
          ...(nextExempt.length > 0 ? { exemptContexts: nextExempt } : {}),
        },
      }
      await saveBookRules(projectPath, nextRules)
      if (!mountedRef.current || epochRef.current !== startEpoch) return
      setRules(nextRules)
      setJustSaved(true)
      onBookRulesSaved?.()
    } catch (err) {
      const msg = toErrorMessage(err)
      logger.warn("WorldConstitutionPanel", "saveBookRules eraConstraints failed", { error: msg })
      if (mountedRef.current && epochRef.current === startEpoch) setSaveError(msg)
    } finally {
      if (mountedRef.current && epochRef.current === startEpoch) setSavingRules(false)
    }
  }

  return {
    expanded, setExpanded, rules, loading, loadError, saveError, savingRules, justSaved,
    enabled, setEnabled: (v: boolean) => { setJustSaved(false); setEnabled(v) },
    period, setPeriod: (v: string) => { setJustSaved(false); setPeriod(v) },
    severity, setSeverity: (v: "error" | "warn") => { setJustSaved(false); setSeverity(v) },
    termsRaw, setTermsRaw: (v: string) => { setJustSaved(false); setTermsRaw(v) },
    exemptRaw, setExemptRaw: (v: string) => { setJustSaved(false); setExemptRaw(v) },
    retryLoad: () => setReloadNonce((n) => n + 1),
    handleSave,
  }
}

function EraRulesInlineCard({
  projectPath,
  onOpenCanonEditor,
  onBookRulesSaved,
}: {
  readonly projectPath: string | null
  readonly onOpenCanonEditor?: () => void
  readonly onBookRulesSaved?: () => void
}) {
  const { t } = useTranslation()
  const panelId = useId()
  const ctrl = useEraRulesController(projectPath, onBookRulesSaved)
  return (
    <div data-testid="world-era-rules-card" className="border-t border-border/65 pt-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          data-testid="world-era-rules-toggle"
          aria-expanded={ctrl.expanded}
          aria-controls={panelId}
          onClick={() => ctrl.setExpanded((v) => !v)}
          className="editorial-press inline-flex items-center gap-1.5 text-left font-semibold text-foreground hover:text-primary"
        >
          <ChevronRight
            aria-hidden="true"
            className={`h-3.5 w-3.5 text-muted-foreground transition-transform duration-200 ${ctrl.expanded ? "rotate-90" : ""}`}
          />
          <span>{t("novel.worldLibrary.constitution.eraRulesToggleTitle")}</span>
        </button>
        {onOpenCanonEditor ? (
          <button
            type="button"
            data-testid="world-era-rules-open-canon-btn"
            onClick={onOpenCanonEditor}
            className="editorial-press inline-flex items-center gap-0.5 rounded-full border border-border bg-card px-2.5 py-1 text-xs text-muted-foreground hover:border-primary/50 hover:text-primary"
          >
            <span>{t("novel.worldLibrary.constitution.openFullBookRules")}</span>
            <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div id={panelId} className="collapsible-panel" data-open={ctrl.expanded ? "true" : "false"}>
        <div className="min-h-0">
          {ctrl.expanded ? (
            <div className="mt-3 flex flex-col gap-2.5 rounded-xl bg-secondary/25 p-3.5">
              {ctrl.loading ? (
                <div role="status" className="flex flex-col gap-2 py-1">
                  <span className="sr-only">{t("common.loading")}</span>
                  <div className="skeleton-bar h-4 w-40 rounded" />
                  <div className="skeleton-bar h-7 w-full rounded" />
                </div>
              ) : ctrl.loadError ? (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-destructive" data-testid="world-era-rules-load-error">
                  <span>{t("novel.worldLibrary.constitution.eraLoadFailed", { error: ctrl.loadError })}</span>
                  <button
                    type="button"
                    data-testid="world-era-rules-retry-btn"
                    onClick={ctrl.retryLoad}
                    className="editorial-press inline-flex items-center gap-1 rounded-full border border-border bg-background px-2.5 py-1 text-xs text-foreground hover:bg-accent"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    <span>{t("novel.worldLibrary.retry")}</span>
                  </button>
                </div>
              ) : (
                <EraRulesInlineFields
                  canSave={Boolean(ctrl.rules)}
                  savingRules={ctrl.savingRules}
                  justSaved={ctrl.justSaved}
                  enabled={ctrl.enabled}
                  period={ctrl.period}
                  severity={ctrl.severity}
                  termsRaw={ctrl.termsRaw}
                  exemptRaw={ctrl.exemptRaw}
                  saveError={ctrl.saveError}
                  onEnabledChange={ctrl.setEnabled}
                  onPeriodChange={ctrl.setPeriod}
                  onSeverityChange={ctrl.setSeverity}
                  onTermsChange={ctrl.setTermsRaw}
                  onExemptChange={ctrl.setExemptRaw}
                  onSave={() => void ctrl.handleSave()}
                />
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

function WorldAxiomListItem({
  axiom,
  saving,
  confirmingDelete,
  onEdit,
  onRequestRemove,
  onCancelRemove,
  onConfirmRemove,
}: {
  readonly axiom: WorldAxiomRule
  readonly saving: boolean
  readonly confirmingDelete: boolean
  readonly onEdit: (axiom: WorldAxiomRule) => void
  readonly onRequestRemove: (id: string) => void
  readonly onCancelRemove: () => void
  readonly onConfirmRemove: (id: string) => void
}) {
  const { t } = useTranslation()
  const badgeClass =
    axiom.enforcement === "hard_block"
      ? "bg-destructive/15 text-destructive"
      : axiom.enforcement === "soft_warn"
        ? "bg-warning/15 text-warning-foreground"
        : "bg-secondary text-muted-foreground"
  const badgeLabel =
    axiom.enforcement === "hard_block"
      ? t("novel.worldLibrary.constitution.badgeP0Active")
      : axiom.enforcement === "soft_warn"
        ? t("novel.worldLibrary.constitution.enforceSoftWarn")
        : t("novel.worldLibrary.constitution.enforcePromptOnly")

  return (
    <li
      data-testid={`world-axiom-item-${axiom.id}`}
      className="flex flex-wrap items-start justify-between gap-2 py-3 text-xs"
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="break-words text-sm font-semibold text-foreground">{axiom.title}</span>
          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ${badgeClass}`}>
            {axiom.enforcement === "hard_block" ? <ShieldAlert className="h-3 w-3" aria-hidden="true" /> : null}
            <span>{badgeLabel}</span>
          </span>
          {axiom.lockedAtChapter !== undefined ? (
            <span className="rounded-full bg-secondary px-2 py-0.5 text-xs tabular-nums text-muted-foreground">
              {t("novel.worldLibrary.constitution.chapterGateBadge", { chapter: axiom.lockedAtChapter })}
            </span>
          ) : null}
        </div>
        <p className="break-words leading-relaxed text-muted-foreground">{axiom.statement}</p>
        {(axiom.forbidTerms?.length ?? 0) > 0 ? (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            <span className="text-xs text-muted-foreground">{t("novel.worldLibrary.constitution.forbidShort")}</span>
            {axiom.forbidTerms!.map((term) => (
              <span key={term} className="rounded-full bg-destructive/10 px-2 py-0.5 text-xs text-destructive">
                {term}
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {confirmingDelete ? (
          <div
            role="alertdialog"
            aria-label={t("novel.worldLibrary.constitution.deleteAxiomAria", { title: axiom.title })}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !saving) {
                e.stopPropagation()
                onCancelRemove()
              }
            }}
            className="flex items-center gap-1.5 rounded-full bg-destructive/10 px-2.5 py-1 text-xs"
          >
            <span className="text-destructive">{t("novel.worldLibrary.confirmDeletePrompt")}</span>
            <button
              type="button"
              disabled={saving}
              data-testid={`world-axiom-confirm-delete-${axiom.id}`}
              onClick={() => onConfirmRemove(axiom.id)}
              className="editorial-press rounded-full bg-destructive px-2 py-0.5 text-xs font-semibold text-destructive-foreground disabled:opacity-50"
            >
              {t("novel.worldLibrary.delete")}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={onCancelRemove}
              className="editorial-press rounded-full border border-border bg-background px-2 py-0.5 text-xs text-foreground"
            >
              {t("novel.worldLibrary.cancel")}
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              disabled={saving}
              aria-label={t("novel.worldLibrary.constitution.editAxiomAria", { title: axiom.title })}
              data-testid={`world-axiom-edit-${axiom.id}`}
              onClick={() => onEdit(axiom)}
              className="editorial-press inline-flex min-h-8 min-w-8 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={saving}
              aria-label={t("novel.worldLibrary.constitution.deleteAxiomAria", { title: axiom.title })}
              data-testid={`world-axiom-delete-${axiom.id}`}
              onClick={() => onRequestRemove(axiom.id)}
              className="editorial-press inline-flex min-h-8 min-w-8 items-center justify-center rounded-full text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </li>
  )
}

export function WorldConstitutionPanel({
  blueprint,
  projectPath,
  saving,
  onSaveRealityPolicy,
  onUpsertAxiom,
  onRemoveAxiom,
  onOpenCanonEditor,
  onBookRulesSaved,
}: WorldConstitutionPanelProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<AxiomDraft | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const axioms = Array.isArray(blueprint.axiomsStructured) ? blueprint.axiomsStructured : []

  useEffect(() => {
    setDraft(null)
    setErrorCode(null)
    setConfirmDeleteId(null)
  }, [projectPath])

  const handleSubmitAxiom = async () => {
    if (!draft) return
    if (!draft.statement.trim()) {
      setErrorCode("novel.worldLibrary.constitution.statementRequired")
      return
    }
    const forbidTerms = splitCsvTerms(draft.forbidTermsRaw)
    if (draft.enforcement !== "prompt_only" && forbidTerms.length === 0) {
      setErrorCode("novel.worldLibrary.constitution.forbidTermsRequired")
      return
    }
    const chapterRaw = draft.lockedAtChapterRaw.trim()
    if (chapterRaw && !/^\d+$/.test(chapterRaw)) {
      setErrorCode("novel.worldLibrary.constitution.invalidChapter")
      return
    }
    const parsedChapter = chapterRaw ? Number.parseInt(chapterRaw, 10) : undefined
    if (parsedChapter !== undefined && parsedChapter < 1) {
      setErrorCode("novel.worldLibrary.constitution.invalidChapter")
      return
    }
    setErrorCode(null)
    const exemptPhrases = splitCsvTerms(draft.exemptPhrasesRaw)
    const ok = await onUpsertAxiom({
      id: draft.id,
      title: draft.title.trim() || draft.statement.trim().slice(0, 18),
      statement: draft.statement.trim(),
      ...(draft.layer ? { layer: draft.layer } : {}),
      authority: draft.authority,
      enforcement: draft.enforcement,
      ...(forbidTerms.length > 0 ? { forbidTerms } : {}),
      ...(exemptPhrases.length > 0 ? { exemptPhrases } : {}),
      ...(parsedChapter !== undefined ? { lockedAtChapter: parsedChapter } : {}),
    })
    if (ok) setDraft(null)
  }

  return (
    <div
      data-testid="world-constitution-panel"
      className="flex flex-col gap-4 border-b border-border/65 pb-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <h3 className="text-[15px] font-semibold text-foreground">{t("novel.worldLibrary.constitution.title")}</h3>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("novel.worldLibrary.constitution.subtitle")}</p>
        </div>
        <button
          type="button"
          disabled={saving}
          data-testid="world-axiom-add-btn"
          onClick={() => {
            setErrorCode(null)
            setDraft(createEmptyAxiomDraft())
          }}
          className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("novel.worldLibrary.constitution.addAxiom")}</span>
        </button>
      </div>

      <RealityPolicyStrip key={projectPath ?? "__none__"} policy={blueprint.realityPolicy} saving={saving} onSave={onSaveRealityPolicy} />

      {draft ? (
        <AxiomEditorForm
          draft={draft}
          saving={saving}
          errorCode={errorCode}
          onChange={setDraft}
          onSubmit={() => void handleSubmitAxiom()}
          onCancel={() => {
            setDraft(null)
            setErrorCode(null)
          }}
        />
      ) : null}

      {axioms.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="world-axioms-empty">
          {t("novel.worldLibrary.constitution.emptyAxioms")}
        </p>
      ) : (
        <ul
          className={`divide-y divide-border/55 ${axioms.length > 12 ? "max-h-96 overflow-y-auto subtle-scroll pr-1" : ""}`}
          data-testid="world-axioms-list"
        >
          {axioms.map((axiom) => (
            <WorldAxiomListItem
              key={axiom.id}
              axiom={axiom}
              saving={saving}
              confirmingDelete={confirmDeleteId === axiom.id}
              onEdit={(item) => {
                setErrorCode(null)
                setConfirmDeleteId(null)
                setDraft(axiomToDraft(item))
              }}
              onRequestRemove={setConfirmDeleteId}
              onCancelRemove={() => setConfirmDeleteId(null)}
              onConfirmRemove={(id) => void onRemoveAxiom(id).then((ok) => { if (ok) setConfirmDeleteId(null) })}
            />
          ))}
        </ul>
      )}

      <EraRulesInlineCard
        projectPath={projectPath}
        onOpenCanonEditor={onOpenCanonEditor}
        onBookRulesSaved={onBookRulesSaved}
      />
    </div>
  )
}
