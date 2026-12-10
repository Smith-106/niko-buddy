// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 世界观库 — Paper Ink Studio 书卷三栏门户子组件（纯展示/导航，Check #15 零写盘）。
 *
 * 将 13 层世界蓝图分组为 6 个编辑台主题门户（规则与起源 / 自然与地理 / 人文与社会 /
 * 势力与政治 / 历史与冲突 / 人物与关系），并提供右侧「世界状态」与「人物与关系网络」行动栏、
 * 校验发现区块与设定中心只读投影区块。
 */

import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"
import {
  ArrowRight,
  CheckCircle2,
  Compass,
  Crown,
  Database,
  ScrollText,
  Sparkles,
  Users,
  Layers,
} from "lucide-react"
import type { WorldBlueprint, WorldLayer, WorldValidation } from "@/lib/novel/canon"
import type { SettingProjection } from "@/lib/novel/control-plane"
import {
  EditorialRailCard,
  type EditorialCategoryNavItem,
  type EditorialOverviewTile,
} from "@/components/ui/editorial-studio-shell"

export type WorldLayerGroupId =
  | "rules-origin"
  | "nature-geo"
  | "society-culture"
  | "power-politics"
  | "history-conflict"

export type WorldEditorialSectionId =
  | "overview"
  | WorldLayerGroupId
  | "people-relations"
  | "validation"
  | "all-layers"

export interface WorldLayerGroupMeta {
  readonly id: WorldLayerGroupId
  readonly layers: readonly WorldLayer[]
  readonly titleKey: string
  readonly descKey: string
}

export const WORLD_EDITORIAL_LAYER_GROUPS: readonly WorldLayerGroupMeta[] = [
  {
    id: "rules-origin",
    layers: ["axioms", "background", "magicSystem", "technology"],
    titleKey: "novel.worldLibrary.editorial.groups.rulesOriginTitle",
    descKey: "novel.worldLibrary.editorial.groups.rulesOriginDesc",
  },
  {
    id: "nature-geo",
    layers: ["geography"],
    titleKey: "novel.worldLibrary.editorial.groups.natureGeoTitle",
    descKey: "novel.worldLibrary.editorial.groups.natureGeoDesc",
  },
  {
    id: "society-culture",
    layers: ["cultures", "races", "religions", "economy"],
    titleKey: "novel.worldLibrary.editorial.groups.societyCultureTitle",
    descKey: "novel.worldLibrary.editorial.groups.societyCultureDesc",
  },
  {
    id: "power-politics",
    layers: ["politics", "factions"],
    titleKey: "novel.worldLibrary.editorial.groups.powerPoliticsTitle",
    descKey: "novel.worldLibrary.editorial.groups.powerPoliticsDesc",
  },
  {
    id: "history-conflict",
    layers: ["history", "conflicts"],
    titleKey: "novel.worldLibrary.editorial.groups.historyConflictTitle",
    descKey: "novel.worldLibrary.editorial.groups.historyConflictDesc",
  },
]

function renderGroupIcon(id: WorldLayerGroupId | "people-relations"): ReactNode {
  switch (id) {
    case "rules-origin":
      return <Sparkles className="h-4 w-4" />
    case "nature-geo":
      return <Compass className="h-4 w-4" />
    case "society-culture":
      return <Layers className="h-4 w-4" />
    case "power-politics":
      return <Crown className="h-4 w-4" />
    case "history-conflict":
      return <ScrollText className="h-4 w-4" />
    case "people-relations":
      return <Users className="h-4 w-4" />
  }
}

export function countEntriesInLayers(blueprint: WorldBlueprint | null, layers: readonly WorldLayer[]): number {
  if (!blueprint) return 0
  return layers.reduce((sum, layer) => sum + (blueprint.layers[layer]?.length ?? 0), 0)
}

export function buildWorldNavItems(args: {
  t: (key: string, opts?: Record<string, unknown>) => string
  blueprint: WorldBlueprint | null
  filledLayers: number
  totalLayers: number
  findingsCount: number
  relationsCount: number
}): EditorialCategoryNavItem[] {
  const { t, blueprint, filledLayers, totalLayers, findingsCount, relationsCount } = args
  return [
    {
      id: "overview",
      label: t("novel.worldLibrary.editorial.navOverview"),
      count: blueprint ? `${filledLayers}/${totalLayers}` : undefined,
      testId: "world-library-nav-overview",
    },
    ...WORLD_EDITORIAL_LAYER_GROUPS.map((group) => ({
      id: group.id,
      label: t(group.titleKey),
      count: blueprint ? countEntriesInLayers(blueprint, group.layers) : undefined,
      testId: `world-library-nav-${group.id}`,
    })),
    {
      id: "people-relations",
      label: t("novel.worldLibrary.editorial.groups.peopleRelationsTitle"),
      count: blueprint ? relationsCount : undefined,
      testId: "world-library-nav-people-relations",
    },
    {
      id: "validation",
      label: t("novel.worldLibrary.editorial.navValidation"),
      count: blueprint ? findingsCount : undefined,
      testId: "world-library-nav-validation",
    },
    {
      id: "all-layers",
      label: t("novel.worldLibrary.editorial.navAllLayers"),
      count: blueprint ? `${filledLayers}/${totalLayers}` : undefined,
      testId: "world-library-nav-all-layers",
    },
  ]
}

