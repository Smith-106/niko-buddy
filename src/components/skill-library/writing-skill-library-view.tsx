import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { listDirectory, pickOpen, pickSave, readFile, writeFileAtomic } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  USER_ASSET_ROOT,
  USER_ASSET_ROOT_TOKEN,
  cloneSkillAsEditable,
  deleteWritingSkill,
  exportSkillToJson,
  exportSkillToMarkdown,
  importSkillFromMarkdown,
  importSkillMarkdownIntoConfig,
  loadLinkedSkillContent,
  loadUserAssetRefs,
  normalizeUserSkill,
  resolveEnabledWritingSkills,
  saveUserAssetRefs,
  saveUserSkillConfig,
  setWritingSkillEnabled,
  updateWritingSkill,
  upsertUserAssetRef,
  upsertWritingSkills,
} from "@/lib/novel"
import type { ImportResult } from "@/lib/novel/export-kit"
import {
  exportSkillBundle,
  type SkillBundleImportResult,
  type UserSkill,
  type UserSkillConfig,
} from "@/lib/novel/skills"
import { SkillBundleImportDialog } from "@/components/skills/SkillBundleImportDialog"
import { confirmDiscardSkillLibraryDraft, useWikiStore, type WikiState } from "@/stores/wiki-store"
import { requestConfirm } from "@/lib/confirm-dialog"
import { useWritingSkillConfig } from "./writing-skill-sidebar-panel"
import { toSkillMdFilename, WritingSkillMdPanel } from "./writing-skill-md-panel"
import { useWritingSkillDraft, type WritingSkillDraftState } from "./use-writing-skill-draft"
import {
  WritingSkillEditorForm,
  WritingSkillEmptyState,
  WritingSkillPackSection,
  type WritingSkillLibraryLabels,
} from "./writing-skill-library-sections"

// M12-2 切片过渡公开导出：实现已迁至 ./writing-skill-sidebar-panel，本路径保持兼容。
export { WritingSkillLibrarySidebarPanel } from "./writing-skill-sidebar-panel"

const WRITING_SKILL_LABELS: WritingSkillLibraryLabels = {
  emptySkillsHint: "还没有写作技能。请在左侧新建技能。",
  linkedBadge: "引用",
  participateAiChat: "参与 AI 会话",
  exportBtn: "导出",
  cloneEditableBtn: "复制为可编辑技能",
  deleteBtn: "删除",
  categoryLabel: "分类",
  reloadLinkedBtn: "重新读取",
  linkedRealtimeNotice: "此 Skill 为外部引用，内容实时读取",
  savingBtn: "保存中...",
  saveBtn: "保存",
  bundleDestHint: "导入落点：用户资产域（跨项目共享，项目内仅保存引用）",
  chooseBundleBtn: "选择技能包…",
}

function useUserAssetDestRoot(): string | null {
  const [bundleDestRoot, setBundleDestRoot] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    async function resolveUserAssetDestRoot() {
      try {
        const { appDataDir, join } = await import("@tauri-apps/api/path")
        const base = await appDataDir()
        const full = await join(base, ".niko-buddy", "user-assets")
        if (!cancelled) setBundleDestRoot(full.replace(/[\\/]+$/, ""))
      } catch (err) {
        logger.warn("WritingSkillLibrary", "Failed to resolve appDataDir; falling back to USER_ASSET_ROOT", {
          error: toErrorMessage(err),
        })
        // 非 Tauri / 测试降级：使用用户级相对锚点（不含 .novel/QM/canon 项目库段）
        if (!cancelled) setBundleDestRoot(USER_ASSET_ROOT)
      }
    }
    void resolveUserAssetDestRoot()
    return () => {
      cancelled = true
    }
  }, [])
  return bundleDestRoot
}

