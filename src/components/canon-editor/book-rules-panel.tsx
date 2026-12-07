import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { BOOK_RULES_SCHEMA_VERSION, EMPTY_BOOK_RULES, bookRulesToPromptFragment, loadBookRules, saveBookRules } from "@/lib/novel"
import type { BookRules, FanficMode } from "@/lib/novel/canon"
import { toErrorMessage } from "@/lib/utils"

export interface BookRulesPanelProps {
  projectPath: string
}

function splitLinesOrCommas(input: string): string[] {
  return input
    .split(/[\n,，、]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function joinLines(items: readonly string[] | undefined): string {
  return (items ?? []).join("\n")
}

export function BookRulesPanel({ projectPath }: BookRulesPanelProps) {
  const { t } = useTranslation()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const [prohibitionsText, setProhibitionsText] = useState("")
  const [allowedDeviationsText, setAllowedDeviationsText] = useState("")
  const [genrePrimary, setGenrePrimary] = useState("")
  const [genreForbiddenText, setGenreForbiddenText] = useState("")
  const [protagonistName, setProtagonistName] = useState("")
  const [personalityLockText, setPersonalityLockText] = useState("")
  const [behavioralConstraintsText, setBehavioralConstraintsText] = useState("")
  const [eraEnabled, setEraEnabled] = useState(false)
  const [eraPeriod, setEraPeriod] = useState("")
  const [eraRegion, setEraRegion] = useState("")
  const [eraAnachronismsText, setEraAnachronismsText] = useState("")
  const [fanficMode, setFanficMode] = useState<FanficMode | "">("")
  const [canonLockNamesText, setCanonLockNamesText] = useState("")
  const [auDeviationsText, setAuDeviationsText] = useState("")
  const [oocMarkersText, setOocMarkersText] = useState("")
  const [pairingA, setPairingA] = useState("")
  const [pairingB, setPairingB] = useState("")

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setErrorMessage(null)
    setStatusMessage(null)
    loadBookRules(projectPath)
      .then((loaded) => {
        if (cancelled) return
        const rules = loaded ?? EMPTY_BOOK_RULES
        setProhibitionsText(joinLines(rules.prohibitions))
        setAllowedDeviationsText(joinLines(rules.allowedDeviations))
        setGenrePrimary(rules.genreLock?.primary ?? "")
        setGenreForbiddenText(joinLines(rules.genreLock?.forbidden))
        setProtagonistName(rules.protagonist?.name ?? "")
        setPersonalityLockText(joinLines(rules.protagonist?.personalityLock))
        setBehavioralConstraintsText(joinLines(rules.protagonist?.behavioralConstraints))
        setEraEnabled(Boolean(rules.eraConstraints?.enabled))
        setEraPeriod(rules.eraConstraints?.period ?? "")
        setEraRegion(rules.eraConstraints?.region ?? "")
        setEraAnachronismsText(joinLines(rules.eraConstraints?.anachronismTerms))
        setFanficMode(rules.fanficMode ?? "")
        setCanonLockNamesText(joinLines(rules.canonLockNames))
        setAuDeviationsText(joinLines(rules.auDeviations))
        setOocMarkersText(joinLines(rules.oocMarkers))
        setPairingA(rules.pairing?.[0] ?? "")
        setPairingB(rules.pairing?.[1] ?? "")
      })
      .catch((err) => {
        if (!cancelled) setErrorMessage(t("canon.bookRules.loadError", { error: toErrorMessage(err) }))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, t])

  const draftRules: BookRules = useMemo(() => {
    const next: BookRules = {
      ...EMPTY_BOOK_RULES,
      version: BOOK_RULES_SCHEMA_VERSION,
      prohibitions: splitLinesOrCommas(prohibitionsText),
      allowedDeviations: splitLinesOrCommas(allowedDeviationsText),
    }
    if (genrePrimary.trim()) {
      next.genreLock = {
        primary: genrePrimary.trim(),
        forbidden: splitLinesOrCommas(genreForbiddenText),
      }
    }
    if (protagonistName.trim()) {
      next.protagonist = {
        name: protagonistName.trim(),
        personalityLock: splitLinesOrCommas(personalityLockText),
        behavioralConstraints: splitLinesOrCommas(behavioralConstraintsText),
      }
    }
    if (eraEnabled || eraPeriod.trim() || eraRegion.trim() || eraAnachronismsText.trim()) {
      next.eraConstraints = {
        enabled: eraEnabled,
        anachronismTerms: splitLinesOrCommas(eraAnachronismsText),
        ...(eraPeriod.trim() ? { period: eraPeriod.trim() } : {}),
        ...(eraRegion.trim() ? { region: eraRegion.trim() } : {}),
      }
    }
    if (fanficMode) {
      next.fanficMode = fanficMode
    }
    const canonLockNames = splitLinesOrCommas(canonLockNamesText)
    if (canonLockNames.length > 0) next.canonLockNames = canonLockNames
    const auDeviations = splitLinesOrCommas(auDeviationsText)
    if (auDeviations.length > 0) next.auDeviations = auDeviations
    const oocMarkers = splitLinesOrCommas(oocMarkersText)
    if (oocMarkers.length > 0) next.oocMarkers = oocMarkers
    if (pairingA.trim() && pairingB.trim()) {
      next.pairing = [pairingA.trim(), pairingB.trim()]
    }
    return next
  }, [
    prohibitionsText, allowedDeviationsText, genrePrimary, genreForbiddenText,
    protagonistName, personalityLockText, behavioralConstraintsText, eraEnabled,
    eraPeriod, eraRegion, eraAnachronismsText, fanficMode, canonLockNamesText,
    auDeviationsText, oocMarkersText, pairingA, pairingB,
  ])

  const promptPreview = useMemo(() => bookRulesToPromptFragment(draftRules), [draftRules])

  async function handleSave() {
    if (!projectPath || saving) return
    setSaving(true)
    setErrorMessage(null)
    setStatusMessage(null)
    try {
      await saveBookRules(projectPath, draftRules)
      setStatusMessage(t("canon.bookRules.saveSuccess"))
    } catch (err) {
      setErrorMessage(t("canon.bookRules.saveError", { error: toErrorMessage(err) }))
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="rounded-lg border bg-card p-5 text-sm text-muted-foreground" data-testid="book-rules-loading">
        {t("canon.bookRules.loading")}
      </div>
    )
  }

  return (
    <section className="space-y-4 rounded-lg border bg-card p-5 elevation-1" data-testid="book-rules-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">{t("canon.bookRules.title")}</h2>
          <p className="text-xs text-muted-foreground">{t("canon.bookRules.subtitle")}</p>
        </div>
        <button
          type="button"
          data-testid="book-rules-save"
          disabled={saving || !projectPath}
          onClick={() => void handleSave()}
          className="h-8 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving ? t("canon.bookRules.saving") : t("canon.bookRules.save")}
        </button>
      </div>

      {statusMessage && (
        <div role="status" data-testid="book-rules-saved" className="rounded-md border border-success bg-success/10 px-3 py-2 text-xs text-success-foreground">
          {statusMessage}
        </div>
      )}
      {errorMessage && (
        <div role="alert" data-testid="book-rules-error" className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {errorMessage}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium">{t("canon.bookRules.prohibitionsLabel")}</span>
          <textarea
            data-testid="book-rules-prohibitions"
            value={prohibitionsText}
            onChange={(e) => setProhibitionsText(e.target.value)}
            rows={3}
            placeholder={t("canon.bookRules.prohibitionsPlaceholder")}
            className="rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
        </label>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium">{t("canon.bookRules.deviationsLabel")}</span>
          <textarea
            data-testid="book-rules-deviations"
            value={allowedDeviationsText}
            onChange={(e) => setAllowedDeviationsText(e.target.value)}
            rows={3}
            placeholder={t("canon.bookRules.deviationsPlaceholder")}
            className="rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
        </label>

        <div className="space-y-2 rounded-md border p-3">
          <div className="text-xs font-semibold">{t("canon.bookRules.genreLockTitle")}</div>
          <input
            data-testid="book-rules-genre-primary"
            type="text"
            value={genrePrimary}
            onChange={(e) => setGenrePrimary(e.target.value)}
            placeholder={t("canon.bookRules.genrePrimaryPlaceholder")}
            className="h-8 w-full rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
          <textarea
            data-testid="book-rules-genre-forbidden"
            value={genreForbiddenText}
            onChange={(e) => setGenreForbiddenText(e.target.value)}
            rows={2}
            placeholder={t("canon.bookRules.genreForbiddenPlaceholder")}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
        </div>

        <div className="space-y-2 rounded-md border p-3">
          <div className="text-xs font-semibold">{t("canon.bookRules.protagonistTitle")}</div>
          <input
            data-testid="book-rules-protagonist-name"
            type="text"
            value={protagonistName}
            onChange={(e) => setProtagonistName(e.target.value)}
            placeholder={t("canon.bookRules.protagonistNamePlaceholder")}
            className="h-8 w-full rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
          <textarea
            data-testid="book-rules-personality-lock"
            value={personalityLockText}
            onChange={(e) => setPersonalityLockText(e.target.value)}
            rows={2}
            placeholder={t("canon.bookRules.personalityLockPlaceholder")}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
          <textarea
            data-testid="book-rules-behavioral-constraints"
            value={behavioralConstraintsText}
            onChange={(e) => setBehavioralConstraintsText(e.target.value)}
            rows={2}
            placeholder={t("canon.bookRules.behavioralConstraintsPlaceholder")}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
        </div>

        <div className="space-y-2 rounded-md border p-3">
          <label className="flex items-center gap-2 text-xs font-semibold">
            <input
              type="checkbox"
              data-testid="book-rules-era-enabled"
              checked={eraEnabled}
              onChange={(e) => setEraEnabled(e.target.checked)}
              className="h-4 w-4 accent-primary"
            />
            {t("canon.bookRules.eraEnabledLabel")}
          </label>
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              value={eraPeriod}
              onChange={(e) => setEraPeriod(e.target.value)}
              placeholder={t("canon.bookRules.eraPeriodPlaceholder")}
              className="h-8 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
            />
            <input
              type="text"
              value={eraRegion}
              onChange={(e) => setEraRegion(e.target.value)}
              placeholder={t("canon.bookRules.eraRegionPlaceholder")}
              className="h-8 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
          <textarea
            value={eraAnachronismsText}
            onChange={(e) => setEraAnachronismsText(e.target.value)}
            rows={2}
            placeholder={t("canon.bookRules.eraAnachronismsPlaceholder")}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
        </div>

        <div className="space-y-2 rounded-md border p-3">
          <div className="text-xs font-semibold">{t("canon.bookRules.fanficTitle")}</div>
          <select
            data-testid="book-rules-fanfic-mode"
            value={fanficMode}
            onChange={(e) => setFanficMode(e.target.value as FanficMode | "")}
            className="h-8 w-full rounded-md border bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="">{t("canon.bookRules.fanficOff")}</option>
            <option value="canon">{t("canon.bookRules.fanficCanon")}</option>
            <option value="au">{t("canon.bookRules.fanficAu")}</option>
            <option value="ooc">{t("canon.bookRules.fanficOoc")}</option>
            <option value="cp">{t("canon.bookRules.fanficCp")}</option>
          </select>
          {fanficMode === "canon" && (
            <input
              type="text"
              value={canonLockNamesText}
              onChange={(e) => setCanonLockNamesText(e.target.value)}
              placeholder={t("canon.bookRules.canonLockNamesPlaceholder")}
              className="h-8 w-full rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
            />
          )}
          {fanficMode === "au" && (
            <input
              type="text"
              value={auDeviationsText}
              onChange={(e) => setAuDeviationsText(e.target.value)}
              placeholder={t("canon.bookRules.auDeviationsPlaceholder")}
              className="h-8 w-full rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
            />
          )}
          {fanficMode === "ooc" && (
            <input
              type="text"
              value={oocMarkersText}
              onChange={(e) => setOocMarkersText(e.target.value)}
              placeholder={t("canon.bookRules.oocMarkersPlaceholder")}
              className="h-8 w-full rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
            />
          )}
          {fanficMode === "cp" && (
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={pairingA}
                onChange={(e) => setPairingA(e.target.value)}
                placeholder={t("canon.bookRules.pairingAPlaceholder")}
                className="h-8 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
              />
              <input
                type="text"
                value={pairingB}
                onChange={(e) => setPairingB(e.target.value)}
                placeholder={t("canon.bookRules.pairingBPlaceholder")}
                className="h-8 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
          )}
        </div>
      </div>

      <div className="rounded-md border bg-muted/20 p-3">
        <div className="mb-1 text-xs font-medium text-muted-foreground">{t("canon.bookRules.promptPreviewTitle")}</div>
        <pre className="whitespace-pre-wrap text-xs text-foreground">
          {promptPreview || t("canon.bookRules.promptPreviewEmpty")}
        </pre>
      </div>
    </section>
  )
}
