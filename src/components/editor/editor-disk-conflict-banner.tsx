// SPDX-License-Identifier: GPL-3.0-only
import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, FileDiff, RefreshCw, Save } from "lucide-react"
import { computeMyersDiff } from "@/lib/myers-diff"

export interface DiskContentDigest {
  hash: string
  byteLength: number
}

export interface DiskConflictState {
  path: string
  diskContent: string
  localContent: string
  detectedAt: number
}

interface DiffLine {
  kind: "same" | "remove" | "add"
  text: string
}

function measureUtf8ByteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength
  }
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i += 1
    } else {
      bytes += 3
    }
  }
  return bytes
}

/**
 * 计算确定性快速双 32 位 FNV-1a 内容摘要与 UTF-8 字节长度，用于外部磁盘修改冲突检测。
 */
export function computeContentDigest(content: string): DiskContentDigest {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  for (let i = 0; i < content.length; i += 1) {
    const c = content.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c ^ (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0")
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0")
  return {
    hash: `${hex1}${hex2}`,
    byteLength: measureUtf8ByteLength(content),
  }
}

const DIFF_CONTEXT_LINES = 2

function computeSimpleLineDiff(diskContent: string, localContent: string): DiffLine[] {
  const diskNorm = diskContent.replace(/\r\n/g, "\n")
  const localNorm = localContent.replace(/\r\n/g, "\n")
  if (diskNorm === localNorm) return []

  const changes = computeMyersDiff(diskNorm, localNorm)
  const out: DiffLine[] = []
  for (let idx = 0; idx < changes.length; idx += 1) {
    const change = changes[idx]!
    const kind: DiffLine["kind"] =
      change.type === "delete" ? "remove" : change.type === "insert" ? "add" : "same"
    let lines = change.text.split("\n")
    if (kind === "same") {
      if (idx === 0) lines = lines.slice(-DIFF_CONTEXT_LINES)
      else if (idx === changes.length - 1) lines = lines.slice(0, DIFF_CONTEXT_LINES)
    }
    for (const text of lines) {
      out.push({ kind, text })
    }
  }
  return out
}

export interface EditorDiskConflictBannerProps {
  conflict: DiskConflictState
  busy?: boolean
  onKeepLocalOverwrite: () => void
  onReloadDisk: () => void
}

export function EditorDiskConflictBanner({
  conflict,
  busy = false,
  onKeepLocalOverwrite,
  onReloadDisk,
}: EditorDiskConflictBannerProps) {
  const { t } = useTranslation()
  const [showDiff, setShowDiff] = useState(false)

  const diffLines = useMemo(
    () => (showDiff ? computeSimpleLineDiff(conflict.diskContent, conflict.localContent) : []),
    [conflict.diskContent, conflict.localContent, showDiff],
  )
  const hasChanges = useMemo(
    () => diffLines.some((line) => line.kind !== "same"),
    [diffLines],
  )

  return (
    <div
      role="alert"
      data-testid="editor-disk-conflict-banner"
      className="border-b border-warning/50 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning-foreground" aria-hidden="true" />
          <div className="min-w-0">
            <div className="font-semibold">
              {t("editor.diskConflict.title")}
            </div>
            <p className="mt-0.5 text-[0.6875rem] opacity-90">
              {t("editor.diskConflict.description")}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="disk-conflict-keep-local"
            disabled={busy}
            onClick={onKeepLocalOverwrite}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Save className="h-3 w-3" aria-hidden="true" />
            {t("editor.diskConflict.keepLocal")}
          </button>
          <button
            type="button"
            data-testid="disk-conflict-reload-disk"
            disabled={busy}
            onClick={onReloadDisk}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            {t("editor.diskConflict.reloadDisk")}
          </button>
          <button
            type="button"
            data-testid="disk-conflict-toggle-diff"
            aria-expanded={showDiff}
            onClick={() => setShowDiff((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-accent"
          >
            <FileDiff className="h-3 w-3" aria-hidden="true" />
            {showDiff
              ? t("editor.diskConflict.hideDiff")
              : t("editor.diskConflict.toggleDiff")}
          </button>
        </div>
      </div>

      {showDiff ? (
        <div
          data-testid="editor-disk-conflict-diff"
          className="mt-2 overflow-hidden rounded-md border border-border bg-background text-foreground"
        >
          <div className="flex flex-wrap items-center gap-3 border-b border-border bg-muted/40 px-2.5 py-1 text-[0.6875rem] text-muted-foreground">
            <span className="text-destructive">
              {t("editor.diskConflict.diffLegendDisk")}
            </span>
            <span className="text-success-foreground">
              {t("editor.diskConflict.diffLegendLocal")}
            </span>
          </div>
          {!hasChanges ? (
            <div className="px-3 py-2 text-[0.6875rem] text-muted-foreground">
              {t("editor.diskConflict.diffIdentical")}
            </div>
          ) : (
            <pre className="max-h-56 overflow-auto p-2 font-mono text-[0.6875rem] leading-5">
              {diffLines.map((line, index) => (
                <div
                  key={`${line.kind}-${index}`}
                  className={
                    line.kind === "remove"
                      ? "bg-destructive/15 px-1.5 text-destructive"
                      : line.kind === "add"
                        ? "bg-success/15 px-1.5 text-success-foreground"
                        : "px-1.5 text-muted-foreground"
                  }
                >
                  <span className="mr-2 select-none font-bold">
                    {line.kind === "remove" ? "-" : line.kind === "add" ? "+" : " "}
                  </span>
                  <span>{line.text || "\u00A0"}</span>
                </div>
              ))}
            </pre>
          )}
        </div>
      ) : null}
    </div>
  )
}
