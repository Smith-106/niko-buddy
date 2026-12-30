// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * canonical-terms-tab.tsx — 150 万字连载权威词典管理页签（#167 F1，React.lazy 独立 chunk）。
 *
 * 硬边界：
 * - 仅经 `@/lib/novel/planning` 公开子入口消费单写者与纯检查函数，零静态导入 `canon/**`；
 * - 唯一持久化目标为 `.novel/canonical-terms.json`（经 `saveCanonicalTerms` 单写者）；
 * - i18n 全部附带中文 `defaultValue`，由 TASK-040 统一挂入 `book-rules-panel.tsx` 与合入词表。
 */

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, CheckCircle2, Loader2, Plus, RotateCcw, ShieldAlert, Trash2 } from "lucide-react"
import {
  CANONICAL_TERM_CATEGORIES,
  evaluateCanonicalTermGate,
  loadCanonicalTerms,
  saveCanonicalTerms,
  type CanonicalTermCategory,
  type CanonicalTermEntry,
  type CanonicalTermsStore,
} from "@/lib/novel/planning"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"

export interface CanonicalTermsTabProps {
  readonly projectPath: string
}

interface TermDraftForm {
  readonly editingId: string | null
  readonly category: CanonicalTermCategory
  readonly canonical: string
  readonly forbiddenVariantsText: string
  readonly verbatimPhrase: string
  readonly exemptContextsText: string
  readonly note: string
}

const EMPTY_TERM_FORM: TermDraftForm = {
  editingId: null,
  category: "proper_noun",
  canonical: "",
  forbiddenVariantsText: "",
  verbatimPhrase: "",
  exemptContextsText: "",
  note: "",
}

const CATEGORY_DEFAULT_LABELS: Readonly<Record<CanonicalTermCategory, string>> = {
  proper_noun: "专有名词",
  official_title: "官职爵位",
  law_decree: "法令典章",
  martial_skill: "功法招式",
  oath_contract: "契约原话",
}

const INPUT_CLS =
  "h-8 w-full min-w-0 rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
const TEXTAREA_CLS =
  "w-full min-w-0 rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"

