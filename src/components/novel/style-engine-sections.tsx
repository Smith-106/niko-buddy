import type { Dispatch, SetStateAction } from "react"
import { BookOpen } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import type { BookStyleProfile } from "@/lib/novel/character"
import type { StyleExemplar, StyleExemplarMarkType } from "@/lib/novel/de-ai"
import type { WritingStylePreset, WritingStyleVoiceGuide } from "@/lib/novel/skills"
import { toErrorMessage } from "@/lib/utils"

type StyleEngineTranslate = ReturnType<typeof useTranslation>["t"]

const ALL_EXEMPLAR_MARK_TYPES: readonly StyleExemplarMarkType[] = [
  "style",
  "voice",
  "pacing",
  "thrill",
  "pull",
  "consistency",
]

export const MARK_TYPE_LABEL_KEYS: Record<StyleExemplarMarkType, string> = {
  style: "novel.styleEngine.markTypes.style",
  voice: "novel.styleEngine.markTypes.voice",
  pacing: "novel.styleEngine.markTypes.pacing",
  thrill: "novel.styleEngine.markTypes.thrill",
  pull: "novel.styleEngine.markTypes.pull",
  consistency: "novel.styleEngine.markTypes.consistency",
}

export interface PresetFormState {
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

export interface ExemplarFormState {
  open: boolean
  editingId: string | null
  chapterId: string
  markType: StyleExemplarMarkType
  text: string
  note: string
}

export function emptyPresetForm(): PresetFormState {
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

export function presetFormForCreate(): PresetFormState {
  return { ...emptyPresetForm(), open: true }
}

export function presetFormForEdit(preset: WritingStylePreset): PresetFormState {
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

export function buildPresetProfilePayload(form: PresetFormState) {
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

export function emptyExemplarForm(): ExemplarFormState {
  return { open: false, editingId: null, chapterId: "", markType: "style", text: "", note: "" }
}

export function exemplarFormForCreate(): ExemplarFormState {
  return { ...emptyExemplarForm(), open: true }
}

export function exemplarFormForEdit(exemplar: StyleExemplar): ExemplarFormState {
  return {
    open: true,
    editingId: exemplar.exemplarId,
    chapterId: exemplar.chapterId,
    markType: exemplar.markType,
    text: exemplar.text,
    note: exemplar.note ?? "",
  }
}

export function formatActionError(err: unknown, fallback: string): string {
  const message = toErrorMessage(err).trim()
  return message || fallback
}

export function findSelected(presets: WritingStylePreset[], selectedId: string | null): WritingStylePreset | null {
  return (selectedId ? presets.find((preset) => preset.id === selectedId) : undefined) ?? presets[0] ?? null
}

export function getActiveVoiceStyleGuide(profile: BookStyleProfile): WritingStyleVoiceGuide | null {
  const guide = profile.voiceStyleGuide
  if (!guide) return null
  const punctuationStyle = guide.punctuationStyle.trim()
  const paragraphStyle = guide.paragraphStyle.trim()
  const dialogueTagStyle = guide.dialogueTagStyle.trim()
  if (!punctuationStyle && !paragraphStyle && !dialogueTagStyle) return null
  return { punctuationStyle, paragraphStyle, dialogueTagStyle }
}

export function StyleEnginePresetFormPanel({
  t, presetForm, saving, setPresetForm, onSavePreset,
}: {
  t: StyleEngineTranslate
  presetForm: PresetFormState
  saving: boolean
  setPresetForm: Dispatch<SetStateAction<PresetFormState>>
  onSavePreset: () => void
}) {
  return (
    <div className="subtle-scroll flex-1 overflow-y-auto p-6">
      <div data-testid="preset-form" className="editorial-paper-sheet w-full space-y-5 p-5 sm:p-6">
        <div className="text-[15px] font-semibold text-foreground">
          {presetForm.editingId ? t("novel.styleEngine.editPresetTitle") : t("novel.styleEngine.createPresetTitle")}
        </div>
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,0.9fr)]">
          <div className="min-w-0 space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="preset-name-input">{t("novel.styleEngine.fieldPresetName")}</Label>
                <Input id="preset-name-input" data-testid="preset-input-name" value={presetForm.name} placeholder={t("novel.styleEngine.fieldPresetNamePlaceholder")} disabled={saving} onChange={(e) => setPresetForm((prev) => ({ ...prev, name: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="preset-source-book-input">{t("novel.styleEngine.fieldSourceBook")}</Label>
                <Input id="preset-source-book-input" data-testid="preset-input-source-book" value={presetForm.sourceBook} placeholder={t("novel.styleEngine.fieldSourceBookPlaceholder")} disabled={saving} onChange={(e) => setPresetForm((prev) => ({ ...prev, sourceBook: e.target.value }))} />
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="preset-constitution-input">{t("novel.styleEngine.fieldConstitution")}</Label>
              <Textarea id="preset-constitution-input" data-testid="preset-input-constitution" rows={6} value={presetForm.constitution} placeholder={t("novel.styleEngine.fieldConstitutionPlaceholder")} disabled={saving} onChange={(e) => setPresetForm((prev) => ({ ...prev, constitution: e.target.value }))} />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor="preset-narrative-voice-input">{t("novel.styleEngine.fieldNarrativeVoice")}</Label>
                <Input id="preset-narrative-voice-input" data-testid="preset-input-narrative-voice" value={presetForm.narrativeVoice} disabled={saving} onChange={(e) => setPresetForm((prev) => ({ ...prev, narrativeVoice: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="preset-dialogue-style-input">{t("novel.styleEngine.fieldDialogueStyle")}</Label>
                <Input id="preset-dialogue-style-input" data-testid="preset-input-dialogue-style" value={presetForm.dialogueStyle} disabled={saving} onChange={(e) => setPresetForm((prev) => ({ ...prev, dialogueStyle: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="preset-sentence-style-input">{t("novel.styleEngine.fieldSentenceStyle")}</Label>
                <Input id="preset-sentence-style-input" data-testid="preset-input-sentence-style" value={presetForm.sentenceStyle} disabled={saving} onChange={(e) => setPresetForm((prev) => ({ ...prev, sentenceStyle: e.target.value }))} />
              </div>
            </div>
          </div>
          <div className="min-w-0 space-y-4">
            <div className="space-y-1">
              <Label htmlFor="preset-samples-input">{t("novel.styleEngine.fieldSamples")}</Label>
              <Textarea id="preset-samples-input" data-testid="preset-input-samples" rows={6} value={presetForm.samplesText} placeholder={t("novel.styleEngine.fieldSamplesPlaceholder")} disabled={saving} onChange={(e) => setPresetForm((prev) => ({ ...prev, samplesText: e.target.value }))} />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 xl:grid-cols-1">
              <div className="space-y-1">
                <Label htmlFor="preset-punctuation-style-input">{t("novel.styleEngine.fieldPunctuationStyle")}</Label>
                <Input id="preset-punctuation-style-input" data-testid="preset-input-punctuation-style" value={presetForm.punctuationStyle} disabled={saving} onChange={(e) => setPresetForm((prev) => ({ ...prev, punctuationStyle: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="preset-paragraph-style-input">{t("novel.styleEngine.fieldParagraphStyle")}</Label>
                <Input id="preset-paragraph-style-input" data-testid="preset-input-paragraph-style" value={presetForm.paragraphStyle} disabled={saving} onChange={(e) => setPresetForm((prev) => ({ ...prev, paragraphStyle: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="preset-dialogue-tag-style-input">{t("novel.styleEngine.fieldDialogueTagStyle")}</Label>
                <Input id="preset-dialogue-tag-style-input" data-testid="preset-input-dialogue-tag-style" value={presetForm.dialogueTagStyle} disabled={saving} onChange={(e) => setPresetForm((prev) => ({ ...prev, dialogueTagStyle: e.target.value }))} />
              </div>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 border-t border-border/70 pt-4">
          <Button type="button" size="sm" data-testid="preset-save-btn" disabled={saving} onClick={onSavePreset}>
            {saving ? t("novel.styleEngine.savingAction") : t("novel.styleEngine.saveAction")}
          </Button>
          <Button type="button" size="sm" variant="outline" data-testid="preset-cancel-btn" disabled={saving} onClick={() => setPresetForm(emptyPresetForm())}>
            {t("novel.styleEngine.cancelAction")}
          </Button>
        </div>
      </div>
    </div>
  )
}

function ExemplarFormCard({
  t, exemplarForm, saving, setExemplarForm, onSaveExemplar,
}: {
  t: StyleEngineTranslate
  exemplarForm: ExemplarFormState
  saving: boolean
  setExemplarForm: Dispatch<SetStateAction<ExemplarFormState>>
  onSaveExemplar: () => void
}) {
  return (
    <div data-testid="exemplar-form" className="editorial-paper-sheet mb-4 w-full space-y-4 p-5">
      <div className="text-[15px] font-semibold text-foreground">
        {exemplarForm.editingId ? t("novel.styleEngine.editExemplarTitle") : t("novel.styleEngine.createExemplarTitle")}
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,0.9fr)]">
        <div className="min-w-0 space-y-1">
          <Label htmlFor="exemplar-text-input">{t("novel.styleEngine.fieldExemplarText")}</Label>
          <Textarea id="exemplar-text-input" data-testid="exemplar-input-text" rows={5} value={exemplarForm.text} placeholder={t("novel.styleEngine.fieldExemplarTextPlaceholder")} disabled={saving} onChange={(e) => setExemplarForm((prev) => ({ ...prev, text: e.target.value }))} />
        </div>
        <div className="min-w-0 space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="exemplar-mark-type-select">{t("novel.styleEngine.fieldMarkType")}</Label>
              <select
                id="exemplar-mark-type-select"
                data-testid="exemplar-input-mark-type"
                className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground"
                value={exemplarForm.markType}
                disabled={saving}
                onChange={(e) => setExemplarForm((prev) => ({ ...prev, markType: e.target.value as StyleExemplarMarkType }))}
              >
                {ALL_EXEMPLAR_MARK_TYPES.map((kind) => (
                  <option key={kind} value={kind}>{t(MARK_TYPE_LABEL_KEYS[kind])}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="exemplar-chapter-id-input">{t("novel.styleEngine.fieldChapterId")}</Label>
              <Input id="exemplar-chapter-id-input" data-testid="exemplar-input-chapter-id" value={exemplarForm.chapterId} placeholder={t("novel.styleEngine.fieldChapterIdPlaceholder")} disabled={saving} onChange={(e) => setExemplarForm((prev) => ({ ...prev, chapterId: e.target.value }))} />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="exemplar-note-input">{t("novel.styleEngine.fieldExemplarNote")}</Label>
            <Input id="exemplar-note-input" data-testid="exemplar-input-note" value={exemplarForm.note} placeholder={t("novel.styleEngine.fieldExemplarNotePlaceholder")} disabled={saving} onChange={(e) => setExemplarForm((prev) => ({ ...prev, note: e.target.value }))} />
          </div>
        </div>
      </div>
      <div className="flex items-center gap-2 border-t border-border/70 pt-3">
        <Button type="button" size="sm" data-testid="exemplar-save-btn" disabled={saving} onClick={onSaveExemplar}>
          {saving ? t("novel.styleEngine.savingAction") : t("novel.styleEngine.saveAction")}
        </Button>
        <Button type="button" size="sm" variant="outline" data-testid="exemplar-cancel-btn" disabled={saving} onClick={() => setExemplarForm(emptyExemplarForm())}>
          {t("novel.styleEngine.cancelAction")}
        </Button>
      </div>
    </div>
  )
}

export function StyleEngineExemplarsPanel({
  t, trimmedProjectPath, exemplars, exemplarsLoading, exemplarForm, saving,
  setExemplarForm, onSaveExemplar, onDeleteExemplar,
}: {
  t: StyleEngineTranslate
  trimmedProjectPath: string
  exemplars: StyleExemplar[]
  exemplarsLoading: boolean
  exemplarForm: ExemplarFormState
  saving: boolean
  setExemplarForm: Dispatch<SetStateAction<ExemplarFormState>>
  onSaveExemplar: () => void
  onDeleteExemplar: (exemplar: StyleExemplar) => void
}) {
  return (
    <div data-testid="exemplars-panel" className="subtle-scroll flex min-h-0 flex-1 flex-col overflow-y-auto p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted-foreground">{t("novel.styleEngine.exemplarsSummary", { count: exemplars.length })}</span>
        <Button type="button" size="sm" variant="outline" data-testid="exemplar-new-btn" disabled={!trimmedProjectPath || saving || exemplarsLoading} onClick={() => setExemplarForm(exemplarFormForCreate())}>
          {t("novel.styleEngine.newExemplar")}
        </Button>
      </div>
      {exemplarForm.open ? (
        <ExemplarFormCard t={t} exemplarForm={exemplarForm} saving={saving} setExemplarForm={setExemplarForm} onSaveExemplar={onSaveExemplar} />
      ) : null}
      {exemplarsLoading ? (
        <div className="text-sm text-muted-foreground">{t("novel.styleEngine.loadingExemplars")}</div>
      ) : exemplars.length === 0 ? (
        <EditorialEmptyState
          testId="exemplar-empty"
          className="min-h-0 flex-1"
          icon={<BookOpen className="h-5 w-5" />}
          title={t("novel.styleEngine.tabExemplars")}
          description={t("novel.styleEngine.emptyExemplars")}
        />
      ) : (
        <ul data-testid="exemplar-list" className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          {exemplars.map((ex) => (
            <li key={ex.exemplarId} data-testid="exemplar-item" className="rounded-xl border border-border/75 bg-card p-3.5 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs">
                  <span className="rounded-full bg-primary/10 px-2.5 py-0.5 font-semibold text-primary">{t(MARK_TYPE_LABEL_KEYS[ex.markType])}</span>
                  {ex.chapterId ? <span className="text-muted-foreground">{ex.chapterId}</span> : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button type="button" size="sm" variant="outline" data-testid={`exemplar-edit-${ex.exemplarId}`} disabled={saving} onClick={() => setExemplarForm(exemplarFormForEdit(ex))}>
                    {t("novel.styleEngine.editAction")}
                  </Button>
                  <Button type="button" size="sm" variant="outline" data-testid={`exemplar-delete-${ex.exemplarId}`} disabled={saving} onClick={() => onDeleteExemplar(ex)}>
                    {t("novel.styleEngine.deleteAction")}
                  </Button>
                </div>
              </div>
              <p className="mt-2 whitespace-pre-wrap text-xs leading-5 text-foreground">{ex.text}</p>
              {ex.note ? <p className="mt-1 text-xs text-muted-foreground">{ex.note}</p> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