async function registerSkillBundleToConfig(params: {
  result: SkillBundleImportResult
  bundleDestRoot: string | null
  projectPath: string
  config: UserSkillConfig
  draftCategoryId: string
}): Promise<{ discovered: UserSkill[]; merged?: UserSkillConfig }> {
  const { result, bundleDestRoot, projectPath, config, draftCategoryId } = params
  const normRoot = (bundleDestRoot ?? "").replace(/\\/g, "/").replace(/\/+$/, "")
  const normInstalled = result.installed_dir.replace(/\\/g, "/").replace(/\/+$/, "")
  const relFromRoot = normRoot && normInstalled.startsWith(`${normRoot}/`)
    ? normInstalled.slice(normRoot.length + 1)
    : result.id
  const assetRelPath = `${USER_ASSET_ROOT}/${relFromRoot}`

  try {
    const refFile = await loadUserAssetRefs(projectPath)
    const nextAssets = upsertUserAssetRef(refFile.assets, {
      id: result.id,
      kind: "skill_bundle",
      assetPath: assetRelPath,
      contentHash: result.content_hash,
      trustLevel: result.trust_level === "reviewed" ? "reviewed" : "untrusted",
      referencedAt: new Date().toISOString(),
      origin: `${result.name}@${result.version}`,
    })
    await saveUserAssetRefs(projectPath, { ...refFile, assets: nextAssets })
  } catch (err) {
    logger.warn("WritingSkillLibrary", "Failed to save skill bundle user asset ref", {
      bundleId: result.id,
      error: toErrorMessage(err),
    })
  }

  const discovered: UserSkill[] = []
  const now = Date.now()
  const targetCategoryId = draftCategoryId || config.categories[0]?.id || ""
  const registerFromDir = async (absDir: string, tokenPath: string, slug: string) => {
    try {
      const raw = await readFile(`${absDir}/SKILL.md`)
      if (!raw.trim()) return
      const { frontmatter, body } = parseFrontmatter(raw)
      const name = typeof frontmatter?.name === "string" && frontmatter.name.trim()
        ? frontmatter.name.trim()
        : slug
      const description = typeof frontmatter?.description === "string" ? frontmatter.description.trim() : ""
      discovered.push(normalizeUserSkill({
        id: `bundle:${result.id}:${slug}`,
        name,
        description: description || `来自技能包 ${result.name} (${result.version})`,
        content: "",
        contentCache: (body.trim() || raw.trim()).slice(0, 12000),
        source: "linked",
        linkedPath: tokenPath,
        categoryId: targetCategoryId,
        tags: [result.id, "bundle"],
        createdAt: now,
        updatedAt: now,
      }))
    } catch (err) {
      logger.warn("WritingSkillLibrary", "Skipped skill bundle directory without readable SKILL.md", {
        dir: absDir,
        error: toErrorMessage(err),
      })
    }
  }

  try {
    const skillsSubDir = `${normInstalled}/skills`
    const entries = await listDirectory(skillsSubDir)
    for (const entry of entries) {
      if (!entry.is_dir || entry.name.startsWith(".")) continue
      await registerFromDir(
        `${skillsSubDir}/${entry.name}`,
        `${USER_ASSET_ROOT_TOKEN}/${relFromRoot}/skills/${entry.name}`,
        entry.name,
      )
    }
  } catch (err) {
    logger.warn("WritingSkillLibrary", "No skills/ subdirectory in bundle; checking bundle root", {
      bundleId: result.id,
      error: toErrorMessage(err),
    })
  }
  if (discovered.length === 0) {
    await registerFromDir(normInstalled, `${USER_ASSET_ROOT_TOKEN}/${relFromRoot}`, result.id)
  }

  return discovered.length > 0
    ? { discovered, merged: upsertWritingSkills(config, discovered) }
    : { discovered }
}

function buildSkillMdText(skill: UserSkill, fallbackContent: string): string {
  const sourceSkill = skill.content ? skill : { ...skill, content: fallbackContent }
  return exportSkillToMarkdown(sourceSkill)
}

interface WritingSkillMdActionsParams {
  config: UserSkillConfig | null
  project: WikiState["project"]
  selectedSkill: UserSkill | null
  draftContent: string
  draftCategoryId: string
  draftDirty: boolean
  saving: boolean
  pasteMarkdown: string
  t: TFunction
  setDraftDirty: (dirty: boolean) => void
  setPasteMarkdown: Dispatch<SetStateAction<string>>
  setMessage: Dispatch<SetStateAction<string>>
  persist: (nextConfig: UserSkillConfig, nextSelectedSkillId?: string | null) => Promise<void>
}

