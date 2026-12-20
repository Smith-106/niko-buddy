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
const GATE_LABEL: Record<string, string> = {
  consistency: "设定一致性",
  anti_ai: "反 AI 味",
  quality: "文学质量",
}

/** 门列表：可见中文名，英文键只留给读屏；未知键回退原文。 */
function gateText(gates: readonly string[]) {
  if (gates.length === 0) return "无"
  return gates.map((gate, index) => {
    const label = GATE_LABEL[gate]
    return (
      <span key={`${gate}:${index}`}>
        {index > 0 ? "、" : null}
        {label ?? gate}
        {label ? <span className="sr-only">{gate}</span> : null}
      </span>
    )
  })
}

export interface StoryModeLibraryViewProps {
  readonly projectPath: string
}

interface StoryModeLibraryState {
  readonly snapshot: AssetLibrarySnapshot | null
  readonly modes: readonly AdvanceMode[]
  readonly invalidEntries: readonly string[]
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
  return (
    <div
      data-testid="story-mode-snapshot"
      className="flex w-full flex-wrap items-center justify-between gap-2 rounded-xl border border-border/75 bg-card px-4 py-2.5 text-xs"
    >
      <span className="flex items-center gap-1.5 font-semibold text-foreground">
        <Lock className="h-3.5 w-3.5 text-muted-foreground" />
        本项目的推进模式：
        <span className="sr-only">pacing_pattern.json</span>
      </span>
      <div className="flex flex-wrap items-center gap-2">
        {loading ? (
          <span className="flex items-center gap-1 text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" />
            正在读取快照…
          </span>
        ) : present && snapshot !== null ? (
          <>
            <span className="rounded-full bg-secondary px-2 py-0.5 tabular-nums text-foreground">
              已生成 {snapshot.entryCount} 个模式
            </span>
            {snapshot.conserved ? (
              <span className="flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-success-foreground">
                <CheckCircle2 className="h-3 w-3" />
                守恒校验通过
              </span>
            ) : (
              <span className="flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-destructive">
                <AlertTriangle className="h-3 w-3" />
                守恒失配（疑似手工篡改）
              </span>
            )}
          </>
        ) : error ? (
          <span className="text-destructive">读取失败：{error}</span>
        ) : (
          <span className="rounded-full bg-secondary px-2 py-0.5 text-muted-foreground">
            未生成<span className="sr-only">（pacing_pattern.json 缺失）</span>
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
  invalidEntries: readonly string[]
}) {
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
                    阶段{phaseIndex + 1}：{phase.name}
                  </span>
                  <span className="sr-only">（{phase.key}）</span>
                  <span className="block">
                    入场门：{gateText(phase.entryGates)}；出场门：{gateText(phase.exitGates)}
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
          title={present ? "暂无可展示的推进模式" : "本项目尚未生成节奏模式"}
          description={
            present
              ? "暂无可展示的推进模式（条目缺失或校验未通过，见快照状态）"
              : "生成节奏模式资产后，各个阶段与三门裁定条件会展示在这里。"
          }
        >
          {present ? null : <span className="sr-only">（pacing_pattern 未生成）</span>}
        </EditorialEmptyState>
      ) : null}
      {invalidEntries.length > 0 ? (
        <ul
          data-testid="story-mode-invalid"
          className="list-disc rounded-xl border border-destructive/30 bg-destructive/10 py-3 pl-8 pr-4 text-xs text-destructive"
        >
          {invalidEntries.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export function StoryModeLibraryView({ projectPath }: StoryModeLibraryViewProps) {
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
        const invalidEntries: string[] = []
        if (artifact !== null) {
          for (let index = 0; index < artifact.entries.length; index += 1) {
            try {
              modes.push(normalizeAdvanceMode(artifact.entries[index]))
            } catch (err) {
              invalidEntries.push(
                `条目[${index}]契约违反：${toErrorMessage(err)}`,
              )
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
      title="推进模式库"
      description="往下看模式和阶段。阶段进出仍由三门裁定，这里不能手改。"
      actions={
        <span data-testid="story-mode-summary" className="text-xs text-muted-foreground">
          {loading ? "读取中…" : `共 ${state.modes.length} 个推进模式`}
        </span>
      }
    >
      <ReportSection title="下一步">
        <p className="text-base font-medium">
          {loading
            ? "正在读取本项目的推进模式。"
            : error
              ? "推进模式读失败。下面不编造模式。"
              : present && snapshot !== null && !snapshot.conserved
                ? "先核对守恒。这份记录可能被改过，不要当成可用模式。"
                : present
                  ? "往下看推进模式。这里只浏览，不能手改阶段。"
                  : "本项目还没有节奏模式。生成之后才会出现在这里。"}
        </p>
      </ReportSection>
      <StoryModeSnapshotBanner loading={loading} snapshot={snapshot} present={present} error={error} />
      {loading ? (
        <EditorialEmptyState
          className="flex-1"
          icon={<Loader2 className="h-5 w-5 animate-spin" />}
          title="正在读取推进模式…"
        />
      ) : (
        <StoryModeListSection modes={state.modes} present={present} invalidEntries={state.invalidEntries} />
      )}
    </ReportPage>
  )
}
