import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { WikiReader } from "@/components/editor/wiki-reader"
import { createWritingStylePreset, deleteStyleExemplar, deleteWritingStylePreset, duplicateWritingStylePreset, loadStyleExemplars, loadWritingStyleStore, markStyleExemplar, renderStyleProfileSidecar, setEnabledWritingStyle, updateStyleExemplar, updateWritingStylePreset } from "@/lib/novel"
import type { BookStyleProfile } from "@/lib/novel/character"
import type { StyleExemplar, StyleExemplarMarkType } from "@/lib/novel/de-ai"
import type { WritingStylePreset, WritingStyleVoiceGuide } from "@/lib/novel/skills"
import { toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"

export interface StyleEngineViewProps {
  projectPath: string
}

type StyleEngineTab = "presets" | "exemplars"

const ALL_EXEMPLAR_MARK_TYPES: readonly StyleExemplarMarkType[] = [
  "style",
  "voice",
  "pacing",
  "thrill",
  "pull",
  "consistency",
]

const MARK_TYPE_LABEL_KEYS: Record<StyleExemplarMarkType, string> = {
  style: "novel.styleEngine.markTypes.style",
  voice: "novel.styleEngine.markTypes.voice",
  pacing: "novel.styleEngine.markTypes.pacing",
  thrill: "novel.styleEngine.markTypes.thrill",
  pull: "novel.styleEngine.markTypes.pull",
  consistency: "novel.styleEngine.markTypes.consistency",
}

interface PresetFormState {
  open: boolean
  editingId: string | null
  name: string
  sourceBook: string
  constitution: string
  narrativeVoice: string
  dialogueStyle: string
  sentenceStyle: string
  samplesText: string
  punctuationStyle: string
  paragraphStyle: string
  dialogueTagStyle: string
}

interface ExemplarFormState {
  open: boolean
  editingId: string | null
  chapterId: string
  markType: StyleExemplarMarkType
  text: string
  note: string
}

function emptyPresetForm(): PresetFormState {
  return {
    open: false,
    editingId: null,
    name: "",
    sourceBook: "",
    constitution: "",
    narrativeVoice: "",
    dialogueStyle: "",
    sentenceStyle: "",
    samplesText: "",
    punctuationStyle: "",
    paragraphStyle: "",
    dialogueTagStyle: "",
  }
}

function presetFormForCreate(): PresetFormState {
  return { ...emptyPresetForm(), open: true }
}

function presetFormForEdit(preset: WritingStylePreset): PresetFormState {
  return {
    open: true,
    editingId: preset.id,
    name: preset.name,
    sourceBook: preset.sourceBook,
    constitution: preset.profile.constitution,
    narrativeVoice: preset.profile.narrativeVoice,
    dialogueStyle: preset.profile.dialogueStyle,
    sentenceStyle: preset.profile.sentenceStyle,
    samplesText: (preset.profile.samples ?? []).join("\n"),
    punctuationStyle: preset.profile.voiceStyleGuide?.punctuationStyle ?? "",
    paragraphStyle: preset.profile.voiceStyleGuide?.paragraphStyle ?? "",
    dialogueTagStyle: preset.profile.voiceStyleGuide?.dialogueTagStyle ?? "",
  }
}

function buildPresetProfilePayload(form: PresetFormState) {
  return {
    constitution: form.constitution.trim(),
    narrativeVoice: form.narrativeVoice.trim(),
    dialogueStyle: form.dialogueStyle.trim(),
    sentenceStyle: form.sentenceStyle.trim(),
    samples: form.samplesText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
    voiceStyleGuide: {
      punctuationStyle: form.punctuationStyle.trim(),
      paragraphStyle: form.paragraphStyle.trim(),
      dialogueTagStyle: form.dialogueTagStyle.trim(),
    },
  }
}

function emptyExemplarForm(): ExemplarFormState {
  return {
    open: false,
    editingId: null,
    chapterId: "",
    markType: "style",
    text: "",
    note: "",
  }
}

function exemplarFormForCreate(): ExemplarFormState {
  return { ...emptyExemplarForm(), open: true }
}

function exemplarFormForEdit(exemplar: StyleExemplar): ExemplarFormState {
  return {
    open: true,
    editingId: exemplar.exemplarId,
    chapterId: exemplar.chapterId,
    markType: exemplar.markType,
    text: exemplar.text,
    note: exemplar.note ?? "",
  }
}

function formatActionError(err: unknown, fallback: string): string {
  const message = toErrorMessage(err).trim()
  return message || fallback
}

function findSelected(presets: WritingStylePreset[], selectedId: string | null): WritingStylePreset | null {
  return (selectedId ? presets.find((preset) => preset.id === selectedId) : undefined) ?? presets[0] ?? null
}

function getActiveVoiceStyleGuide(profile: BookStyleProfile): WritingStyleVoiceGuide | null {
  const guide = profile.voiceStyleGuide
  if (!guide) return null
  const punctuationStyle = guide.punctuationStyle.trim()
  const paragraphStyle = guide.paragraphStyle.trim()
  const dialogueTagStyle = guide.dialogueTagStyle.trim()
  if (!punctuationStyle && !paragraphStyle && !dialogueTagStyle) return null
  return { punctuationStyle, paragraphStyle, dialogueTagStyle }
}

/**
 * 写法引擎视图：可编辑风格预设（.niko-buddy/writing-style.json）+ 风格范例标定台（.novel/style-exemplars.json）。
 *
 * - 预设 CRUD 严禁触碰拆文源 book-analysis/<bookId>/style-profile.json；
 * - 预览直接消费 barrel 导出的 renderStyleProfileSidecar；
 * - 范例页签按需加载，支持全部 6 类 markType 增改删；
 * - 所有写盘操作成功后通知 useWikiStore.getState().bumpDataVersion?.()。
 */
export function StyleEngineView({ projectPath }: StyleEngineViewProps) {
  const trimmedProjectPath = projectPath.trim()
  const { t } = useTranslation()
  const setActiveView = useWikiStore((s) => s.setActiveView)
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
    return () => {
      mountedRef.current = false
      requestEpochRef.current += 1
    }
  }, [])

  useEffect(() => {
    requestEpochRef.current += 1
    savingRef.current = false
    setSaving(false)
    setPresets([])
    setEnabledId(null)
    setPresetForm(emptyPresetForm())
    setExemplarForm(emptyExemplarForm())
    setExemplars([])
    setExemplarsLoading(false)
    setNotice("")
    setError("")
  }, [trimmedProjectPath])

  useEffect(() => {
    let cancelled = false
    const targetPath = trimmedProjectPath
    const startEpoch = requestEpochRef.current
    const isCurrent = () =>
      !cancelled &&
      mountedRef.current &&
      activeProjectPathRef.current === targetPath &&
      requestEpochRef.current === startEpoch

    async function refreshPresets() {
      if (!targetPath) {
        setPresets([])
        setEnabledId(null)
        setSelectedId(null)
        setLoading(false)
        return
      }
      setLoading(true)
      setError("")
      try {
        const store = await loadWritingStyleStore(targetPath)
        if (!isCurrent()) return
        setPresets(store.styles)
        setEnabledId(store.enabledStyleId)
        setSelectedId((current) => {
          if (current && store.styles.some((preset) => preset.id === current)) return current
          return store.enabledStyleId ?? store.styles[0]?.id ?? null
        })
      } catch (err) {
        if (isCurrent()) {
          setError(formatActionError(err, t("novel.styleEngine.errorLoadPresets")))
        }
      } finally {
        if (isCurrent()) setLoading(false)
      }
    }
    void refreshPresets()
    return () => {
      cancelled = true
    }
  }, [trimmedProjectPath, t])

  useEffect(() => {
    if (activeTab !== "exemplars") return
    let cancelled = false
    const targetPath = trimmedProjectPath
    const startEpoch = requestEpochRef.current
    const isCurrent = () =>
      !cancelled &&
      mountedRef.current &&
      activeProjectPathRef.current === targetPath &&
      requestEpochRef.current === startEpoch

    async function refreshExemplars() {
      if (!targetPath) {
        setExemplars([])
        setExemplarsLoading(false)
        return
      }
      setExemplarsLoading(true)
      setError("")
      try {
        const loaded = await loadStyleExemplars(targetPath)
        if (isCurrent()) {
          setExemplars(loaded)
        }
      } catch (err) {
        if (isCurrent()) {
          setError(formatActionError(err, t("novel.styleEngine.errorLoadExemplars")))
        }
      } finally {
        if (isCurrent()) setExemplarsLoading(false)
      }
    }
    void refreshExemplars()
    return () => {
      cancelled = true
    }
  }, [activeTab, trimmedProjectPath, t])

  async function runMutation(
    action: (targetPath: string, isCurrent: () => boolean) => Promise<string>,
    fallbackError: string,
  ): Promise<void> {
    const targetPath = activeProjectPathRef.current
    if (!targetPath || savingRef.current) return
    const startEpoch = requestEpochRef.current
    const isCurrent = () =>
      mountedRef.current &&
      activeProjectPathRef.current === targetPath &&
      requestEpochRef.current === startEpoch

    savingRef.current = true
    setSaving(true)
    setError("")
    setNotice("")
    try {
      const successNotice = await action(targetPath, isCurrent)
      if (!isCurrent()) return
      useWikiStore.getState().bumpDataVersion?.()
      setNotice(successNotice)
    } catch (err) {
      if (!isCurrent()) return
      setError(formatActionError(err, fallbackError))
    } finally {
      if (isCurrent()) {
        savingRef.current = false
        setSaving(false)
      }
    }
  }

  function handleToggle(preset: WritingStylePreset, nextEnabled: boolean): void {
    void runMutation(async (targetPath, isCurrent) => {
      const store = await setEnabledWritingStyle(targetPath, nextEnabled ? preset.id : null)
      if (!isCurrent()) return ""
      setPresets(store.styles)
      setEnabledId(store.enabledStyleId)
      return nextEnabled
        ? t("novel.styleEngine.noticeEnabled", { name: preset.name })
        : t("novel.styleEngine.noticeDisabled", { name: preset.name })
    }, t("novel.styleEngine.errorSavePreset"))
  }

  function handleSavePreset(): void {
    const trimmedName = presetForm.name.trim()
    if (!trimmedName) {
      setNotice("")
      setError(t("novel.styleEngine.errorPresetNameRequired"))
      return
    }
    const payload = {
      name: trimmedName,
      sourceBook: presetForm.sourceBook.trim(),
      profile: buildPresetProfilePayload(presetForm),
    }
    if (presetForm.editingId) {
      const targetId = presetForm.editingId
      void runMutation(async (targetPath, isCurrent) => {
        const updated = await updateWritingStylePreset(targetPath, targetId, payload)
        if (!isCurrent()) return ""
        setPresets((prev) => prev.map((item) => (item.id === targetId ? updated : item)))
        setSelectedId(updated.id)
        setPresetForm(emptyPresetForm())
        return t("novel.styleEngine.noticeUpdated", { name: updated.name })
      }, t("novel.styleEngine.errorSavePreset"))
      return
    }
    void runMutation(async (targetPath, isCurrent) => {
      const created = await createWritingStylePreset(targetPath, payload)
      if (!isCurrent()) return ""
      const store = await loadWritingStyleStore(targetPath)
      if (!isCurrent()) return ""
      setPresets(store.styles)
      setEnabledId(store.enabledStyleId)
      setSelectedId(created.id)
      setPresetForm(emptyPresetForm())
      return t("novel.styleEngine.noticeCreated", { name: created.name })
    }, t("novel.styleEngine.errorSavePreset"))
  }

  function handleDuplicatePreset(preset: WritingStylePreset): void {
    void runMutation(async (targetPath, isCurrent) => {
      const duplicated = await duplicateWritingStylePreset(targetPath, preset.id)
      if (!isCurrent()) return ""
      const store = await loadWritingStyleStore(targetPath)
      if (!isCurrent()) return ""
      setPresets(store.styles)
      setEnabledId(store.enabledStyleId)
      setSelectedId(duplicated.id)
      setPresetForm(emptyPresetForm())
      return t("novel.styleEngine.noticeDuplicated", { name: duplicated.name })
    }, t("novel.styleEngine.errorSavePreset"))
  }

  function handleDeletePreset(preset: WritingStylePreset): void {
    void runMutation(async (targetPath, isCurrent) => {
      const store = await deleteWritingStylePreset(targetPath, preset.id)
      if (!isCurrent()) return ""
      setPresets(store.styles)
      setEnabledId(store.enabledStyleId)
      setSelectedId(store.enabledStyleId ?? store.styles[0]?.id ?? null)
      setPresetForm(emptyPresetForm())
      return t("novel.styleEngine.noticeDeleted", { name: preset.name })
    }, t("novel.styleEngine.errorSavePreset"))
  }

  function handleSaveExemplar(): void {
    const trimmedText = exemplarForm.text.trim()
    if (!trimmedText) {
      setNotice("")
      setError(t("novel.styleEngine.errorExemplarTextRequired"))
      return
    }
    const trimmedChapter = exemplarForm.chapterId.trim()
    const trimmedNote = exemplarForm.note.trim()
    if (exemplarForm.editingId) {
      const targetId = exemplarForm.editingId
      void runMutation(async (targetPath, isCurrent) => {
        await updateStyleExemplar(targetPath, targetId, {
          chapterId: trimmedChapter,
          text: trimmedText,
          markType: exemplarForm.markType,
          note: trimmedNote,
        })
        if (!isCurrent()) return ""
        const refreshed = await loadStyleExemplars(targetPath)
        if (!isCurrent()) return ""
        setExemplars(refreshed)
        setExemplarForm(emptyExemplarForm())
        return t("novel.styleEngine.noticeExemplarUpdated")
      }, t("novel.styleEngine.errorSaveExemplar"))
      return
    }
    void runMutation(async (targetPath, isCurrent) => {
      await markStyleExemplar(targetPath, {
        chapterId: trimmedChapter || "manual",
        text: trimmedText,
        markType: exemplarForm.markType,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      })
      if (!isCurrent()) return ""
      const refreshed = await loadStyleExemplars(targetPath)
      if (!isCurrent()) return ""
      setExemplars(refreshed)
      setExemplarForm(emptyExemplarForm())
      return t("novel.styleEngine.noticeExemplarCreated")
    }, t("novel.styleEngine.errorSaveExemplar"))
  }

  function handleDeleteExemplar(exemplar: StyleExemplar): void {
    void runMutation(async (targetPath, isCurrent) => {
      await deleteStyleExemplar(targetPath, exemplar.exemplarId)
      if (!isCurrent()) return ""
      const refreshed = await loadStyleExemplars(targetPath)
      if (!isCurrent()) return ""
      setExemplars(refreshed)
      if (exemplarForm.editingId === exemplar.exemplarId) {
        setExemplarForm(emptyExemplarForm())
      }
      return t("novel.styleEngine.noticeExemplarDeleted")
    }, t("novel.styleEngine.errorSaveExemplar"))
  }

  const selected = findSelected(presets, selectedId)
  const selectedVoiceGuide = selected ? getActiveVoiceStyleGuide(selected.profile) : null
  const enabledPreset = enabledId ? presets.find((preset) => preset.id === enabledId) : undefined
  const nextStepHint =
    activeTab === "exemplars"
      ? t("novel.styleEngine.nextExemplars")
      : loading
        ? t("novel.styleEngine.nextLoading")
        : presets.length === 0
          ? t("novel.styleEngine.nextEmpty")
          : t("novel.styleEngine.nextReady")

  return (
    <div data-testid="style-engine-view" className="flex h-full flex-col">
      <div className="shrink-0 border-b p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-lg font-semibold">{t("novel.styleEngine.title")}</div>
          <div role="tablist" className="flex items-center gap-2">
            <Button
              type="button"
              role="tab"
              size="sm"
              variant={activeTab === "presets" ? "default" : "outline"}
              aria-selected={activeTab === "presets"}
              data-testid="tab-presets"
              onClick={() => {
                setActiveTab("presets")
                setError("")
              }}
            >
              {t("novel.styleEngine.tabPresets")}
            </Button>
            <Button
              type="button"
              role="tab"
              size="sm"
              variant={activeTab === "exemplars" ? "default" : "outline"}
              aria-selected={activeTab === "exemplars"}
              data-testid="tab-exemplars"
              onClick={() => {
                setActiveTab("exemplars")
                setError("")
              }}
            >
              {t("novel.styleEngine.tabExemplars")}
            </Button>
          </div>
        </div>
        <p className="mt-1 text-base font-medium">{nextStepHint}</p>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {t("novel.styleEngine.summaryPrefix", { count: presets.length })}
          {enabledPreset
            ? t("novel.styleEngine.summaryEnabled", { name: enabledPreset.name })
            : t("novel.styleEngine.summaryNone")}
          。
        </p>
      </div>

      {error && (
        <div
          role="alert"
          data-testid="style-error"
          className="shrink-0 border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive"
        >
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="shrink-0 border-b px-4 py-2 text-sm text-muted-foreground">
          {notice}
        </div>
      )}

      {activeTab === "presets" ? (
        loading ? (
          <div className="p-6 text-sm text-muted-foreground">{t("novel.styleEngine.loadingPresets")}</div>
        ) : presetForm.open ? (
          <div className="flex-1 overflow-y-auto p-6">
            <div data-testid="preset-form" className="mx-auto max-w-2xl space-y-4 rounded-lg border p-4">
              <div className="text-sm font-semibold">
                {presetForm.editingId
                  ? t("novel.styleEngine.editPresetTitle")
                  : t("novel.styleEngine.createPresetTitle")}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="preset-name-input">{t("novel.styleEngine.fieldPresetName")}</Label>
                  <Input
                    id="preset-name-input"
                    data-testid="preset-input-name"
                    value={presetForm.name}
                    placeholder={t("novel.styleEngine.fieldPresetNamePlaceholder")}
                    disabled={saving}
                    onChange={(e) => setPresetForm((prev) => ({ ...prev, name: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="preset-source-book-input">{t("novel.styleEngine.fieldSourceBook")}</Label>
                  <Input
                    id="preset-source-book-input"
                    data-testid="preset-input-source-book"
                    value={presetForm.sourceBook}
                    placeholder={t("novel.styleEngine.fieldSourceBookPlaceholder")}
                    disabled={saving}
                    onChange={(e) => setPresetForm((prev) => ({ ...prev, sourceBook: e.target.value }))}
                  />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="preset-constitution-input">{t("novel.styleEngine.fieldConstitution")}</Label>
                <Textarea
                  id="preset-constitution-input"
                  data-testid="preset-input-constitution"
                  rows={4}
                  value={presetForm.constitution}
                  placeholder={t("novel.styleEngine.fieldConstitutionPlaceholder")}
                  disabled={saving}
                  onChange={(e) => setPresetForm((prev) => ({ ...prev, constitution: e.target.value }))}
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="preset-narrative-voice-input">{t("novel.styleEngine.fieldNarrativeVoice")}</Label>
                  <Input
                    id="preset-narrative-voice-input"
                    data-testid="preset-input-narrative-voice"
                    value={presetForm.narrativeVoice}
                    disabled={saving}
                    onChange={(e) => setPresetForm((prev) => ({ ...prev, narrativeVoice: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="preset-dialogue-style-input">{t("novel.styleEngine.fieldDialogueStyle")}</Label>
                  <Input
                    id="preset-dialogue-style-input"
                    data-testid="preset-input-dialogue-style"
                    value={presetForm.dialogueStyle}
                    disabled={saving}
                    onChange={(e) => setPresetForm((prev) => ({ ...prev, dialogueStyle: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="preset-sentence-style-input">{t("novel.styleEngine.fieldSentenceStyle")}</Label>
                  <Input
                    id="preset-sentence-style-input"
                    data-testid="preset-input-sentence-style"
                    value={presetForm.sentenceStyle}
                    disabled={saving}
                    onChange={(e) => setPresetForm((prev) => ({ ...prev, sentenceStyle: e.target.value }))}
                  />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="preset-samples-input">{t("novel.styleEngine.fieldSamples")}</Label>
                <Textarea
                  id="preset-samples-input"
                  data-testid="preset-input-samples"
                  rows={3}
                  value={presetForm.samplesText}
                  placeholder={t("novel.styleEngine.fieldSamplesPlaceholder")}
                  disabled={saving}
                  onChange={(e) => setPresetForm((prev) => ({ ...prev, samplesText: e.target.value }))}
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="preset-punctuation-style-input">{t("novel.styleEngine.fieldPunctuationStyle")}</Label>
                  <Input
                    id="preset-punctuation-style-input"
                    data-testid="preset-input-punctuation-style"
                    value={presetForm.punctuationStyle}
                    disabled={saving}
                    onChange={(e) => setPresetForm((prev) => ({ ...prev, punctuationStyle: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="preset-paragraph-style-input">{t("novel.styleEngine.fieldParagraphStyle")}</Label>
                  <Input
                    id="preset-paragraph-style-input"
                    data-testid="preset-input-paragraph-style"
                    value={presetForm.paragraphStyle}
                    disabled={saving}
                    onChange={(e) => setPresetForm((prev) => ({ ...prev, paragraphStyle: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="preset-dialogue-tag-style-input">{t("novel.styleEngine.fieldDialogueTagStyle")}</Label>
                  <Input
                    id="preset-dialogue-tag-style-input"
                    data-testid="preset-input-dialogue-tag-style"
                    value={presetForm.dialogueTagStyle}
                    disabled={saving}
                    onChange={(e) => setPresetForm((prev) => ({ ...prev, dialogueTagStyle: e.target.value }))}
                  />
                </div>
              </div>
              <div className="flex items-center gap-2 pt-2">
                <Button
                  type="button"
                  size="sm"
                  data-testid="preset-save-btn"
                  disabled={saving}
                  onClick={handleSavePreset}
                >
                  {saving ? t("novel.styleEngine.savingAction") : t("novel.styleEngine.saveAction")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="preset-cancel-btn"
                  disabled={saving}
                  onClick={() => setPresetForm(emptyPresetForm())}
                >
                  {t("novel.styleEngine.cancelAction")}
                </Button>
              </div>
            </div>
          </div>
        ) : !selected ? (
          <div
            data-testid="style-empty"
            className="m-6 rounded-lg border border-dashed p-6 text-sm leading-6 text-muted-foreground"
          >
            <p>{t("novel.styleEngine.emptyPresets")}</p>
            <span className="sr-only">writing-style.json</span>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                className="rounded border border-border px-2 py-1 text-xs text-foreground"
                onClick={() => setActiveView("bookAnalysis")}
              >
                {t("novel.styleEngine.goBookAnalysis")}
              </button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="preset-empty-new-btn"
                disabled={!trimmedProjectPath}
                onClick={() => setPresetForm(presetFormForCreate())}
              >
                {t("novel.styleEngine.newPreset")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <aside className="flex w-72 shrink-0 flex-col border-r bg-muted/30">
              <div className="flex shrink-0 items-center justify-between border-b px-4 py-2">
                <span className="text-sm font-medium">{t("novel.styleEngine.presetListTitle")}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="preset-new-btn"
                  disabled={saving}
                  onClick={() => setPresetForm(presetFormForCreate())}
                >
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
                        <button
                          type="button"
                          onClick={() => setSelectedId(preset.id)}
                          aria-pressed={isSelected}
                          className="w-full text-left"
                        >
                          <span className="block text-sm font-medium">{preset.name}</span>
                          {preset.sourceBook ? (
                            <span className="mt-1 block truncate text-xs text-muted-foreground">
                              《{preset.sourceBook}》
                            </span>
                          ) : null}
                          {isEnabled && (
                            <span className="mt-1 inline-block rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
                              {t("novel.styleEngine.enabledBadge")}
                            </span>
                          )}
                        </button>
                        <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                          <input
                            type="checkbox"
                            role="switch"
                            aria-checked={isEnabled}
                            aria-label={t("novel.styleEngine.enableAria", { name: preset.name })}
                            checked={isEnabled}
                            disabled={saving}
                            onChange={(event) => handleToggle(preset, event.target.checked)}
                          />
                          {t("novel.styleEngine.enableLabel")}
                        </label>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </aside>
            <main className="flex-1 overflow-y-auto p-6">
              <div data-testid="style-preview" className="w-full min-w-0 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm font-medium">
                    {t("novel.styleEngine.previewTitle", { name: selected.name })}
                    {selected.sourceBook ? `（《${selected.sourceBook}》）` : ""}
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="preset-edit-btn"
                      disabled={saving}
                      onClick={() => setPresetForm(presetFormForEdit(selected))}
                    >
                      {t("novel.styleEngine.editAction")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="preset-duplicate-btn"
                      disabled={saving}
                      onClick={() => handleDuplicatePreset(selected)}
                    >
                      {t("novel.styleEngine.duplicateAction")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="preset-delete-btn"
                      disabled={saving}
                      onClick={() => handleDeletePreset(selected)}
                    >
                      {t("novel.styleEngine.deleteAction")}
                    </Button>
                  </div>
                </div>
                <div className="whitespace-pre-wrap rounded-md border bg-muted/20 p-3 text-xs leading-5 text-muted-foreground">
                  <WikiReader
                    body={renderStyleProfileSidecar({
                      styleProfile: selected.profile,
                      sourceBook: selected.sourceBook || undefined,
                    })}
                  />
                </div>
                {selectedVoiceGuide ? (
                  <div
                    data-testid="style-voice-guide-preview"
                    className="space-y-1 rounded-md border bg-muted/10 p-3 text-xs leading-5 text-muted-foreground"
                  >
                    <div className="font-medium text-foreground">{t("novel.styleEngine.voiceGuideHeading")}</div>
                    {selectedVoiceGuide.punctuationStyle ? (
                      <div>
                        {t("novel.styleEngine.voiceGuidePunctuation")}：{selectedVoiceGuide.punctuationStyle}
                      </div>
                    ) : null}
                    {selectedVoiceGuide.paragraphStyle ? (
                      <div>
                        {t("novel.styleEngine.voiceGuideParagraph")}：{selectedVoiceGuide.paragraphStyle}
                      </div>
                    ) : null}
                    {selectedVoiceGuide.dialogueTagStyle ? (
                      <div>
                        {t("novel.styleEngine.voiceGuideDialogueTag")}：{selectedVoiceGuide.dialogueTagStyle}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </main>
          </div>
        )
      ) : (
        <div data-testid="exemplars-panel" className="flex min-h-0 flex-1 flex-col overflow-y-auto p-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm text-muted-foreground">
              {t("novel.styleEngine.exemplarsSummary", { count: exemplars.length })}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="exemplar-new-btn"
              disabled={!trimmedProjectPath || saving || exemplarsLoading}
              onClick={() => setExemplarForm(exemplarFormForCreate())}
            >
              {t("novel.styleEngine.newExemplar")}
            </Button>
          </div>

          {exemplarForm.open ? (
            <div data-testid="exemplar-form" className="mb-4 space-y-3 rounded-lg border p-4">
              <div className="text-sm font-semibold">
                {exemplarForm.editingId
                  ? t("novel.styleEngine.editExemplarTitle")
                  : t("novel.styleEngine.createExemplarTitle")}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="exemplar-mark-type-select">{t("novel.styleEngine.fieldMarkType")}</Label>
                  <select
                    id="exemplar-mark-type-select"
                    data-testid="exemplar-input-mark-type"
                    className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                    value={exemplarForm.markType}
                    disabled={saving}
                    onChange={(e) =>
                      setExemplarForm((prev) => ({
                        ...prev,
                        markType: e.target.value as StyleExemplarMarkType,
                      }))
                    }
                  >
                    {ALL_EXEMPLAR_MARK_TYPES.map((kind) => (
                      <option key={kind} value={kind}>
                        {t(MARK_TYPE_LABEL_KEYS[kind])}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="exemplar-chapter-id-input">{t("novel.styleEngine.fieldChapterId")}</Label>
                  <Input
                    id="exemplar-chapter-id-input"
                    data-testid="exemplar-input-chapter-id"
                    value={exemplarForm.chapterId}
                    placeholder={t("novel.styleEngine.fieldChapterIdPlaceholder")}
                    disabled={saving}
                    onChange={(e) => setExemplarForm((prev) => ({ ...prev, chapterId: e.target.value }))}
                  />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="exemplar-text-input">{t("novel.styleEngine.fieldExemplarText")}</Label>
                <Textarea
                  id="exemplar-text-input"
                  data-testid="exemplar-input-text"
                  rows={3}
                  value={exemplarForm.text}
                  placeholder={t("novel.styleEngine.fieldExemplarTextPlaceholder")}
                  disabled={saving}
                  onChange={(e) => setExemplarForm((prev) => ({ ...prev, text: e.target.value }))}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="exemplar-note-input">{t("novel.styleEngine.fieldExemplarNote")}</Label>
                <Input
                  id="exemplar-note-input"
                  data-testid="exemplar-input-note"
                  value={exemplarForm.note}
                  placeholder={t("novel.styleEngine.fieldExemplarNotePlaceholder")}
                  disabled={saving}
                  onChange={(e) => setExemplarForm((prev) => ({ ...prev, note: e.target.value }))}
                />
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  data-testid="exemplar-save-btn"
                  disabled={saving}
                  onClick={handleSaveExemplar}
                >
                  {saving ? t("novel.styleEngine.savingAction") : t("novel.styleEngine.saveAction")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="exemplar-cancel-btn"
                  disabled={saving}
                  onClick={() => setExemplarForm(emptyExemplarForm())}
                >
                  {t("novel.styleEngine.cancelAction")}
                </Button>
              </div>
            </div>
          ) : null}

          {exemplarsLoading ? (
            <div className="text-sm text-muted-foreground">{t("novel.styleEngine.loadingExemplars")}</div>
          ) : exemplars.length === 0 ? (
            <div
              data-testid="exemplar-empty"
              className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground"
            >
              {t("novel.styleEngine.emptyExemplars")}
            </div>
          ) : (
            <ul data-testid="exemplar-list" className="space-y-2">
              {exemplars.map((ex) => (
                <li
                  key={ex.exemplarId}
                  data-testid="exemplar-item"
                  className="rounded-md border bg-muted/10 p-3 text-sm"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="rounded bg-primary/10 px-2 py-0.5 font-medium text-primary">
                        {t(MARK_TYPE_LABEL_KEYS[ex.markType])}
                      </span>
                      {ex.chapterId ? <span className="text-muted-foreground">{ex.chapterId}</span> : null}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`exemplar-edit-${ex.exemplarId}`}
                        disabled={saving}
                        onClick={() => setExemplarForm(exemplarFormForEdit(ex))}
                      >
                        {t("novel.styleEngine.editAction")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`exemplar-delete-${ex.exemplarId}`}
                        disabled={saving}
                        onClick={() => handleDeleteExemplar(ex)}
                      >
                        {t("novel.styleEngine.deleteAction")}
                      </Button>
                    </div>
                  </div>
                  <p className="mt-2 whitespace-pre-wrap text-xs leading-5 text-foreground">{ex.text}</p>
                  {ex.note ? (
                    <p className="mt-1 text-xs text-muted-foreground">{ex.note}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
