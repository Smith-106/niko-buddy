import { useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { SKILL_KIND_LABELS, SKILL_MODE_LABELS, SKILL_STAGE_LABELS, WRITING_SKILL_KIND_OPTIONS, WRITING_SKILL_MODE_OPTIONS, WRITING_SKILL_STAGE_OPTIONS, resolveBuiltinSkillTagDisplayLabel } from "@/lib/novel/skills"
import type { SkillKind, SkillMode, SkillStage } from "@/lib/novel/skills"
import { OptionCheckbox } from "./writing-skill-widgets"

export function toSkillMdFilename(name: string): string {
  const slug = name
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug ? `${slug}.SKILL.md` : "SKILL.md"
}

export interface WritingSkillMdPanelProps {
  open: boolean
  hasSelectedSkill: boolean
  previewMarkdown: string
  previewError: string
  pasteMarkdown: string
  canImport: boolean
  saving: boolean
  onPasteMarkdownChange: (value: string) => void
  onCopyMarkdown: () => void
  onExportMarkdown: () => void
  onImportMarkdownFile: () => void
  onImportMarkdownPaste: () => void
  onClose: () => void
}

export function WritingSkillMdPanel({
  open,
  hasSelectedSkill,
  previewMarkdown,
  previewError,
  pasteMarkdown,
  canImport,
  saving,
  onPasteMarkdownChange,
  onCopyMarkdown,
  onExportMarkdown,
  onImportMarkdownFile,
  onImportMarkdownPaste,
  onClose,
}: WritingSkillMdPanelProps) {
  const { t } = useTranslation()
  if (!open) return null

  return (
    <section
      data-testid="writing-skill-md-panel"
      className="shrink-0 space-y-3 border-t bg-muted/20 px-5 py-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-sm">SKILL.md</span>
        <div className="flex flex-wrap items-center gap-2">
          {hasSelectedSkill ? (
            <>
              <button
                type="button"
                data-testid="writing-skill-md-copy-button"
                onClick={onCopyMarkdown}
                className="rounded-md border px-2.5 py-1 hover:bg-accent"
              >
                {t("skillLibrary.copySkillMd")}
              </button>
              <button
                type="button"
                data-testid="writing-skill-md-download-button"
                onClick={onExportMarkdown}
                className="rounded-md border px-2.5 py-1 hover:bg-accent"
              >
                {t("skillLibrary.exportSkillMd")}
              </button>
            </>
          ) : null}
          <button
            type="button"
            data-testid="writing-skill-md-file-button"
            disabled={!canImport || saving}
            onClick={onImportMarkdownFile}
            className="rounded-md border px-2.5 py-1 hover:bg-accent disabled:opacity-50"
          >
            {t("skillLibrary.importSkillMdFromFile")}
          </button>
          <button
            type="button"
            data-testid="writing-skill-md-close-button"
            onClick={onClose}
            className="rounded-md border px-2.5 py-1 hover:bg-accent"
          >
            {t("skillLibrary.hideSkillMdPreview")}
          </button>
        </div>
      </div>

      {hasSelectedSkill ? (
        previewError ? (
          <div
            data-testid="writing-skill-md-preview-error"
            className="rounded border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive"
          >
            {previewError}
          </div>
        ) : (
          <pre
            data-testid="writing-skill-md-preview"
            className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md border bg-background p-2.5 font-mono text-[0.6875rem] leading-5"
          >
            {previewMarkdown}
          </pre>
        )
      ) : null}

      <div className="space-y-1.5">
        <div className="font-medium">{t("skillLibrary.pasteSkillMdTitle")}</div>
        <textarea
          data-testid="writing-skill-md-paste-input"
          value={pasteMarkdown}
          onChange={(event) => onPasteMarkdownChange(event.target.value)}
          placeholder={t("skillLibrary.pasteSkillMdPlaceholder")}
          className="min-h-[88px] w-full rounded-md border bg-background px-2.5 py-2 font-mono text-[0.6875rem] leading-5 outline-none focus:ring-2 focus:ring-ring"
        />
        <div className="flex justify-end">
          <button
            type="button"
            data-testid="writing-skill-md-paste-submit"
            disabled={!canImport || saving || !pasteMarkdown.trim()}
            onClick={onImportMarkdownPaste}
            className="rounded-md bg-primary px-3 py-1 text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("skillLibrary.applyPasteSkillMd")}
          </button>
        </div>
      </div>
    </section>
  )
}

export function SkillMdActionButtons({
  mdPanelOpen,
  canImport,
  saving,
  onExportMd,
  onCopyMd,
  onTogglePanel,
  onImportMd,
}: {
  mdPanelOpen: boolean
  canImport: boolean
  saving: boolean
  onExportMd: () => void
  onCopyMd: () => void
  onTogglePanel: () => void
  onImportMd: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <button
        type="button"
        data-testid="writing-skill-export-md-button"
        onClick={onExportMd}
        className="rounded-md border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-60"
      >
        {t("skillLibrary.exportSkillMd")}
      </button>
      <button
        type="button"
        data-testid="writing-skill-copy-md-button"
        onClick={onCopyMd}
        className="rounded-md border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-60"
      >
        {t("skillLibrary.copySkillMd")}
      </button>
      <button
        type="button"
        data-testid="writing-skill-toggle-md-panel-button"
        onClick={onTogglePanel}
        className="rounded-md border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-60"
      >
        {mdPanelOpen ? t("skillLibrary.hideSkillMdPreview") : t("skillLibrary.previewSkillMd")}
      </button>
      <button
        type="button"
        data-testid="writing-skill-import-md-button"
        onClick={onImportMd}
        disabled={!canImport || saving}
        className="rounded-md border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-60"
      >
        {t("skillLibrary.importSkillMd")}
      </button>
    </>
  )
}

export function SkillClassificationFields({
  draftKind,
  draftStages,
  draftModes,
  onToggleKind,
  onToggleStage,
  onToggleMode,
}: {
  draftKind: SkillKind[]
  draftStages: SkillStage[]
  draftModes: SkillMode[]
  onToggleKind: (kind: SkillKind) => void
  onToggleStage: (stage: SkillStage) => void
  onToggleMode: (mode: SkillMode) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <div className="grid gap-2 text-sm">
        <span className="font-medium">{t("skillLibrary.kindLabel")}</span>
        <div className="flex flex-wrap gap-2">
          {WRITING_SKILL_KIND_OPTIONS.map((kind) => (
            <OptionCheckbox
              key={kind}
              label={t(`components.novelFinal.runtimeLabels.skillMeta.kinds.${kind}`, {
                defaultValue: SKILL_KIND_LABELS[kind],
              })}
              checked={draftKind.includes(kind)}
              testId={`writing-skill-kind-${kind}`}
              onToggle={() => onToggleKind(kind)}
            />
          ))}
        </div>
      </div>
      <div className="grid gap-2 text-sm">
        <span className="font-medium">{t("skillLibrary.stage")}</span>
        <div className="flex flex-wrap gap-2">
          {WRITING_SKILL_STAGE_OPTIONS.map((stage) => (
            <OptionCheckbox
              key={stage}
              label={t(`components.novelFinal.runtimeLabels.skillMeta.stages.${stage}`, {
                defaultValue: SKILL_STAGE_LABELS[stage],
              })}
              checked={draftStages.includes(stage)}
              testId={`writing-skill-stage-${stage}`}
              onToggle={() => onToggleStage(stage)}
            />
          ))}
        </div>
      </div>
      <div className="grid gap-2 text-sm">
        <span className="font-medium">{t("skillLibrary.mode")}</span>
        <div className="flex flex-wrap gap-2">
          {WRITING_SKILL_MODE_OPTIONS.map((mode) => (
            <OptionCheckbox
              key={mode}
              label={t(`components.novelFinal.runtimeLabels.skillMeta.modes.${mode}`, {
                defaultValue: SKILL_MODE_LABELS[mode],
              })}
              checked={draftModes.includes(mode)}
              testId={`writing-skill-mode-${mode}`}
              onToggle={() => onToggleMode(mode)}
            />
          ))}
        </div>
      </div>
    </>
  )
}

export function SkillTagEditorField({
  tags,
  onChangeTags,
}: {
  tags: string[]
  onChangeTags: (next: string[]) => void
}) {
  const { t } = useTranslation()
  const [tagInput, setTagInput] = useState("")

  function addTag() {
    const trimmed = tagInput.trim()
    if (!trimmed) return
    if (tags.includes(trimmed)) {
      setTagInput("")
      return
    }
    onChangeTags([...tags, trimmed])
    setTagInput("")
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault()
      addTag()
    }
  }

  return (
    <div className="grid gap-2 text-sm">
      <span className="font-medium">{t("skillLibrary.tagsLabel")}</span>
      <div className="flex flex-wrap items-center gap-2">
        {tags.map((tag) => {
          const displayTag = resolveBuiltinSkillTagDisplayLabel(tag, t)
          return (
            <span
              key={tag}
              className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 text-xs"
            >
              {displayTag}
              <button
                type="button"
                onClick={() => onChangeTags(tags.filter((item) => item !== tag))}
                className="inline-flex min-h-6 min-w-6 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
                aria-label={`${t("common.delete")} ${displayTag}`}
              >
                ×
              </button>
            </span>
          )
        })}
        <input
          type="text"
          aria-label={t("skillLibrary.tagsLabel")}
          value={tagInput}
          onChange={(event) => setTagInput(event.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={addTag}
          placeholder={t("skillLibrary.tagPlaceholder")}
          className="flex-1 min-w-[150px] rounded-md border bg-background px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-ring"
        />
      </div>
    </div>
  )
}
