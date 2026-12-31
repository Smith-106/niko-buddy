import { useEffect, useId, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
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
  EMPTY_FORM,
  formFromAura,
  getEmptyAuraPreviewMessage,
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

function buildCharacterAuraLabels(t: ReturnType<typeof useTranslation>["t"]): CharacterAuraViewLabels {
  return {
    sidebarTitle: t("components.novelB.characterAuraView.sidebarTitle"),
    sidebarHint: t("components.novelB.characterAuraView.sidebarHint"),
    builtInTab: t("components.novelB.characterAuraView.builtInTab"),
    customTab: t("components.novelB.characterAuraView.customTab"),
    newCustomBtn: t("components.novelB.characterAuraView.newCustomBtn"),
    customCategoryFallback: t("components.novelB.characterAuraView.customCategoryFallback"),
    noCustomYet: t("components.novelB.characterAuraView.noCustomYet"),
    bindHeading: t("components.novelB.characterAuraView.bindHeading"),
    bindAriaFallback: t("components.novelB.characterAuraView.bindAriaFallback"),
    bindBtn: t("components.novelB.characterAuraView.bindBtn"),
    aliasPrefix: t("components.novelB.characterAuraView.aliasPrefix"),
    aliasSuffix: t("components.novelB.characterAuraView.aliasSuffix"),
    aliasJoiner: t("components.novelB.characterAuraView.aliasJoiner"),
    safetyNotice: t("components.novelB.characterAuraView.safetyNotice"),
    previewBtn: t("components.novelB.characterAuraView.previewBtn"),
    customBadge: t("components.novelB.characterAuraView.customBadge"),
    builtInBadge: t("components.novelB.characterAuraView.builtInBadge"),
    emptyCustomMainHint: t("components.novelB.characterAuraView.emptyCustomMainHint"),
  }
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
    setMessage(i18n.t("components.novelB.characterAuraView.startingWorkflow"))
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
      setMessage(i18n.t("components.novelB.characterAuraView.customSoulGenerated"))
    } catch (error) {
      setMessage(error instanceof Error && error.message ? error.message : i18n.t("components.novelB.characterAuraView.customSoulGenerateFailed"))
    } finally {
      setIsGeneratingCustomAura(false)
      setGenerationProgress(null)
    }
  }

  async function handleUpdate() {
    /* v8 ignore next -- UI submit guard: save disabled for built-in, blank, or generating states */
    if (!project || !selected || selected.builtIn || !form.name.trim() || blockWhileGenerating()) return
    await runAction(async () => {
      const updated = await updateCustomCharacterAura(project.path, selected.id, buildUpdatePayload(form))
      await refresh(project.path)
      updateSelectedId(updated.id)
      setShowCustomEditor(false)
      await refreshProjectState(project.path)
      setMessage(i18n.t("components.novelB.characterAuraView.customSoulUpdated"))
    }, i18n.t("components.novelB.characterAuraView.customSoulUpdateFailed"))
  }

  async function handleDelete(aura: CharacterAura | null) {
    /* v8 ignore next -- UI guard: delete disabled for built-in or generating aura states */
    if (!project || !aura || aura.builtIn || blockWhileGenerating()) return
    if (!(await requestConfirm(i18n.t("components.novelB.characterAuraView.confirmDeleteCustomSoul", { name: aura.name })))) return
    await runAction(async () => {
      await deleteCustomCharacterAura(project.path, aura.id)
      setForm(EMPTY_FORM)
      setMode("create")
      setShowCustomEditor(false)
      await refresh(project.path)
      await refreshProjectState(project.path)
      setMessage(i18n.t("components.novelB.characterAuraView.customSoulDeleted"))
    }, i18n.t("components.novelB.characterAuraView.customSoulDeleteFailed"))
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
      setMessage(i18n.t("components.novelB.characterAuraView.forkBuiltInSuccess", { sourceName: sourceAura.name, forkedName: forked.name }))
    }, i18n.t("components.novelB.characterAuraView.forkBuiltInFailed"))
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
    /* v8 ignore next -- UI guard: bind disabled when character name empty or aura generating */
    if (!project || !selected || !characterName.trim() || blockWhileGenerating(i18n.t("components.novelB.characterAuraView.blockBindWhileGenerating"))) return
    await runAction(async () => {
      const aliases = characterAliases.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean)
      await bindCharacterAura(project.path, {
        characterName: characterName.trim(),
        auraId: selected.id,
        aliases: aliases.length > 0 ? aliases : undefined,
      })
      await refresh(project.path)
      bumpDataVersion()
      setMessage(i18n.t("components.novelB.characterAuraView.bindSuccess", { auraName: selected.name, characterName: characterName.trim() }))
      setCharacterAliases("")
    }, i18n.t("components.novelB.characterAuraView.bindFailed"))
  }

  async function handleUnbind(targetCharacterName: string) {
    if (!project || !selected || blockWhileGenerating()) return
    await runAction(async () => {
      await unbindCharacterAura(project.path, targetCharacterName, selected.id)
      await refresh(project.path)
      bumpDataVersion()
      setMessage(i18n.t("components.novelB.characterAuraView.unbindSuccess", { characterName: targetCharacterName, auraName: selected.name }))
    }, i18n.t("components.novelB.characterAuraView.unbindFailed"))
  }

  async function handlePreviewAuraContext() {
    /* v8 ignore next -- UI guard: preview disabled when project missing or task blank */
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
        setAuraPreview(getEmptyAuraPreviewMessage())
        return
      }
      const contextPack = await buildContextPack(project.path, auraPreviewTask)
      const contextPrompt = contextPackToPrompt(
        { ...contextPack, characterAuras: characterAuraPreview },
        novelConfig.contextTokenBudget > 0 ? novelConfig.contextTokenBudget : undefined,
        { hardInjectEnabled: novelConfig.hardInjectEnabled ?? novelConfig.retrieval?.hardInjectEnabled },
      )
      const messages: ChatMessage[] = [
        {
          role: "system",
          content: i18n.t("components.novelB.characterAuraView.previewSystemPrompt"),
        },
        {
          role: "user",
          content: [contextPrompt, "", i18n.t("components.novelB.characterAuraView.previewTaskHeading"), auraPreviewTask, "", i18n.t("components.novelB.characterAuraView.previewUserInstruction")].join("\n"),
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
      setAuraPreview(preview.trim() ? preview.trim() : getEmptyAuraPreviewMessage())
    }, i18n.t("components.novelB.characterAuraView.previewFailed"))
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
    ? i18n.t("components.novelB.characterAuraView.generatingStageLabel", { stage: progress.stage, step: progress.step, total: progress.total })
    : i18n.t("components.novelB.characterAuraView.generatingDefaultLabel")
  return nextMessage ?? i18n.t("components.novelB.characterAuraView.generatingBlockMessage", { label })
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
    void runActionRef.current(() => refreshRef.current(projectPath), i18n.t("components.novelB.characterAuraView.loadFailed"))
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

  const auraLabels = useMemo(() => buildCharacterAuraLabels(t), [t])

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
              isGenerating={isGeneratingCustomAura} labels={auraLabels} t={t}
              onSelectBuiltIn={() => { updateSection("builtIn"); setShowCustomEditor(false); if (!selected?.builtIn && builtInAuras[0]) updateSelectedId(builtInAuras[0].id) }}
              onSelectCustom={() => { updateSection("custom"); setShowCustomEditor(false); if ((selected?.builtIn ?? true) && customAuras[0]) updateSelectedId(customAuras[0].id) }}
              onStartCreate={() => { updateSection("custom"); setMode("create"); setForm(EMPTY_FORM); setShowCustomEditor(true) }}
              onSelectAura={(aura) => { updateSelectedId(aura.id); if (!aura.builtIn) setShowCustomEditor(false) }}
              onPrevPage={() => setAuraPage((p) => Math.max(0, p - 1))}
              onNextPage={() => setAuraPage((p) => Math.min(auraPageCount - 1, p + 1))}
            />
          )}
          <div role="region" aria-label={t("components.novelB.characterAuraView.regionAriaLabel")} className="subtle-scroll min-h-0 flex-1 overflow-y-auto p-6">
            {hideSidebar ? <h1 className="sr-only">{auraLabels.sidebarTitle}</h1> : null}
            <div className="@container/aura mx-auto w-full max-w-[1600px] min-w-0">
              <CharacterAuraWorkspaceGrid
                left={<>
                  <CharacterAuraBindingCard
                    fieldIdPrefix={fieldIdPrefix} hasSelected={Boolean(selected)} characterName={characterName}
                    characterAliases={characterAliases} characterOptions={characterOptions} selectedBindings={selectedBindings}
                    isGenerating={isGeneratingCustomAura} message={message} labels={auraLabels} t={t}
                    onChangeCharacterName={setCharacterName} onChangeCharacterAliases={setCharacterAliases}
                    onBind={() => void bindAndPreview.handleBind()} onUnbind={(name) => void bindAndPreview.handleUnbind(name)}
                  />
                  <CharacterAuraPreviewSection
                    fieldIdPrefix={fieldIdPrefix} hasProject={Boolean(project)} auraPreviewTask={auraPreviewTask}
                    auraPreview={auraPreview} auraPreviewLoading={auraPreviewLoading} labels={auraLabels} t={t}
                    onChangeTask={setAuraPreviewTask} onPreview={() => void bindAndPreview.handlePreviewAuraContext()}
                  />
                </>}
                right={<CharacterAuraDetailSection
                  effectiveSection={effectiveSection} showCustomEditor={showCustomEditor} selected={selected}
                  form={form} setForm={setForm} mode={mode} isGenerating={isGeneratingCustomAura}
                  generationProgress={generationProgress} canFork={Boolean(project)} labels={auraLabels}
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
