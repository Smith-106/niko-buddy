import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Sparkles } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { createBlankProjectDeAiSkill, deleteProjectDeAiSkill, getAllDeAiSkills, isDeAiSkillConfigCorruptError, loadDeAiSkillConfig, recreateDeAiSkillConfig, resetBuiltInDeAiSkill, restoreDeAiSkillConfigFromBackup, saveDeAiSkillConfig, setDeAiSkillEnabled, setDefaultDeAiSkill, updateDeAiSkill, deAiSkillToUserSkill } from "@/lib/novel/de-ai"
import { SKILL_KIND_LABELS, SKILL_MODE_LABELS, SKILL_STAGE_LABELS } from "@/lib/novel/skills"
import type { DeAiSkill, DeAiSkillConfig } from "@/lib/novel/de-ai"
import { confirmDiscardSkillLibraryDraft, useWikiStore } from "@/stores/wiki-store"
import { requestConfirm } from "@/lib/confirm-dialog"
import { logger, toErrorMessage } from "@/lib/utils"

function sourceLabel(skill: DeAiSkill): string {
  if (skill.source === "built-in") return "内置"
  if (skill.source === "legacy") return "旧版"
  return "项目"
}

function resolveInitialSkillId(config: DeAiSkillConfig, requested: string | null): string {
  const allSkills = getAllDeAiSkills(config)
  if (requested && allSkills.some((skill) => skill.id === requested)) return requested
  return config.defaultSkillId || allSkills[0]?.id || ""
}

function normalizeDraftText(value: string): string {
  return value.trim()
}

function hasSkillDraftChanged(skill: DeAiSkill, name: string, description: string, content: string): boolean {
  return normalizeDraftText(name) !== normalizeDraftText(skill.name)
    || normalizeDraftText(description) !== normalizeDraftText(skill.description)
    || normalizeDraftText(content) !== normalizeDraftText(skill.content)
}

const skillLibraryLoadPromises = new Map<string, Promise<DeAiSkillConfig>>()

function loadSharedDeAiSkillConfig(projectPath: string | null | undefined, dataVersion: number) {
  const key = `${projectPath ?? ""}:${dataVersion}`
  const existing = skillLibraryLoadPromises.get(key)
  if (existing) return existing
  const promise = loadDeAiSkillConfig(projectPath).finally(() => {
    skillLibraryLoadPromises.delete(key)
  })
  skillLibraryLoadPromises.set(key, promise)
  return promise
}

function useSkillLibraryConfig(
  projectPath: string | null | undefined,
  dataVersion: number,
  selectedSkillId: string | null,
  setSelectedSkillId: (id: string | null) => void,
) {
  const [config, setConfig] = useState<DeAiSkillConfig | null>(null)
  const [loadError, setLoadError] = useState("")
  const selectedSkillIdRef = useRef(selectedSkillId)
  selectedSkillIdRef.current = selectedSkillId

  useEffect(() => {
    let cancelled = false
    setConfig(null)
    setLoadError("")
    loadSharedDeAiSkillConfig(projectPath, dataVersion)
      .then((loaded) => {
        if (cancelled) return
        setConfig(loaded)
        setSelectedSkillId(resolveInitialSkillId(loaded, selectedSkillIdRef.current))
      })
      .catch((error) => {
        logger.warn("SkillLibraryView", "loadSharedDeAiSkillConfig failed", { error: toErrorMessage(error) }); if (cancelled) return
        setConfig(null)
        setLoadError(isDeAiSkillConfigCorruptError(error) ? "技能库配置文件损坏" : "技能库加载失败")
      })
    return () => {
      cancelled = true
    }
  }, [dataVersion, projectPath, setSelectedSkillId])

  return { config, setConfig, loadError, setLoadError }
}

