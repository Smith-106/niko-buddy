"use client"

/**
 * character-workstation-view — 角色分离工作台（roadmap C7）。
 *
 * ── 设计来源（借模式，不抄码） ─────────────────────────────
 * 参考 open-write-studio 的「工位（workstation）」理念：每位作者/写作角色拥有
 * 独立工作位，互不干扰、可随时切换往返而不丢失上下文。本组件把该理念落到「角色」
 * 维度：每个角色是一个独立 station（工位），各自拥有隔离的草稿态与编辑焦点。
 *
 * 说明：仓库中不存在 reference/open-write-studio/ 目录（已核对当前文件树与 git
 * 全部分支），故「工位」模式理念取自任务描述 + 仓库既有角色组件的交互惯例，
 * 未复制任何参考代码：
 *   - character-selection-panel.tsx（角色列表选中态/多态/空态）
 *   - character-aura-view.tsx（分栏 + 左侧选中态 + 主区渲染）
 *   - book-analysis-character-panel.tsx（左列角色选择、右列详情、空态）
 *
 * ── 角色分离的最小有价值形态（三种状态互不串扰） ─────────
 * 1. 分位切换隔离：每个角色一个 station，本组件持有 `drafts: Record<id, string>`
 *    草稿缓冲与 `activeId`；切换角色只换「当前工位」，各角色草稿按 id 独立保留，
 *    互不覆盖。
 * 2. 编辑焦点隔离：每个 station 用 `key={id}` 挂载，切走时整棵 station DOM 卸载、
 *    切回时全新挂载——编辑光标/未提交状态天然不跨角色泄漏（等价于独立工作台）。
 * 3. 空角色安全：characters 为空时渲染提示性空态，不挂载任何可聚焦编辑控件。
 *
 * ── 推荐宿主视图 ──────────────────────────────────────────
 * 推荐在 Write 模式的写作面板内作「角色工作台」宿主，例如：
 *
 *    <CharacterWorkstationView
 *      characters={characters}
 *      onBasicDraftChange={(id, text) => { void persistCharacterDraft(id, text) }}
 *    />
 *
 * 本组件是纯展示/交互壳（受控 + 非受控双模），不直接读写项目文件，业务持久化交由
 * 宿主通过 onBasicDraftChange 处理。未修改任何共享布局文件。
 */

import { Suspense, lazy, memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowUpRight, Globe2, Network, Replace, ShieldCheck, User } from "lucide-react"
import { EditorialRailCard, EditorialStudioShell } from "@/components/ui/editorial-studio-shell"
import { getTabId, useStudioTabs } from "@/components/ui/studio-tabs"
import type { CastRow, RelationshipEdge } from "@/lib/novel/control-plane"
import { normalizePath } from "@/lib/path-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { EntityRenameDialog } from "./entity-rename-dialog"

const CharacterRelationSection = lazy(() =>
  import("./character-relation-canvas").then((m) => ({ default: m.CharacterRelationSection })),
)

export interface StructuredWorkstationRelation {
  readonly from: string
  readonly to: string
  readonly kind: string
  readonly strength?: number
  readonly note?: string
}

type StudioPaneMode = "station" | "split" | "graph"

/** 一个角色工位的输入数据。字段取自既有角色类型（RecognizedCharacter /
 *  ExtractedCharacter / book.characters）的无耦合公共子集，宿主可用 map 收敛传入。 */
export interface CharacterWorkstationItem {
  id: string
  name: string
  /** 角色定位标签（主角/配角/反派…）。 */
  category?: string
  /** 重要度 0-100（可省略）。 */
  importanceScore?: number
  /** 短描述（可省略）。 */
  description?: string
  /** 出场次数（可省略）。 */
  appearances?: number
}

