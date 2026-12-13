import { useEffect, useId, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import { PAGINATION_PAGE_SIZE } from "@/components/ui/pagination"
import { type ChatMessage } from "@/lib/llm-client"
import { streamChatManaged } from "@/lib/llm-stream"
import {
  bindCharacterAura,
  buildCharacterAuraContext,
  BUILT_IN_CHARACTER_AURAS,
  createCustomCharacterAuraSkill,
  deleteCustomCharacterAura,
  forkBuiltInCharacterAura,
  getCharacterAuraBindings,
  listBindableNovelCharacters,
  listCharacterAuras,
  unbindCharacterAura,
  updateCustomCharacterAura,
} from "@/lib/novel/character"
import { buildContextPack, contextPackToPrompt } from "@/lib/novel/context"
import { resolveNovelModel } from "@/lib/novel/tools"
import type { CharacterAura, CharacterAuraBinding, CharacterAuraGenerationProgress } from "@/lib/novel/character"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { SoulDocEditor } from "./soul-doc-editor"
import { refreshProjectState } from "@/lib/project-refresh"
import { requestConfirm } from "@/lib/confirm-dialog"
import {
  buildUpdatePayload,
  EMPTY_AURA_PREVIEW_MESSAGE,
  EMPTY_FORM,
  formFromAura,
  type AuraFormState,
} from "./character-aura-panels"
import {
  CharacterAuraBindingCard,
  CharacterAuraDetailSection,
  CharacterAuraPreviewSection,
  CharacterAuraSidebar,
  CharacterAuraTabBar,
  CharacterAuraWorkspaceGrid,
  type CharacterAuraViewLabels,
} from "./character-aura-sections"

const CHARACTER_AURA_LABELS: CharacterAuraViewLabels = {
  sidebarTitle: "角色灵魂",
  sidebarHint: "角色灵魂必须绑定到已有小说人物；建议先在大纲中写清人物小传、性格、动机和关系，再绑定灵魂。",
  builtInTab: "内置灵魂",
  customTab: "自定义灵魂",
  newCustomBtn: "新建角色灵魂",
  customCategoryFallback: "自定义灵魂",
  noCustomYet: "暂无自定义灵魂",
  bindHeading: "绑定小说人物",
  bindAriaFallback: "绑定小说人物",
  bindBtn: "绑定",
  aliasPrefix: "（别名：",
  aliasSuffix: "）",
  aliasJoiner: "、",
  safetyNotice: "创建自定义灵魂时，仅使用公开或已授权资料，避免输入隐私、敏感信息或未授权聊天记录。角色灵魂不是复活真人，也不能用于冒充、欺骗或替代真实人物。",
  previewBtn: "预览本次注入",
  customBadge: "自定义灵魂",
  builtInBadge: "内置灵魂",
  emptyCustomMainHint: "还没有自定义灵魂。点击左侧上方“新建角色灵魂”后，就可以生成并保存到当前小说项目。",
}

/** 构造角色灵魂的创建、更新、删除与克隆动作。 */
function createCharacterAuraCrudActions(params: {
  project: WikiState["project"]
  selected: CharacterAura | null
  form: AuraFormState
  blockWhileGenerating: (nextMessage?: string) => boolean
  runAction: (action: () => Promise<void>, fallbackMessage: string) => Promise<void>
  refresh: (targetPath: string) => Promise<void>
  updateSection: (nextSection: "builtIn" | "custom") => void
  updateSelectedId: (nextId: string) => void
  setForm: Dispatch<SetStateAction<AuraFormState>>
  setMode: Dispatch<SetStateAction<"create" | "edit">>
  setShowCustomEditor: Dispatch<SetStateAction<boolean>>
  setIsGeneratingCustomAura: Dispatch<SetStateAction<boolean>>
  setGenerationProgress: Dispatch<SetStateAction<CharacterAuraGenerationProgress | null>>
  setMessage: Dispatch<SetStateAction<string>>
}) {
  const {
    project,
    selected,
    form,
    blockWhileGenerating,
    runAction,
    refresh,
    updateSection,
    updateSelectedId,
    setForm,
    setMode,
    setShowCustomEditor,
    setIsGeneratingCustomAura,
    setGenerationProgress,
    setMessage,
  } = params

  async function handleCreate() {
    if (!project || !form.name.trim() || blockWhileGenerating()) return
    setIsGeneratingCustomAura(true)
    setGenerationProgress(null)
    setMessage("正在启动角色灵魂工作流，请稍候。")
    try {
      const created = await createCustomCharacterAuraSkill(project.path, {
        name: form.name.trim(),
        category: form.category.trim(),
        corpus: form.corpus.trim(),
        sourceUrls: form.sourceUrls.trim(),
        localDocumentPaths: form.localDocumentPaths.trim(),
        generationPrompt: form.generationPrompt.trim(),
        enableWebSearch: form.enableWebSearch,
      }, {
        onProgress: (progress) => {
          setGenerationProgress(progress)
          setMessage(`${progress.stage}（${progress.step}/${progress.total}）：${progress.detail}`)
        },
      })
      await refresh(project.path)
      updateSection("custom")
      setMode("edit")
      setShowCustomEditor(false)
      updateSelectedId(created.id)
      await refreshProjectState(project.path)
      setMessage("自定义灵魂已按 6 步工作流生成并保存到当前小说项目")
    } catch (error) {
      setMessage(error instanceof Error && error.message ? error.message : "自定义灵魂生成失败，请检查项目文件权限后重试")
    } finally {
      setIsGeneratingCustomAura(false)
      setGenerationProgress(null)
    }
  }

  async function handleUpdate() {
    /* v8 ignore next */
    if (!project || !selected || selected.builtIn || !form.name.trim() || blockWhileGenerating()) return
    await runAction(async () => {
      const updated = await updateCustomCharacterAura(project.path, selected.id, buildUpdatePayload(form))
      await refresh(project.path)
      updateSelectedId(updated.id)
      setShowCustomEditor(false)
      await refreshProjectState(project.path)
      setMessage("自定义灵魂已更新")
    }, "自定义灵魂更新失败，请检查项目文件权限后重试")
  }

  async function handleDelete(aura: CharacterAura | null) {
    /* v8 ignore next */
    if (!project || !aura || aura.builtIn || blockWhileGenerating()) return
    if (!(await requestConfirm(`删除「${aura.name}」这个自定义灵魂？删除后会同时移除相关绑定关系。`))) return
    await runAction(async () => {
      await deleteCustomCharacterAura(project.path, aura.id)
      setForm(EMPTY_FORM)
      setMode("create")
      setShowCustomEditor(false)
      await refresh(project.path)
      await refreshProjectState(project.path)
      setMessage("自定义灵魂已删除")
    }, "自定义灵魂删除失败，请检查项目文件权限后重试")
  }

  async function handleForkBuiltInAura(targetProjectPath: string, sourceAura: CharacterAura) {
    await runAction(async () => {
      const forked = await forkBuiltInCharacterAura(targetProjectPath, sourceAura)
      await refresh(targetProjectPath)
      updateSection("custom")
      updateSelectedId(forked.id)
      setForm(formFromAura(forked))
      setMode("edit")
      setShowCustomEditor(true)
      await refreshProjectState(targetProjectPath)
      setMessage(`已基于「${sourceAura.name}」零消耗克隆「${forked.name}」，现在可直接微调。`)
    }, "克隆内置灵魂失败，请检查项目写入权限后重试")
  }

  return { handleCreate, handleUpdate, handleDelete, handleForkBuiltInAura }
}

/** 构造人物绑定、解绑与流式注入预览动作。 */
function createCharacterAuraBindAndPreviewActions(params: {
  project: WikiState["project"]
  projectPathRef: RefObject<string | undefined>
  llmConfig: WikiState["llmConfig"]
  novelConfig: WikiState["novelConfig"]
  selected: CharacterAura | null
  characterName: string
  characterAliases: string
  auraPreviewTask: string
  bumpDataVersion: () => void
  blockWhileGenerating: (nextMessage?: string) => boolean
  runAction: (action: () => Promise<void>, fallbackMessage: string) => Promise<void>
  refresh: (targetPath: string) => Promise<void>
  setCharacterAliases: Dispatch<SetStateAction<string>>
  setAuraPreview: Dispatch<SetStateAction<string>>
  setAuraPreviewLoading: Dispatch<SetStateAction<boolean>>
  setMessage: Dispatch<SetStateAction<string>>
}) {
  const {
    project,
    projectPathRef,
    llmConfig,
    novelConfig,
    selected,
    characterName,
    characterAliases,
    auraPreviewTask,
    bumpDataVersion,
    blockWhileGenerating,
    runAction,
    refresh,
    setCharacterAliases,
    setAuraPreview,
    setAuraPreviewLoading,
    setMessage,
  } = params

  async function handleBind() {
    /* v8 ignore next */
    if (!project || !selected || !characterName.trim() || blockWhileGenerating("角色灵魂生成完成后再绑定人物，避免把半成品绑定进剧情。")) return
    await runAction(async () => {
      const aliases = characterAliases.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean)
      await bindCharacterAura(project.path, {
        characterName: characterName.trim(),
        auraId: selected.id,
        aliases: aliases.length > 0 ? aliases : undefined,
      })
      await refresh(project.path)
      bumpDataVersion()
      setMessage(`已将「${selected.name}」绑定到人物「${characterName.trim()}」`)
      setCharacterAliases("")
    }, "绑定失败，请稍后重试")
  }

  async function handleUnbind(targetCharacterName: string) {
    if (!project || !selected || blockWhileGenerating()) return
    await runAction(async () => {
      await unbindCharacterAura(project.path, targetCharacterName, selected.id)
      await refresh(project.path)
      bumpDataVersion()
      setMessage(`已取消“${targetCharacterName}”与“${selected.name}”的绑定`)
    }, "取消绑定失败，请稍后重试")
  }

  async function handlePreviewAuraContext() {
    /* v8 ignore next */
    if (!project || !auraPreviewTask.trim()) return
    const requestPath = project.path
    setAuraPreviewLoading(true)
    setAuraPreview("")
    await runAction(async () => {
      const characterAuraPreview = await buildCharacterAuraContext(
        project.path,
        auraPreviewTask,
        selected ? { fallbackAuraId: selected.id } : undefined,
      )
      if (!characterAuraPreview.trim()) {
        setAuraPreview(EMPTY_AURA_PREVIEW_MESSAGE)
        return
      }
      const contextPack = await buildContextPack(project.path, auraPreviewTask)
      const contextPrompt = contextPackToPrompt(
        { ...contextPack, characterAuras: characterAuraPreview },
        novelConfig.contextTokenBudget > 0 ? novelConfig.contextTokenBudget : undefined,
        { hardInjectEnabled: novelConfig.hardInjectEnabled },
      )
      const messages: ChatMessage[] = [
        {
          role: "system",
          content: "你是小说写作预览助手。请严格根据给定的小说上下文和角色灵魂，只输出一小段用于测试效果的中文小说正文，不要解释，不要分点，不要加标题，不要输出分析说明。",
        },
        {
          role: "user",
          content: [contextPrompt, "", "## 本次预览任务", auraPreviewTask, "", "请直接生成一小段正文预览，重点体现当前角色灵魂已经如何影响这段写作。"].join("\n"),
        },
      ]
      let preview = ""
      let streamError: Error | null = null
      await streamChatManaged(
        resolveNovelModel(llmConfig, novelConfig, "writing"),
        messages,
        {
          onToken: (token) => { preview += token },
          onDone: () => undefined,
          onError: (error) => { streamError = error },
        },
        AbortSignal.timeout(120000),
        { temperature: 0.7 },
        { source: "CharacterAuraView" },
      )
      if (streamError) throw streamError
      if (projectPathRef.current !== requestPath) return
      setAuraPreview(preview.trim() ? preview.trim() : EMPTY_AURA_PREVIEW_MESSAGE)
    }, "灵魂注入预览失败，请稍后重试")
    setAuraPreviewLoading(false)
  }

  return { handleBind, handleUnbind, handlePreviewAuraContext }
}

