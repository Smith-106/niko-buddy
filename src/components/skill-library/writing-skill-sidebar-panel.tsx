import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { pickOpen, readFile } from "@/commands/fs"
import i18n from "@/i18n"
import { createBlankWritingSkill, createSkillCategory, deleteSkillCategory, importSkillFromJson, importWritingSkill, loadAllLinkedSkillsContent, loadUserSkillConfig, moveSkillToCategory, normalizeUserSkillConfig, renameSkillCategory, reorderSkillCategories, resolveBuiltinWritingSkillDisplayName, saveUserSkillConfig, setWritingSkillEnabled, touchSkillUsage } from "@/lib/novel/skills"
import type { UserSkillConfig, SkillCategory, UserSkill } from "@/lib/novel/skills"
import { resolveInitialSkillId } from "./writing-skill-helpers"
import { SortableCategoryItem } from "./writing-skill-widgets"
import { confirmDiscardSkillLibraryDraft, useWikiStore } from "@/stores/wiki-store"
import { requestConfirm } from "@/lib/confirm-dialog"
import { logger, toErrorMessage } from "@/lib/utils"


export function useWritingSkillConfig() {
  const projectPath = useWikiStore((s) => s.project?.path)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const selectedSkillId = useWikiStore((s) => s.selectedWritingSkillLibrarySkillId)
  const setSelectedSkillId = useWikiStore((s) => s.setSelectedWritingSkillLibrarySkillId)
  const [config, setConfig] = useState<UserSkillConfig | null>(null)
  const [loadError, setLoadError] = useState("")

  const selectedSkillIdRef = useRef(selectedSkillId)
  selectedSkillIdRef.current = selectedSkillId

  useEffect(() => {
    let cancelled = false
    setConfig(null)
    setLoadError("")
    loadUserSkillConfig(projectPath)
      .then(async (loaded) => {
        if (cancelled) return
        try {
          const withLinkedContent = await loadAllLinkedSkillsContent(loaded)
          if (!cancelled) {
            setConfig(withLinkedContent)
          }
        } catch (err) {
          logger.warn("WritingSkillSidebarPanel", "loadAllLinkedSkillsContent failed", { error: toErrorMessage(err) }); if (!cancelled) {
            setConfig(loaded)
          }
        }
        setSelectedSkillId(resolveInitialSkillId(loaded, selectedSkillIdRef.current))
      })
      .catch((err) => {
        logger.warn("WritingSkillSidebarPanel", "loadUserSkillConfig failed", { error: toErrorMessage(err) }); if (cancelled) return
        setConfig(null)
        setLoadError(i18n.t("components.skillLibrary.writingSidebar.loadFailed"))
      })
    return () => {
      cancelled = true
    }
  }, [dataVersion, projectPath, setSelectedSkillId])

  return { config, setConfig, loadError }
}


interface WritingSkillCategorySectionProps {
  config: UserSkillConfig | null
  recentSkills: UserSkill[]
  selectedCategoryId: string
  draggingCategoryId: string | null
  showNewCategoryInput: boolean
  newCategoryName: string
  editingCategoryId: string | null
  editingCategoryName: string
  hoveredCategoryId: string | null
  onSelectCategory: (id: string) => void
  onDragStartCategory: (id: string) => void
  onDragEndCategory: () => void
  onDropCategory: (activeId: string, overId: string) => void
  onMoveCategory: (id: string, delta: -1 | 1) => void
  onStartEditCategory: (cat: SkillCategory) => void
  onRenameCategory: (id: string) => void
  onCancelEditCategory: () => void
  onEditingCategoryNameChange: (name: string) => void
  onDeleteCategory: (id: string, name: string) => void
  onHoverCategory: (id: string | null) => void
  onShowNewCategoryInput: (show: boolean) => void
  onNewCategoryNameChange: (name: string) => void
  onCreateCategory: () => void
}

