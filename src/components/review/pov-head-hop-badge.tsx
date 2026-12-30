// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * pov-head-hop-badge.tsx — 场景级第三人称有限视角 POV 防「头跳（Head-Hopping）」只读审校徽章区（Issue #199.4）。
 *
 * 严格边界：
 *   1. 独立 React.lazy 轻量分区：零静态导入 `src/lib/novel/canon/**`、`secrecy-locks.ts` 或 `cast-pov-balance.ts`；
 *   2. 严格只读 P1/P2 建议：绝不阻塞保存、绝不自动改写正文、绝不覆盖 P0 Consistency 门控；
 *   3. 固定展示「词面规则扫描，需人工复核」声明（经 i18n 键值渲染，源码零硬编码中文与微像素字号）。
 */

import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, CheckCircle2, Eye, RefreshCw, ShieldAlert } from "lucide-react"

import {
  detectPovHeadHopping,
  type PovHeadHopConfidence,
  type PovHeadHopFinding,
  type PovHeadHopReport,
  type PovHeadHopSeverity,
  type PovResolutionSource,
  type PovSceneSummary,
} from "@/lib/novel/review"

export interface PovHeadHopBadgeProps {
  readonly content: string
  readonly chapterNumber?: number
  readonly chapterTitle?: string
  readonly initialPovCharacter?: string
  readonly knownCharacters?: readonly string[]
  readonly characterAliases?: Readonly<Record<string, readonly string[]>>
  readonly initialResetPovOnSceneBreak?: boolean
  readonly onJumpToLine?: (lineNumber: number) => void
}

const CONFIDENCE_DEFAULT_LABELS: Readonly<Record<PovHeadHopConfidence, string>> = {
  high: "High",
  medium: "Medium",
  low: "Low",
}

const CONFIDENCE_BADGE_CLASSES: Readonly<Record<PovHeadHopConfidence, string>> = {
  high: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  medium: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  low: "bg-muted text-muted-foreground",
}

const SEVERITY_BADGE_CLASSES: Readonly<Record<PovHeadHopSeverity, string>> = {
  P1: "bg-amber-500/20 text-amber-800 dark:text-amber-200",
  P2: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
}

const POV_SOURCE_DEFAULT_LABELS: Readonly<Record<PovResolutionSource, string>> = {
  explicit: "Assigned",
  scene_override: "Override",
  inferred: "Inferred",
  unresolved: "Unresolved",
}

function PovSceneRibbon({ scenes }: { readonly scenes: readonly PovSceneSummary[] }) {
  const { t } = useTranslation()
  if (scenes.length === 0) return null
  return (
    <div
      data-testid="pov-head-hop-scene-list"
      className="flex flex-wrap items-center gap-1.5"
    >
      {scenes.map((scene) => (
        <span
          key={scene.sceneIndex}
          data-testid={`pov-head-hop-scene-${scene.sceneIndex}`}
          data-pov-character={scene.povCharacter ?? ""}
          data-pov-source={scene.povSource}
          className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/80 px-2 py-0.5 text-[0.6875rem] text-foreground"
        >
          <span className="font-mono text-muted-foreground">S{scene.sceneIndex}</span>
          <span className="font-medium">
            {scene.povCharacter ??
              t("reviewCenter.povHeadHop.unresolvedPov", { defaultValue: "Auto (Unresolved)" })}
          </span>
          <span className="text-muted-foreground">
            (
            {t(`reviewCenter.povHeadHop.source.${scene.povSource}`, {
              defaultValue: POV_SOURCE_DEFAULT_LABELS[scene.povSource],
            })}
            )
          </span>
        </span>
      ))}
    </div>
  )
}

