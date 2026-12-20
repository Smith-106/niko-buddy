// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { Suspense, lazy, useEffect, useState } from "react"
import {
  ArrowLeftRight, ChevronRight, Image, Search, Settings, Trash2,
} from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { useReviewStore } from "@/stores/review-store"
import { useTranslation } from "react-i18next"
import logoImg from "@/assets/niko-buddy-logo.png"
import { ThemePickerPopover } from "./theme-picker-popover"
import { WriterStudiosDrawer } from "./writer-studios-drawer"
import {
  NAV_COLLAPSED_GROUPS_KEY,
  NAV_EXPERIENCE_MODE_EVENT,
  NAV_EXPERIENCE_MODE_KEY,
  NAV_GROUP_ORDER,
  NAV_ITEMS,
  SEARCH_NAV_ITEM,
  WRITER_CORE_VIEWS,
  initialCollapsedGroups,
  isNavPrimaryTier,
  isWriterCoreView,
  isWriterStudioView,
  readNavExperienceMode,
  writeNavExperienceMode,
  type NavExperienceMode,
  type NavModeGroup,
  type NavView,
} from "./nav-items"

const CoverPromptWorkbench = lazy(() =>
  import("@/components/novel/cover-prompt-workbench").then((m) => ({
    default: m.CoverPromptWorkbench,
  })),
)

interface IconSidebarProps {
  onToggleSidebar?: () => void
  onOpenSidebar?: () => void
  onNavigate?: () => void
  onSwitchProject: () => void
}

function WriterNavList({
  activeView,
  pendingCount,
  onNavClick,
}: {
  activeView: WikiState["activeView"]
  pendingCount: number
  onNavClick: (view: NavView) => void
}) {
  const { t } = useTranslation()
  const activeExtra =
    !isWriterCoreView(activeView) &&
    !isWriterStudioView(activeView) &&
    activeView !== "search" &&
    activeView !== "settings" &&
    activeView !== "trash"
      ? NAV_ITEMS.find((entry) => entry.view === activeView) ?? null
      : null
  const ExtraIcon = activeExtra?.icon
  return (
    <>
      {WRITER_CORE_VIEWS.map((view) => {
        const item = NAV_ITEMS.find((entry) => entry.view === view)
        if (!item) return null
        const Icon = item.icon
        return (
          <button
            key={item.view}
            type="button"
            onClick={() => onNavClick(item.view)}
            data-view={item.view}
            data-writer-core="true"
            title={t(item.labelKey)}
            aria-current={activeView === item.view ? "page" : undefined}
            className={`soft-button flex h-8 w-full items-center gap-2.5 rounded-xl px-2.5 text-left ${
              activeView === item.view ? "qm-selected" : "text-muted-foreground qm-hover"
            }`}
          >
            <Icon className="h-[1.125rem] w-[1.125rem] shrink-0" />
            <span className="min-w-0 flex-1 truncate text-sm">{t(item.labelKey)}</span>
            {item.view === "reviewCenter" && pendingCount > 0 && (
              <span data-testid="nav-badge" className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-xs font-bold tabular-nums text-primary-foreground">
                {pendingCount > 99 ? "99+" : pendingCount}
              </span>
            )}
          </button>
        )
      })}
      <WriterStudiosDrawer activeView={activeView} onSelectView={onNavClick} />
      {activeExtra && ExtraIcon ? (
        <div className="mt-1 border-t pt-1">
          <button
            type="button"
            onClick={() => onNavClick(activeExtra.view)}
            data-view={activeExtra.view}
            title={t(activeExtra.labelKey)}
            aria-current="page"
            className="soft-button qm-selected flex h-8 w-full items-center gap-2.5 rounded-xl px-2.5 text-left"
          >
            <ExtraIcon className="h-[1.125rem] w-[1.125rem] shrink-0" />
            <span className="min-w-0 flex-1 truncate text-sm">{t(activeExtra.labelKey)}</span>
          </button>
        </div>
      ) : null}
    </>
  )
}