/** 封装 SKILL.md 导入/导出/复制与粘贴应用动作。 */
function createSkillMdActions(params: WritingSkillMdActionsParams) {
  const {
    config,
    project,
    selectedSkill,
    draftContent,
    draftCategoryId,
    draftDirty,
    saving,
    pasteMarkdown,
    t,
    setDraftDirty,
    setPasteMarkdown,
    setMessage,
    persist,
  } = params

  async function handleExportSkillMd() {
    if (!selectedSkill) return
    try {
      const md = buildSkillMdText(selectedSkill, draftContent)
      const filePath = await pickSave({
        defaultPath: toSkillMdFilename(selectedSkill.name),
        filters: [{ name: "SKILL.md", extensions: ["md"] }],
      })
      if (!filePath) return
      await writeFileAtomic(filePath, md)
      setMessage(t("skillLibrary.exportSkillMdSuccess"))
    } catch (err) {
      logger.warn("WritingSkillLibrary", "Failed to export SKILL.md", {
        skillId: selectedSkill.id,
        error: toErrorMessage(err),
      })
      setMessage(t("skillLibrary.exportSkillMdFailed"))
    }
  }

  async function handleCopySkillMd() {
    if (!selectedSkill) return
    try {
      await navigator.clipboard.writeText(buildSkillMdText(selectedSkill, draftContent))
      setMessage(t("skillLibrary.copySkillMdSuccess"))
    } catch (err) {
      logger.warn("WritingSkillLibrary", "Failed to copy SKILL.md to clipboard", {
        skillId: selectedSkill.id,
        error: toErrorMessage(err),
      })
      setMessage(t("skillLibrary.copySkillMdFailed"))
    }
  }

  async function applyImportedSkillMd(markdown: string) {
    if (!config || !project || saving) return
    const parsed = importSkillFromMarkdown(markdown)
    if (!parsed) {
      setMessage(t("skillLibrary.importSkillMdInvalid"))
      return
    }
    const fallbackCat = draftCategoryId || config.categories[0]?.id || ""
    const keepCat = Boolean(parsed.categoryId && config.categories.some((c) => c.id === parsed.categoryId))
    const next = importSkillMarkdownIntoConfig(
      config,
      markdown,
      !keepCat && fallbackCat ? { categoryId: fallbackCat } : undefined,
    )
    await persist(next, next.selectedSkillId)
    setPasteMarkdown("")
    setMessage(t("skillLibrary.importSkillMdSuccess"))
  }

  async function handleImportSkillMdFile() {
    if (!config || !project || saving) return
    if (draftDirty && !(await confirmDiscardSkillLibraryDraft())) return
    if (draftDirty) setDraftDirty(false)
    try {
      const selected = await pickOpen({
        multiple: false,
        filters: [{ name: "SKILL.md", extensions: ["md"] }],
      })
      if (!selected || typeof selected !== "string") return
      const markdown = await readFile(selected)
      await applyImportedSkillMd(markdown)
    } catch (err) {
      logger.warn("WritingSkillLibrary", "Failed to import SKILL.md file", {
        error: toErrorMessage(err),
      })
      setMessage(t("skillLibrary.importSkillMdFailed"))
    }
  }

  async function handleImportSkillMdPaste() {
    if (!config || !project || saving) return
    if (draftDirty && !(await confirmDiscardSkillLibraryDraft())) return
    if (draftDirty) setDraftDirty(false)
    await applyImportedSkillMd(pasteMarkdown)
  }

  return {
    handleExportSkillMd,
    handleCopySkillMd,
    handleImportSkillMdFile,
    handleImportSkillMdPaste,
  }
}

interface WritingSkillCrudActionsParams {
  project: WikiState["project"]
  config: UserSkillConfig | null
  selectedSkill: UserSkill | null
  selectedSkillId: string | null
  draft: WritingSkillDraftState
  draftDirty: boolean
  canSaveDraft: boolean
  saving: boolean
  bundleDestRoot: string | null
  setConfig: Dispatch<SetStateAction<UserSkillConfig | null>>
  setDraftDirty: (dirty: boolean) => void
  setMessage: Dispatch<SetStateAction<string>>
  setBundlePath: Dispatch<SetStateAction<string | null>>
  setBundleDialogOpen: Dispatch<SetStateAction<boolean>>
  setBundleRefreshToken: Dispatch<SetStateAction<number>>
  persist: (nextConfig: UserSkillConfig, nextSelectedSkillId?: string | null) => Promise<void>
}