function WritingSkillCategorySection({
  config,
  recentSkills,
  selectedCategoryId,
  draggingCategoryId,
  showNewCategoryInput,
  newCategoryName,
  editingCategoryId,
  editingCategoryName,
  hoveredCategoryId,
  onSelectCategory,
  onDragStartCategory,
  onDragEndCategory,
  onDropCategory,
  onMoveCategory,
  onStartEditCategory,
  onRenameCategory,
  onCancelEditCategory,
  onEditingCategoryNameChange,
  onDeleteCategory,
  onHoverCategory,
  onShowNewCategoryInput,
  onNewCategoryNameChange,
  onCreateCategory,
}: WritingSkillCategorySectionProps) {
  const { t } = useTranslation()
  const categories = config?.categories ?? []
  return (
    <div className="shrink-0 border-b px-2 py-1">
      <button type="button" onClick={() => onSelectCategory("all")} className={`flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent ${selectedCategoryId === "all" ? "bg-accent/60" : ""}`}>
        <span className="flex-1 min-w-0 truncate">{t("components.skillLibrary.writingSidebar.all")}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{config?.skills.length ?? 0}</span>
      </button>
      {recentSkills.length > 0 ? (
        <button type="button" onClick={() => onSelectCategory("recent")} className={`flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent ${selectedCategoryId === "recent" ? "bg-accent/60" : ""}`}>
          <span className="flex-1 min-w-0 truncate">{t("skillLibrary.recentlyUsed")}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{recentSkills.length}</span>
        </button>
      ) : null}
      <button type="button" onClick={() => onSelectCategory("uncategorized")} className={`flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent ${selectedCategoryId === "uncategorized" ? "bg-accent/60" : ""}`}>
        <span className="flex-1 min-w-0 truncate">{t("skillLibrary.uncategorized")}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{config?.skills.filter((s) => !s.categoryId).length ?? 0}</span>
      </button>
      <div>
        {categories.map((category, index) => (
          <SortableCategoryItem
            key={category.id}
            category={category}
            count={(config?.skills ?? []).filter((s) => s.categoryId === category.id).length}
            isSelected={selectedCategoryId === category.id}
            isEditing={editingCategoryId === category.id}
            isHovered={hoveredCategoryId === category.id}
            isDragging={draggingCategoryId === category.id}
            canMoveUp={index > 0}
            canMoveDown={index < categories.length - 1}
            editingCategoryName={editingCategoryName}
            onSelect={() => onSelectCategory(category.id)}
            onDragStart={() => onDragStartCategory(category.id)}
            onDragEnd={onDragEndCategory}
            onDropFrom={(sourceId) => onDropCategory(sourceId, category.id)}
            onMoveUp={() => onMoveCategory(category.id, -1)}
            onMoveDown={() => onMoveCategory(category.id, 1)}
            onStartEdit={() => onStartEditCategory(category)}
            onRename={() => onRenameCategory(category.id)}
            onCancelEdit={onCancelEditCategory}
            onEditingNameChange={onEditingCategoryNameChange}
            onDelete={() => onDeleteCategory(category.id, category.name)}
            onMouseEnter={() => onHoverCategory(category.id)}
            onMouseLeave={() => onHoverCategory(null)}
          />
        ))}
      </div>
      {showNewCategoryInput ? (
        <div className="mt-1 flex items-center gap-1 rounded-md px-2 py-1">
          <input
            autoFocus
            type="text"
            value={newCategoryName}
            onChange={(e) => onNewCategoryNameChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); onCreateCategory() }
              else if (e.key === "Escape") { onShowNewCategoryInput(false); onNewCategoryNameChange("") }
            }}
            onBlur={onCreateCategory}
            placeholder={t("skillLibrary.categoryPlaceholder")}
            className="flex-1 rounded-md border bg-background px-2 py-1 text-sm outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
      ) : (
        <button type="button" onClick={() => { onShowNewCategoryInput(true); onNewCategoryNameChange("") }} className="mt-1 w-full rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
          {t("components.skillLibrary.writingSidebar.newCategory")}
        </button>
      )}
    </div>
  )
}

function WritingSkillListSection({
  config,
  filteredSkills,
  selectedSkillId,
  disabledSkillIds,
  saving,
  onSelectSkill,
  onToggleSkill,
}: {
  config: UserSkillConfig | null
  filteredSkills: UserSkill[]
  selectedSkillId: string | null
  disabledSkillIds: Set<string>
  saving: boolean
  onSelectSkill: (id: string) => void
  onToggleSkill: (skill: UserSkill, enabled: boolean) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2">
      {config && filteredSkills.length === 0 ? (
        <div className="rounded-md border border-dashed p-3 text-xs leading-5 text-muted-foreground">
          {t("components.skillLibrary.writingSidebar.emptyHint")}
        </div>
      ) : null}
      {filteredSkills.map((skill) => {
        const active = skill.id === selectedSkillId
        const enabled = !disabledSkillIds.has(skill.id)
        return (
          <div key={skill.id} className={`mb-2 rounded-md border px-3 py-2 text-left transition-colors hover:bg-accent ${active ? "border-primary bg-accent/60" : "border-border"}`}>
            <button type="button" onClick={() => onSelectSkill(skill.id)} className="w-full min-w-0 cursor-pointer text-left">
              <span className="block truncate text-sm font-medium text-foreground">{resolveBuiltinWritingSkillDisplayName(skill, t)}</span>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{t("skillLibrary.writing")}</span>
                {skill.source === "linked" ? <span className="shrink-0 rounded bg-info/15 px-1.5 py-0.5 text-xs text-info">{t("components.skillLibrary.writingSidebar.linkedBadge")}</span> : null}
              </div>
              <div className="mt-1 min-w-0 truncate text-xs text-muted-foreground">{skill.description || t("components.skillLibrary.writingSidebar.noDescription")}</div>
            </button>
            <label className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
              <input type="checkbox" checked={enabled} onChange={(event) => onToggleSkill(skill, event.target.checked)} className="h-3.5 w-3.5 accent-primary" disabled={saving} />
              {t("components.skillLibrary.writingSidebar.participateAiChat")}
            </label>
          </div>
        )
      })}
    </div>
  )
}