function AdvancedNavGroups({
  activeView,
  pendingCount,
  collapsedGroups,
  expandedMore,
  onToggleGroup,
  onToggleMore,
  onNavClick,
}: {
  activeView: string
  pendingCount: number
  collapsedGroups: NavModeGroup[]
  expandedMore: NavModeGroup[]
  onToggleGroup: (group: NavModeGroup) => void
  onToggleMore: (group: NavModeGroup) => void
  onNavClick: (view: NavView) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      {NAV_GROUP_ORDER.map(({ group, labelKey: groupLabelKey }) => {
        const items = NAV_ITEMS.filter((item) => item.group === group)
        const collapsed = collapsedGroups.includes(group)
        const primaryItems = items.filter(isNavPrimaryTier)
        const secondaryItems = items.filter((item) => !isNavPrimaryTier(item))
        const moreOpen = expandedMore.includes(group)
        const activeIsSecondary = secondaryItems.some((item) => item.view === activeView)
        const showSecondary = moreOpen || activeIsSecondary
        const visibleItems = collapsed ? [] : showSecondary ? items : primaryItems
        const groupPanelId = `nav-group-${group}`
        return (
          <div key={group} data-nav-group={group}>
            <button
              type="button"
              onClick={() => onToggleGroup(group)}
              aria-expanded={!collapsed}
              aria-controls={groupPanelId}
              className="flex h-6 w-full items-center gap-1 rounded px-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <ChevronRight className={`h-3 w-3 shrink-0 transition-transform ${collapsed ? "" : "rotate-90"}`} />
              <span className="min-w-0 flex-1 truncate text-left">{t(groupLabelKey)}</span>
              <span className="shrink-0 tabular-nums text-xs text-muted-foreground">{items.length}</span>
            </button>
            <div id={groupPanelId} role="region" aria-label={t(groupLabelKey)}>
              {visibleItems.map(({ view, icon: Icon, labelKey }) => (
                <button
                  key={view}
                  type="button"
                  onClick={() => onNavClick(view)}
                  data-view={view}
                  title={t(labelKey)}
                  aria-current={activeView === view ? "page" : undefined}
                  className={`soft-button flex h-8 w-full items-center gap-2.5 rounded-xl px-2.5 text-left ${
                    activeView === view ? "qm-selected" : "text-muted-foreground qm-hover"
                  }`}
                >
                  <Icon className="h-[1.125rem] w-[1.125rem] shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-sm">{t(labelKey)}</span>
                  {view === "reviewCenter" && pendingCount > 0 && (
                    <span data-testid="nav-badge" className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-xs font-bold tabular-nums text-primary-foreground">
                      {pendingCount > 99 ? "99+" : pendingCount}
                    </span>
                  )}
                </button>
              ))}
              {!collapsed && secondaryItems.length > 0 && !showSecondary ? (
                <button
                  type="button"
                  onClick={() => onToggleMore(group)}
                  data-testid={`nav-more-${group}`}
                  aria-expanded={false}
                  aria-controls={groupPanelId}
                  className="soft-button flex h-7 w-full items-center gap-2 rounded-xl px-2.5 text-left text-xs text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground"
                >
                  <span className="min-w-0 flex-1 truncate text-left">{t("novel.nav.more", { count: secondaryItems.length })}</span>
                  <ChevronRight className="h-3 w-3 shrink-0" />
                </button>
              ) : null}
              {!collapsed && secondaryItems.length > 0 && showSecondary && !activeIsSecondary ? (
                <button
                  type="button"
                  onClick={() => onToggleMore(group)}
                  data-testid={`nav-more-${group}`}
                  aria-expanded={true}
                  aria-controls={groupPanelId}
                  className="soft-button flex h-7 w-full items-center gap-2 rounded-xl px-2.5 text-left text-xs text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground"
                >
                  <span className="min-w-0 flex-1 truncate text-left">{t("novel.nav.less")}</span>
                  <ChevronRight className="h-3 w-3 shrink-0 rotate-90" />
                </button>
              ) : null}
            </div>
          </div>
        )
      })}
    </>
  )
}

