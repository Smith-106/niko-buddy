/**
 * context-pack-replay-panel.tsx — ContextPack 决策回放面板 (Roadmap Batch C6)
 *
 * 纯展示组件 (零副作用 / 零 I/O / 零状态变更)：输入单个 prop `pack`
 * (ContextPack，或其可序列化子集)，把一次 buildContextPack 的「决策轨迹」
 * 回放到三段时间线分区 + 运行时定制诊断区。
 *
 * MIT License — independently implemented.
 */
import { useState } from "react"
import type {
  ContextPack,
  ContextPackRuntimeDiagnostics,
  RetrievalFunnelStageSnapshot,
} from "@/lib/novel/context"
import type { ContextUsage } from "@/lib/context-usage"
import { ChevronRight, FileText } from "lucide-react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { deriveContextPackFunnelStages, RetrievalFunnelCard } from "./retrieval-funnel-card"

export type GateStatus = "PASS" | "WARN"
export interface GateVerdict { key: "consistency" | "anti_ai"; label: string; status: GateStatus; reason: string }
export interface RetrievalSourceEntry { key: string; label: string; selected: boolean; excerpt: string }
interface PackReplay {
  sources: RetrievalSourceEntry[]
  gates: GateVerdict[]
  hasGaps: boolean
  gapNotes: string[]
  usage: ContextUsage | null
  assemblyExcerpt: string
  runtimeDiagnostics: ContextPackRuntimeDiagnostics | null
}

const SOURCE_DEFS: { key: string; labelKey: string; scalar: boolean }[] = [
  { key: "searchResults", labelKey: "novel.replay.sources.searchResults", scalar: true },
  { key: "graphSearchResults", labelKey: "novel.replay.sources.graphSearchResults", scalar: true },
  { key: "relatedChapters", labelKey: "novel.replay.sources.relatedChapters", scalar: true },
  { key: "references", labelKey: "novel.replay.sources.references", scalar: true },
  { key: "communitySummaries", labelKey: "novel.replay.sources.communitySummaries", scalar: true },
  { key: "recentSummaries", labelKey: "novel.replay.sources.recentSummaries", scalar: false },
  { key: "recentChapterContents", labelKey: "novel.replay.sources.recentChapterContents", scalar: false },
]

function asText(value: unknown): string {
  if (typeof value === "string") return value
  if (value === null || value === undefined) return ""
  return String(value)
}

