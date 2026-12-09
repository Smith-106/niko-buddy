import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { MonacoDiffEditor } from "./monaco-diff-editor"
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

  const hitsCount = detectResult?.hits?.length ?? 0
  const slopPenalty = detectResult?.slopPenalty ?? 0
  const slopClass = detectResult?.slopClass ?? "clean"
  const slopClassKey = DE_AI_SLOP_CLASS_KEYS[slopClass]

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader>
          <div className="flex items-center justify-between gap-4">
            <DialogTitle>{t("novel.deai.preview")}</DialogTitle>
            <div
              className="flex items-center gap-1 rounded-lg bg-muted p-1 text-xs"
              role="tablist"
              aria-label={t("novel.deai.mode")}
            >
              <button
                type="button"
                role="tab"
                aria-selected={currentMode === "detect"}
                data-testid="de-ai-mode-detect"
                disabled={processing}
                className={cn(
                  "rounded-md px-3 py-1 font-medium transition-colors",
                  currentMode === "detect"
                    ? "bg-background text-foreground elevation-1"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => onModeChange?.("detect")}
              >
                {t("novel.deai.modeDetect")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={currentMode === "rewrite"}
                data-testid="de-ai-mode-rewrite"
                disabled={processing}
                className={cn(
                  "rounded-md px-3 py-1 font-medium transition-colors",
                  currentMode === "rewrite"
                    ? "bg-background text-foreground elevation-1"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => onModeChange?.("rewrite")}
              >
                {t("novel.deai.modeRewrite")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={currentMode === "edit"}
                data-testid="de-ai-mode-edit"
                disabled={processing}
                className={cn(
                  "rounded-md px-3 py-1 font-medium transition-colors",
                  currentMode === "edit"
                    ? "bg-background text-foreground elevation-1"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => onModeChange?.("edit")}
              >
                {t("novel.deai.modeEdit")}
              </button>
            </div>
          </div>
        </DialogHeader>

        {processing ? (
          <div className="flex h-96 flex-col items-center justify-center gap-2 text-muted-foreground">
            <div className="text-sm font-medium">{t("novel.deai.processing")}</div>
          </div>
        ) : currentMode === "detect" ? (
          <div className="flex flex-col gap-3 py-1">
            <div className="flex items-center justify-between rounded-lg border bg-muted/30 px-3 py-2 text-xs">
              <span className="font-medium">
                {hitsCount > 0
                  ? t("novel.deai.findingsSummary", { count: hitsCount, penalty: slopPenalty.toFixed(1) })
                  : t("novel.deai.noFindings")}
              </span>
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase",
                  slopClass === "clean" && "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300",
                  slopClass === "warn" && "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300",
                  slopClass === "block" && "bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300",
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
                          <span className="font-medium text-rose-600 dark:text-rose-400">「{hit.term}」</span>
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {categoryKey ? t(categoryKey) : hit.category}
                          </span>
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {hit.tier === "slop"
                              ? t(DE_AI_TIER_MECHANICAL_KEY)
                              : t(DE_AI_TIER_LABEL_KEY, { tier: hit.tier })}
                          </span>
                        </div>
                        <span className="text-muted-foreground text-[11px]">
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
        ) : (
          <div className="flex flex-col gap-2">
            {currentMode === "edit" && (editResult || hasParseError) && (
              <div
                data-testid="de-ai-edit-status"
                className={cn(
                  "flex items-center justify-between rounded-lg border px-3 py-2 text-xs",
                  hasFailed || hasParseError
                    ? "border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
                    : "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300",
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
            <MonacoDiffEditor
              original={sourceContent}
              modified={candidateContent}
              height={currentMode === "edit" && (editResult || hasParseError) ? 440 : 480}
            />
          </div>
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
