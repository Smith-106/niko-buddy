// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { lazy, Suspense } from "react"
import { useTranslation } from "react-i18next"
import { ProseDiffViewer } from "@/components/ui/prose-diff-viewer"
import type { ReviewRewriteEdit } from "@/lib/review-rewrite-plan"
import type { NovelReviewResult } from "@/lib/novel/review"
import { cn } from "@/lib/utils"
import type { FindingCompareMode } from "./use-finding-rewrite-controller"

const LazyMonacoDiffEditor = lazy(() =>
  import("@/components/novel/monaco-diff-editor").then((m) => ({
    default: m.MonacoDiffEditor,
  })),
)

export interface FindingCompareBodyProps {
  loading: boolean
  errorMsg: string | null
  edits: readonly ReviewRewriteEdit[]
  modifiedText: string
  compareMode: FindingCompareMode
  gateErrors: readonly NovelReviewResult[] | null
  onCompareModeChange: (mode: FindingCompareMode) => void
  onModifiedChange: (next: string) => void
}

export function FindingCompareBody({
  loading,
  errorMsg,
  edits,
  modifiedText,
  compareMode,
  gateErrors,
  onCompareModeChange,
  onModifiedChange,
}: FindingCompareBodyProps) {
  const { t } = useTranslation()
  const originalText = edits[0]?.originalText ?? ""

  return (
    <>
      {loading ? (
        <div className="py-10 text-center text-sm text-muted-foreground">
          {t("review.rewriteGenerating")}
        </div>
      ) : errorMsg ? (
        <div className="py-10 text-center text-sm text-destructive">
          {errorMsg}
        </div>
      ) : edits.length === 0 ? (
        <div className="py-10 text-center text-sm text-muted-foreground">
          {t("review.rewriteNoSuggestions")}
        </div>
      ) : (
        <div className="flex min-h-0 flex-col gap-2">
          <div className="flex items-center justify-end">
            <div className="inline-flex rounded-md border border-border/70 bg-card p-0.5 text-xs">
              <button
                type="button"
                data-testid="finding-diff-mode-prose"
                aria-pressed={compareMode === "prose"}
                onClick={() => onCompareModeChange("prose")}
                className={cn(
                  "rounded px-2.5 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  compareMode === "prose"
                    ? "bg-accent font-semibold text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("proseDiff.modeProseDiff")}
              </button>
              <button
                type="button"
                data-testid="finding-diff-mode-monaco"
                aria-pressed={compareMode === "monaco"}
                onClick={() => onCompareModeChange("monaco")}
                className={cn(
                  "rounded px-2.5 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  compareMode === "monaco"
                    ? "bg-accent font-semibold text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("proseDiff.modeMonacoEdit")}
              </button>
            </div>
          </div>

          {compareMode === "prose" ? (
            <ProseDiffViewer
              original={originalText}
              modified={modifiedText}
              className="max-h-[480px]"
            />
          ) : (
            <Suspense
              fallback={
                <div
                  data-testid="finding-diff-monaco-loading"
                  className="flex h-[480px] items-center justify-center rounded-md border border-border/70 bg-muted/20 text-sm text-muted-foreground"
                >
                  {t("common.loading")}
                </div>
              }
            >
              <LazyMonacoDiffEditor
                original={originalText}
                modified={modifiedText}
                height={480}
                onModifiedChange={onModifiedChange}
              />
            </Suspense>
          )}
        </div>
      )}

      {gateErrors && gateErrors.length > 0 && (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
        >
          <div className="mb-2 font-semibold text-destructive">
            {t("review.rewriteGateBlockedTitle", { count: gateErrors.length })}
          </div>
          <ul className="list-disc space-y-1 pl-4 text-destructive">
            {gateErrors.map((err, i) => (
              <li key={`gate-${err.message.slice(0, 32)}-${i}`}>{err.message}</li>
            ))}
          </ul>
          <div className="mt-2 text-muted-foreground">
            {t("review.rewriteGateBlockedHint")}
          </div>
        </div>
      )}
    </>
  )
}
