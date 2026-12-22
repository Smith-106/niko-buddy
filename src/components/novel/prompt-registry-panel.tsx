import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { ListChecks, RotateCcw, Save } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { PROMPT_OVERRIDE_DESCRIPTORS, createEmptyPromptOverridesStore, groupPromptRegistry, listPromptRegistry, loadPromptOverridesStore, renderPromptWithVariables, resetPromptOverride, savePromptOverride } from "@/lib/novel/skills"
import type { PromptOverrideDescriptor, PromptOverrideId, PromptOverridesStore, PromptRegistryEntry } from "@/lib/novel/skills"
import { toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"

/**
 * 提示词注册表与项目提示词覆盖编辑器（PromptLab）。
 *
 * 1. 上方保留 `PROMPTS` 只读登记视图与诚实边界声明（使用点统计 / 场景组合预览 N/A）；
 * 2. 下方挂载项目级 `.novel/prompt-overrides.json` 可编辑覆写器（无 `projectPath` 时优雅只读且不写盘，
 *    有 `projectPath` 时支持编辑模板、零 API Key `{{var}}` 实时预览、保存覆盖与恢复默认）。
 */
export interface PromptRegistryPanelProps {
  /** 注入注册表（测试可替换）；默认读 PROMPTS。 */
  readonly entries?: readonly PromptRegistryEntry[]
  /** 当前项目路径；缺失或空白时覆写区降级为只读，不读写磁盘。 */
  readonly projectPath?: string
}

type PromptOverridePendingAction = { id: PromptOverrideId; kind: "save" | "reset" } | null
type TranslateFn = (key: string, params?: Record<string, string | number>) => string

function usePromptOverridesState(hasProject: boolean, trimmedProjectPath: string, translate: TranslateFn) {
  const [overrideStore, setOverrideStore] = useState<PromptOverridesStore>(createEmptyPromptOverridesStore)
  const hasLoadedOverridesRef = useRef(false)
  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef(trimmedProjectPath)
  activeProjectPathRef.current = trimmedProjectPath
  const requestEpochRef = useRef(0)
  const pendingActionRef = useRef<PromptOverridePendingAction>(null)
  const [expandedOverrideId, setExpandedOverrideId] = useState<PromptOverrideId | null>(null)
  const [draftTemplates, setDraftTemplates] = useState<Partial<Record<PromptOverrideId, string>>>({})
  const [sampleVarMap, setSampleVarMap] = useState<Partial<Record<PromptOverrideId, Record<string, string>>>>({})
  const [pendingAction, setPendingAction] = useState<PromptOverridePendingAction>(null)
  const [feedbackById, setFeedbackById] = useState<Partial<Record<PromptOverrideId, string>>>({})
  const [errorById, setErrorById] = useState<Partial<Record<PromptOverrideId, string>>>({})

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestEpochRef.current += 1
    }
  }, [])

  useEffect(() => {
    requestEpochRef.current += 1
    pendingActionRef.current = null
    setPendingAction(null)
    setDraftTemplates({})
    setSampleVarMap({})
    setFeedbackById({})
    setErrorById({})
    if (hasLoadedOverridesRef.current) {
      hasLoadedOverridesRef.current = false
      setOverrideStore(createEmptyPromptOverridesStore())
    }
    if (!hasProject) return
    let cancelled = false
    const targetPath = trimmedProjectPath
    const startEpoch = requestEpochRef.current
    const isCurrent = () =>
      !cancelled &&
      mountedRef.current &&
      activeProjectPathRef.current === targetPath &&
      requestEpochRef.current === startEpoch
    void loadPromptOverridesStore(targetPath).then((loaded) => {
      if (!isCurrent()) return
      const hasAny = Object.keys(loaded.overrides).length > 0
      if (hasAny || hasLoadedOverridesRef.current) {
        hasLoadedOverridesRef.current = hasAny
        setOverrideStore(loaded)
      }
    })
    return () => {
      cancelled = true
    }
  }, [hasProject, trimmedProjectPath])

  const runMutation = async (
    descriptor: PromptOverrideDescriptor,
    kind: "save" | "reset",
    execute: (targetPath: string) => Promise<PromptOverridesStore>,
    notice: string,
    clearDraft: boolean,
  ) => {
    if (!hasProject || pendingActionRef.current !== null) return
    const targetPath = trimmedProjectPath
    requestEpochRef.current += 1
    const startEpoch = requestEpochRef.current
    const isCurrent = () =>
      mountedRef.current &&
      activeProjectPathRef.current === targetPath &&
      requestEpochRef.current === startEpoch
    const nextPending = { id: descriptor.id, kind }
    setErrorById((prev) => ({ ...prev, [descriptor.id]: undefined }))
    setFeedbackById((prev) => ({ ...prev, [descriptor.id]: undefined }))
    pendingActionRef.current = nextPending
    setPendingAction(nextPending)
    try {
      const nextStore = await execute(targetPath)
      if (!isCurrent()) return
      hasLoadedOverridesRef.current = Object.keys(nextStore.overrides).length > 0
      setOverrideStore(nextStore)
      if (clearDraft) {
        setDraftTemplates((prev) => {
          const next = { ...prev }
          delete next[descriptor.id]
          return next
        })
      }
      setFeedbackById((prev) => ({ ...prev, [descriptor.id]: notice }))
      useWikiStore.getState().bumpDataVersion?.()
    } catch (caught) {
      if (!isCurrent()) return
      setErrorById((prev) => ({ ...prev, [descriptor.id]: toErrorMessage(caught) }))
    } finally {
      if (isCurrent()) {
        pendingActionRef.current = null
        setPendingAction(null)
      }
    }
  }

  const handleSaveOverride = async (descriptor: PromptOverrideDescriptor) => {
    const draft =
      draftTemplates[descriptor.id] ?? overrideStore.overrides[descriptor.id]?.template ?? descriptor.defaultTemplate
    const notice = translate("novel.promptRegistry.savedNotice", { label: descriptor.label })
    await runMutation(descriptor, "save", (p) => savePromptOverride(p, descriptor.id, draft), notice, false)
  }

  const handleResetOverride = async (descriptor: PromptOverrideDescriptor) => {
    const notice = translate("novel.promptRegistry.resetNotice", { label: descriptor.label })
    await runMutation(descriptor, "reset", (p) => resetPromptOverride(p, descriptor.id), notice, true)
  }

  return {
    overrideStore,
    expandedOverrideId,
    setExpandedOverrideId,
    draftTemplates,
    setDraftTemplates,
    sampleVarMap,
    setSampleVarMap,
    pendingAction,
    feedbackById,
    errorById,
    handleSaveOverride,
    handleResetOverride,
  }
}