function PovFindingCard({
  finding,
  index,
  onJumpToLine,
}: {
  readonly finding: PovHeadHopFinding
  readonly index: number
  readonly onJumpToLine?: (lineNumber: number) => void
}) {
  const { t } = useTranslation()
  const confidencePct = Math.round(finding.confidenceScore * 100)
  return (
    <li
      data-testid={`pov-head-hop-finding-${index}`}
      data-severity={finding.severity}
      data-line={finding.lineNumber}
      data-scene={finding.sceneIndex}
      className="rounded-md border border-border/70 bg-background/80 p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`rounded px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold ${SEVERITY_BADGE_CLASSES[finding.severity]}`}
          >
            {finding.severity}
          </span>
          <span className="font-mono text-[0.6875rem] text-muted-foreground">
            S{finding.sceneIndex} · L{finding.lineNumber}
          </span>
          <span className="font-medium text-foreground">
            {t("reviewCenter.povHeadHop.findingHeadline", {
              intruder: finding.intrudingCharacter,
              verb: finding.matchedMentalVerb,
              pov: finding.activePovCharacter,
              defaultValue: `${finding.intrudingCharacter} -> "${finding.matchedMentalVerb}" (POV: ${finding.activePovCharacter})`,
            })}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <span
            data-testid={`pov-head-hop-confidence-${index}`}
            className={`rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${CONFIDENCE_BADGE_CLASSES[finding.confidence]}`}
          >
            {t(`reviewCenter.povHeadHop.confidence.${finding.confidence}`, {
              pct: confidencePct,
              defaultValue: `${CONFIDENCE_DEFAULT_LABELS[finding.confidence]} ${confidencePct}%`,
            })}
          </span>
          {onJumpToLine ? (
            <button
              type="button"
              data-testid={`pov-head-hop-jump-${index}`}
              onClick={() => onJumpToLine(finding.lineNumber)}
              className="rounded border border-border px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground transition-colors qm-hover"
            >
              {t("reviewCenter.povHeadHop.jumpToLine", {
                line: finding.lineNumber,
                defaultValue: `L${finding.lineNumber}`,
              })}
            </button>
          ) : null}
        </div>
      </div>

      <p
        data-testid={`pov-head-hop-excerpt-${index}`}
        className="mt-1.5 rounded bg-muted/50 px-2 py-1 font-mono text-[0.6875rem] text-foreground/90"
      >
        {finding.excerpt}
      </p>
    </li>
  )
}

function PovFindingsBody({
  hasContent,
  report,
  onJumpToLine,
}: {
  readonly hasContent: boolean
  readonly report: PovHeadHopReport
  readonly onJumpToLine?: (lineNumber: number) => void
}) {
  const { t } = useTranslation()

  if (!hasContent) {
    return (
      <div
        data-testid="pov-head-hop-empty-content"
        className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground"
      >
        {t("reviewCenter.povHeadHop.emptyContent", {
          defaultValue: "No chapter text available for POV head-hopping scan.",
        })}
      </div>
    )
  }

  if (report.findings.length === 0) {
    return (
      <div
        data-testid="pov-head-hop-clean"
        className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
      >
        <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          {t("reviewCenter.povHeadHop.cleanState", {
            scenes: report.sceneCount,
            defaultValue: `No non-POV mental verb intrusions detected across ${report.sceneCount} scene(s).`,
          })}
        </span>
      </div>
    )
  }

  return (
    <ul data-testid="pov-head-hop-findings-list" className="space-y-2">
      {report.findings.map((finding, idx) => (
        <PovFindingCard
          key={finding.id}
          finding={finding}
          index={idx}
          onJumpToLine={onJumpToLine}
        />
      ))}
    </ul>
  )
}

