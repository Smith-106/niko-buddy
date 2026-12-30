// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * platform-copy-dialog.tsx — 单章一键复制平台直发纯文本 + 轻量化只读敏感词扫描弹窗（#173 MVP）。
 *
 * 硬边界：
 * - 独立 React.lazy 弹窗（由 TASK-040 挂入 `workspace-stage-d1-dialogs.tsx` 并合入 `editor.platformCopy.*`）；
 * - 仅经 `@/lib/novel/export-kit` 公开子入口消费纯算法，零静态导入 `src/lib/novel/canon/**`；
 * - 默认不误伤 + 严禁自动改正文：忽略与脱敏仅作用于待复制纯文本副本，无任何写盘能力。
 */

import { useEffect, useMemo, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardCopy,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react"
import {
  DEFAULT_SENSITIVE_LEXICON,
  PLATFORM_COPY_PRESETS,
  applySafeDesensitizeSuggestion,
  formatChapterForPlatformCopy,
  scanSensitiveWords,
  verifyZeroMarkupLeak,
  type PlatformCopyPresetId,
  type PlatformCopyStrippedStats,
  type SensitiveLexiconEntry,
  type SensitiveScanReport,
  type SensitiveWordMatch,
  type ZeroMarkupLeakReport,
} from "@/lib/novel/export-kit"
import { toast } from "@/lib/toast"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"

const PRESET_IDS: readonly PlatformCopyPresetId[] = ["fanqie", "qidian", "zongheng", "plain"]

export interface PlatformCopyDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly chapterMarkdown: string
  readonly chapterTitle?: string
  readonly defaultPreset?: PlatformCopyPresetId
  readonly customSensitiveEntries?: readonly SensitiveLexiconEntry[]
  readonly onCopied?: (payload: {
    readonly preset: PlatformCopyPresetId
    readonly wordCount: number
    readonly desensitizedCount: number
  }) => void
}

function buildHighlightedNodes(text: string, activeMatches: readonly SensitiveWordMatch[]): ReactNode[] {
  if (activeMatches.length === 0) return [text]
  const nodes: ReactNode[] = []
  let cursor = 0
  for (const hit of activeMatches) {
    if (hit.start < cursor || hit.end > text.length) continue
    if (hit.start > cursor) nodes.push(text.slice(cursor, hit.start))
    const tone =
      hit.severity === "strict"
        ? "bg-destructive/20 text-destructive ring-1 ring-destructive/50"
        : "bg-amber-500/20 text-amber-900 dark:text-amber-200 ring-1 ring-amber-500/40"
    nodes.push(
      <mark key={hit.id} data-testid={`platform-copy-mark-${hit.severity}`} className={`rounded px-0.5 font-medium ${tone}`}>
        {text.slice(hit.start, hit.end)}
      </mark>,
    )
    cursor = hit.end
  }
  if (cursor < text.length) nodes.push(text.slice(cursor))
  return nodes
}

function computeShiftedIgnoredIds(
  baseMatches: readonly SensitiveWordMatch[],
  appliedIds: readonly string[],
): ReadonlySet<string> {
  const applied = new Set(appliedIds)
  const shifted = new Set<string>()
  let delta = 0
  for (const match of baseMatches) {
    if (applied.has(match.id)) {
      delta += match.suggestion.length - match.word.length
    } else if (match.ignored) {
      shifted.add(`${match.start + delta}:${match.end + delta}:${match.word}`)
    }
  }
  return shifted
}

