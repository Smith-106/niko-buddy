import { useState } from "react"
import { useTranslation } from "react-i18next"
import { pickOpen, readFile } from "@/commands/fs"
import { useWikiStore } from "@/stores/wiki-store"
import { createBlankProjectDeAiSkill, loadDeAiSkillConfig, normalizeDeAiSkillConfig, saveDeAiSkillConfig } from "@/lib/novel/de-ai"
import { createBlankWritingSkill, importSkillFromJson, importWritingSkill, loadUserSkillConfig, normalizeUserSkillConfig, saveUserSkillConfig } from "@/lib/novel/skills"
import type { DeAiSkill } from "@/lib/novel/de-ai"
import { SkillLibraryView } from "./skill-library-view"
import { WritingSkillLibraryView } from "./writing-skill-library-view"
import { FavoriteListView } from "./favorite-list-view"
import { logger, toErrorMessage } from "@/lib/utils"

export { UnifiedSkillLibrarySidebarPanel } from "./unified-skill-library-sidebar-panel"

const skillLibraryTabs = [
  { view: "skillLibrary" as const, label: "去AI味技能" },
  { view: "writingSkillLibrary" as const, label: "写作技能" },
  { view: "skillFavorites" as const, label: "收藏" },
]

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