export interface CharacterWorkstationViewProps {
  characters: CharacterWorkstationItem[]
  /** 受控：当前激活角色 id。缺省走内部 state（非受控）。 */
  activeCharacterId?: string | null
  /** 激活角色变更回调；受控/非受控都会调用，供宿主同步选中态。 */
  onActiveCharacterChange?: (id: string) => void
  /** 角色草稿变更回调（用于业务落库）。 */
  onBasicDraftChange?: (id: string, draft: string) => void
  /** 非受控场景的种子草稿（纯初始值，无副作用）。 */
  initialDrafts?: Record<string, string>
  /** 受控草稿表（按角色 id 隔离）。传入时直接消费受控草稿，不写内部 drafts state。 */
  drafts?: Record<string, string>
  /** 显式将当前角色草稿写入正式角色设定实体（Draft-first）。 */
  onCommitToCharacter?: (character: CharacterWorkstationItem, draft: string) => void | Promise<void>
  /** 正在提交写入正式设定的角色 id。 */
  committingId?: string | null
  /** 写入正式设定后的成功提示文本。 */
  commitNotice?: string | null
  /** 写入正式设定失败后的错误提示文本。 */
  commitError?: string | null
  /** 布局模式：embedded（默认，弹窗内嵌）或 studio（三区工作室全画布）。 */
  layout?: "embedded" | "studio"
  /** 内嵌模式下“在工作室打开”深链回调。 */
  onOpenInStudio?: () => void
  /** 工作室右轨：跳转世界库人物与关系。 */
  onJumpToWorldLibrary?: () => void
  /** 工作室右轨：跳转审校中心角色一致性报告。 */
  onJumpToReview?: () => void
  /** 可选：来自 SettingProjection 的出场角色元数据（用于人物关系网可视化）。 */
  castRows?: readonly CastRow[]
  /** 可选：来自 SettingProjection 的角色关系边。 */
  relationEdges?: readonly RelationshipEdge[]
  /** 可选：来自关系资产库的结构化关系条目。 */
  structuredEntries?: readonly StructuredWorkstationRelation[]
  /** 可选：项目根目录（缺省自动从 wiki-store 读取，供全局安全更名使用）。 */
  projectPath?: string
}

function resolveCategoryLabel(
  c: CharacterWorkstationItem,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  return c.category ?? t("novel.workstation.defaultCategory")
}

function CharacterWorkstationEmbeddedShell({
  characters,
  effectiveActiveId,
  onSelect,
  onOpenInStudio,
  stationMain,
  tabIdPrefix,
  panelMounted,
}: {
  characters: CharacterWorkstationItem[]
  effectiveActiveId: string
  onSelect: (id: string) => void
  onOpenInStudio?: () => void
  stationMain: React.ReactNode
  tabIdPrefix: string
  panelMounted: boolean
}) {
  const { t } = useTranslation()
  return (
    <section
      aria-label={t("novel.characterSplitWorkstation")}
      className="editorial-studio-canvas flex h-full min-h-0 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-border/75 bg-card/85 px-5 py-3.5">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-foreground">{t("novel.characterWorkstation")}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t("novel.workstation.subtitle")}</p>
        </div>
        <div className="flex items-center gap-2">
          {characters.length > 0 ? (
            <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs tabular-nums text-muted-foreground">
              {t("novel.workstation.stationCount", { count: characters.length })}
            </span>
          ) : null}
          {onOpenInStudio ? (
            <button
              type="button"
              data-testid="workstation-open-studio-btn"
              onClick={onOpenInStudio}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span>{t("novel.workstation.openInStudio")}</span>
              <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      <CharacterStationSwitcher
        characters={characters}
        activeId={effectiveActiveId}
        onSelect={onSelect}
        tabIdPrefix={tabIdPrefix}
        panelMounted={panelMounted}
      />

      <div className="min-h-0 flex-1 overflow-y-auto subtle-scroll p-4 sm:p-5">
        {stationMain}
      </div>
    </section>
  )
}

function CharacterWorkstationStudioModeTabs({
  studioMode,
  onChange,
}: {
  studioMode: StudioPaneMode
  onChange: (mode: StudioPaneMode) => void
}) {
  const { t } = useTranslation()
  const tabs: ReadonlyArray<{ id: StudioPaneMode; label: string }> = [
    { id: "station", label: t("novel.characterRelation.modeStation") },
    { id: "split", label: t("novel.characterRelation.modeSplit") },
    { id: "graph", label: t("novel.characterRelation.modeGraph") },
  ]
  return (
    <div
      role="group"
      aria-label={t("novel.characterRelation.modeLabel")}
      data-testid="workstation-studio-mode-switcher"
      className="inline-flex items-center gap-0.5 rounded-full border border-border/75 bg-muted/35 p-0.5 text-[11px]"
    >
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          aria-pressed={studioMode === tab.id}
          data-testid={`workstation-studio-mode-${tab.id}`}
          onClick={() => onChange(tab.id)}
          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 transition-colors ${
            studioMode === tab.id
              ? "bg-card font-semibold text-foreground elevation-1"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {tab.id === "graph" ? <Network className="h-3 w-3" aria-hidden="true" /> : null}
          <span>{tab.label}</span>
        </button>
      ))}
    </div>
  )
}

