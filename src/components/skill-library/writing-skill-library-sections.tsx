import type { TFunction } from "i18next"
import { BookOpen } from "lucide-react"
import type { ImportResult } from "@/lib/novel/export-kit"
import { resolveBuiltinWritingSkillDisplayName, resolveRouteCategoryDisplayName } from "@/lib/novel/skills"
import type { UserSkill, UserSkillConfig } from "@/lib/novel/skills"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { SkillPackPanel } from "@/components/skills/SkillPackPanel"
import { toggleValue } from "./writing-skill-helpers"
import {
  SkillClassificationFields,
  SkillMdActionButtons,
  SkillTagEditorField,
} from "./writing-skill-md-panel"
import type { WritingSkillDraftState } from "./use-writing-skill-draft"

export interface WritingSkillLibraryLabels {
  emptySkillsHint: string
  linkedBadge: string
  participateAiChat: string
  exportBtn: string
  cloneEditableBtn: string
  deleteBtn: string
  categoryLabel: string
  reloadLinkedBtn: string
  linkedRealtimeNotice: string
  savingBtn: string
  saveBtn: string
  bundleDestHint: string
  chooseBundleBtn: string
}

interface WritingSkillEmptyStateProps {
  canImport: boolean
  saving: boolean
  emptyHint: string
  t: TFunction
  onImportMdFile: () => void
  onToggleMdPanel: () => void
}

/** 渲染尚未创建任何写作技能时的空态卡片与导入入口。 */
export function WritingSkillEmptyState({
  canImport,
  saving,
  emptyHint,
  t,
  onImportMdFile,
  onToggleMdPanel,
}: WritingSkillEmptyStateProps) {
  return (
    <EditorialEmptyState
      className="min-h-full"
      icon={<BookOpen className="h-5 w-5" />}
      title={emptyHint}
      primaryAction={canImport ? {
        label: t("skillLibrary.importSkillMd"),
        onClick: onImportMdFile,
        disabled: saving,
        testId: "writing-skill-import-md-empty-button",
      } : undefined}
      secondaryAction={canImport ? {
        label: t("skillLibrary.pasteSkillMdTitle"),
        onClick: onToggleMdPanel,
        testId: "writing-skill-toggle-md-panel-empty-button",
      } : undefined}
    />
  )
}

interface WritingSkillEditorHeaderProps {
  selectedSkill: UserSkill
  isLinkedSkill: boolean
  selectedEnabled: boolean
  mdPanelOpen: boolean
  hasProject: boolean
  canImport: boolean
  saving: boolean
  labels: WritingSkillLibraryLabels
  t: TFunction
  onToggleEnabled: (enabled: boolean) => void
  onExportSkill: () => void
  onExportSkillMd: () => void
  onCopySkillMd: () => void
  onToggleMdPanel: () => void
  onImportSkillMdFile: () => void
  onCloneAsEditable: () => void
  onDeleteSkill: () => void
}

