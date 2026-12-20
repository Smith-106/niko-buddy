import {
  Suspense,
  lazy,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react"
import { useTranslation } from "react-i18next"
import { ArrowLeft, Globe2, Loader2 } from "lucide-react"
import { fileExists } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import {
  WORLD_LAYERS,
  loadWorldBlueprint,
  normalizeWorldBlueprint,
  saveWorldBlueprint,
  validateWorldBlueprint,
  type WorldBlueprint,
  type WorldLayer,
  type WorldValidation,
} from "@/lib/novel/canon"
import {
  loadSettingProjection,
  type SettingProjection,
  type SettingProjectionLoader,
} from "@/lib/novel/control-plane"
import {
  loadAssetLibraryArtifact,
  loadAssetLibrarySnapshot,
} from "@/lib/novel/skills"
import { useWikiStore } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  EditorialCategoryNav,
  EditorialOverviewGrid,
  EditorialStudioShell,
} from "@/components/ui/editorial-studio-shell"
import {
  CORRUPT_BLUEPRINT_ERROR,
  buildSnapshotFromBlueprint,
  buildWorldLibraryMutations,
  computeWorldBlueprintStats,
  createSeedWorldBlueprint,
  isCorruptWorldBlueprintError,
  type WorldBlueprintStats,
  type WorldLibraryMutations,
} from "./world-library-helpers"
import { WorldConstitutionPanel } from "./world-constitution-panel"
import { WorldGeographyPlanesPanel } from "./world-geography-planes-panel"
import { WorldPowerLadderPanel } from "./world-power-ladder-panel"
import {
  WorldCrossRefsSection,
  WorldLayersEditorTable,
  WorldLibraryEmptySeedCard,
  WorldLibraryErrorPanel,
  WorldTypeSummaryEditor,
} from "./world-library-widgets"
import {
  WORLD_EDITORIAL_LAYER_GROUPS,
  WorldLayerCoverageStrip,
  WorldLibraryFindingsSection,
  WorldLibraryRightRail,
  WorldLibrarySettingCenterSection,
  buildWorldNavItems,
  buildWorldOverviewTiles,
  type WorldEditorialSectionId,
} from "./world-library-editorial"
import { WorldHistoryTimeline } from "./world-history-timeline"

const WorldTopologySection = lazy(() =>
  import("./world-topology-canvas").then((m) => ({ default: m.WorldTopologySection })),
)
const CharacterRelationSection = lazy(() =>
  import("./character-relation-canvas").then((m) => ({ default: m.CharacterRelationSection })),
)

function resolveSectionForLayer(layer: WorldLayer): WorldEditorialSectionId {
  return WORLD_EDITORIAL_LAYER_GROUPS.find((g) => g.layers.includes(layer))?.id ?? "all-layers"
}

function WorldVisualLoadingPlaceholder({ label }: { label: string }) {
  return (
    <div role="status" className="flex h-36 items-center justify-center rounded-xl bg-secondary/25 text-xs text-muted-foreground">
      {label}
    </div>
  )
}

/**
 * 世界设定库工作室（Paper Ink Studio 三栏渐进式书卷门户）：
 * 复用 `loadWorldBlueprint` + `validateWorldBlueprint` + `saveWorldBlueprint`
 * （Check #15 单写手合规，零新真源，保存后统一 `bumpDataVersion`）。
 */
export interface WorldBlueprintSnapshot {
  blueprint: WorldBlueprint
  validation: WorldValidation
}

export type WorldBlueprintLoader = (projectPath: string) => Promise<WorldBlueprintSnapshot | null>
export type WorldBlueprintSaver = (projectPath: string, bp: WorldBlueprint) => Promise<void>

export const loadWorldBlueprintSnapshot: WorldBlueprintLoader = async (projectPath) => {
  const blueprint = await loadWorldBlueprint(projectPath)
  if (!blueprint) {
    // 缺文件 = 还没生成（空态）；文件存在却读不出 = 解析/IO 失败（必须进错误态，
    // 不能把「坏了」说成「还没做」——loadWorldBlueprint 默认把两类都收成 null）。
    const exists = await fileExists(`${normalizePath(projectPath)}/.novel/world-blueprint.json`)
    if (exists) {
      throw new Error(CORRUPT_BLUEPRINT_ERROR)
    }
    return null
  }
  const normalized = normalizeWorldBlueprint(blueprint)
  return { blueprint: normalized, validation: validateWorldBlueprint(normalized) }
}

/** 结构化关系库视图模型（只读；缺库 -> null）。 */
export interface RelationshipLibrarySnapshotView {
  readonly entries: readonly { from: string; to: string; kind: string; strength?: number; note?: string }[]
}

export type RelationshipLibraryLoader = (projectPath: string) => Promise<RelationshipLibrarySnapshotView | null>

/** 默认装载：读 asset-library 快照；未生成 -> null（不是空数组，避免"已迁移但没数据"混淆）。 */
export const loadRelationshipLibrarySnapshot: RelationshipLibraryLoader = async (projectPath) => {
  const snapshot = await loadAssetLibrarySnapshot(projectPath, "relationship_edge")
  if (!snapshot.present) return null
  const raw = await loadAssetLibraryArtifact(projectPath, "relationship_edge")
  if (!raw) return null
  const rawEntries = raw.entries ?? []
  const entries = rawEntries.map((entry) => {
    const record = entry as { from: string; to: string; kind: string; strength?: number; note?: string }
    return { from: record.from, to: record.to, kind: record.kind, strength: record.strength, note: record.note }
  })
  return { entries }
}

