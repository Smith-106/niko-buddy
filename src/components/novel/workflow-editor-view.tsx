/**
 * workflow-editor-view.tsx — 项目工作流配置编辑台 + 只读模板/运行账本视图。
 *
 * ## 职责
 *   1. 编辑并持久化 `<projectPath>/.novel/workflow-config.json`（档位覆写、加厚阶段开关、
 *      Track B 技能阶段/钩子禁用、大纲模板补充规则/自定义章节字段，支持保存与恢复默认）；
 *   2. P0 一致性硬门（`consistencyHardGateLocked`）UI 只读锁定，不可关闭；
 *   3. 保留内置工作流模板只读登记清单与 `.novel/run-events.jsonl` 只读事件账本展示
 *      （BG-W4-03：严禁向 `run-events.jsonl` 写入或追加任何记录）。
 *
 * @license MIT © Niko Buddy
 */

import { type Dispatch, type SetStateAction, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { GitBranch, Loader2, Lock, Network, RotateCcw, Save, ScrollText, SlidersHorizontal } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useStudioTabs } from "@/components/ui/studio-tabs"
import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import { useWikiStore } from "@/stores/wiki-store"
import { toErrorMessage } from "@/lib/utils"
import { loadInteractiveGraph, type InteractiveStoryGraph } from "@/lib/novel/export-kit"
import { BUILTIN_WORKFLOW_HOOK_IDS, WORKFLOW_SKILL_STAGES, createDefaultWorkflowConfig, createFsRunEventLedgerStoreDeps, groupWorkflowTemplates, listWorkflowTemplateRegistry, loadRunEventLedgerStore, loadWorkflowConfig, resetWorkflowConfig, saveWorkflowConfig, type RunEventLedger, type WorkflowConfig, type WorkflowConfigInput, type WorkflowTemplateEntry, type WorkflowTemplateGroup } from "@/lib/novel/pipeline"
import type { NovelSkillStage } from "@/lib/novel/skills"
import { ReportCallout, ReportPage, ReportSection } from "./report-page"
import type { StageToggleValue, WorkflowDraftForm } from "./workflow-canvas-helpers"
import { WorkflowDagCanvas } from "./workflow-dag-canvas"

const EVENT_KIND_LABEL: Record<string, string> = {
  "gate-run": "门控运行",
  retrieval: "检索",
  generate: "生成",
  accept: "接受",
  retry: "重试",
  quota: "配额",
  "kb-rebuild": "重建资料",
  error: "出错",
  stage: "阶段",
}

const EVENT_ACTOR_LABEL: Record<string, string> = {
  system: "系统",
  writer: "写手",
  critic: "审稿",
  reviser: "修订",
  arbiter: "仲裁",
  judge: "裁决",
  user: "用户",
}

const STAGE_LABEL_KEYS: Record<NovelSkillStage, string> = {
  pre_outline_soft_gate: "novel.workflowEditor.stage_pre_outline_soft_gate",
  pre_write_prompt: "novel.workflowEditor.stage_pre_write_prompt",
  post_draft_light_check: "novel.workflowEditor.stage_post_draft_light_check",
  pre_six_dim_review: "novel.workflowEditor.stage_pre_six_dim_review",
  post_gate_literary_polish: "novel.workflowEditor.stage_post_gate_literary_polish",
}

const BUILTIN_HOOK_SET = new Set<string>(BUILTIN_WORKFLOW_HOOK_IDS)

type WorkflowViewTab = "form" | "dag" | "film"

const WORKFLOW_VIEW_TABS: readonly WorkflowViewTab[] = ["form", "dag", "film"]
const WORKFLOW_TAB_ITEMS = [
  { id: "form", testId: "workflow-tab-form", icon: SlidersHorizontal, labelKey: "novel.workflowEditor.tabForm", defaultValue: "表单配置" },
  { id: "dag", testId: "workflow-tab-dag", icon: Network, labelKey: "novel.workflowEditor.tabDag", defaultValue: "DAG 拓扑" },
  { id: "film", testId: "workflow-tab-film", icon: GitBranch, labelKey: "novel.workflowEditor.tabFilm", defaultValue: "互动影游画布" },
] as const

