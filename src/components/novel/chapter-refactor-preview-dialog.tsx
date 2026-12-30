// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, Check, Copy, Download, Eye, FileJson, Loader2, RefreshCw, ShieldAlert } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  formatRefactorImpactSummary,
  loadProjectRefactorScanInput,
  planChapterRefactor,
  scanChapterReferenceImpacts,
  type ChapterRefactorOperation,
  type ChapterRefactorPlan,
  type ChapterRefactorScanInput,
  type ChapterReferenceMatch,
  type ChapterRemapEntry,
  type StoreImpactItem,
} from "@/lib/novel/chapter"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"

export interface ChapterRefactorPreviewDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectPath: string
  /** 可选预注入扫描上下文（省略时打开弹窗自动只读扫描 projectPath） */
  initialScanInput?: ChapterRefactorScanInput
  /** 点击导出只读 JSON 计划时的可选回调 */
  onExportPlanJson?: (jsonText: string, plan: ChapterRefactorPlan) => void
  /** 点击复制影响清单摘要时的可选回调 */
  onCopySummary?: (summaryText: string, plan: ChapterRefactorPlan) => void
}

type RefactorMode = ChapterRefactorOperation["kind"]

const REFACTOR_MODES: ReadonlyArray<{ readonly kind: RefactorMode; readonly defaultLabel: string }> = [
  { kind: "insert", defaultLabel: "插章" },
  { kind: "split", defaultLabel: "拆章" },
  { kind: "merge", defaultLabel: "并章" },
  { kind: "renumber", defaultLabel: "重编号" },
]

function parsePositiveIntInput(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

function parseChapterListInput(raw: string): number[] {
  const parts = raw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)
  const nums: number[] = []
  for (const part of parts) {
    const parsed = Number.parseInt(part, 10)
    if (Number.isInteger(parsed) && parsed > 0) nums.push(parsed)
  }
  return nums
}

function parseExplicitMappingInput(raw: string): Record<number, number> | undefined {
  const pairs = raw.split(/[,，;\s]+/).map((s) => s.trim()).filter(Boolean)
  if (pairs.length === 0) return undefined
  const mapping: Record<number, number> = {}
  for (const pair of pairs) {
    const sep = pair.includes("->") ? "->" : ":"
    const [left, right] = pair.split(sep).map((s) => s.trim())
    const fromCh = Number.parseInt(left ?? "", 10)
    const toCh = Number.parseInt(right ?? "", 10)
    if (Number.isInteger(fromCh) && fromCh > 0 && Number.isInteger(toCh) && toCh > 0) {
      mapping[fromCh] = toCh
    }
  }
  return Object.keys(mapping).length > 0 ? mapping : undefined
}

function triggerBrowserJsonDownload(jsonText: string, fileName: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return
  }
  const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = fileName
  link.click()
  URL.revokeObjectURL(url)
}

function ModeSelectorBar({
  mode,
  onModeChange,
}: {
  mode: RefactorMode
  onModeChange: (next: RefactorMode) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label={t("novel.chapterRefactor.modeLabel", { defaultValue: "重构模式" })}>
      {REFACTOR_MODES.map((item) => {
        const active = mode === item.kind
        return (
          <Button
            key={item.kind}
            type="button"
            role="tab"
            aria-selected={active}
            size="sm"
            variant={active ? "default" : "outline"}
            data-testid={`chapter-refactor-mode-${item.kind}`}
            onClick={() => onModeChange(item.kind)}
          >
            {t(`novel.chapterRefactor.mode.${item.kind}`, { defaultValue: item.defaultLabel })}
          </Button>
        )
      })}
    </div>
  )
}

