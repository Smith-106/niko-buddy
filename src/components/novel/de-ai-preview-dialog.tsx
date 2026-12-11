import { lazy, Suspense } from "react"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { useStudioTabs, type StudioTabPanelProps } from "@/components/ui/studio-tabs"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { cn } from "@/lib/utils"
import type { DeAiMode, DeAiDetectResult, DeAiSpanApplyResult, DeAiEditError } from "@/lib/novel/de-ai-adapter"
import { DEFAULT_DE_AI_MODE } from "@/lib/novel/de-ai-adapter"
import {
  DE_AI_HIT_CATEGORY_KEYS,
  DE_AI_HIT_SUGGESTION_KEYS,
  DE_AI_SLOP_CLASS_KEYS,
  DE_AI_TIER_LABEL_KEY,
  DE_AI_TIER_MECHANICAL_KEY,
} from "./de-ai-hit-labels"

const LazyMonacoDiffEditor = lazy(() =>
  import("./monaco-diff-editor").then((m) => ({
    default: m.MonacoDiffEditor,
  })),
)

const DE_AI_MODES: readonly DeAiMode[] = ["detect", "rewrite", "edit"]
const DE_AI_MODE_TABS: ReadonlyArray<{ id: DeAiMode; labelKey: string }> = [
  { id: "detect", labelKey: "novel.deai.modeDetect" },
  { id: "rewrite", labelKey: "novel.deai.modeRewrite" },
  { id: "edit", labelKey: "novel.deai.modeEdit" },
]

export interface DeAiPreviewDialogProps {
  open: boolean
  sourceContent: string
  candidateContent: string
  mode?: DeAiMode
  detectResult?: DeAiDetectResult | null
  editResult?: DeAiSpanApplyResult | null
  /** edit 模式失败态（RV-002）：模型输出不可解析 → 错误条 + 禁用写回 */
  editError?: DeAiEditError | null
  processing?: boolean
  onModeChange?: (mode: DeAiMode) => void
  onApply: () => void
  onSaveDraft: () => void
  onClose: () => void
}