/** 封装技能包（.zip / pack）选择与导入登记动作。 */
function createSkillBundleImportActions(params: Pick<
  WritingSkillCrudActionsParams,
  | "project"
  | "config"
  | "selectedSkillId"
  | "draft"
  | "bundleDestRoot"
  | "setMessage"
  | "setBundlePath"
  | "setBundleDialogOpen"
  | "setBundleRefreshToken"
  | "persist"
>) {
  const { project, config, selectedSkillId, draft, bundleDestRoot, setMessage, setBundlePath, setBundleDialogOpen, setBundleRefreshToken, persist } = params

  async function handleOpenBundleImport() {
    /* v8 ignore next -- 台账 writing-skill-library-view.tsx L39：唯一入口 skill-bundle-import-open 位于 `{config && project ? (`（L561）之内，无项目不渲染 */
    if (!project) return
    const selected = await pickOpen({
      multiple: false,
      title: "选择技能包（.zip）",
      filters: [{ name: "技能包", extensions: ["zip"] }],
    })
    if (!selected || typeof selected !== "string") return
    setBundlePath(selected)
    setBundleDialogOpen(true)
  }

  async function handlePackImported(result: ImportResult) {
    if (!result.ok || !config) return
    const merged = upsertWritingSkills(config, result.skills)
    const importedId = result.skills[result.skills.length - 1]?.id ?? selectedSkillId
    await persist(merged, importedId)
  }

  async function handleBundleImported(result: SkillBundleImportResult) {
    setBundleRefreshToken((n) => n + 1)
    if (!result?.ok || !project || !config) return
    const { discovered, merged } = await registerSkillBundleToConfig({
      result,
      bundleDestRoot,
      projectPath: project.path,
      config,
      draftCategoryId: draft.draftCategoryId,
    })
    if (merged && discovered.length > 0) {
      await persist(merged, discovered[0].id)
      setMessage(`已从技能包「${result.name}」自动注册 ${discovered.length} 条可复用技能`)
    }
  }

  async function handleExportSkillBundle(activeProject: NonNullable<WikiState["project"]>, activeConfig: UserSkillConfig) {
    const targetIds = selectedSkillId ? [selectedSkillId] : activeConfig.skills.map((s) => s.id)
    if (targetIds.length === 0) {
      setMessage("暂无可导出的技能")
      return
    }
    try {
      const outZip = await pickSave({
        defaultPath: `${selectedSkillId ?? "skills"}.nbskill.zip`,
        filters: [{ name: "技能包 (.zip)", extensions: ["zip"] }],
      })
      if (!outZip) return
      const sourceRoot = bundleDestRoot ?? `${activeProject.path.replace(/[\\/]+$/, "")}/.niko-buddy/skills`
      const exported = await exportSkillBundle(targetIds, sourceRoot, outZip)
      setMessage(`已导出技能包（${exported.file_count} 个文件，${exported.total_bytes} B）`)
    } catch (err) {
      logger.warn("WritingSkillLibrary", "Failed to export skill bundle", {
        error: toErrorMessage(err),
      })
      setMessage(`导出技能包失败：${toErrorMessage(err)}`)
    }
  }

  return { handleOpenBundleImport, handleExportSkillBundle, handlePackImported, handleBundleImported }
}