function PromptRegistryReadonlyList({
  resolved,
  groups,
  expanded,
  onToggle,
}: {
  resolved: readonly PromptRegistryEntry[]
  groups: ReturnType<typeof groupPromptRegistry>
  expanded: string | null
  onToggle: (id: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-2">
      <h3 className="flex items-center gap-1 text-sm font-semibold text-foreground">
        <ListChecks className="h-4 w-4" />
        {t("components.novelD.promptRegistryPanel.readonlyTitle", {
          entryCount: resolved.length,
          sceneCount: groups.length,
        })}
      </h3>
      <p className="text-xs text-muted-foreground" data-testid="prompt-registry-scope">
        {t("components.novelD.promptRegistryPanel.scopeNotice")}
      </p>
      <ul className="flex flex-col gap-2">
        {groups.map((group) => (
          <li key={group.scene} data-testid={`prompt-registry-scene-${group.scene}`}>
            <p className="text-xs font-medium text-foreground">
              {group.scene}（{group.entries.length}）
            </p>
            <ul className="flex flex-col gap-0.5">
              {group.entries.map((entry) => (
                <li key={entry.id} data-testid={`prompt-registry-entry-${entry.id}`} className="text-xs">
                  <button
                    type="button"
                    data-testid={`prompt-registry-toggle-${entry.id}`}
                    aria-expanded={expanded === entry.id}
                    onClick={() => onToggle(entry.id)}
                    className="inline-flex min-h-6 items-center text-left text-foreground hover:underline"
                  >
                    {t("components.novelD.promptRegistryPanel.entrySlots", {
                      id: entry.id,
                      slotCount: entry.slotCount,
                    })}
                    {entry.slotCountExceedsDeclared
                      ? t("components.novelD.promptRegistryPanel.declaredWithDefaults", {
                          count: entry.declaredParams,
                        })
                      : ""}
                    {entry.slotProbeCapped ? t("components.novelD.promptRegistryPanel.restParamsSuffix") : ""}
                    {entry.preview === null
                      ? t("components.novelD.promptRegistryPanel.previewUnavailable")
                      : entry.truncated
                        ? entry.missingSlots.length > 0
                          ? t("components.novelD.promptRegistryPanel.previewTruncatedWithMissing", {
                              missing: entry.missingSlots.join(" "),
                            })
                          : t("components.novelD.promptRegistryPanel.previewTruncated")
                        : ""}
                  </button>
                  {expanded === entry.id ? (
                    <pre
                      data-testid={`prompt-registry-preview-${entry.id}`}
                      className="mt-1 whitespace-pre-wrap rounded bg-muted px-2 py-1 font-mono text-xs text-muted-foreground"
                    >
                      {entry.preview ?? entry.error ?? ""}
                    </pre>
                  ) : null}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
        <li data-testid="prompt-registry-na-usage">{t("components.novelD.promptRegistryPanel.naUsage")}</li>
        <li data-testid="prompt-registry-na-compose">{t("components.novelD.promptRegistryPanel.naCompose")}</li>
      </ul>
    </div>
  )
}

interface PromptOverrideItemCardProps {
  descriptor: PromptOverrideDescriptor
  hasProject: boolean
  isCustomized: boolean
  isOpen: boolean
  draftValue: string
  sampleVars: Record<string, string>
  renderedPreview: string
  statusText?: string
  errorText?: string
  pendingAction: PromptOverridePendingAction
  translate: TranslateFn
  onToggle: () => void
  onChangeDraft: (value: string) => void
  onChangeSampleVar: (name: string, value: string) => void
  onSave: () => void
  onReset: () => void
}

function PromptOverrideActionButtons({
  descriptor,
  pendingAction,
  translate,
  onSave,
  onReset,
}: {
  descriptor: PromptOverrideDescriptor
  pendingAction: PromptOverridePendingAction
  translate: TranslateFn
  onSave: () => void
  onReset: () => void
}) {
  const savingId = pendingAction?.id ?? null
  return (
    <div className="flex items-center gap-2">
      <Button
        type="button"
        size="sm"
        data-testid={`prompt-override-save-${descriptor.id}`}
        disabled={savingId !== null}
        onClick={onSave}
      >
        <Save className="mr-1 h-3.5 w-3.5" />
        {pendingAction?.id === descriptor.id && pendingAction.kind === "save"
          ? translate("novel.promptRegistry.savingAction")
          : translate("novel.promptRegistry.saveAction")}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid={`prompt-override-reset-${descriptor.id}`}
        disabled={savingId !== null}
        onClick={onReset}
      >
        <RotateCcw className="mr-1 h-3.5 w-3.5" />
        {pendingAction?.id === descriptor.id && pendingAction.kind === "reset"
          ? translate("novel.promptRegistry.resettingAction")
          : translate("novel.promptRegistry.resetAction")}
      </Button>
    </div>
  )
}

function PromptOverrideItemCard(props: PromptOverrideItemCardProps) {
  const { descriptor, hasProject, isCustomized, isOpen, pendingAction, translate } = props
  return (
    <li
      data-testid={`prompt-override-item-${descriptor.id}`}
      className="rounded border border-border/70 bg-background px-2 py-1.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid={`prompt-override-toggle-${descriptor.id}`}
          aria-expanded={isOpen}
          onClick={props.onToggle}
          className="flex min-h-6 items-center gap-1.5 text-left font-medium text-foreground hover:underline"
        >
          <span>{descriptor.label}</span>
          <span className="font-mono text-xs text-muted-foreground">({descriptor.id})</span>
        </button>
        <div className="flex items-center gap-1.5">
          {descriptor.runtimeStatus === "legacy" ? (
            <span
              data-testid={`prompt-override-legacy-badge-${descriptor.id}`}
              className="rounded border border-warning/30 bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning-foreground"
            >
              {translate("novel.promptRegistry.legacyBadge")}
            </span>
          ) : null}
          {isCustomized ? (
            <span
              data-testid={`prompt-override-badge-${descriptor.id}`}
              className="rounded bg-primary/15 px-1.5 py-0.5 text-xs font-medium text-primary"
            >
              {translate("novel.promptRegistry.customizedBadge")}
            </span>
          ) : null}
        </div>
      </div>

      {isOpen ? (
        <div className="mt-2 flex flex-col gap-2 border-t border-border/50 pt-2">
          <p className="text-xs text-muted-foreground">{descriptor.description}</p>
          {descriptor.runtimeStatus === "legacy" ? (
            <p
              data-testid={`prompt-override-legacy-note-${descriptor.id}`}
              className="rounded border border-warning/30 bg-warning/10 px-2 py-1 text-xs text-warning-foreground"
            >
              {descriptor.legacyNote ?? translate("novel.promptRegistry.legacyNotice")}
            </p>
          ) : null}
          {descriptor.preservesStablePrefix ? (
            <p
              data-testid={`prompt-override-prefix-note-${descriptor.id}`}
              className="rounded bg-muted px-2 py-1 text-xs text-muted-foreground"
            >
              {translate("novel.promptRegistry.prefixCacheHint")}
            </p>
          ) : null}
          <div className="flex flex-col gap-1">
            <Label htmlFor={`prompt-override-editor-${descriptor.id}`} className="text-xs font-medium">
              {translate("novel.promptRegistry.templateLabel")}
            </Label>
            <Textarea
              id={`prompt-override-editor-${descriptor.id}`}
              data-testid={`prompt-override-editor-${descriptor.id}`}
              value={props.draftValue}
              readOnly={!hasProject}
              rows={6}
              onChange={(e) => props.onChangeDraft(e.target.value)}
              className="font-mono text-xs"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <p className="text-xs font-medium text-foreground">
              {translate("novel.promptRegistry.variablesHeading")}
            </p>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {descriptor.variables.map((variable) => (
                <div key={variable.name} className="flex flex-col gap-0.5">
                  <Label
                    htmlFor={`prompt-override-var-${descriptor.id}-${variable.name}`}
                    className="text-xs text-muted-foreground"
                  >
                    {`{{${variable.name}}} · ${variable.description}`}
                  </Label>
                  <Input
                    id={`prompt-override-var-${descriptor.id}-${variable.name}`}
                    data-testid={`prompt-override-var-${descriptor.id}-${variable.name}`}
                    value={props.sampleVars[variable.name]}
                    onChange={(e) => props.onChangeSampleVar(variable.name, e.target.value)}
                    className="h-7 text-xs"
                  />
                </div>
              ))}
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-xs font-medium text-foreground">
              {translate("novel.promptRegistry.previewHeading")}
            </p>
            <pre
              data-testid={`prompt-override-preview-${descriptor.id}`}
              className="max-h-56 overflow-auto whitespace-pre-wrap rounded bg-muted px-2 py-1.5 font-mono text-xs text-muted-foreground"
            >
              {props.renderedPreview}
            </pre>
          </div>
          {props.errorText ? (
            <p role="alert" data-testid={`prompt-override-error-${descriptor.id}`} className="text-xs text-destructive">
              {props.errorText}
            </p>
          ) : null}
          {props.statusText ? (
            <p role="status" data-testid={`prompt-override-status-${descriptor.id}`} className="text-xs text-foreground">
              {props.statusText}
            </p>
          ) : null}
          {hasProject ? (
            <PromptOverrideActionButtons
              descriptor={descriptor}
              pendingAction={pendingAction}
              translate={translate}
              onSave={props.onSave}
              onReset={props.onReset}
            />
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

export function PromptRegistryPanel({ entries, projectPath }: PromptRegistryPanelProps) {
  const { t } = useTranslation()
  const translate = useCallback<TranslateFn>(
    (key, params) => t(key, params) as string,
    [t],
  )
  const resolved = useMemo(() => (entries ? [...entries] : listPromptRegistry()), [entries])
  const groups = useMemo(() => groupPromptRegistry(resolved), [resolved])
  const [expanded, setExpanded] = useState<string | null>(null)
  const trimmedProjectPath = (projectPath ?? "").trim()
  const hasProject = trimmedProjectPath.length > 0
  const state = usePromptOverridesState(hasProject, trimmedProjectPath, translate)

  return (
    <section data-testid="prompt-registry-panel" className="flex flex-col gap-3">
      <PromptRegistryReadonlyList
        resolved={resolved}
        groups={groups}
        expanded={expanded}
        onToggle={(id) => setExpanded((prev) => (prev === id ? null : id))}
      />
      <div
        data-testid="prompt-overrides-section"
        className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-2.5"
      >
        <p className="text-xs font-semibold text-foreground">
          {translate("novel.promptRegistry.overridesTitle", {
            count: PROMPT_OVERRIDE_DESCRIPTORS.length,
          })}
        </p>
        {hasProject ? (
          <p data-testid="prompt-registry-writable-notice" className="text-xs text-muted-foreground">
            {translate("novel.promptRegistry.writableNotice")}
          </p>
        ) : (
          <p data-testid="prompt-registry-readonly-notice" className="text-xs text-muted-foreground">
            {translate("novel.promptRegistry.readonlyNotice")}
          </p>
        )}
        <ul className="flex flex-col gap-1.5">
          {PROMPT_OVERRIDE_DESCRIPTORS.map((descriptor) => {
            const savedEntry = state.overrideStore.overrides[descriptor.id]
            const draftValue =
              state.draftTemplates[descriptor.id] ?? savedEntry?.template ?? descriptor.defaultTemplate
            const sampleVars = state.sampleVarMap[descriptor.id] ?? descriptor.defaultSampleVariables
            return (
              <PromptOverrideItemCard
                key={descriptor.id}
                descriptor={descriptor}
                hasProject={hasProject}
                isCustomized={Boolean(savedEntry)}
                isOpen={state.expandedOverrideId === descriptor.id}
                draftValue={draftValue}
                sampleVars={sampleVars}
                renderedPreview={renderPromptWithVariables(draftValue, sampleVars)}
                statusText={state.feedbackById[descriptor.id]}
                errorText={state.errorById[descriptor.id]}
                pendingAction={state.pendingAction}
                translate={translate}
                onToggle={() =>
                  state.setExpandedOverrideId((prev) => (prev === descriptor.id ? null : descriptor.id))
                }
                onChangeDraft={(value) =>
                  state.setDraftTemplates((prev) => ({ ...prev, [descriptor.id]: value }))
                }
                onChangeSampleVar={(name, val) =>
                  state.setSampleVarMap((prev) => ({
                    ...prev,
                    [descriptor.id]: {
                      ...(prev[descriptor.id] ?? descriptor.defaultSampleVariables),
                      [name]: val,
                    },
                  }))
                }
                onSave={() => void state.handleSaveOverride(descriptor)}
                onReset={() => void state.handleResetOverride(descriptor)}
              />
            )
          })}
        </ul>
      </div>
    </section>
  )
}
