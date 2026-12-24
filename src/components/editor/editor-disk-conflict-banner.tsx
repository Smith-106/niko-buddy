// SPDX-License-Identifier: GPL-3.0-only
import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, FileDiff, RefreshCw, Save } from "lucide-react"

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

const MAX_LCS_LINES = 300

function computeSimpleLineDiff(diskContent: string, localContent: string): DiffLine[] {
  const diskLines = diskContent.replace(/\r\n/g, "\n").split("\n")
  const localLines = localContent.replace(/\r\n/g, "\n").split("\n")

  let prefix = 0
  const minLen = Math.min(diskLines.length, localLines.length)
  while (prefix < minLen && diskLines[prefix] === localLines[prefix]) {
    prefix += 1
  }

  let suffix = 0
  while (
    suffix < minLen - prefix &&
    diskLines[diskLines.length - 1 - suffix] === localLines[localLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const midDisk = diskLines.slice(prefix, diskLines.length - suffix)
  const midLocal = localLines.slice(prefix, localLines.length - suffix)
  const out: DiffLine[] = []

  const contextBefore = Math.max(0, prefix - 2)
  for (let i = contextBefore; i < prefix; i += 1) {
    out.push({ kind: "same", text: diskLines[i] ?? "" })
  }

  if (midDisk.length <= MAX_LCS_LINES && midLocal.length <= MAX_LCS_LINES) {
    const m = midDisk.length
    const n = midLocal.length
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i]![j] = midDisk[i] === midLocal[j]
          ? (dp[i + 1]![j + 1] ?? 0) + 1
          : Math.max(dp[i + 1]![j] ?? 0, dp[i]![j + 1] ?? 0)
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midDisk[i] === midLocal[j]) {
        out.push({ kind: "same", text: midDisk[i] ?? "" })
        i += 1
        j += 1
      } else if ((dp[i + 1]![j] ?? 0) >= (dp[i]![j + 1] ?? 0)) {
        out.push({ kind: "remove", text: midDisk[i] ?? "" })
        i += 1
      } else {
        out.push({ kind: "add", text: midLocal[j] ?? "" })
        j += 1
      }
    }
    while (i < m) {
      out.push({ kind: "remove", text: midDisk[i] ?? "" })
      i += 1
    }
    while (j < n) {
      out.push({ kind: "add", text: midLocal[j] ?? "" })
      j += 1
    }
  } else {
    for (const line of midDisk) out.push({ kind: "remove", text: line })
    for (const line of midLocal) out.push({ kind: "add", text: line })
  }

  const suffixStart = diskLines.length - suffix
  const contextAfter = Math.min(diskLines.length, suffixStart + 2)
  for (let i = suffixStart; i < contextAfter; i += 1) {
    out.push({ kind: "same", text: diskLines[i] ?? "" })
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
              {t("editor.diskConflict.title", { defaultValue: "检测到磁盘文件已被外部程序修改" })}
            </div>
            <p className="mt-0.5 text-[11px] opacity-90">
              {t("editor.diskConflict.description", {
                defaultValue: "当前章节在磁盘上已被外部工具（如 Obsidian、VS Code 或云同步）改动，已暂停自动覆盖以保护内容。",
              })}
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
            {t("editor.diskConflict.keepLocal", { defaultValue: "保留我的版本并覆盖" })}
          </button>
          <button
            type="button"
            data-testid="disk-conflict-reload-disk"
            disabled={busy}
            onClick={onReloadDisk}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            {t("editor.diskConflict.reloadDisk", { defaultValue: "重载磁盘版本" })}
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
              ? t("editor.diskConflict.hideDiff", { defaultValue: "收起差异" })
              : t("editor.diskConflict.toggleDiff", { defaultValue: "对比差异" })}
          </button>
        </div>
      </div>

      {showDiff ? (
        <div
          data-testid="editor-disk-conflict-diff"
          className="mt-2 overflow-hidden rounded-md border border-border bg-background text-foreground"
        >
          <div className="flex flex-wrap items-center gap-3 border-b border-border bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground">
            <span className="text-destructive">
              {t("editor.diskConflict.diffLegendDisk", { defaultValue: "- 磁盘外部版本" })}
            </span>
            <span className="text-success-foreground">
              {t("editor.diskConflict.diffLegendLocal", { defaultValue: "+ 当前编辑器未保存版本" })}
            </span>
          </div>
          {!hasChanges ? (
            <div className="px-3 py-2 text-[11px] text-muted-foreground">
              {t("editor.diskConflict.diffIdentical", { defaultValue: "两端正文行级内容一致。" })}
            </div>
          ) : (
            <pre className="max-h-56 overflow-auto p-2 font-mono text-[11px] leading-5">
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