function clipPreview(text: string, max = 160): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, max)}…`
}

export function buildPackReplay(pack: ContextPack | undefined | null): PackReplay {
  if (!pack) {
    return { sources: [], gates: [], hasGaps: false, gapNotes: [], usage: null, assemblyExcerpt: "", runtimeDiagnostics: null }
  }
  const sources: RetrievalSourceEntry[] = SOURCE_DEFS.map(({ key, labelKey, scalar }) => {
    const label = i18n.t(labelKey)
    const raw = (pack as unknown as Record<string, unknown>)[key]
    if (!scalar && Array.isArray(raw)) {
      const text = raw.filter((v): v is string => typeof v === "string").join(" / ")
      return { key, label, selected: text.length > 0, excerpt: clipPreview(text) }
    }
    const text = asText(raw)
    return { key, label, selected: text.length > 0, excerpt: clipPreview(text) }
  })

  const gapNotes: string[] = (pack.gaps ?? []).map(
    (g) => `[${g.type}/${g.reason}] ${g.ref}: retained ${g.retainedLength}/${g.originalLength} chars`,
  )
  const hasGaps = gapNotes.length > 0

  const consistencyCore: [string, string][] = [
    ["timeline", "novel.replay.coreFields.timeline"],
    ["characterStates", "novel.replay.coreFields.characterStates"],
    ["canonRules", "novel.replay.coreFields.canonRules"],
    ["relatedSettings", "novel.replay.coreFields.relatedSettings"],
  ]
  const missingCore: string[] = []
  for (const [field, labelKey] of consistencyCore) {
    if (!((pack as unknown as Record<string, unknown>)[field] as string | undefined)?.trim()) {
      missingCore.push(i18n.t(labelKey))
    }
  }
  const consistencyGate: GateVerdict = {
    key: "consistency",
    label: i18n.t("novel.replay.gates.consistency"),
    status: missingCore.length === 0 ? "PASS" : "WARN",
    reason: missingCore.length === 0
      ? i18n.t("novel.replay.gateReason.consistencyPass")
      : i18n.t("novel.replay.gateReason.consistencyWarn", { missing: missingCore.join(" / ") }),
  }

  const styleSignal =
    Boolean(pack.writingStyle?.trim()) ||
    Boolean(pack.voiceStyleGuide?.trim()) ||
    (pack.styleExemplars && pack.styleExemplars.length > 0)
  const antiAiGate: GateVerdict = {
    key: "anti_ai",
    label: i18n.t("novel.replay.gates.anti_ai"),
    status: styleSignal ? "PASS" : "WARN",
    reason: styleSignal
      ? i18n.t("novel.replay.gateReason.antiAiPass")
      : i18n.t("novel.replay.gateReason.antiAiWarn"),
  }

  return {
    sources,
    gates: [consistencyGate, antiAiGate],
    hasGaps,
    gapNotes,
    usage: pack.contextUsage ?? null,
    assemblyExcerpt: buildAssemblyExcerpt(pack),
    runtimeDiagnostics: pack.runtimeDiagnostics ?? null,
  }
}

function buildAssemblyExcerpt(pack: ContextPack): string {
  const sections: string[] = []
  if (pack.chapterGoal?.trim()) {
    sections.push(i18n.t("novel.replay.excerpt.chapterGoal", { value: pack.chapterGoal.trim() }))
  }
  if (pack.previousChapterEnding?.trim()) {
    sections.push(i18n.t("novel.replay.excerpt.previousChapterEnding", { value: pack.previousChapterEnding.trim() }))
  }
  if (pack.mustDo?.trim()) {
    sections.push(i18n.t("novel.replay.excerpt.mustDo", { value: pack.mustDo.trim() }))
  }
  if (pack.mustAvoid?.trim()) {
    sections.push(i18n.t("novel.replay.excerpt.mustAvoid", { value: pack.mustAvoid.trim() }))
  }
  if (sections.length === 0) return ""
  return clipPreview(sections.join("\n"), 420)
}

function ReplayRuntimeDiagnosticsSection({
  diagnostics,
}: {
  diagnostics: ContextPackRuntimeDiagnostics
}) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="replay-runtime-diagnostics"
      className="space-y-2 rounded-lg bg-muted/25 p-3 text-xs"
    >
      <ZoneTitle>{t("novel.replay.zoneRuntimeDiagnostics")}</ZoneTitle>
      <div className="flex flex-wrap gap-1.5 text-muted-foreground">
        {diagnostics.activeCraftPresetId ? (
          <span className="rounded bg-primary/10 px-2 py-0.5 text-primary" data-testid="replay-diag-preset">
            {t("novel.replay.diagPreset", { id: diagnostics.activeCraftPresetId })}
          </span>
        ) : null}
        {typeof diagnostics.bookRulesActive === "boolean" ? (
          <span className="rounded bg-muted px-2 py-0.5" data-testid="replay-diag-book-rules">
            {diagnostics.bookRulesActive
              ? t("novel.replay.diagBookRulesActive")
              : t("novel.replay.diagBookRulesInactive")}
          </span>
        ) : null}
        {diagnostics.deAiSource ? (
          <span className="rounded bg-muted px-2 py-0.5" data-testid="replay-diag-deai">
            {t("novel.replay.diagDeAi", {
              source: diagnostics.deAiSkillName
                ? `${diagnostics.deAiSource} (${diagnostics.deAiSkillName})`
                : diagnostics.deAiSource,
              overrides: diagnostics.deAiTieredOverrideCount ?? 0,
            })}
          </span>
        ) : null}
      </div>
      {diagnostics.runtimeSkills ? (
        <div className="space-y-1 text-muted-foreground" data-testid="replay-diag-skills">
          <div className="tabular-nums">
            {t("novel.replay.diagSkillBudget", {
              used: diagnostics.runtimeSkills.usedTokens,
              budget: diagnostics.runtimeSkills.budgetTokens,
            })}
          </div>
          {diagnostics.runtimeSkills.loadedNames.length > 0 ? (
            <div className="break-words">
              <strong className="text-foreground">{t("novel.replay.diagSkillLoaded")}</strong>
              {diagnostics.runtimeSkills.loadedNames.join(", ")}
            </div>
          ) : null}
          {diagnostics.runtimeSkills.missingNames.length > 0 ? (
            <div className="break-words text-warning-foreground">
              <strong>{t("novel.replay.diagSkillMissing")}</strong>
              {diagnostics.runtimeSkills.missingNames.join(", ")}
            </div>
          ) : null}
          {diagnostics.runtimeSkills.truncatedNames.length > 0 ? (
            <div className="break-words text-warning-foreground">
              <strong>{t("novel.replay.diagSkillTruncated")}</strong>
              {diagnostics.runtimeSkills.truncatedNames.join(", ")}
            </div>
          ) : null}
          {diagnostics.runtimeSkills.droppedNames.length > 0 ? (
            <div className="break-words text-destructive">
              <strong>{t("novel.replay.diagSkillDropped")}</strong>
              {diagnostics.runtimeSkills.droppedNames.join(", ")}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

interface ContextPackReplayPanelProps {
  pack: ContextPack | null
  title?: string
  funnelStages?: readonly RetrievalFunnelStageSnapshot[]
  expectedEvidenceIds?: readonly string[]
  defaultExpanded?: boolean
}

function ContextPackReplayBody({
  replay,
  resolvedFunnelStages,
  resolvedExpectedIds,
}: {
  replay: PackReplay
  resolvedFunnelStages: readonly RetrievalFunnelStageSnapshot[]
  resolvedExpectedIds?: readonly string[]
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-3.5">
      <ZoneTitle>{t("novel.replay.zoneSources")}</ZoneTitle>
      <div className="divide-y divide-border/60 rounded-lg border border-border/60 bg-background/60">
        {replay.sources.map((s) => (
          <details key={s.key} className="group px-3 py-2" data-testid={`source-${s.key}`}>
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2" data-testid={`source-toggle-${s.key}`}>
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium ${s.selected ? "bg-success/15 text-success-foreground" : "bg-muted text-muted-foreground"}`}
                  data-source-status={s.key}
                >
                  {s.selected ? t("novel.replay.selected") : t("novel.replay.unselected")}
                </span>
                <span className="truncate">
                  {s.label}
                  <span className="sr-only">{`${s.label} ${s.key}`}</span>
                </span>
              </span>
              <span className="text-xs text-muted-foreground" aria-hidden="true">▸</span>
            </summary>
            <p className="mt-2 border-t border-border/50 pt-2 text-xs leading-5 text-muted-foreground break-words" data-source-detail={s.key}>
              {s.selected ? s.excerpt || t("novel.replay.selectedEmptyPreview") : t("novel.replay.notInjected")}
            </p>
          </details>
        ))}
      </div>

      <ZoneTitle>{t("novel.replay.zoneGates")}</ZoneTitle>
      <div className="divide-y divide-border/60 rounded-lg border border-border/60 bg-background/60">
        {replay.gates.map((g) => (
          <div key={g.key} className="flex items-start justify-between gap-2 px-3 py-2" data-gate={g.key}>
            <div className="min-w-0">
              <div className="font-medium">
                {g.label}<span className="sr-only">({g.key})</span>
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">{g.reason}</div>
            </div>
            <span
              data-testid={`gate-${g.key}`}
              className={`shrink-0 rounded px-2 py-0.5 font-semibold ${g.status === "PASS" ? "bg-success/15 text-success-foreground" : "bg-warning/15 text-warning-foreground"}`}
            >
              {g.status === "PASS" ? t("novel.replay.gatePass") : t("novel.replay.gateWarn")}
              <span className="sr-only">{g.status}</span>
            </span>
          </div>
        ))}
      </div>

      <ZoneTitle>{t("novel.replay.zoneAssembly")}</ZoneTitle>
      {replay.assemblyExcerpt ? (
        <pre className="whitespace-pre-wrap break-words rounded-lg bg-muted/35 p-3 text-xs leading-5 text-muted-foreground">
          {replay.assemblyExcerpt}
        </pre>
      ) : (
        <p className="rounded-lg bg-muted/35 px-3 py-2 text-xs text-muted-foreground">{t("novel.replay.noAssembly")}</p>
      )}
      {replay.usage ? (
        <div className="flex flex-wrap gap-1.5 text-xs tabular-nums text-muted-foreground" data-usage>
          <span className="rounded bg-muted/60 px-2 py-1">{t("novel.replay.usageMemory", { count: replay.usage.memoryChars })}</span>
          <span className="rounded bg-muted/60 px-2 py-1">{t("novel.replay.usageRetrieval", { count: replay.usage.retrievalChars })}</span>
          <span className="rounded bg-muted/60 px-2 py-1">{t("novel.replay.usageGraph", { count: replay.usage.graphChars })}</span>
          <span className="rounded bg-muted/60 px-2 py-1">{t("novel.replay.usageBody", { count: replay.usage.bodyChars })}</span>
          <span className="rounded bg-muted/60 px-2 py-1">{t("novel.replay.usageOther", { count: replay.usage.otherChars })}</span>
        </div>
      ) : null}
      {replay.hasGaps ? (
        <div data-gaps className="rounded-lg bg-warning/10 px-3 py-2">
          <div className="text-xs font-medium text-warning-foreground">{t("novel.replay.gaps")}</div>
          <ul className="mt-1 list-disc pl-4">
            {replay.gapNotes.map((n, i) => (
              <li key={`gap-${String(n).slice(0, 32)}-${i}`} className="text-xs text-muted-foreground">
                {t("novel.replay.gapNotice")}
                <span className="sr-only">{n}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {replay.runtimeDiagnostics ? (
        <ReplayRuntimeDiagnosticsSection diagnostics={replay.runtimeDiagnostics} />
      ) : null}
      <RetrievalFunnelCard
        stages={resolvedFunnelStages}
        expectedEvidenceIds={resolvedExpectedIds}
      />
    </div>
  )
}

export function ContextPackReplayPanel({
  pack,
  title,
  funnelStages,
  expectedEvidenceIds,
  defaultExpanded = false,
}: ContextPackReplayPanelProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(defaultExpanded)
  const resolvedTitle = title ?? t("novel.replay.defaultTitle")
  const replay = buildPackReplay(pack)
  const selectedCount = replay.sources.filter((s) => s.selected).length
  const derivedFunnel = funnelStages ? null : deriveContextPackFunnelStages(pack)
  const resolvedFunnelStages = funnelStages ?? derivedFunnel?.stages ?? []
  const resolvedExpectedIds = expectedEvidenceIds ?? derivedFunnel?.expectedIds
  return (
    <section
      data-testid="context-pack-replay-panel"
      className="flex flex-col rounded-xl bg-card text-sm text-foreground"
      aria-label={resolvedTitle}
    >
      <details
        open={expanded}
        data-testid="context-pack-replay-disclosure"
        className="group"
      >
        <summary
          data-testid="context-pack-replay-toggle"
          aria-expanded={expanded}
          onClick={(e) => {
            e.preventDefault()
            setExpanded((prev) => !prev)
          }}
          className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-xl p-3.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
        >
          <div className="flex min-w-0 items-center gap-2 font-semibold">
            <ChevronRight
              className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`}
              aria-hidden="true"
            />
            <FileText className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="truncate">{resolvedTitle}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {pack ? (
              <span className="text-xs tabular-nums text-muted-foreground" data-selected-count>
                {t("novel.replay.selectedCount", { count: selectedCount })}
              </span>
            ) : null}
            <span className="text-xs text-muted-foreground">
              {expanded ? t("novel.replay.toggleCollapseHint") : t("novel.replay.toggleExpandHint")}
            </span>
          </div>
        </summary>

        <div data-testid="context-pack-replay-body" className="border-t border-border/50 px-3.5 pb-3.5 pt-3">
          {!pack ? (
            <p className="rounded-lg bg-muted/35 px-3 py-2.5 text-xs text-muted-foreground" data-empty-panel>
              {t("novel.replay.emptyNotice")}
              <span className="sr-only">{t("novel.replay.emptySrOnly")}</span>
            </p>
          ) : (
            <ContextPackReplayBody
              replay={replay}
              resolvedFunnelStages={resolvedFunnelStages}
              resolvedExpectedIds={resolvedExpectedIds}
            />
          )}
        </div>
      </details>
    </section>
  )
}

function ZoneTitle({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
      {children}
    </div>
  )
}