/** 渲染写作技能编辑区顶栏（标题、引用徽标、启用开关与操作按钮）。 */
function WritingSkillEditorHeader({
  selectedSkill,
  isLinkedSkill,
  selectedEnabled,
  mdPanelOpen,
  hasProject,
  canImport,
  saving,
  labels,
  t,
  onToggleEnabled,
  onExportSkill,
  onExportSkillMd,
  onCopySkillMd,
  onToggleMdPanel,
  onImportSkillMdFile,
  onCloneAsEditable,
  onDeleteSkill,
}: WritingSkillEditorHeaderProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        <div>
          <div className="text-sm text-muted-foreground">{t("skillLibrary.projectWritingSkill")}</div>
          <h2 className="text-xl font-semibold">{resolveBuiltinWritingSkillDisplayName(selectedSkill, t)}</h2>
        </div>
        {isLinkedSkill ? (
          <span className="rounded bg-info/15 px-2 py-0.5 text-xs text-info-foreground">{labels.linkedBadge}</span>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex min-h-6 cursor-pointer items-center gap-2 text-sm text-muted-foreground">
          <input
            data-testid="writing-skill-enabled-checkbox"
            type="checkbox"
            checked={selectedEnabled}
            onChange={(event) => onToggleEnabled(event.target.checked)}
            className="h-4 w-4 accent-primary"
            disabled={saving}
          />
          {labels.participateAiChat}
        </label>
        <button
          type="button"
          onClick={onExportSkill}
          className="rounded-md border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-60"
        >
          {labels.exportBtn}
        </button>
        <SkillMdActionButtons
          mdPanelOpen={mdPanelOpen}
          canImport={canImport}
          saving={saving}
          onExportMd={onExportSkillMd}
          onCopyMd={onCopySkillMd}
          onTogglePanel={onToggleMdPanel}
          onImportMd={onImportSkillMdFile}
        />
        {(isLinkedSkill || selectedSkill.source === "built-in") ? (
          <button
            type="button"
            data-testid="writing-skill-clone-editable-button"
            onClick={onCloneAsEditable}
            disabled={!hasProject || saving}
            className="rounded-md border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-60"
          >
            {labels.cloneEditableBtn}
          </button>
        ) : null}
        <button
          data-testid="writing-skill-delete-button"
          type="button"
          onClick={onDeleteSkill}
          disabled={!hasProject || saving}
          className="rounded-md border px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10 disabled:opacity-60"
        >
          {labels.deleteBtn}
        </button>
      </div>
    </div>
  )
}

interface WritingSkillRuleBodyFieldProps {
  isLinkedSkill: boolean
  draftContent: string
  linkedPath?: string
  labels: WritingSkillLibraryLabels
  t: TFunction
  onReloadLinkedContent: () => void
  onChangeContent: (next: string) => void
}

/** 渲染规则正文区域（外链只读重载模式或本地可编辑模式）。 */
function WritingSkillRuleBodyField({
  isLinkedSkill,
  draftContent,
  linkedPath,
  labels,
  t,
  onReloadLinkedContent,
  onChangeContent,
}: WritingSkillRuleBodyFieldProps) {
  if (isLinkedSkill) {
    return (
      <div className="grid gap-1.5 text-sm">
        <div className="flex items-center justify-between">
          <span className="font-medium">{t("skillLibrary.ruleBody")}</span>
          <button
            type="button"
            onClick={onReloadLinkedContent}
            className="rounded-md border px-2 py-1 text-xs hover:bg-accent"
          >
            {labels.reloadLinkedBtn}
          </button>
        </div>
        <div className="rounded-md border border-info/40 bg-info/12 px-3 py-2 text-xs text-info-foreground">
          {labels.linkedRealtimeNotice}
        </div>
        <textarea
          readOnly
          value={draftContent}
          className="min-h-[420px] resize-y rounded-md border bg-muted px-3 py-2 font-mono text-xs leading-5 outline-none"
        />
        {linkedPath ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground min-w-0">
            <span className="shrink-0">{t("skillLibrary.refPath")}</span>
            <code className="truncate min-w-0 rounded bg-muted px-1.5 py-0.5">{linkedPath}</code>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <label className="grid gap-1.5 text-sm">
      <span className="font-medium">{t("skillLibrary.ruleBody")}</span>
      <textarea
        data-testid="writing-skill-content-input"
        value={draftContent}
        onChange={(event) => onChangeContent(event.target.value)}
        className="min-h-[420px] rounded-md border bg-background px-3 py-2 font-mono text-xs leading-5 outline-none focus:ring-2 focus:ring-ring"
      />
    </label>
  )
}

export interface WritingSkillEditorFormProps {
  config: UserSkillConfig | null
  selectedSkill: UserSkill
  selectedEnabled: boolean
  draft: WritingSkillDraftState
  draftDirty: boolean
  canSaveDraft: boolean
  mdPanelOpen: boolean
  hasProject: boolean
  saving: boolean
  message: string
  labels: WritingSkillLibraryLabels
  t: TFunction
  onToggleEnabled: (enabled: boolean) => void
  onExportSkill: () => void
  onExportSkillMd: () => void
  onCopySkillMd: () => void
  onToggleMdPanel: () => void
  onImportSkillMdFile: () => void
  onCloneAsEditable: () => void
  onDeleteSkill: () => void
  onReloadLinkedContent: () => void
  onSaveSkill: () => void
}

/** 渲染写作技能元信息字段（名称、描述、分类、类型/阶段/模式、优先级与标签）。 */
function WritingSkillMetaFields({
  config,
  draft,
  categoryLabel,
  t,
}: {
  config: UserSkillConfig | null
  draft: WritingSkillDraftState
  categoryLabel: string
  t: TFunction
}) {
  const { draftName, draftDescription, draftContent, draftKind, draftStages, draftModes, draftPriority, draftTags, draftCategoryId, updateDraftDirty } = draft
  return (
    <>
      <div className="grid w-full gap-3 md:grid-cols-2">
        <label className="grid gap-1.5 text-sm">
          <span className="font-medium">{t("skillLibrary.skillNameLabel")}</span>
          <input
            data-testid="writing-skill-name-input"
            value={draftName}
            onChange={(event) => { const next = event.target.value; draft.setDraftName(next); updateDraftDirty(next) }}
            className="rounded-md border bg-background px-3 py-2 outline-none focus:ring-2 focus:ring-ring"
          />
        </label>

        <label className="grid gap-1.5 text-sm">
          <span className="font-medium">{categoryLabel}</span>
          <select
            value={draftCategoryId}
            onChange={(event) => {
              const next = event.target.value
              draft.setDraftCategoryId(next)
              updateDraftDirty(draftName, draftDescription, draftContent, draftKind, draftStages, draftModes, draftPriority, draftTags, next)
            }}
            className="rounded-md border bg-background px-3 py-2 outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="">{t("skillLibrary.uncategorized")}</option>
            {config?.categories.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {resolveRouteCategoryDisplayName(cat, t)}
              </option>
            ))}
          </select>
        </label>

        <label className="grid gap-1.5 text-sm md:col-span-2">
          <span className="font-medium">{t("skillLibrary.description")}</span>
          <input
            data-testid="writing-skill-description-input"
            value={draftDescription}
            onChange={(event) => { const next = event.target.value; draft.setDraftDescription(next); updateDraftDirty(draftName, next) }}
            className="rounded-md border bg-background px-3 py-2 outline-none focus:ring-2 focus:ring-ring"
          />
        </label>
      </div>

      <SkillClassificationFields
        draftKind={draftKind}
        draftStages={draftStages}
        draftModes={draftModes}
        onToggleKind={(kind) => { const next = toggleValue(draftKind, kind); draft.setDraftKind(next); updateDraftDirty(draftName, draftDescription, draftContent, next) }}
        onToggleStage={(stage) => { const next = toggleValue(draftStages, stage); draft.setDraftStages(next); updateDraftDirty(draftName, draftDescription, draftContent, draftKind, next) }}
        onToggleMode={(mode) => { const next = toggleValue(draftModes, mode); draft.setDraftModes(next); updateDraftDirty(draftName, draftDescription, draftContent, draftKind, draftStages, next) }}
      />

      <label className="grid gap-1.5 text-sm">
        <span className="font-medium">{t("skillLibrary.priority")}</span>
        <input
          type="number"
          min={1}
          max={100}
          value={draftPriority}
          onChange={(event) => {
            const value = parseInt(event.target.value, 10)
            const next = isNaN(value) ? 50 : Math.max(1, Math.min(100, value))
            draft.setDraftPriority(next)
            updateDraftDirty(draftName, draftDescription, draftContent, draftKind, draftStages, draftModes, next)
          }}
          className="w-32 rounded-md border bg-background px-3 py-2 outline-none focus:ring-2 focus:ring-ring"
        />
      </label>

      <SkillTagEditorField
        tags={draftTags}
        onChangeTags={(next) => {
          draft.setDraftTags(next)
          updateDraftDirty(draftName, draftDescription, draftContent, draftKind, draftStages, draftModes, draftPriority, next)
        }}
      />
    </>
  )
}

/** 渲染单个写作技能的完整编辑表单。 */
export function WritingSkillEditorForm(props: WritingSkillEditorFormProps) {
  const { draft, labels, t } = props
  return (
    <div className="flex w-full min-w-0 flex-col gap-4">
      <WritingSkillEditorHeader
        selectedSkill={props.selectedSkill}
        isLinkedSkill={draft.isLinkedSkill}
        selectedEnabled={props.selectedEnabled}
        mdPanelOpen={props.mdPanelOpen}
        hasProject={props.hasProject}
        canImport={Boolean(props.config && props.hasProject)}
        saving={props.saving}
        labels={labels}
        t={t}
        onToggleEnabled={props.onToggleEnabled}
        onExportSkill={props.onExportSkill}
        onExportSkillMd={props.onExportSkillMd}
        onCopySkillMd={props.onCopySkillMd}
        onToggleMdPanel={props.onToggleMdPanel}
        onImportSkillMdFile={props.onImportSkillMdFile}
        onCloneAsEditable={props.onCloneAsEditable}
        onDeleteSkill={props.onDeleteSkill}
      />
      <WritingSkillMetaFields config={props.config} draft={draft} categoryLabel={labels.categoryLabel} t={t} />
      <WritingSkillRuleBodyField
        isLinkedSkill={draft.isLinkedSkill}
        draftContent={draft.draftContent}
        linkedPath={props.selectedSkill.linkedPath}
        labels={labels}
        t={t}
        onReloadLinkedContent={props.onReloadLinkedContent}
        onChangeContent={(next) => {
          draft.setDraftContent(next)
          draft.updateDraftDirty(draft.draftName, draft.draftDescription, next)
        }}
      />
      <div className="flex items-center gap-3">
        <button
          data-testid="writing-skill-save-button"
          type="button"
          onClick={props.onSaveSkill}
          disabled={!props.canSaveDraft}
          className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:cursor-not-allowed disabled:opacity-60"
        >
          {props.saving ? labels.savingBtn : labels.saveBtn}
        </button>
        {props.message ? (
          <span className="text-sm text-muted-foreground">{props.message}</span>
        ) : props.draftDirty ? (
          <span className="text-sm text-warning-foreground">{t("skillLibrary.unsaved")}</span>
        ) : null}
      </div>
    </div>
  )
}

interface WritingSkillPackSectionProps {
  config: UserSkillConfig
  categoryId: string
  bundleDestRoot: string | null
  projectPath: string
  bundleRefreshToken: number
  labels: WritingSkillLibraryLabels
  t: TFunction
  onOpenBundleImport: () => void
  onExportSkillBundle?: () => void
  onPackImported: (result: ImportResult) => void
}

/** 渲染底部技能包导入与离线交换面板（带高度上限防止挤压主编辑区）。 */
export function WritingSkillPackSection({
  config,
  categoryId,
  bundleDestRoot,
  projectPath,
  bundleRefreshToken,
  labels,
  t,
  onOpenBundleImport,
  onExportSkillBundle,
  onPackImported,
}: WritingSkillPackSectionProps) {
  return (
    <div
      className="max-h-[38vh] shrink-0 overflow-y-auto border-t px-5 py-3"
      data-testid="skill-pack-section"
    >
      <div className="w-full min-w-0 space-y-3">
        <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-2">
          <div className="min-w-0">
            <div className="text-sm font-medium">{t("skillLibrary.importPack")}</div>
            <div className="truncate text-xs text-muted-foreground">{labels.bundleDestHint}</div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {onExportSkillBundle ? (
              <button
                type="button"
                data-testid="skill-bundle-export-open"
                className="shrink-0 rounded border px-3 py-1.5 text-sm hover:bg-accent"
                onClick={onExportSkillBundle}
              >
                {t("skillLibrary.exportBundleBtn")}
              </button>
            ) : null}
            <button
              type="button"
              data-testid="skill-bundle-import-open"
              className="shrink-0 rounded border px-3 py-1.5 text-sm"
              onClick={onOpenBundleImport}
            >
              {labels.chooseBundleBtn}
            </button>
          </div>
        </div>
        <div className="rounded-md border">
          <SkillPackPanel
            skills={config.skills}
            categoryId={categoryId}
            onImported={onPackImported}
            bundleDestRoot={bundleDestRoot}
            projectPath={projectPath}
            bundleRefreshToken={bundleRefreshToken}
          />
        </div>
      </div>
    </div>
  )
}