function PovBadgeHeader({
  chapterNumber,
  chapterTitle,
  onRescan,
}: {
  readonly chapterNumber?: number
  readonly chapterTitle?: string
  readonly onRescan: () => void
}) {
  const { t } = useTranslation()
  return (
    <header className="flex flex-wrap items-start justify-between gap-2">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Eye className="h-4 w-4 text-primary" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-foreground">
            {t("reviewCenter.povHeadHop.title", {
              defaultValue: "Third-Person Limited POV Head-Hopping Check",
            })}
          </h3>
          <span
            data-testid="pov-head-hop-readonly-badge"
            className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[0.6875rem] font-medium text-emerald-700 dark:text-emerald-300"
          >
            {t("reviewCenter.povHeadHop.readOnlyBadge", {
              defaultValue: "Read-Only Advisory",
            })}
          </span>
          <span
            data-testid="pov-head-hop-priority-badge"
            className="rounded-full bg-muted px-2 py-0.5 text-[0.6875rem] font-medium text-muted-foreground"
          >
            {t("reviewCenter.povHeadHop.priorityBadge", {
              defaultValue: "P1/P2 · Zero-LLM",
            })}
          </span>
        </div>
        {chapterNumber !== undefined || chapterTitle ? (
          <p className="text-xs text-muted-foreground">
            {t("reviewCenter.povHeadHop.chapterContext", {
              chapter: chapterNumber ?? "",
              title: chapterTitle ?? "",
              defaultValue:
                chapterNumber !== undefined
                  ? `Ch.${chapterNumber}${chapterTitle ? ` · ${chapterTitle}` : ""}`
                  : chapterTitle ?? "",
            })}
          </p>
        ) : null}
      </div>

      <button
        type="button"
        data-testid="pov-head-hop-scan-btn"
        onClick={onRescan}
        className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors qm-hover"
      >
        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
        <span>
          {t("reviewCenter.povHeadHop.scanAction", {
            defaultValue: "Scan POV",
          })}
        </span>
      </button>
    </header>
  )
}