export type { StageToggleValue, WorkflowDraftForm }

export interface RecentWorkflowEvent {
  readonly seq: number
  readonly eventId: string
  readonly kind: string
  readonly actor: string
  readonly ts: string
}

export interface WorkflowSnapshot {
  readonly templates: readonly WorkflowTemplateEntry[]
  readonly groups: readonly WorkflowTemplateGroup[]
  readonly ledgerEventCount: number
  readonly recentEvents: readonly RecentWorkflowEvent[]
  /** null = 账本读取正常（含文件缺失的空账本）；非 null = 损坏行原文。 */
  readonly ledgerError: string | null
  /** 可选：测试/预览注入工作流配置，跳过磁盘加载。 */
  readonly workflowConfig?: WorkflowConfig
}

function formatStageToggleValue(value: boolean | undefined): StageToggleValue {
  if (value === true) return "enabled"
  if (value === false) return "disabled"
  return "inherit"
}

function parseStageToggleValue(raw: string): boolean | undefined {
  if (raw === "enabled") return true
  if (raw === "disabled") return false
  return undefined
}

function splitListInput(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function toggleListItem<T extends string>(list: readonly T[], item: T): T[] {
  return list.includes(item) ? list.filter((entry) => entry !== item) : [...list, item]
}

function toDraftForm(config: WorkflowConfig): WorkflowDraftForm {
  return {
    workflowModeOverride: config.workflowModeOverride ?? "",
    consensusEnabled: formatStageToggleValue(config.stageSettings.consensusEnabled),
    literaryPolishAfterGate: formatStageToggleValue(config.stageSettings.literaryPolishAfterGate),
    disabledSkillStages: [...config.disabledSkillStages],
    disabledHookIds: config.disabledHookIds.filter((id) => BUILTIN_HOOK_SET.has(id)),
    customDisabledHookIdsText: config.disabledHookIds.filter((id) => !BUILTIN_HOOK_SET.has(id)).join(", "),
    chapterExtraInstructions: config.templateOverrides.chapterExtraInstructions ?? "",
    volumeExtraInstructions: config.templateOverrides.volumeExtraInstructions ?? "",
    customChapterSectionsText: (config.templateOverrides.customChapterSections ?? []).join(", "),
    customVolumeSectionsText: (config.templateOverrides.customVolumeSections ?? []).join(", "),
    updatedAt: config.updatedAt,
  }
}

function draftToConfigInput(draft: WorkflowDraftForm): WorkflowConfigInput {
  return {
    workflowModeOverride: draft.workflowModeOverride || null,
    stageSettings: {
      consensusEnabled: parseStageToggleValue(draft.consensusEnabled),
      literaryPolishAfterGate: parseStageToggleValue(draft.literaryPolishAfterGate),
    },
    disabledSkillStages: draft.disabledSkillStages,
    disabledHookIds: [
      ...draft.disabledHookIds,
      ...splitListInput(draft.customDisabledHookIdsText),
    ],
    templateOverrides: {
      chapterExtraInstructions: draft.chapterExtraInstructions,
      volumeExtraInstructions: draft.volumeExtraInstructions,
      customChapterSections: splitListInput(draft.customChapterSectionsText),
      customVolumeSections: splitListInput(draft.customVolumeSectionsText),
    },
    consistencyHardGateLocked: true,
  }
}

/**
 * 装载：模板注册表（同步纯函数）+ 运行事件账本（磁盘，严格只读）。
 * 账本损坏 → ledgerError 落原文，模板区不受影响。
 */
export async function loadWorkflowSnapshot(projectPath: string): Promise<WorkflowSnapshot> {
  const templates = listWorkflowTemplateRegistry()
  const groups = groupWorkflowTemplates(templates)
  try {
    const ledger: RunEventLedger = await loadRunEventLedgerStore(
      createFsRunEventLedgerStoreDeps(),
      projectPath,
    )
    const events = ledger.events
    return {
      templates,
      groups,
      ledgerEventCount: events.length,
      recentEvents: events
        .slice(-5)
        .reverse()
        .map((event) => ({
          seq: event.seq,
          eventId: event.eventId,
          kind: event.kind,
          actor: event.actor,
          ts: event.ts,
        })),
      ledgerError: null,
    }
  } catch (err) {
    return {
      templates,
      groups,
      ledgerEventCount: 0,
      recentEvents: [],
      ledgerError: toErrorMessage(err),
    }
  }
}

export interface WorkflowEditorViewProps {
  /** 项目根路径（配置读写 `.novel/workflow-config.json` 与只读账本 `.novel/run-events.jsonl`）。 */
  readonly projectPath: string
  /** 显式注入快照（测试/预览优先；提供后跳过磁盘装载）。 */
  readonly snapshot?: WorkflowSnapshot | null
}

function WorkflowConfigFormSection({
  draft,
  setDraft,
  saving,
  statusMessage,
  actionError,
  onSaveConfig,
  onResetConfig,
}: {
  readonly draft: WorkflowDraftForm
  readonly setDraft: Dispatch<SetStateAction<WorkflowDraftForm>>
  readonly saving: boolean
  readonly statusMessage: string | null
  readonly actionError: string | null
  readonly onSaveConfig: () => void
  readonly onResetConfig: () => void
}) {
  const { t } = useTranslation()
  return (
    <ReportSection testId="workflow-config-section" title={t("novel.workflowEditor.configSectionTitle")}>
      <div
        data-testid="workflow-p0-consistency-locked"
        className="flex items-start justify-between gap-3 rounded-md border border-border bg-muted/40 px-3 py-2"
      >
        <div className="space-y-0.5">
          <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <Lock className="h-3.5 w-3.5" />
            {t("novel.workflowEditor.p0LockedTitle")}
          </p>
          <p className="text-xs text-muted-foreground">{t("novel.workflowEditor.p0LockedDesc")}</p>
        </div>
        <input
          type="checkbox"
          data-testid="workflow-p0-consistency-checkbox"
          aria-label={t("novel.workflowEditor.p0LockedTitle")}
          checked
          disabled
          readOnly
          className="mt-1 h-4 w-4 cursor-not-allowed accent-primary"
        />
      </div>

      <div className="grid gap-3 pt-1 md:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor="workflow-mode-select" className="text-xs font-medium">
            {t("novel.workflowEditor.modeLabel")}
          </Label>
          <select
            id="workflow-mode-select"
            data-testid="workflow-mode-select"
            value={draft.workflowModeOverride}
            onChange={(e) => setDraft((prev) => ({ ...prev, workflowModeOverride: e.target.value as "" | AiWorkflowMode }))}
            className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
          >
            <option value="">{t("novel.workflowEditor.modeInherit")}</option>
            <option value="fast">{t("novel.workflowEditor.modeFast")}</option>
            <option value="standard">{t("novel.workflowEditor.modeStandard")}</option>
            <option value="strict">{t("novel.workflowEditor.modeStrict")}</option>
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="workflow-stage-consensus" className="text-xs font-medium">
            {t("novel.workflowEditor.consensusLabel")}
          </Label>
          <select
            id="workflow-stage-consensus"
            data-testid="workflow-stage-consensus"
            value={draft.consensusEnabled}
            onChange={(e) => setDraft((prev) => ({ ...prev, consensusEnabled: e.target.value as StageToggleValue }))}
            className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
          >
            <option value="inherit">{t("novel.workflowEditor.toggleInherit")}</option>
            <option value="enabled">{t("novel.workflowEditor.toggleEnabled")}</option>
            <option value="disabled">{t("novel.workflowEditor.toggleDisabled")}</option>
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="workflow-stage-polish" className="text-xs font-medium">
            {t("novel.workflowEditor.polishLabel")}
          </Label>
          <select
            id="workflow-stage-polish"
            data-testid="workflow-stage-polish"
            value={draft.literaryPolishAfterGate}
            onChange={(e) => setDraft((prev) => ({ ...prev, literaryPolishAfterGate: e.target.value as StageToggleValue }))}
            className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
          >
            <option value="inherit">{t("novel.workflowEditor.toggleInherit")}</option>
            <option value="enabled">{t("novel.workflowEditor.toggleEnabled")}</option>
            <option value="disabled">{t("novel.workflowEditor.toggleDisabled")}</option>
          </select>
        </div>
      </div>

      <WorkflowStageHooksFields draft={draft} setDraft={setDraft} />

      <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" data-testid="workflow-save-config" disabled={saving} onClick={onSaveConfig}>
            <Save className="mr-1.5 h-3.5 w-3.5" />
            {saving ? t("novel.workflowEditor.savingButton") : t("novel.workflowEditor.saveButton")}
          </Button>
          <Button type="button" size="sm" variant="outline" data-testid="workflow-reset-config" disabled={saving} onClick={onResetConfig}>
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
            {t("novel.workflowEditor.resetButton")}
          </Button>
        </div>
        {draft.updatedAt ? (
          <span data-testid="workflow-config-updated-at" className="text-xs text-muted-foreground">
            {t("novel.workflowEditor.updatedAt", { time: draft.updatedAt })}
          </span>
        ) : null}
      </div>

      {statusMessage ? <ReportCallout testId="workflow-config-status" tone="ok">{statusMessage}</ReportCallout> : null}
      {actionError ? (
        <p data-testid="workflow-config-error" role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {actionError}
        </p>
      ) : null}
    </ReportSection>
  )
}

export function WorkflowEditorView({ projectPath, snapshot: snapshotOverride }: WorkflowEditorViewProps) {
  const { t } = useTranslation()
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const [snapshot, setSnapshot] = useState<WorkflowSnapshot | null>(snapshotOverride ?? null)
  const [loading, setLoading] = useState(snapshotOverride === undefined && projectPath !== "")
  const [draft, setDraft] = useState<WorkflowDraftForm>(() =>
    toDraftForm(snapshotOverride?.workflowConfig ?? createDefaultWorkflowConfig()),
  )
  const [saving, setSaving] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<WorkflowViewTab>("form")
  const [storyGraph, setStoryGraph] = useState<InteractiveStoryGraph | null>(null)
  const workflowTabs = useStudioTabs<WorkflowViewTab>({
    ids: WORKFLOW_VIEW_TABS,
    activeId: activeTab,
    onSelect: setActiveTab,
    panelMounted: !loading && snapshot !== null,
  })

  useEffect(() => {
    if (snapshotOverride !== undefined) {
      setSnapshot(snapshotOverride)
      setDraft(toDraftForm(snapshotOverride?.workflowConfig ?? createDefaultWorkflowConfig()))
      setLoading(false)
      setStatusMessage(null)
      setActionError(null)
      return
    }
    if (projectPath === "") {
      setSnapshot(null)
      setDraft(toDraftForm(createDefaultWorkflowConfig()))
      setLoading(false)
      setStatusMessage(null)
      setActionError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    void Promise.all([loadWorkflowSnapshot(projectPath), loadWorkflowConfig(projectPath)])
      .then(([result, loadedConfig]) => {
        if (cancelled) return
        setSnapshot(result)
        setDraft(toDraftForm(loadedConfig))
        setStatusMessage(null)
        setActionError(null)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [projectPath, snapshotOverride])

  useEffect(() => {
    if (activeTab !== "film" || !projectPath) return
    let cancelled = false
    void loadInteractiveGraph(projectPath)
      .then((loaded) => { if (!cancelled) setStoryGraph(loaded) })
      .catch(() => { if (!cancelled) setStoryGraph(null) })
    return () => { cancelled = true }
  }, [activeTab, projectPath])

  async function runConfigMutation(action: () => Promise<WorkflowConfig>, successMessage: string): Promise<void> {
    setSaving(true)
    setStatusMessage(null)
    setActionError(null)
    try {
      const next = await action()
      setDraft(toDraftForm(next))
      setStatusMessage(successMessage)
      bumpDataVersion()
    } catch (err) {
      setActionError(t("novel.workflowEditor.actionError", { message: toErrorMessage(err) }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ReportPage
      testId="workflow-editor-view"
      title={t("novel.workflowEditor.title")}
      description={t("novel.workflowEditor.subtitle")}
    >
      {loading ? (
        <p data-testid="workflow-loading" className="flex items-center gap-1 text-sm text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" />
          {t("novel.workflowEditor.loading")}
        </p>
      ) : snapshot === null ? (
        <ReportSection title={t("novel.workflowEditor.emptySectionTitle")}>
          <p className="text-base font-medium">{t("novel.workflowEditor.emptyHeading")}</p>
          <ReportCallout testId="workflow-empty" tone="neutral">{t("novel.workflowEditor.emptyPath")}</ReportCallout>
        </ReportSection>
      ) : (
        <>
          <div {...workflowTabs.getTabListProps(t("novel.workflowEditor.title"))} className="flex flex-wrap items-center gap-1.5 border-b border-border pb-2">
            {WORKFLOW_TAB_ITEMS.map(({ id, testId, icon: Icon, labelKey, defaultValue }) => (
              <Button
                key={id}
                {...workflowTabs.getTabProps(id)}
                size="sm"
                variant={activeTab === id ? "default" : "outline"}
                data-testid={testId}
                className="h-7 gap-1.5 text-xs"
              >
                <Icon className="h-3.5 w-3.5" />
                {t(labelKey, { defaultValue })}
              </Button>
            ))}
          </div>

          <div {...workflowTabs.getTabPanelProps(activeTab)} className="flex flex-col gap-4">
            {activeTab === "form" ? (
              <>
                <WorkflowConfigFormSection
                  draft={draft}
                  setDraft={setDraft}
                  saving={saving}
                  statusMessage={statusMessage}
                  actionError={actionError}
                  onSaveConfig={() => void runConfigMutation(() => saveWorkflowConfig(projectPath, draftToConfigInput(draft)), t("novel.workflowEditor.savedStatus"))}
                  onResetConfig={() => void runConfigMutation(() => resetWorkflowConfig(projectPath), t("novel.workflowEditor.resetStatus"))}
                />
                <WorkflowReadOnlyLedgerSection snapshot={snapshot} />
              </>
            ) : (
              <WorkflowDagCanvas
                mode={activeTab === "film" ? "film" : "workflow"}
                draft={draft}
                storyGraph={storyGraph}
                onToggleSkillStage={(stage) =>
                  setDraft((prev) => ({
                    ...prev,
                    disabledSkillStages: toggleListItem(prev.disabledSkillStages, stage),
                  }))
                }
              />
            )}
          </div>
        </>
      )}
    </ReportPage>
  )
}

function WorkflowStageHooksFields({
  draft,
  setDraft,
}: {
  readonly draft: WorkflowDraftForm
  readonly setDraft: Dispatch<SetStateAction<WorkflowDraftForm>>
}) {
  const { t } = useTranslation()
  return (
    <>
      <div className="space-y-1.5 pt-1">
        <p className="text-xs font-medium text-foreground">
          {t("novel.workflowEditor.disabledStagesLabel")}
        </p>
        <div className="flex flex-wrap gap-2">
          {WORKFLOW_SKILL_STAGES.map((stage) => (
            <label
              key={stage}
              className="flex w-fit items-center gap-2 rounded border border-border/60 px-2.5 py-1.5 text-xs"
            >
              <input
                type="checkbox"
                data-testid={`workflow-disable-stage-${stage}`}
                checked={draft.disabledSkillStages.includes(stage)}
                onChange={() =>
                  setDraft((prev) => ({
                    ...prev,
                    disabledSkillStages: toggleListItem(prev.disabledSkillStages, stage),
                  }))
                }
              />
              <span>{t(STAGE_LABEL_KEYS[stage])}</span>
            </label>
          ))}
        </div>
      </div>

      <div className="space-y-1.5 pt-1">
        <p className="text-xs font-medium text-foreground">
          {t("novel.workflowEditor.disabledHooksLabel")}
        </p>
        <div className="flex flex-wrap gap-2">
          {BUILTIN_WORKFLOW_HOOK_IDS.map((hookId) => (
            <label
              key={hookId}
              className="flex w-fit items-center gap-2 rounded border border-border/60 px-2.5 py-1.5 font-mono text-xs"
            >
              <input
                type="checkbox"
                data-testid={`workflow-disable-hook-${hookId}`}
                checked={draft.disabledHookIds.includes(hookId)}
                onChange={() =>
                  setDraft((prev) => ({
                    ...prev,
                    disabledHookIds: toggleListItem(prev.disabledHookIds, hookId),
                  }))
                }
              />
              <span>{hookId}</span>
            </label>
          ))}
        </div>
        <div className="space-y-1 pt-1">
          <Label htmlFor="workflow-custom-hook-ids" className="text-xs font-medium">
            {t("novel.workflowEditor.customHookIdsLabel")}
          </Label>
          <Input
            id="workflow-custom-hook-ids"
            data-testid="workflow-custom-hook-ids"
            value={draft.customDisabledHookIdsText}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, customDisabledHookIdsText: e.target.value }))
            }
            placeholder={t("novel.workflowEditor.customHookIdsPlaceholder")}
            className="text-xs"
          />
        </div>
      </div>

      <div className="grid gap-3 pt-1 md:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="workflow-chapter-extra" className="text-xs font-medium">
            {t("novel.workflowEditor.chapterExtraLabel")}
          </Label>
          <Textarea
            id="workflow-chapter-extra"
            data-testid="workflow-chapter-extra-instructions"
            value={draft.chapterExtraInstructions}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, chapterExtraInstructions: e.target.value }))
            }
            placeholder={t("novel.workflowEditor.chapterExtraPlaceholder")}
            rows={2}
            className="text-xs"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="workflow-volume-extra" className="text-xs font-medium">
            {t("novel.workflowEditor.volumeExtraLabel")}
          </Label>
          <Textarea
            id="workflow-volume-extra"
            data-testid="workflow-volume-extra-instructions"
            value={draft.volumeExtraInstructions}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, volumeExtraInstructions: e.target.value }))
            }
            placeholder={t("novel.workflowEditor.volumeExtraPlaceholder")}
            rows={2}
            className="text-xs"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="workflow-custom-chapter-sections" className="text-xs font-medium">
            {t("novel.workflowEditor.customChapterSectionsLabel")}
          </Label>
          <Input
            id="workflow-custom-chapter-sections"
            data-testid="workflow-custom-chapter-sections"
            value={draft.customChapterSectionsText}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, customChapterSectionsText: e.target.value }))
            }
            placeholder={t("novel.workflowEditor.customChapterSectionsPlaceholder")}
            className="text-xs"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="workflow-custom-volume-sections" className="text-xs font-medium">
            {t("novel.workflowEditor.customVolumeSectionsLabel")}
          </Label>
          <Input
            id="workflow-custom-volume-sections"
            data-testid="workflow-custom-volume-sections"
            value={draft.customVolumeSectionsText}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, customVolumeSectionsText: e.target.value }))
            }
            placeholder={t("novel.workflowEditor.customVolumeSectionsPlaceholder")}
            className="text-xs"
          />
        </div>
      </div>
    </>
  )
}