const EMPTY_CAST_ROWS: readonly SettingProjection["cast"][number][] = []
const EMPTY_RELATION_EDGES: readonly SettingProjection["edges"][number][] = []
const EMPTY_STRUCTURED_ENTRIES: RelationshipLibrarySnapshotView["entries"] = []
const EMPTY_FINDINGS: WorldValidation["findings"] = []

export interface WorldLibraryViewProps {
  /** 测试注入（缺省走真实蓝图读取）。路径取 store 里的 project.path。 */
  loader?: WorldBlueprintLoader
  /** 角色关系只读投影装载（缺省读既有 character-states 真源）。 */
  settingLoader?: SettingProjectionLoader
  /**
   * 结构化关系库装载器（Wave 3B 产物 `.novel/asset-library/relationship_edge.json`）。
   * 未迁移时返回 null —— 此时继续显示三条 N/A，不得假装有类型/强度。
   */
  relationshipLoader?: RelationshipLibraryLoader
  /** 测试注入（缺省走 `@/lib/novel/canon` 的 `saveWorldBlueprint` —— Check #15 单写手入口）。 */
  saver?: WorldBlueprintSaver
}

function useWorldBlueprintReadState(args: {
  projectPath: string | null
  dataVersion: number
  reloadNonce: number
  selfSavedDataVersionRef: MutableRefObject<number | null>
  loader: WorldBlueprintLoader
  onResetPending: () => void
}) {
  const { projectPath, dataVersion, reloadNonce, selfSavedDataVersionRef, loader, onResetPending } = args
  const [renderedProjectPath, setRenderedProjectPath] = useState<string | null>(projectPath)
  const [snapshot, setSnapshot] = useState<WorldBlueprintSnapshot | null>(null)
  const [loading, setLoading] = useState(Boolean(projectPath))
  const [error, setError] = useState<string | null>(null)
  const isProjectSwitching = renderedProjectPath !== projectPath
  if (isProjectSwitching) {
    setRenderedProjectPath(projectPath)
    setSnapshot(null)
    setLoading(Boolean(projectPath))
    setError(null)
  }
  const loadedRef = useRef<{ projectPath: string | null; reloadNonce: number; loader: WorldBlueprintLoader }>({
    projectPath: null,
    reloadNonce: -1,
    loader,
  })

  useEffect(() => {
    if (!projectPath) {
      loadedRef.current = { projectPath: null, reloadNonce, loader }
      setSnapshot(null)
      setLoading(false)
      setError(null)
      return
    }
    const prev = loadedRef.current
    const projectChanged = prev.projectPath !== projectPath
    const reloadRequested = prev.reloadNonce !== reloadNonce
    const loaderChanged = prev.loader !== loader
    if (!projectChanged && !reloadRequested && !loaderChanged && selfSavedDataVersionRef.current === dataVersion) {
      return
    }
    loadedRef.current = { projectPath, reloadNonce, loader }
    let cancelled = false
    if (projectChanged) {
      setSnapshot(null)
      setLoading(true)
      setError(null)
      onResetPending()
    } else if (reloadRequested) {
      setLoading(true)
      setError(null)
      onResetPending()
    }
    void loader(projectPath)
      .then((next) => {
        if (!cancelled) {
          setSnapshot(next)
          setError(null)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setSnapshot(null)
          setError(toErrorMessage(err))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [loader, projectPath, dataVersion, reloadNonce, onResetPending, selfSavedDataVersionRef])

  return {
    snapshot: isProjectSwitching ? null : snapshot,
    setSnapshot,
    loading: isProjectSwitching ? Boolean(projectPath) : loading,
    error: isProjectSwitching ? null : error,
    setError,
  }
}

function useWorldSettingReadState(args: {
  projectPath: string | null
  dataVersion: number
  selfSavedDataVersionRef: MutableRefObject<number | null>
  settingLoader: SettingProjectionLoader
}) {
  const { projectPath, dataVersion, selfSavedDataVersionRef, settingLoader } = args
  const [renderedProjectPath, setRenderedProjectPath] = useState<string | null>(projectPath)
  const [setting, setSetting] = useState<SettingProjection | null>(null)
  const [settingError, setSettingError] = useState<string | null>(null)
  const [settingLoading, setSettingLoading] = useState(Boolean(projectPath))
  const isProjectSwitching = renderedProjectPath !== projectPath
  if (isProjectSwitching) {
    setRenderedProjectPath(projectPath)
    setSetting(null)
    setSettingError(null)
    setSettingLoading(Boolean(projectPath))
  }
  const loadedRef = useRef<{ projectPath: string | null; loader: SettingProjectionLoader }>({
    projectPath: null,
    loader: settingLoader,
  })

  useEffect(() => {
    if (!projectPath) {
      loadedRef.current = { projectPath: null, loader: settingLoader }
      setSetting(null)
      setSettingError(null)
      setSettingLoading(false)
      return
    }
    const prev = loadedRef.current
    const projectChanged = prev.projectPath !== projectPath
    const loaderChanged = prev.loader !== settingLoader
    if (!projectChanged && !loaderChanged && selfSavedDataVersionRef.current === dataVersion) {
      return
    }
    loadedRef.current = { projectPath, loader: settingLoader }
    let cancelled = false
    if (projectChanged) {
      setSetting(null)
      setSettingError(null)
      setSettingLoading(true)
    }
    void settingLoader(projectPath)
      .then((next) => {
        if (!cancelled) {
          setSetting(next)
          setSettingError(null)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setSetting(null)
          setSettingError(toErrorMessage(err))
        }
      })
      .finally(() => {
        if (!cancelled) setSettingLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [settingLoader, projectPath, dataVersion, selfSavedDataVersionRef])

  return {
    setting: isProjectSwitching ? null : setting,
    settingError: isProjectSwitching ? null : settingError,
    settingLoading: isProjectSwitching ? Boolean(projectPath) : settingLoading,
  }
}

function useWorldStructuredReadState(args: {
  projectPath: string | null
  dataVersion: number
  selfSavedDataVersionRef: MutableRefObject<number | null>
  relationshipLoader: RelationshipLibraryLoader
}) {
  const { projectPath, dataVersion, selfSavedDataVersionRef, relationshipLoader } = args
  const [renderedProjectPath, setRenderedProjectPath] = useState<string | null>(projectPath)
  const [structured, setStructured] = useState<RelationshipLibrarySnapshotView | null>(null)
  const isProjectSwitching = renderedProjectPath !== projectPath
  if (isProjectSwitching) {
    setRenderedProjectPath(projectPath)
    setStructured(null)
  }
  const loadedRef = useRef<{ projectPath: string | null; loader: RelationshipLibraryLoader }>({
    projectPath: null,
    loader: relationshipLoader,
  })

  useEffect(() => {
    if (!projectPath) {
      loadedRef.current = { projectPath: null, loader: relationshipLoader }
      setStructured(null)
      return
    }
    const prev = loadedRef.current
    const projectChanged = prev.projectPath !== projectPath
    const loaderChanged = prev.loader !== relationshipLoader
    if (!projectChanged && !loaderChanged && selfSavedDataVersionRef.current === dataVersion) {
      return
    }
    loadedRef.current = { projectPath, loader: relationshipLoader }
    let cancelled = false
    if (projectChanged) {
      setStructured(null)
    }
    void relationshipLoader(projectPath)
      .then((next) => {
        if (!cancelled) setStructured(next)
      })
      .catch((err: unknown) => {
        // 关系库坏了不阻塞设定中心：记录告警并按"未迁移"降级
        logger.warn("WorldLibraryView", "relationship library load failed, falling back to unmigrated", {
          error: toErrorMessage(err),
        })
        if (!cancelled) setStructured(null)
      })
    return () => {
      cancelled = true
    }
  }, [relationshipLoader, projectPath, dataVersion, selfSavedDataVersionRef])

  return isProjectSwitching ? null : structured
}

function useWorldLibraryReadState(args: {
  projectPath: string | null
  dataVersion: number
  reloadNonce: number
  selfSavedDataVersionRef: MutableRefObject<number | null>
  loader: WorldBlueprintLoader
  settingLoader: SettingProjectionLoader
  relationshipLoader: RelationshipLibraryLoader
  onResetPending: () => void
}) {
  const {
    projectPath,
    dataVersion,
    reloadNonce,
    selfSavedDataVersionRef,
    loader,
    settingLoader,
    relationshipLoader,
    onResetPending,
  } = args
  const blueprintState = useWorldBlueprintReadState({
    projectPath,
    dataVersion,
    reloadNonce,
    selfSavedDataVersionRef,
    loader,
    onResetPending,
  })
  const settingState = useWorldSettingReadState({
    projectPath,
    dataVersion,
    selfSavedDataVersionRef,
    settingLoader,
  })
  const structured = useWorldStructuredReadState({
    projectPath,
    dataVersion,
    selfSavedDataVersionRef,
    relationshipLoader,
  })

  useEffect(() => {
    if (selfSavedDataVersionRef.current === dataVersion) {
      selfSavedDataVersionRef.current = null
    }
  }, [dataVersion, selfSavedDataVersionRef])

  return {
    ...blueprintState,
    ...settingState,
    structured,
  }
}

interface WorldLibrarySummaryBarProps {
  snapshot: WorldBlueprintSnapshot
  saving: boolean
  justSaved?: boolean
  projectPath: string | null
  filledLayers: number
  errorCount: number
  warnCount: number
  onSaveWorldType: (nextWorldType: string) => Promise<boolean>
}

function WorldLibrarySummaryBar({
  snapshot,
  saving,
  justSaved = false,
  projectPath,
  filledLayers,
  errorCount,
  warnCount,
  onSaveWorldType,
}: WorldLibrarySummaryBarProps) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs" data-testid="world-library-summary">
      <WorldTypeSummaryEditor
        worldType={snapshot.blueprint.worldType}
        saving={saving}
        resetKey={projectPath}
        onSaveWorldType={onSaveWorldType}
      />
      <span className="text-muted-foreground tabular-nums" data-testid="world-library-layer-count">
        {t("novel.worldLibrary.layerCount", { filled: filledLayers, total: WORLD_LAYERS.length })}
      </span>
      <span
        className={snapshot.validation.verdict === "complete" ? "font-semibold text-success-foreground" : "font-semibold text-warning-foreground"}
        data-testid="world-library-verdict"
      >
        {snapshot.validation.verdict === "complete"
          ? t("novel.worldLibrary.verdictComplete")
          : t("novel.worldLibrary.verdictIncomplete")}
      </span>
      <span className="text-muted-foreground tabular-nums" data-testid="world-library-findings-count">
        {t("novel.worldLibrary.findings", { errors: errorCount, warns: warnCount })}
      </span>
      {justSaved ? (
        <span
          role="status"
          data-testid="world-library-saved-toast"
          className="draft-celebrate rounded-full bg-success/15 px-2.5 py-0.5 text-xs font-semibold text-success-foreground"
        >
          {t("novel.worldLibrary.savedConfirm")}
        </span>
      ) : null}
    </div>
  )
}

interface WorldLibrarySnapshotBodyProps extends WorldLibraryMutations {
  activeSection: WorldEditorialSectionId
  onSelectSection: (section: WorldEditorialSectionId) => void
  snapshot: WorldBlueprintSnapshot
  stats: WorldBlueprintStats
  saving: boolean
  justSaved: boolean
  saveError: string | null
  projectPath: string | null
  filledLayers: number
  errorCount: number
  warnCount: number
  setting: SettingProjection | null
  settingError: string | null
  settingLoading: boolean
  structuredEntries: readonly { from: string; to: string; kind: string; strength?: number; note?: string }[]
  onOpenWorkstation?: () => void
  onOpenCanonEditor?: () => void
  onBookRulesSaved?: () => void
}

function WorldLibraryOverviewBody({
  props,
  summaryBar,
  saveErrorNode,
}: {
  props: WorldLibrarySnapshotBodyProps
  summaryBar: ReactNode
  saveErrorNode: ReactNode
}) {
  const { t } = useTranslation()
  const { onSelectSection, snapshot, setting } = props
  const findings = snapshot.validation.findings ?? EMPTY_FINDINGS
  const relationsCount = (snapshot.blueprint.crossRefs?.length ?? 0) + (setting?.edges.length ?? 0)
  const overviewTiles = buildWorldOverviewTiles({
    t,
    blueprint: snapshot.blueprint,
    relationsCount,
    onSelectSection,
  })

  return (
    <div className="flex flex-col gap-5">
      <EditorialOverviewGrid
        heading={t("novel.worldLibrary.editorial.heroTitle")}
        subtitle={t("novel.worldLibrary.editorial.heroSubtitle")}
        tiles={overviewTiles}
      />
      <section className="editorial-paper-sheet flex flex-col gap-4 p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/65 pb-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground">
              {t("novel.worldLibrary.editorial.overviewSummaryHeading")}
            </h2>
            <p className="text-xs text-muted-foreground">
              {t("novel.worldLibrary.editorial.overviewSummaryHint")}
            </p>
          </div>
          <button
            type="button"
            data-testid="world-library-open-all-layers-btn"
            onClick={() => onSelectSection("all-layers")}
            className="editorial-press inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-semibold text-foreground transition-colors duration-150 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>{t("novel.worldLibrary.editorial.openAllLayersCta")}</span>
          </button>
        </div>
        {summaryBar}
        {saveErrorNode}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            data-testid="world-library-overview-axioms-pill"
            onClick={() => onSelectSection("rules-origin")}
            className="editorial-press inline-flex items-center rounded-full bg-secondary px-3 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
          >
            {t("novel.worldLibrary.editorial.overviewAxiomsSummary", { count: props.stats.axiomsCount })}
          </button>
          <button
            type="button"
            data-testid="world-library-overview-power-pill"
            onClick={() => onSelectSection("rules-origin")}
            className="editorial-press inline-flex items-center rounded-full bg-secondary px-3 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
          >
            {t("novel.worldLibrary.editorial.overviewPowerSummary", { count: props.stats.powerSystemsCount })}
          </button>
          <button
            type="button"
            data-testid="world-library-overview-locations-pill"
            onClick={() => onSelectSection("nature-geo")}
            className="editorial-press inline-flex items-center rounded-full bg-secondary px-3 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
          >
            {t("novel.worldLibrary.editorial.overviewLocationsSummary", {
              locations: props.stats.locationsCount,
              planes: props.stats.planesCount,
            })}
          </button>
          <button
            type="button"
            data-testid="world-library-overview-budget-pill"
            onClick={() => onSelectSection("all-layers")}
            className="editorial-press inline-flex items-center rounded-full bg-secondary px-3 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
          >
            {t("novel.worldLibrary.editorial.overviewBudgetSummary", { chars: props.stats.estimatedPromptChars })}
          </button>
          <button
            type="button"
            onClick={() => onSelectSection("people-relations")}
            className="editorial-press inline-flex items-center rounded-full bg-secondary px-3 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
          >
            {t("novel.worldLibrary.editorial.overviewRelationsSummary", { count: relationsCount })}
          </button>
          <button
            type="button"
            onClick={() => onSelectSection("validation")}
            className="editorial-press inline-flex items-center rounded-full bg-secondary px-3 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
          >
            {t("novel.worldLibrary.editorial.overviewFindingsSummary", { count: findings.length })}
          </button>
        </div>
        <WorldLayerCoverageStrip
          blueprint={snapshot.blueprint}
          onSelectSection={onSelectSection}
        />
      </section>
      <Suspense fallback={<WorldVisualLoadingPlaceholder label={t("common.loading")} />}>
        <WorldTopologySection
          blueprint={snapshot.blueprint}
          onSelectSection={onSelectSection}
        />
      </Suspense>
    </div>
  )
}

function WorldRulesOriginAddon({ props }: { readonly props: WorldLibrarySnapshotBodyProps }) {
  return (
    <div className="flex flex-col gap-4">
      <WorldConstitutionPanel
        blueprint={props.snapshot.blueprint}
        projectPath={props.projectPath}
        saving={props.saving}
        onSaveRealityPolicy={props.onSaveRealityPolicy}
        onUpsertAxiom={props.onUpsertAxiom}
        onRemoveAxiom={props.onRemoveAxiom}
        onOpenCanonEditor={props.onOpenCanonEditor}
        onBookRulesSaved={props.onBookRulesSaved}
      />
      <WorldPowerLadderPanel
        blueprint={props.snapshot.blueprint}
        projectPath={props.projectPath}
        saving={props.saving}
        onUpsertPowerSystem={props.onUpsertPowerSystem}
        onRemovePowerSystem={props.onRemovePowerSystem}
      />
    </div>
  )
}

function WorldLibraryFocusedBody({
  props,
  summaryBar,
  saveErrorNode,
  onOpenWorkstation,
}: {
  props: WorldLibrarySnapshotBodyProps
  summaryBar: ReactNode
  saveErrorNode: ReactNode
  onOpenWorkstation?: () => void
}) {
  const { t } = useTranslation()
  const {
    activeSection,
    onSelectSection,
    snapshot,
    saving,
    projectPath,
    setting,
    settingError,
    settingLoading,
    structuredEntries,
    onAddEntry,
    onUpdateEntry,
    onDeleteEntry,
    onAddCrossRef,
    onUpdateCrossRef,
    onDeleteCrossRef,
  } = props
  const findings = snapshot.validation.findings ?? EMPTY_FINDINGS
  const activeGroup = WORLD_EDITORIAL_LAYER_GROUPS.find((g) => g.id === activeSection) ?? null
  const isAllLayers = activeSection === "all-layers"
  const focusedTitle = activeGroup
    ? t(activeGroup.titleKey)
    : isAllLayers
      ? t("novel.worldLibrary.editorial.allLayersHeading")
      : activeSection === "people-relations"
        ? t("novel.worldLibrary.editorial.groups.peopleRelationsTitle")
        : t("novel.worldLibrary.editorial.navValidation")
  const focusedDesc = activeGroup
    ? t(activeGroup.descKey)
    : activeSection === "people-relations"
      ? t("novel.worldLibrary.editorial.groups.peopleRelationsDesc")
      : undefined

  return (
    <section className="editorial-paper-sheet flex flex-col gap-5 p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/65 pb-4">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">{focusedTitle}</h2>
          {focusedDesc ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{focusedDesc}</p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {activeSection === "people-relations" && onOpenWorkstation ? (
            <button
              type="button"
              data-testid="world-library-open-workstation-btn"
              onClick={onOpenWorkstation}
              className="editorial-press inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-semibold text-foreground transition-colors duration-150 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span>{t("novel.worldLibrary.editorial.openWorkstationCta")}</span>
            </button>
          ) : null}
          <button
            type="button"
            data-testid="world-library-back-overview-btn"
            onClick={() => onSelectSection("overview")}
            className="editorial-press inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-semibold text-foreground transition-colors duration-150 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("novel.worldLibrary.editorial.backToOverview")}</span>
          </button>
        </div>
      </div>
      {summaryBar}
      {saveErrorNode}
      {activeSection === "rules-origin" ? <WorldRulesOriginAddon props={props} /> : null}
      {activeSection === "nature-geo" ? (
        <div className="border-b border-border/65 pb-5">
          <WorldGeographyPlanesPanel
            blueprint={snapshot.blueprint}
            castLocations={setting?.cast ?? EMPTY_CAST_ROWS}
            projectPath={projectPath}
            saving={saving}
            onUpsertLocation={props.onUpsertLocation}
            onRemoveLocation={props.onRemoveLocation}
            onUpsertPlane={props.onUpsertPlane}
            onRemovePlane={props.onRemovePlane}
          />
        </div>
      ) : null}
      {activeSection === "history-conflict" ? (
        <WorldHistoryTimeline blueprint={snapshot.blueprint} />
      ) : null}
      {activeGroup || isAllLayers ? (
        <WorldLayersEditorTable
          blueprint={snapshot.blueprint}
          saving={saving}
          resetKey={projectPath}
          visibleLayers={activeGroup ? activeGroup.layers : undefined}
          onAddEntry={onAddEntry}
          onUpdateEntry={onUpdateEntry}
          onDeleteEntry={onDeleteEntry}
          onUpdateEntryMeta={props.onUpdateEntryMeta}
        />
      ) : null}
      {activeSection === "people-relations" || isAllLayers ? (
        <>
          {activeSection === "people-relations" ? (
            <Suspense fallback={<WorldVisualLoadingPlaceholder label={t("common.loading")} />}>
              <CharacterRelationSection
                castRows={setting?.cast ?? EMPTY_CAST_ROWS}
                relationEdges={setting?.edges ?? EMPTY_RELATION_EDGES}
                structuredEntries={structuredEntries}
                onSelectCharacter={onOpenWorkstation}
              />
            </Suspense>
          ) : null}
          <div className={isAllLayers ? "border-t border-border/65 pt-5" : undefined}>
            <WorldCrossRefsSection
              blueprint={snapshot.blueprint}
              saving={saving}
              resetKey={projectPath}
              onAddCrossRef={onAddCrossRef}
              onUpdateCrossRef={onUpdateCrossRef}
              onDeleteCrossRef={onDeleteCrossRef}
              onJumpToLayer={(layer) => onSelectSection(resolveSectionForLayer(layer))}
            />
          </div>
          <div className="border-t border-border/65 pt-5">
            <WorldLibrarySettingCenterSection
              setting={setting}
              settingError={settingError}
              settingLoading={settingLoading}
              structuredEntries={structuredEntries}
            />
          </div>
        </>
      ) : null}
      {activeSection === "validation" || isAllLayers ? (
        <div className={isAllLayers ? "border-t border-border/65 pt-5" : undefined}>
          <WorldLibraryFindingsSection findings={findings} />
        </div>
      ) : null}
    </section>
  )
}

function WorldLibrarySnapshotBody(props: WorldLibrarySnapshotBodyProps & { onOpenWorkstation?: () => void }) {
  const { t } = useTranslation()
  const summaryBar = (
    <WorldLibrarySummaryBar
      snapshot={props.snapshot}
      saving={props.saving}
      justSaved={props.justSaved}
      projectPath={props.projectPath}
      filledLayers={props.filledLayers}
      errorCount={props.errorCount}
      warnCount={props.warnCount}
      onSaveWorldType={props.onSaveWorldType}
    />
  )
  const saveErrorNode = props.saveError ? (
    <p role="alert" className="text-xs text-destructive" data-testid="world-library-save-error">
      {t("novel.worldLibrary.saveFailed", { error: props.saveError })}
    </p>
  ) : null

  return props.activeSection === "overview" ? (
    <WorldLibraryOverviewBody props={props} summaryBar={summaryBar} saveErrorNode={saveErrorNode} />
  ) : (
    <WorldLibraryFocusedBody
      props={props}
      summaryBar={summaryBar}
      saveErrorNode={saveErrorNode}
      onOpenWorkstation={props.onOpenWorkstation}
    />
  )
}

function useWorldLibraryPersistence(args: {
  projectPath: string | null
  saver: WorldBlueprintSaver
  onSaved: (next: WorldBlueprint) => void
  onProjectChange: () => void
}) {
  const { projectPath, saver, onSaved, onProjectChange } = args
  const [saving, setSaving] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeProjectPathRef = useRef<string | null>(projectPath)
  activeProjectPathRef.current = projectPath
  const contextEpochRef = useRef(0)
  const savingRef = useRef(false)
  const onProjectChangeRef = useRef(onProjectChange)
  onProjectChangeRef.current = onProjectChange

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      contextEpochRef.current += 1
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    }
  }, [])

  const prevProjectPathRef = useRef(projectPath)
  useEffect(() => {
    savingRef.current = false
    setSaving(false)
    setJustSaved(false)
    setSaveError(null)
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    if (prevProjectPathRef.current !== projectPath) {
      prevProjectPathRef.current = projectPath
      onProjectChangeRef.current()
    }
    return () => {
      contextEpochRef.current += 1
    }
  }, [projectPath])

  const persistBlueprint = async (next: WorldBlueprint): Promise<boolean> => {
    const targetPath = activeProjectPathRef.current
    if (!targetPath || savingRef.current) return false
    const startEpoch = contextEpochRef.current
    savingRef.current = true
    setSaving(true)
    setJustSaved(false)
    setSaveError(null)
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    try {
      await saver(targetPath, next)
      if (!mountedRef.current || contextEpochRef.current !== startEpoch || activeProjectPathRef.current !== targetPath) {
        return false
      }
      onSaved(next)
      setJustSaved(true)
      savedTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setJustSaved(false)
      }, 2400)
      return true
    } catch (err: unknown) {
      if (!mountedRef.current || contextEpochRef.current !== startEpoch || activeProjectPathRef.current !== targetPath) {
        return false
      }
      setSaveError(toErrorMessage(err))
      return false
    } finally {
      if (mountedRef.current && contextEpochRef.current === startEpoch) {
        savingRef.current = false
        setSaving(false)
      }
    }
  }

  return { saving, justSaved, saveError, persistBlueprint }
}

function useWorldStudioNavigation(
  navigateWithReturn: ((view: "soul" | "stateLedger" | "storyChronicle" | "canonEditor", opts?: { soulTab?: "workstation" }) => void) | undefined,
) {
  return useMemo(
    () => ({
      onOpenWorkstation: navigateWithReturn ? () => navigateWithReturn("soul", { soulTab: "workstation" }) : undefined,
      onOpenStateLedger: navigateWithReturn ? () => navigateWithReturn("stateLedger") : undefined,
      onOpenStoryChronicle: navigateWithReturn ? () => navigateWithReturn("storyChronicle") : undefined,
      onOpenCanonEditor: navigateWithReturn ? () => navigateWithReturn("canonEditor") : undefined,
    }),
    [navigateWithReturn],
  )
}

function resolveWorldNextStep(args: {
  t: (key: string) => string
  projectPath: string | null
  loading: boolean
  error: string | null
  isCorruptError: boolean
  snapshot: WorldBlueprintSnapshot | null
}): string | null {
  const { t, projectPath, loading, error, isCorruptError, snapshot } = args
  if (!projectPath) return t("novel.worldLibrary.nextStepNoProject")
  if (loading) return null
  if (error) return isCorruptError ? t("novel.worldLibrary.nextStepCorrupt") : t("novel.worldLibrary.nextStepError")
  if (!snapshot) return t("novel.worldLibrary.nextStepEmpty")
  return snapshot.validation.verdict === "complete"
    ? t("novel.worldLibrary.nextStepComplete")
    : t("novel.worldLibrary.nextStepIncomplete")
}

function WorldLibraryMainContent(props: {
  projectPath: string | null
  loading: boolean
  error: string | null
  isCorruptError: boolean
  saving: boolean
  justSaved: boolean
  saveError: string | null
  corruptResetPending: boolean
  snapshot: WorldBlueprintSnapshot | null
  mutations: WorldLibraryMutations | null
  activeSection: WorldEditorialSectionId
  stats: WorldBlueprintStats
  filledLayers: number
  errorCount: number
  warnCount: number
  setting: SettingProjection | null
  settingError: string | null
  settingLoading: boolean
  structuredEntries: RelationshipLibrarySnapshotView["entries"]
  onSelectSection: (section: WorldEditorialSectionId) => void
  onRequestCorruptReset: () => void
  onCancelCorruptReset: () => void
  onConfirmCorruptReset: () => Promise<void>
  onRetry: () => void
  onCreateSeed: (worldType: string, mode: "seed" | "empty") => Promise<void>
  onOpenWorkstation?: () => void
  onOpenCanonEditor?: () => void
  onBookRulesSaved: () => void
}) {
  const { t } = useTranslation()
  if (!props.projectPath) {
    return (
      <section className="editorial-paper-sheet p-5 sm:p-6">
        <p className="text-xs text-muted-foreground" data-testid="world-library-no-project">
          {t("novel.worldLibrary.noProject")}
        </p>
      </section>
    )
  }
  if (props.loading) {
    return (
      <section className="editorial-paper-sheet p-5 sm:p-6">
        <div role="status" className="flex flex-col gap-3" data-testid="world-library-loading">
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            <span>{t("common.loading")}</span>
          </p>
          <div className="skeleton-bar h-5 w-44 rounded" />
          <div className="grid grid-cols-1 gap-2.5 @md/main:grid-cols-2">
            <div className="skeleton-bar h-20 rounded-xl" />
            <div className="skeleton-bar h-20 rounded-xl" />
          </div>
        </div>
      </section>
    )
  }
  if (props.error) {
    return (
      <section className="editorial-paper-sheet p-5 sm:p-6">
        <WorldLibraryErrorPanel
          error={props.error}
          isCorrupt={props.isCorruptError}
          saving={props.saving}
          saveError={props.saveError}
          resetConfirmPending={props.corruptResetPending}
          onRequestCorruptReset={props.onRequestCorruptReset}
          onCancelCorruptReset={props.onCancelCorruptReset}
          onConfirmCorruptReset={props.onConfirmCorruptReset}
          onRetry={props.onRetry}
        />
      </section>
    )
  }
  if (!props.snapshot || !props.mutations) {
    return (
      <section className="editorial-paper-sheet p-5 sm:p-6">
        <WorldLibraryEmptySeedCard
          key={props.projectPath}
          saving={props.saving}
          saveError={props.saveError}
          onCreateSeed={props.onCreateSeed}
        />
      </section>
    )
  }
  return (
    <WorldLibrarySnapshotBody
      {...props.mutations}
      activeSection={props.activeSection}
      onSelectSection={props.onSelectSection}
      snapshot={props.snapshot}
      stats={props.stats}
      saving={props.saving}
      justSaved={props.justSaved}
      saveError={props.saveError}
      projectPath={props.projectPath}
      filledLayers={props.filledLayers}
      errorCount={props.errorCount}
      warnCount={props.warnCount}
      setting={props.setting}
      settingError={props.settingError}
      settingLoading={props.settingLoading}
      structuredEntries={props.structuredEntries}
      onOpenWorkstation={props.onOpenWorkstation}
      onOpenCanonEditor={props.onOpenCanonEditor}
      onBookRulesSaved={props.onBookRulesSaved}
    />
  )
}

export function WorldLibraryView({
  loader = loadWorldBlueprintSnapshot,
  settingLoader = loadSettingProjection,
  relationshipLoader = loadRelationshipLibrarySnapshot,
  saver = saveWorldBlueprint,
}: WorldLibraryViewProps) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const worldLibraryTarget = useWikiStore((s) => s.worldLibraryTarget)
  const setWorldLibraryTarget = useWikiStore((s) => s.setWorldLibraryTarget)
  const navigateWithReturn = useWikiStore((s) => s.navigateWithReturn)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [corruptResetPending, setCorruptResetPending] = useState(false)
  const [activeSection, setActiveSection] = useState<WorldEditorialSectionId>("overview")
  const projectPath = project ? normalizePath(project.path) : null
  const resetPendingRef = useRef(() => setCorruptResetPending(false))
  const dataVersionRef = useRef(dataVersion)
  dataVersionRef.current = dataVersion
  const selfSavedDataVersionRef = useRef<number | null>(null)
  const studioNav = useWorldStudioNavigation(navigateWithReturn)

  useEffect(() => {
    if (!worldLibraryTarget) return
    const validSections: readonly WorldEditorialSectionId[] = [
      "overview", "rules-origin", "nature-geo", "society-culture",
      "power-politics", "history-conflict", "people-relations", "validation", "all-layers",
    ]
    if (worldLibraryTarget.sectionId && validSections.includes(worldLibraryTarget.sectionId as WorldEditorialSectionId)) {
      setActiveSection(worldLibraryTarget.sectionId as WorldEditorialSectionId)
    } else if (worldLibraryTarget.layerKey) {
      const group = WORLD_EDITORIAL_LAYER_GROUPS.find((g) => g.layers.includes(worldLibraryTarget.layerKey as WorldLayer))
      setActiveSection(group ? group.id : "all-layers")
    }
    setWorldLibraryTarget?.(null)
  }, [worldLibraryTarget, setWorldLibraryTarget])

  const { snapshot, setSnapshot, loading, error, setError, setting, settingError, settingLoading, structured } =
    useWorldLibraryReadState({
      projectPath, dataVersion, reloadNonce, selfSavedDataVersionRef,
      loader, settingLoader, relationshipLoader, onResetPending: resetPendingRef.current,
    })

  const { saving, justSaved, saveError, persistBlueprint } = useWorldLibraryPersistence({
    projectPath,
    saver,
    onSaved: (next) => {
      setSnapshot(buildSnapshotFromBlueprint(next))
      setError(null)
      setCorruptResetPending(false)
      selfSavedDataVersionRef.current = dataVersionRef.current + 1
      bumpDataVersion?.()
    },
    onProjectChange: () => {
      setCorruptResetPending(false)
      setActiveSection("overview")
    },
  })

  const handleCreateSeed = async (worldType: string, mode: "seed" | "empty") => {
    await persistBlueprint(createSeedWorldBlueprint(worldType, mode))
  }
  const handleConfirmCorruptReset = async () => {
    if (!corruptResetPending) return
    await persistBlueprint(createSeedWorldBlueprint(undefined, "seed"))
  }

  const isCorruptError = isCorruptWorldBlueprintError(error)
  const filledLayers = WORLD_LAYERS.filter((layer) => (snapshot?.blueprint.layers[layer]?.length ?? 0) > 0).length
  const findings = snapshot?.validation.findings ?? EMPTY_FINDINGS
  const errors = findings.filter((f) => f.severity === "error")
  const warns = findings.filter((f) => f.severity === "warn")
  const cast = setting?.cast ?? EMPTY_CAST_ROWS
  const edges = setting?.edges ?? EMPTY_RELATION_EDGES
  const structuredEntries = structured?.entries ?? EMPTY_STRUCTURED_ENTRIES
  const crossRefsCount = snapshot?.blueprint.crossRefs?.length ?? 0
  const historyConflictsCount =
    (snapshot?.blueprint.layers.history?.length ?? 0) + (snapshot?.blueprint.layers.conflicts?.length ?? 0)
  const blueprintStats = useMemo(() => computeWorldBlueprintStats(snapshot?.blueprint), [snapshot?.blueprint])
  const mutations = snapshot ? buildWorldLibraryMutations(snapshot.blueprint, persistBlueprint) : null
  const worldNextStep = resolveWorldNextStep({ t, projectPath, loading, error, isCorruptError, snapshot })
  const navItems = buildWorldNavItems({
    t, blueprint: snapshot?.blueprint ?? null, filledLayers, totalLayers: WORLD_LAYERS.length,
    findingsCount: findings.length, relationsCount: crossRefsCount + edges.length,
  })

  return (
    <EditorialStudioShell
      testId="world-library-view"
      header={
        <>
          <div className="flex items-center gap-2.5">
            <Globe2 className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <h1 className="text-lg font-semibold tracking-tight text-foreground">{t("novel.worldLibrary.title")}</h1>
            <span className="rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
              {t("novel.worldLibrary.studioEditable")}
            </span>
          </div>
          {worldNextStep ? <p className="text-xs text-muted-foreground">{worldNextStep}</p> : null}
        </>
      }
      leftRail={
        <EditorialCategoryNav
          title={t("novel.worldLibrary.editorial.categoryNavTitle")}
          items={navItems}
          activeId={activeSection}
          onSelect={(id) => setActiveSection(id as WorldEditorialSectionId)}
        />
      }
      main={
        <WorldLibraryMainContent
          projectPath={projectPath} loading={loading} error={error} isCorruptError={isCorruptError}
          saving={saving} justSaved={justSaved} saveError={saveError} corruptResetPending={corruptResetPending}
          snapshot={snapshot} mutations={mutations} activeSection={activeSection} stats={blueprintStats}
          filledLayers={filledLayers} errorCount={errors.length} warnCount={warns.length}
          setting={setting} settingError={settingError} settingLoading={settingLoading}
          structuredEntries={structuredEntries} onSelectSection={setActiveSection}
          onRequestCorruptReset={() => setCorruptResetPending(true)}
          onCancelCorruptReset={() => setCorruptResetPending(false)}
          onConfirmCorruptReset={handleConfirmCorruptReset}
          onRetry={() => setReloadNonce((n) => n + 1)}
          onCreateSeed={handleCreateSeed}
          onOpenWorkstation={studioNav.onOpenWorkstation}
          onOpenCanonEditor={studioNav.onOpenCanonEditor}
          onBookRulesSaved={() => bumpDataVersion?.()}
        />
      }
      rightRail={
        <WorldLibraryRightRail
          hasProject={Boolean(projectPath)} hasSnapshot={Boolean(snapshot)} loading={loading}
          hasError={Boolean(error)} saving={saving} verdict={snapshot?.validation.verdict ?? null}
          filledLayers={filledLayers} totalLayers={WORLD_LAYERS.length} crossRefsCount={crossRefsCount}
          castCount={cast.length} edgesCount={edges.length} historyConflictsCount={historyConflictsCount}
          activeSection={activeSection} onSelectSection={setActiveSection}
          onQuickSeed={() => void handleCreateSeed("", "seed")} stats={blueprintStats}
          onOpenStateLedger={studioNav.onOpenStateLedger}
          onOpenStoryChronicle={studioNav.onOpenStoryChronicle}
          onOpenCanonEditor={studioNav.onOpenCanonEditor}
        />
      }
    />
  )
}
