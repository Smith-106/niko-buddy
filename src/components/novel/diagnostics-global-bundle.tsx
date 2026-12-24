// SPDX-License-Identifier: GPL-3.0-only

/**
 * 诊断中心运行时快照采集与无项目模式全局诊断包导出面板。
 *
 * 拆分自 `diagnostics-center.tsx` 以保持单文件与单函数体量受控：
 * - `collectDiagnosticsRuntimeContext`：供项目态与无项目态共用的 Rust 日志/更新态/LLM 错误汇总采集；
 * - `GlobalDiagnosticsBundleGate`：无项目打开时的空态入口，支持先预览再导出全局脱敏诊断包
 *   （Tauri 走 `pickSave` + `writeFileAtomic`，浏览器模式回落 Blob 下载）。
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Download, FileSearch } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { pickSave, writeFileAtomic } from "@/commands/fs"
import { requestConfirm } from "@/lib/confirm-dialog"
import { isTauri } from "@/lib/platform"
import {
  buildGlobalDiagnosticBundle,
  collectRecentRustDiagnosticLogs,
  previewDiagnosticBundle,
  sanitizeForBundle,
  serializeDiagnosticBundle,
  type DiagnosticBundlePreview,
  type DiagnosticLlmErrorSummary,
  type DiagnosticRustSnapshot,
  type DiagnosticUpdaterStatus,
} from "@/lib/diagnostics/diagnostic-bundle"
import { getRecentLogs, toErrorMessage } from "@/lib/utils"
import { useUpdaterStore } from "@/stores/updater-store"

const GLOBAL_BUNDLE_DEFAULT_FILENAME = "diagnostic-bundle-global.json"

const LLM_ERROR_PATTERNS: ReadonlyArray<{ category: string; re: RegExp }> = [
  { category: "rate_limit", re: /\b429\b|rate[_ -]?limit|too many requests/i },
  { category: "auth", re: /\b(401|403)\b|unauthorized|invalid[_ -]?api[_ -]?key|forbidden/i },
  { category: "timeout", re: /timeout|timed out|abort|econnreset|etimedout/i },
  { category: "server", re: /\b5\d\d\b|overloaded|bad gateway|service unavailable/i },
]

function classifyLlmErrorText(message: string): string {
  for (const item of LLM_ERROR_PATTERNS) {
    if (item.re.test(message)) return item.category
  }
  return "other"
}

function summarizeRecentLlmErrors(): DiagnosticLlmErrorSummary | undefined {
  const byCategory: Record<string, number> = {}
  let totalErrors = 0
  for (const entry of getRecentLogs()) {
    if (entry.level !== "error") continue
    const isLlmScope = /llm|provider|agent|stream/i.test(entry.scope)
    if (!isLlmScope) continue
    const category = classifyLlmErrorText(entry.message)
    byCategory[category] = (byCategory[category] ?? 0) + 1
    totalErrors += 1
  }
  return totalErrors > 0 ? { totalErrors, byCategory } : undefined
}

export interface DiagnosticsRuntimeContext {
  rustDiagnostics: DiagnosticRustSnapshot | null
  updaterStatus: DiagnosticUpdaterStatus
  llmErrorSummary?: DiagnosticLlmErrorSummary
}

/** 采集跨视图共享的脱敏运行时诊断上下文（Rust 日志尾部 + 更新态 + 近期 LLM 错误计数）。 */
export async function collectDiagnosticsRuntimeContext(): Promise<DiagnosticsRuntimeContext> {
  const rustDiagnostics = await collectRecentRustDiagnosticLogs(120)
  const updater = useUpdaterStore.getState()
  const updaterStatus: DiagnosticUpdaterStatus = {
    status: updater.status,
    ...(updater.availableVersion ? { latestVersion: updater.availableVersion } : {}),
  }
  const llmErrorSummary = summarizeRecentLlmErrors()
  return {
    rustDiagnostics,
    updaterStatus,
    ...(llmErrorSummary ? { llmErrorSummary } : {}),
  }
}