function splitListInput(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[\n,，、;；]+/)) {
    const trimmed = part.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function validateTermForm(form: TermDraftForm): { error: string | null; entry: CanonicalTermEntry | null } {
  const canonical = form.canonical.trim()
  if (!canonical) {
    return { error: "请先填写唯一权威写法。", entry: null }
  }
  const rawVariants = splitListInput(form.forbiddenVariantsText)
  if (rawVariants.includes(canonical)) {
    return { error: `禁用变体不能与权威写法「${canonical}」完全相同。`, entry: null }
  }
  const verbatimPhrase = form.verbatimPhrase.trim()
  const exemptContexts = splitListInput(form.exemptContextsText)
  const note = form.note.trim()
  const id = form.editingId ?? `term_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
  return {
    error: null,
    entry: {
      id,
      category: form.category,
      canonical,
      forbiddenVariants: rawVariants,
      ...(verbatimPhrase ? { verbatimPhrase } : {}),
      ...(exemptContexts.length > 0 ? { exemptContexts } : {}),
      ...(note ? { note } : {}),
    },
  }
}

function useCanonicalTermsController(projectPath: string) {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [savedFlag, setSavedFlag] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [store, setStore] = useState<CanonicalTermsStore>({ version: "1.0", terms: [] })
  const [form, setForm] = useState<TermDraftForm>(EMPTY_TERM_FORM)
  const [formError, setFormError] = useState<string | null>(null)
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
    let cancelled = false
    epochRef.current += 1
    const startEpoch = epochRef.current
    setLoading(true)
    setSaving(false)
    setSavedFlag(false)
    setLoadError(null)
    setSaveError(null)
    setForm(EMPTY_TERM_FORM)
    setFormError(null)
    loadCanonicalTerms(projectPath)
      .then((loaded) => {
        if (cancelled || !mountedRef.current || epochRef.current !== startEpoch) return
        setStore(loaded)
      })
      .catch((err) => {
        const detail = toErrorMessage(err)
        logger.warn("canonical-terms-tab", "loadCanonicalTerms failed", { error: detail })
        if (cancelled || !mountedRef.current || epochRef.current !== startEpoch) return
        setLoadError(detail)
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && epochRef.current === startEpoch) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, reloadNonce])

  const patchForm = <K extends keyof TermDraftForm>(key: K, value: TermDraftForm[K]) => {
    setFormError(null)
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  const upsertTermFromForm = () => {
    const validated = validateTermForm(form)
    if (validated.error || !validated.entry) {
      setFormError(validated.error)
      return
    }
    const nextEntry = validated.entry
    setSavedFlag(false)
    setSaveError(null)
    setStore((prev) => {
      const exists = prev.terms.some((item) => item.id === nextEntry.id)
      const nextTerms = exists
        ? prev.terms.map((item) => (item.id === nextEntry.id ? nextEntry : item))
        : [...prev.terms, nextEntry]
      return { ...prev, terms: nextTerms }
    })
    setForm(EMPTY_TERM_FORM)
    setFormError(null)
  }

  const startEditTerm = (entry: CanonicalTermEntry) => {
    setFormError(null)
    setForm({
      editingId: entry.id,
      category: entry.category,
      canonical: entry.canonical,
      forbiddenVariantsText: entry.forbiddenVariants.join(", "),
      verbatimPhrase: entry.verbatimPhrase ?? "",
      exemptContextsText: (entry.exemptContexts ?? []).join(", "),
      note: entry.note ?? "",
    })
  }

  const removeTerm = (id: string) => {
    setSavedFlag(false)
    setSaveError(null)
    setStore((prev) => ({ ...prev, terms: prev.terms.filter((item) => item.id !== id) }))
    if (form.editingId === id) setForm(EMPTY_TERM_FORM)
  }

  const handleSave = async () => {
    if (!projectPath || saving || loadError) return
    const startEpoch = epochRef.current
    setSaving(true)
    setSaveError(null)
    setSavedFlag(false)
    try {
      await saveCanonicalTerms(projectPath, store)
      useWikiStore.getState().bumpDataVersion()
      if (!mountedRef.current || epochRef.current !== startEpoch) return
      setSavedFlag(true)
    } catch (err) {
      const detail = toErrorMessage(err)
      logger.warn("canonical-terms-tab", "saveCanonicalTerms failed", { error: detail })
      if (!mountedRef.current || epochRef.current !== startEpoch) return
      setSaveError(detail)
    } finally {
      if (mountedRef.current && epochRef.current === startEpoch) setSaving(false)
    }
  }

  return {
    loading,
    saving,
    savedFlag,
    loadError,
    saveError,
    store,
    form,
    formError,
    patchForm,
    upsertTermFromForm,
    startEditTerm,
    cancelEdit: () => {
      setForm(EMPTY_TERM_FORM)
      setFormError(null)
    },
    removeTerm,
    retryLoad: () => setReloadNonce((n) => n + 1),
    handleSave,
  }
}

function CanonicalTermForm({
  form,
  formError,
  disabled,
  patchForm,
  onSubmit,
  onCancel,
}: {
  readonly form: TermDraftForm
  readonly formError: string | null
  readonly disabled: boolean
  readonly patchForm: <K extends keyof TermDraftForm>(key: K, value: TermDraftForm[K]) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-3 rounded-xl bg-secondary/30 p-3.5" data-testid="canonical-term-form">
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-semibold text-foreground">
            {t("canon.canonicalTerms.categoryLabel", { defaultValue: "词条分类" })}
          </span>
          <select
            disabled={disabled}
            data-testid="canonical-term-category"
            aria-label={t("canon.canonicalTerms.categoryLabel", { defaultValue: "词条分类" })}
            value={form.category}
            onChange={(e) => patchForm("category", e.target.value as CanonicalTermCategory)}
            className={INPUT_CLS}
          >
            {CANONICAL_TERM_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                {t(`canon.canonicalTerms.categories.${cat}`, { defaultValue: CATEGORY_DEFAULT_LABELS[cat] })}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-semibold text-foreground">
            {t("canon.canonicalTerms.canonicalLabel", { defaultValue: "权威写法" })}
          </span>
          <input
            type="text"
            disabled={disabled}
            data-testid="canonical-term-canonical"
            aria-label={t("canon.canonicalTerms.canonicalLabel", { defaultValue: "权威写法" })}
            value={form.canonical}
            onChange={(e) => patchForm("canonical", e.target.value)}
            placeholder={t("canon.canonicalTerms.canonicalPlaceholder", { defaultValue: "如：大周朝廷 / 太清剑诀" })}
            className={INPUT_CLS}
          />
        </label>
      </div>

      <label className="flex flex-col gap-1 text-xs">
        <span className="font-semibold text-foreground">
          {t("canon.canonicalTerms.forbiddenLabel", { defaultValue: "显式禁用变体（命中触发 P0 阻断，逗号或换行分隔）" })}
        </span>
        <textarea
          disabled={disabled}
          data-testid="canonical-term-forbidden"
          aria-label={t("canon.canonicalTerms.forbiddenLabel", { defaultValue: "显式禁用变体" })}
          value={form.forbiddenVariantsText}
          onChange={(e) => patchForm("forbiddenVariantsText", e.target.value)}
          rows={2}
          placeholder={t("canon.canonicalTerms.forbiddenPlaceholder", { defaultValue: "如：大周皇朝, 大州朝廷" })}
          className={TEXTAREA_CLS}
        />
      </label>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <input
          type="text"
          disabled={disabled}
          data-testid="canonical-term-verbatim"
          aria-label={t("canon.canonicalTerms.verbatimPlaceholder", { defaultValue: "可选精确原话（契约/法令）" })}
          value={form.verbatimPhrase}
          onChange={(e) => patchForm("verbatimPhrase", e.target.value)}
          placeholder={t("canon.canonicalTerms.verbatimPlaceholder", { defaultValue: "可选精确原话（契约/法令）" })}
          className={INPUT_CLS}
        />
        <input
          type="text"
          disabled={disabled}
          data-testid="canonical-term-exempt"
          aria-label={t("canon.canonicalTerms.exemptPlaceholder", { defaultValue: "可选豁免上下文短语（逗号分隔）" })}
          value={form.exemptContextsText}
          onChange={(e) => patchForm("exemptContextsText", e.target.value)}
          placeholder={t("canon.canonicalTerms.exemptPlaceholder", { defaultValue: "可选豁免上下文短语（逗号分隔）" })}
          className={INPUT_CLS}
        />
      </div>

      {formError ? (
        <div role="alert" data-testid="canonical-term-form-error" className="rounded-lg bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
          {formError}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={disabled}
          data-testid="canonical-term-add"
          onClick={onSubmit}
          className="editorial-press inline-flex items-center gap-1 rounded-full bg-primary px-3.5 py-1 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {form.editingId
              ? t("canon.canonicalTerms.updateTerm", { defaultValue: "更新词条" })
              : t("canon.canonicalTerms.addTerm", { defaultValue: "添加词条" })}
          </span>
        </button>
        {form.editingId ? (
          <button
            type="button"
            disabled={disabled}
            data-testid="canonical-term-cancel-edit"
            onClick={onCancel}
            className="rounded-full border border-border bg-background px-3 py-1 text-xs text-foreground hover:bg-accent"
          >
            {t("canon.canonicalTerms.cancelEdit", { defaultValue: "取消编辑" })}
          </button>
        ) : null}
      </div>
    </div>
  )
}

function CanonicalTermList({
  terms,
  disabled,
  onEdit,
  onRemove,
}: {
  readonly terms: readonly CanonicalTermEntry[]
  readonly disabled: boolean
  readonly onEdit: (entry: CanonicalTermEntry) => void
  readonly onRemove: (id: string) => void
}) {
  const { t } = useTranslation()
  if (terms.length === 0) {
    return (
      <div data-testid="canonical-terms-empty" className="rounded-xl border border-dashed border-border p-4 text-xs text-muted-foreground">
        {t("canon.canonicalTerms.empty", { defaultValue: "尚未配置权威词条；空词典默认零误伤放行。" })}
      </div>
    )
  }
  return (
    <ul className="space-y-2" data-testid="canonical-terms-list">
      {terms.map((item) => (
        <li
          key={item.id}
          data-testid={`canonical-term-row-${item.id}`}
          className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-border/70 bg-background/70 p-3 text-xs"
        >
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px] text-secondary-foreground">
                {t(`canon.canonicalTerms.categories.${item.category}`, { defaultValue: CATEGORY_DEFAULT_LABELS[item.category] })}
              </span>
              <span className="font-semibold text-foreground">{item.canonical}</span>
            </div>
            {item.forbiddenVariants.length > 0 ? (
              <div className="text-muted-foreground">
                {t("canon.canonicalTerms.forbiddenPrefix", { defaultValue: "禁用变体：" })}
                {item.forbiddenVariants.join("、")}
              </div>
            ) : null}
            {item.verbatimPhrase ? (
              <div className="text-muted-foreground">
                {t("canon.canonicalTerms.verbatimPrefix", { defaultValue: "原话：" })}「{item.verbatimPhrase}」
              </div>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={disabled}
              data-testid={`canonical-term-edit-${item.id}`}
              onClick={() => onEdit(item)}
              className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent disabled:opacity-50"
            >
              {t("canon.canonicalTerms.edit", { defaultValue: "编辑" })}
            </button>
            <button
              type="button"
              disabled={disabled}
              data-testid={`canonical-term-delete-${item.id}`}
              aria-label={t("canon.canonicalTerms.deleteAria", { defaultValue: `删除 ${item.canonical}` })}
              onClick={() => onRemove(item.id)}
              className="inline-flex items-center gap-1 rounded-md border border-destructive/40 px-2 py-1 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50"
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
              <span>{t("canon.canonicalTerms.delete", { defaultValue: "删除" })}</span>
            </button>
          </div>
        </li>
      ))}
    </ul>
  )
}

function CanonicalTermsPreviewBox({ store }: { readonly store: CanonicalTermsStore }) {
  const { t } = useTranslation()
  const [sampleText, setSampleText] = useState("")
  const report = useMemo(() => evaluateCanonicalTermGate(sampleText, store), [sampleText, store])

  return (
    <div className="space-y-2.5 rounded-xl bg-secondary/25 p-3.5" data-testid="canonical-terms-preview">
      <div className="text-xs font-semibold text-foreground">
        {t("canon.canonicalTerms.previewTitle", { defaultValue: "即时测试预览（确定性零 LLM）" })}
      </div>
      <textarea
        data-testid="canonical-terms-preview-input"
        aria-label={t("canon.canonicalTerms.previewTitle", { defaultValue: "即时测试预览" })}
        value={sampleText}
        onChange={(e) => setSampleText(e.target.value)}
        rows={3}
        placeholder={t("canon.canonicalTerms.previewPlaceholder", {
          defaultValue: "粘贴章节片段，实时验证显式禁用变体（P0 阻断）与近似变体（P2 提示）...",
        })}
        className={TEXTAREA_CLS}
      />
      {sampleText.trim().length > 0 ? (
        report.findings.length === 0 ? (
          <div data-testid="canonical-terms-preview-pass" className="flex items-center gap-1.5 text-xs text-emerald-600">
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("canon.canonicalTerms.previewPass", { defaultValue: "通过：未命中任何禁用变体或漂移提示。" })}</span>
          </div>
        ) : (
          <ul className="space-y-1.5 text-xs" data-testid="canonical-terms-preview-findings">
            {report.findings.map((finding, idx) => (
              <li
                key={`${finding.termId}-${finding.code}-${idx}`}
                className={
                  finding.severity === "P0"
                    ? "flex items-start gap-1.5 rounded-lg bg-destructive/10 px-2.5 py-1.5 text-destructive"
                    : "flex items-start gap-1.5 rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-amber-700 dark:text-amber-400"
                }
              >
                {finding.severity === "P0" ? (
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>
                  [{finding.severity}] {finding.message}
                </span>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </div>
  )
}

export function CanonicalTermsTab({ projectPath }: CanonicalTermsTabProps) {
  const { t } = useTranslation()
  const ctrl = useCanonicalTermsController(projectPath)
  const disabled = ctrl.saving || Boolean(ctrl.loadError)

  if (ctrl.loading) {
    return (
      <div role="status" data-testid="canonical-terms-loading" className="editorial-paper-sheet flex flex-col gap-3 p-5">
        <span className="text-xs text-muted-foreground">
          {t("canon.canonicalTerms.loading", { defaultValue: "正在加载权威词典..." })}
        </span>
      </div>
    )
  }

  return (
    <section className="editorial-paper-sheet flex flex-col gap-4 p-5" data-testid="canonical-terms-tab">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/65 pb-3.5">
        <div className="space-y-1">
          <h3 className="text-base font-semibold text-foreground">
            {t("canon.canonicalTerms.title", { defaultValue: "权威词典（确定性防错硬闸）" })}
          </h3>
          <p className="text-xs text-muted-foreground">
            {t("canon.canonicalTerms.subtitle", {
              defaultValue: "显式禁用变体触发 P0 阻断；未登记近似变体仅作 P2 复核提示，空词典零误伤。",
            })}
          </p>
        </div>
        <button
          type="button"
          data-testid="canonical-terms-save"
          disabled={ctrl.saving || !projectPath || Boolean(ctrl.loadError)}
          onClick={() => void ctrl.handleSave()}
          className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {ctrl.saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
          <span>
            {ctrl.saving
              ? t("canon.canonicalTerms.saving", { defaultValue: "保存中..." })
              : t("canon.canonicalTerms.save", { defaultValue: "保存词典" })}
          </span>
        </button>
      </div>

      {ctrl.savedFlag ? (
        <div role="status" data-testid="canonical-terms-saved" className="rounded-xl bg-success/12 px-3.5 py-2 text-xs font-semibold text-success-foreground">
          {t("canon.canonicalTerms.saveSuccess", { defaultValue: "权威词典已原子保存至 .novel/canonical-terms.json" })}
        </div>
      ) : null}

      {ctrl.loadError ? (
        <div role="alert" data-testid="canonical-terms-error" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
          <span>{t("canon.canonicalTerms.loadError", { defaultValue: `读取权威词典失败：${ctrl.loadError}` })}</span>
          <button
            type="button"
            data-testid="canonical-terms-retry"
            onClick={ctrl.retryLoad}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-3 py-1 text-xs font-semibold text-foreground hover:bg-accent"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.worldLibrary.retry", { defaultValue: "重试" })}</span>
          </button>
        </div>
      ) : ctrl.saveError ? (
        <div role="alert" data-testid="canonical-terms-error" className="rounded-xl bg-destructive/10 px-3.5 py-2 text-xs text-destructive">
          {t("canon.canonicalTerms.saveError", { defaultValue: `保存权威词典失败：${ctrl.saveError}` })}
        </div>
      ) : null}

      <CanonicalTermForm
        form={ctrl.form}
        formError={ctrl.formError}
        disabled={disabled}
        patchForm={ctrl.patchForm}
        onSubmit={ctrl.upsertTermFromForm}
        onCancel={ctrl.cancelEdit}
      />

      <CanonicalTermList
        terms={ctrl.store.terms}
        disabled={disabled}
        onEdit={ctrl.startEditTerm}
        onRemove={ctrl.removeTerm}
      />

      <CanonicalTermsPreviewBox store={ctrl.store} />
    </section>
  )
}

export default CanonicalTermsTab