export function SkillLibrarySidebarPanel() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const selectedSkillId = useWikiStore((s) => s.selectedSkillLibrarySkillId)
  const setSelectedSkillId = useWikiStore((s) => s.setSelectedSkillLibrarySkillId)
  const draftDirty = useWikiStore((s) => s.skillLibraryDraftDirty)
  const setDraftDirty = useWikiStore((s) => s.setSkillLibraryDraftDirty)

  const { config, setConfig, loadError } = useSkillLibraryConfig(
    project?.path,
    dataVersion,
    selectedSkillId,
    setSelectedSkillId,
  )
  const [message, setMessage] = useState("")
  const [saving, setSaving] = useState(false)

  const allSkills = useMemo(() => config ? getAllDeAiSkills(config) : [], [config])
  const disabledSkillIds = new Set(config?.disabledSkillIds ?? [])

  async function persist(nextConfig: DeAiSkillConfig, nextSelectedSkillId: string) {
    /* v8 ignore next -- 台账 skill-library-view.tsx L97：persist#1 !project —— 两个调用方已先查 project（第二道防线） */
    if (!project) {
      setMessage("请先打开项目")
      return
    }
    setSaving(true)
    try {
      await saveDeAiSkillConfig(project.path, nextConfig)
      bumpDataVersion()
      setConfig(nextConfig)
      setSelectedSkillId(nextSelectedSkillId)
      setMessage("已保存")
    } catch (err) {
      logger.warn("SkillLibraryView", "saveDeAiSkillConfig sidebar failed", { error: toErrorMessage(err) }); setMessage("技能库保存失败")
    } finally {
      setSaving(false)
    }
  }

  async function handleCreateSkill() {
    /* v8 ignore next -- 台账 skill-library-view.tsx L116：handleCreateSkill —— 与按钮 disabled={!config||!project||saving} 逐字等价 */
    if (!config || !project || saving) return
    if (draftDirty && !(await confirmDiscardSkillLibraryDraft())) return
    if (draftDirty) setDraftDirty(false)
    const now = Date.now()
    const next = createBlankProjectDeAiSkill(config, now)
    await persist(next, `project:${now}`)
  }

  async function handleToggleSkill(skill: DeAiSkill, enabled: boolean) {
    if (!config || !project || saving) return
    if (draftDirty && !(await confirmDiscardSkillLibraryDraft())) return
    if (draftDirty) setDraftDirty(false)
    const next = setDeAiSkillEnabled(config, skill.id, enabled)
    await persist(next, selectedSkillId ?? next.defaultSkillId)
  }

  return (
    <div data-testid="skill-library-sidebar" className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-b px-3 py-2">
        <h2 className="text-sm font-semibold">技能库</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">{t("skillLibrary.manageHint")}</p>
      </div>

      <div className="flex shrink-0 items-center justify-between border-b px-3 py-2">
        <div className="text-sm font-medium">{t("skillLibrary.deaiSkill")}</div>
        <button
          type="button"
          onClick={() => void handleCreateSkill()}
          className="rounded-md border px-2 py-1 text-xs hover:bg-accent disabled:opacity-50"
          disabled={!config || !project || saving}
        >
          新建技能
        </button>
      </div>

      {loadError || message ? (
        <div className="border-b px-3 py-2 text-xs text-muted-foreground">{loadError || message}</div>
      ) : null}

      <div data-testid="skill-list" className="min-h-0 flex-1 overflow-y-auto p-2">
        {allSkills.map((skill) => {
          const active = skill.id === selectedSkillId
          const enabled = !disabledSkillIds.has(skill.id)
          return (
            <div
              key={skill.id}
              data-skill-id={skill.id}
              className={`mb-2 w-full rounded-md border px-3 py-2 text-left transition-colors hover:bg-accent ${
                active ? "border-primary bg-accent/60" : "border-border"
              }`}
            >
              <button type="button"
                onClick={() => setSelectedSkillId(skill.id)}
                className="w-full min-w-0 cursor-pointer text-left"
              >
                <span className="block truncate text-sm font-medium text-foreground">{skill.name}</span>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                    {sourceLabel(skill)}
                  </span>
                  {config?.defaultSkillId === skill.id ? (
                    <span className="rounded bg-primary px-1.5 py-0.5 text-xs text-primary-foreground">{t("skillLibrary.default")}</span>
                  ) : null}
                </div>
                <div className="mt-1 truncate text-xs text-muted-foreground">{skill.description}</div>
              </button>
              <label className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(event) => void handleToggleSkill(skill, event.target.checked)}
                  className="h-3.5 w-3.5 accent-primary"
                  disabled={saving}
                />
                显示在调用入口
              </label>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function useSkillLibrarySaveShortcut(canSaveDraft: boolean, onSave: () => Promise<void>) {
  const saveRef = useRef(onSave)
  saveRef.current = onSave

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return
      if (
        document.querySelector(
          '[data-testid="app-lock-overlay"], [role="alertdialog"]:not([data-inline-alert="true"]), [role="dialog"][aria-modal="true"], [data-slot="dialog-content"]',
        )
      ) {
        return
      }
      event.preventDefault()
      if (canSaveDraft) {
        void saveRef.current()
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [canSaveDraft])
}

export function SkillLibraryView() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const selectedSkillId = useWikiStore((s) => s.selectedSkillLibrarySkillId)
  const setSelectedSkillId = useWikiStore((s) => s.setSelectedSkillLibrarySkillId)
  const draftDirty = useWikiStore((s) => s.skillLibraryDraftDirty)
  const setDraftDirty = useWikiStore((s) => s.setSkillLibraryDraftDirty)

  const { config, setConfig, loadError, setLoadError } = useSkillLibraryConfig(
    project?.path,
    dataVersion,
    selectedSkillId,
    setSelectedSkillId,
  )
  const [draftName, setDraftName] = useState("")
  const [draftDescription, setDraftDescription] = useState("")
  const [draftContent, setDraftContent] = useState("")
  const [message, setMessage] = useState("")
  const [saving, setSaving] = useState(false)

  const allSkills = useMemo(() => config ? getAllDeAiSkills(config) : [], [config])
  const selectedSkill = allSkills.find((skill) => skill.id === selectedSkillId) ?? allSkills[0] ?? null
  const selectedIsEditable = Boolean(project && selectedSkill)
  const selectedIsBuiltIn = selectedSkill?.id.startsWith("built-in:") ?? false
  const selectedGenericSkill = selectedSkill ? deAiSkillToUserSkill(selectedSkill) : null
  const selectedHasBuiltInOverride = selectedIsBuiltIn
    && Boolean(config?.builtInSkillOverrides.some((skill) => skill.id === selectedSkill?.id))
  const selectedEnabled = Boolean(
    config && selectedSkill && !config.disabledSkillIds.includes(selectedSkill.id),
  )
  const draftChanged = Boolean(
    selectedSkill && hasSkillDraftChanged(selectedSkill, draftName, draftDescription, draftContent),
  )
  const canSaveDraft = Boolean(project) && selectedIsEditable && draftChanged && !saving

  useEffect(() => {
    if (!draftDirty) return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", handleBeforeUnload)
    return () => window.removeEventListener("beforeunload", handleBeforeUnload)
  }, [draftDirty])

  const selectedSkillRef = useRef(selectedSkill)
  selectedSkillRef.current = selectedSkill
  const selectedSkillSyncKey = selectedSkill
    ? `${selectedSkill.id}\0${selectedSkill.name}\0${selectedSkill.description}\0${selectedSkill.content}`
    : ""

  useEffect(() => {
    const skill = selectedSkillRef.current
    if (!skill) {
      setDraftName("")
      setDraftDescription("")
      setDraftContent("")
      setDraftDirty(false)
      return
    }
    setDraftName(skill.name)
    setDraftDescription(skill.description)
    setDraftContent(skill.content)
    setMessage("")
    setDraftDirty(false)
  }, [selectedSkillSyncKey, setDraftDirty])

  function updateDraftDirty(name: string, description: string, content: string) {
    setDraftDirty(selectedSkill ? hasSkillDraftChanged(selectedSkill, name, description, content) : false)
  }

  async function persist(nextConfig: DeAiSkillConfig, nextSelectedSkillId = selectedSkillId ?? "") {
    /* v8 ignore next -- 台账 skill-library-view.tsx L267：persist#2 !project —— canSaveDraft=Boolean(project)&&… 传递蕴含 */
    if (!project) {
      setMessage("请先打开项目")
      return
    }
    setSaving(true)
    try {
      await saveDeAiSkillConfig(project.path, nextConfig)
      bumpDataVersion()
      setConfig(nextConfig)
      setDraftDirty(false)
      setSelectedSkillId(nextSelectedSkillId)
      setMessage("已保存")
    } catch (err) {
      logger.warn("SkillLibraryView", "saveDeAiSkillConfig view failed", { error: toErrorMessage(err) }); setMessage("技能库保存失败")
    } finally {
      setSaving(false)
    }
  }

  async function handleSaveSkill() {
    /* v8 ignore next -- 台账 skill-library-view.tsx L287：handleSaveSkill —— canSaveDraft 蕴含 project/selectedIsEditable */
    if (!config || !selectedSkill || !canSaveDraft) return
    const name = normalizeDraftText(draftName)
    const description = normalizeDraftText(draftDescription)
    const content = normalizeDraftText(draftContent)
    if (!name) {
      setMessage("技能名称不能为空")
      return
    }
    if (!content) {
      setMessage("技能规则不能为空")
      return
    }
    await persist(updateDeAiSkill(config, selectedSkill.id, {
      name,
      description,
      content,
    }))
  }

  function handleDiscardDraft() {
    /* v8 ignore next -- 台账 skill-library-view.tsx L307：handleDiscardDraft —— draftChanged=Boolean(selectedSkill&&…) 蕴含 selectedSkill */
    if (!selectedSkill || !draftChanged || saving) return
    setDraftName(selectedSkill.name)
    setDraftDescription(selectedSkill.description)
    setDraftContent(selectedSkill.content)
    setDraftDirty(false)
    setMessage("已放弃未保存修改")
  }

  async function handleSetDefault() {
    /* v8 ignore next -- 台账 skill-library-view.tsx L316：handleSetDefault —— disabled 表达式内直接解引用 config?./selectedSkill.id */
    if (!config || !selectedSkill) return
    if (draftDirty && !(await confirmDiscardSkillLibraryDraft())) return
    if (draftDirty) setDraftDirty(false)
    await persist(setDefaultDeAiSkill(config, selectedSkill.id))
  }

  async function handleDeleteSkill() {
    /* v8 ignore next -- 台账 skill-library-view.tsx L323：handleDeleteSkill —— 渲染在 selectedSkill 分支内 + disabled 闸门 */
    if (!config || !selectedSkill || selectedIsBuiltIn) return
    if (draftDirty && !(await confirmDiscardSkillLibraryDraft())) return
    if (draftDirty) setDraftDirty(false)
    const confirmed = await requestConfirm(`确定删除「${selectedSkill.name}」吗？`)
    if (!confirmed) return
    const next = deleteProjectDeAiSkill(config, selectedSkill.id)
    const nextSelected = next.defaultSkillId || getAllDeAiSkills(next)[0]?.id || ""
    await persist(next, nextSelected)
  }

  async function handleResetBuiltInSkill() {
    /* v8 ignore next -- 台账 skill-library-view.tsx L334：handleResetBuiltInSkill —— 同上 */
    if (!config || !selectedSkill || !selectedIsBuiltIn || !selectedHasBuiltInOverride) return
    if (draftDirty && !(await confirmDiscardSkillLibraryDraft())) return
    if (draftDirty) setDraftDirty(false)
    const confirmed = await requestConfirm(`确定将「${selectedSkill.name}」恢复为内置默认内容吗？当前项目对此技能的修改会被清除。`)
    if (!confirmed) return
    await persist(resetBuiltInDeAiSkill(config, selectedSkill.id), selectedSkill.id)
  }

  async function handleRestoreBackup() {
    /* v8 ignore next -- 台账 skill-library-view.tsx L343：handleRestoreBackup —— 与 disabled={!project||saving} 逐字等价 */
    if (!project || saving) return
    setSaving(true)
    try {
      const restored = await restoreDeAiSkillConfigFromBackup(project.path)
      setConfig(restored)
      setLoadError("")
      setDraftDirty(false)
      setSelectedSkillId(resolveInitialSkillId(restored, selectedSkillId))
      setMessage("已从备份恢复")
      bumpDataVersion()
    } catch (err) {
      logger.warn("SkillLibraryView", "restoreDeAiSkillConfigFromBackup failed", { error: toErrorMessage(err) }); setMessage("备份恢复失败")
    } finally {
      setSaving(false)
    }
  }

  async function handleRecreateConfig() {
    /* v8 ignore next -- 台账 skill-library-view.tsx L361：handleRecreateConfig —— 与 disabled={!project||saving} 逐字等价 */
    if (!project || saving) return
    const confirmed = await requestConfirm("确定重新创建技能库配置吗？这会用默认内置 Skill 覆盖当前损坏的配置文件。")
    if (!confirmed) return
    setSaving(true)
    try {
      const recreated = await recreateDeAiSkillConfig(project.path)
      setConfig(recreated)
      setLoadError("")
      setDraftDirty(false)
      setSelectedSkillId(resolveInitialSkillId(recreated, selectedSkillId))
      setMessage("已重新创建技能库配置")
      bumpDataVersion()
    } catch (err) {
      logger.warn("SkillLibraryView", "recreateDeAiSkillConfig failed", { error: toErrorMessage(err) }); setMessage("重新创建技能库配置失败")
    } finally {
      setSaving(false)
    }
  }

  useSkillLibrarySaveShortcut(canSaveDraft, handleSaveSkill)

  return (
    <div data-testid="skill-library-view" className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-b px-5 py-4">
        <h1 className="text-lg font-semibold">技能库</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("skillLibrary.editHint")}</p>
        {!project ? <p className="mt-1 text-sm text-destructive">请先打开项目</p> : null}
      </div>

      <div role="region" aria-label={t("skillLibrary.deaiSkill")} className="subtle-scroll flex min-h-0 flex-1 flex-col overflow-y-auto p-5">
        {loadError ? (
          <div className="w-full min-w-0 rounded-lg border border-destructive/30 bg-destructive/5 p-4">
            <div className="text-sm font-medium text-foreground">{loadError}</div>
            <p className="mt-2 text-sm text-muted-foreground">
              当前项目的技能库配置无法读取。你可以先尝试从备份恢复；如果没有可用备份，再重新创建默认配置。
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                data-testid="skill-restore-backup-button"
                type="button"
                onClick={() => void handleRestoreBackup()}
                disabled={!project || saving}
                className="rounded-md border px-3 py-1.5 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
              >
                使用备份恢复
              </button>
              <button
                data-testid="skill-recreate-config-button"
                type="button"
                onClick={() => void handleRecreateConfig()}
                disabled={!project || saving}
                className="rounded-md border border-destructive/50 bg-background px-3 py-1.5 text-sm font-medium text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
              >
                重新创建配置
              </button>
              {message ? <span className="text-sm text-muted-foreground">{message}</span> : null}
            </div>
          </div>
        ) : !selectedSkill ? (
          <EditorialEmptyState
            className="flex-1"
            icon={<Sparkles className="h-5 w-5" />}
            title={t("skillLibrary.noSkills")}
            description={t("skillLibrary.manageHint")}
          />
        ) : (
          <div className="flex w-full min-w-0 flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm text-muted-foreground">{sourceLabel(selectedSkill)}技能</div>
                <div className="flex min-w-0 items-center gap-2">
                  <h2 className="truncate text-xl font-semibold">{selectedSkill.name}</h2>
                </div>
                {selectedGenericSkill ? (
                  <div className="mt-2 flex flex-wrap gap-1.5 text-xs text-muted-foreground">
                    <span className="inline-flex flex-wrap items-center gap-1 rounded bg-muted px-2 py-0.5">
                      类型：
                      {selectedGenericSkill.kind.map((kind) => (
                        <span
                          key={kind}
                          className="inline-flex items-center gap-1 rounded-full border bg-background px-2 py-0.5"
                        >
                          {SKILL_KIND_LABELS[kind]}
                        </span>
                      ))}
                    </span>
                    <span className="inline-flex flex-wrap items-center gap-1 rounded bg-muted px-2 py-0.5">
                      阶段：
                      {selectedGenericSkill.stages.map((stage) => (
                        <span
                          key={stage}
                          className="inline-flex items-center gap-1 rounded-full border bg-background px-2 py-0.5"
                        >
                          {SKILL_STAGE_LABELS[stage]}
                        </span>
                      ))}
                    </span>
                    <span className="inline-flex flex-wrap items-center gap-1 rounded bg-muted px-2 py-0.5">
                      模式：
                      {selectedGenericSkill.modes.map((mode) => (
                        <span
                          key={mode}
                          className="inline-flex items-center gap-1 rounded-full border bg-background px-2 py-0.5"
                        >
                          {SKILL_MODE_LABELS[mode]}
                        </span>
                      ))}
                    </span>
                  </div>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  data-testid="skill-default-button"
                  type="button"
                  onClick={() => void handleSetDefault()}
                  className="rounded-md border px-3 py-1.5 text-sm hover:bg-accent"
                  disabled={!project || saving || !selectedEnabled || config?.defaultSkillId === selectedSkill.id}
                >
                  设为默认
                </button>
                {selectedIsBuiltIn ? (
                  <button
                    data-testid="skill-reset-default-button"
                    type="button"
                    onClick={() => void handleResetBuiltInSkill()}
                    className="rounded-md border px-3 py-1.5 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
                    disabled={!project || saving || !selectedHasBuiltInOverride}
                  >
                    恢复默认
                  </button>
                ) : null}
                {!selectedIsBuiltIn ? (
                  <button
                    data-testid="skill-delete-button"
                    type="button"
                    onClick={() => void handleDeleteSkill()}
                    className="rounded-md border px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10"
                    disabled={!project || saving}
                  >
                    删除
                  </button>
                ) : null}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">{t("skillLibrary.skillName")}</span>
                <input
                  data-testid="skill-name-input"
                  value={draftName}
                  onChange={(event) => {
                    const nextName = event.target.value
                    setDraftName(nextName)
                    updateDraftDirty(nextName, draftDescription, draftContent)
                  }}
                  disabled={!selectedIsEditable}
                  className="rounded-md border bg-background px-3 py-2 outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-70"
                />
              </label>

              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">{t("skillLibrary.description")}</span>
                <input
                  data-testid="skill-description-input"
                  value={draftDescription}
                  onChange={(event) => {
                    const nextDescription = event.target.value
                    setDraftDescription(nextDescription)
                    updateDraftDirty(draftName, nextDescription, draftContent)
                  }}
                  disabled={!selectedIsEditable}
                  className="rounded-md border bg-background px-3 py-2 outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-70"
                />
              </label>
            </div>

            <label className="grid min-h-0 gap-1.5 text-sm">
              <span className="font-medium">{t("skillLibrary.ruleBody")}</span>
              <textarea
                data-testid="skill-content-input"
                value={draftContent}
                onChange={(event) => {
                  const nextContent = event.target.value
                  setDraftContent(nextContent)
                  updateDraftDirty(draftName, draftDescription, nextContent)
                }}
                disabled={!selectedIsEditable}
                className="min-h-[520px] rounded-md border bg-background px-3 py-2 font-mono text-xs leading-5 outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-70"
              />
            </label>

            <div className="flex items-center gap-3">
              <button
                data-testid="skill-save-button"
                type="button"
                onClick={() => void handleSaveSkill()}
                disabled={!canSaveDraft}
                className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:cursor-not-allowed disabled:opacity-60"
              >
                {saving ? "保存中..." : "保存"}
              </button>
              <button
                data-testid="skill-discard-button"
                type="button"
                onClick={handleDiscardDraft}
                disabled={!draftChanged || saving}
                className="rounded-md border px-4 py-2 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
              >
                放弃修改
              </button>
              {message ? (
                <span className="text-sm text-muted-foreground">{message}</span>
              ) : draftDirty ? (
                <span className="text-sm text-warning-foreground">{t("skillLibrary.unsaved")}</span>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
