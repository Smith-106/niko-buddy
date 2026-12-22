import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { useWikiStore } from "@/stores/wiki-store"
import {
  countVectorChunks,
  dropLegacyVectorTable,
  legacyVectorRowCount,
  listExpectedVectorPageIds,
  triggerIdleCompaction,
  vectorReconcilePages,
} from "@/lib/embedding"
import { toErrorMessage } from "@/lib/utils"
import { requestConfirm } from "@/lib/confirm-dialog"

const K = "settings.sections.maintenance.vectorHealth"

export function VectorHealthCard() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const [chunks, setChunks] = useState<number | null>(null)
  const [legacy, setLegacy] = useState<number | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (!project) return
    try {
      const [c, l] = await Promise.all([
        countVectorChunks(project.path),
        legacyVectorRowCount(project.path),
      ])
      setChunks(c)
      setLegacy(l)
    } catch {
      setChunks(null)
      setLegacy(null)
    }
  }, [project])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const run = useCallback(
    async (kind: "reconcile" | "compaction" | "drop") => {
      const activeProject = project!
      // 删除 legacy 表不可恢复：沿用数据管理页的二次确认（两次 confirm 都通过才执行）
      if (kind === "drop") {
        const first = await requestConfirm(
          t("settings.sections.dataManagement.vectorCleanConfirm"),
        )
        if (!first) return
        const second = await requestConfirm(
          t("settings.sections.dataManagement.vectorCleanConfirm2"),
        )
        if (!second) return
      }
      setBusy(kind)
      setNote(null)
      try {
        if (kind === "compaction") {
          const r = await triggerIdleCompaction(activeProject.path)
          setNote(
            r
              ? t(`${K}.compactionDoneCount`, { count: r.chunks_compacted })
              : t(`${K}.compactionDone`),
          )
        } else if (kind === "drop") {
          await dropLegacyVectorTable(activeProject.path)
          setNote(t(`${K}.dropDone`))
        } else {
          const expectedPageIds = await listExpectedVectorPageIds(activeProject.path)
          const report = await vectorReconcilePages(activeProject.path, expectedPageIds, { pruneStale: true })
          const deletedCount = report.deleted_pages?.length ?? 0
          const missingCount = report.missing_pages?.length ?? 0
          setNote(
            report?.skipped === true
              ? t(`${K}.reconcileSkipped`)
              : deletedCount > 0 || missingCount > 0
                ? t(`${K}.reconcileDoneStats`, {
                    deleted: deletedCount,
                    missing: missingCount,
                  })
                : t(`${K}.reconcileDone`),
          )
        }
        await refresh()
      } catch (err) {
        setNote(toErrorMessage(err))
      } finally {
        setBusy(null)
      }
    },
    [project, refresh, t],
  )

  return (
    <div className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-4" data-testid="vector-health-card">
      <h3 className="text-sm font-semibold">{t(`${K}.title`)}</h3>
      <p className="text-xs text-muted-foreground">
        {t(`${K}.summary`, {
          chunks: chunks ?? "—",
          legacy: legacy ?? "—",
        })}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={!project || busy !== null} onClick={() => void run("compaction")}>
          {busy === "compaction"
            ? t(`${K}.compacting`)
            : t(`${K}.compact`)}
        </Button>
        <Button size="sm" variant="outline" disabled={!project || busy !== null} onClick={() => void run("reconcile")}>
          {busy === "reconcile"
            ? t(`${K}.reconciling`)
            : t(`${K}.reconcile`)}
        </Button>
        <Button
          size="sm"
          variant="destructive"
          disabled={!project || busy !== null || legacy === null || legacy === 0}
          onClick={() => void run("drop")}
          data-testid="vector-health-drop-legacy"
        >
          {busy === "drop"
            ? t(`${K}.dropping`)
            : t(`${K}.drop`)}
        </Button>
        <Button size="sm" variant="ghost" disabled={!project || busy !== null} onClick={() => void refresh()}>
          {t(`${K}.refresh`)}
        </Button>
      </div>
      {note ? <p role="status" className="text-xs text-muted-foreground">{note}</p> : null}
    </div>
  )
}