function WorkflowReadOnlyLedgerSection({ snapshot }: { readonly snapshot: WorkflowSnapshot }) {
  return (
    <>
      <ReportSection title="说明">
        <p className="text-base font-medium">
          {snapshot.ledgerError !== null
            ? "运行记录读取失败，上方工作流配置与下方内置模板仍可正常使用。"
            : snapshot.ledgerEventCount === 0
              ? "下方为系统内置写作模板；本项目目前还没有运行记录。"
              : "下方展示内置模板与最近的生成、审稿运行记录（严格只读）。"}
        </p>
      </ReportSection>

      <div data-testid="workflow-templates" className="rounded-md border border-border bg-background px-3 py-2">
        <p className="text-sm font-medium text-foreground">
          内置模板清单（共 {snapshot.templates.length} 项）
        </p>
        {snapshot.groups.length === 0 ? (
          <p data-testid="workflow-templates-empty" className="mt-1 text-xs text-muted-foreground">
            暂无模板登记
          </p>
        ) : (
          <ul className="mt-1 flex flex-col gap-2">
            {snapshot.groups.map((group) => (
              <li key={group.kind} data-testid={`workflow-group-${group.kind}`}>
                <p className="text-xs font-medium text-foreground">
                  {group.kind === "chapter"
                    ? "章节"
                    : group.kind === "volume"
                      ? "卷"
                      : group.kind === "skill-stage"
                        ? "技能阶段"
                        : group.kind === "enum"
                          ? "分类项"
                          : group.kind}
                  （{group.entries.length} 项）
                  <span className="sr-only">{group.kind}</span>
                </p>
                <ul className="mt-0.5 flex flex-wrap gap-1.5">
                  {group.entries.map((entry, index) => {
                    const visible = entry.title.split("（")[0].replace(/stage：.*/, "").trim() || "模板"
                    const repeated = visible === "技能挂点" && index > 0
                    return (
                      <li
                        key={entry.id}
                        data-testid={`workflow-template-${entry.id}`}
                        title={entry.title}
                        className={repeated ? "sr-only" : "rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"}
                      >
                        {repeated ? null : visible}
                        <span className="sr-only">{entry.title}</span>
                      </li>
                    )
                  })}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div data-testid="workflow-ledger" className="rounded-md border border-border bg-background px-3 py-2">
        <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <ScrollText className="h-3.5 w-3.5" />
          运行记录（只读）
        </div>
        {snapshot.ledgerError !== null ? (
          <p data-testid="workflow-ledger-error" role="alert" className="mt-1 text-xs text-destructive">
            运行记录读取失败：{snapshot.ledgerError}
          </p>
        ) : snapshot.ledgerEventCount === 0 ? (
          <p data-testid="workflow-ledger-empty" className="mt-1 text-xs text-muted-foreground">
            暂无运行记录（共 0 条）
          </p>
        ) : (
          <>
            <p data-testid="workflow-ledger-count" className="mt-1 text-xs text-muted-foreground">
              共 {snapshot.ledgerEventCount} 条记录（仅展示最近 {snapshot.recentEvents.length} 条）
            </p>
            <ul className="mt-1.5 grid grid-cols-1 gap-1.5 md:grid-cols-2 xl:grid-cols-3">
              {snapshot.recentEvents.map((event) => (
                <li
                  key={event.eventId}
                  data-testid={`workflow-event-${event.seq}`}
                  className="flex flex-wrap gap-x-2 rounded border border-border/60 bg-muted/20 px-2.5 py-1 font-mono text-xs text-muted-foreground"
                >
                  <span>#{event.seq}</span>
                  <span>{EVENT_KIND_LABEL[event.kind] ?? "事件"}</span>
                  <span className="sr-only">{event.kind}</span>
                  <span>{EVENT_ACTOR_LABEL[event.actor] ?? "执行角色"}</span>
                  <span className="sr-only">{event.actor}</span>
                  <span>{event.ts}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </>
  )
}