/** 拉取并应用项目角色灵魂、可绑定角色与绑定关系。 */
async function refreshCharacterAuraState(
  targetPath: string,
  deps: {
    projectPathRef: RefObject<string | undefined>
    hideSidebar: boolean
    storedSelectedSoulId: string | null
    effectiveSection: "builtIn" | "custom"
    setAuras: Dispatch<SetStateAction<CharacterAura[]>>
    setCharacterOptions: Dispatch<SetStateAction<string[]>>
    setBindings: Dispatch<SetStateAction<CharacterAuraBinding[]>>
    setCharacterName: Dispatch<SetStateAction<string>>
    setSelectedId: Dispatch<SetStateAction<string>>
    setStoredSelectedSoulId: (id: string) => void
  },
) {
  const [loaded, loadedCharacters, loadedBindings] = await Promise.all([
    listCharacterAuras(targetPath),
    listBindableNovelCharacters(targetPath),
    getCharacterAuraBindings(targetPath),
  ])
  if (deps.projectPathRef.current !== targetPath) return
  deps.setAuras(loaded)
  deps.setCharacterOptions(loadedCharacters)
  deps.setBindings(loadedBindings)
  deps.setCharacterName((current) => (current && loadedCharacters.includes(current) ? current : loadedCharacters[0] ?? ""))
  deps.setSelectedId((current) => {
    const currentSelectedId = deps.hideSidebar ? (deps.storedSelectedSoulId ?? "") : current
    if (currentSelectedId !== "new-custom-soul" && loaded.some((aura) => aura.id === currentSelectedId)) return currentSelectedId
    const fallback = deps.effectiveSection === "custom" ? loaded.find((aura) => !aura.builtIn)?.id : loaded.find((aura) => aura.builtIn)?.id
    const nextId = fallback ?? loaded[0]?.id ?? ""
    if (deps.hideSidebar) deps.setStoredSelectedSoulId(nextId)
    return nextId
  })
}