function DeAiStructuralSignalsPanel({ detectResult, t }: { detectResult?: DeAiDetectResult | null; t: TFunction }) {
  const tierAudit = detectResult?.tierAudit
  const repeatedOpenings = detectResult?.repeatedOpenings ?? []
  const distanceRepetitions = detectResult?.distanceRepetitions ?? []
  if (!tierAudit && repeatedOpenings.length === 0 && distanceRepetitions.length === 0) {
    return null
  }
  return (
    <div data-testid="de-ai-structural-signals" className="flex flex-col gap-1.5 rounded-md border bg-muted/20 px-3 py-2 text-xs">
      {tierAudit && (
        <div className="text-muted-foreground" data-testid="de-ai-tier-audit">
          {t("novel.deai.tierAuditSummary", {
            score1a: tierAudit.tier1a.subscore,
            hits1a: tierAudit.tier1a.hitCount,
            score1b: tierAudit.tier1b.subscore,
            hits1b: tierAudit.tier1b.hitCount,
            verbosity: (tierAudit.tier1b.verbosityRatio * 100).toFixed(0),
            defaultValue: tierAudit.summary,
          })}
        </div>
      )}
      {repeatedOpenings.length > 0 && (
        <div className="flex flex-col gap-0.5" data-testid="de-ai-repeated-openings">
          <div className="font-semibold text-muted-foreground">
            {t("novel.deai.repeatedOpeningsTitle", { defaultValue: "同章段首重复" })}
          </div>
          {repeatedOpenings.map((item) => (
            <div key={item.opening} className="text-muted-foreground">
              {t("novel.deai.repeatedOpeningItem", {
                opening: item.opening,
                count: item.count,
                paragraphs: item.paragraphs.join("、"),
                defaultValue: `「${item.opening}」×${item.count}（第 ${item.paragraphs.join("、")} 段）`,
              })}
            </div>
          ))}
        </div>
      )}
      {distanceRepetitions.length > 0 && (
        <div className="flex flex-col gap-0.5" data-testid="de-ai-distance-repetitions">
          <div className="font-semibold text-muted-foreground">
            {t("novel.deai.distanceRepetitionsTitle", { defaultValue: "跨段远距句式重复" })}
          </div>
          {distanceRepetitions.map((item) => (
            <div key={item.phrase} className="text-muted-foreground">
              {t("novel.deai.distanceRepetitionItem", {
                phrase: item.phrase,
                count: item.count,
                gap: item.maxParaGap,
                defaultValue: `「${item.phrase}」×${item.count}（跨 ${item.maxParaGap} 段）`,
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function DeAiDetectPanel({
  detectResult,
  sourceContent,
  t,
  panelProps,
}: {
  detectResult?: DeAiDetectResult | null
  sourceContent: string
  t: TFunction
  panelProps: StudioTabPanelProps
}) {
  const hitsCount = detectResult?.hits?.length ?? 0
  const slopPenalty = detectResult?.slopPenalty ?? 0
  const slopClass = detectResult?.slopClass ?? "clean"
  const slopClassKey = DE_AI_SLOP_CLASS_KEYS[slopClass]

  return (
    <div {...panelProps} className="flex flex-col gap-3 py-1">
      <div className="flex items-center justify-between rounded-lg border bg-muted/30 px-3 py-2 text-xs">
        <span className="font-medium">
          {hitsCount > 0
            ? t("novel.deai.findingsSummary", { count: hitsCount, penalty: slopPenalty.toFixed(1) })
            : t("novel.deai.noFindings")}
        </span>
        <span
          className={cn(
            "rounded-full px-2 py-0.5 text-xs font-semibold",
            slopClass === "clean" && "border border-success/30 bg-success/10 text-success-foreground",
            slopClass === "warn" && "border border-warning/35 bg-warning/10 text-warning-foreground",
            slopClass === "block" && "border border-destructive/35 bg-destructive/10 text-destructive",
          )}
        >
          {slopClassKey ? t(slopClassKey) : slopClass}
        </span>
      </div>
      <DeAiStructuralSignalsPanel detectResult={detectResult} t={t} />
      {hitsCount > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="text-xs font-semibold text-muted-foreground">
            {t("novel.deai.detectHitsTitle")} ({hitsCount})
          </div>
          <div className="max-h-36 overflow-y-auto rounded-md border divide-y text-xs">
            {detectResult!.hits.map((hit) => {
              const categoryKey = DE_AI_HIT_CATEGORY_KEYS[hit.category]
              const suggestionKey = DE_AI_HIT_SUGGESTION_KEYS[hit.suggestion]
              return (
                <div key={hit.id} className="flex items-center justify-between px-2.5 py-1.5">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-destructive">「{hit.term}」</span>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                      {categoryKey ? t(categoryKey) : hit.category}
                    </span>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                      {hit.tier === "slop"
                        ? t(DE_AI_TIER_MECHANICAL_KEY)
                        : t(DE_AI_TIER_LABEL_KEY, { tier: hit.tier })}
                    </span>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {suggestionKey ? t(suggestionKey) : hit.suggestion}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <div className="text-xs font-semibold text-muted-foreground">
          {t("novel.deai.detectMarkedPreview")}
        </div>
        <div
          data-testid="de-ai-marked-preview"
          className="h-64 overflow-y-auto whitespace-pre-wrap rounded-md border bg-muted/40 p-3 text-xs font-mono leading-relaxed select-text"
        >
          {detectResult?.markedText || sourceContent}
        </div>
      </div>
    </div>
  )
}

function DeAiDiffPanel({
  open,
  currentMode,
  sourceContent,
  candidateContent,
  editResult,
  hasParseError,
  hasFailed,
  failedCount,
  appliedCount,
  t,
  panelProps,
}: {
  open: boolean
  currentMode: DeAiMode
  sourceContent: string
  candidateContent: string
  editResult?: DeAiSpanApplyResult | null
  hasParseError: boolean
  hasFailed: boolean
  failedCount: number
  appliedCount: number
  t: TFunction
  panelProps: StudioTabPanelProps
}) {
  return (
    <div {...panelProps} className="flex flex-col gap-2">
      {currentMode === "edit" && (editResult || hasParseError) && (
        <div
          data-testid="de-ai-edit-status"
          className={cn(
            "flex items-center justify-between rounded-lg border px-3 py-2 text-xs",
            hasFailed || hasParseError
              ? "border-destructive/35 bg-destructive/10 text-destructive"
              : "border-success/35 bg-success/10 text-success-foreground",
          )}
        >
          <span className="font-medium">
            {hasParseError
              ? t("novel.deai.editParseError")
              : hasFailed
                ? t("novel.deai.editConflictNotice", { failed: failedCount })
                : appliedCount > 0
                  ? t("novel.deai.editsSummary", { applied: appliedCount, failed: 0 })
                  : t("novel.deai.editNoChanges")}
          </span>
        </div>
      )}
      {open ? (
        <Suspense
          fallback={
            <div
              data-testid="de-ai-monaco-loading"
              className="flex h-[480px] items-center justify-center rounded-md border border-border/70 bg-muted/20 text-sm text-muted-foreground"
            >
              {t("common.loading")}
            </div>
          }
        >
          <LazyMonacoDiffEditor
            original={sourceContent}
            modified={candidateContent}
            height={currentMode === "edit" && (editResult || hasParseError) ? 440 : 480}
          />
        </Suspense>
      ) : null}
    </div>
  )
}

export function DeAiPreviewDialog({
  open,
  sourceContent,
  candidateContent,
  mode,
  detectResult,
  editResult,
  editError,
  processing = false,
  onModeChange,
  onApply,
  onSaveDraft,
  onClose,
}: DeAiPreviewDialogProps) {
  const { t } = useTranslation()
  const currentMode = mode ?? DEFAULT_DE_AI_MODE
  const modeTabs = useStudioTabs<DeAiMode>({
    ids: DE_AI_MODES,
    activeId: currentMode,
    onSelect: (nextMode) => {
      if (!processing) onModeChange?.(nextMode)
    },
    panelMounted: open,
  })

  const hasFailed = Boolean(editResult && !editResult.ok)
  const failedCount = editResult && !editResult.ok ? editResult.failed.length : 0
  const appliedCount = editResult && editResult.ok ? editResult.applied.length : 0
  const hasParseError = editError === "unparseable"
  // RV-002: 「无可应用修改」= 没有解析失败、没有锚点冲突，但 0 处实际应用
  const nothingToApply = !hasParseError && !hasFailed && appliedCount === 0
  // RV-001/RV-002: 处理中 / 无候选正文 / edit 侧任何失败态 → 禁止替换正文与另存草稿
  const writeBlocked =
    processing ||
    candidateContent.trim().length === 0 ||
    (currentMode === "edit" && (hasFailed || hasParseError || nothingToApply))

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader>
          <div className="flex items-center justify-between gap-4">
            <DialogTitle>{t("novel.deai.preview")}</DialogTitle>
            <div
              {...modeTabs.getTabListProps(t("novel.deai.mode"))}
              className="flex items-center gap-1 rounded-lg bg-muted p-1 text-xs"
            >
              {DE_AI_MODE_TABS.map((tab) => (
                <button
                  key={tab.id}
                  {...modeTabs.getTabProps(tab.id)}
                  data-testid={`de-ai-mode-${tab.id}`}
                  disabled={processing}
                  className={cn(
                    "rounded-md px-3 py-1 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    currentMode === tab.id
                      ? "bg-background text-foreground elevation-1"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t(tab.labelKey)}
                </button>
              ))}
            </div>
          </div>
        </DialogHeader>

        {processing ? (
          <div
            {...modeTabs.getTabPanelProps(currentMode)}
            className="flex h-96 flex-col items-center justify-center gap-2 text-muted-foreground"
          >
            <div className="text-sm font-medium">{t("novel.deai.processing")}</div>
          </div>
        ) : currentMode === "detect" ? (
          <DeAiDetectPanel
            detectResult={detectResult}
            sourceContent={sourceContent}
            t={t}
            panelProps={modeTabs.getTabPanelProps("detect")}
          />
        ) : (
          <DeAiDiffPanel
            open={open}
            currentMode={currentMode}
            sourceContent={sourceContent}
            candidateContent={candidateContent}
            editResult={editResult}
            hasParseError={hasParseError}
            hasFailed={hasFailed}
            failedCount={failedCount}
            appliedCount={appliedCount}
            t={t}
            panelProps={modeTabs.getTabPanelProps(currentMode)}
          />
        )}

        {currentMode === "detect" ? (
          <DialogFooter className="flex items-center justify-between sm:justify-between">
            <span className="text-xs text-muted-foreground" data-testid="de-ai-detect-notice">
              {t("novel.deai.detectNoWriteNotice")}
            </span>
            <Button variant="outline" onClick={onClose} data-testid="de-ai-close">
              {t("common.close", "关闭")}
            </Button>
          </DialogFooter>
        ) : (
          <DialogFooter>
            <Button variant="outline" onClick={onClose} data-testid="de-ai-cancel">
              {t("common.cancel", "取消")}
            </Button>
            <Button
              variant="outline"
              disabled={writeBlocked}
              onClick={onSaveDraft}
              data-testid="de-ai-save-draft"
            >
              {t("novel.deai.saveDraft")}
            </Button>
            <Button disabled={writeBlocked} onClick={onApply} data-testid="de-ai-apply">
              {t("novel.deai.replaceBody")}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