function OperationParamsPanel({
  mode,
  atChapter,
  insertCount,
  splitTarget,
  splitParts,
  mergeSources,
  mergeTarget,
  renumberStart,
  explicitMappingText,
  onAtChapterChange,
  onInsertCountChange,
  onSplitTargetChange,
  onSplitPartsChange,
  onMergeSourcesChange,
  onMergeTargetChange,
  onRenumberStartChange,
  onExplicitMappingChange,
}: {
  mode: RefactorMode
  atChapter: string
  insertCount: string
  splitTarget: string
  splitParts: string
  mergeSources: string
  mergeTarget: string
  renumberStart: string
  explicitMappingText: string
  onAtChapterChange: (v: string) => void
  onInsertCountChange: (v: string) => void
  onSplitTargetChange: (v: string) => void
  onSplitPartsChange: (v: string) => void
  onMergeSourcesChange: (v: string) => void
  onMergeTargetChange: (v: string) => void
  onRenumberStartChange: (v: string) => void
  onExplicitMappingChange: (v: string) => void
}) {
  const { t } = useTranslation()
  if (mode === "insert") {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="cr-insert-at">{t("novel.chapterRefactor.insertAt", { defaultValue: "插入位置（第 N 章前）" })}</Label>
          <Input id="cr-insert-at" data-testid="chapter-refactor-insert-at" type="number" min={1} value={atChapter} onChange={(e) => onAtChapterChange(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="cr-insert-count">{t("novel.chapterRefactor.insertCount", { defaultValue: "新增章数" })}</Label>
          <Input id="cr-insert-count" data-testid="chapter-refactor-insert-count" type="number" min={1} value={insertCount} onChange={(e) => onInsertCountChange(e.target.value)} />
        </div>
      </div>
    )
  }
  if (mode === "split") {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="cr-split-target">{t("novel.chapterRefactor.splitTarget", { defaultValue: "待拆分目标章号" })}</Label>
          <Input id="cr-split-target" data-testid="chapter-refactor-split-target" type="number" min={1} value={splitTarget} onChange={(e) => onSplitTargetChange(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="cr-split-parts">{t("novel.chapterRefactor.splitParts", { defaultValue: "拆分为几章（>=2）" })}</Label>
          <Input id="cr-split-parts" data-testid="chapter-refactor-split-parts" type="number" min={2} value={splitParts} onChange={(e) => onSplitPartsChange(e.target.value)} />
        </div>
      </div>
    )
  }
  if (mode === "merge") {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="cr-merge-sources">{t("novel.chapterRefactor.mergeSources", { defaultValue: "待合并章号列表（逗号分隔）" })}</Label>
          <Input id="cr-merge-sources" data-testid="chapter-refactor-merge-sources" value={mergeSources} onChange={(e) => onMergeSourcesChange(e.target.value)} placeholder="2, 3" />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="cr-merge-target">{t("novel.chapterRefactor.mergeTarget", { defaultValue: "合并保留目标章号（可选）" })}</Label>
          <Input id="cr-merge-target" data-testid="chapter-refactor-merge-target" type="number" min={1} value={mergeTarget} onChange={(e) => onMergeTargetChange(e.target.value)} placeholder="默认取最小章号" />
        </div>
      </div>
    )
  }
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div className="flex flex-col gap-1">
        <Label htmlFor="cr-renumber-start">{t("novel.chapterRefactor.renumberStart", { defaultValue: "连续重编号起始章号" })}</Label>
        <Input id="cr-renumber-start" data-testid="chapter-refactor-renumber-start" type="number" min={1} value={renumberStart} onChange={(e) => onRenumberStartChange(e.target.value)} />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="cr-renumber-map">{t("novel.chapterRefactor.explicitMapping", { defaultValue: "自定义映射（可选，如 5:3, 6:4）" })}</Label>
        <Input id="cr-renumber-map" data-testid="chapter-refactor-renumber-map" value={explicitMappingText} onChange={(e) => onExplicitMappingChange(e.target.value)} placeholder="5:3, 6:4" />
      </div>
    </div>
  )
}

