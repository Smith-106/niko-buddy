// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Star } from "lucide-react"
import i18n from "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"
import { useFavoriteSkillStore } from "@/stores/favorite-skill-store"
import { AgentCapabilityMatrixPanel } from "@/components/novel/agent-capability-matrix-panel"
import { Pagination, PAGINATION_PAGE_SIZE } from "@/components/ui/pagination"
import { getAllDeAiSkills, loadDeAiSkillConfig, type DeAiSkill } from "@/lib/novel/de-ai"
import { loadUserSkillConfig, resolveBuiltinWritingSkillDisplayName, SKILL_KIND_LABELS, type SkillKind, type UserSkill } from "@/lib/novel/skills"
import { WRITING_PIPELINE_ROLES } from "@/lib/novel/tools"
import { logger, toErrorMessage } from "@/lib/utils"

type UnifiedSkillCategory = "all" | SkillKind

interface UnifiedSkillEntry {
  id: string
  sourceId: string
  type: "writing" | "de-ai"
  name: string
  description: string
  content: string
  kinds: SkillKind[]
  /** toggleFavorite 需要原始技能对象（v3 新增） */
  rawSkill: UserSkill | DeAiSkill
}

const unifiedSkillCategoryIds: UnifiedSkillCategory[] = [
  "all",
  ...(Object.keys(SKILL_KIND_LABELS) as SkillKind[]),
]

function deAiSkillToEntry(skill: DeAiSkill): UnifiedSkillEntry {
  return {
    id: `de-ai:${skill.id}`,
    sourceId: skill.id,
    type: "de-ai",
    name: skill.name,
    description: skill.description,
    content: skill.content,
    kinds: ["rewrite", "style"],
    rawSkill: skill,
  }
}

function writingSkillToEntry(skill: UserSkill): UnifiedSkillEntry {
  return {
    id: `writing:${skill.id}`,
    sourceId: skill.id,
    type: "writing",
    name: skill.name,
    description: skill.description,
    content: skill.content,
    kinds: skill.kind,
    rawSkill: skill,
  }
}

function UnifiedSkillEntryCard({
  entry,
  active,
  favorited,
  onSelect,
  onToggleFavorite,
}: {
  entry: UnifiedSkillEntry
  active: boolean
  favorited: boolean
  onSelect: (entry: UnifiedSkillEntry) => void
  onToggleFavorite: (entry: UnifiedSkillEntry) => void
}) {
  const { t } = useTranslation()
  const rawDeAi = entry.type === "de-ai" ? (entry.rawSkill as DeAiSkill) : null
  const builtInTemplateId =
    rawDeAi && rawDeAi.source === "built-in" && !rawDeAi.updatedAt ? rawDeAi.templateId : undefined
  const displayName = builtInTemplateId
    ? t(`components.novelFinal.runtimeLabels.skillMeta.builtInDeAi.${builtInTemplateId}.name`, {
        defaultValue: entry.name,
      })
    : entry.type === "writing"
      ? resolveBuiltinWritingSkillDisplayName(entry.rawSkill as UserSkill, t)
      : entry.name
  const displayDescription = builtInTemplateId
    ? t(`components.novelFinal.runtimeLabels.skillMeta.builtInDeAi.${builtInTemplateId}.description`, {
        defaultValue: entry.description,
      })
    : entry.description
  return (
    <div
      data-testid={`unified-skill-entry-${entry.id}`}
      aria-current={active ? "true" : undefined}
      className={`relative mb-2 rounded-md border px-3 py-2 text-left transition-colors hover:bg-accent ${
        active ? "border-primary bg-accent/60" : "border-border"
      }`}
    >
      <button
        type="button"
        onClick={() => onSelect(entry)}
        className="w-full min-w-0 cursor-pointer pr-7 text-left"
      >
        <span className="block truncate text-sm font-medium text-foreground">{displayName}</span>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            {entry.kinds
              .map((kind) =>
                t(`components.novelFinal.runtimeLabels.skillMeta.kinds.${kind}`, {
                  defaultValue: SKILL_KIND_LABELS[kind],
                }),
              )
              .join(" / ") || t("skillLibrary.uncategorized")}
          </span>
        </div>
        <div className="mt-1 truncate text-xs text-muted-foreground">
          {displayDescription || t("components.skillLibrary.unifiedSidebar.noDescription")}
        </div>
      </button>
      <button
        type="button"
        className={`absolute top-1.5 right-1.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors ${
          favorited
            ? "text-warning-foreground hover:text-warning-foreground"
            : "text-muted-foreground hover:text-foreground"
        }`}
        aria-label={favorited ? t("components.skillLibrary.unifiedSidebar.unfavorite") : t("components.skillLibrary.unifiedSidebar.favorite")}
        title={favorited ? t("components.skillLibrary.unifiedSidebar.unfavorite") : t("components.skillLibrary.unifiedSidebar.favorite")}
        onClick={() => onToggleFavorite(entry)}
      >
        <Star
          className="h-3.5 w-3.5"
          fill={favorited ? "currentColor" : "none"}
        />
      </button>
    </div>
  )
}