/** 封装写作技能的保存、启停、克隆、删除、导出与外链重载动作。 */
function createWritingSkillCrudActions(params: WritingSkillCrudActionsParams) {
  const { project, config, selectedSkill, draft, draftDirty, canSaveDraft, saving, bundleDestRoot, setConfig, setDraftDirty, setMessage, persist } = params
  const bundleActions = createSkillBundleImportActions(params)

  async function handleCloneAsEditable() {
    if (!config || !selectedSkill || !project || saving) return
    if (draftDirty && !(await confirmDiscardSkillLibraryDraft())) return
    const resolvedContent = selectedSkill.source === "linked"
      ? await loadLinkedSkillContent(selectedSkill, { projectPath: project.path, userAssetRoot: bundleDestRoot ?? undefined })
      : selectedSkill.content
    const { config: nextConfig, cloned } = cloneSkillAsEditable(config, selectedSkill.id, resolvedContent)
    if (!cloned) { setMessage("源技能内容为空，无法复制为可编辑技能"); return }
    await persist(nextConfig, cloned.id)
    setMessage(`已创建可编辑副本「${cloned.name}」`)
  }

  async function handleSaveSkill() {
    /* v8 ignore next -- 台账 writing-skill-library-view.tsx L174：handleSaveSkill —— 按钮 disabled={!canSaveDraft}，canSaveDraft=Boolean(project&&config&&selectedSkill&&…)(L94) 蕴含三者 */
    if (!config || !selectedSkill || !canSaveDraft) return
    const name = draft.draftName.trim()
    if (!name) { setMessage("Skill 名称不能为空"); return }
    if (!draft.isLinkedSkill && !draft.draftContent.trim()) { setMessage("规则正文不能为空"); return }
    const patch: Partial<Pick<UserSkill, "name" | "description" | "kind" | "stages" | "modes" | "content" | "priority" | "tags" | "categoryId">> = {
      name,
      description: draft.draftDescription.trim(),
      kind: draft.draftKind,
      stages: draft.draftStages,
      modes: draft.draftModes,
      priority: draft.draftPriority,
      tags: draft.draftTags,
      categoryId: draft.draftCategoryId,
    }
    if (!draft.isLinkedSkill) patch.content = draft.draftContent.trim()
    await persist(updateWritingSkill(config, selectedSkill.id, patch))
  }

  async function handleToggleEnabled(enabled: boolean) {
    if (!config || !selectedSkill || !project || saving) return
    if (draftDirty && !(await confirmDiscardSkillLibraryDraft())) return
    if (draftDirty) setDraftDirty(false)
    await persist(setWritingSkillEnabled(config, selectedSkill.id, enabled), selectedSkill.id)
  }

  async function handleDeleteSkill() {
    /* v8 ignore next -- 台账 writing-skill-library-view.tsx L211：handleDeleteSkill —— 按钮 disabled={!project||saving}；!config/!selectedSkill 侧由渲染前提排除 */
    if (!config || !selectedSkill || !project || saving) return
    if (draftDirty && !(await confirmDiscardSkillLibraryDraft())) return
    if (draftDirty) setDraftDirty(false)
    const confirmed = await requestConfirm(`确定删除「${selectedSkill.name}」吗？删除后无法恢复。`)
    if (!confirmed) return
    const next = deleteWritingSkill(config, selectedSkill.id)
    await persist(next, next.selectedSkillId)
  }

  async function handleExportSkill() {
    /* v8 ignore next -- 台账 writing-skill-library-view.tsx L221：handleExportSkill —— 导出按钮在无项目时不渲染（探针实测 testid 缺失），!selectedSkill 由渲染前提排除 */
    if (!selectedSkill) return
    try {
      const jsonStr = exportSkillToJson(selectedSkill)
      const filePath = await pickSave({
        defaultPath: `${selectedSkill.name}.json`,
        filters: [{ name: "JSON 文件", extensions: ["json"] }],
      })
      if (!filePath) return
      await writeFileAtomic(filePath, jsonStr)
      setMessage("导出成功")
    } catch (err) {
      logger.warn("WritingSkillLibrary", "Failed to export writing skill JSON", {
        skillId: selectedSkill.id,
        error: toErrorMessage(err),
      })
      setMessage("导出 Skill 失败")
    }
  }

  async function handleReloadLinkedContent() {
    /* v8 ignore next -- 台账 writing-skill-library-view.tsx L242：handleReloadLinkedContent —— 重载按钮仅在 linked 技能下渲染（探针实测缺失） */
    if (!selectedSkill || selectedSkill.source !== "linked" || !config) return
    try {
      const content = await loadLinkedSkillContent(selectedSkill)
      const updatedSkill = { ...selectedSkill, content }
      setConfig({ ...config, skills: config.skills.map((s) => (s.id === selectedSkill.id ? updatedSkill : s)) })
      draft.setDraftContent(content)
      setMessage("已重新读取内容")
    } catch (err) {
      logger.warn("WritingSkillLibrary", "Failed to reload linked skill content", {
        skillId: selectedSkill.id,
        error: toErrorMessage(err),
      })
      setMessage("读取内容失败")
    }
  }

  return {
    ...bundleActions,
    handleCloneAsEditable,
    handleSaveSkill,
    handleToggleEnabled,
    handleDeleteSkill,
    handleExportSkill,
    handleReloadLinkedContent,
  }
}

const EMPTY_USER_SKILL_CONFIG: UserSkillConfig = {
  version: 1,
  selectedSkillId: null,
  disabledSkillIds: [],
  skills: [],
  categories: [],
}

