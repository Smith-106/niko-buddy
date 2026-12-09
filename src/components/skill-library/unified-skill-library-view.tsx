import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Star } from "lucide-react"
import { pickOpen, readFile } from "@/commands/fs"
import { useWikiStore } from "@/stores/wiki-store"
import { useFavoriteSkillStore } from "@/stores/favorite-skill-store"
import { AgentCapabilityMatrixPanel } from "@/components/novel/agent-capability-matrix-panel"
import { Pagination, PAGINATION_PAGE_SIZE } from "@/components/ui/pagination"
import { createBlankProjectDeAiSkill, getAllDeAiSkills, loadDeAiSkillConfig, normalizeDeAiSkillConfig, saveDeAiSkillConfig } from "@/lib/novel/de-ai"
import { createBlankWritingSkill, importSkillFromJson, importWritingSkill, loadUserSkillConfig, normalizeUserSkillConfig, saveUserSkillConfig } from "@/lib/novel/skills"
import type { DeAiSkill } from "@/lib/novel/de-ai"
import { SKILL_KIND_LABELS, type SkillKind, type UserSkill } from "@/lib/novel/skills"
import { WRITING_PIPELINE_ROLES } from "@/lib/novel/tools"
import { SkillLibraryView } from "./skill-library-view"
import { WritingSkillLibraryView } from "./writing-skill-library-view"
import { FavoriteListView } from "./favorite-list-view"
import { logger, toErrorMessage } from "@/lib/utils"

const skillLibraryTabs = [
  { view: "skillLibrary" as const, label: "去AI味技能" },
  { view: "writingSkillLibrary" as const, label: "写作技能" },
  { view: "skillFavorites" as const, label: "收藏" },
]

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

const unifiedSkillCategories: { id: UnifiedSkillCategory; label: string }[] = [
  { id: "all", label: "全部" },
  ...(Object.entries(SKILL_KIND_LABELS) as [SkillKind, string][]).map(([id, label]) => ({ id, label })),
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

function fileBaseName(path: string): string {
  return path.split(/[\\/]/).pop() || "未命名技能"
}

function stripSkillFileExtension(name: string): string {
  return name.replace(/\.(json|md|txt)$/i, "")
}

function parseSkillFrontmatter(content: string): { name?: string; description?: string; body: string } {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/)
  if (!match) return { body: content }
  const yamlBlock = match[1]
  const nameMatch = yamlBlock.match(/^name:\s*(.+?)\s*$/m)
  const descMatch = yamlBlock.match(/^description:\s*(.+?)\s*$/m)
  return {
    name: nameMatch ? nameMatch[1].trim() : undefined,
    description: descMatch ? descMatch[1].trim() : undefined,
    body: content.slice(match[0].length),
  }
}

function importedDeAiSkillFromContent(path: string, content: string): DeAiSkill | null {
  const now = Date.now()
  const nameFromPath = stripSkillFileExtension(fileBaseName(path))
  if (/\.json$/i.test(path)) {
    try {
      const parsed = JSON.parse(content)
      if (!parsed || typeof parsed !== "object") return null
      const raw = parsed as Record<string, unknown>
      if (typeof raw.name !== "string" || !raw.name.trim()) return null
      if (typeof raw.content !== "string" || !raw.content.trim()) return null
      return {
        id: `project:${now}`,
        name: raw.name.trim(),
        description: typeof raw.description === "string" ? raw.description.trim() : "",
        templateId: typeof raw.templateId === "string" ? raw.templateId : "custom",
        content: raw.content.trim(),
        source: "project",
        createdAt: now,
        updatedAt: now,
      }
    } catch (err) {
      logger.warn("UnifiedSkillLibrary", "parse imported de-ai skill JSON failed", { error: toErrorMessage(err) }); return null
    }
  }

  const parsed = parseSkillFrontmatter(content)
  const body = parsed.body.trim()
  if (!body) return null
  return {
    id: `project:${now}`,
    name: parsed.name || nameFromPath || "未命名去AI味技能",
    description: parsed.description || "",
    templateId: "custom",
    content: body,
    source: "project",
    createdAt: now,
    updatedAt: now,
  }
}

