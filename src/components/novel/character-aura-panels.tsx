import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { Copy, PencilLine, Plus, Save, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type { CharacterAura, CharacterAuraGenerationProgress, CharacterAuraResearchFileName } from "@/lib/novel/character"
import { CHARACTER_AURA_RESEARCH_FILES, loadCharacterAuraResearchDocument, loadCharacterAuraSkillDocument } from "@/lib/novel/character"
import { formatOperationError } from "@/lib/format-operation-error"
import { WikiReader } from "@/components/editor/wiki-reader"
import { useWikiStore } from "@/stores/wiki-store"

export type AuraFormState = {
  name: string
  category: string
  sourceNote: string
  corpus: string
  styleDescription: string
  expressionDna: string
  mentalModel: string
  decisionHeuristics: string
  valueAntiPatterns: string
  honestyBoundaries: string
  behaviorRules: string
  boundaries: string
  notes: string
  sourceUrls: string
  localDocumentPaths: string
  generationPrompt: string
  enableWebSearch: boolean
}

export const EMPTY_FORM: AuraFormState = {
  name: "",
  category: "",
  sourceNote: "",
  corpus: "",
  styleDescription: "",
  expressionDna: "",
  mentalModel: "",
  decisionHeuristics: "",
  valueAntiPatterns: "",
  honestyBoundaries: "",
  behaviorRules: "",
  boundaries: "",
  notes: "",
  sourceUrls: "",
  localDocumentPaths: "",
  generationPrompt: "",
  enableWebSearch: false,
}

export function getEmptyAuraPreviewMessage(): string {
  return i18n.t("components.novelB.characterAuraPanels.emptyPreviewMessage")
}

export let EMPTY_AURA_PREVIEW_MESSAGE: string = getEmptyAuraPreviewMessage()
i18n.on?.("languageChanged", () => {
  EMPTY_AURA_PREVIEW_MESSAGE = getEmptyAuraPreviewMessage()
})

export function formFromAura(aura: CharacterAura) {
  return {
    name: aura.name,
    category: aura.category ?? "",
    sourceNote: aura.sourceNote,
    corpus: aura.corpus,
    styleDescription: aura.styleDescription,
    expressionDna: aura.expressionDna ?? aura.styleDescription,
    mentalModel: aura.mentalModel ?? aura.corpus,
    decisionHeuristics: aura.decisionHeuristics ?? aura.behaviorRules,
    valueAntiPatterns: aura.valueAntiPatterns ?? aura.notes,
    honestyBoundaries: aura.honestyBoundaries ?? aura.boundaries,
    behaviorRules: aura.behaviorRules,
    boundaries: aura.boundaries,
    notes: aura.notes,
    sourceUrls: aura.sourceUrls ?? "",
    localDocumentPaths: aura.localDocumentPaths ?? "",
    generationPrompt: aura.generationPrompt ?? "",
    enableWebSearch: aura.webSearchEnabled ?? false,
  }
}

export function buildUpdatePayload(form: AuraFormState) {
  const decisionHeuristics = form.decisionHeuristics.trim()
  const valueAntiPatterns = form.valueAntiPatterns.trim()
  const honestyBoundaries = form.honestyBoundaries.trim()

  return {
    name: form.name.trim(),
    category: form.category.trim(),
    sourceNote: form.sourceNote.trim(),
    corpus: form.corpus.trim(),
    styleDescription: form.styleDescription.trim(),
    behaviorRules: decisionHeuristics || form.behaviorRules.trim(),
    boundaries: honestyBoundaries || form.boundaries.trim(),
    notes: valueAntiPatterns || form.notes.trim(),
    expressionDna: form.expressionDna.trim(),
    mentalModel: form.mentalModel.trim(),
    decisionHeuristics,
    valueAntiPatterns,
    honestyBoundaries,
    sourceUrls: form.sourceUrls.trim(),
    localDocumentPaths: form.localDocumentPaths.trim(),
    generationPrompt: form.generationPrompt.trim(),
    webSearchEnabled: form.enableWebSearch,
  }
}

export function AuraDetails({
  aura,
  badgeLabel,
  onEdit,
  onDelete,
  onFork,
  actionsDisabled = false,
}: {
  aura: CharacterAura
  badgeLabel: string
  onEdit?: () => void
  onDelete?: () => void
  onFork?: () => void
  actionsDisabled?: boolean
}) {
  const { t } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const auraRef = useRef(aura)
  auraRef.current = aura
  const project = useWikiStore((s) => s.project)
  const [skillDocument, setSkillDocument] = useState("")
  const [skillLoading, setSkillLoading] = useState(false)
  const [skillError, setSkillError] = useState("")
  const [researchFile, setResearchFile] = useState<CharacterAuraResearchFileName>("01-writings.md")
  const [researchDocument, setResearchDocument] = useState("")
  const [researchLoading, setResearchLoading] = useState(false)
  const [researchError, setResearchError] = useState("")

  useEffect(() => {
    const currentAura = auraRef.current
    let cancelled = false
    setSkillDocument("")
    setSkillError("")
    if (!currentAura.skillFolder) return
    setSkillLoading(true)
    loadCharacterAuraSkillDocument(currentAura, project?.path)
      .then((document) => {
        if (!cancelled) setSkillDocument(document)
      })
      .catch(() => {
        if (!cancelled) setSkillError(i18n.t("components.novelB.characterAuraPanels.skillDocReadFailed", { path: `${currentAura.skillFolder}/SKILL.md` }))
      })
      .finally(() => {
        if (!cancelled) setSkillLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [aura.id, aura.skillFolder, project?.path])

  useEffect(() => {
    const currentAura = auraRef.current
    let cancelled = false
    setResearchDocument("")
    setResearchError("")
    if (!currentAura.skillFolder) return
    setResearchLoading(true)
    loadCharacterAuraResearchDocument(currentAura, researchFile, project?.path)
      .then((document) => {
        if (!cancelled) setResearchDocument(document)
      })
      .catch((err) => {
        if (!cancelled) setResearchError(formatOperationError(tRef.current, err))
      })
      .finally(() => {
        if (!cancelled) setResearchLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [aura.id, aura.skillFolder, researchFile, project?.path])

  return (
    <div className="rounded-lg border bg-card p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold min-w-0 break-words">{aura.name}</h2>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {onFork && (
            <Button variant="outline" size="sm" data-testid="aura-fork-button" onClick={onFork} disabled={actionsDisabled}>
              <Copy className="mr-2 h-4 w-4 shrink-0" />
              {t("components.novelB.characterAuraPanels.forkButton")}
            </Button>
          )}
          {onEdit && (
            <Button variant="outline" size="sm" onClick={onEdit} disabled={actionsDisabled}>
              <PencilLine className="mr-2 h-4 w-4 shrink-0" />
              {t("components.novelB.characterAuraPanels.editSoulButton")}
            </Button>
          )}
          {onDelete && (
            <Button
              variant="outline"
              size="sm"
              onClick={onDelete}
              disabled={actionsDisabled}
              className="text-destructive hover:text-destructive"
            >
              <Trash2 className="mr-2 h-4 w-4 shrink-0" />
              {t("components.novelB.characterAuraPanels.deleteSoulButton")}
            </Button>
          )}
          <span className="rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground">{badgeLabel}</span>
        </div>
      </div>

      <div className="grid gap-x-6 gap-y-1 md:grid-cols-2">
        <Detail label={t("novel.soul.personCategory")} value={aura.category ?? t("components.novelB.characterAuraPanels.customSoulFallback")} />
        <Detail label={t("novel.soul.folder")} value={aura.skillFolder ?? t("components.novelB.characterAuraPanels.unlinkedFolder")} />
        {!aura.builtIn && (
          <>
            <Detail label={t("novel.soul.aiSearch")} value={aura.webSearchEnabled ? t("components.novelB.characterAuraPanels.aiSearchEnabled") : t("components.novelB.characterAuraPanels.aiSearchDisabled")} />
            <Detail label={t("novel.soul.generatePrompt")} value={aura.generationPrompt ?? ""} />
          </>
        )}
        <Detail label={t("novel.soul.auraNote")} value={aura.sourceNote} />
        <Detail label={t("novel.soul.soulSummary")} value={aura.styleDescription} />
        <Detail label={t("novel.soul.howSpeak")} value={aura.expressionDna ?? aura.styleDescription} />
        <Detail label={t("novel.soul.howThink")} value={aura.mentalModel ?? aura.corpus} />
        <Detail label={t("novel.soul.howDecide")} value={aura.decisionHeuristics ?? aura.behaviorRules} />
        <Detail label={t("novel.soul.howRefuse")} value={aura.valueAntiPatterns ?? aura.notes} />
        <Detail label={t("novel.soul.howLimit")} value={aura.honestyBoundaries ?? aura.boundaries} />
      </div>

      <AuraSkillDocPreview t={t} skillLoading={skillLoading} skillError={skillError} skillDocument={skillDocument} />
      <AuraResearchFilesPreview
        t={t}
        researchFile={researchFile}
        onSelectFile={setResearchFile}
        researchLoading={researchLoading}
        researchError={researchError}
        researchDocument={researchDocument}
      />
    </div>
  )
}

function AuraSkillDocPreview({
  t,
  skillLoading,
  skillError,
  skillDocument,
}: {
  t: ReturnType<typeof useTranslation>["t"]
  skillLoading: boolean
  skillError: string
  skillDocument: string
}) {
  return (
    <div className="mt-5 rounded-md border bg-muted/20 p-4">
      <div className="mb-2 text-sm font-medium">{t("novel.soul.docPreview")}</div>
      {skillLoading && <div className="text-sm text-muted-foreground">{t("novel.soul.readingDoc")}</div>}
      {skillError && <div className="text-sm text-destructive">{skillError}</div>}
      {!skillLoading && !skillError && skillDocument && (
        <div className="max-h-96 overflow-auto rounded-md border bg-background p-3">
          <WikiReader body={skillDocument} />
        </div>
      )}
      {!skillLoading && !skillError && !skillDocument && <div className="text-sm text-muted-foreground">{t("novel.soul.noDoc")}</div>}
    </div>
  )
}

function AuraResearchFilesPreview({
  t,
  researchFile,
  onSelectFile,
  researchLoading,
  researchError,
  researchDocument,
}: {
  t: ReturnType<typeof useTranslation>["t"]
  researchFile: CharacterAuraResearchFileName
  onSelectFile: (file: CharacterAuraResearchFileName) => void
  researchLoading: boolean
  researchError: string
  researchDocument: string
}) {
  return (
    <div className="mt-5 rounded-md border bg-muted/20 p-4">
      <div className="mb-3 text-sm font-medium">{t("novel.soul.researchFiles")}</div>
      <div className="mb-3 flex flex-wrap gap-2">
        {CHARACTER_AURA_RESEARCH_FILES.map((file) => (
          <button
            key={file.fileName}
            type="button"
            onClick={() => onSelectFile(file.fileName)}
            className={`rounded-md border px-2 py-1 text-xs ${researchFile === file.fileName ? "bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-accent"}`}
          >
            {file.label}
          </button>
        ))}
      </div>
      <div className="mb-2 text-xs text-muted-foreground" title={researchFile}>
        {CHARACTER_AURA_RESEARCH_FILES.find((file) => file.fileName === researchFile)?.label ?? researchFile}
      </div>
      {researchLoading && <div className="text-sm text-muted-foreground">{t("novel.soul.readingResearch")}</div>}
      {researchError && <div className="text-sm text-destructive">{researchError}</div>}
      {!researchLoading && !researchError && researchDocument && (
        <div className="max-h-80 overflow-auto rounded-md border bg-background p-3">
          <WikiReader body={researchDocument} />
        </div>
      )}
      {!researchLoading && !researchError && !researchDocument && <div className="text-sm text-muted-foreground">{t("novel.soul.noResearch")}</div>}
    </div>
  )
}

export function CustomAuraForm({
  form,
  setForm,
  onCreate,
  onUpdate,
  onDelete,
  onCancel,
  mode,
  editing,
  isGenerating,
  generationProgress,
}: {
  form: AuraFormState
  setForm: (form: AuraFormState) => void
  onCreate: () => void
  onUpdate: () => void
  onDelete: () => void
  onCancel: () => void
  mode: "create" | "edit"
  editing: boolean
  isGenerating: boolean
  generationProgress: CharacterAuraGenerationProgress | null
}) {
  const { t } = useTranslation()
  const setField = (key: Exclude<keyof AuraFormState, "enableWebSearch">, value: string) => setForm({ ...form, [key]: value })
  const setBooleanField = (key: "enableWebSearch", value: boolean) => setForm({ ...form, [key]: value })

  return (
    <div className="rounded-lg border bg-card p-5">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="text-xl font-semibold">{mode === "edit" ? t("components.novelB.characterAuraPanels.editTitle") : t("components.novelB.characterAuraPanels.createTitle")}</h2>
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={isGenerating}>{t("novel.soul.backToPreview")}</Button>
      </div>

      <div className="space-y-5">
        <section className="rounded-md border bg-muted/10 p-4">
          <h3 className="mb-3 text-sm font-medium">{t("novel.soul.basicSettings")}</h3>
          <div className="grid gap-4">
            <Field label={t("components.novelB.characterAuraPanels.nameLabel")} value={form.name} onChange={(value) => setField("name", value)} />
            <Field label={t("novel.soul.personCategory")} value={form.category} onChange={(value) => setField("category", value)} />
          </div>
        </section>

        <section className="rounded-md border bg-muted/10 p-4">
          <h3 className="mb-2 text-sm font-medium">{t("novel.soul.generateSettings")}</h3>
          <p className="mb-3 text-xs text-muted-foreground">
            {t("components.novelB.characterAuraPanels.generateSettingsHint")}
          </p>
          <div className="grid gap-4">
            <TextField
              label={t("novel.soul.generatePrompt")}
              helper={t("components.novelB.characterAuraPanels.generatePromptHelper")}
              value={form.generationPrompt}
              onChange={(value) => setField("generationPrompt", value)}
            />
            <label className="flex items-start gap-3 rounded-md border bg-background/70 px-3 py-3 text-sm">
              <input
                type="checkbox"
                className="mt-1 h-4 w-4 rounded border"
                checked={form.enableWebSearch}
                onChange={(event) => setBooleanField("enableWebSearch", event.target.checked)}
              />
              <span className="space-y-1">
                <span className="block font-medium">{t("novel.soul.enableAiSearch")}</span>
                <span className="block text-xs leading-5 text-muted-foreground">
                  {t("components.novelB.characterAuraPanels.aiSearchDescription")}
                </span>
              </span>
            </label>
          </div>
        </section>

        {mode === "create" && <AuraFlowPreviewSection t={t} generationProgress={generationProgress} />}
        {mode === "edit" ? (
          <AuraEditContentSections t={t} form={form} setField={setField} />
        ) : (
          <AuraCreateImportSection t={t} form={form} setField={setField} />
        )}
      </div>

      <div className="mt-4 flex gap-2">
        <Button
          onClick={mode === "edit" ? onUpdate : onCreate}
          disabled={!form.name.trim() || (mode === "edit" && !editing) || isGenerating}
        >
          {mode === "edit" ? <Save className="mr-2 h-4 w-4 shrink-0" /> : <Plus className="mr-2 h-4 w-4 shrink-0" />}
          {mode === "edit"
            ? t("components.novelB.characterAuraPanels.saveChanges")
            : isGenerating
              ? `${t("components.novelB.characterAuraPanels.generatingSoul")}${generationProgress ? `（${generationProgress.step}/${generationProgress.total}）` : ""}`
              : t("components.novelB.characterAuraPanels.generateFromSource")}
        </Button>
        {mode === "edit" && editing && (
          <Button variant="outline" onClick={onDelete} disabled={isGenerating}>
            <Trash2 className="mr-2 h-4 w-4 shrink-0" />
            {t("components.novelB.characterAuraPanels.deleteButton")}
          </Button>
        )}
      </div>
    </div>
  )
}

function AuraFlowPreviewSection({
  t,
  generationProgress,
}: {
  t: ReturnType<typeof useTranslation>["t"]
  generationProgress: CharacterAuraGenerationProgress | null
}) {
  return (
    <section className="rounded-md border bg-muted/10 p-4">
      <h3 className="mb-2 text-sm font-medium">{t("novel.soul.flowPreview")}</h3>
      <p className="mb-3 text-xs leading-5 text-muted-foreground">
        {t("components.novelB.characterAuraPanels.flowPreviewDescription")}
      </p>
      {generationProgress ? (
        <div className="rounded-md border bg-background/80 p-3">
          <div className="text-sm font-medium">
            {generationProgress.stage}（{generationProgress.step}/{generationProgress.total}）
          </div>
          <div className="mt-2 text-sm text-muted-foreground">{generationProgress.detail}</div>
          {generationProgress.researchFileName && (
            <div className="mt-2 text-xs text-muted-foreground">
              {t("components.novelB.characterAuraPanels.currentResearchFilePrefix")}{generationProgress.researchFileName}
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-md border border-dashed bg-background/50 px-3 py-3 text-sm text-muted-foreground">
          {t("components.novelB.characterAuraPanels.flowPreviewOrderHint")}
        </div>
      )}
    </section>
  )
}

function AuraEditContentSections({
  t,
  form,
  setField,
}: {
  t: ReturnType<typeof useTranslation>["t"]
  form: AuraFormState
  setField: (key: Exclude<keyof AuraFormState, "enableWebSearch">, value: string) => void
}) {
  return (
    <>
      <section className="rounded-md border bg-muted/10 p-4">
        <h3 className="mb-2 text-sm font-medium">{t("novel.soul.currentInfo")}</h3>
        <p className="mb-3 text-xs text-muted-foreground">{t("novel.soul.editHint")}</p>
        <div className="grid gap-4 md:grid-cols-2">
          <TextField label={t("novel.soul.auraNote")} value={form.sourceNote} onChange={(value) => setField("sourceNote", value)} />
          <TextField label={t("novel.soul.soulSummary")} value={form.styleDescription} onChange={(value) => setField("styleDescription", value)} />
          <TextField label={t("novel.soul.howSpeak")} value={form.expressionDna} onChange={(value) => setField("expressionDna", value)} />
          <TextField label={t("novel.soul.howThink")} value={form.mentalModel} onChange={(value) => setField("mentalModel", value)} />
          <TextField label={t("novel.soul.howDecide")} value={form.decisionHeuristics} onChange={(value) => setField("decisionHeuristics", value)} />
          <TextField label={t("novel.soul.howRefuse")} value={form.valueAntiPatterns} onChange={(value) => setField("valueAntiPatterns", value)} />
          <TextField label={t("novel.soul.howLimit")} value={form.honestyBoundaries} onChange={(value) => setField("honestyBoundaries", value)} />
          <TextField label={t("novel.soul.sourceSummary")} value={form.corpus} onChange={(value) => setField("corpus", value)} />
        </div>
      </section>

      <section className="rounded-md border bg-muted/10 p-4">
        <h3 className="mb-2 text-sm font-medium">{t("novel.soul.sourceIndex")}</h3>
        <p className="mb-3 text-xs text-muted-foreground">{t("novel.soul.sourceMaintainHint")}</p>
        <div className="grid gap-4 md:grid-cols-2">
          <TextField label={t("novel.soul.webSourceUrl")} helper={t("components.novelB.characterAuraPanels.webSourceUrlHelper")} value={form.sourceUrls} onChange={(value) => setField("sourceUrls", value)} />
          <TextField label={t("novel.soul.localDocPath")} helper={t("components.novelB.characterAuraPanels.localDocPathHelper")} value={form.localDocumentPaths} onChange={(value) => setField("localDocumentPaths", value)} />
        </div>
      </section>
    </>
  )
}

function AuraCreateImportSection({
  t,
  form,
  setField,
}: {
  t: ReturnType<typeof useTranslation>["t"]
  form: AuraFormState
  setField: (key: Exclude<keyof AuraFormState, "enableWebSearch">, value: string) => void
}) {
  return (
    <section className="rounded-md border bg-muted/10 p-4">
      <h3 className="mb-2 text-sm font-medium">{t("novel.soul.importSettings")}</h3>
      <p className="mb-3 text-xs text-muted-foreground">{t("novel.soul.importHint")}</p>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="md:col-span-2">
          <TextField label={t("novel.soul.sourceText")} value={form.corpus} onChange={(value) => setField("corpus", value)} />
        </div>
        <TextField label={t("novel.soul.webSourceUrl")} helper={t("components.novelB.characterAuraPanels.webSourceUrlHelper")} value={form.sourceUrls} onChange={(value) => setField("sourceUrls", value)} />
        <TextField label={t("novel.soul.localDocPath")} helper={t("components.novelB.characterAuraPanels.localDocPathHelper")} value={form.localDocumentPaths} onChange={(value) => setField("localDocumentPaths", value)} />
      </div>
    </section>
  )
}

function Detail({ label, value }: { label: string; value: string }) {
  const { t } = useTranslation()
  return (
    <div className="mb-3">
      <div className="text-sm font-medium">{label}</div>
      <div className="mt-1 whitespace-pre-wrap text-sm leading-6 text-muted-foreground">{value || t("components.novelB.characterAuraPanels.notFilled")}</div>
    </div>
  )
}

function Field({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <div>
      <Label>{label}</Label>
      <Input className="mt-1" value={value} onChange={(event) => onChange(event.target.value)} />
    </div>
  )
}

function TextField({
  label,
  helper,
  value,
  onChange,
}: {
  label: string
  helper?: string
  value: string
  onChange: (value: string) => void
}) {
  const fieldId = useId()
  return (
    <div>
      <Label htmlFor={fieldId}>{label}</Label>
      {helper && <div className="mt-1 text-xs text-muted-foreground">{helper}</div>}
      <textarea
        id={fieldId}
        className="mt-1 min-h-20 w-full rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  )
}