function IconSidebarFooter({
  activeView,
  navMode,
  onOpenCoverWorkbench,
  onOpenTrash,
  onToggleNavMode,
  onOpenSettings,
  onSwitchProject,
}: {
  activeView: string
  navMode: NavExperienceMode
  onOpenCoverWorkbench: () => void
  onOpenTrash: () => void
  onToggleNavMode: () => void
  onOpenSettings: () => void
  onSwitchProject: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex shrink-0 flex-col gap-0.5 border-t px-2 pb-1 pt-1">
      <div className="flex items-center gap-0.5" data-testid="nav-utility-row">
        <button
          type="button"
          onClick={onOpenCoverWorkbench}
          data-cover-workbench-entry="true"
          title={t("novel.nav.coverWorkbench")}
          aria-label={t("novel.nav.coverWorkbench")}
          className="soft-button flex h-8 w-8 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground"
        >
          <Image className="h-[1.125rem] w-[1.125rem] shrink-0" />
        </button>
        <button
          type="button"
          onClick={onOpenTrash}
          data-view="trash"
          title={t("nav.trash")}
          aria-label={t("nav.trash")}
          aria-current={activeView === "trash" ? "page" : undefined}
          className={`soft-button flex h-8 w-8 items-center justify-center rounded-xl ${
            activeView === "trash"
              ? "qm-selected"
              : "text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground"
          }`}
        >
          <Trash2 className="h-[1.125rem] w-[1.125rem] shrink-0" />
        </button>
        <button
          type="button"
          onClick={onToggleNavMode}
          data-testid="nav-mode-toggle"
          aria-pressed={navMode === "advanced"}
          title={t(navMode === "writer" ? "novel.nav.switchToAdvanced" : "novel.nav.switchToWriter")}
          className="soft-button ml-auto flex h-7 items-center rounded-lg border border-border/60 px-2 text-xs text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground"
        >
          <span>{t(navMode === "writer" ? "novel.nav.writerMode" : "novel.nav.advancedMode")}</span>
        </button>
      </div>
      <ThemePickerPopover variant="sidebar" side="right" align="end" />
      <button
        type="button"
        onClick={onOpenSettings}
        data-view="settings"
        title={t("novel.nav.settings")}
        aria-current={activeView === "settings" ? "page" : undefined}
        className={`soft-button flex h-8 w-full items-center gap-2.5 rounded-xl px-2.5 text-left ${
          activeView === "settings" ? "qm-selected" : "text-muted-foreground qm-hover"
        }`}
      >
        <Settings className="h-[1.125rem] w-[1.125rem] shrink-0" />
        <span className="min-w-0 flex-1 truncate text-sm">{t("novel.nav.settings")}</span>
      </button>
      <button
        type="button"
        onClick={onSwitchProject}
        title={t("nav.switchProject")}
        className="soft-button flex h-8 w-full items-center gap-2.5 rounded-xl px-2.5 text-left text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground"
      >
        <ArrowLeftRight className="h-[1.125rem] w-[1.125rem] shrink-0" />
        <span className="min-w-0 flex-1 truncate text-sm">{t("nav.switchProject")}</span>
      </button>
    </div>
  )
}

