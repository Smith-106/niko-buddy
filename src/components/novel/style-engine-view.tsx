import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { useStudioTabs, type StudioTabsController } from "@/components/ui/studio-tabs"
import { WikiReader } from "@/components/editor/wiki-reader"
import { deleteStyleExemplar, loadStyleExemplars, markStyleExemplar, renderStyleProfileSidecar, updateStyleExemplar } from "@/lib/novel/de-ai"
import { createWritingStylePreset, deleteWritingStylePreset, duplicateWritingStylePreset, loadWritingStyleStore, setEnabledWritingStyle, updateWritingStylePreset } from "@/lib/novel/skills"
import type { StyleExemplar } from "@/lib/novel/de-ai"
import type { WritingStylePreset } from "@/lib/novel/skills"
import { useWikiStore } from "@/stores/wiki-store"
import {
  StyleEngineExemplarsPanel,
  StyleEnginePresetFormPanel,
  buildPresetProfilePayload,
  emptyExemplarForm,
  emptyPresetForm,
  findSelected,
  formatActionError,
  getActiveVoiceStyleGuide,
  presetFormForCreate,
  presetFormForEdit,
  type ExemplarFormState,
  type PresetFormState,
} from "./style-engine-sections"
import { StyleEngineRadarCard } from "./style-engine-radar-card"

export interface StyleEngineViewProps {
  projectPath: string
}

type StyleEngineTab = "presets" | "exemplars"
const STYLE_ENGINE_TABS: readonly StyleEngineTab[] = ["presets", "exemplars"]
type StyleEngineTranslate = ReturnType<typeof useTranslation>["t"]

function useStyleEngineState(trimmedProjectPath: string, t: StyleEngineTranslate) {
  const [activeTab, setActiveTab] = useState<StyleEngineTab>("presets")
  const [presets, setPresets] = useState<WritingStylePreset[]>([])
  const [enabledId, setEnabledId] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [presetForm, setPresetForm] = useState<PresetFormState>(() => emptyPresetForm())
  const [exemplars, setExemplars] = useState<StyleExemplar[]>([])
  const [exemplarsLoading, setExemplarsLoading] = useState(false)
  const [exemplarForm, setExemplarForm] = useState<ExemplarFormState>(() => emptyExemplarForm())

  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef(trimmedProjectPath)
  activeProjectPathRef.current = trimmedProjectPath
  const requestEpochRef = useRef(0)
  const savingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; requestEpochRef.current += 1 }
  }, [])

  useEffect(() => {
    requestEpochRef.current += 1; savingRef.current = false
    setSaving(false); setPresets([]); setEnabledId(null); setPresetForm(emptyPresetForm())
    setExemplarForm(emptyExemplarForm()); setExemplars([]); setExemplarsLoading(false)
    setNotice(""); setError("")
  }, [trimmedProjectPath])

  useEffect(() => {
    let cancelled = false
    const targetPath = trimmedProjectPath
    const startEpoch = requestEpochRef.current
    const isCurrent = () => !cancelled && mountedRef.current && activeProjectPathRef.current === targetPath && requestEpochRef.current === startEpoch
    async function refreshPresets() {
      if (!targetPath) {
        setPresets([]); setEnabledId(null); setSelectedId(null); setLoading(false)
        return
      }
      setLoading(true); setError("")
      try {
        const store = await loadWritingStyleStore(targetPath)
        if (!isCurrent()) return
        setPresets(store.styles); setEnabledId(store.enabledStyleId)
        setSelectedId((cur) => (cur && store.styles.some((p) => p.id === cur) ? cur : (store.enabledStyleId ?? store.styles[0]?.id ?? null)))
      } catch (err) {
        if (isCurrent()) setError(formatActionError(err, t("novel.styleEngine.errorLoadPresets")))
      } finally {
        if (isCurrent()) setLoading(false)
      }
    }
    void refreshPresets()
    return () => { cancelled = true }
  }, [trimmedProjectPath, t])

  useEffect(() => {
    if (activeTab !== "exemplars") return
    let cancelled = false
    const targetPath = trimmedProjectPath
    const startEpoch = requestEpochRef.current
    const isCurrent = () => !cancelled && mountedRef.current && activeProjectPathRef.current === targetPath && requestEpochRef.current === startEpoch
    async function refreshExemplars() {
      if (!targetPath) { setExemplars([]); setExemplarsLoading(false); return }
      setExemplarsLoading(true); setError("")
      try {
        const loaded = await loadStyleExemplars(targetPath)
        if (isCurrent()) setExemplars(loaded)
      } catch (err) {
        if (isCurrent()) setError(formatActionError(err, t("novel.styleEngine.errorLoadExemplars")))
      } finally {
        if (isCurrent()) setExemplarsLoading(false)
      }
    }
    void refreshExemplars()
    return () => { cancelled = true }
  }, [activeTab, trimmedProjectPath, t])

  async function runMutation(
    action: (targetPath: string, isCurrent: () => boolean) => Promise<string>,
    fallbackError: string,
  ): Promise<void> {
    const targetPath = activeProjectPathRef.current
    if (!targetPath || savingRef.current) return
    const startEpoch = requestEpochRef.current
    const isCurrent = () => mountedRef.current && activeProjectPathRef.current === targetPath && requestEpochRef.current === startEpoch
    savingRef.current = true; setSaving(true); setError(""); setNotice("")
    try {
      const successNotice = await action(targetPath, isCurrent)
      if (!isCurrent()) return
      useWikiStore.getState().bumpDataVersion?.()
      setNotice(successNotice)
    } catch (err) {
      if (!isCurrent()) return
      setError(formatActionError(err, fallbackError))
    } finally {
      if (isCurrent()) { savingRef.current = false; setSaving(false) }
    }
  }

  return {
    activeTab, setActiveTab, presets, setPresets, enabledId, setEnabledId, selectedId, setSelectedId,
    loading, saving, error, setError, notice, setNotice, presetForm, setPresetForm,
    exemplars, setExemplars, exemplarsLoading, exemplarForm, setExemplarForm, runMutation,
  }
}

