import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { ListChecks, RotateCcw, Save } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { PROMPT_OVERRIDE_DESCRIPTORS, createEmptyPromptOverridesStore, groupPromptRegistry, listPromptRegistry, loadPromptOverridesStore, renderPromptWithVariables, resetPromptOverride, savePromptOverride } from "@/lib/novel"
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

export function PromptRegistryPanel({ entries, projectPath }: PromptRegistryPanelProps) {
  const { t } = useTranslation()
  const tOr = useCallback(
    (key: string, defaultValue: string, params?: Record<string, string | number>) =>
      t(key, { defaultValue, ...params }) as string,
    [t],
  )

  const resolved = useMemo(() => (entries ? [...entries] : listPromptRegistry()), [entries])
  const groups = useMemo(() => groupPromptRegistry(resolved), [resolved])
  const [expanded, setExpanded] = useState<string | null>(null)

  const trimmedProjectPath = (projectPath ?? "").trim()
  const hasProject = trimmedProjectPath.length > 0

  const [overrideStore, setOverrideStore] = useState<PromptOverridesStore>(
    createEmptyPromptOverridesStore,
  )
  const hasLoadedOverridesRef = useRef(false)
  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef(trimmedProjectPath)
  activeProjectPathRef.current = trimmedProjectPath
  const requestEpochRef = useRef(0)
  const pendingActionRef = useRef<{
    id: PromptOverrideId
    kind: "save" | "reset"
  } | null>(null)
  const [expandedOverrideId, setExpandedOverrideId] = useState<PromptOverrideId | null>(null)
  const [draftTemplates, setDraftTemplates] = useState<Partial<Record<PromptOverrideId, string>>>({})
  const [sampleVarMap, setSampleVarMap] = useState<Partial<Record<PromptOverrideId, Record<string, string>>>>({})
  const [pendingAction, setPendingAction] = useState<{
    id: PromptOverrideId
    kind: "save" | "reset"
  } | null>(null)
  const savingId = pendingAction?.id ?? null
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
    if (!hasProject) {
      return
    }
    let cancelled = false
    const targetPath = trimmedProjectPath
    const startEpoch = requestEpochRef.current
    const isCurrent = () =>
      !cancelled &&
      mountedRef.current &&
      activeProjectPathRef.current === targetPath &&
      requestEpochRef.current === startEpoch
    void loadPromptOverridesStore(targetPath).then((loaded) => {
      if (!isCurrent()) {
        return
      }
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

  const handleSaveOverride = async (descriptor: PromptOverrideDescriptor) => {
    if (!hasProject || pendingActionRef.current !== null) return
    const targetPath = trimmedProjectPath
    requestEpochRef.current += 1
    const startEpoch = requestEpochRef.current
    const isCurrent = () =>
      mountedRef.current &&
      activeProjectPathRef.current === targetPath &&
      requestEpochRef.current === startEpoch
    const draft =
      draftTemplates[descriptor.id]
      ?? overrideStore.overrides[descriptor.id]?.template
      ?? descriptor.defaultTemplate
    const nextPending = { id: descriptor.id, kind: "save" as const }
    setErrorById((prev) => ({ ...prev, [descriptor.id]: undefined }))
    setFeedbackById((prev) => ({ ...prev, [descriptor.id]: undefined }))
    pendingActionRef.current = nextPending
    setPendingAction(nextPending)
    try {
      const nextStore = await savePromptOverride(targetPath, descriptor.id, draft)
      if (!isCurrent()) return
      hasLoadedOverridesRef.current = Object.keys(nextStore.overrides).length > 0
      setOverrideStore(nextStore)
      setFeedbackById((prev) => ({
        ...prev,
        [descriptor.id]: tOr("novel.promptRegistry.savedNotice", "已保存「{{label}}」覆盖模板", {
          label: descriptor.label,
        }),
      }))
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

  const handleResetOverride = async (descriptor: PromptOverrideDescriptor) => {
    if (!hasProject || pendingActionRef.current !== null) return
    const targetPath = trimmedProjectPath
    requestEpochRef.current += 1
    const startEpoch = requestEpochRef.current
    const isCurrent = () =>
      mountedRef.current &&
      activeProjectPathRef.current === targetPath &&
      requestEpochRef.current === startEpoch
    const nextPending = { id: descriptor.id, kind: "reset" as const }
    setErrorById((prev) => ({ ...prev, [descriptor.id]: undefined }))
    setFeedbackById((prev) => ({ ...prev, [descriptor.id]: undefined }))
    pendingActionRef.current = nextPending
    setPendingAction(nextPending)
    try {
      const nextStore = await resetPromptOverride(targetPath, descriptor.id)
      if (!isCurrent()) return
      hasLoadedOverridesRef.current = Object.keys(nextStore.overrides).length > 0
      setOverrideStore(nextStore)
      setDraftTemplates((prev) => {
        const next = { ...prev }
        delete next[descriptor.id]
        return next
      })
      setFeedbackById((prev) => ({
        ...prev,
        [descriptor.id]: tOr("novel.promptRegistry.resetNotice", "已将「{{label}}」恢复默认", {
          label: descriptor.label,
        }),
      }))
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

  return (
    <section data-testid="prompt-registry-panel" className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <h3 className="flex items-center gap-1 text-sm font-semibold text-foreground">
          <ListChecks className="h-4 w-4" />
          提示词注册表（{resolved.length} 条 · {groups.length} 个场景）
        </h3>
        <p className="text-xs text-muted-foreground" data-testid="prompt-registry-scope">
          预览是用占位符（«argN»）做的一次哨兵渲染，不是真实上下文；真值哨兵会绕过空值分支，读全局设置的片段（如输出语言指令）也会出现在预览里。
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
                      onClick={() => setExpanded((prev) => (prev === entry.id ? null : entry.id))}
                      className="inline-flex min-h-6 items-center text-left text-foreground hover:underline"
                    >
                      {`${entry.id} · 检测到 ${entry.slotCount} 个槽位`}
                      {entry.slotCountExceedsDeclared ? `（声明 ${entry.declaredParams}，含默认参数）` : ""}
                      {entry.slotProbeCapped ? " · 可能有剩余参数" : ""}
                      {entry.preview === null
                        ? " · 预览不可用"
                        : entry.truncated
                          ? ` · 预览已截断${entry.missingSlots.length > 0 ? `，窗口内未出现 ${entry.missingSlots.join(" ")}` : ""}`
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
          <li data-testid="prompt-registry-na-usage">N/A：使用点统计（无「谁在何处调用」真源，不做估算）</li>
          <li data-testid="prompt-registry-na-compose">N/A：场景组合预览（需真实上下文包，不在只读面板伪造）</li>
        </ul>
      </div>

      <div
        data-testid="prompt-overrides-section"
        className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-2.5"
      >
        <p className="text-xs font-semibold text-foreground">
          {tOr("novel.promptRegistry.overridesTitle", "项目提示词覆盖编辑器（PromptLab · {{count}} 项）", {
            count: PROMPT_OVERRIDE_DESCRIPTORS.length,
          })}
        </p>
        {hasProject ? (
          <p data-testid="prompt-registry-writable-notice" className="text-xs text-muted-foreground">
            {tOr(
              "novel.promptRegistry.writableNotice",
              "自定义覆盖将原子写入 .novel/prompt-overrides.json（零 API Key 实时变量预览）；未自定义条目保持系统默认。",
            )}
          </p>
        ) : (
          <p data-testid="prompt-registry-readonly-notice" className="text-xs text-muted-foreground">
            {tOr(
              "novel.promptRegistry.readonlyNotice",
              "当前未打开项目（只读模式）：可查看默认模板并试填占位变量预览渲染，打开小说项目后才能编辑保存至 .novel/prompt-overrides.json。",
            )}
          </p>
        )}

        <ul className="flex flex-col gap-1.5">
          {PROMPT_OVERRIDE_DESCRIPTORS.map((descriptor) => {
            const savedEntry = overrideStore.overrides[descriptor.id]
            const isCustomized = Boolean(savedEntry)
            const isOpen = expandedOverrideId === descriptor.id
            const draftValue =
              draftTemplates[descriptor.id] ?? savedEntry?.template ?? descriptor.defaultTemplate
            const sampleVars =
              sampleVarMap[descriptor.id] ?? descriptor.defaultSampleVariables
            const renderedPreview = renderPromptWithVariables(draftValue, sampleVars)
            const statusText = feedbackById[descriptor.id]
            const errorText = errorById[descriptor.id]

            return (
              <li
                key={descriptor.id}
                data-testid={`prompt-override-item-${descriptor.id}`}
                className="rounded border border-border/70 bg-background px-2 py-1.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    data-testid={`prompt-override-toggle-${descriptor.id}`}
                    aria-expanded={isOpen}
                    onClick={() =>
                      setExpandedOverrideId((prev) =>
                        prev === descriptor.id ? null : descriptor.id,
                      )
                    }
                    className="flex min-h-6 items-center gap-1.5 text-left font-medium text-foreground hover:underline"
                  >
                    <span>{descriptor.label}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      ({descriptor.id})
                    </span>
                  </button>
                  <div className="flex items-center gap-1.5">
                    {descriptor.runtimeStatus === "legacy" ? (
                      <span
                        data-testid={`prompt-override-legacy-badge-${descriptor.id}`}
                        className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
                      >
                        {tOr("novel.promptRegistry.legacyBadge", "历史兼容（未消费）")}
                      </span>
                    ) : null}
                    {isCustomized ? (
                      <span
                        data-testid={`prompt-override-badge-${descriptor.id}`}
                        className="rounded bg-primary/15 px-1.5 py-0.5 text-[11px] font-medium text-primary"
                      >
                        {tOr("novel.promptRegistry.customizedBadge", "已自定义")}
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
                        className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-800 dark:text-amber-200"
                      >
                        {descriptor.legacyNote
                          ?? tOr(
                            "novel.promptRegistry.legacyNotice",
                            "历史兼容模板：当前深章/审稿主链路不消费此覆写，请改为编辑对应 deepChapter* 或 reviewChapterSystem。",
                          )}
                      </p>
                    ) : null}
                    {descriptor.preservesStablePrefix ? (
                      <p
                        data-testid={`prompt-override-prefix-note-${descriptor.id}`}
                        className="rounded bg-muted px-2 py-1 text-[11px] text-muted-foreground"
                      >
                        {tOr(
                          "novel.promptRegistry.prefixCacheHint",
                          "前缀缓存保护：此阶段覆写严格拼在稳定大纲与上下文前缀之后，不破坏阶段二自动前缀缓存。",
                        )}
                      </p>
                    ) : null}

                    <div className="flex flex-col gap-1">
                      <Label
                        htmlFor={`prompt-override-editor-${descriptor.id}`}
                        className="text-xs font-medium"
                      >
                        {tOr("novel.promptRegistry.templateLabel", "提示词模板（支持 {{var}} 占位符）")}
                      </Label>
                      <Textarea
                        id={`prompt-override-editor-${descriptor.id}`}
                        data-testid={`prompt-override-editor-${descriptor.id}`}
                        value={draftValue}
                        readOnly={!hasProject}
                        rows={6}
                        onChange={(e) => {
                          const value = e.target.value
                          setDraftTemplates((prev) => ({ ...prev, [descriptor.id]: value }))
                        }}
                        className="font-mono text-xs"
                      />
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <p className="text-xs font-medium text-foreground">
                        {tOr("novel.promptRegistry.variablesHeading", "样例变量（零 Key 实时预览）")}
                      </p>
                      <div className="grid gap-1.5 sm:grid-cols-2">
                        {descriptor.variables.map((variable) => (
                          <div key={variable.name} className="flex flex-col gap-0.5">
                            <Label
                              htmlFor={`prompt-override-var-${descriptor.id}-${variable.name}`}
                              className="text-[11px] text-muted-foreground"
                            >
                              {`{{${variable.name}}} · ${variable.description}`}
                            </Label>
                            <Input
                              id={`prompt-override-var-${descriptor.id}-${variable.name}`}
                              data-testid={`prompt-override-var-${descriptor.id}-${variable.name}`}
                              value={sampleVars[variable.name]}
                              onChange={(e) => {
                                const val = e.target.value
                                setSampleVarMap((prev) => ({
                                  ...prev,
                                  [descriptor.id]: {
                                    ...(prev[descriptor.id] ?? descriptor.defaultSampleVariables),
                                    [variable.name]: val,
                                  },
                                }))
                              }}
                              className="h-7 text-xs"
                            />
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-col gap-1">
                      <p className="text-xs font-medium text-foreground">
                        {tOr("novel.promptRegistry.previewHeading", "实时渲染预览")}
                      </p>
                      <pre
                        data-testid={`prompt-override-preview-${descriptor.id}`}
                        className="max-h-56 overflow-auto whitespace-pre-wrap rounded bg-muted px-2 py-1.5 font-mono text-xs text-muted-foreground"
                      >
                        {renderedPreview}
                      </pre>
                    </div>

                    {errorText ? (
                      <p
                        role="alert"
                        data-testid={`prompt-override-error-${descriptor.id}`}
                        className="text-xs text-destructive"
                      >
                        {errorText}
                      </p>
                    ) : null}
                    {statusText ? (
                      <p
                        role="status"
                        data-testid={`prompt-override-status-${descriptor.id}`}
                        className="text-xs text-foreground"
                      >
                        {statusText}
                      </p>
                    ) : null}

                    {hasProject ? (
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          data-testid={`prompt-override-save-${descriptor.id}`}
                          disabled={savingId !== null}
                          onClick={() => void handleSaveOverride(descriptor)}
                        >
                          <Save className="mr-1 h-3.5 w-3.5" />
                          {pendingAction?.id === descriptor.id && pendingAction.kind === "save"
                            ? tOr("novel.promptRegistry.savingAction", "保存中…")
                            : tOr("novel.promptRegistry.saveAction", "保存覆盖")}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-testid={`prompt-override-reset-${descriptor.id}`}
                          disabled={savingId !== null}
                          onClick={() => void handleResetOverride(descriptor)}
                        >
                          <RotateCcw className="mr-1 h-3.5 w-3.5" />
                          {pendingAction?.id === descriptor.id && pendingAction.kind === "reset"
                            ? tOr("novel.promptRegistry.resettingAction", "恢复中…")
                            : tOr("novel.promptRegistry.resetAction", "恢复默认")}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      </div>
    </section>
  )
}