const MemoizedWorkstationRelationPane = memo(function MemoizedWorkstationRelationPane({
  characters,
  castRows,
  relationEdges,
  structuredEntries,
  activeCharacterId,
  onSelectCharacter,
  tall,
}: {
  characters: CharacterWorkstationItem[]
  castRows?: readonly CastRow[]
  relationEdges?: readonly RelationshipEdge[]
  structuredEntries?: readonly StructuredWorkstationRelation[]
  activeCharacterId: string | null
  onSelectCharacter: (id: string) => void
  tall: boolean
}) {
  const { t } = useTranslation()
  const mappedCharacters = useMemo(
    () =>
      characters.map((ch) => ({
        id: ch.id,
        name: ch.name,
        category: ch.category,
        location: ch.description,
        relationCount: ch.appearances,
      })),
    [characters],
  )
  return (
    <Suspense
      fallback={
        <div className="editorial-paper-sheet flex h-40 items-center justify-center text-xs text-muted-foreground">
          {t("common.loading")}
        </div>
      }
    >
      <CharacterRelationSection
        characters={mappedCharacters}
        castRows={castRows}
        relationEdges={relationEdges}
        structuredEntries={structuredEntries}
        activeCharacterId={activeCharacterId}
        onSelectCharacter={onSelectCharacter}
        tall={tall}
      />
    </Suspense>
  )
})

function CharacterWorkstationStudioMain({
  studioMode,
  stationMain,
  characters,
  castRows,
  relationEdges,
  structuredEntries,
  effectiveActiveId,
  onSelect,
}: {
  studioMode: StudioPaneMode
  stationMain: React.ReactNode
  characters: CharacterWorkstationItem[]
  castRows?: readonly CastRow[]
  relationEdges?: readonly RelationshipEdge[]
  structuredEntries?: readonly StructuredWorkstationRelation[]
  effectiveActiveId: string
  onSelect: (id: string) => void
}) {
  if (studioMode === "station") return <>{stationMain}</>

  const relationNode = (
    <MemoizedWorkstationRelationPane
      characters={characters}
      castRows={castRows}
      relationEdges={relationEdges}
      structuredEntries={structuredEntries}
      activeCharacterId={effectiveActiveId || null}
      onSelectCharacter={onSelect}
      tall={studioMode === "graph"}
    />
  )

  if (studioMode === "graph") return relationNode
  return (
    <div className="flex flex-col gap-4">
      {relationNode}
      {stationMain}
    </div>
  )
}

