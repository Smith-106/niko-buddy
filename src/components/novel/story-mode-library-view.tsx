/**
 * story-mode-library-view.tsx — 推进模式库视图（只读浏览）。
 *
 * ## 职责
 *   - 只读展示本项目节奏模式库（`.novel/asset-library/pacing_pattern.json`）：
 *     每张推进模式卡片 = displayName + phases 阶段名 + 出入场门；
 *   - 快照状态诚实呈现：缺失标「未生成」，损坏显失败原因，绝不臆造模式；
 *   - 条目过 `normalizeAdvanceMode` 复核（含重复 phase key 拒绝）；
 *     复核失败的条目 fail-loud 单列，不整页崩。
 *
 * ## 边界
 *   - 纯浏览：不写盘、不迁移、不新增模式；
 *   - 数据源：`loadAssetLibrarySnapshot`（计数/守恒/健康）+
 *     `loadAssetLibraryArtifact`（条目回显），均走 `@/lib/novel` barrel，
 *     不 deep import；
 *   - 门中文名本地映射（本视图展示变体，见 GATE_LABEL 注释；键空间与
 *     audit-taxonomy GateKey 一致，未知键回退原文）：
 *
 * 中文标签直书（与 asset-library-view 同款约定，零新增 i18n 键）。
 *
 * barrel 说明：`@/lib/novel` 未导出 `GateKey` / `GATE_MAPPING`
 * （`src/lib/novel/review/audit-taxonomy.ts`），且本视图标签为刻意展示变体
 * （设定一致性/反 AI 味/文学质量，spec 锁定），与 GATE_MAPPING.label 不逐字绑定；
 * 故保留本地 `GATE_LABEL` 映射（MINOR-5 定案，非漂移）。
 *
 * @license MIT © Niko Buddy
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { AlertTriangle, BookOpen, CheckCircle2, Loader2, Lock } from "lucide-react"
import { ReportPage, ReportSection } from "./report-page"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { normalizeAdvanceMode } from "@/lib/novel/director"
import { loadAssetLibraryArtifact, loadAssetLibrarySnapshot } from "@/lib/novel/skills"
import type { AdvanceMode } from "@/lib/novel/director"
import type { AssetLibrarySnapshot } from "@/lib/novel/skills"
import { toErrorMessage } from "@/lib/utils"

/**
 * 门中文名（本视图刻意展示变体：设定一致性/反 AI 味/文学质量，spec 锁定；
 * 键空间与 audit-taxonomy GateKey 一致，未知键回退原文。MINOR-5 定案）。
 */
const GATE_LABEL_KEYS: Record<string, string> = {
  consistency: "components.novelE.storyModeLibraryView.gateConsistency",
  anti_ai: "components.novelE.storyModeLibraryView.gateAntiAi",
  quality: "components.novelE.storyModeLibraryView.gateQuality",
}

/** 门列表：可见本地化名，英文键只留给读屏；未知键回退原文。 */
function gateText(gates: readonly string[], t: TFunction) {
  if (gates.length === 0) return t("components.novelE.storyModeLibraryView.none")
  return gates.map((gate, index) => {
    const labelKey = GATE_LABEL_KEYS[gate]
    const label = labelKey ? t(labelKey) : undefined
    return (
      <span key={`${gate}:${index}`}>
        {index > 0 ? t("components.novelE.storyModeLibraryView.gateSeparator") : null}
        {label ?? gate}
        {label ? <span className="sr-only">{gate}</span> : null}
      </span>
    )
  })
}

export interface StoryModeLibraryViewProps {
  readonly projectPath: string
}

interface InvalidModeEntry {
  readonly index: number
  readonly error: string
}

interface StoryModeLibraryState {
  readonly snapshot: AssetLibrarySnapshot | null
  readonly modes: readonly AdvanceMode[]
  readonly invalidEntries: readonly InvalidModeEntry[]
}

function emptyState(): StoryModeLibraryState {
  return { snapshot: null, modes: [], invalidEntries: [] }
}