export function buildWorldOverviewTiles(args: {
  t: (key: string, opts?: Record<string, unknown>) => string
  blueprint: WorldBlueprint
  relationsCount: number
  onSelectSection: (section: WorldEditorialSectionId) => void
}): EditorialOverviewTile[] {
  const { t, blueprint, relationsCount, onSelectSection } = args
  const layerTiles: EditorialOverviewTile[] = WORLD_EDITORIAL_LAYER_GROUPS.map((group) => {
    const count = countEntriesInLayers(blueprint, group.layers)
    return {
      id: group.id,
      title: t(group.titleKey),
      description: t(group.descKey),
      icon: renderGroupIcon(group.id),
      meta: t("novel.worldLibrary.editorial.categoryMetaEntries", { count }),
      testId: `world-library-tile-${group.id}`,
      onClick: () => onSelectSection(group.id),
    }
  })

  return [
    ...layerTiles,
    {
      id: "people-relations",
      title: t("novel.worldLibrary.editorial.groups.peopleRelationsTitle"),
      description: t("novel.worldLibrary.editorial.groups.peopleRelationsDesc"),
      icon: renderGroupIcon("people-relations"),
      meta: t("novel.worldLibrary.editorial.categoryMetaEntries", { count: relationsCount }),
      testId: "world-library-tile-people-relations",
      onClick: () => onSelectSection("people-relations"),
    },
  ]
}

export interface WorldLibraryFindingsSectionProps {
  findings: WorldValidation["findings"]
}

