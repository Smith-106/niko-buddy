// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { FileStack, Check, AlertCircle, Loader2 } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { useWikiStore } from "@/stores/wiki-store"
import { listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { parseOutlineToChapters, unpackOutlineToChapterFiles } from "@/lib/novel/chapter"
import type { UnpackOutlineResult } from "@/lib/novel/chapter"
import { toErrorMessage } from "@/lib/utils"

interface UnpackOutlineDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  outlineContent: string
  onSuccess?: (result: UnpackOutlineResult) => void
}

export function UnpackOutlineDialog({
  open,
  onOpenChange,
  outlineContent,
  onSuccess,
}: UnpackOutlineDialogProps) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const setFileTree = useWikiStore((s) => s.setFileTree)

  const [overwriteExisting, setOverwriteExisting] = useState(false)
  const [isUnpacking, setIsUnpacking] = useState(false)

  const chapters = useMemo(() => parseOutlineToChapters(outlineContent), [outlineContent])

  async function handleConfirm() {
    if (!project || chapters.length === 0) return
    setIsUnpacking(true)
    try {
      const result = await unpackOutlineToChapterFiles({ projectPath: project.path, outlineContent, overwriteExisting })
      // 刷新项目文件树，确保左侧章节树即时显示
      try {
        setFileTree(await listDirectory(normalizePath(project.path)))
      } catch (e) {
        console.warn("Failed to refresh file tree:", e)
      }
      toast.success(
        result.skippedCount > 0
          ? t("components.novelE.unpackOutlineDialog.toastSuccessWithSkipped", { created: result.createdCount, skipped: result.skippedCount })
          : t("components.novelE.unpackOutlineDialog.toastSuccess", { created: result.createdCount }),
      )
      onSuccess?.(result)
      onOpenChange(false)
    } catch (err) {
      toast.error(t("components.novelE.unpackOutlineDialog.toastError", { error: toErrorMessage(err) }))
    } finally {
      setIsUnpacking(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl max-h-[85vh] flex flex-col p-6">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <FileStack className="h-5 w-5 text-primary" />
            <DialogTitle>{t("components.novelE.unpackOutlineDialog.title")}</DialogTitle>
          </div>
          <DialogDescription>
            {t("components.novelE.unpackOutlineDialog.descriptionPrefix")}
            <code>wiki/chapters/</code>
            {t("components.novelE.unpackOutlineDialog.descriptionSuffix")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 min-h-0 flex flex-col gap-3 py-2">
          <div className="flex items-center justify-between text-xs text-muted-foreground px-1">
            <span>
              {t("components.novelE.unpackOutlineDialog.detectedPrefix")}
              <strong className="text-foreground">{chapters.length}</strong>
              {t("components.novelE.unpackOutlineDialog.detectedSuffix")}
            </span>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={overwriteExisting}
                onChange={(e) => setOverwriteExisting(e.target.checked)}
                className="rounded border-border text-primary focus:ring-primary"
              />
              <span>{t("components.novelE.unpackOutlineDialog.overwriteExisting")}</span>
            </label>
          </div>

          {chapters.length === 0 ? (
            <div className="flex flex-col items-center justify-center p-8 border rounded-lg bg-muted/20 text-center gap-2">
              <AlertCircle className="h-8 w-8 text-warning/80" />
              <div className="text-sm font-medium">
                {t("components.novelE.unpackOutlineDialog.emptyTitle")}
              </div>
              <p className="text-xs text-muted-foreground max-w-sm">
                {t("components.novelE.unpackOutlineDialog.emptyHintPrefix")}
                <code>{t("components.novelE.unpackOutlineDialog.emptyHintSample1")}</code>
                {t("components.novelE.unpackOutlineDialog.emptyHintComma")}
                <code>{t("components.novelE.unpackOutlineDialog.emptyHintSample2")}</code>
                {t("components.novelE.unpackOutlineDialog.emptyHintOr")}
                <code>{t("components.novelE.unpackOutlineDialog.emptyHintSample3")}</code>
                {t("components.novelE.unpackOutlineDialog.emptyHintSuffix")}
              </p>
            </div>
          ) : (
            <div className="flex-1 min-h-0 overflow-y-auto border rounded-lg divide-y bg-background/50">
              {chapters.map((ch) => (
                <div key={ch.chapterNumber} className="p-3 text-xs flex flex-col gap-1 hover:bg-muted/30">
                  <div className="flex items-center justify-between font-medium text-foreground">
                    <span>
                      {t("components.novelE.unpackOutlineDialog.chapterRowTitle", {
                        number: ch.chapterNumber,
                        title: ch.title,
                      })}
                    </span>
                    <span className="text-muted-foreground font-mono text-xs">
                      chapter-{String(ch.chapterNumber).padStart(3, "0")}.md
                    </span>
                  </div>
                  {ch.summary ? (
                    <p className="text-muted-foreground line-clamp-2 leading-relaxed">
                      {ch.summary}
                    </p>
                  ) : (
                    <span className="text-muted-foreground italic">
                      {t("components.novelE.unpackOutlineDialog.noSummary")}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <DialogFooter className="mt-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isUnpacking}>
            {t("components.novelE.unpackOutlineDialog.cancel")}
          </Button>
          <Button
            onClick={handleConfirm}
            disabled={chapters.length === 0 || isUnpacking}
            className="gap-1.5"
          >
            {isUnpacking ? (
              <Loader2 className="h-4 w-4 animate-spin shrink-0" />
            ) : (
              <Check className="h-4 w-4 shrink-0" />
            )}
            {isUnpacking
              ? t("components.novelE.unpackOutlineDialog.unpacking")
              : t("components.novelE.unpackOutlineDialog.confirmButton", { count: chapters.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
