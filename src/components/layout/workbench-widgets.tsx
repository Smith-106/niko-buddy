// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/** 工作台顶部「下一步推荐 / 最近使用」两块（UX 审计批次三·12）。 */

import { useTranslation } from "react-i18next"
import { ArrowRight, Clapperboard, FolderOpen, Globe2, History, PenTool, Sparkles, Users } from "lucide-react"
import type { WikiState } from "@/stores/wiki-store"
import { NAV_ITEMS } from "./nav-items"
import { nextStepRecommendations } from "./workbench-helpers"
import type { WorkbenchStatusProjection } from "./workbench-status-projection"

type View = WikiState["activeView"]

export interface WorkbenchStagePortalProps {
  projection: WorkbenchStatusProjection
  onOpenView: (view: View) => void
  onOpenWorkstation: () => void
  onOpenOptimization: (mode: "legacy_polish" | "serial_threshold_repair") => void
}

function WorkbenchNewBookStage({ onOpenView }: { onOpenView: (view: View) => void }) {
  const { t } = useTranslation()
  const paths = [
    {
      id: "director",
      icon: Clapperboard,
      title: t("wb.stage.newBookDirector"),
      desc: t("wb.stage.newBookDirectorDesc"),
      onClick: () => onOpenView("director"),
    },
    {
      id: "worldLibrary",
      icon: Globe2,
      title: t("wb.stage.newBookWorld"),
      desc: t("wb.stage.newBookWorldDesc"),
      onClick: () => onOpenView("worldLibrary"),
    },
    {
      id: "wiki",
      icon: FolderOpen,
      title: t("wb.stage.newBookImport"),
      desc: t("wb.stage.newBookImportDesc"),
      onClick: () => onOpenView("wiki"),
    },
  ]
  return (
    <section className="editorial-paper-sheet mb-5 p-5 sm:p-6" data-testid="workbench-stage-portal" data-workbench-stage="new_book">
      <div className="mb-4 space-y-1">
        <span className="inline-flex rounded-full bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
          {t("wb.stage.newBookBadge")}
        </span>
        <h2 className="text-base font-semibold tracking-tight text-foreground">{t("wb.stage.newBookTitle")}</h2>
        <p className="text-xs leading-relaxed text-muted-foreground">{t("wb.stage.newBookDesc")}</p>
      </div>
      <div className="grid grid-cols-1 gap-3 @md/studio:grid-cols-3">
        {paths.map((item, idx) => {
          const Icon = item.icon
          return (
            <button
              key={item.id}
              type="button"
              data-testid={`workbench-newbook-${item.id}`}
              onClick={item.onClick}
              className={`editorial-press flex flex-col items-start gap-2 rounded-xl border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                idx === 0
                  ? "border-primary/45 bg-primary/5 hover:bg-primary/10"
                  : "border-border/80 bg-background/60 hover:border-primary/40 hover:bg-accent/50"
              }`}
            >
              <Icon className="h-4 w-4 text-primary" aria-hidden="true" />
              <span className="flex items-center gap-1 text-sm font-medium text-foreground">
                {item.title}
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
              <span className="text-xs text-muted-foreground">{item.desc}</span>
            </button>
          )
        })}
      </div>
    </section>
  )
}

function WorkbenchImportedStage({
  chapterCount,
  onOpenView,
  onOpenWorkstation,
  onOpenOptimization,
}: {
  chapterCount: number
  onOpenView: (view: View) => void
  onOpenWorkstation: () => void
  onOpenOptimization: (mode: "legacy_polish" | "serial_threshold_repair") => void
}) {
  const { t } = useTranslation()
  return (
    <section className="editorial-paper-sheet mb-5 p-5 sm:p-6" data-testid="workbench-stage-portal" data-workbench-stage="imported_book">
      <div className="flex flex-col gap-4 @md/studio:flex-row @md/studio:items-center @md/studio:justify-between">
        <div className="space-y-1">
          <span className="inline-flex rounded-full bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
            {t("wb.stage.importedBadge")}
          </span>
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            {t("wb.stage.importedTitle", { count: chapterCount })}
          </h2>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("wb.stage.importedDesc")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="workbench-legacy-polish-cta"
            onClick={() => onOpenOptimization("legacy_polish")}
            className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("wb.stage.importedPolishCta")}</span>
          </button>
          <button
            type="button"
            data-testid="workbench-imported-world-cta"
            onClick={() => onOpenView("worldLibrary")}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Globe2 className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("wb.stage.importedWorldCta")}</span>
          </button>
          <button
            type="button"
            data-testid="workbench-imported-characters-cta"
            onClick={onOpenWorkstation}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Users className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("wb.stage.importedCharactersCta")}</span>
          </button>
        </div>
      </div>
    </section>
  )
}