function StoryModeSnapshotBanner({
  loading,
  snapshot,
  present,
  error,
}: {
  loading: boolean
  snapshot: AssetLibrarySnapshot | null
  present: boolean
  error: string | undefined
}) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="story-mode-snapshot"
      className="flex w-full flex-wrap items-center justify-between gap-2 rounded-xl border border-border/75 bg-card px-4 py-2.5 text-xs"
    >
      <span className="flex items-center gap-1.5 font-semibold text-foreground">
        <Lock className="h-3.5 w-3.5 text-muted-foreground" />
        {t("components.novelE.storyModeLibraryView.snapshotLabel")}
        <span className="sr-only">pacing_pattern.json</span>
      </span>
      <div className="flex flex-wrap items-center gap-2">
        {loading ? (
          <span className="flex items-center gap-1 text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" />
            {t("components.novelE.storyModeLibraryView.readingSnapshot")}
          </span>
        ) : present && snapshot !== null ? (
          <>
            <span className="rounded-full bg-secondary px-2 py-0.5 tabular-nums text-foreground">
              {t("components.novelE.storyModeLibraryView.generatedCount", { count: snapshot.entryCount })}
            </span>
            {snapshot.conserved ? (
              <span className="flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-success-foreground">
                <CheckCircle2 className="h-3 w-3" />
                {t("components.novelE.storyModeLibraryView.conservationPassed")}
              </span>
            ) : (
              <span className="flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-destructive">
                <AlertTriangle className="h-3 w-3" />
                {t("components.novelE.storyModeLibraryView.conservationMismatch")}
              </span>
            )}
          </>
        ) : error ? (
          <span className="text-destructive">
            {t("components.novelE.storyModeLibraryView.readFailed", { error })}
          </span>
        ) : (
          <span className="rounded-full bg-secondary px-2 py-0.5 text-muted-foreground">
            {t("components.novelE.storyModeLibraryView.notGenerated")}
            <span className="sr-only">{t("components.novelE.storyModeLibraryView.missingSnapshotSr")}</span>
          </span>
        )}
      </div>
    </div>
  )
}