export function WorldLibraryFindingsSection({ findings }: WorldLibraryFindingsSectionProps) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-2 text-xs" data-testid="world-library-findings">
      <h3 className="text-sm font-semibold text-foreground">{t("novel.worldLibrary.findingsTitle")}</h3>
      {findings.length === 0 ? (
        <p className="text-muted-foreground" data-testid="world-library-findings-empty">
          {t("novel.worldLibrary.findingsEmpty")}
        </p>
      ) : (
        <ul className="divide-y divide-border/60">
          {findings.map((finding, index) => (
            <li
              key={`${finding.code}-${finding.layer ?? "any"}-${index}`}
              className={`py-2 ${finding.severity === "error" ? "text-destructive" : "text-warning-foreground"}`}
              data-testid={`world-library-finding-${index}`}
            >
              {finding.message}
              <span className="sr-only">{finding.code}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export interface StructuredRelationEntry {
  from: string
  to: string
  kind: string
  strength?: number
  note?: string
}

export interface WorldLibrarySettingCenterSectionProps {
  setting: SettingProjection | null
  settingError: string | null
  settingLoading: boolean
  structuredEntries: readonly StructuredRelationEntry[]
}

/** 设定中心 3A/3B：角色与关系只读投影（自由文本 + 结构化关系库，缺字段处显式 N/A）。 */
export function WorldLibrarySettingCenterSection({
  setting,
  settingError,
  settingLoading,
  structuredEntries,
}: WorldLibrarySettingCenterSectionProps) {
  const { t } = useTranslation()
  const cast = setting?.cast ?? []
  const edges = setting?.edges ?? []

  return (
    <div className="flex flex-col gap-2 text-xs" data-testid="setting-center">
      <h3 className="text-sm font-semibold text-foreground">{t("novel.settingCenter.title")}</h3>
      {settingError ? (
        <p className="text-destructive" data-testid="setting-center-error">
          {t("novel.settingCenter.loadFailed")}: {settingError}
        </p>
      ) : settingLoading ? (
        <p className="text-muted-foreground" data-testid="setting-center-loading">
          {t("novel.settingCenter.loading")}
        </p>
      ) : !setting || cast.length === 0 ? (
        <p className="text-muted-foreground" data-testid="setting-center-empty">
          {t("novel.settingCenter.empty")}
        </p>
      ) : (
        <>
          <p className="text-muted-foreground" data-testid="setting-center-summary">
            {t("novel.settingCenter.summary", {
              cast: cast.length,
              edges: edges.length,
              missing: setting.charactersWithoutRelations,
            })}
          </p>
          <ul className="divide-y divide-border/50" data-testid="setting-center-cast">
            {cast.map((row) => (
              <li
                key={row.name}
                className="flex flex-wrap items-center gap-2 py-1.5"
                data-testid={`setting-center-cast-${row.name}`}
              >
                <span className="font-medium text-foreground">{row.name}</span>
                <span className="text-muted-foreground">
                  {row.location ?? t("novel.settingCenter.na")}
                </span>
                <span className="text-muted-foreground">
                  {row.lastChapter === null
                    ? t("novel.settingCenter.lastChapterNa")
                    : t("novel.settingCenter.lastChapter", { chapter: row.lastChapter })}
                </span>
                {row.isAlive === false ? (
                  <span className="text-destructive">{t("novel.settingCenter.dead")}</span>
                ) : null}
              </li>
            ))}
          </ul>
          {edges.length === 0 ? (
            <p className="text-muted-foreground" data-testid="setting-center-edges-empty">
              {t("novel.settingCenter.edgesEmpty")}
            </p>
          ) : (
            <ul className="flex flex-col gap-1 pt-1" data-testid="setting-center-edges">
              {edges.map((edge, index) => (
                <li key={`${edge.from}-${edge.to}-${index}`} data-testid={`setting-center-edge-${index}`}>
                  {`${edge.from} → ${edge.to}：${edge.description}`}
                </li>
              ))}
            </ul>
          )}
          {structuredEntries.length > 0 ? (
            <ul className="flex flex-col gap-1 pt-1" data-testid="setting-center-structured">
              {structuredEntries.map((edge, index) => (
                <li key={`${edge.from}-${edge.to}-${index}`} data-testid={`setting-center-structured-${index}`}>
                  {`${edge.from} → ${edge.to} · ${edge.kind}${edge.strength === undefined ? "" : ` · ${edge.strength}`}`}
                </li>
              ))}
            </ul>
          ) : null}
          <ul className="flex flex-col gap-0.5 pt-1 text-xs text-muted-foreground">
            {structuredEntries.length > 0 ? (
              <li data-testid="setting-center-structured-source">{t("novel.settingCenter.structuredSource")}</li>
            ) : (
              <>
                <li data-testid="setting-center-na-type">{t("novel.settingCenter.naType")}</li>
                <li data-testid="setting-center-na-strength">{t("novel.settingCenter.naStrength")}</li>
              </>
            )}
            <li data-testid="setting-center-na-graph">{t("novel.settingCenter.naGraph")}</li>
          </ul>
        </>
      )}
    </div>
  )
}

export interface WorldLibraryRightRailProps {
  hasProject: boolean
  hasSnapshot: boolean
  loading: boolean
  hasError: boolean
  saving: boolean
  verdict: WorldValidation["verdict"] | null
  filledLayers: number
  totalLayers: number
  crossRefsCount: number
  castCount: number
  edgesCount: number
  activeSection: WorldEditorialSectionId
  onSelectSection: (section: WorldEditorialSectionId) => void
  onQuickSeed: () => void
}

export function WorldLibraryRightRail({
  hasProject,
  hasSnapshot,
  loading,
  hasError,
  saving,
  verdict,
  filledLayers,
  totalLayers,
  crossRefsCount,
  castCount,
  edgesCount,
  activeSection,
  onSelectSection,
  onQuickSeed,
}: WorldLibraryRightRailProps) {
  const { t } = useTranslation()
  const isComplete = verdict === "complete"
  const statusDesc = !hasSnapshot
    ? t("novel.worldLibrary.editorial.statusCardEmptyDesc")
    : isComplete
      ? t("novel.worldLibrary.editorial.statusCardCompleteDesc")
      : t("novel.worldLibrary.editorial.statusCardIncompleteDesc", {
          filled: filledLayers,
          total: totalLayers,
        })

  const showPrimaryAction = hasProject && !loading && !hasError
  const primaryLabel = !hasSnapshot
    ? t("novel.worldLibrary.editorial.ctaSeedInit")
    : !isComplete && activeSection !== "validation"
      ? t("novel.worldLibrary.editorial.ctaInspectFindings")
      : t("novel.worldLibrary.editorial.ctaViewOverview")

  const handlePrimaryClick = () => {
    if (!hasSnapshot) {
      onQuickSeed()
      return
    }
    if (!isComplete && activeSection !== "validation") {
      onSelectSection("validation")
      return
    }
    onSelectSection("overview")
  }

  return (
    <>
      <EditorialRailCard
        testId="world-library-status-card"
        title={t("novel.worldLibrary.editorial.statusCardTitle")}
        icon={<CheckCircle2 className="h-4 w-4" />}
        description={statusDesc}
      >
        {showPrimaryAction ? (
          <button
            type="button"
            disabled={saving}
            data-testid="world-library-rail-primary-cta"
            onClick={handlePrimaryClick}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-full bg-primary px-4 py-2 text-xs font-medium text-primary-foreground transition-colors duration-150 hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span>{primaryLabel}</span>
          </button>
        ) : null}
      </EditorialRailCard>

      <EditorialRailCard
        testId="world-library-relations-card"
        title={t("novel.worldLibrary.editorial.relationsCardTitle")}
        icon={<Database className="h-4 w-4" />}
        description={t("novel.worldLibrary.editorial.relationsCardDesc", {
          crossRefs: crossRefsCount,
          cast: castCount,
          edges: edgesCount,
        })}
      >
        {hasSnapshot ? (
          <button
            type="button"
            data-testid="world-library-rail-relations-cta"
            onClick={() => onSelectSection("people-relations")}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-full border border-border bg-card px-4 py-2 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>{t("novel.worldLibrary.editorial.ctaViewRelations")}</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        ) : null}
      </EditorialRailCard>
    </>
  )
}