function WorkbenchSerialStage({
  projection,
  onOpenView,
  onOpenWorkstation,
  onOpenOptimization,
}: WorkbenchStagePortalProps) {
  const { t } = useTranslation()
  return (
    <section className="editorial-paper-sheet mb-5 p-5 sm:p-6" data-testid="workbench-stage-portal" data-workbench-stage="active_serial">
      <div className="flex flex-col gap-4 @md/studio:flex-row @md/studio:items-center @md/studio:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex rounded-full bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
              {t("wb.stage.serialBadge")}
            </span>
            {projection.hasPendingDraft && projection.pendingDraftStatus ? (
              <span className="inline-flex rounded-full bg-warning/15 px-2.5 py-0.5 text-xs font-medium text-warning-foreground">
                {t("wb.stage.serialPendingDraft", { status: projection.pendingDraftStatus })}
              </span>
            ) : null}
          </div>
          <h2 className="text-base font-semibold tracking-tight text-foreground">{t("wb.stage.serialTitle")}</h2>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("wb.stage.serialDesc", { count: projection.chapterCount })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="workbench-serial-continue-cta"
            onClick={() => onOpenView("wiki")}
            className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <PenTool className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {projection.latestChapterNumber
                ? t("wb.stage.serialContinueChapterCta", { chapter: projection.latestChapterNumber })
                : t("wb.stage.serialContinueCta")}
            </span>
          </button>
          <button
            type="button"
            data-testid="workbench-serial-repair-cta"
            onClick={() => onOpenOptimization("serial_threshold_repair")}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Sparkles className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("wb.stage.serialRepairCta")}</span>
          </button>
          <button
            type="button"
            onClick={() => onOpenView("worldLibrary")}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>{t("wb.stage.serialWorldCta")}</span>
          </button>
          <button
            type="button"
            onClick={onOpenWorkstation}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>{t("wb.stage.serialWorkstationCta")}</span>
          </button>
        </div>
      </div>
    </section>
  )
}

export function WorkbenchStagePortal(props: WorkbenchStagePortalProps) {
  if (props.projection.stage === "no_project") return null
  if (props.projection.stage === "new_book") {
    return <WorkbenchNewBookStage onOpenView={props.onOpenView} />
  }
  if (props.projection.stage === "imported_book") {
    return (
      <WorkbenchImportedStage
        chapterCount={props.projection.chapterCount}
        onOpenView={props.onOpenView}
        onOpenWorkstation={props.onOpenWorkstation}
        onOpenOptimization={props.onOpenOptimization}
      />
    )
  }
  return <WorkbenchSerialStage {...props} />
}

export function WorkbenchNextSteps({ hasProject, onOpen }: { hasProject: boolean; onOpen: (view: View) => void }) {
  const { t } = useTranslation()
  const items = nextStepRecommendations(hasProject)
  return (
    <section className="mb-5" data-testid="workbench-next-steps">
      <h2 className="mb-2 text-sm font-semibold">{t("wb.nextTitle")}</h2>
      <div className="grid grid-cols-1 gap-3 @md:grid-cols-3">
        {items.map((item, index) => (
          <button
            key={item.view}
            type="button"
            data-next-step={item.view}
            onClick={() => onOpen(item.view)}
            className={
              index === 0
                ? "flex flex-col items-start gap-1 rounded-lg border border-primary bg-primary/5 p-4 text-left hover:bg-primary/10"
                : "flex flex-col items-start gap-1 rounded-lg border p-4 text-left hover:border-primary/50 hover:bg-accent/50"
            }
          >
            <span className="flex items-center gap-1 text-sm font-medium">
              {t(item.labelKey)}
              <ArrowRight className="h-3.5 w-3.5" />
            </span>
            <span className="text-xs text-muted-foreground">{t(item.descKey)}</span>
          </button>
        ))}
      </div>
    </section>
  )
}

export function WorkbenchRecentViews({ views, onOpen }: { views: readonly View[]; onOpen: (view: View) => void }) {
  const { t } = useTranslation()
  const known = views
    .map((view) => NAV_ITEMS.find((item) => item.view === view))
    .filter((item): item is (typeof NAV_ITEMS)[number] => Boolean(item))
  if (known.length === 0) return null
  return (
    <section className="mb-6" data-testid="workbench-recent">
      <h2 className="mb-2 flex items-center gap-1 text-sm font-semibold text-muted-foreground">
        <History className="h-4 w-4" />
        {t("wb.recentTitle")}
      </h2>
      <div className="flex flex-wrap gap-2">
        {known.map((item) => {
          const Icon = item.icon
          return (
            <button
              key={item.view}
              type="button"
              data-recent-view={item.view}
              onClick={() => onOpen(item.view)}
              className="flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs hover:border-primary/50 hover:bg-accent/50"
            >
              <Icon className="h-3.5 w-3.5 text-muted-foreground" />
              {t(item.labelKey)}
            </button>
          )
        })}
      </div>
    </section>
  )
}