type StyleEngineStateBundle = ReturnType<typeof useStyleEngineState>

function useStylePresetMutations(state: StyleEngineStateBundle, t: StyleEngineTranslate) {
  function handleToggle(preset: WritingStylePreset, nextEnabled: boolean): void {
    void state.runMutation(async (targetPath, isCurrent) => {
      const store = await setEnabledWritingStyle(targetPath, nextEnabled ? preset.id : null)
      if (!isCurrent()) return ""
      state.setPresets(store.styles); state.setEnabledId(store.enabledStyleId)
      return nextEnabled ? t("novel.styleEngine.noticeEnabled", { name: preset.name }) : t("novel.styleEngine.noticeDisabled", { name: preset.name })
    }, t("novel.styleEngine.errorSavePreset"))
  }

  function handleSavePreset(): void {
    const trimmedName = state.presetForm.name.trim()
    if (!trimmedName) {
      state.setNotice(""); state.setError(t("novel.styleEngine.errorPresetNameRequired")); return
    }
    const payload = { name: trimmedName, sourceBook: state.presetForm.sourceBook.trim(), profile: buildPresetProfilePayload(state.presetForm) }
    if (state.presetForm.editingId) {
      const targetId = state.presetForm.editingId
      void state.runMutation(async (targetPath, isCurrent) => {
        const updated = await updateWritingStylePreset(targetPath, targetId, payload)
        if (!isCurrent()) return ""
        state.setPresets((prev) => prev.map((item) => (item.id === targetId ? updated : item)))
        state.setSelectedId(updated.id); state.setPresetForm(emptyPresetForm())
        return t("novel.styleEngine.noticeUpdated", { name: updated.name })
      }, t("novel.styleEngine.errorSavePreset"))
      return
    }
    void state.runMutation(async (targetPath, isCurrent) => {
      const created = await createWritingStylePreset(targetPath, payload)
      if (!isCurrent()) return ""
      const store = await loadWritingStyleStore(targetPath)
      if (!isCurrent()) return ""
      state.setPresets(store.styles); state.setEnabledId(store.enabledStyleId)
      state.setSelectedId(created.id); state.setPresetForm(emptyPresetForm())
      return t("novel.styleEngine.noticeCreated", { name: created.name })
    }, t("novel.styleEngine.errorSavePreset"))
  }

  function handleDuplicatePreset(preset: WritingStylePreset): void {
    void state.runMutation(async (targetPath, isCurrent) => {
      const duplicated = await duplicateWritingStylePreset(targetPath, preset.id)
      if (!isCurrent()) return ""
      const store = await loadWritingStyleStore(targetPath)
      if (!isCurrent()) return ""
      state.setPresets(store.styles); state.setEnabledId(store.enabledStyleId)
      state.setSelectedId(duplicated.id); state.setPresetForm(emptyPresetForm())
      return t("novel.styleEngine.noticeDuplicated", { name: duplicated.name })
    }, t("novel.styleEngine.errorSavePreset"))
  }

  function handleDeletePreset(preset: WritingStylePreset): void {
    void state.runMutation(async (targetPath, isCurrent) => {
      const store = await deleteWritingStylePreset(targetPath, preset.id)
      if (!isCurrent()) return ""
      state.setPresets(store.styles); state.setEnabledId(store.enabledStyleId)
      state.setSelectedId(store.enabledStyleId ?? store.styles[0]?.id ?? null)
      state.setPresetForm(emptyPresetForm())
      return t("novel.styleEngine.noticeDeleted", { name: preset.name })
    }, t("novel.styleEngine.errorSavePreset"))
  }

  return { handleToggle, handleSavePreset, handleDuplicatePreset, handleDeletePreset }
}