function CharacterWorkstationStudioView({
  characters,
  studioMode,
  onStudioModeChange,
  effectiveActiveId,
  onSelect,
  stationTabsPrefix,
  panelMounted,
  stationMain,
  castRows,
  relationEdges,
  structuredEntries,
  onJumpToWorldLibrary,
  onJumpToReview,
}: {
  characters: CharacterWorkstationItem[]
  studioMode: StudioPaneMode
  onStudioModeChange: (mode: StudioPaneMode) => void
  effectiveActiveId: string
  onSelect: (id: string) => void
  stationTabsPrefix: string
  panelMounted: boolean
  stationMain: React.ReactNode
  castRows?: readonly CastRow[]
  relationEdges?: readonly RelationshipEdge[]
  structuredEntries?: readonly StructuredWorkstationRelation[]
  onJumpToWorldLibrary?: () => void
  onJumpToReview?: () => void
}) {
  const { t } = useTranslation()
  return (
    <EditorialStudioShell
      testId="character-workstation-studio"
      header={
        <>
          <div className="flex items-center gap-2.5">
            <User className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <h1 className="text-base font-semibold tracking-tight text-foreground">
              {t("novel.characterWorkstation")}
            </h1>
            {characters.length > 0 ? (
              <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                {t("novel.workstation.stationCount", { count: characters.length })}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {characters.length > 0 ? (
              <CharacterWorkstationStudioModeTabs studioMode={studioMode} onChange={onStudioModeChange} />
            ) : null}
            <p className="text-xs text-muted-foreground">{t("novel.workstation.subtitle")}</p>
          </div>
        </>
      }
      leftRail={
        <div className="flex flex-col gap-2">
          <div className="px-3 text-xs font-medium text-muted-foreground">
            {t("novel.workstation.studioRosterTitle")}
          </div>
          <CharacterStationSwitcher
            characters={characters}
            activeId={effectiveActiveId}
            onSelect={onSelect}
            orientation="vertical"
            tabIdPrefix={stationTabsPrefix}
            panelMounted={panelMounted}
          />
        </div>
      }
      main={
        <CharacterWorkstationStudioMain
          studioMode={studioMode}
          stationMain={stationMain}
          characters={characters}
          castRows={castRows}
          relationEdges={relationEdges}
          structuredEntries={structuredEntries}
          effectiveActiveId={effectiveActiveId}
          onSelect={onSelect}
        />
      }
      rightRail={
        <CharacterWorkstationStudioRail
          onJumpToWorldLibrary={onJumpToWorldLibrary}
          onJumpToReview={onJumpToReview}
        />
      }
    />
  )
}

export function CharacterWorkstationView(props: CharacterWorkstationViewProps) {
  const { t } = useTranslation()
  const {
    characters, activeCharacterId, onActiveCharacterChange, onBasicDraftChange,
    initialDrafts = {}, drafts: controlledDrafts, onCommitToCharacter,
    committingId = null, commitNotice = null, commitError = null,
    layout = "embedded", onOpenInStudio, onJumpToWorldLibrary, onJumpToReview,
    castRows, relationEdges, structuredEntries, projectPath,
  } = props

  const storeProjectPath = useWikiStore((s) => s.project?.path ?? "")
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const effectiveProjectPath = normalizePath(projectPath ?? storeProjectPath)
  const [renameOpen, setRenameOpen] = useState(false)

  const hasGraphData = Boolean(
    (relationEdges && relationEdges.length > 0) || (structuredEntries && structuredEntries.length > 0),
  )
  const [studioMode, setStudioMode] = useState<StudioPaneMode>(() => (hasGraphData ? "split" : "station"))

  const isControlled = activeCharacterId !== undefined
  const firstId = characters[0]?.id ?? ""
  const [internalActiveId, setInternalActiveId] = useState<string>(firstId)
  const activeId = isControlled ? (activeCharacterId ?? null) : internalActiveId
  const [drafts, setDrafts] = useState<Record<string, string>>(() => ({ ...initialDrafts }))

  const effectiveActiveId =
    activeId && characters.some((c) => c.id === activeId) ? activeId : firstId
  const activeCharacter = characters.find((c) => c.id === effectiveActiveId) ?? null

  const selectStateRef = useRef({ effectiveActiveId, isControlled, onActiveCharacterChange })
  selectStateRef.current = { effectiveActiveId, isControlled, onActiveCharacterChange }

  const handleSelect = useCallback((nextId: string) => {
    const state = selectStateRef.current
    if (state.effectiveActiveId === nextId) return
    if (!state.isControlled) setInternalActiveId(nextId)
    state.onActiveCharacterChange?.(nextId)
  }, [])

  function handleDraft(nextDraft: string) {
    const active = activeCharacter!
    if (!controlledDrafts) {
      setDrafts((prev) => ({ ...prev, [active.id]: nextDraft }))
    }
    onBasicDraftChange?.(active.id, nextDraft)
  }

  const stationTabsPrefix = useId()
  const activeDraft = activeCharacter
    ? (controlledDrafts ?? drafts)[activeCharacter.id]
    : undefined
  const stationPanelMounted = Boolean(activeCharacter) && (layout !== "studio" || studioMode !== "graph")

  const stationMain = activeCharacter ? (
    <CharacterStation
      key={activeCharacter.id}
      character={activeCharacter}
      draft={activeDraft}
      onDraftChange={handleDraft}
      onCommitToCharacter={onCommitToCharacter}
      onOpenRename={() => setRenameOpen(true)}
      committing={committingId === activeCharacter.id}
      commitNotice={commitNotice}
      commitError={commitError}
      labelledBy={getTabId(stationTabsPrefix, activeCharacter.id)}
    />
  ) : (
    <div
      role="status"
      className="editorial-paper-sheet flex min-h-40 w-full items-center justify-center p-6 text-center text-sm text-muted-foreground"
    >
      {characters.length === 0
        ? t("novel.workstation.emptyCharactersHint")
        : t("novel.workstation.emptyStationHint")}
    </div>
  )

  return (
    <>
      {layout === "studio" ? (
        <CharacterWorkstationStudioView
          characters={characters}
          studioMode={studioMode}
          onStudioModeChange={setStudioMode}
          effectiveActiveId={effectiveActiveId}
          onSelect={handleSelect}
          stationTabsPrefix={stationTabsPrefix}
          panelMounted={stationPanelMounted}
          stationMain={stationMain}
          castRows={castRows}
          relationEdges={relationEdges}
          structuredEntries={structuredEntries}
          onJumpToWorldLibrary={onJumpToWorldLibrary}
          onJumpToReview={onJumpToReview}
        />
      ) : (
        <CharacterWorkstationEmbeddedShell
          characters={characters}
          effectiveActiveId={effectiveActiveId}
          onSelect={handleSelect}
          onOpenInStudio={onOpenInStudio}
          stationMain={stationMain}
          tabIdPrefix={stationTabsPrefix}
          panelMounted={stationPanelMounted}
        />
      )}
      <EntityRenameDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        projectPath={effectiveProjectPath}
        initialOldName={activeCharacter?.name ?? ""}
        onRenamed={() => { bumpDataVersion?.() }}
      />
    </>
  )
}

function CharacterWorkstationStudioRail({
  onJumpToWorldLibrary,
  onJumpToReview,
}: {
  onJumpToWorldLibrary?: () => void
  onJumpToReview?: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <EditorialRailCard
        testId="workstation-rail-status"
        title={t("novel.workstation.studioStatusCardTitle")}
        icon={<User className="h-4 w-4" />}
        description={t("novel.workstation.studioStatusCardDesc")}
      />
      <EditorialRailCard
        testId="workstation-rail-links"
        title={t("novel.workstation.studioLinksCardTitle")}
        icon={<Globe2 className="h-4 w-4" />}
        description={t("novel.workstation.studioLinksCardDesc")}
      >
        <div className="flex flex-col gap-2">
          {onJumpToWorldLibrary ? (
            <button
              type="button"
              data-testid="workstation-jump-world-btn"
              onClick={onJumpToWorldLibrary}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Globe2 className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              <span>{t("novel.workstation.jumpToWorldLibrary")}</span>
            </button>
          ) : null}
          {onJumpToReview ? (
            <button
              type="button"
              data-testid="workstation-jump-review-btn"
              onClick={onJumpToReview}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ShieldCheck className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              <span>{t("novel.workstation.jumpToReview")}</span>
            </button>
          ) : null}
        </div>
      </EditorialRailCard>
    </>
  )
}

/** 角色切换条：roving tabindex 键盘可达（←/→/↑/↓/Home/End），支持横向（内嵌）与纵向（工作室花名册）。 */
export function CharacterStationSwitcher({
  characters,
  activeId,
  onSelect,
  orientation = "horizontal",
  panelId = "character-station-panel",
  panelMounted = true,
  tabIdPrefix,
}: {
  characters: CharacterWorkstationItem[]
  activeId: string | null
  onSelect: (id: string) => void
  orientation?: "horizontal" | "vertical"
  panelId?: string
  panelMounted?: boolean
  tabIdPrefix?: string
}) {
  const { t } = useTranslation()
  const isVertical = orientation === "vertical"

  const tabs = useMemo(
    () => characters.map((c) => ({ id: c.id, label: `${resolveCategoryLabel(c, t)} · ${c.name}` })),
    [characters, t],
  )
  const tabIds = useMemo(() => tabs.map((tab) => tab.id), [tabs])
  const tabsController = useStudioTabs({
    ids: tabIds,
    activeId,
    onSelect,
    orientation,
    idPrefix: tabIdPrefix,
    sharedPanelId: panelId,
    panelMounted: panelMounted && tabs.length > 0,
    acceptAllArrows: true,
  })

  if (tabs.length === 0) {
    return (
      <div
        role="tablist"
        aria-orientation={orientation}
        aria-label={t("novel.characterStationSwitch")}
        className={isVertical ? "px-3 py-2" : "flex shrink-0 border-b border-border/70 bg-card/60 px-5 py-2.5"}
      >
        <span className="px-2 py-1 text-xs text-muted-foreground">{t("novel.noStationToSwitch")}</span>
      </div>
    )
  }

  return (
    <div
      {...tabsController.getTabListProps(t("novel.characterStationSwitch"))}
      className={
        isVertical
          ? "flex max-h-[calc(100vh-14rem)] flex-col gap-1 overflow-y-auto subtle-scroll"
          : "flex shrink-0 flex-wrap gap-1.5 border-b border-border/70 bg-card/60 px-4 py-2.5"
      }
    >
      {tabs.map((tab) => {
        const selected = activeId === tab.id
        return (
          <button
            key={tab.id}
            {...tabsController.getTabProps(tab.id)}
            data-testid={`workstation-tab-${tab.id}`}
            className={`${
              isVertical
                ? "flex w-full items-center rounded-lg px-3 py-2 text-left text-sm"
                : "rounded-full px-3.5 py-1.5 text-sm"
            } transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              selected
                ? "bg-accent font-semibold text-foreground"
                : "text-muted-foreground qm-hover"
            }`}
          >
            <span className="truncate">{tab.label}</span>
          </button>
        )
      })}
    </div>
  )
}

function CharacterStationCommitConfirm({
  character,
  committing,
  onConfirm,
  onCancel,
}: {
  character: CharacterWorkstationItem
  committing: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const titleId = useId()
  const descId = useId()
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    cancelBtnRef.current?.focus()
  }, [])

  return (
    <div
      role="alertdialog"
      data-inline-alert="true"
      aria-labelledby={titleId}
      aria-describedby={descId}
      data-testid={`station-commit-confirm-${character.id}`}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation()
          onCancel()
        }
      }}
      className="mt-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs"
    >
      <p id={titleId} className="font-medium text-foreground">
        {t("novel.workstation.commitConfirmTitle", { name: character.name })}
      </p>
      <p id={descId} className="mt-1 text-muted-foreground">
        {t("novel.workstation.commitConfirmDesc")}
      </p>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <button
          ref={cancelBtnRef}
          type="button"
          data-testid={`station-commit-cancel-${character.id}`}
          disabled={committing}
          onClick={onCancel}
          className="rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          {t("novel.workstation.commitCancel")}
        </button>
        <button
          type="button"
          data-testid={`station-commit-confirm-action-${character.id}`}
          disabled={committing}
          onClick={onConfirm}
          className="rounded-full bg-primary px-3.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          {committing ? t("novel.workstation.committing") : t("novel.workstation.commitConfirmAction")}
        </button>
      </div>
    </div>
  )
}

