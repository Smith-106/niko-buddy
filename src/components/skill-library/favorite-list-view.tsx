import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Star, Copy, Trash2, Search } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { useFavoriteSkillStore } from "@/stores/favorite-skill-store"
import { useWikiStore } from "@/stores/wiki-store"
import { toast } from "@/lib/toast"
import type { FavoriteSkillEntry } from "@/lib/novel/skills"
import { requestConfirm } from "@/lib/confirm-dialog"

export function FavoriteListView() {
  const { t } = useTranslation()
  const favorites = useFavoriteSkillStore((s) => s.favorites)
  const loaded = useFavoriteSkillStore((s) => s.loaded)
  const loading = useFavoriteSkillStore((s) => s.loading ?? false)
  const loadError = useFavoriteSkillStore((s) => s.loadError ?? null)
  const currentProjectPath = useFavoriteSkillStore((s) => s.currentProjectPath ?? "")
  const attemptedProjectPath = useFavoriteSkillStore((s) => s.attemptedProjectPath ?? "")
  const loadFavoritesStore = useFavoriteSkillStore((s) => s.load)
  const removeFavorite = useFavoriteSkillStore((s) => s.removeFavorite)
  const copyToCurrentProject = useFavoriteSkillStore((s) => s.copyToCurrentProject)
  const project = useWikiStore((s) => s.project)
  const setSkillLibraryTab = useWikiStore((s) => s.setSkillLibraryTab)
  const [searchQuery, setSearchQuery] = useState("")
  const [copyingId, setCopyingId] = useState<string | null>(null)

  useEffect(() => {
    const targetPath = project?.path ?? ""
    if (!targetPath || loading) return
    if (loaded && currentProjectPath === targetPath) return
    if (attemptedProjectPath === targetPath) return
    if (typeof loadFavoritesStore === "function") {
      void loadFavoritesStore(targetPath)
    }
  }, [project?.path, loaded, loading, currentProjectPath, attemptedProjectPath, loadFavoritesStore])

  // 按时间降序排序（最新收藏在前）
  const sortedFavorites = [...favorites].sort((a, b) => b.favoritedAt - a.favoritedAt)

  // 搜索过滤
  const filteredFavorites = searchQuery.trim()
    ? sortedFavorites.filter(
        (f) =>
          f.snapshot.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
          f.snapshot.description.toLowerCase().includes(searchQuery.toLowerCase()),
      )
    : sortedFavorites

  async function handleCopy(favoriteId: string) {
    if (copyingId) return
    setCopyingId(favoriteId)
    try {
      const result = await copyToCurrentProject(favoriteId)
      if (!result.ok && result.reason === "duplicate-name") {
        toast.error(t("components.skillLibrary.favoriteListView.duplicateNameError"))
      }
    } finally {
      setCopyingId(null)
    }
  }

  async function handleRemove(favoriteId: string, name: string) {
    if (!(await requestConfirm(t("components.skillLibrary.favoriteListView.confirmRemove", { name })))) return
    await removeFavorite(favoriteId)
    toast.success(t("components.skillLibrary.favoriteListView.removedSuccess", { name }))
  }

  if (!loaded) {
    if (loadError) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center text-sm text-muted-foreground">
          <p className="font-medium text-destructive">{t("common.operationFailed")}</p>
          <p className="max-w-md text-xs text-muted-foreground">{loadError}</p>
          {project?.path && (
            <button
              type="button"
              onClick={() => {
                if (typeof loadFavoritesStore === "function") {
                  void loadFavoritesStore(project.path)
                }
              }}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t("common.retry")}
            </button>
          )}
        </div>
      )
    }
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        {t("common.loading")}
      </div>
    )
  }

  if (favorites.length === 0) {
    return (
      <EditorialEmptyState
        icon={<Star className="h-5 w-5" />}
        title={t("skillLibrary.noFavorites")}
        description={t("skillLibrary.favoriteHint")}
        primaryAction={{
          label: t("components.skillLibrary.favoriteListView.browseSkillLibrary"),
          onClick: () => setSkillLibraryTab?.("de-ai"),
        }}
      />
    )
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 搜索栏 */}
      <div className="shrink-0 border-b px-4 py-2">
        <div className="relative">
          <Search className="absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            aria-label={t("skillLibrary.searchFavorites")}
            placeholder={t("skillLibrary.searchFavorites")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full rounded-md border bg-background py-1.5 pl-8 pr-3 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
      </div>

      {/* 收藏列表 */}
      <div className="subtle-scroll flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
        {filteredFavorites.length === 0 ? (
          <EditorialEmptyState
            surface="plain"
            className="flex-1 min-h-[320px]"
            icon={<Search className="h-5 w-5" />}
            title={t("components.skillLibrary.favoriteListView.noMatchingFavorites")}
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {filteredFavorites.map((entry) => (
              <FavoriteCard
                key={entry.favoriteId}
                entry={entry}
                isCurrentProject={!!project && (project.path === entry.originProjectPath || entry.source === "built-in")}
                hasCurrentProject={!!project}
                copying={copyingId === entry.favoriteId}
                onCopy={() => handleCopy(entry.favoriteId)}
                onRemove={() => handleRemove(entry.favoriteId, entry.snapshot.name)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function FavoriteCard({
  entry,
  isCurrentProject,
  hasCurrentProject,
  copying,
  onCopy,
  onRemove,
}: {
  entry: FavoriteSkillEntry
  isCurrentProject: boolean
  hasCurrentProject: boolean
  copying: boolean
  onCopy: () => void
  onRemove: () => void
}) {
  const { t, i18n } = useTranslation()
  const libraryLabel =
    entry.library === "writing"
      ? t("components.skillLibrary.favoriteListView.libraryWriting")
      : t("components.skillLibrary.favoriteListView.libraryDeAi")
  const sourceLabel =
    entry.source === "built-in"
      ? t("components.skillLibrary.favoriteListView.sourceBuiltIn")
      : entry.source === "project"
      ? t("components.skillLibrary.favoriteListView.sourceProject")
      : entry.source === "uploaded"
      ? t("components.skillLibrary.favoriteListView.sourceUploaded")
      : entry.source === "linked"
      ? t("components.skillLibrary.favoriteListView.sourceLinked")
      : t("components.skillLibrary.favoriteListView.sourceLegacy")

  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate font-medium">{entry.snapshot.name}</h3>
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              {libraryLabel}
            </span>
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              {sourceLabel}
            </span>
          </div>
          {entry.snapshot.description && (
            <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">
              {entry.snapshot.description}
            </p>
          )}
          <p className="mt-2 line-clamp-3 text-xs text-muted-foreground">
            {entry.snapshot.content}
          </p>
          <p className="mt-2 text-xs text-muted-foreground">
            {t("components.skillLibrary.favoriteListView.favoritedAt", {
              date: new Date(entry.favoritedAt).toLocaleString(i18n?.language === "en" ? "en-US" : "zh-CN"),
            })}
          </p>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <button
          type="button"
          onClick={onCopy}
          disabled={copying || isCurrentProject || !hasCurrentProject}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1 text-xs text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Copy className="h-3 w-3" />
          {isCurrentProject
            ? t("components.skillLibrary.favoriteListView.alreadyInProject")
            : copying
            ? t("components.skillLibrary.favoriteListView.copying")
            : t("components.skillLibrary.favoriteListView.copyToProject")}
        </button>
        <button
          type="button"
          onClick={onRemove}
          className="inline-flex items-center gap-1 rounded-md border px-3 py-1 text-xs transition-colors hover:bg-accent"
        >
          <Trash2 className="h-3 w-3" />
          {t("common.delete")}
        </button>
      </div>
    </div>
  )
}