function StoryModeListSection({
  modes,
  present,
  invalidEntries,
}: {
  modes: readonly AdvanceMode[]
  present: boolean
  invalidEntries: readonly InvalidModeEntry[]
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-1 flex-col gap-3">
      <ul
        data-testid="story-mode-list"
        className={
          modes.length === 0
            ? "hidden"
            : "grid flex-1 content-start grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3"
        }
      >
        {modes.map((mode) => (
          <li
            key={mode.modeId}
            data-testid={`story-mode-card-${mode.modeId}`}
            className="flex h-full flex-col rounded-2xl border border-border/75 bg-card p-4"
          >
            <div className="flex items-center justify-between gap-2 border-b border-border/70 pb-2">
              <span className="text-[15px] font-semibold text-foreground">{mode.displayName}</span>
              <span className="sr-only">{mode.modeId}</span>
            </div>
            <ol className="mt-2.5 flex flex-col gap-2">
              {mode.phases.map((phase, phaseIndex) => (
                <li
                  key={phase.key}
                  data-testid={`story-mode-phase-${mode.modeId}-${phase.key}`}
                  className="rounded-xl bg-secondary/45 px-3 py-2 text-xs leading-5 text-muted-foreground"
                >
                  <span className="font-semibold text-foreground">
                    {t("components.novelE.storyModeLibraryView.phaseTitle", {
                      index: phaseIndex + 1,
                      name: phase.name,
                    })}
                  </span>
                  <span className="sr-only">
                    {t("components.novelE.storyModeLibraryView.phaseKeySr", { key: phase.key })}
                  </span>
                  <span className="block">
                    {t("components.novelE.storyModeLibraryView.entryGatesLabel")}
                    {gateText(phase.entryGates, t)}
                    {t("components.novelE.storyModeLibraryView.exitGatesLabel")}
                    {gateText(phase.exitGates, t)}
                  </span>
                </li>
              ))}
            </ol>
          </li>
        ))}
      </ul>
      {modes.length === 0 ? (
        <EditorialEmptyState
          testId="story-mode-empty"
          className="flex-1"
          icon={<BookOpen className="h-5 w-5" />}
          title={
            present
              ? t("components.novelE.storyModeLibraryView.emptyTitlePresent")
              : t("components.novelE.storyModeLibraryView.emptyTitleMissing")
          }
          description={
            present
              ? t("components.novelE.storyModeLibraryView.emptyDescPresent")
              : t("components.novelE.storyModeLibraryView.emptyDescMissing")
          }
        >
          {present ? null : (
            <span className="sr-only">{t("components.novelE.storyModeLibraryView.emptyMissingSr")}</span>
          )}
        </EditorialEmptyState>
      ) : null}
      {invalidEntries.length > 0 ? (
        <ul
          data-testid="story-mode-invalid"
          className="list-disc rounded-xl border border-destructive/30 bg-destructive/10 py-3 pl-8 pr-4 text-xs text-destructive"
        >
          {invalidEntries.map((entry) => (
            <li key={`${entry.index}:${entry.error}`}>
              {t("components.novelE.storyModeLibraryView.invalidEntry", {
                index: entry.index,
                error: entry.error,
              })}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export function StoryModeLibraryView({ projectPath }: StoryModeLibraryViewProps) {
  const { t } = useTranslation()
  const [state, setState] = useState<StoryModeLibraryState>(() => emptyState())
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!projectPath) {
      setState(emptyState())
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void (async () => {
      try {
        const snapshot = await loadAssetLibrarySnapshot(projectPath, "pacing_pattern")
        const artifact = await loadAssetLibraryArtifact(projectPath, "pacing_pattern")
        const modes: AdvanceMode[] = []
        const invalidEntries: InvalidModeEntry[] = []
        if (artifact !== null) {
          for (let index = 0; index < artifact.entries.length; index += 1) {
            try {
              modes.push(normalizeAdvanceMode(artifact.entries[index]))
            } catch (err) {
              invalidEntries.push({ index, error: toErrorMessage(err) })
            }
          }
        }
        if (!cancelled) setState({ snapshot, modes, invalidEntries })
      } catch {
        // 装载失败：不臆造模式，落诚实空态（快照区显示「未生成」）。
        if (!cancelled) setState(emptyState())
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectPath])

  const snapshot = state.snapshot
  const present = snapshot !== null && snapshot.present
  const error = snapshot !== null ? snapshot.error : undefined

  return (
    <ReportPage
      testId="story-mode-library-view"
      title={t("components.novelE.storyModeLibraryView.pageTitle")}
      description={t("components.novelE.storyModeLibraryView.pageDescription")}
      actions={
        <span data-testid="story-mode-summary" className="text-xs text-muted-foreground">
          {loading
            ? t("components.novelE.storyModeLibraryView.loadingShort")
            : t("components.novelE.storyModeLibraryView.summaryCount", { count: state.modes.length })}
        </span>
      }
    >
      <ReportSection title={t("components.novelE.storyModeLibraryView.nextStepTitle")}>
        <p className="text-base font-medium">
          {loading
            ? t("components.novelE.storyModeLibraryView.nextLoading")
            : error
              ? t("components.novelE.storyModeLibraryView.nextError")
              : present && snapshot !== null && !snapshot.conserved
                ? t("components.novelE.storyModeLibraryView.nextNotConserved")
                : present
                  ? t("components.novelE.storyModeLibraryView.nextPresent")
                  : t("components.novelE.storyModeLibraryView.nextEmpty")}
        </p>
      </ReportSection>
      <StoryModeSnapshotBanner loading={loading} snapshot={snapshot} present={present} error={error} />
      {loading ? (
        <EditorialEmptyState
          className="flex-1"
          icon={<Loader2 className="h-5 w-5 animate-spin" />}
          title={t("components.novelE.storyModeLibraryView.loadingTitle")}
        />
      ) : (
        <StoryModeListSection modes={state.modes} present={present} invalidEntries={state.invalidEntries} />
      )}
    </ReportPage>
  )
}