async function importWritingSkillFile(activeConfig: UserSkillConfig, selectedCategoryId: string): Promise<{ next?: UserSkillConfig; error?: string }> {
  const selected = await pickOpen({ multiple: false, filters: [{ name: i18n.t("components.skillLibrary.writingSidebar.skillFileFilter"), extensions: ["json", "md", "txt"] }] })
  if (!selected || typeof selected !== "string") return {}
  const content = await readFile(selected)
  const fileName = selected.split(/[\\/]/).pop() || i18n.t("components.skillLibrary.writingSidebar.untitledSkill")
  let next: UserSkillConfig
  if (/\.json$/i.test(fileName)) {
    const imported = importSkillFromJson(content)
    if (!imported) return { error: i18n.t("components.skillLibrary.writingSidebar.importJsonInvalid") }
    next = normalizeUserSkillConfig({ ...activeConfig, selectedSkillId: imported.id, skills: [imported, ...activeConfig.skills] })
  } else {
    next = importWritingSkill(activeConfig, { name: fileName.replace(/\.(md|txt)$/i, ""), content })
  }
  if (selectedCategoryId !== "all" && selectedCategoryId !== "uncategorized") {
    next = moveSkillToCategory(next, next.selectedSkillId!, selectedCategoryId)
  }
  return { next }
}

function useSkillCategoryActions({
  config,
  hasProject,
  saving,
  selectedSkillId,
  persist,
}: {
  config: UserSkillConfig | null
  hasProject: boolean
  saving: boolean
  selectedSkillId: string | null
  persist: (nextConfig: UserSkillConfig, nextSelectedSkillId: string | null) => Promise<void>
}) {
  const { t } = useTranslation()
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>("all")
  const [showNewCategoryInput, setShowNewCategoryInput] = useState(false)
  const [newCategoryName, setNewCategoryName] = useState("")
  const [editingCategoryId, setEditingCategoryId] = useState<string | null>(null)
  const [editingCategoryName, setEditingCategoryName] = useState("")
  const [hoveredCategoryId, setHoveredCategoryId] = useState<string | null>(null)
  const [draggingCategoryId, setDraggingCategoryId] = useState<string | null>(null)
  // STD-B-010: 在 await requestConfirm 等异步操作恢复后读取最新状态，防止 stale closure 覆盖期间并发变更
  const latestStateRef = useRef({
    config,
    hasProject,
    saving,
    selectedCategoryId,
    selectedSkillId,
    persist,
  })
  latestStateRef.current = {
    config,
    hasProject,
    saving,
    selectedCategoryId,
    selectedSkillId,
    persist,
  }

  async function handleReorderCategory(activeId: string, overId: string) {
    setDraggingCategoryId(null)
    if (!activeId || !overId || activeId === overId || !config || !hasProject || saving) return
    const oldIndex = config.categories.findIndex((cat) => cat.id === activeId)
    const newIndex = config.categories.findIndex((cat) => cat.id === overId)
    if (oldIndex === -1 || newIndex === -1) return
    await persist(reorderSkillCategories(config, oldIndex, newIndex), selectedSkillId)
  }

  async function handleMoveCategory(categoryId: string, delta: -1 | 1) {
    if (!config || !hasProject || saving) return
    const oldIndex = config.categories.findIndex((cat) => cat.id === categoryId)
    const newIndex = oldIndex + delta
    if (oldIndex === -1 || newIndex < 0 || newIndex >= config.categories.length) return
    await persist(reorderSkillCategories(config, oldIndex, newIndex), selectedSkillId)
  }

  async function handleCreateCategory() {
    if (!config || !hasProject || saving) return
    const trimmed = newCategoryName.trim()
    setShowNewCategoryInput(false)
    if (!trimmed) return
    setNewCategoryName("")
    await persist(createSkillCategory(config, trimmed), selectedSkillId)
  }

  async function handleRenameCategory(categoryId: string) {
    if (!config || !hasProject || saving) return
    const trimmed = editingCategoryName.trim()
    setEditingCategoryId(null)
    if (!trimmed) return
    setEditingCategoryName("")
    await persist(renameSkillCategory(config, categoryId, trimmed), selectedSkillId)
  }

  async function handleDeleteCategory(categoryId: string, categoryName: string) {
    const initial = latestStateRef.current
    if (!initial.config || !initial.hasProject || initial.saving) return
    if (!(await requestConfirm(t("components.skillLibrary.writingSidebar.confirmDeleteCategory", { name: categoryName })))) return
    const latest = latestStateRef.current
    if (!latest.config || !latest.hasProject || latest.saving) return
    if (!latest.config.categories.some((c) => c.id === categoryId)) return
    if (latest.selectedCategoryId === categoryId) setSelectedCategoryId("all")
    await latest.persist(deleteSkillCategory(latest.config, categoryId), latest.selectedSkillId)
  }

  return {
    selectedCategoryId,
    setSelectedCategoryId,
    showNewCategoryInput,
    setShowNewCategoryInput,
    newCategoryName,
    setNewCategoryName,
    editingCategoryId,
    setEditingCategoryId,
    editingCategoryName,
    setEditingCategoryName,
    hoveredCategoryId,
    setHoveredCategoryId,
    draggingCategoryId,
    setDraggingCategoryId,
    handleReorderCategory,
    handleMoveCategory,
    handleCreateCategory,
    handleRenameCategory,
    handleDeleteCategory,
  }
}