function UnifiedSkillFilterBar({
  query,
  category,
  onQueryChange,
  onCategoryChange,
  searchPlaceholder,
}: {
  query: string
  category: UnifiedSkillCategory
  onQueryChange: (value: string) => void
  onCategoryChange: (value: UnifiedSkillCategory) => void
  searchPlaceholder: string
}) {
  const { t } = useTranslation()
  return (
    <div className="shrink-0 border-b px-3 py-2">
      <input
        data-testid="unified-skill-search-input"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        aria-label={searchPlaceholder}
        placeholder={searchPlaceholder}
        className="w-full rounded-md border bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <div className="mt-2 flex flex-wrap gap-1.5">
        {unifiedSkillCategoryIds.map((id) => (
          <button
            key={id}
            type="button"
            aria-pressed={category === id}
            onClick={() => onCategoryChange(id)}
            className={`rounded-md border px-2 py-1 text-xs transition-colors ${
              category === id
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            {id === "all"
              ? t("components.skillLibrary.unifiedSidebar.all")
              : t(`components.novelFinal.runtimeLabels.skillMeta.kinds.${id}`, {
                  defaultValue: SKILL_KIND_LABELS[id],
                })}
          </button>
        ))}
      </div>
    </div>
  )
}

function filterUnifiedSkills(
  entries: readonly UnifiedSkillEntry[],
  query: string,
  category: UnifiedSkillCategory,
): UnifiedSkillEntry[] {
  const keyword = query.trim().toLowerCase()
  return entries.filter((entry) => {
    if (category !== "all" && !entry.kinds.includes(category)) return false
    if (!keyword) return true
    return [entry.name, entry.description, entry.content].some((value) =>
      value.toLowerCase().includes(keyword),
    )
  })
}

export function UnifiedSkillLibrarySidebarPanel() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const setSkillLibraryTab = useWikiStore((s) => s.setSkillLibraryTab)
  const selectedSkillId = useWikiStore((s) => s.selectedSkillLibrarySkillId)
  const selectedWritingSkillId = useWikiStore((s) => s.selectedWritingSkillLibrarySkillId)
  const setSelectedSkillId = useWikiStore((s) => s.setSelectedSkillLibrarySkillId)
  const setSelectedWritingSkillId = useWikiStore((s) => s.setSelectedWritingSkillLibrarySkillId)
  const toggleFavorite = useFavoriteSkillStore((s) => s.toggleFavorite)
  const isFavorited = useFavoriteSkillStore((s) => s.isFavorited)
  const [entries, setEntries] = useState<UnifiedSkillEntry[]>([])
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState<UnifiedSkillCategory>("all")
  const [loadError, setLoadError] = useState("")
  // 技能库是否真的装载成功：失败/未完成时能力矩阵必须整段 N/A，
  // 否则「空 entries」会被读成「没有任何角色需要技能」。
  const [skillsLoaded, setSkillsLoaded] = useState(false)
  const [skillPage, setSkillPage] = useState(0)
  const SKILL_PAGE_SIZE = PAGINATION_PAGE_SIZE

  useEffect(() => {
    let cancelled = false
    setLoadError("")
    Promise.all([loadUserSkillConfig(project?.path), loadDeAiSkillConfig(project?.path)])
      .then(([writingConfig, deAiConfig]) => {
        if (cancelled) return
        setEntries([
          ...writingConfig.skills.map(writingSkillToEntry),
          ...getAllDeAiSkills(deAiConfig).map(deAiSkillToEntry),
        ])
        setSkillsLoaded(true)
      })
      .catch((err) => {
        logger.warn("UnifiedSkillLibrary", "load unified skill configs failed", { error: toErrorMessage(err) })
        if (cancelled) return
        setEntries([])
        setSkillsLoaded(false)
        setLoadError(i18n.t("components.skillLibrary.unifiedSidebar.loadFailed"))
      })
    return () => { cancelled = true }
  }, [dataVersion, project?.path])

  const activeEntryId = useMemo(() => {
    if (selectedWritingSkillId) return `writing:${selectedWritingSkillId}`
    if (selectedSkillId) return `de-ai:${selectedSkillId}`
    return ""
  }, [selectedSkillId, selectedWritingSkillId])

  const filteredEntries = useMemo(
    () => filterUnifiedSkills(entries, query, category),
    [category, entries, query],
  )

  const skillPageCount = Math.max(1, Math.ceil(filteredEntries.length / SKILL_PAGE_SIZE))
  const visibleSkillEntries = filteredEntries.slice(skillPage * SKILL_PAGE_SIZE, (skillPage + 1) * SKILL_PAGE_SIZE)

  useEffect(() => {
    setSkillPage(0)
  }, [query, category, entries])

  useEffect(() => {
    if (skillPage > skillPageCount - 1) setSkillPage(0)
  }, [skillPage, skillPageCount])

  const capabilityInput = useMemo(
    () => ({
      skills: filteredEntries.map((entry) => ({
        name: entry.name,
        description: entry.description,
        kinds: entry.kinds,
      })),
      roles: [...WRITING_PIPELINE_ROLES],
      skillsLoaded,
    }),
    [filteredEntries, skillsLoaded],
  )

  function handleSelectEntry(entry: UnifiedSkillEntry) {
    if (entry.type === "writing") {
      setSelectedWritingSkillId(entry.sourceId)
      setSelectedSkillId(null)
      setSkillLibraryTab?.("writing")
      return
    }
    setSelectedSkillId(entry.sourceId)
    setSelectedWritingSkillId(null)
    setSkillLibraryTab?.("de-ai")
  }

  function handleToggleFavorite(entry: UnifiedSkillEntry) {
    const library = entry.type === "writing" ? "writing" : "de-ai"
    void toggleFavorite({
      library,
      skill: entry.rawSkill,
      originProjectPath: project?.path,
    })
  }

  return (
    <div data-testid="unified-skill-library-sidebar" className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-b px-3 py-2">
        <h2 className="text-sm font-semibold">{t("components.skillLibrary.unifiedSidebar.title")}</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">{t("skillLibrary.unifiedHint")}</p>
      </div>
      <UnifiedSkillFilterBar
        query={query}
        category={category}
        onQueryChange={setQuery}
        onCategoryChange={setCategory}
        searchPlaceholder={t("skillLibrary.searchPlaceholder")}
      />
      {loadError ? (
        <div className="border-b px-3 py-2 text-xs text-muted-foreground">{loadError}</div>
      ) : null}
      <details className="shrink-0 border-b px-3 py-2" data-testid="unified-skill-capability">
        <summary className="cursor-pointer text-xs text-muted-foreground">
          {t("components.skillLibrary.unifiedSidebar.agentCapabilityMatrix")}
        </summary>
        <div className="mt-2">
          <AgentCapabilityMatrixPanel input={capabilityInput} />
        </div>
      </details>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {filteredEntries.length === 0 ? (
          <div className="rounded-md border border-dashed p-3 text-xs leading-5 text-muted-foreground">
            {t("components.skillLibrary.unifiedSidebar.noMatchingSkills")}
          </div>
        ) : null}
        {visibleSkillEntries.map((entry) => (
          <UnifiedSkillEntryCard
            key={entry.id}
            entry={entry}
            active={entry.id === activeEntryId}
            favorited={isFavorited(entry.type === "writing" ? "writing" : "de-ai", entry.sourceId)}
            onSelect={handleSelectEntry}
            onToggleFavorite={handleToggleFavorite}
          />
        ))}
        <Pagination
          page={skillPage + 1}
          pageCount={skillPageCount}
          total={filteredEntries.length}
          onPrev={() => setSkillPage((p) => Math.max(0, p - 1))}
          onNext={() => setSkillPage((p) => Math.min(skillPageCount - 1, p + 1))}
        />
      </div>
    </div>
  )
}