interface CharacterStationProps {
  character: CharacterWorkstationItem
  draft?: string
  onDraftChange: (draft: string) => void
  onCommitToCharacter?: (character: CharacterWorkstationItem, draft: string) => void | Promise<void>
  onOpenRename?: () => void
  committing: boolean
  commitNotice: string | null
  commitError: string | null
  panelId?: string
  labelledBy?: string
}

function CharacterStationHeader({
  character,
  category,
  draftText,
  onOpenRename,
}: {
  character: CharacterWorkstationItem
  category: string
  draftText: string
  onOpenRename?: () => void
}) {
  const { t } = useTranslation()
  return (
    <header className="flex flex-wrap items-center gap-2.5 border-b border-border/65 pb-4">
      <div className="flex items-center gap-2">
        <span className="flex h-8 w-8 items-center justify-center rounded-full bg-secondary text-primary" aria-hidden="true">
          <User className="h-4 w-4" />
        </span>
        <h3 className="text-lg font-semibold tracking-tight text-foreground">{character.name}</h3>
        <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs text-muted-foreground">
          {category}
        </span>
      </div>
      {character.importanceScore !== undefined ? (
        <span className="text-xs tabular-nums text-muted-foreground">
          {t("novel.workstation.importanceLabel", { score: character.importanceScore })}
        </span>
      ) : null}
      {character.appearances !== undefined ? (
        <span className="text-xs tabular-nums text-muted-foreground">
          {t("novel.workstation.appearancesLabel", { count: character.appearances })}
        </span>
      ) : null}
      <span className="text-xs text-muted-foreground">
        {t("novel.workstation.stationReady", { category })}
      </span>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {onOpenRename ? (
          <button
            type="button"
            data-testid={`station-rename-btn-${character.id}`}
            onClick={onOpenRename}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Replace className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
            <span>{t("novel.workstation.cascadeRename", { defaultValue: "全局更名" })}</span>
          </button>
        ) : null}
        <span
          data-testid={`station-draft-indicator-${character.id}`}
          className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-background/70 px-2.5 py-0.5 text-xs text-muted-foreground"
          aria-label={t("novel.workstation.draftIndicatorAria")}
        >
          <span className={`inline-block h-1.5 w-1.5 rounded-full ${draftText.trim() ? "bg-success" : "bg-muted-foreground/40"}`} aria-hidden="true" />
          {draftText.trim()
            ? t("novel.workstation.draftSavedChars", { count: draftText.trim().length })
            : t("novel.workstation.draftEmpty")}
        </span>
      </div>
    </header>
  )
}