function SkillLibraryHeader({ compact = false }: { compact?: boolean }) {
  const activeView = useWikiStore((s) => s.activeView)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const activeTab = activeView === "writingSkillLibrary"
    ? "writingSkillLibrary"
    : activeView === "skillFavorites"
    ? "skillFavorites"
    : "skillLibrary"

  return (
    <div className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b ${compact ? "px-2 py-2" : "px-4 py-3"}`}>
      <div className="flex items-center gap-1">
        {skillLibraryTabs.map((tab) => (
          <button
            key={tab.view}
            type="button"
            aria-pressed={activeTab === tab.view}
            onClick={() => setActiveView(tab.view)}
            className={`rounded-md px-3 py-1.5 text-sm transition-colors ${
              activeTab === tab.view
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <SkillLibraryHeaderActions activeTab={activeTab} />
    </div>
  )
}

function SkillLibraryHeaderActions({ activeTab }: { activeTab: "skillLibrary" | "writingSkillLibrary" | "skillFavorites" }) {
  const project = useWikiStore((s) => s.project)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setSelectedSkillId = useWikiStore((s) => s.setSelectedSkillLibrarySkillId)
  const setSelectedWritingSkillId = useWikiStore((s) => s.setSelectedWritingSkillLibrarySkillId)
  const [message, setMessage] = useState("")
  const [saving, setSaving] = useState(false)

  async function persistWritingConfig(nextConfig: ReturnType<typeof normalizeUserSkillConfig>, nextSkillId: string | null) {
    /* v8 ignore next -- 台账 unified-skill-library-view.tsx L171：persistWritingConfig —— 调用方 handler 已先查 !project||saving（第二道防线） */
    if (!project || saving) return
    setSaving(true)
    try {
      await saveUserSkillConfig(project.path, nextConfig)
      if (nextSkillId) setSelectedWritingSkillId(nextSkillId)
      setActiveView("writingSkillLibrary")
      bumpDataVersion()
      setMessage("写作技能已保存")
    } catch (err) {
      logger.warn("UnifiedSkillLibrary", "saveUserSkillConfig failed", { error: toErrorMessage(err) }); setMessage("写作技能保存失败")
    } finally {
      setSaving(false)
    }
  }

  async function persistDeAiConfig(nextConfig: ReturnType<typeof normalizeDeAiSkillConfig>, nextSkillId: string) {
    /* v8 ignore next -- 台账 unified-skill-library-view.tsx L187：persistDeAiConfig —— 同上 */
    if (!project || saving) return
    setSaving(true)
    try {
      await saveDeAiSkillConfig(project.path, nextConfig)
      setSelectedSkillId(nextSkillId)
      setActiveView("skillLibrary")
      bumpDataVersion()
      setMessage("去AI味技能已保存")
    } catch (err) {
      logger.warn("UnifiedSkillLibrary", "saveDeAiSkillConfig failed", { error: toErrorMessage(err) }); setMessage("去AI味技能保存失败")
    } finally {
      setSaving(false)
    }
  }

  async function handleCreateDeAiSkill() {
    /* v8 ignore next -- 台账 unified-skill-library-view.tsx L203：handleCreateDeAiSkill —— 与按钮 disabled={disabled}（=!project||saving）逐字等价 */
    if (!project || saving) return
    const config = await loadDeAiSkillConfig(project.path)
    const now = Date.now()
    const next = createBlankProjectDeAiSkill(config, now)
    await persistDeAiConfig(next, `project:${now}`)
  }

  async function handleImportDeAiSkillFile() {
    /* v8 ignore next -- 台账 unified-skill-library-view.tsx L211：handleImportDeAiSkillFile —— 同上 */
    if (!project || saving) return
    try {
      const selected = await pickOpen({
        multiple: false,
        filters: [{ name: "去AI味技能文件", extensions: ["json", "md", "txt"] }],
      })
      if (!selected || typeof selected !== "string") return
      const content = await readFile(selected)
      const imported = importedDeAiSkillFromContent(selected, content)
      if (!imported) {
        setMessage("导入失败：文件内容不是有效的去AI味技能")
        return
      }
      const config = await loadDeAiSkillConfig(project.path)
      const next = normalizeDeAiSkillConfig({
        ...config,
        defaultSkillId: imported.id,
        projectSkills: [imported, ...config.projectSkills],
      })
      await persistDeAiConfig(next, imported.id)
    } catch (err) {
      logger.warn("UnifiedSkillLibrary", "import de-ai skill file failed", { error: toErrorMessage(err) }); setMessage("导入去AI味技能失败")
    }
  }

  async function handleCreateWritingSkill() {
    /* v8 ignore next -- 台账 unified-skill-library-view.tsx L237：handleCreateWritingSkill —— 同上 */
    if (!project || saving) return
    const config = await loadUserSkillConfig(project.path)
    const next = createBlankWritingSkill(config)
    await persistWritingConfig(next, next.selectedSkillId)
  }

  async function handleImportWritingSkill() {
    /* v8 ignore next -- 台账 unified-skill-library-view.tsx L244：handleImportWritingSkill —— 同上 */
    if (!project || saving) return
    try {
      const selected = await pickOpen({
        multiple: false,
        filters: [{ name: "技能文件", extensions: ["json", "md", "txt"] }],
      })
      if (!selected || typeof selected !== "string") return
      const content = await readFile(selected)
      const fileName = fileBaseName(selected)
      const config = await loadUserSkillConfig(project.path)
      const next = /\.json$/i.test(fileName)
        ? (() => {
            const imported = importSkillFromJson(content)
            if (!imported) return null
            return normalizeUserSkillConfig({
              ...config,
              selectedSkillId: imported.id,
              skills: [imported, ...config.skills],
            })
          })()
        : importWritingSkill(config, {
            name: fileName.replace(/\.(md|txt)$/i, ""),
            content,
          })

      if (!next) {
        setMessage("JSON 文件格式不正确，导入失败")
        return
      }
      await persistWritingConfig(next, next.selectedSkillId)
    } catch (err) {
      logger.warn("UnifiedSkillLibrary", "import writing skill file failed", { error: toErrorMessage(err) }); setMessage("导入失败")
    }
  }

  const disabled = !project || saving
  return (
    <SkillLibraryHeaderButtons
      activeTab={activeTab}
      disabled={disabled}
      message={message}
      onCreateDeAi={() => void handleCreateDeAiSkill()}
      onImportDeAi={() => void handleImportDeAiSkillFile()}
      onCreateWriting={() => void handleCreateWritingSkill()}
      onImportWriting={() => void handleImportWritingSkill()}
    />
  )
}

interface SkillLibraryHeaderButtonsProps {
  activeTab: "skillLibrary" | "writingSkillLibrary" | "skillFavorites"
  disabled: boolean
  message: string
  onCreateDeAi: () => void
  onImportDeAi: () => void
  onCreateWriting: () => void
  onImportWriting: () => void
}

function SkillLibraryHeaderButtons({
  activeTab,
  disabled,
  message,
  onCreateDeAi,
  onImportDeAi,
  onCreateWriting,
  onImportWriting,
}: SkillLibraryHeaderButtonsProps) {
  const buttonClass = "rounded-md border px-2.5 py-1.5 text-xs hover:bg-accent disabled:opacity-50"
  return (
    <div data-testid="skill-library-header-actions" className="flex flex-wrap items-center justify-end gap-2">
      {activeTab === "skillLibrary" ? (
        <>
          <button type="button" onClick={onCreateDeAi} disabled={disabled} className={buttonClass}>
            新建技能
          </button>
          <button type="button" onClick={onImportDeAi} disabled={disabled} className={buttonClass}>
            导入
          </button>
        </>
      ) : activeTab === "writingSkillLibrary" ? (
        <>
          <button type="button" onClick={onCreateWriting} disabled={disabled} className={buttonClass}>
            新建写作技能
          </button>
          <button type="button" onClick={onImportWriting} disabled={disabled} className={buttonClass}>
            导入
          </button>
        </>
      ) : null}
      {message ? <span className="text-xs text-muted-foreground">{message}</span> : null}
    </div>
  )
}

export function UnifiedSkillLibraryView() {
  const activeView = useWikiStore((s) => s.activeView)

  return (
    <div data-testid="unified-skill-library-view" className="flex h-full flex-col overflow-hidden">
      <SkillLibraryHeader />
      <div className="min-h-0 flex-1 overflow-hidden">
        {activeView === "writingSkillLibrary" ? (
          <WritingSkillLibraryView />
        ) : activeView === "skillFavorites" ? (
          <FavoriteListView />
        ) : (
          <SkillLibraryView />
        )}
      </div>
    </div>
  )
}

export function UnifiedSkillLibrarySidebarPanel() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const setActiveView = useWikiStore((s) => s.setActiveView)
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
        setLoadError("技能库加载失败")
      })
    return () => { cancelled = true }
  }, [dataVersion, project?.path])

  const activeEntryId = useMemo(() => {
    if (selectedWritingSkillId) return `writing:${selectedWritingSkillId}`
    if (selectedSkillId) return `de-ai:${selectedSkillId}`
    return ""
  }, [selectedSkillId, selectedWritingSkillId])

  const filteredEntries = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return entries.filter((entry) => {
      if (category !== "all" && !entry.kinds.includes(category)) return false
      if (!keyword) return true
      return [entry.name, entry.description, entry.content]
        .some((value) => value.toLowerCase().includes(keyword))
    })
  }, [category, entries, query])

  const skillPageCount = Math.max(1, Math.ceil(filteredEntries.length / SKILL_PAGE_SIZE))
  const visibleSkillEntries = filteredEntries.slice(skillPage * SKILL_PAGE_SIZE, (skillPage + 1) * SKILL_PAGE_SIZE)

  // 搜索词/分类/数据重载变化 → 回到第 1 页
  useEffect(() => {
    setSkillPage(0)
  }, [query, category, entries])
  // 列表缩容兜底（数据重载后变短）
  useEffect(() => {
    if (skillPage > skillPageCount - 1) setSkillPage(0)
  }, [skillPage, skillPageCount])

  // Agent 能力矩阵
  //   技能侧：**当前筛选结果**（跟着搜索/分类走，不越过筛选另列全库）；
  //   需求侧：写作出稿管线的固定角色（`WRITING_PIPELINE_ROLES`）。
  // 需求不能由技能自己的 kinds 反推——那样「需要 X」与「有 X」永远同时成立，
  // 矩阵会退化成重言式，结构上报不出任何缺口（对抗式审查 P1）。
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
      setActiveView("writingSkillLibrary")
      return
    }
    setSelectedSkillId(entry.sourceId)
    setSelectedWritingSkillId(null)
    setActiveView("skillLibrary")
  }

  return (
    <div data-testid="unified-skill-library-sidebar" className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-b px-3 py-2">
        <h2 className="text-sm font-semibold">技能库</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">{t("skillLibrary.unifiedHint")}</p>
      </div>
      <div className="shrink-0 border-b px-3 py-2">
        <input
          data-testid="unified-skill-search-input"
          value={query} onChange={(event) => setQuery(event.target.value)}
          aria-label={t("skillLibrary.searchPlaceholder")}
          placeholder={t("skillLibrary.searchPlaceholder")}
          className="w-full rounded-md border bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <div className="mt-2 flex flex-wrap gap-1.5">
          {unifiedSkillCategories.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={category === item.id}
              onClick={() => setCategory(item.id)}
              className={`rounded-md border px-2 py-1 text-xs transition-colors ${
                category === item.id
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>
      {loadError ? (
        <div className="border-b px-3 py-2 text-xs text-muted-foreground">{loadError}</div>
      ) : null}
      {/* 矩阵默认折叠：侧栏空间有限，展开才看细节（避免把技能列表挤没）。 */}
      <details className="shrink-0 border-b px-3 py-2" data-testid="unified-skill-capability">
        <summary className="cursor-pointer text-xs text-muted-foreground">
          Agent 能力矩阵（角色 × 技能）
        </summary>
        <div className="mt-2">
          <AgentCapabilityMatrixPanel input={capabilityInput} />
        </div>
      </details>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {filteredEntries.length === 0 ? (
          <div className="rounded-md border border-dashed p-3 text-xs leading-5 text-muted-foreground">
            没有匹配的技能。
          </div>
        ) : null}
        {visibleSkillEntries.map((entry) => {
          const active = entry.id === activeEntryId
          return (
            <div
              key={entry.id}
              data-testid={`unified-skill-entry-${entry.id}`}
              aria-current={active ? "true" : undefined}
              className={`relative mb-2 rounded-md border px-3 py-2 text-left transition-colors hover:bg-accent ${
                active ? "border-primary bg-accent/60" : "border-border"
              }`}
            >
              <button type="button"
                onClick={() => handleSelectEntry(entry)}
                className="w-full min-w-0 cursor-pointer pr-7"
              >
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{entry.name}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                    {entry.kinds.map((kind) => SKILL_KIND_LABELS[kind]).join(" / ") || "未分类"}
                  </span>
                </div>
                <div className="mt-1 truncate text-xs text-muted-foreground">
                  {entry.description || "未填写说明"}
                </div>
              </button>
              <button
                type="button"
                className={`absolute top-1.5 right-1.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors ${
                  isFavorited(entry.type === "writing" ? "writing" : "de-ai", entry.sourceId)
                    ? "text-warning-foreground hover:text-warning-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
                aria-label={isFavorited(entry.type === "writing" ? "writing" : "de-ai", entry.sourceId) ? "取消收藏" : "收藏"}
                title={isFavorited(entry.type === "writing" ? "writing" : "de-ai", entry.sourceId) ? "取消收藏" : "收藏"}
                onClick={() => {
                  const library = entry.type === "writing" ? "writing" : "de-ai"
                  void toggleFavorite({
                    library,
                    skill: entry.rawSkill,
                    originProjectPath: project?.path,
                  })
                }}
              >
                <Star
                  className="h-3.5 w-3.5"
                  fill={isFavorited(entry.type === "writing" ? "writing" : "de-ai", entry.sourceId) ? "currentColor" : "none"}
                />
              </button>
            </div>
          )
        })}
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