export function IconSidebar({ onToggleSidebar, onOpenSidebar, onNavigate, onSwitchProject }: IconSidebarProps) {
  const { t } = useTranslation()
  const activeView = useWikiStore((s) => s.activeView)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setSearchPanelOpen = useWikiStore((s) => s.setSearchPanelOpen)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const pendingReviewItems = useReviewStore((s) => s.items.filter((i) => !i.resolved).length)
  const pendingNovelEntries = useReviewStore((s) => s.novelReviewEntries.filter((e) => !e.resolved).length)
  const pendingCount = pendingReviewItems + pendingNovelEntries
  const project = useWikiStore((s) => s.project)
  const [coverWorkbenchOpen, setCoverWorkbenchOpen] = useState(false)
  const [navMode, setNavMode] = useState<NavExperienceMode>(() => readNavExperienceMode())
  const toggleNavMode = () => setNavMode(writeNavExperienceMode(navMode === "writer" ? "advanced" : "writer"))

  useEffect(() => {
    if (typeof window === "undefined") return undefined
    const handleModeEvent = (event: Event) => {
      const detail = (event as CustomEvent<NavExperienceMode | undefined>).detail
      setNavMode(detail === "advanced" || detail === "writer" ? detail : readNavExperienceMode())
    }
    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === NAV_EXPERIENCE_MODE_KEY) setNavMode(readNavExperienceMode())
    }
    window.addEventListener(NAV_EXPERIENCE_MODE_EVENT, handleModeEvent)
    window.addEventListener("storage", handleStorage)
    return () => {
      window.removeEventListener(NAV_EXPERIENCE_MODE_EVENT, handleModeEvent)
      window.removeEventListener("storage", handleStorage)
    }
  }, [])

  const [collapsedGroups, setCollapsedGroups] = useState<NavModeGroup[]>(() =>
    initialCollapsedGroups(useWikiStore.getState().project === null),
  )
  const [expandedMore, setExpandedMore] = useState<NavModeGroup[]>([])
  const toggleMore = (group: NavModeGroup) =>
    setExpandedMore((prev) => (prev.includes(group) ? prev.filter((g) => g !== group) : [...prev, group]))
  const toggleGroup = (group: NavModeGroup) => {
    setCollapsedGroups((prev) => {
      const next = prev.includes(group) ? prev.filter((g) => g !== group) : [...prev, group]
      try {
        localStorage.setItem(NAV_COLLAPSED_GROUPS_KEY, JSON.stringify(next))
      } catch {
        /* 存储不可用时静默降级：折叠仅本次会话生效 */
      }
      return next
    })
  }

  useEffect(() => {
    const activeGroup = NAV_ITEMS.find((item) => item.view === activeView)?.group
    const hasStoredPreference = typeof localStorage !== "undefined" && localStorage.getItem(NAV_COLLAPSED_GROUPS_KEY) !== null
    if (!hasStoredPreference) {
      setCollapsedGroups(initialCollapsedGroups(project === null).filter((group) => group !== activeGroup))
      return
    }
    if (activeGroup) {
      setCollapsedGroups((prev) => (prev.includes(activeGroup) ? prev.filter((group) => group !== activeGroup) : prev))
    }
  }, [activeView, project])

  const handleNavClick = (view: NavView) => {
    setSearchPanelOpen(false)
    const normalizedSelectedFile = selectedFile?.replace(/\\/g, "/") ?? ""
    if (view === "wiki" && normalizedSelectedFile && !normalizedSelectedFile.includes("/wiki/chapters/")) setSelectedFile(null)
    if (view === "sources" && normalizedSelectedFile && !normalizedSelectedFile.includes("/wiki/outlines/")) setSelectedFile(null)
    setActiveView(view)
    onNavigate?.()
  }

  return (
    <>
      <aside aria-label={t("novel.nav.railLabel")} className="flex h-full w-44 shrink-0 flex-col border-r bg-sidebar py-2">
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label={t("iconSidebar.toggleSidebar")}
          className="soft-button mx-2 mb-2 flex items-center gap-2 rounded-xl px-2 py-1.5 text-left hover:bg-accent/50"
          title={t("iconSidebar.toggleSidebar")}
        >
          <img src={logoImg} alt={t("iconSidebar.logoAlt")} className="h-6 w-6 shrink-0 rounded-[28%]" />
        </button>
        <nav
          aria-label={t("novel.nav.railLabel")}
          data-nav-mode={navMode}
          className="nav-rail-scroll scroll-fade-bottom subtle-scroll flex min-h-0 w-full flex-1 flex-col gap-1 overflow-y-auto px-2 pb-4"
        >
          {navMode === "writer" ? (
            <WriterNavList activeView={activeView} pendingCount={pendingCount} onNavClick={handleNavClick} />
          ) : (
            <AdvancedNavGroups
              activeView={activeView}
              pendingCount={pendingCount}
              collapsedGroups={collapsedGroups}
              expandedMore={expandedMore}
              onToggleGroup={toggleGroup}
              onToggleMore={toggleMore}
              onNavClick={handleNavClick}
            />
          )}
          <button
            type="button"
            onClick={() => { setSearchPanelOpen(false); setActiveView("search"); onNavigate?.() }}
            data-view="search"
            title={t(SEARCH_NAV_ITEM.labelKey)}
            aria-current={activeView === "search" ? "page" : undefined}
            className={`soft-button flex h-8 w-full items-center gap-2.5 rounded-xl px-2.5 text-left ${
              activeView === "search" ? "qm-selected" : "text-muted-foreground qm-hover"
            }`}
          >
            <Search className="h-[1.125rem] w-[1.125rem] shrink-0" />
            <span className="min-w-0 flex-1 truncate text-sm">{t(SEARCH_NAV_ITEM.labelKey)}</span>
          </button>
        </nav>
        <IconSidebarFooter
          activeView={activeView}
          navMode={navMode}
          onOpenCoverWorkbench={() => setCoverWorkbenchOpen(true)}
          onOpenTrash={() => { setSearchPanelOpen(false); setActiveView("trash"); onOpenSidebar?.(); onNavigate?.() }}
          onToggleNavMode={toggleNavMode}
          onOpenSettings={() => { setSearchPanelOpen(false); setActiveView("settings"); onNavigate?.() }}
          onSwitchProject={() => { setSearchPanelOpen(false); onNavigate?.(); onSwitchProject() }}
        />
      </aside>
      <Dialog open={coverWorkbenchOpen} onOpenChange={setCoverWorkbenchOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("novel.coverWorkbench.title")}</DialogTitle>
            <DialogDescription>{t("novel.coverWorkbench.dialogHint")}</DialogDescription>
          </DialogHeader>
          {coverWorkbenchOpen ? <Suspense fallback={null}><CoverPromptWorkbench /></Suspense> : null}
        </DialogContent>
      </Dialog>
    </>
  )
}