/** 构造生成角色灵魂期间的阻断提示文案。 */
function buildGeneratingBlockMessage(progress: CharacterAuraGenerationProgress | null, nextMessage?: string): string {
  const label = progress
    ? `当前正在执行「${progress.stage}」(${progress.step}/${progress.total})`
    : "当前正在生成角色灵魂"
  return nextMessage ?? `${label}，请等待完成后再切换或操作其他灵魂。`
}

/** 角色灵魂与项目灵魂管理主视图。 */
export function CharacterAuraView({ hideSidebar = false }: { hideSidebar?: boolean }) {
  const { t } = useTranslation()
  const fieldIdPrefix = useId()
  const project = useWikiStore((s) => s.project)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const storedSelectedSoulId = useWikiStore((s) => s.selectedSoulId)
  const setStoredSelectedSoulId = useWikiStore((s) => s.setSelectedSoulId)
  const storedSelectedSoulSection = useWikiStore((s) => s.selectedSoulSection)
  const setStoredSelectedSoulSection = useWikiStore((s) => s.setSelectedSoulSection)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const [section, setSection] = useState<"builtIn" | "custom">("builtIn")
  const [mode, setMode] = useState<"create" | "edit">("create")
  const [showCustomEditor, setShowCustomEditor] = useState(false)
  const [auras, setAuras] = useState<CharacterAura[]>(BUILT_IN_CHARACTER_AURAS)
  const [selectedId, setSelectedId] = useState(BUILT_IN_CHARACTER_AURAS[0]?.id ?? "")
  const [form, setForm] = useState<AuraFormState>(EMPTY_FORM)
  const [characterName, setCharacterName] = useState("")
  const [characterAliases, setCharacterAliases] = useState("")
  const [characterOptions, setCharacterOptions] = useState<string[]>([])
  const [bindings, setBindings] = useState<CharacterAuraBinding[]>([])
  const [auraPreviewTask, setAuraPreviewTask] = useState("")
  const [auraPreview, setAuraPreview] = useState("")
  const [auraPreviewLoading, setAuraPreviewLoading] = useState(false)
  const [isGeneratingCustomAura, setIsGeneratingCustomAura] = useState(false)
  const [generationProgress, setGenerationProgress] = useState<CharacterAuraGenerationProgress | null>(null)
  const [message, setMessage] = useState("")
  const [soulTab, setSoulTab] = useState<"project" | "character">("project")
  const [auraPage, setAuraPage] = useState(0)
  const effectiveSection = hideSidebar ? storedSelectedSoulSection : section
  const effectiveSelectedId = hideSidebar ? (storedSelectedSoulId ?? "") : selectedId
  const builtInAuras = useMemo(() => auras.filter((aura) => aura.builtIn), [auras])
  const customAuras = useMemo(() => auras.filter((aura) => !aura.builtIn), [auras])
  const visibleAuras = effectiveSection === "builtIn" ? builtInAuras : customAuras
  const auraPageCount = Math.max(1, Math.ceil(visibleAuras.length / PAGINATION_PAGE_SIZE))
  const visibleAuraPageItems = visibleAuras.slice(auraPage * PAGINATION_PAGE_SIZE, (auraPage + 1) * PAGINATION_PAGE_SIZE)
  useEffect(() => { setAuraPage(0) }, [effectiveSection])
  useEffect(() => { if (auraPage > auraPageCount - 1) setAuraPage(0) }, [auraPage, auraPageCount])
  const selected = useMemo(
    () => (effectiveSelectedId === "new-custom-soul" ? null : visibleAuras.find((aura) => aura.id === effectiveSelectedId) ?? visibleAuras[0] ?? null),
    [visibleAuras, effectiveSelectedId],
  )
  const selectedBindings = useMemo(() => bindings.filter((binding) => binding.auraId === selected?.id), [bindings, selected?.id])
  const updateSelectedId = (nextId: string) => (hideSidebar ? setStoredSelectedSoulId(nextId) : setSelectedId(nextId))
  const updateSection = (nextSection: "builtIn" | "custom") => (hideSidebar ? setStoredSelectedSoulSection(nextSection) : setSection(nextSection))
  const projectPath = project?.path
  const projectPathRef = useRef(projectPath)
  projectPathRef.current = projectPath
  const runAction = async (action: () => Promise<void>, fallbackMessage: string) => {
    try { await action() } catch (error) { setMessage(error instanceof Error && error.message ? error.message : fallbackMessage) }
  }
  const refresh = (targetPath: string) => refreshCharacterAuraState(targetPath, {
    projectPathRef, hideSidebar, storedSelectedSoulId, effectiveSection,
    setAuras, setCharacterOptions, setBindings, setCharacterName, setSelectedId, setStoredSelectedSoulId,
  })
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const runActionRef = useRef(runAction)
  runActionRef.current = runAction
  useEffect(() => {
    if (!projectPath) return
    void runActionRef.current(() => refreshRef.current(projectPath), "角色灵魂加载失败，请稍后重试")
  }, [projectPath])
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  useEffect(() => {
    const cur = selectedRef.current
    if (cur && !cur.builtIn && mode === "edit" && showCustomEditor) setForm(formFromAura(cur))
  }, [selected?.id, mode, showCustomEditor])
  useEffect(() => {
    if (!hideSidebar) return
    if (storedSelectedSoulSection === "custom" && storedSelectedSoulId === "new-custom-soul") {
      setMode("create"); setForm(EMPTY_FORM); setShowCustomEditor(true); return
    }
    setShowCustomEditor(false)
  }, [hideSidebar, storedSelectedSoulId, storedSelectedSoulSection])

  const blockWhileGenerating = (nextMessage?: string) => {
    if (!isGeneratingCustomAura) return false
    setMessage(buildGeneratingBlockMessage(generationProgress, nextMessage))
    return true
  }

  const crud = createCharacterAuraCrudActions({
    project, selected, form, blockWhileGenerating, runAction, refresh, updateSection, updateSelectedId,
    setForm, setMode, setShowCustomEditor, setIsGeneratingCustomAura, setGenerationProgress, setMessage,
  })
  const bindAndPreview = createCharacterAuraBindAndPreviewActions({
    project, projectPathRef, llmConfig, novelConfig, selected, characterName, characterAliases, auraPreviewTask,
    bumpDataVersion, blockWhileGenerating, runAction, refresh, setCharacterAliases, setAuraPreview, setAuraPreviewLoading, setMessage,
  })

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!hideSidebar && <CharacterAuraTabBar soulTab={soulTab} t={t} onSelectTab={setSoulTab} />}
      {soulTab === "project" && !hideSidebar ? (
        <SoulDocEditor />
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {!hideSidebar && (
            <CharacterAuraSidebar
              section={section} effectiveSection={effectiveSection} visibleAurasCount={visibleAuras.length}
              pageItems={visibleAuraPageItems} selectedId={selected?.id} auraPage={auraPage} auraPageCount={auraPageCount}
              isGenerating={isGeneratingCustomAura} labels={CHARACTER_AURA_LABELS} t={t}
              onSelectBuiltIn={() => { updateSection("builtIn"); setShowCustomEditor(false); if (!selected?.builtIn && builtInAuras[0]) updateSelectedId(builtInAuras[0].id) }}
              onSelectCustom={() => { updateSection("custom"); setShowCustomEditor(false); if ((selected?.builtIn ?? true) && customAuras[0]) updateSelectedId(customAuras[0].id) }}
              onStartCreate={() => { updateSection("custom"); setMode("create"); setForm(EMPTY_FORM); setShowCustomEditor(true) }}
              onSelectAura={(aura) => { updateSelectedId(aura.id); if (!aura.builtIn) setShowCustomEditor(false) }}
              onPrevPage={() => setAuraPage((p) => Math.max(0, p - 1))}
              onNextPage={() => setAuraPage((p) => Math.min(auraPageCount - 1, p + 1))}
            />
          )}
          <div role="region" aria-label="人物气场" className="subtle-scroll min-h-0 flex-1 overflow-y-auto p-6">
            {hideSidebar ? <h1 className="sr-only">{CHARACTER_AURA_LABELS.sidebarTitle}</h1> : null}
            <div className="@container/aura w-full min-w-0">
              <CharacterAuraWorkspaceGrid
                left={<>
                  <CharacterAuraBindingCard
                    fieldIdPrefix={fieldIdPrefix} hasSelected={Boolean(selected)} characterName={characterName}
                    characterAliases={characterAliases} characterOptions={characterOptions} selectedBindings={selectedBindings}
                    isGenerating={isGeneratingCustomAura} message={message} labels={CHARACTER_AURA_LABELS} t={t}
                    onChangeCharacterName={setCharacterName} onChangeCharacterAliases={setCharacterAliases}
                    onBind={() => void bindAndPreview.handleBind()} onUnbind={(name) => void bindAndPreview.handleUnbind(name)}
                  />
                  <CharacterAuraPreviewSection
                    fieldIdPrefix={fieldIdPrefix} hasProject={Boolean(project)} auraPreviewTask={auraPreviewTask}
                    auraPreview={auraPreview} auraPreviewLoading={auraPreviewLoading} labels={CHARACTER_AURA_LABELS} t={t}
                    onChangeTask={setAuraPreviewTask} onPreview={() => void bindAndPreview.handlePreviewAuraContext()}
                  />
                </>}
                right={<CharacterAuraDetailSection
                  effectiveSection={effectiveSection} showCustomEditor={showCustomEditor} selected={selected}
                  form={form} setForm={setForm} mode={mode} isGenerating={isGeneratingCustomAura}
                  generationProgress={generationProgress} canFork={Boolean(project)} labels={CHARACTER_AURA_LABELS}
                  onCreate={() => void crud.handleCreate()} onUpdate={() => void crud.handleUpdate()}
                  onDelete={() => void crud.handleDelete(selected)} onCancel={() => setShowCustomEditor(false)}
                  onEdit={(aura) => { setForm(formFromAura(aura)); setMode("edit"); setShowCustomEditor(true) }}
                  onFork={(aura) => { if (project) void crud.handleForkBuiltInAura(project.path, aura) }}
                />}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