export function WritingSkillLibrarySidebarPanel() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const selectedSkillId = useWikiStore((s) => s.selectedWritingSkillLibrarySkillId)
  const setSelectedSkillId = useWikiStore((s) => s.setSelectedWritingSkillLibrarySkillId)
  const draftDirty = useWikiStore((s) => s.writingSkillLibraryDraftDirty)
  const setDraftDirty = useWikiStore((s) => s.setWritingSkillLibraryDraftDirty)
  const { config, setConfig, loadError } = useWritingSkillConfig()
  const [message, setMessage] = useState("")
  const [saving, setSaving] = useState(false)

  async function persist(nextConfig: UserSkillConfig, nextSelectedSkillId: string | null) {
    setSaving(true)
    try {
      await saveUserSkillConfig(project!.path, nextConfig)
      setConfig(nextConfig)
      setSelectedSkillId(nextSelectedSkillId)
      setMessage(t("components.skillLibrary.writingSidebar.saved"))
      bumpDataVersion()
    } catch (err) {
      logger.warn("WritingSkillSidebarPanel", "saveUserSkillConfig failed", { error: toErrorMessage(err) })
      setMessage(t("components.skillLibrary.writingSidebar.saveFailed"))
    } finally {
      setSaving(false)
    }
  }

  const cat = useSkillCategoryActions({ config, hasProject: Boolean(project), saving, selectedSkillId, persist })

  const disabledSkillIds = new Set(config?.disabledSkillIds ?? [])
  const recentSkills = useMemo(
    () => (config ? config.skills.filter((s) => s.source !== "built-in").sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 5) : []),
    [config],
  )
  const filteredSkills = useMemo(() => {
    if (!config) return []
    if (cat.selectedCategoryId === "all") return config.skills
    if (cat.selectedCategoryId === "uncategorized") return config.skills.filter((s) => !s.categoryId)
    if (cat.selectedCategoryId === "recent") return recentSkills
    return config.skills.filter((s) => s.categoryId === cat.selectedCategoryId)
  }, [config, cat.selectedCategoryId, recentSkills])

  async function ensureDraftDiscardAllowed(): Promise<boolean> {
    if (draftDirty && !(await confirmDiscardSkillLibraryDraft())) return false
    if (draftDirty) setDraftDirty(false)
    return true
  }

  async function handleSelectSkill(skillId: string) {
    if (!config || !project || saving || !(await ensureDraftDiscardAllowed())) return
    await persist(touchSkillUsage(config, skillId), skillId)
  }

  async function handleCreateSkill() {
    if (!(await ensureDraftDiscardAllowed())) return
    let next = createBlankWritingSkill(config!)
    if (cat.selectedCategoryId !== "all" && cat.selectedCategoryId !== "uncategorized") {
      next = moveSkillToCategory(next, next.selectedSkillId!, cat.selectedCategoryId)
    }
    await persist(next, next.selectedSkillId)
  }

  async function handleImportSkill() {
    if (!(await ensureDraftDiscardAllowed())) return
    try {
      const res = await importWritingSkillFile(config!, cat.selectedCategoryId)
      if (res.error) setMessage(res.error)
      else if (res.next) await persist(res.next, res.next.selectedSkillId)
    } catch (err) {
      logger.warn("WritingSkillSidebarPanel", "import writing skill failed", { error: toErrorMessage(err) })
      setMessage(t("components.skillLibrary.writingSidebar.importFailed"))
    }
  }

  async function handleToggleSkill(skill: UserSkill, enabled: boolean) {
    if (!config || !project || saving || !(await ensureDraftDiscardAllowed())) return
    const next = setWritingSkillEnabled(config, skill.id, enabled)
    await persist(next, selectedSkillId ?? next.selectedSkillId)
  }

  return (
    <div data-testid="writing-skill-library-sidebar" className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-b px-3 py-2">
        <h1 className="text-sm font-semibold">{t("skillLibrary.writingSkill")}</h1>
        <p className="mt-0.5 text-xs text-muted-foreground">{t("skillLibrary.writingManageHint")}</p>
      </div>
      <div className="flex shrink-0 items-center justify-between border-b px-3 py-2">
        <div className="text-sm font-medium">{t("components.skillLibrary.writingSidebar.categories")}</div>
      </div>
      <WritingSkillCategorySection
        config={config}
        recentSkills={recentSkills}
        selectedCategoryId={cat.selectedCategoryId}
        draggingCategoryId={cat.draggingCategoryId}
        showNewCategoryInput={cat.showNewCategoryInput}
        newCategoryName={cat.newCategoryName}
        editingCategoryId={cat.editingCategoryId}
        editingCategoryName={cat.editingCategoryName}
        hoveredCategoryId={cat.hoveredCategoryId}
        onSelectCategory={cat.setSelectedCategoryId}
        onDragStartCategory={cat.setDraggingCategoryId}
        onDragEndCategory={() => cat.setDraggingCategoryId(null)}
        onDropCategory={(activeId, overId) => void cat.handleReorderCategory(activeId, overId)}
        onMoveCategory={(id, delta) => void cat.handleMoveCategory(id, delta)}
        onStartEditCategory={(c) => { cat.setEditingCategoryId(c.id); cat.setEditingCategoryName(c.name) }}
        onRenameCategory={(id) => void cat.handleRenameCategory(id)}
        onCancelEditCategory={() => cat.setEditingCategoryId(null)}
        onEditingCategoryNameChange={cat.setEditingCategoryName}
        onDeleteCategory={(id, name) => void cat.handleDeleteCategory(id, name)}
        onHoverCategory={cat.setHoveredCategoryId}
        onShowNewCategoryInput={cat.setShowNewCategoryInput}
        onNewCategoryNameChange={cat.setNewCategoryName}
        onCreateCategory={() => void cat.handleCreateCategory()}
      />
      <div className="flex shrink-0 items-center justify-between border-b px-3 py-2">
        <div className="text-sm font-medium">{t("skillLibrary.writingSkill")}</div>
        <div className="flex gap-2">
          <button type="button" onClick={() => void handleImportSkill()} disabled={!config || !project || saving} className="rounded-md border px-2 py-1 text-xs hover:bg-accent disabled:opacity-50">{t("components.skillLibrary.writingSidebar.import")}</button>
          <button type="button" onClick={() => void handleCreateSkill()} disabled={!config || !project || saving} className="rounded-md border px-2 py-1 text-xs hover:bg-accent disabled:opacity-50">{t("components.skillLibrary.writingSidebar.newSkill")}</button>
        </div>
      </div>
      {loadError || message ? <div className="border-b px-3 py-2 text-xs text-muted-foreground">{loadError || message}</div> : null}
      <WritingSkillListSection
        config={config}
        filteredSkills={filteredSkills}
        selectedSkillId={selectedSkillId}
        disabledSkillIds={disabledSkillIds}
        saving={saving}
        onSelectSkill={(id) => void handleSelectSkill(id)}
        onToggleSkill={(skill, enabled) => void handleToggleSkill(skill, enabled)}
      />
    </div>
  )
}