function useStyleExemplarMutations(state: StyleEngineStateBundle, t: StyleEngineTranslate) {
  function handleSaveExemplar(): void {
    const trimmedText = state.exemplarForm.text.trim()
    if (!trimmedText) {
      state.setNotice(""); state.setError(t("novel.styleEngine.errorExemplarTextRequired")); return
    }
    const trimmedChapter = state.exemplarForm.chapterId.trim()
    const trimmedNote = state.exemplarForm.note.trim()
    if (state.exemplarForm.editingId) {
      const targetId = state.exemplarForm.editingId
      void state.runMutation(async (targetPath, isCurrent) => {
        await updateStyleExemplar(targetPath, targetId, {
          chapterId: trimmedChapter, text: trimmedText, markType: state.exemplarForm.markType, note: trimmedNote,
        })
        if (!isCurrent()) return ""
        const refreshed = await loadStyleExemplars(targetPath)
        if (!isCurrent()) return ""
        state.setExemplars(refreshed); state.setExemplarForm(emptyExemplarForm())
        return t("novel.styleEngine.noticeExemplarUpdated")
      }, t("novel.styleEngine.errorSaveExemplar"))
      return
    }
    void state.runMutation(async (targetPath, isCurrent) => {
      await markStyleExemplar(targetPath, {
        chapterId: trimmedChapter || "manual", text: trimmedText, markType: state.exemplarForm.markType,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      })
      if (!isCurrent()) return ""
      const refreshed = await loadStyleExemplars(targetPath)
      if (!isCurrent()) return ""
      state.setExemplars(refreshed); state.setExemplarForm(emptyExemplarForm())
      return t("novel.styleEngine.noticeExemplarCreated")
    }, t("novel.styleEngine.errorSaveExemplar"))
  }

  function handleDeleteExemplar(exemplar: StyleExemplar): void {
    void state.runMutation(async (targetPath, isCurrent) => {
      await deleteStyleExemplar(targetPath, exemplar.exemplarId)
      if (!isCurrent()) return ""
      const refreshed = await loadStyleExemplars(targetPath)
      if (!isCurrent()) return ""
      state.setExemplars(refreshed)
      if (state.exemplarForm.editingId === exemplar.exemplarId) state.setExemplarForm(emptyExemplarForm())
      return t("novel.styleEngine.noticeExemplarDeleted")
    }, t("novel.styleEngine.errorSaveExemplar"))
  }

  return { handleSaveExemplar, handleDeleteExemplar }
}

function StyleEngineHeader({
  t, activeTab, nextStepHint, presetsCount, enabledPreset, tabsController,
}: {
  t: StyleEngineTranslate
  activeTab: StyleEngineTab
  nextStepHint: string
  presetsCount: number
  enabledPreset: WritingStylePreset | undefined
  tabsController: StudioTabsController<StyleEngineTab>
}) {
  return (
    <div className="shrink-0 border-b p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold">{t("novel.styleEngine.title")}</h1>
        <div {...tabsController.getTabListProps(t("novel.styleEngine.title"))} className="flex items-center gap-2">
          <Button {...tabsController.getTabProps("presets")} size="sm" variant={activeTab === "presets" ? "default" : "outline"} data-testid="tab-presets">
            {t("novel.styleEngine.tabPresets")}
          </Button>
          <Button {...tabsController.getTabProps("exemplars")} size="sm" variant={activeTab === "exemplars" ? "default" : "outline"} data-testid="tab-exemplars">
            {t("novel.styleEngine.tabExemplars")}
          </Button>
        </div>
      </div>
      <p className="mt-1 text-base font-medium">{nextStepHint}</p>
      <p className="mt-1 text-xs leading-5 text-muted-foreground">
        {t("novel.styleEngine.summaryPrefix", { count: presetsCount })}
        {enabledPreset ? t("novel.styleEngine.summaryEnabled", { name: enabledPreset.name }) : t("novel.styleEngine.summaryNone")}
        。
      </p>
    </div>
  )
}

