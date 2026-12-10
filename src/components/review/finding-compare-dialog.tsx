// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import type { NovelReviewActionItem } from "@/lib/novel-review-action-items"
import type { LlmConfig } from "@/stores/wiki-store"
import { useFindingRewriteController } from "./use-finding-rewrite-controller"
import { FindingCompareBody } from "./finding-compare-body"

export interface FindingCompareDialogProps {
  open: boolean
  finding: NovelReviewActionItem
  chapterContent: string
  llmConfig: LlmConfig
  targetOriginalText?: string
  projectPath: string
  sessionId: string
  onClose: () => void
  onAccept: () => void
  onReject: () => void
}

export function FindingCompareDialog({
  open,
  finding,
  chapterContent,
  llmConfig,
  targetOriginalText,
  projectPath,
  sessionId,
  onClose,
  onAccept,
  onReject,
}: FindingCompareDialogProps) {
  const { t } = useTranslation()
  const ctrl = useFindingRewriteController({
    open,
    finding,
    chapterContent,
    llmConfig,
    targetOriginalText,
    projectPath,
    sessionId,
    onAccept,
    onReject,
  })

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !ctrl.gateChecking) onClose() }}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{t("review.compareRewrite")}</DialogTitle>
        </DialogHeader>

        <FindingCompareBody
          loading={ctrl.loading}
          errorMsg={ctrl.errorMsg}
          edits={ctrl.edits}
          modifiedText={ctrl.modifiedText}
          compareMode={ctrl.compareMode}
          gateErrors={ctrl.gateErrors}
          onCompareModeChange={ctrl.setCompareMode}
          onModifiedChange={ctrl.setModifiedText}
        />

        <DialogFooter>
          <Button variant="outline" disabled={ctrl.gateChecking} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="outline" disabled={ctrl.gateChecking} onClick={ctrl.handleReject}>
            {t("review.rewriteReject")}
          </Button>
          <Button
            disabled={ctrl.loading || ctrl.edits.length === 0 || ctrl.gateChecking || Boolean(ctrl.errorMsg)}
            onClick={ctrl.handleAccept}
          >
            {ctrl.gateChecking ? t("review.rewriteGateChecking") : t("review.rewriteAccept")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
