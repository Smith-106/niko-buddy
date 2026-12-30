import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Loader2, RotateCcw } from "lucide-react"
import { BOOK_RULES_SCHEMA_VERSION, EMPTY_BOOK_RULES, bookRulesToPromptFragment, loadBookRules, normalizeStagedProhibitions, saveBookRules } from "@/lib/novel/canon"
import type { BookRules, FanficMode, StagedProhibitionRule } from "@/lib/novel/canon"
import { toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { BookRulesStagedSection } from "./book-rules-staged-section"
import { BookRulesCanonicalTermsSection } from "./book-rules-canonical-terms-section"

export interface BookRulesPanelProps {
  projectPath: string
}

interface BookRulesFormValues {
  prohibitionsText: string
  allowedDeviationsText: string
  genrePrimary: string
  genreForbiddenText: string
  protagonistName: string
  personalityLockText: string
  behavioralConstraintsText: string
  eraEnabled: boolean
  eraPeriod: string
  eraRegion: string
  eraSeverity: "warn" | "error"
  eraAnachronismsText: string
  eraExemptContextsText: string
  fanficMode: FanficMode | ""
  canonLockNamesText: string
  auDeviationsText: string
  oocMarkersText: string
  pairingA: string
  pairingB: string
  stagedProhibitions: StagedProhibitionRule[]
}

const EMPTY_FORM_VALUES: BookRulesFormValues = {
  prohibitionsText: "",
  allowedDeviationsText: "",
  genrePrimary: "",
  genreForbiddenText: "",
  protagonistName: "",
  personalityLockText: "",
  behavioralConstraintsText: "",
  eraEnabled: false,
  eraPeriod: "",
  eraRegion: "",
  eraSeverity: "warn",
  eraAnachronismsText: "",
  eraExemptContextsText: "",
  fanficMode: "",
  canonLockNamesText: "",
  auDeviationsText: "",
  oocMarkersText: "",
  pairingA: "",
  pairingB: "",
  stagedProhibitions: [],
}

const FIELD_INPUT_CLS =
  "h-8 w-full min-w-0 rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
const FIELD_TEXTAREA_CLS =
  "w-full min-w-0 rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"

function splitLinesOrCommas(input: string): string[] {
  return input
    .split(/[\n,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function joinLines(items: readonly string[] | undefined): string {
  return (items ?? []).join("\n")
}

function rulesToFormValues(rules: BookRules): BookRulesFormValues {
  return {
    prohibitionsText: joinLines(rules.prohibitions),
    allowedDeviationsText: joinLines(rules.allowedDeviations),
    genrePrimary: rules.genreLock?.primary ?? "",
    genreForbiddenText: joinLines(rules.genreLock?.forbidden),
    protagonistName: rules.protagonist?.name ?? "",
    personalityLockText: joinLines(rules.protagonist?.personalityLock),
    behavioralConstraintsText: joinLines(rules.protagonist?.behavioralConstraints),
    eraEnabled: Boolean(rules.eraConstraints?.enabled),
    eraPeriod: rules.eraConstraints?.period ?? "",
    eraRegion: rules.eraConstraints?.region ?? "",
    eraSeverity: rules.eraConstraints?.severity === "error" ? "error" : "warn",
    eraAnachronismsText: joinLines(rules.eraConstraints?.anachronismTerms),
    eraExemptContextsText: (rules.eraConstraints?.exemptContexts ?? []).join(", "),
    fanficMode: rules.fanficMode ?? "",
    canonLockNamesText: joinLines(rules.canonLockNames),
    auDeviationsText: joinLines(rules.auDeviations),
    oocMarkersText: joinLines(rules.oocMarkers),
    pairingA: rules.pairing?.[0] ?? "",
    pairingB: rules.pairing?.[1] ?? "",
    stagedProhibitions: rules.stagedProhibitions ? [...rules.stagedProhibitions] : [],
  }
}

function formValuesToBookRules(form: BookRulesFormValues): BookRules {
  const next: BookRules = {
    ...EMPTY_BOOK_RULES,
    version: BOOK_RULES_SCHEMA_VERSION,
    prohibitions: splitLinesOrCommas(form.prohibitionsText),
    allowedDeviations: splitLinesOrCommas(form.allowedDeviationsText),
  }
  if (form.genrePrimary.trim()) {
    next.genreLock = { primary: form.genrePrimary.trim(), forbidden: splitLinesOrCommas(form.genreForbiddenText) }
  }
  if (form.protagonistName.trim()) {
    next.protagonist = {
      name: form.protagonistName.trim(),
      personalityLock: splitLinesOrCommas(form.personalityLockText),
      behavioralConstraints: splitLinesOrCommas(form.behavioralConstraintsText),
    }
  }
  const eraExemptContexts = splitLinesOrCommas(form.eraExemptContextsText)
  if (
    form.eraEnabled ||
    form.eraPeriod.trim() ||
    form.eraRegion.trim() ||
    form.eraAnachronismsText.trim() ||
    form.eraSeverity === "error" ||
    eraExemptContexts.length > 0
  ) {
    next.eraConstraints = {
      enabled: form.eraEnabled,
      anachronismTerms: splitLinesOrCommas(form.eraAnachronismsText),
      ...(form.eraPeriod.trim() ? { period: form.eraPeriod.trim() } : {}),
      ...(form.eraRegion.trim() ? { region: form.eraRegion.trim() } : {}),
      ...(form.eraSeverity === "error" ? { severity: "error" } : {}),
      ...(eraExemptContexts.length > 0 ? { exemptContexts: eraExemptContexts } : {}),
    }
  }
  if (form.fanficMode) next.fanficMode = form.fanficMode
  const canonLockNames = splitLinesOrCommas(form.canonLockNamesText)
  if (canonLockNames.length > 0) next.canonLockNames = canonLockNames
  const auDeviations = splitLinesOrCommas(form.auDeviationsText)
  if (auDeviations.length > 0) next.auDeviations = auDeviations
  const oocMarkers = splitLinesOrCommas(form.oocMarkersText)
  if (oocMarkers.length > 0) next.oocMarkers = oocMarkers
  if (form.pairingA.trim() && form.pairingB.trim()) {
    next.pairing = [form.pairingA.trim(), form.pairingB.trim()]
  }
  const staged = normalizeStagedProhibitions(form.stagedProhibitions)
  if (staged.length > 0) next.stagedProhibitions = staged
  return next
}

function useBookRulesController(projectPath: string) {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [savedFlag, setSavedFlag] = useState(false)
  const [loadErrorText, setLoadErrorText] = useState<string | null>(null)
  const [saveErrorText, setSaveErrorText] = useState<string | null>(null)
  const [form, setForm] = useState<BookRulesFormValues>(EMPTY_FORM_VALUES)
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
    setLoadErrorText(null)
    setSaveErrorText(null)
    setForm(EMPTY_FORM_VALUES)
    loadBookRules(projectPath)
      .then((loaded) => {
        if (cancelled || !mountedRef.current || epochRef.current !== startEpoch) return
        setForm(rulesToFormValues(loaded ?? EMPTY_BOOK_RULES))
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current || epochRef.current !== startEpoch) return
        setLoadErrorText(toErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && epochRef.current === startEpoch) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, reloadNonce])

  const patchForm = <K extends keyof BookRulesFormValues>(key: K, value: BookRulesFormValues[K]) => {
    setSavedFlag(false)
    setSaveErrorText(null)
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  const draftRules = useMemo(() => formValuesToBookRules(form), [form])

  const handleSave = async () => {
    if (!projectPath || saving || loadErrorText) return
    const startEpoch = epochRef.current
    setSaving(true)
    setSaveErrorText(null)
    setSavedFlag(false)
    try {
      await saveBookRules(projectPath, draftRules)
      useWikiStore.getState().bumpDataVersion()
      if (!mountedRef.current || epochRef.current !== startEpoch) return
      setSavedFlag(true)
    } catch (err) {
      if (!mountedRef.current || epochRef.current !== startEpoch) return
      setSaveErrorText(toErrorMessage(err))
    } finally {
      if (mountedRef.current && epochRef.current === startEpoch) setSaving(false)
    }
  }

  return {
    loading,
    saving,
    savedFlag,
    loadErrorText,
    saveErrorText,
    form,
    draftRules,
    patchForm,
    retryLoad: () => setReloadNonce((n) => n + 1),
    handleSave,
  }
}

function EraConstraintsSection({
  form,
  disabled,
  patchForm,
}: {
  readonly form: BookRulesFormValues
  readonly disabled: boolean
  readonly patchForm: <K extends keyof BookRulesFormValues>(key: K, value: BookRulesFormValues[K]) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-2.5 rounded-xl bg-secondary/30 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-xs font-semibold text-foreground">
          <input
            type="checkbox"
            disabled={disabled}
            data-testid="book-rules-era-enabled"
            checked={form.eraEnabled}
            onChange={(e) => patchForm("eraEnabled", e.target.checked)}
            className="h-4 w-4 accent-primary"
          />
          {t("canon.bookRules.eraEnabledLabel")}
        </label>
        <select
          disabled={disabled}
          data-testid="book-rules-era-severity"
          aria-label={t("novel.worldLibrary.constitution.eraSeverityLabel")}
          value={form.eraSeverity}
          onChange={(e) => patchForm("eraSeverity", e.target.value === "error" ? "error" : "warn")}
          className="h-8 rounded-md border border-border bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          <option value="warn">{t("novel.worldLibrary.constitution.eraSeverityWarn")}</option>
          <option value="error">{t("novel.worldLibrary.constitution.eraSeverityError")}</option>
        </select>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <input
          type="text"
          disabled={disabled}
          aria-label={t("canon.bookRules.eraPeriodPlaceholder")}
          value={form.eraPeriod}
          onChange={(e) => patchForm("eraPeriod", e.target.value)}
          placeholder={t("canon.bookRules.eraPeriodPlaceholder")}
          className={FIELD_INPUT_CLS}
        />
        <input
          type="text"
          disabled={disabled}
          aria-label={t("canon.bookRules.eraRegionPlaceholder")}
          value={form.eraRegion}
          onChange={(e) => patchForm("eraRegion", e.target.value)}
          placeholder={t("canon.bookRules.eraRegionPlaceholder")}
          className={FIELD_INPUT_CLS}
        />
      </div>
      <textarea
        disabled={disabled}
        aria-label={t("canon.bookRules.eraAnachronismsPlaceholder")}
        value={form.eraAnachronismsText}
        onChange={(e) => patchForm("eraAnachronismsText", e.target.value)}
        rows={3}
        placeholder={t("canon.bookRules.eraAnachronismsPlaceholder")}
        className={FIELD_TEXTAREA_CLS}
      />
      <input
        type="text"
        disabled={disabled}
        data-testid="book-rules-era-exempt-contexts"
        aria-label={t("novel.worldLibrary.constitution.eraExemptPlaceholder")}
        value={form.eraExemptContextsText}
        onChange={(e) => patchForm("eraExemptContextsText", e.target.value)}
        placeholder={t("novel.worldLibrary.constitution.eraExemptPlaceholder")}
        className={FIELD_INPUT_CLS}
      />
    </div>
  )
}

function FanficSection({
  form,
  disabled,
  patchForm,
}: {
  readonly form: BookRulesFormValues
  readonly disabled: boolean
  readonly patchForm: <K extends keyof BookRulesFormValues>(key: K, value: BookRulesFormValues[K]) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-2.5 rounded-xl bg-secondary/30 p-3.5">
      <div className="text-xs font-semibold text-foreground">{t("canon.bookRules.fanficTitle")}</div>
      <select
        disabled={disabled}
        data-testid="book-rules-fanfic-mode"
        aria-label={t("canon.bookRules.fanficTitle")}
        value={form.fanficMode}
        onChange={(e) => patchForm("fanficMode", e.target.value as FanficMode | "")}
        className={FIELD_INPUT_CLS}
      >
        <option value="">{t("canon.bookRules.fanficOff")}</option>
        <option value="canon">{t("canon.bookRules.fanficCanon")}</option>
        <option value="au">{t("canon.bookRules.fanficAu")}</option>
        <option value="ooc">{t("canon.bookRules.fanficOoc")}</option>
        <option value="cp">{t("canon.bookRules.fanficCp")}</option>
      </select>
      {form.fanficMode === "canon" ? (
        <input
          type="text"
          disabled={disabled}
          aria-label={t("canon.bookRules.canonLockNamesPlaceholder")}
          value={form.canonLockNamesText}
          onChange={(e) => patchForm("canonLockNamesText", e.target.value)}
          placeholder={t("canon.bookRules.canonLockNamesPlaceholder")}
          className={FIELD_INPUT_CLS}
        />
      ) : null}
      {form.fanficMode === "au" ? (
        <input
          type="text"
          disabled={disabled}
          aria-label={t("canon.bookRules.auDeviationsPlaceholder")}
          value={form.auDeviationsText}
          onChange={(e) => patchForm("auDeviationsText", e.target.value)}
          placeholder={t("canon.bookRules.auDeviationsPlaceholder")}
          className={FIELD_INPUT_CLS}
        />
      ) : null}
      {form.fanficMode === "ooc" ? (
        <input
          type="text"
          disabled={disabled}
          aria-label={t("canon.bookRules.oocMarkersPlaceholder")}
          value={form.oocMarkersText}
          onChange={(e) => patchForm("oocMarkersText", e.target.value)}
          placeholder={t("canon.bookRules.oocMarkersPlaceholder")}
          className={FIELD_INPUT_CLS}
        />
      ) : null}
      {form.fanficMode === "cp" ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <input
            type="text"
            disabled={disabled}
            aria-label={t("canon.bookRules.pairingAPlaceholder")}
            value={form.pairingA}
            onChange={(e) => patchForm("pairingA", e.target.value)}
            placeholder={t("canon.bookRules.pairingAPlaceholder")}
            className={FIELD_INPUT_CLS}
          />
          <input
            type="text"
            disabled={disabled}
            aria-label={t("canon.bookRules.pairingBPlaceholder")}
            value={form.pairingB}
            onChange={(e) => patchForm("pairingB", e.target.value)}
            placeholder={t("canon.bookRules.pairingBPlaceholder")}
            className={FIELD_INPUT_CLS}
          />
        </div>
      ) : null}
    </div>
  )
}

function BookRulesStatusBanners({
  savedFlag,
  loadErrorText,
  saveErrorText,
  onRetry,
}: {
  savedFlag: boolean
  loadErrorText: string | null
  saveErrorText: string | null
  onRetry: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      {savedFlag ? (
        <div role="status" data-testid="book-rules-saved" className="draft-celebrate rounded-xl bg-success/12 px-3.5 py-2 text-xs font-semibold text-success-foreground">
          {t("canon.bookRules.saveSuccess")}
        </div>
      ) : null}

      {loadErrorText ? (
        <div role="alert" data-testid="book-rules-error" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
          <span>{t("canon.bookRules.loadError", { error: loadErrorText })}</span>
          <button
            type="button"
            data-testid="book-rules-retry"
            onClick={onRetry}
            className="editorial-press inline-flex items-center gap-1 rounded-full border border-border bg-background px-3 py-1 text-xs font-semibold text-foreground hover:bg-accent"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.worldLibrary.retry")}</span>
          </button>
        </div>
      ) : saveErrorText ? (
        <div role="alert" data-testid="book-rules-error" className="rounded-xl bg-destructive/10 px-3.5 py-2 text-xs text-destructive">
          {t("canon.bookRules.saveError", { error: saveErrorText })}
        </div>
      ) : null}
    </>
  )
}

export function BookRulesPanel({ projectPath }: BookRulesPanelProps) {
  const { t } = useTranslation()
  const ctrl = useBookRulesController(projectPath)
  const promptPreview = useMemo(() => bookRulesToPromptFragment(ctrl.draftRules), [ctrl.draftRules])
  const formDisabled = ctrl.saving || Boolean(ctrl.loadErrorText)

  if (ctrl.loading) {
    return (
      <div role="status" className="editorial-paper-sheet flex flex-col gap-3 p-5 sm:p-6" data-testid="book-rules-loading">
        <span className="text-xs text-muted-foreground">{t("canon.bookRules.loading")}</span>
        <div className="skeleton-bar h-5 w-48 rounded" />
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="skeleton-bar h-24 rounded-xl" />
          <div className="skeleton-bar h-24 rounded-xl" />
        </div>
      </div>
    )
  }

  return (
    <section className="editorial-paper-sheet flex flex-col gap-5 p-5 sm:p-6" data-testid="book-rules-panel">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/65 pb-4">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t("canon.bookRules.title")}</h2>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("canon.bookRules.subtitle")}</p>
        </div>
        <button
          type="button"
          data-testid="book-rules-save"
          disabled={ctrl.saving || !projectPath || Boolean(ctrl.loadErrorText)}
          onClick={() => void ctrl.handleSave()}
          className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {ctrl.saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
          <span>{ctrl.saving ? t("canon.bookRules.saving") : t("canon.bookRules.save")}</span>
        </button>
      </div>

      <BookRulesStatusBanners
        savedFlag={ctrl.savedFlag}
        loadErrorText={ctrl.loadErrorText}
        saveErrorText={ctrl.saveErrorText}
        onRetry={ctrl.retryLoad}
      />

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <label className="flex flex-col gap-1.5 text-xs">
          <span className="font-semibold text-foreground">{t("canon.bookRules.prohibitionsLabel")}</span>
          <textarea
            disabled={formDisabled}
            data-testid="book-rules-prohibitions"
            value={ctrl.form.prohibitionsText}
            onChange={(e) => ctrl.patchForm("prohibitionsText", e.target.value)}
            rows={3}
            placeholder={t("canon.bookRules.prohibitionsPlaceholder")}
            className={FIELD_TEXTAREA_CLS}
          />
        </label>

        <label className="flex flex-col gap-1.5 text-xs">
          <span className="font-semibold text-foreground">{t("canon.bookRules.deviationsLabel")}</span>
          <textarea
            disabled={formDisabled}
            data-testid="book-rules-deviations"
            value={ctrl.form.allowedDeviationsText}
            onChange={(e) => ctrl.patchForm("allowedDeviationsText", e.target.value)}
            rows={3}
            placeholder={t("canon.bookRules.deviationsPlaceholder")}
            className={FIELD_TEXTAREA_CLS}
          />
        </label>

        <div className="space-y-2.5 rounded-xl bg-secondary/30 p-3.5">
          <div className="text-xs font-semibold text-foreground">{t("canon.bookRules.genreLockTitle")}</div>
          <input
            disabled={formDisabled}
            data-testid="book-rules-genre-primary"
            aria-label={t("canon.bookRules.genrePrimaryPlaceholder")}
            type="text"
            value={ctrl.form.genrePrimary}
            onChange={(e) => ctrl.patchForm("genrePrimary", e.target.value)}
            placeholder={t("canon.bookRules.genrePrimaryPlaceholder")}
            className={FIELD_INPUT_CLS}
          />
          <textarea
            disabled={formDisabled}
            data-testid="book-rules-genre-forbidden"
            aria-label={t("canon.bookRules.genreForbiddenPlaceholder")}
            value={ctrl.form.genreForbiddenText}
            onChange={(e) => ctrl.patchForm("genreForbiddenText", e.target.value)}
            rows={2}
            placeholder={t("canon.bookRules.genreForbiddenPlaceholder")}
            className={FIELD_TEXTAREA_CLS}
          />
          {ctrl.form.genreForbiddenText.trim() && !ctrl.form.genrePrimary.trim() ? (
            <p className="text-xs text-warning-foreground">{t("canon.bookRules.genrePrimaryMissingHint")}</p>
          ) : null}
        </div>

        <div className="space-y-2.5 rounded-xl bg-secondary/30 p-3.5">
          <div className="text-xs font-semibold text-foreground">{t("canon.bookRules.protagonistTitle")}</div>
          <input
            disabled={formDisabled}
            data-testid="book-rules-protagonist-name"
            aria-label={t("canon.bookRules.protagonistNamePlaceholder")}
            type="text"
            value={ctrl.form.protagonistName}
            onChange={(e) => ctrl.patchForm("protagonistName", e.target.value)}
            placeholder={t("canon.bookRules.protagonistNamePlaceholder")}
            className={FIELD_INPUT_CLS}
          />
          <textarea
            disabled={formDisabled}
            data-testid="book-rules-personality-lock"
            aria-label={t("canon.bookRules.personalityLockPlaceholder")}
            value={ctrl.form.personalityLockText}
            onChange={(e) => ctrl.patchForm("personalityLockText", e.target.value)}
            rows={2}
            placeholder={t("canon.bookRules.personalityLockPlaceholder")}
            className={FIELD_TEXTAREA_CLS}
          />
          <textarea
            disabled={formDisabled}
            data-testid="book-rules-behavioral-constraints"
            aria-label={t("canon.bookRules.behavioralConstraintsPlaceholder")}
            value={ctrl.form.behavioralConstraintsText}
            onChange={(e) => ctrl.patchForm("behavioralConstraintsText", e.target.value)}
            rows={2}
            placeholder={t("canon.bookRules.behavioralConstraintsPlaceholder")}
            className={FIELD_TEXTAREA_CLS}
          />
          {(ctrl.form.personalityLockText.trim() || ctrl.form.behavioralConstraintsText.trim()) && !ctrl.form.protagonistName.trim() ? (
            <p className="text-xs text-warning-foreground">{t("canon.bookRules.protagonistNameMissingHint")}</p>
          ) : null}
        </div>

        <EraConstraintsSection form={ctrl.form} disabled={formDisabled} patchForm={ctrl.patchForm} />
        <FanficSection form={ctrl.form} disabled={formDisabled} patchForm={ctrl.patchForm} />
        <BookRulesStagedSection items={ctrl.form.stagedProhibitions} disabled={formDisabled} onChange={(next) => ctrl.patchForm("stagedProhibitions", next)} />
      </div>

      <BookRulesCanonicalTermsSection projectPath={projectPath} />

      <div className="rounded-xl bg-secondary/25 p-3.5">
        <div className="mb-1.5 text-xs font-semibold text-muted-foreground">{t("canon.bookRules.promptPreviewTitle")}</div>
        <pre className="overflow-x-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground subtle-scroll">
          {promptPreview || t("canon.bookRules.promptPreviewEmpty")}
        </pre>
      </div>
    </section>
  )
}