function StyleEnginePresetSplitView({
  t, projectPath, presets, selected, enabledId, saving, setSelectedId, setPresetForm,
  onToggle, onDuplicatePreset, onDeletePreset,
}: {
  t: StyleEngineTranslate
  projectPath: string
  presets: WritingStylePreset[]
  selected: WritingStylePreset
  enabledId: string | null
  saving: boolean
  setSelectedId: Dispatch<SetStateAction<string | null>>
  setPresetForm: Dispatch<SetStateAction<PresetFormState>>
  onToggle: (preset: WritingStylePreset, nextEnabled: boolean) => void
  onDuplicatePreset: (preset: WritingStylePreset) => void
  onDeletePreset: (preset: WritingStylePreset) => void
}) {
  const selectedVoiceGuide = getActiveVoiceStyleGuide(selected.profile)
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <aside className="flex w-72 shrink-0 flex-col border-r bg-muted/30">
        <div className="flex shrink-0 items-center justify-between border-b px-4 py-2">
          <span className="text-sm font-medium">{t("novel.styleEngine.presetListTitle")}</span>
          <Button type="button" size="sm" variant="outline" data-testid="preset-new-btn" disabled={saving} onClick={() => setPresetForm(presetFormForCreate())}>
            {t("novel.styleEngine.newPreset")}
          </Button>
        </div>
        <ul data-testid="style-list" className="flex-1 overflow-y-auto p-2">
          {presets.map((preset) => {
            const isEnabled = preset.id === enabledId
            const isSelected = preset.id === selected.id
            return (
              <li key={preset.id} data-testid="style-item" className="mb-1">
                <div className={`rounded-md px-3 py-2 ${isSelected ? "qm-selected" : "qm-hover"}`}>
                  <button type="button" onClick={() => setSelectedId(preset.id)} aria-pressed={isSelected} className="w-full text-left">
                    <span className="block text-sm font-medium">{preset.name}</span>
                    {preset.sourceBook ? <span className="mt-1 block truncate text-xs text-muted-foreground">《{preset.sourceBook}》</span> : null}
                    {isEnabled && <span className="mt-1 inline-block rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">{t("novel.styleEngine.enabledBadge")}</span>}
                  </button>
                  <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <input type="checkbox" role="switch" aria-checked={isEnabled} aria-label={t("novel.styleEngine.enableAria", { name: preset.name })} checked={isEnabled} disabled={saving} onChange={(e) => onToggle(preset, e.target.checked)} />
                    {t("novel.styleEngine.enableLabel")}
                  </label>
                </div>
              </li>
            )
          })}
        </ul>
      </aside>
      <div role="region" aria-label={t("novel.styleEngine.previewTitle", { name: selected.name })} className="subtle-scroll flex-1 overflow-y-auto p-6">
        <div data-testid="style-preview" className="w-full min-w-0 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-medium">
              {t("novel.styleEngine.previewTitle", { name: selected.name })}
              {selected.sourceBook ? `（《${selected.sourceBook}》）` : ""}
            </div>
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" data-testid="preset-edit-btn" disabled={saving} onClick={() => setPresetForm(presetFormForEdit(selected))}>{t("novel.styleEngine.editAction")}</Button>
              <Button type="button" size="sm" variant="outline" data-testid="preset-duplicate-btn" disabled={saving} onClick={() => onDuplicatePreset(selected)}>{t("novel.styleEngine.duplicateAction")}</Button>
              <Button type="button" size="sm" variant="outline" data-testid="preset-delete-btn" disabled={saving} onClick={() => onDeletePreset(selected)}>{t("novel.styleEngine.deleteAction")}</Button>
            </div>
          </div>
          <StyleEngineRadarCard projectPath={projectPath} targetStyle={selected.profile} />
          <div className="whitespace-pre-wrap rounded-md border bg-muted/20 p-3 text-xs leading-5 text-muted-foreground">
            <WikiReader body={renderStyleProfileSidecar({ styleProfile: selected.profile, sourceBook: selected.sourceBook || undefined })} />
          </div>
          {selectedVoiceGuide ? (
            <div data-testid="style-voice-guide-preview" className="space-y-2 rounded-md border bg-muted/10 p-3 text-xs leading-5 text-muted-foreground">
              <div className="font-medium text-foreground">{t("novel.styleEngine.voiceGuideHeading")}</div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {selectedVoiceGuide.punctuationStyle ? <div className="rounded border border-border/60 bg-background/60 px-2.5 py-1.5">{t("novel.styleEngine.voiceGuidePunctuation")}：{selectedVoiceGuide.punctuationStyle}</div> : null}
                {selectedVoiceGuide.paragraphStyle ? <div className="rounded border border-border/60 bg-background/60 px-2.5 py-1.5">{t("novel.styleEngine.voiceGuideParagraph")}：{selectedVoiceGuide.paragraphStyle}</div> : null}
                {selectedVoiceGuide.dialogueTagStyle ? <div className="rounded border border-border/60 bg-background/60 px-2.5 py-1.5">{t("novel.styleEngine.voiceGuideDialogueTag")}：{selectedVoiceGuide.dialogueTagStyle}</div> : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/**
 * 写法引擎视图：可编辑风格预设（.niko-buddy/writing-style.json）+ 风格范例标定台（.novel/style-exemplars.json）。
 */
export function StyleEngineView({ projectPath }: StyleEngineViewProps) {
  const trimmedProjectPath = projectPath.trim()
  const { t } = useTranslation()
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const state = useStyleEngineState(trimmedProjectPath, t)
  const presetMut = useStylePresetMutations(state, t)
  const exemplarMut = useStyleExemplarMutations(state, t)

  const selected = findSelected(state.presets, state.selectedId)
  const enabledPreset = state.enabledId ? state.presets.find((preset) => preset.id === state.enabledId) : undefined
  const nextStepHint =
    state.activeTab === "exemplars"
      ? t("novel.styleEngine.nextExemplars")
      : state.loading
        ? t("novel.styleEngine.nextLoading")
        : state.presets.length === 0
          ? t("novel.styleEngine.nextEmpty")
          : t("novel.styleEngine.nextReady")

  const styleTabs = useStudioTabs<StyleEngineTab>({
    ids: STYLE_ENGINE_TABS,
    activeId: state.activeTab,
    onSelect: (tab) => {
      state.setActiveTab(tab)
      state.setError("")
    },
  })

  return (
    <div data-testid="style-engine-view" className="flex h-full flex-col">
      <StyleEngineHeader
        t={t} activeTab={state.activeTab} nextStepHint={nextStepHint} presetsCount={state.presets.length}
        enabledPreset={enabledPreset} tabsController={styleTabs}
      />
      {state.error && <div role="alert" data-testid="style-error" className="shrink-0 border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive">{state.error}</div>}
      {state.notice && <div role="status" className="shrink-0 border-b px-4 py-2 text-sm text-muted-foreground">{state.notice}</div>}
      <div {...styleTabs.getTabPanelProps(state.activeTab)} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {state.activeTab === "presets" ? (
          state.loading ? (
            <div className="p-6 text-sm text-muted-foreground">{t("novel.styleEngine.loadingPresets")}</div>
          ) : state.presetForm.open ? (
            <StyleEnginePresetFormPanel t={t} presetForm={state.presetForm} saving={state.saving} setPresetForm={state.setPresetForm} onSavePreset={presetMut.handleSavePreset} />
          ) : !selected ? (
            <div className="subtle-scroll flex-1 space-y-4 overflow-y-auto p-6">
              <div data-testid="style-empty" className="rounded-lg border border-dashed p-6 text-sm leading-6 text-muted-foreground">
                <p>{t("novel.styleEngine.emptyPresets")}</p>
                <span className="sr-only">writing-style.json</span>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button type="button" className="rounded border border-border px-2 py-1 text-xs text-foreground" onClick={() => setActiveView("bookAnalysis")}>{t("novel.styleEngine.goBookAnalysis")}</button>
                  <Button type="button" size="sm" variant="outline" data-testid="preset-empty-new-btn" disabled={!trimmedProjectPath} onClick={() => state.setPresetForm(presetFormForCreate())}>{t("novel.styleEngine.newPreset")}</Button>
                </div>
              </div>
              <StyleEngineRadarCard projectPath={trimmedProjectPath} targetStyle={null} />
            </div>
          ) : (
            <StyleEnginePresetSplitView
              t={t} projectPath={trimmedProjectPath} presets={state.presets} selected={selected} enabledId={state.enabledId} saving={state.saving}
              setSelectedId={state.setSelectedId} setPresetForm={state.setPresetForm}
              onToggle={presetMut.handleToggle} onDuplicatePreset={presetMut.handleDuplicatePreset} onDeletePreset={presetMut.handleDeletePreset}
            />
          )
        ) : (
          <StyleEngineExemplarsPanel
            t={t} trimmedProjectPath={trimmedProjectPath} exemplars={state.exemplars} exemplarsLoading={state.exemplarsLoading}
            exemplarForm={state.exemplarForm} saving={state.saving} setExemplarForm={state.setExemplarForm}
            onSaveExemplar={exemplarMut.handleSaveExemplar} onDeleteExemplar={exemplarMut.handleDeleteExemplar}
          />
        )}
      </div>
    </div>
  )
}