function PovControlBar({
  povCharacter,
  resetPovOnSceneBreak,
  quickCharacters,
  onPovChange,
  onResetToggle,
}: {
  readonly povCharacter: string
  readonly resetPovOnSceneBreak: boolean
  readonly quickCharacters: readonly string[]
  readonly onPovChange: (value: string) => void
  readonly onResetToggle: (checked: boolean) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span>
            {t("reviewCenter.povHeadHop.povLabel", {
              defaultValue: "POV Character",
            })}
          </span>
          <input
            type="text"
            value={povCharacter}
            onChange={(e) => onPovChange(e.target.value)}
            placeholder={t("reviewCenter.povHeadHop.povPlaceholder", {
              defaultValue: "Auto-infer from scene opening",
            })}
            data-testid="pov-head-hop-pov-input"
            className="w-44 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground/70"
          />
        </label>

        <button
          type="button"
          data-testid="pov-head-hop-pov-auto"
          onClick={() => onPovChange("")}
          className={`rounded-md border px-2 py-1 text-[0.6875rem] transition-colors ${
            povCharacter.trim().length === 0
              ? "border-primary/40 bg-primary/10 font-medium text-foreground"
              : "border-border text-muted-foreground qm-hover"
          }`}
        >
          {t("reviewCenter.povHeadHop.autoInferBtn", { defaultValue: "Auto Infer" })}
        </button>

        <label className="ml-auto inline-flex items-center gap-1.5 text-[0.6875rem] text-muted-foreground">
          <input
            type="checkbox"
            checked={resetPovOnSceneBreak}
            onChange={(e) => onResetToggle(e.target.checked)}
            data-testid="pov-head-hop-reset-toggle"
            className="rounded border-border"
          />
          <span>
            {t("reviewCenter.povHeadHop.resetOnSceneBreak", {
              defaultValue: "Reset POV on scene break",
            })}
          </span>
        </label>
      </div>

      {quickCharacters.length > 0 ? (
        <div
          data-testid="pov-head-hop-quick-characters"
          className="flex flex-wrap items-center gap-1.5"
        >
          <span className="text-[0.6875rem] text-muted-foreground">
            {t("reviewCenter.povHeadHop.quickSelectLabel", { defaultValue: "Switch POV:" })}
          </span>
          {quickCharacters.map((name, idx) => {
            const selected = povCharacter.trim() === name
            return (
              <button
                key={name}
                type="button"
                data-testid={`pov-head-hop-char-${idx}`}
                data-character={name}
                aria-pressed={selected}
                onClick={() => onPovChange(name)}
                className={`rounded-full border px-2 py-0.5 text-[0.6875rem] transition-colors ${
                  selected
                    ? "border-primary bg-primary/15 font-medium text-foreground"
                    : "border-border bg-background/70 text-muted-foreground qm-hover"
                }`}
              >
                {name}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

export function PovHeadHopBadge({
  content,
  chapterNumber,
  chapterTitle,
  initialPovCharacter = "",
  knownCharacters,
  characterAliases,
  initialResetPovOnSceneBreak = true,
  onJumpToLine,
}: PovHeadHopBadgeProps) {
  const { t } = useTranslation()
  const [povCharacter, setPovCharacter] = useState(initialPovCharacter)
  const [resetPovOnSceneBreak, setResetPovOnSceneBreak] = useState(initialResetPovOnSceneBreak)
  const [scanRevision, setScanRevision] = useState(0)

  const hasContent = content.trim().length > 0

  const report = useMemo(() => {
    void scanRevision
    return detectPovHeadHopping(content, {
      povCharacter: povCharacter.trim() || undefined,
      knownCharacters,
      characterAliases,
      resetPovOnSceneBreak,
    })
  }, [content, povCharacter, knownCharacters, characterAliases, resetPovOnSceneBreak, scanRevision])

  const quickCharacters = useMemo(() => {
    const merged = new Set<string>()
    if (knownCharacters) {
      for (const name of knownCharacters) {
        const trimmed = name.trim()
        if (trimmed) merged.add(trimmed)
      }
    }
    for (const name of report.detectedCharacters) {
      if (name.trim()) merged.add(name.trim())
    }
    return Array.from(merged).slice(0, 8)
  }, [knownCharacters, report.detectedCharacters])

  return (
    <section
      data-testid="pov-head-hop-badge"
      data-scan-revision={scanRevision}
      className="space-y-3 rounded-lg border border-border/70 bg-card/60 p-3.5"
    >
      <PovBadgeHeader
        chapterNumber={chapterNumber}
        chapterTitle={chapterTitle}
        onRescan={() => setScanRevision((prev) => prev + 1)}
      />

      <div
        data-testid="pov-head-hop-manual-notice"
        className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[0.6875rem] text-amber-800 dark:text-amber-200"
      >
        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          {t("reviewCenter.povHeadHop.manualReviewNotice", {
            defaultValue:
              "Lexical rule scan — manual review required. Advisory only; never blocks save, mutates text, or overrides P0 Consistency.",
          })}
        </span>
      </div>

      <PovControlBar
        povCharacter={povCharacter}
        resetPovOnSceneBreak={resetPovOnSceneBreak}
        quickCharacters={quickCharacters}
        onPovChange={setPovCharacter}
        onResetToggle={setResetPovOnSceneBreak}
      />

      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        <span data-testid="pov-head-hop-scene-count">
          {t("reviewCenter.povHeadHop.sceneCount", {
            count: report.sceneCount,
            defaultValue: `Scenes: ${report.sceneCount}`,
          })}
        </span>
        <span
          data-testid="pov-head-hop-finding-count"
          className={
            report.totalFindings > 0
              ? "inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-300"
              : "inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300"
          }
        >
          {report.totalFindings > 0 ? (
            <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
          ) : null}
          {t("reviewCenter.povHeadHop.findingCount", {
            total: report.totalFindings,
            p1: report.p1Count,
            p2: report.p2Count,
            defaultValue: `Alerts: ${report.totalFindings} (P1: ${report.p1Count}, P2: ${report.p2Count})`,
          })}
        </span>
      </div>

      <PovSceneRibbon scenes={report.scenes} />

      <PovFindingsBody
        hasContent={hasContent}
        report={report}
        onJumpToLine={onJumpToLine}
      />
    </section>
  )
}
