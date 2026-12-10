import type { Dispatch, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { ArrowRight, CheckCircle2, Copy, Loader2, Save } from "lucide-react"
import { WikiReader } from "@/components/editor/wiki-reader"
import type { DeepChapterGenerationResult } from "@/lib/novel/chapter"
import { cn } from "@/lib/utils"
import type { MainControlTab } from "./main-control-handoff"
import {
  DEEP_GATE_LABEL_KEYS,
  DEEP_GATE_ORDER,
  DEEP_GATE_VERDICT_KEYS,
} from "./main-control-view-helpers"

export interface MainControlDeepOutputCardProps {
  deepAutoSaveError: string | null
  deepCopyNote: string | null
  deepGatesOpen: boolean
  deepOutput: DeepChapterGenerationResult | null
  deepSaveNote: { text: string; isError: boolean } | null
  deepSavedDraftId: string | null
  deepSavingDraft: boolean
  displayDeepChapter: number | undefined
  handleCopyDeepOutput: () => Promise<void>
  handleSaveDeepOutputToDrafts: () => Promise<void>
  projectPath: string
  setDeepGatesOpen: Dispatch<SetStateAction<boolean>>
  setTab: Dispatch<SetStateAction<MainControlTab>>
  t: TFunction
  tab: MainControlTab
}

function DeepGateDetailsPanel({
  decisionGates,
  t,
}: {
  decisionGates: DeepChapterGenerationResult["decisionGates"]
  t: TFunction
}) {
  return (
    <div
      id="main-control-deep-gates-panel"
      role="region"
      aria-label={t("mainControl.deepChapterViewGateDetails")}
      data-testid="main-control-deep-gates-panel"
      className="my-2 grid grid-cols-1 gap-2 rounded-md border border-border/70 bg-muted/30 p-2 text-xs md:grid-cols-3"
    >
      {DEEP_GATE_ORDER.map((gateKey) => {
        const gate = decisionGates[gateKey]
        return (
          <div
            key={gateKey}
            data-testid={`main-control-deep-gate-detail-${gateKey}`}
            className="rounded border border-border/50 bg-background/80 p-2"
          >
            <div className="flex items-center gap-2 font-medium">
              <span>{t(DEEP_GATE_LABEL_KEYS[gateKey])}</span>
              <span
                className={
                  gate.status === "passed"
                    ? "text-success-foreground"
                    : gate.status === "failed"
                      ? "text-destructive"
                      : "text-muted-foreground"
                }
              >
                {t(DEEP_GATE_VERDICT_KEYS[gate.verdict])}
              </span>
              <span className="text-muted-foreground">· {gate.findings.length}</span>
            </div>
            {gate.findings.length === 0 ? (
              <p className="mt-0.5 text-muted-foreground">{t("mainControl.deepChapterNoFindings")}</p>
            ) : (
              <ul className="mt-1 space-y-0.5">
                {gate.findings.map((finding, idx) => (
                  <li key={`${gateKey}-${idx}`} className="text-muted-foreground">
                    <span className="mr-1 font-medium uppercase text-foreground">
                      [{finding.severity}]
                    </span>
                    <span className="text-foreground">{finding.message}</span>
                    {finding.suggestion ? (
                      <span className="ml-1 text-success-foreground">{finding.suggestion}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function MainControlDeepOutputCard(props: MainControlDeepOutputCardProps) {
  const {
    deepAutoSaveError,
    deepCopyNote,
    deepGatesOpen,
    deepOutput,
    deepSaveNote,
    deepSavedDraftId,
    deepSavingDraft,
    displayDeepChapter,
    handleCopyDeepOutput,
    handleSaveDeepOutputToDrafts,
    projectPath,
    setDeepGatesOpen,
    setTab,
    t,
    tab,
  } = props

  return (
      tab === "run" && deepOutput ? (
        <div className="rounded-lg border p-2" data-testid="main-control-deep-output">
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex flex-wrap items-center gap-2 text-xs font-semibold">
              {t("mainControl.deepChapterOutputTitle")}
              <span
                className="rounded border px-1 text-xs font-normal text-muted-foreground"
                data-testid="main-control-deep-verdict"
              >
                {t(DEEP_GATE_VERDICT_KEYS[deepOutput.decisionGates.overall])}
              </span>
              {displayDeepChapter ? (
                <span className="text-xs font-normal text-muted-foreground" data-testid="main-control-deep-chapter">
                  {t("mainControl.deepChapterChapterLabel", { chapter: displayDeepChapter })}
                </span>
              ) : null}
            </h3>
            <div className="flex flex-wrap items-center gap-1.5">
              {deepSavedDraftId ? (
                <button
                  type="button"
                  data-testid="main-control-deep-goto-drafts"
                  onClick={() => setTab("drafts")}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-primary bg-primary px-2 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                >
                  <ArrowRight className="h-3 w-3" aria-hidden="true" />
                  {t("mainControl.deepChapterGotoDrafts")}
                </button>
              ) : null}
              <button
                type="button"
                disabled={deepSavingDraft || !projectPath || deepSavedDraftId !== null}
                data-testid="main-control-deep-save-draft"
                onClick={() => void handleSaveDeepOutputToDrafts()}
                className={cn(
                  "inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium disabled:opacity-40",
                  deepSavedDraftId !== null
                    ? "border-border bg-muted text-muted-foreground"
                    : "border-primary bg-primary text-primary-foreground hover:bg-primary/90",
                )}
              >
                {deepSavingDraft ? (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                ) : deepSavedDraftId !== null ? (
                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <Save className="h-3 w-3" aria-hidden="true" />
                )}
                {deepSavingDraft
                  ? t("mainControl.deepChapterSavingDraft")
                  : deepSavedDraftId !== null
                    ? t("mainControl.deepChapterAlreadySaved")
                    : deepAutoSaveError !== null
                      ? t("mainControl.deepChapterRetrySaveToDrafts")
                      : t("mainControl.deepChapterSaveToDrafts")}
              </button>
              <button
                type="button"
                data-testid="main-control-deep-copy"
                onClick={() => void handleCopyDeepOutput()}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-foreground hover:bg-accent"
              >
                <Copy className="h-3 w-3" aria-hidden="true" />
                {t("mainControl.deepChapterCopyFull")}
              </button>
              <button
                type="button"
                aria-expanded={deepGatesOpen}
                aria-controls="main-control-deep-gates-panel"
                data-testid="main-control-deep-gates-toggle"
                onClick={() => setDeepGatesOpen((open) => !open)}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-foreground hover:bg-accent"
              >
                {deepGatesOpen
                  ? t("mainControl.deepChapterHideGateDetails")
                  : t("mainControl.deepChapterViewGateDetails")}
              </button>
            </div>
          </div>
          <DeepOutputSaveStatusBanners
            deepSavedDraftId={deepSavedDraftId}
            deepAutoSaveError={deepAutoSaveError}
            deepSaveNote={deepSaveNote}
            deepCopyNote={deepCopyNote}
            t={t}
          />
          {deepOutput.partial ? (
            <p className="text-xs text-warning-foreground" data-testid="main-control-deep-partial">
              {t("mainControl.deepChapterPartial", { reason: deepOutput.partialReason ?? "" })}
            </p>
          ) : null}
          {deepOutput.manualReviewRequired ? (
            <p className="text-xs text-warning-foreground" data-testid="main-control-deep-manual-review">
              {t("mainControl.deepChapterManualReview")}
            </p>
          ) : null}
          {deepGatesOpen ? <DeepGateDetailsPanel decisionGates={deepOutput.decisionGates} t={t} /> : null}
          <WikiReader body={deepOutput.finalContent} />
          <p className="mt-1 text-xs text-muted-foreground" data-testid="main-control-deep-output-hint">
            {deepSavedDraftId
              ? t("mainControl.deepChapterAutoSavedHint", { id: deepSavedDraftId })
              : t("mainControl.deepChapterOutputHint")}
          </p>
        </div>
      ) : null
  )
}

function DeepOutputSaveStatusBanners({
  deepSavedDraftId,
  deepAutoSaveError,
  deepSaveNote,
  deepCopyNote,
  t,
}: {
  deepSavedDraftId: string | null
  deepAutoSaveError: string | null
  deepSaveNote: { text: string; isError: boolean } | null
  deepCopyNote: string | null
  t: TFunction
}) {
  return (
    <>
      {deepSavedDraftId ? (
        <p
          role="status"
          data-testid="main-control-deep-save-status"
          className="mb-1 text-xs text-success-foreground"
        >
          {t("mainControl.deepChapterAutoSavedToDrafts", { id: deepSavedDraftId })}
        </p>
      ) : deepAutoSaveError ? (
        <p
          role="alert"
          data-testid="main-control-deep-save-status"
          className="mb-1 text-xs text-destructive"
        >
          {deepAutoSaveError}
        </p>
      ) : deepSaveNote ? (
        <p
          role={deepSaveNote.isError ? "alert" : "status"}
          data-testid="main-control-deep-save-status"
          className={cn(
            "mb-1 text-xs",
            deepSaveNote.isError ? "text-destructive" : "text-success-foreground",
          )}
        >
          {deepSaveNote.text}
        </p>
      ) : null}
      {deepCopyNote ? (
        <p role="status" data-testid="main-control-deep-copy-status" className="mb-1 text-xs text-muted-foreground">
          {deepCopyNote}
        </p>
      ) : null}
    </>
  )
}