function ImpactMetricsGrid({ plan }: { plan: ChapterRefactorPlan }) {
  const { t } = useTranslation()
  const { summary } = plan
  const metrics = [
    { id: "chapters", label: t("novel.chapterRefactor.metric.chapters", { defaultValue: "受影响章节" }), value: summary.affectedChapterFiles },
    { id: "snapshots", label: t("novel.chapterRefactor.metric.snapshots", { defaultValue: "受影响快照" }), value: summary.affectedSnapshots },
    { id: "foreshadowing", label: t("novel.chapterRefactor.metric.foreshadowing", { defaultValue: "伏笔/支线" }), value: summary.affectedForeshadowing },
    { id: "characters", label: t("novel.chapterRefactor.metric.characters", { defaultValue: "角色切片" }), value: summary.affectedCharacterSlices },
    { id: "ledgers", label: t("novel.chapterRefactor.metric.ledgers", { defaultValue: "账本/摘要/时间线" }), value: summary.affectedLedgerRecords + summary.affectedSummaryRecords + summary.affectedTimelineEntries + summary.affectedOutlineChapters },
    { id: "references", label: t("novel.chapterRefactor.metric.references", { defaultValue: "第N章引用" }), value: summary.affectedCrossReferences },
  ]
  const riskBadgeClass =
    summary.riskLevel === "high"
      ? "border-destructive/40 bg-destructive/10 text-destructive"
      : summary.riskLevel === "medium"
        ? "border-warning/40 bg-warning/10 text-warning-foreground"
        : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"

  return (
    <div className="space-y-2" data-testid="chapter-refactor-impact-summary">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">
          {t("novel.chapterRefactor.impactMatrixTitle", { defaultValue: "影响矩阵汇总" })}
          （{t("novel.chapterRefactor.changedChapters", { defaultValue: "变更章数" })}：{plan.remapTable.changedCount}）
        </span>
        <span
          data-testid="chapter-refactor-risk-badge"
          className={`rounded-full border px-2 py-0.5 text-[0.6875rem] font-medium uppercase ${riskBadgeClass}`}
        >
          {t("novel.chapterRefactor.riskPrefix", { defaultValue: "风险" })}: {summary.riskLevel}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {metrics.map((metric) => (
          <div
            key={metric.id}
            data-testid={`chapter-refactor-metric-${metric.id}`}
            className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-2"
          >
            <div className="text-[0.6875rem] text-muted-foreground">{metric.label}</div>
            <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">{metric.value}</div>
          </div>
        ))}
      </div>
    </div>
  )
}