/** 安全生成 SKILL.md 实时预览文本。 */
function buildSafeSkillMdPreview(
  mdPanelOpen: boolean,
  selectedSkill: UserSkill | null,
  draftContent: string,
  t: TFunction,
): { markdown: string; error: string } {
  if (!mdPanelOpen || !selectedSkill) return { markdown: "", error: "" }
  try {
    return { markdown: buildSkillMdText(selectedSkill, draftContent), error: "" }
  } catch (err) {
    logger.warn("WritingSkillLibrary", "Failed to build SKILL.md preview", {
      skillId: selectedSkill.id,
      error: toErrorMessage(err),
    })
    return { markdown: "", error: t("skillLibrary.exportSkillMdFailed") }
  }
}

/** 构造写作技能配置持久化回调。 */
function createWritingSkillPersist(deps: {
  project: WikiState["project"]
  selectedSkillId: string | null
  setSaving: Dispatch<SetStateAction<boolean>>
  setConfig: Dispatch<SetStateAction<UserSkillConfig | null>>
  setSelectedSkillId: (id: string | null) => void
  setDraftDirty: (dirty: boolean) => void
  setMessage: Dispatch<SetStateAction<string>>
  bumpDataVersion: () => void
}) {
  return async function persist(nextConfig: UserSkillConfig, nextSelectedSkillId = deps.selectedSkillId) {
    /* v8 ignore next -- 台账 writing-skill-library-view.tsx L141：persist 的 !project —— 调用方要么先查 project（toggle/delete 守卫含 !project），要么触发按钮在无项目时不渲染 */
    if (!deps.project) {
      deps.setMessage("请先打开项目")
      return
    }
    deps.setSaving(true)
    try {
      await saveUserSkillConfig(deps.project.path, nextConfig)
      deps.setConfig(nextConfig)
      deps.setSelectedSkillId(nextSelectedSkillId)
      deps.setDraftDirty(false)
      deps.setMessage("已保存")
      deps.bumpDataVersion()
    } catch (err) {
      logger.warn("WritingSkillLibrary", "Failed to save writing skill config", {
        error: toErrorMessage(err),
      })
      deps.setMessage("写作技能保存失败")
    } finally {
      deps.setSaving(false)
    }
  }
}