/** 单个角色工位：专属草稿区 + 角色信息。由外层 key={id} 保证焦点隔离。 */
function CharacterStation({
  character,
  draft,
  onDraftChange,
  onCommitToCharacter,
  onOpenRename,
  committing,
  commitNotice,
  commitError,
  panelId = "character-station-panel",
  labelledBy,
}: CharacterStationProps) {
  const { t } = useTranslation()
  const draftText = draft ?? ""
  const category = resolveCategoryLabel(character, t)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const commitTriggerRef = useRef<HTMLButtonElement | null>(null)

  const handleCloseConfirm = () => {
    setConfirmOpen(false)
    queueMicrotask(() => {
      commitTriggerRef.current?.focus()
    })
  }

  return (
    <div
      id={panelId}
      role="tabpanel"
      aria-labelledby={labelledBy}
      className="editorial-paper-sheet flex w-full flex-col gap-5 p-5 sm:p-6"
    >
      <CharacterStationHeader
        character={character}
        category={category}
        draftText={draftText}
        onOpenRename={onOpenRename}
      />

      {character.description ? (
        <p className="text-sm leading-relaxed text-muted-foreground">{character.description}</p>
      ) : null}

      <label className="flex flex-col gap-2">
        <span className="text-sm font-medium text-foreground">{t("novel.draftByCharacter")}</span>
        <textarea
          data-testid={`station-draft-${character.id}`}
          value={draftText}
          onChange={(event) => onDraftChange(event.target.value)}
          placeholder={t("novel.workstation.emptyDraftPlaceholder")}
          rows={8}
          className="min-h-48 w-full resize-y rounded-lg border border-border/80 bg-background/70 px-3.5 py-3 text-sm leading-relaxed outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring"
        />
      </label>

      <p role="status" className="text-xs text-muted-foreground">
        {draftText.trim() ? t("novel.workstation.draftSavedHint") : t("novel.workstation.draftEmptyHint")}
      </p>

      {onCommitToCharacter ? (
        <div className="flex flex-col gap-2 border-t border-border/65 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {t("novel.workstation.commitHint")}
            </span>
            <button
              ref={commitTriggerRef}
              type="button"
              data-testid={`station-commit-btn-${character.id}`}
              disabled={!draftText.trim() || committing}
              aria-label={
                committing
                  ? t("novel.workstation.committing")
                  : t("novel.workstation.commitToCharacter")
              }
              onClick={() => setConfirmOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-primary-foreground transition-colors duration-150 hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              {committing
                ? t("novel.workstation.committing")
                : t("novel.workstation.commitToCharacter")}
            </button>
          </div>
          {confirmOpen ? (
            <CharacterStationCommitConfirm
              character={character}
              committing={committing}
              onCancel={handleCloseConfirm}
              onConfirm={() => {
                setConfirmOpen(false)
                void onCommitToCharacter(character, draftText)
              }}
            />
          ) : null}
          {commitNotice ? (
            <p
              role="status"
              data-testid={`station-commit-notice-${character.id}`}
              className="text-xs text-success-foreground"
            >
              {commitNotice}
            </p>
          ) : null}
          {commitError ? (
            <p
              role="alert"
              data-testid={`station-commit-error-${character.id}`}
              className="text-xs text-destructive"
            >
              {commitError}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