async function copyTextToClipboard(
  text: string,
  presetId: PlatformCopyPresetId,
  wordCount: number,
  t: TFunction,
): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    console.warn("[PlatformCopyDialog] navigator.clipboard.writeText unavailable")
    toast.error(t("editor.platformCopy.clipboardUnavailable", { defaultValue: "当前环境不支持剪贴板写入，请手动复制预览区文本。" }))
    return false
  }
  try {
    await navigator.clipboard.writeText(text)
    const presetLabel = t(PLATFORM_COPY_PRESETS[presetId].labelKey, {
      defaultValue: PLATFORM_COPY_PRESETS[presetId].fallbackLabel,
    })
    toast.success(
      t("editor.platformCopy.copiedToast", {
        defaultValue: "已复制{{preset}}直发纯文本（{{words}} 字，未改动正式正文）",
        preset: presetLabel,
        words: wordCount,
      }),
    )
    return true
  } catch (error) {
    console.warn("[PlatformCopyDialog] clipboard write failed:", error)
    toast.error(t("editor.platformCopy.copyFailed", { defaultValue: "复制到剪贴板失败，请检查系统剪贴板权限。" }))
    return false
  }
}

function PresetControlsBar({
  presetId,
  includeTitle,
  firstLineIndent,
  normalizePunctuation,
  onPresetChange,
  onIncludeTitleChange,
  onFirstLineIndentChange,
  onNormalizePunctuationChange,
  t,
}: {
  readonly presetId: PlatformCopyPresetId
  readonly includeTitle: boolean
  readonly firstLineIndent: boolean
  readonly normalizePunctuation: boolean
  readonly onPresetChange: (next: PlatformCopyPresetId) => void
  readonly onIncludeTitleChange: (next: boolean) => void
  readonly onFirstLineIndentChange: (next: boolean) => void
  readonly onNormalizePunctuationChange: (next: boolean) => void
  readonly t: TFunction
}) {
  const active = PLATFORM_COPY_PRESETS[presetId]
  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="platform-presets">
        {PRESET_IDS.map((id) => {
          const preset = PLATFORM_COPY_PRESETS[id]
          const selected = id === presetId
          return (
            <button
              key={id}
              type="button"
              data-testid={`platform-copy-preset-${id}`}
              aria-pressed={selected}
              onClick={() => onPresetChange(id)}
              className={`rounded-md border px-2.5 py-1 font-medium transition-colors ${
                selected ? "border-primary bg-primary text-primary-foreground" : "border-border bg-background text-foreground hover:bg-muted"
              }`}
            >
              {t(preset.labelKey, { defaultValue: preset.fallbackLabel })}
            </button>
          )
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
        <span data-testid="platform-copy-preset-desc">
          {t(active.descriptionKey, { defaultValue: active.fallbackDescription })}
        </span>
        <div className="flex flex-wrap items-center gap-3 text-foreground">
          <label className="flex items-center gap-1 cursor-pointer">
            <input type="checkbox" data-testid="platform-copy-include-title" checked={includeTitle} onChange={(e) => onIncludeTitleChange(e.target.checked)} />
            {t("editor.platformCopy.includeTitle", { defaultValue: "包含章名" })}
          </label>
          <label className="flex items-center gap-1 cursor-pointer">
            <input type="checkbox" data-testid="platform-copy-first-indent" checked={firstLineIndent} onChange={(e) => onFirstLineIndentChange(e.target.checked)} />
            {t("editor.platformCopy.firstLineIndent", { defaultValue: "首行全角缩进" })}
          </label>
          <label className="flex items-center gap-1 cursor-pointer">
            <input type="checkbox" data-testid="platform-copy-normalize-punct" checked={normalizePunctuation} onChange={(e) => onNormalizePunctuationChange(e.target.checked)} />
            {t("editor.platformCopy.normalizePunctuation", { defaultValue: "规范中文标点" })}
          </label>
        </div>
      </div>
    </div>
  )
}

function HygieneStatusStrip({
  wordCount,
  paragraphCount,
  stripped,
  leakReport,
  lexiconCount,
  desensitizedCount,
  t,
}: {
  readonly wordCount: number
  readonly paragraphCount: number
  readonly stripped: PlatformCopyStrippedStats
  readonly leakReport: ZeroMarkupLeakReport
  readonly lexiconCount: number
  readonly desensitizedCount: number
  readonly t: TFunction
}) {
  return (
    <div data-testid="platform-copy-hygiene-strip" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-3">
        <span data-testid="platform-copy-word-count" className="font-semibold text-foreground">
          {t("editor.platformCopy.wordCount", { defaultValue: "纯文本 {{words}} 字 · {{paragraphs}} 段", words: wordCount, paragraphs: paragraphCount })}
        </span>
        <span data-testid="platform-copy-stripped-summary" className="text-muted-foreground">
          {t("editor.platformCopy.strippedSummary", {
            defaultValue: "已剥离：Frontmatter {{fm}} · 注释 {{comments}} · 维基链 {{wiki}} · 标记 {{md}}",
            fm: stripped.frontmatter,
            comments: stripped.htmlComments,
            wiki: stripped.wikilinks,
            md: stripped.markdownMarkers,
          })}
        </span>
        {desensitizedCount > 0 ? (
          <span data-testid="platform-copy-desensitized-badge" className="rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary">
            {t("editor.platformCopy.desensitizedCount", { defaultValue: "副本已脱敏 {{count}} 处", count: desensitizedCount })}
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[11px] text-muted-foreground">
          {t("editor.platformCopy.offlineRules", { defaultValue: "本地离线词库 {{count}} 条", count: lexiconCount })}
        </span>
        <span
          data-testid="platform-copy-leak-status"
          data-clean={leakReport.clean ? "true" : "false"}
          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium ${
            leakReport.clean ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" : "bg-amber-500/15 text-amber-800 dark:text-amber-300"
          }`}
        >
          {leakReport.clean ? <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" /> : <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />}
          {leakReport.clean
            ? t("editor.platformCopy.zeroLeakOk", { defaultValue: "零标记泄漏" })
            : t("editor.platformCopy.leakFound", { defaultValue: "发现 {{count}} 处残余标记", count: leakReport.issues.length })}
        </span>
      </div>
    </div>
  )
}

function SensitiveHitRow({
  match,
  isDesensitized,
  onIgnoreToggle,
  onDesensitizeOne,
  t,
}: {
  readonly match: SensitiveWordMatch
  readonly isDesensitized: boolean
  readonly onIgnoreToggle: (id: string) => void
  readonly onDesensitizeOne: (id: string) => void
  readonly t: TFunction
}) {
  const isStrict = match.severity === "strict"
  return (
    <li data-testid={`platform-copy-hit-${match.severity}`} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2.5 py-1.5">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${isStrict ? "bg-destructive/15 text-destructive" : "bg-amber-500/15 text-amber-800 dark:text-amber-300"}`}>
            {isStrict ? t("editor.platformCopy.severityStrict", { defaultValue: "严禁" }) : t("editor.platformCopy.severityHighRisk", { defaultValue: "高风险" })}
          </span>
          <span className="font-semibold text-foreground">{match.word}</span>
          <span className="text-muted-foreground">→ {match.suggestion}</span>
          <span className="text-[11px] text-muted-foreground">L{match.line}:{match.column} · {match.category}</span>
        </div>
        <p className="truncate text-[11px] text-muted-foreground">{match.snippet}</p>
      </div>
      <div className="flex items-center gap-1.5">
        {isDesensitized ? (
          <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
            {t("editor.platformCopy.itemDesensitized", { defaultValue: "副本已脱敏" })}
          </span>
        ) : (
          <>
            <Button type="button" size="sm" variant="outline" data-testid={`platform-copy-desensitize-${match.id}`} disabled={match.ignored} onClick={() => onDesensitizeOne(match.id)}>
              {t("editor.platformCopy.desensitizeOne", { defaultValue: "脱敏副本" })}
            </Button>
            <Button type="button" size="sm" variant="ghost" data-testid={`platform-copy-ignore-${match.id}`} onClick={() => onIgnoreToggle(match.id)}>
              {match.ignored ? t("editor.platformCopy.unignoreOne", { defaultValue: "取消忽略" }) : t("editor.platformCopy.ignoreOne", { defaultValue: "忽略本处" })}
            </Button>
          </>
        )}
      </div>
    </li>
  )
}

function SensitiveHitsSection({
  baseScan,
  finalScan,
  desensitizedIds,
  onIgnoreToggle,
  onDesensitizeOne,
  onDesensitizeAll,
  onResetCopyBuffer,
  t,
}: {
  readonly baseScan: SensitiveScanReport
  readonly finalScan: SensitiveScanReport
  readonly desensitizedIds: ReadonlySet<string>
  readonly onIgnoreToggle: (id: string) => void
  readonly onDesensitizeOne: (id: string) => void
  readonly onDesensitizeAll: () => void
  readonly onResetCopyBuffer: () => void
  readonly t: TFunction
}) {
  return (
    <div data-testid="platform-copy-sensitive-panel" className="rounded-md border border-border bg-muted/20 p-3 text-xs space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground flex items-center gap-1.5">
          {finalScan.hasStrictHits ? <ShieldAlert className="h-4 w-4 text-destructive" aria-hidden="true" /> : <ShieldCheck className="h-4 w-4 text-emerald-600" aria-hidden="true" />}
          {t("editor.platformCopy.sensitiveTitle", { defaultValue: "纯规则只读敏感词预检" })}
          <span className="font-normal text-muted-foreground">({finalScan.durationMs}ms)</span>
        </span>
        <div className="flex items-center gap-1.5">
          {finalScan.activeMatches.length > 0 ? (
            <Button type="button" size="sm" variant="secondary" data-testid="platform-copy-desensitize-all" onClick={onDesensitizeAll}>
              <Sparkles className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {t("editor.platformCopy.desensitizeAll", { defaultValue: "一键脱敏待复制副本" })}
            </Button>
          ) : null}
          {desensitizedIds.size > 0 ? (
            <Button type="button" size="sm" variant="outline" data-testid="platform-copy-reset-desensitize" onClick={onResetCopyBuffer}>
              <RotateCcw className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {t("editor.platformCopy.resetCopy", { defaultValue: "还原副本" })}
            </Button>
          ) : null}
        </div>
      </div>

      {finalScan.hasStrictHits ? (
        <div data-testid="platform-copy-strict-blocker" role="alert" className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-destructive">
          {t("editor.platformCopy.strictBlocked", {
            defaultValue: "检测到 {{count}} 处严禁级敏感词，已暂停直接复制。请显式点击脱敏复制副本或忽略单处命中（绝不改动正式正文）。",
            count: finalScan.strictCount,
          })}
        </div>
      ) : null}

      {baseScan.matches.length === 0 ? (
        <p data-testid="platform-copy-sensitive-clean" className="text-emerald-700 dark:text-emerald-400">
          {t("editor.platformCopy.sensitiveClean", { defaultValue: "未命中严禁或高风险词条，可直接复制发布。" })}
        </p>
      ) : (
        <ul data-testid="platform-copy-hit-list" className="max-h-40 space-y-1.5 overflow-y-auto">
          {baseScan.matches.map((match) => (
            <SensitiveHitRow
              key={match.id}
              match={match}
              isDesensitized={desensitizedIds.has(match.id)}
              onIgnoreToggle={onIgnoreToggle}
              onDesensitizeOne={onDesensitizeOne}
              t={t}
            />
          ))}
        </ul>
      )}
    </div>
  )
}

function usePlatformCopyBuffer(
  chapterMarkdown: string,
  chapterTitle: string | undefined,
  defaultPreset: PlatformCopyPresetId,
  customSensitiveEntries: readonly SensitiveLexiconEntry[] | undefined,
) {
  const [presetId, setPresetId] = useState<PlatformCopyPresetId>(defaultPreset)
  const [includeTitle, setIncludeTitle] = useState(PLATFORM_COPY_PRESETS[defaultPreset].includeTitleByDefault)
  const [firstLineIndent, setFirstLineIndent] = useState(PLATFORM_COPY_PRESETS[defaultPreset].firstLineIndent)
  const [normalizePunctuation, setNormalizePunctuation] = useState(PLATFORM_COPY_PRESETS[defaultPreset].normalizeChinesePunctuation)
  const [ignoredIds, setIgnoredIds] = useState<Set<string>>(() => new Set())
  const [desensitizedIds, setDesensitizedIds] = useState<Set<string>>(() => new Set())
  const [copiedRecently, setCopiedRecently] = useState(false)

  useEffect(() => {
    setIgnoredIds(new Set())
    setDesensitizedIds(new Set())
    setCopiedRecently(false)
  }, [chapterMarkdown, presetId, includeTitle, firstLineIndent, normalizePunctuation])

  const formatted = useMemo(
    () =>
      formatChapterForPlatformCopy(chapterMarkdown, {
        preset: presetId,
        chapterTitle,
        includeTitle,
        firstLineIndent,
        normalizeChinesePunctuation: normalizePunctuation,
      }),
    [chapterMarkdown, chapterTitle, firstLineIndent, includeTitle, normalizePunctuation, presetId],
  )
  const baseScan = useMemo(
    () => scanSensitiveWords(formatted.plainText, { customEntries: customSensitiveEntries, ignoredIds }),
    [customSensitiveEntries, formatted.plainText, ignoredIds],
  )
  const copyBuffer = useMemo(() => {
    if (desensitizedIds.size === 0) {
      return { text: formatted.plainText, appliedCount: 0, appliedIds: [] as readonly string[] }
    }
    return applySafeDesensitizeSuggestion(formatted.plainText, baseScan.matches, { targetMatchIds: desensitizedIds })
  }, [baseScan.matches, desensitizedIds, formatted.plainText])

  const shiftedIgnoredIds = useMemo(
    () => computeShiftedIgnoredIds(baseScan.matches, copyBuffer.appliedIds),
    [baseScan.matches, copyBuffer.appliedIds],
  )
  const finalScan = useMemo(
    () => scanSensitiveWords(copyBuffer.text, { customEntries: customSensitiveEntries, ignoredIds: shiftedIgnoredIds }),
    [copyBuffer.text, customSensitiveEntries, shiftedIgnoredIds],
  )
  const finalLeakReport = useMemo(() => verifyZeroMarkupLeak(copyBuffer.text), [copyBuffer.text])
  const finalWordCount = useMemo(() => copyBuffer.text.replace(/[\s\u3000]+/g, "").length, [copyBuffer.text])

  function handlePresetChange(next: PlatformCopyPresetId) {
    const preset = PLATFORM_COPY_PRESETS[next]
    setPresetId(next)
    setIncludeTitle(preset.includeTitleByDefault)
    setFirstLineIndent(preset.firstLineIndent)
    setNormalizePunctuation(preset.normalizeChinesePunctuation)
  }

  return {
    presetId,
    includeTitle,
    firstLineIndent,
    normalizePunctuation,
    desensitizedIds,
    copiedRecently,
    formatted,
    baseScan,
    copyBuffer,
    finalScan,
    finalLeakReport,
    finalWordCount,
    setIncludeTitle,
    setFirstLineIndent,
    setNormalizePunctuation,
    setCopiedRecently,
    handlePresetChange,
    toggleIgnore: (id: string) =>
      setIgnoredIds((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      }),
    desensitizeOne: (id: string) => setDesensitizedIds((prev) => new Set(prev).add(id)),
    desensitizeAll: () =>
      setDesensitizedIds((prev) => {
        const next = new Set(prev)
        for (const hit of baseScan.activeMatches) next.add(hit.id)
        return next
      }),
    resetCopyBuffer: () => setDesensitizedIds(new Set()),
  }
}

export function PlatformCopyDialog({
  open,
  onOpenChange,
  chapterMarkdown,
  chapterTitle,
  defaultPreset = "fanqie",
  customSensitiveEntries,
  onCopied,
}: PlatformCopyDialogProps) {
  const { t } = useTranslation()
  const state = usePlatformCopyBuffer(chapterMarkdown, chapterTitle, defaultPreset, customSensitiveEntries)
  const highlightedPreview = useMemo(
    () => buildHighlightedNodes(state.copyBuffer.text, state.finalScan.activeMatches),
    [state.copyBuffer.text, state.finalScan.activeMatches],
  )
  const lexiconCount = DEFAULT_SENSITIVE_LEXICON.length + (customSensitiveEntries?.length ?? 0)
  const copyBlocked = state.finalScan.hasStrictHits || state.copyBuffer.text.length === 0

  async function handleCopy() {
    if (copyBlocked) return
    const ok = await copyTextToClipboard(state.copyBuffer.text, state.presetId, state.finalWordCount, t)
    if (!ok) return
    state.setCopiedRecently(true)
    onCopied?.({
      preset: state.presetId,
      wordCount: state.finalWordCount,
      desensitizedCount: state.copyBuffer.appliedCount,
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="platform-copy-dialog" className="flex max-h-[88vh] flex-col gap-3 overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <ClipboardCopy className="h-4 w-4" aria-hidden="true" />
            {t("editor.platformCopy.title", { defaultValue: "一键复制平台直发纯文本" })}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {t("editor.platformCopy.subtitle", {
              defaultValue: "纯本地只读转换：自动剥离 Frontmatter、注释与 Markdown 标记；任何脱敏仅作用于待复制副本，绝不修改正式正文。",
            })}
          </DialogDescription>
        </DialogHeader>

        <PresetControlsBar
          presetId={state.presetId}
          includeTitle={state.includeTitle}
          firstLineIndent={state.firstLineIndent}
          normalizePunctuation={state.normalizePunctuation}
          onPresetChange={state.handlePresetChange}
          onIncludeTitleChange={state.setIncludeTitle}
          onFirstLineIndentChange={state.setFirstLineIndent}
          onNormalizePunctuationChange={state.setNormalizePunctuation}
          t={t}
        />

        <HygieneStatusStrip
          wordCount={state.finalWordCount}
          paragraphCount={state.formatted.paragraphCount}
          stripped={state.formatted.stripped}
          leakReport={state.finalLeakReport}
          lexiconCount={lexiconCount}
          desensitizedCount={state.copyBuffer.appliedCount}
          t={t}
        />

        <SensitiveHitsSection
          baseScan={state.baseScan}
          finalScan={state.finalScan}
          desensitizedIds={state.desensitizedIds}
          onIgnoreToggle={state.toggleIgnore}
          onDesensitizeOne={state.desensitizeOne}
          onDesensitizeAll={state.desensitizeAll}
          onResetCopyBuffer={state.resetCopyBuffer}
          t={t}
        />

        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{t("editor.platformCopy.previewTitle", { defaultValue: "只读纯文本副本预览" })}</span>
            <span>{t("editor.platformCopy.readOnlyNotice", { defaultValue: "只读副本 · 不回写正式章节文件" })}</span>
          </div>
          <pre
            data-testid="platform-copy-preview"
            className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-3 font-sans text-xs leading-relaxed text-foreground"
          >
            {highlightedPreview}
          </pre>
        </div>

        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" data-testid="platform-copy-close" onClick={() => onOpenChange(false)}>
            {t("editor.platformCopy.close", { defaultValue: "关闭" })}
          </Button>
          <Button
            type="button"
            data-testid="platform-copy-submit"
            disabled={copyBlocked}
            onClick={() => {
              void handleCopy()
            }}
          >
            {state.copiedRecently ? <Check className="mr-1.5 h-4 w-4" aria-hidden="true" /> : <ClipboardCopy className="mr-1.5 h-4 w-4" aria-hidden="true" />}
            {state.copiedRecently
              ? t("editor.platformCopy.copiedButton", { defaultValue: "已复制直发纯文本" })
              : t("editor.platformCopy.copyButton", { defaultValue: "复制直发纯文本（{{words}} 字）", words: state.finalWordCount })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