export function WritingSkillLibraryView() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const selectedSkillId = useWikiStore((s) => s.selectedWritingSkillLibrarySkillId)
  const setSelectedSkillId = useWikiStore((s) => s.setSelectedWritingSkillLibrarySkillId)
  const draftDirty = useWikiStore((s) => s.writingSkillLibraryDraftDirty)
  const setDraftDirty = useWikiStore((s) => s.setWritingSkillLibraryDraftDirty)
  const { config, setConfig, loadError } = useWritingSkillConfig()
  const [bundlePath, setBundlePath] = useState<string | null>(null)
  const [bundleDialogOpen, setBundleDialogOpen] = useState(false)
  const [bundleRefreshToken, setBundleRefreshToken] = useState(0)
  const [message, setMessage] = useState("")
  const [saving, setSaving] = useState(false)
  const [mdPanelOpen, setMdPanelOpen] = useState(false)
  const [pasteMarkdown, setPasteMarkdown] = useState("")
  const bundleDestRoot = useUserAssetDestRoot()

  const selectedSkill = useMemo(
    () => config?.skills.find((skill) => skill.id === selectedSkillId) ?? config?.skills[0] ?? null,
    [config, selectedSkillId],
  )
  const draft = useWritingSkillDraft(selectedSkill, setDraftDirty, setMessage)
  const enabledSkillIds = new Set(resolveEnabledWritingSkills(config ?? EMPTY_USER_SKILL_CONFIG).map((skill) => skill.id))
  const selectedEnabled = selectedSkill ? enabledSkillIds.has(selectedSkill.id) : false
  const canSaveDraft = Boolean(project && config && selectedSkill && draft.draftChanged && !saving)
  const persist = createWritingSkillPersist({
    project, selectedSkillId, setSaving, setConfig, setSelectedSkillId, setDraftDirty, setMessage, bumpDataVersion,
  })
  const mdPreview = useMemo(
    () => buildSafeSkillMdPreview(mdPanelOpen, selectedSkill, draft.draftContent, t),
    [mdPanelOpen, selectedSkill, draft.draftContent, t],
  )
  const mdActions = createSkillMdActions({
    config, project, selectedSkill, draftContent: draft.draftContent, draftCategoryId: draft.draftCategoryId,
    draftDirty, saving, pasteMarkdown, t, setDraftDirty, setPasteMarkdown, setMessage, persist,
  })
  const crud = createWritingSkillCrudActions({
    project, config, selectedSkill, selectedSkillId, draft, draftDirty, canSaveDraft, saving, bundleDestRoot,
    setConfig, setDraftDirty, setMessage, setBundlePath, setBundleDialogOpen, setBundleRefreshToken, persist,
  })

  return (
    <div data-testid="writing-skill-library-view" className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-b px-5 py-4">
        <h1 className="text-lg font-semibold">{t("skillLibrary.writingSkill")}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("skillLibrary.writingEditHint")}</p>
        {!project ? <p className="mt-1 text-sm text-destructive">请先打开项目</p> : null}
      </div>
      <div
        role="region"
        aria-label={t("skillLibrary.writingSkill")}
        data-testid="writing-skill-library-main"
        className="subtle-scroll min-h-0 flex-1 overflow-y-auto p-5"
      >
        {loadError ? (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">{loadError}</div>
        ) : !selectedSkill ? (
          <WritingSkillEmptyState
            canImport={Boolean(config && project)} saving={saving} emptyHint={WRITING_SKILL_LABELS.emptySkillsHint} t={t}
            onImportMdFile={() => void mdActions.handleImportSkillMdFile()}
            onToggleMdPanel={() => setMdPanelOpen((v) => !v)}
          />
        ) : (
          <WritingSkillEditorForm
            config={config} selectedSkill={selectedSkill} selectedEnabled={selectedEnabled} draft={draft}
            draftDirty={draftDirty} canSaveDraft={canSaveDraft} mdPanelOpen={mdPanelOpen}
            hasProject={Boolean(project)} saving={saving} message={message} labels={WRITING_SKILL_LABELS} t={t}
            onToggleEnabled={(enabled) => void crud.handleToggleEnabled(enabled)}
            onExportSkill={() => void crud.handleExportSkill()}
            onExportSkillMd={() => void mdActions.handleExportSkillMd()}
            onCopySkillMd={() => void mdActions.handleCopySkillMd()}
            onToggleMdPanel={() => setMdPanelOpen((v) => !v)}
            onImportSkillMdFile={() => void mdActions.handleImportSkillMdFile()}
            onCloneAsEditable={() => void crud.handleCloneAsEditable()}
            onDeleteSkill={() => void crud.handleDeleteSkill()}
            onReloadLinkedContent={() => void crud.handleReloadLinkedContent()}
            onSaveSkill={() => void crud.handleSaveSkill()}
          />
        )}
      </div>
      <WritingSkillMdPanel
        open={mdPanelOpen} hasSelectedSkill={Boolean(selectedSkill)} previewMarkdown={mdPreview.markdown}
        previewError={mdPreview.error} pasteMarkdown={pasteMarkdown} canImport={Boolean(config && project)} saving={saving}
        onPasteMarkdownChange={setPasteMarkdown}
        onCopyMarkdown={() => void mdActions.handleCopySkillMd()}
        onExportMarkdown={() => void mdActions.handleExportSkillMd()}
        onImportMarkdownFile={() => void mdActions.handleImportSkillMdFile()}
        onImportMarkdownPaste={() => void mdActions.handleImportSkillMdPaste()}
        onClose={() => setMdPanelOpen(false)}
      />
      {config && project ? (
        <WritingSkillPackSection
          config={config} categoryId={draft.draftCategoryId || config.categories[0]?.id || ""}
          bundleDestRoot={bundleDestRoot} projectPath={project.path} bundleRefreshToken={bundleRefreshToken}
          labels={WRITING_SKILL_LABELS} t={t}
          onOpenBundleImport={() => void crud.handleOpenBundleImport()}
          onExportSkillBundle={() => void crud.handleExportSkillBundle(project, config)}
          onPackImported={(result) => void crud.handlePackImported(result)}
        />
      ) : null}
      <SkillBundleImportDialog
        open={bundleDialogOpen} bundlePath={bundlePath} destRoot={bundleDestRoot}
        onClose={() => setBundleDialogOpen(false)}
        onImported={(res) => void crud.handleBundleImported(res)}
      />
    </div>
  )
}