function triggerBrowserJsonDownload(filename: string, jsonContent: string): void {
  const blob = new Blob([jsonContent], { type: "application/json;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement("a")
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
  } finally {
    URL.revokeObjectURL(url)
  }
}

function PillRow({ label, items }: { label: string; items: string[] | undefined }) {
  return (
    <p>
      {label}
      <span className="inline-flex flex-wrap items-center gap-1">
        {items?.map((item, idx) => (
          <span
            key={`${item}-${idx}`}
            className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-foreground"
          >
            {item}
          </span>
        ))}
      </span>
    </p>
  )
}

function GlobalBundlePreviewCard({
  preview,
  onExport,
}: {
  preview: DiagnosticBundlePreview
  onExport: () => void
}) {
  const { t } = useTranslation()
  const frontendCount = preview.bundle.recentFrontendLogs?.length ?? 0
  const rustLogCount = preview.bundle.rustDiagnostics?.logLines.length ?? 0
  const panicCount = preview.bundle.rustDiagnostics?.recentPanics.length ?? 0

  return (
    <div
      data-testid="global-bundle-preview"
      className="w-full rounded-md border border-border bg-background px-4 py-3 text-left text-xs text-muted-foreground"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">
          {t("components.novelFinal.diagnosticsCenter.globalBundleCardTitle", {
            defaultValue: "全局诊断包预览（无项目模式）",
          })}
        </h3>
      </div>
      <div className="space-y-1">
        <p data-testid="global-bundle-meta-summary" className="text-foreground">
          {t("components.novelFinal.diagnosticsCenter.globalBundleMetaSummary", {
            defaultValue:
              "前端日志 {{frontendCount}} 条 · Rust 日志 {{rustLogCount}} 条 · 崩溃记录 {{panicCount}} 条",
            frontendCount,
            rustLogCount,
            panicCount,
          })}
        </p>
        <PillRow
          label={t("components.novelFinal.diagnosticsCenter.bundleIncludedLabel")}
          items={preview.included}
        />
        <PillRow
          label={t("components.novelFinal.diagnosticsCenter.bundleExcludedLabel")}
          items={preview.excluded}
        />
        <PillRow
          label={t("components.novelFinal.diagnosticsCenter.bundleSanitizedLabel")}
          items={preview.sanitizedFields}
        />
        <p>
          {t("components.novelFinal.diagnosticsCenter.bundleTargetPath", {
            path: preview.targetPath,
            bytes: preview.approxBytes,
          })}
        </p>
      </div>
      <button
        type="button"
        data-testid="global-bundle-export-btn"
        onClick={onExport}
        className="mt-2 inline-flex items-center gap-1 rounded border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
      >
        <Download className="h-3 w-3" />
        {t("components.novelFinal.diagnosticsCenter.confirmExportBundle")}
      </button>
    </div>
  )
}

type TranslateFn = (key: string, opts?: Record<string, unknown>) => string

async function runTauriGlobalBundleExport(params: {
  serialized: string
  t: TranslateFn
  isMounted: () => boolean
  onSaved: (path: string) => void
}): Promise<string | null> {
  const { serialized, t, isMounted, onSaved } = params
  const out = await pickSave({
    defaultPath: GLOBAL_BUNDLE_DEFAULT_FILENAME,
    filters: [{ name: "JSON", extensions: ["json"] }],
  })
  if (!isMounted()) return null
  if (!out) {
    return t("components.novelFinal.diagnosticsCenter.bundleExportCancelled")
  }
  const confirmed = await requestConfirm({
    title: t("components.novelFinal.diagnosticsCenter.bundleExportConfirmTitle"),
    message: t("components.novelFinal.diagnosticsCenter.bundleExportConfirmMessage"),
  })
  if (!isMounted()) return null
  if (!confirmed) {
    return t("components.novelFinal.diagnosticsCenter.bundleExportCancelled")
  }
  await writeFileAtomic(out, serialized)
  if (!isMounted()) return null
  onSaved(out)
  return t("components.novelFinal.diagnosticsCenter.bundleExportSuccess", { path: out })
}

async function runBrowserGlobalBundleExport(params: {
  serialized: string
  t: TranslateFn
  isMounted: () => boolean
}): Promise<string | null> {
  const { serialized, t, isMounted } = params
  const confirmed = await requestConfirm({
    title: t("components.novelFinal.diagnosticsCenter.bundleExportConfirmTitle"),
    message: t("components.novelFinal.diagnosticsCenter.bundleExportConfirmMessage"),
  })
  if (!isMounted()) return null
  if (!confirmed) {
    return t("components.novelFinal.diagnosticsCenter.bundleExportCancelled")
  }
  triggerBrowserJsonDownload(GLOBAL_BUNDLE_DEFAULT_FILENAME, serialized)
  return t("components.novelFinal.diagnosticsCenter.globalBundleBrowserDownloaded", {
    defaultValue: "已触发浏览器下载：{{filename}}",
    filename: GLOBAL_BUNDLE_DEFAULT_FILENAME,
  })
}

/** 无项目打开时的空态视图：保留无项目提示，同时支持预览并导出全局脱敏诊断包。 */
export function GlobalDiagnosticsBundleGate({ noProjectText }: { noProjectText: string }) {
  const { t } = useTranslation()
  const [preview, setPreview] = useState<DiagnosticBundlePreview | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const exportInFlightRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handlePreviewGlobal = useCallback(async () => {
    try {
      const runtimeCtx = await collectDiagnosticsRuntimeContext()
      if (!mountedRef.current) return
      const bundle = buildGlobalDiagnosticBundle({
        appVersion: __APP_VERSION__,
        platform: sanitizeForBundle(navigator.userAgent || "unknown"),
        rustDiagnostics: runtimeCtx.rustDiagnostics,
        updaterStatus: runtimeCtx.updaterStatus,
        llmErrorSummary: runtimeCtx.llmErrorSummary,
      })
      const targetPath = isTauri()
        ? t("components.novelFinal.diagnosticsCenter.bundlePendingTargetPath")
        : GLOBAL_BUNDLE_DEFAULT_FILENAME
      setPreview(previewDiagnosticBundle({ bundle, targetPath }))
      setNote(null)
    } catch (err) {
      const msg = toErrorMessage(err)
      console.warn("[diagnostics-global-bundle] Failed to preview global bundle:", msg)
      if (mountedRef.current) {
        setNote(
          t("components.novelFinal.diagnosticsCenter.bundlePreviewFailed", { error: msg }),
        )
      }
    }
  }, [t])

  const handleExportGlobal = useCallback(
    async (targetPreview: DiagnosticBundlePreview) => {
      if (exportInFlightRef.current) return
      exportInFlightRef.current = true
      const isMounted = () => mountedRef.current
      const translate: TranslateFn = (key, opts) => t(key, opts)
      try {
        const serialized = serializeDiagnosticBundle(targetPreview.bundle)
        const nextNote = isTauri()
          ? await runTauriGlobalBundleExport({
              serialized,
              t: translate,
              isMounted,
              onSaved: (out) => setPreview({ ...targetPreview, targetPath: out }),
            })
          : await runBrowserGlobalBundleExport({ serialized, t: translate, isMounted })
        if (nextNote !== null && isMounted()) {
          setNote(nextNote)
        }
      } catch (err) {
        const msg = toErrorMessage(err)
        console.warn("[diagnostics-global-bundle] Failed to export global bundle:", msg)
        if (isMounted()) {
          setNote(t("components.novelFinal.diagnosticsCenter.bundleExportFailed", { error: msg }))
        }
      } finally {
        exportInFlightRef.current = false
      }
    },
    [t],
  )

  return (
    <section
      data-testid="diagnostics-center-empty"
      className="subtle-scroll flex h-full w-full flex-col overflow-y-auto"
    >
      <EditorialEmptyState
        className="flex-1"
        icon={<FileSearch className="h-5 w-5" />}
        title={t("components.novelFinal.diagnosticsCenter.title")}
        description={noProjectText}
        primaryAction={{
          label: t("components.novelFinal.diagnosticsCenter.globalBundleButton", {
            defaultValue: "导出全局诊断包（无项目模式）",
          }),
          onClick: handlePreviewGlobal,
          testId: "global-bundle-preview-btn",
          icon: <Download className="h-3.5 w-3.5" />,
        }}
      >
        {preview ? (
          <GlobalBundlePreviewCard
            preview={preview}
            onExport={() => void handleExportGlobal(preview)}
          />
        ) : null}
        {note ? (
          <p data-testid="global-bundle-note" role="status" className="text-xs text-foreground">
            {note}
          </p>
        ) : null}
      </EditorialEmptyState>
    </section>
  )
}