function RemapTableSection({ entries, warnings }: { entries: readonly ChapterRemapEntry[]; warnings: readonly string[] }) {
  const { t } = useTranslation()
  return (
    <div className="space-y-2" data-testid="chapter-refactor-remap-table">
      {warnings.length > 0 ? (
        <div role="alert" data-testid="chapter-refactor-warnings" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
          <div className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t("novel.chapterRefactor.warningsTitle", { defaultValue: "规划告警" })}</span>
          </div>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="max-h-40 overflow-y-auto rounded-md border border-border/70">
        <table className="w-full text-left text-xs">
          <thead className="sticky top-0 bg-muted/80 text-[0.6875rem] text-muted-foreground">
            <tr>
              <th className="px-2.5 py-1.5">{t("novel.chapterRefactor.colOld", { defaultValue: "原章号" })}</th>
              <th className="px-2.5 py-1.5">{t("novel.chapterRefactor.colNew", { defaultValue: "新章号" })}</th>
              <th className="px-2.5 py-1.5">{t("novel.chapterRefactor.colAction", { defaultValue: "动作" })}</th>
              <th className="px-2.5 py-1.5">{t("novel.chapterRefactor.colNote", { defaultValue: "说明" })}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {entries.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-2.5 py-3 text-center text-muted-foreground">
                  {t("novel.chapterRefactor.noChapters", { defaultValue: "未检测到现有章节" })}
                </td>
              </tr>
            ) : (
              entries.map((entry, idx) => (
                <tr key={`${entry.oldChapter ?? "new"}-${entry.newChapter ?? "rm"}-${entry.action}-${idx}`} className={entry.action === "keep" ? "text-muted-foreground" : "bg-primary/5"}>
                  <td className="px-2.5 py-1 font-mono">{entry.oldChapter === null ? "—" : `第${entry.oldChapter}章`}</td>
                  <td className="px-2.5 py-1 font-mono font-medium">{entry.newChapter === null ? "—" : `第${entry.newChapter}章`}</td>
                  <td className="px-2.5 py-1 font-mono text-[0.6875rem]">{entry.action}</td>
                  <td className="px-2.5 py-1">{entry.note}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function StoreImpactsSection({ storeImpacts }: { storeImpacts: readonly StoreImpactItem[] }) {
  const { t } = useTranslation()
  const activeStores = storeImpacts.filter((item) => item.affectedRecordCount > 0)
  return (
    <div className="space-y-1.5" data-testid="chapter-refactor-store-impacts">
      <div className="text-xs font-medium text-foreground">
        {t("novel.chapterRefactor.storeImpactsTitle", { defaultValue: "4 域容器与真源受影响明细" })}
        （{activeStores.length}/{storeImpacts.length}）
      </div>
      {activeStores.length === 0 ? (
        <p className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
          {t("novel.chapterRefactor.noStoreImpacts", { defaultValue: "当前规划未命中已扫描真源中的章号记录" })}
        </p>
      ) : (
        <div className="max-h-36 space-y-1.5 overflow-y-auto pr-1">
          {activeStores.map((item) => (
            <div key={item.sourceId} className="rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono font-medium text-foreground">{item.sourceId}</span>
                <span className="text-[0.6875rem] text-muted-foreground">
                  {item.storageMode} · {item.affectedRecordCount} 条 / {item.affectedFieldCount} 字段
                </span>
              </div>
              {item.sampleHints.length > 0 ? (
                <div className="mt-1 truncate text-[0.6875rem] text-muted-foreground">
                  {item.sampleHints.join("；")}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function CrossReferencesSection({
  references,
  chaptersOnly,
  onChaptersOnlyChange,
}: {
  references: readonly ChapterReferenceMatch[]
  chaptersOnly: boolean
  onChaptersOnlyChange: (checked: boolean) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-1.5" data-testid="chapter-refactor-cross-refs">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">
          {t("novel.chapterRefactor.crossRefsTitle", { defaultValue: "正文 / 大纲「第N章」交叉引用清单" })}（{references.length}）
        </span>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[0.6875rem] text-muted-foreground">
          <input
            type="checkbox"
            data-testid="chapter-refactor-refs-chapters-only"
            checked={chaptersOnly}
            onChange={(e) => onChaptersOnlyChange(e.target.checked)}
          />
          <span>{t("novel.chapterRefactor.refsChaptersOnly", { defaultValue: "仅看正文章节" })}</span>
        </label>
      </div>
      {references.length === 0 ? (
        <p className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
          {t("novel.chapterRefactor.noCrossRefs", { defaultValue: "未检测到受影响的「第N章」交叉引用" })}
        </p>
      ) : (
        <ul className="max-h-36 space-y-1 overflow-y-auto pr-1 text-[0.6875rem]">
          {references.slice(0, 50).map((ref, idx) => (
            <li
              key={`${ref.path}-${ref.line}-${ref.rawText}-${idx}`}
              data-testid="chapter-refactor-cross-ref-item"
              className="rounded border border-border/60 bg-muted/25 px-2 py-1"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 font-mono">
                <span className="truncate text-foreground">{ref.path}:{ref.line}</span>
                <span className="shrink-0 text-primary">
                  {ref.rawText} → 第{ref.remappedChapter}章
                </span>
              </div>
              <div className="mt-0.5 truncate text-muted-foreground">{ref.snippet}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function useRefactorOperationForm() {
  const [mode, setMode] = useState<RefactorMode>("insert")
  const [atChapter, setAtChapter] = useState("2")
  const [insertCount, setInsertCount] = useState("1")
  const [splitTarget, setSplitTarget] = useState("2")
  const [splitParts, setSplitParts] = useState("2")
  const [mergeSources, setMergeSources] = useState("2, 3")
  const [mergeTarget, setMergeTarget] = useState("")
  const [renumberStart, setRenumberStart] = useState("1")
  const [explicitMappingText, setExplicitMappingText] = useState("")

  const operation = useMemo<ChapterRefactorOperation>(() => {
    if (mode === "insert") {
      return { kind: "insert", atChapter: parsePositiveIntInput(atChapter, 1), count: parsePositiveIntInput(insertCount, 1) }
    }
    if (mode === "split") {
      return { kind: "split", targetChapter: parsePositiveIntInput(splitTarget, 1), parts: Math.max(2, parsePositiveIntInput(splitParts, 2)) }
    }
    if (mode === "merge") {
      const parsedTarget = mergeTarget.trim() ? parsePositiveIntInput(mergeTarget, 0) : 0
      return {
        kind: "merge",
        sourceChapters: parseChapterListInput(mergeSources),
        ...(parsedTarget > 0 ? { targetChapter: parsedTarget } : {}),
      }
    }
    const explicit = parseExplicitMappingInput(explicitMappingText)
    return {
      kind: "renumber",
      startChapter: parsePositiveIntInput(renumberStart, 1),
      ...(explicit ? { explicitMapping: explicit } : {}),
    }
  }, [mode, atChapter, insertCount, splitTarget, splitParts, mergeSources, mergeTarget, renumberStart, explicitMappingText])

  return {
    mode, setMode, atChapter, setAtChapter, insertCount, setInsertCount,
    splitTarget, setSplitTarget, splitParts, setSplitParts,
    mergeSources, setMergeSources, mergeTarget, setMergeTarget,
    renumberStart, setRenumberStart, explicitMappingText, setExplicitMappingText,
    operation,
  }
}

function useReadonlyProjectScan(open: boolean, normalizedRoot: string, initialScanInput?: ChapterRefactorScanInput) {
  const [scanInput, setScanInput] = useState<ChapterRefactorScanInput | null>(initialScanInput ?? null)
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState<string | null>(null)
  const [skippedFiles, setSkippedFiles] = useState(0)
  const scanSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      scanSeqRef.current += 1
    }
  }, [])

  const runReadonlyScan = useCallback(async () => {
    if (!normalizedRoot) return
    const seq = ++scanSeqRef.current
    setScanning(true)
    setScanError(null)
    try {
      const loaded = await loadProjectRefactorScanInput(normalizedRoot)
      if (!mountedRef.current || seq !== scanSeqRef.current) return
      setScanInput(loaded.input)
      setSkippedFiles(loaded.skippedFiles)
    } catch (err) {
      if (!mountedRef.current || seq !== scanSeqRef.current) return
      logger.warn("ChapterRefactorPreviewDialog", "readonly scan failed", { error: toErrorMessage(err) })
      setScanError(toErrorMessage(err))
    } finally {
      if (mountedRef.current && seq === scanSeqRef.current) setScanning(false)
    }
  }, [normalizedRoot])

  useEffect(() => {
    if (!open) return
    if (initialScanInput) {
      setScanInput(initialScanInput)
      setScanError(null)
      return
    }
    void runReadonlyScan()
  }, [open, initialScanInput, runReadonlyScan])

  return { scanInput, scanning, scanError, skippedFiles, runReadonlyScan }
}

function ChapterRefactorFooter({
  hasPlan,
  copiedFlag,
  onCopySummary,
  onExportJson,
  onClose,
}: {
  hasPlan: boolean
  copiedFlag: boolean
  onCopySummary: () => void
  onExportJson: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  return (
    <DialogFooter className="shrink-0 border-t pt-3">
      <Button type="button" variant="outline" size="sm" disabled={!hasPlan} data-testid="chapter-refactor-copy-btn" onClick={onCopySummary}>
        {copiedFlag ? <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />}
        {copiedFlag
          ? t("novel.chapterRefactor.copied", { defaultValue: "已复制清单" })
          : t("novel.chapterRefactor.copySummary", { defaultValue: "复制清单摘要" })}
      </Button>
      <Button type="button" variant="secondary" size="sm" disabled={!hasPlan} data-testid="chapter-refactor-export-json-btn" onClick={onExportJson}>
        <Download className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
        {t("novel.chapterRefactor.exportJson", { defaultValue: "导出只读 JSON 计划" })}
      </Button>
      <Button type="button" variant="outline" size="sm" data-testid="chapter-refactor-close-btn" onClick={onClose}>
        {t("common.close")}
      </Button>
    </DialogFooter>
  )
}

function ChapterRefactorDialogHeader() {
  const { t } = useTranslation()
  return (
    <>
      <DialogHeader className="shrink-0">
        <DialogTitle className="flex items-center gap-2">
          <FileJson className="h-4 w-4 text-primary" aria-hidden="true" />
          <span>{t("novel.chapterRefactor.title", { defaultValue: "章号结构重构影响预览（只读）" })}</span>
        </DialogTitle>
        <DialogDescription>
          {t("novel.chapterRefactor.description", {
            defaultValue: "规划插章、拆章、并章与重编号映射表，并扫描 4 域容器、旧真源、快照与正文「第N章」引用。",
          })}
        </DialogDescription>
      </DialogHeader>

      <div
        role="note"
        data-testid="chapter-refactor-readonly-banner"
        className="flex items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-1.5 text-xs text-foreground"
      >
        <Eye className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span>
          {t("novel.chapterRefactor.readonlyNotice", {
            defaultValue: "只读预览模式：本工具仅计算映射与影响范围，绝不修改、重命名或删除任何磁盘文件。",
          })}
        </span>
      </div>
    </>
  )
}

export function ChapterRefactorPreviewDialog({
  open,
  onOpenChange,
  projectPath,
  initialScanInput,
  onExportPlanJson,
  onCopySummary,
}: ChapterRefactorPreviewDialogProps) {
  const { t } = useTranslation()
  const form = useRefactorOperationForm()
  const [refsChaptersOnly, setRefsChaptersOnly] = useState(false)
  const [copiedFlag, setCopiedFlag] = useState(false)
  const normalizedRoot = normalizePath(projectPath.trim())
  const { scanInput, scanning, scanError, skippedFiles, runReadonlyScan } = useReadonlyProjectScan(
    open,
    normalizedRoot,
    initialScanInput,
  )

  useEffect(() => {
    if (open) setCopiedFlag(false)
  }, [open])

  const plan = useMemo<ChapterRefactorPlan | null>(
    () => (scanInput ? planChapterRefactor(scanInput, form.operation) : null),
    [scanInput, form.operation],
  )

  const visibleCrossRefs = useMemo<readonly ChapterReferenceMatch[]>(() => {
    if (!plan || !scanInput) return []
    if (!refsChaptersOnly) return plan.crossReferences
    const chapterDocs = (scanInput.documents ?? []).filter((doc) => doc.kind === "chapter")
    return scanChapterReferenceImpacts(chapterDocs, plan.remapTable)
  }, [plan, scanInput, refsChaptersOnly])

  async function handleCopySummary() {
    if (!plan) return
    const summaryText = formatRefactorImpactSummary({
      remapTable: plan.remapTable,
      storeImpacts: plan.storeImpacts,
      crossReferences: visibleCrossRefs,
      summary: plan.summary,
    })
    onCopySummary?.(summaryText, plan)
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(summaryText)
      }
      setCopiedFlag(true)
    } catch (err) {
      logger.warn("ChapterRefactorPreviewDialog", "clipboard write failed", { error: toErrorMessage(err) })
      setCopiedFlag(true)
    }
  }

  function handleExportJson() {
    if (!plan) return
    const jsonText = JSON.stringify(plan, null, 2)
    if (onExportPlanJson) {
      onExportPlanJson(jsonText, plan)
      return
    }
    triggerBrowserJsonDownload(jsonText, `chapter-refactor-plan-${plan.remapTable.operation.kind}.json`)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88vh] max-w-3xl flex-col overflow-hidden" data-testid="chapter-refactor-preview-dialog">
        <ChapterRefactorDialogHeader />

        <div className="flex-1 space-y-3 overflow-y-auto pr-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ModeSelectorBar mode={form.mode} onModeChange={form.setMode} />
            {normalizedRoot && !initialScanInput ? (
              <Button type="button" size="sm" variant="ghost" disabled={scanning} data-testid="chapter-refactor-rescan-btn" onClick={() => void runReadonlyScan()}>
                {scanning ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />}
                {t("novel.chapterRefactor.rescan", { defaultValue: "重新只读扫描" })}
              </Button>
            ) : null}
          </div>

          <OperationParamsPanel
            mode={form.mode}
            atChapter={form.atChapter}
            insertCount={form.insertCount}
            splitTarget={form.splitTarget}
            splitParts={form.splitParts}
            mergeSources={form.mergeSources}
            mergeTarget={form.mergeTarget}
            renumberStart={form.renumberStart}
            explicitMappingText={form.explicitMappingText}
            onAtChapterChange={form.setAtChapter}
            onInsertCountChange={form.setInsertCount}
            onSplitTargetChange={form.setSplitTarget}
            onSplitPartsChange={form.setSplitParts}
            onMergeSourcesChange={form.setMergeSources}
            onMergeTargetChange={form.setMergeTarget}
            onRenumberStartChange={form.setRenumberStart}
            onExplicitMappingChange={form.setExplicitMappingText}
          />

          {scanError ? (
            <div role="alert" data-testid="chapter-refactor-scan-error" className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{scanError}</span>
            </div>
          ) : null}

          {scanning ? (
            <div data-testid="chapter-refactor-loading" className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>{t("novel.chapterRefactor.scanning", { defaultValue: "正在只读扫描项目真源与章节引用..." })}</span>
            </div>
          ) : plan ? (
            <div className="space-y-3" data-testid="chapter-refactor-plan-body">
              <ImpactMetricsGrid plan={plan} />
              <RemapTableSection entries={plan.remapTable.entries} warnings={plan.remapTable.warnings} />
              <StoreImpactsSection storeImpacts={plan.storeImpacts} />
              <CrossReferencesSection references={visibleCrossRefs} chaptersOnly={refsChaptersOnly} onChaptersOnlyChange={setRefsChaptersOnly} />
              {skippedFiles > 0 ? (
                <p className="text-[0.6875rem] text-muted-foreground">
                  {t("novel.chapterRefactor.skippedFiles", { defaultValue: "已安全跳过不可读或超大文件数" })}：{skippedFiles}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>

        <ChapterRefactorFooter
          hasPlan={Boolean(plan)}
          copiedFlag={copiedFlag}
          onCopySummary={() => void handleCopySummary()}
          onExportJson={handleExportJson}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  )
}
