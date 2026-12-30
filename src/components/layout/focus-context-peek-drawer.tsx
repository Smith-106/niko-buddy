// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 专注模式只读右抽屉（z-30，不阻塞写作）：
 * - 标签 1：复用 ContextPackReplayPanel 展示 useChatStore.lastContextPack；
 * - 标签 2：只读角色速览卡（全走 QMAI 语义令牌，经 loadSettingProjection 投影，附角色工作室深链）。
 */

import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowUpRight, BookOpen, Link2, Users, X } from "lucide-react"
import { ContextPackReplayPanel } from "@/components/novel/context-pack-replay-panel"
import { BacklinksPanel } from "@/components/editor/backlinks-panel"
import { useStudioTabs } from "@/components/ui/studio-tabs"
import { loadSettingProjection, type SettingProjection } from "@/lib/novel/control-plane"
import { useChatStore } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"

type PeekTab = "context" | "characters" | "links"

const PEEK_TAB_IDS: readonly PeekTab[] = ["context", "characters", "links"]

export interface FocusContextPeekDrawerProps {
  open: boolean
  onClose: () => void
  projectPath: string
}

function CharacterPeekCardList({
  projectPath,
  open,
  onOpenWorkstation,
}: {
  projectPath: string
  open: boolean
  onOpenWorkstation: () => void
}) {
  const { t } = useTranslation()
  const [projection, setProjection] = useState<SettingProjection | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!open || !projectPath) {
      setProjection(null)
      return
    }
    let cancelled = false
    setLoading(true)
    void loadSettingProjection(projectPath)
      .then((result) => {
        if (!cancelled) setProjection(result)
      })
      .catch((error: unknown) => {
        logger.warn("[focus-context-peek] loadSettingProjection failed", toErrorMessage(error))
        if (!cancelled) setProjection({ cast: [], edges: [], charactersWithoutRelations: 0 })
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, projectPath])

  const edgesByFrom = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const edge of projection?.edges ?? []) {
      const list = map.get(edge.from) ?? []
      list.push(`${edge.to}: ${edge.description}`)
      map.set(edge.from, list)
    }
    return map
  }, [projection])

  if (!projectPath) {
    return (
      <p className="rounded-lg bg-muted/35 px-3 py-2.5 text-xs text-muted-foreground">
        {t("layout.focusMode.noProjectCharacters")}
      </p>
    )
  }

  return (
    <div className="flex flex-col gap-3" data-testid="focus-peek-characters-list">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {t("layout.focusMode.tabCharacters")}
        </span>
        <button
          type="button"
          data-testid="focus-peek-open-workstation"
          onClick={onOpenWorkstation}
          className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span>{t("layout.focusMode.openWorkstation")}</span>
          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {loading ? (
        <p className="rounded-lg bg-muted/35 px-3 py-2.5 text-xs text-muted-foreground">
          {t("layout.focusMode.charactersLoading")}
        </p>
      ) : !projection || projection.cast.length === 0 ? (
        <p className="rounded-lg bg-muted/35 px-3 py-2.5 text-xs text-muted-foreground">
          {t("layout.focusMode.noCharactersYet")}
        </p>
      ) : (
        <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-background/60">
          {projection.cast.map((row) => {
            const rels = edgesByFrom.get(row.name) ?? []
            const statusTone =
              row.isAlive === false
                ? "bg-destructive/12 text-destructive"
                : row.isAlive === true
                  ? "bg-success/15 text-success-foreground"
                  : "bg-muted text-muted-foreground"
            const statusText =
              row.status ??
              (row.isAlive === false
                ? t("layout.focusMode.characterDeceased")
                : row.isAlive === true
                  ? t("layout.focusMode.characterAlive")
                  : t("layout.focusMode.characterUnknownStatus"))
            return (
              <article key={row.name} className="space-y-1.5 p-3" data-testid={`character-peek-card-${row.name}`}>
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <h3 className="min-w-0 truncate text-sm font-semibold text-foreground">{row.name}</h3>
                  {row.isAlive !== null ? (
                    <span className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${statusTone}`}>
                      {row.isAlive ? t("layout.focusMode.characterAlive") : t("layout.focusMode.characterDeceased")}
                    </span>
                  ) : null}
                </div>
                {row.status ? (
                  <p className={`rounded-lg px-2 py-1 text-xs leading-relaxed ${statusTone}`}>
                    {statusText}
                  </p>
                ) : row.isAlive === null ? (
                  <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${statusTone}`}>
                    {statusText}
                  </span>
                ) : null}
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {row.location ? (
                    <span>{t("layout.focusMode.characterLocation", { location: row.location })}</span>
                  ) : null}
                  <span className="tabular-nums">
                    {row.lastChapter !== null
                      ? t("layout.focusMode.characterLastChapter", { chapter: row.lastChapter })
                      : t("layout.focusMode.characterChapterNa")}
                  </span>
                  {row.relationCount > 0 ? (
                    <span className="tabular-nums">
                      {t("layout.focusMode.characterRelationsCount", { count: row.relationCount })}
                    </span>
                  ) : null}
                </div>
                {rels.length > 0 ? (
                  <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                    {rels.slice(0, 2).join(" · ")}
                  </p>
                ) : null}
              </article>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function FocusContextPeekDrawer({
  open,
  onClose,
  projectPath,
}: FocusContextPeekDrawerProps) {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState<PeekTab>("context")
  const lastContextPack = useChatStore((s) => s?.lastContextPack ?? null)
  const setFocusMode = useWikiStore((s) => s.setFocusMode)
  const navigateWithReturn = useWikiStore((s) => s.navigateWithReturn)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const selectedFile = useWikiStore((s) => s?.selectedFile ?? null)
  const setSelectedFile = useWikiStore((s) => s?.setSelectedFile)
  const peekTabs = useStudioTabs({
    ids: PEEK_TAB_IDS,
    activeId: activeTab,
    onSelect: setActiveTab,
  })

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [open, onClose])

  if (!open) return null

  const handleOpenWorkstation = () => {
    onClose()
    setFocusMode?.(false)
    if (navigateWithReturn) {
      navigateWithReturn("soul", { soulTab: "workstation" })
    } else {
      setActiveView?.("soul")
    }
  }

  return (
    <aside
      role="complementary"
      aria-label={t("layout.focusMode.contextPeekTitle")}
      data-testid="focus-context-peek-drawer"
      className="absolute inset-y-0 right-0 z-30 flex w-full max-w-[23rem] flex-col border-l border-border/80 bg-card text-foreground elevation-3"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
        <div
          {...peekTabs.getTabListProps(t("layout.focusMode.contextPeekTitle"))}
          className="flex items-center gap-1 rounded-lg bg-muted/50 p-0.5"
        >
          <button
            {...peekTabs.getTabProps("context")}
            data-testid="focus-peek-tab-context"
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              activeTab === "context"
                ? "bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
            {t("layout.focusMode.tabContextPack")}
          </button>
          <button
            {...peekTabs.getTabProps("characters")}
            data-testid="focus-peek-tab-characters"
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              activeTab === "characters"
                ? "bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Users className="h-3.5 w-3.5" aria-hidden="true" />
            {t("layout.focusMode.tabCharacters")}
          </button>
          <button
            {...peekTabs.getTabProps("links")}
            data-testid="focus-peek-tab-links"
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              activeTab === "links"
                ? "bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
            {t("layout.focusMode.tabLinks")}
          </button>
        </div>
        <button
          type="button"
          data-testid="focus-peek-close"
          aria-label={t("layout.focusMode.contextPeekClose")}
          onClick={onClose}
          className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </header>
      <div
        {...peekTabs.getTabPanelProps(activeTab)}
        className="subtle-scroll min-h-0 flex-1 overflow-y-auto p-3.5"
      >
        {activeTab === "context" ? (
          <ContextPackReplayPanel pack={lastContextPack} />
        ) : activeTab === "characters" ? (
          <CharacterPeekCardList
            projectPath={projectPath}
            open={open}
            onOpenWorkstation={handleOpenWorkstation}
          />
        ) : (
          <BacklinksPanel
            projectPath={projectPath}
            filePath={selectedFile}
            variant="drawer"
            onNavigate={(path) => {
              setSelectedFile?.(path)
              setActiveView?.("wiki")
            }}
          />
        )}
      </div>
    </aside>
  )
}
