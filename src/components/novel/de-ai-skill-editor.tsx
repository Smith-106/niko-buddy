import { useState, useEffect, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { useWikiStore } from "@/stores/wiki-store"
import { readFile, writeFileAtomic } from "@/commands/fs"
import { join } from "@tauri-apps/api/path"
import { logger, toErrorMessage } from "@/lib/utils"

// 从新的skill文件导入默认规则
import defaultDeAiSkill from "../../../skills/de-ai-writing/SKILL.md?raw"
import { TIERED_DEAI_TABLE, computeTieredDeAiStats, createEmptyDeAiTieredOverrides, loadDeAiTieredOverrides, saveDeAiTieredOverrides } from "@/lib/novel/de-ai"
import type { TieredDeAiCategory, TieredDeAiEntry, TieredDeAiTier } from "@/lib/novel/de-ai"

const DEFAULT_DE_AI_SKILL = defaultDeAiSkill.trim()

/** 编辑模式: 结构化分级表 / 自由文本 */
type EditorTab = "tiered" | "free-text"

/** 单条分级表编辑状态 */
interface EditableTieredEntry {
  index: number
  term: string
  tier: TieredDeAiTier
  category: string
  weight: number
  suggestion: string
  /** 是否已修改 (视觉标记) */
  dirty: boolean
  /** 是否已在项目中豁免/禁用该词条 */
  disabled: boolean
  /** 是否为用户自定义新增词条（非内置 112 词） */
  isCustom: boolean
}

/** 将只读表转为可编辑状态 */
function toEditableEntries(table: readonly TieredDeAiEntry[]): EditableTieredEntry[] {
  return table.map((e, i) => ({
    index: i,
    term: e.term,
    tier: e.tier,
    category: e.category,
    weight: e.weight,
    suggestion: e.suggestion,
    dirty: false,
    disabled: false,
    isCustom: false,
  }))
}

function mergeTieredOverridesIntoEntries(
  overrides: NonNullable<Awaited<ReturnType<typeof loadDeAiTieredOverrides>>>,
): EditableTieredEntry[] {
  const disabledSet = new Set(overrides.disabledTerms)
  const customByTerm = new Map(overrides.customEntries.map((c) => [c.term, c]))
  const baseByTerm = new Map(TIERED_DEAI_TABLE.map((e) => [e.term, e]))
  const nextRows: EditableTieredEntry[] = []

  // 保留全部内置词条（含已豁免项，方便在 UI 一键重新启用）
  for (const base of TIERED_DEAI_TABLE) {
    const custom = customByTerm.get(base.term)
    const tier = custom?.tier ?? overrides.tierOverrides[base.term] ?? base.tier
    const weight = custom?.weight ?? base.weight
    const suggestion = custom?.suggestion ?? base.suggestion
    const category = custom?.category ?? base.category
    const disabled = disabledSet.has(base.term)
    nextRows.push({
      index: nextRows.length,
      term: base.term,
      tier,
      category,
      weight,
      suggestion,
      dirty: disabled || tier !== base.tier || weight !== base.weight || suggestion !== base.suggestion,
      disabled,
      isCustom: false,
    })
  }

  // 追加用户自定义新增词条
  for (const custom of overrides.customEntries) {
    if (baseByTerm.has(custom.term)) continue
    nextRows.push({
      index: nextRows.length,
      term: custom.term,
      tier: custom.tier,
      category: custom.category,
      weight: custom.weight,
      suggestion: custom.suggestion,
      dirty: true,
      disabled: disabledSet.has(custom.term),
      isCustom: true,
    })
  }
  return nextRows
}

function buildTieredOverridesPayload(entries: EditableTieredEntry[]) {
  const baseByTerm = new Map(TIERED_DEAI_TABLE.map((e) => [e.term, e]))
  const tierOverrides: Record<string, TieredDeAiTier> = {}
  const customEntries: TieredDeAiEntry[] = []
  const disabledTerms: string[] = []
  for (const entry of entries) {
    if (entry.disabled) disabledTerms.push(entry.term)
    const base = baseByTerm.get(entry.term)
    if (!base) {
      customEntries.push({
        term: entry.term,
        tier: entry.tier,
        category: entry.category as TieredDeAiCategory,
        weight: entry.weight,
        suggestion: entry.suggestion,
      })
      continue
    }
    if (entry.tier !== base.tier) tierOverrides[entry.term] = entry.tier
    if (entry.weight !== base.weight || entry.suggestion !== base.suggestion) {
      customEntries.push({
        term: entry.term,
        tier: entry.tier,
        category: entry.category as TieredDeAiCategory,
        weight: entry.weight,
        suggestion: entry.suggestion,
      })
    }
  }
  return { ...createEmptyDeAiTieredOverrides(), tierOverrides, customEntries, disabledTerms }
}

interface ActiveDeAiStats {
  totalEntries: number
  disabledCount: number
  customCount: number
  tierCounts: Record<TieredDeAiTier, number>
  weightRange: { min: number; max: number }
}

function computeActiveDeAiStats(
  entries: EditableTieredEntry[],
  weightRange: { min: number; max: number },
): ActiveDeAiStats {
  const active = entries.filter((e) => !e.disabled)
  return {
    totalEntries: active.length,
    disabledCount: entries.length - active.length,
    customCount: entries.filter((e) => e.isCustom).length,
    tierCounts: {
      "1A": active.filter((e) => e.tier === "1A").length,
      "1B": active.filter((e) => e.tier === "1B").length,
      "3": active.filter((e) => e.tier === "3").length,
    },
    weightRange,
  }
}

function useDeAiTieredState(
  projectPath: string | undefined,
  setSaving: (v: boolean) => void,
  flashMessage: (msg: string, ms?: number) => void,
) {
  const { t } = useTranslation()
  const [entries, setEntries] = useState<EditableTieredEntry[]>(() => toEditableEntries(TIERED_DEAI_TABLE))
  const [filterTier, setFilterTier] = useState<TieredDeAiTier | "all">("all")
  const [searchTerm, setSearchTerm] = useState("")
  const [newTerm, setNewTerm] = useState("")
  const [newTier, setNewTier] = useState<TieredDeAiTier>("1A")
  const [newCategory, setNewCategory] = useState<string>(() => t("novel.deai.category.aiSignatureWord"))
  const [newWeight, setNewWeight] = useState<number>(0.9)
  const [newSuggestion, setNewSuggestion] = useState("")

  const baseStats = useMemo(() => computeTieredDeAiStats(), [])
  const activeStats = useMemo(() => computeActiveDeAiStats(entries, baseStats.weightRange), [entries, baseStats.weightRange])
  const filteredEntries = useMemo(() => {
    let result = filterTier === "all" ? entries : entries.filter((e) => e.tier === filterTier)
    if (searchTerm.trim()) {
      const q = searchTerm.trim().toLowerCase()
      result = result.filter(
        (e) =>
          e.term.toLowerCase().includes(q) ||
          e.category.toLowerCase().includes(q) ||
          e.suggestion.toLowerCase().includes(q),
      )
    }
    return result
  }, [entries, filterTier, searchTerm])

  async function loadTieredOverrides() {
    const overrides = await loadDeAiTieredOverrides(projectPath)
    setEntries(overrides ? mergeTieredOverridesIntoEntries(overrides) : toEditableEntries(TIERED_DEAI_TABLE))
  }

  function handleTierChange(index: number, newTierVal: TieredDeAiTier) {
    setEntries((prev) => prev.map((e) => (e.index === index ? { ...e, tier: newTierVal, dirty: true } : e)))
  }

  function handleWeightChange(index: number, newWeightVal: number) {
    const clamped = Math.round(Math.max(0, Math.min(1, newWeightVal)) * 100) / 100
    setEntries((prev) => prev.map((e) => (e.index === index ? { ...e, weight: clamped, dirty: true } : e)))
  }

  function handleSuggestionChange(index: number, newSuggestionVal: string) {
    setEntries((prev) => prev.map((e) => (e.index === index ? { ...e, suggestion: newSuggestionVal, dirty: true } : e)))
  }

  function handleToggleDisabled(index: number) {
    setEntries((prev) => prev.map((e) => (e.index === index ? { ...e, disabled: !e.disabled, dirty: true } : e)))
  }

  function handleRemoveCustomEntry(index: number) {
    setEntries((prev) =>
      prev.filter((e) => !(e.index === index && e.isCustom)).map((e, idx) => ({ ...e, index: idx })),
    )
  }

  function handleAddCustomTerm() {
    const term = newTerm.trim()
    if (!term) {
      flashMessage(t("novel.deai.termRequired"), 2000)
      return
    }
    if (entries.some((e) => e.term === term)) {
      flashMessage(t("novel.deai.termDuplicate", { term }), 2000)
      return
    }
    const clampedWeight = Math.round(Math.max(0, Math.min(1, newWeight)) * 100) / 100
    const nextEntry: EditableTieredEntry = {
      index: entries.length,
      term,
      tier: newTier,
      category: newCategory.trim() || t("novel.deai.category.aiSignatureWord"),
      weight: clampedWeight,
      suggestion: newSuggestion.trim() || t("components.novelC.deAiSkillEditor.defaultSuggestion"),
      dirty: true,
      disabled: false,
      isCustom: true,
    }
    setEntries((prev) => [nextEntry, ...prev].map((e, idx) => ({ ...e, index: idx })))
    setNewTerm("")
    setNewSuggestion("")
    flashMessage(t("novel.deai.termAddedPendingSave", { term }), 2500)
  }

  async function handleSaveTable() {
    if (!projectPath) return
    setSaving(true)
    try {
      await saveDeAiTieredOverrides(projectPath, buildTieredOverridesPayload(entries))
      setEntries((prev) => prev.map((e) => ({ ...e, dirty: false })))
      flashMessage(t("novel.deai.tieredSaveSuccess"), 2500)
    } catch (err) {
      logger.warn("de-ai-skill-editor", "saveDeAiTieredOverrides failed", { error: toErrorMessage(err) })
      flashMessage(t("novel.deai.tieredSaveFailed"), 2500)
    } finally {
      setSaving(false)
    }
  }

  function handleResetTable() {
    setEntries(toEditableEntries(TIERED_DEAI_TABLE))
    if (projectPath) {
      void saveDeAiTieredOverrides(projectPath, createEmptyDeAiTieredOverrides()).catch((err) => {
        logger.warn("de-ai-skill-editor", "reset saveDeAiTieredOverrides failed", { error: toErrorMessage(err) })
      })
    }
    flashMessage(t("novel.deai.tieredResetSuccess"), 2000)
  }

  return {
    entries,
    filteredEntries,
    activeStats,
    dirtyCount: entries.filter((e) => e.dirty).length,
    filterTier,
    setFilterTier,
    searchTerm,
    setSearchTerm,
    newTerm,
    setNewTerm,
    newTier,
    setNewTier,
    newCategory,
    setNewCategory,
    newWeight,
    setNewWeight,
    newSuggestion,
    setNewSuggestion,
    loadTieredOverrides,
    handleTierChange,
    handleWeightChange,
    handleSuggestionChange,
    handleToggleDisabled,
    handleRemoveCustomEntry,
    handleAddCustomTerm,
    handleSaveTable,
    handleResetTable,
  }
}

export function DeAiSkillEditor() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const [activeTab, setActiveTab] = useState<EditorTab>("free-text")
  const [content, setContent] = useState("")
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState("")
  const [isDefault, setIsDefault] = useState(true)

  function flashMessage(msg: string, ms = 2000) {
    setMessage(msg)
    setTimeout(() => setMessage(""), ms)
  }

  const projectPath = project?.path
  const tiered = useDeAiTieredState(projectPath, setSaving, flashMessage)

  async function loadSkill() {
    /* v8 ignore next -- UI guard: save action requires an open project */
    if (!project) return
    try {
      const skillPath = await join(project.path, "de-ai-skill.txt")
      const skillContent = await readFile(skillPath)
      setContent(skillContent)
      setIsDefault(false)
    } catch (err) {
      logger.warn("de-ai-skill-editor", "load custom de-ai skill fallback default", { error: toErrorMessage(err) })
      setContent(DEFAULT_DE_AI_SKILL)
      setIsDefault(true)
    }
  }

  const loadSkillRef = useRef(loadSkill)
  const loadTieredOverridesRef = useRef(tiered.loadTieredOverrides)

  useEffect(() => {
    loadSkillRef.current = loadSkill
    loadTieredOverridesRef.current = tiered.loadTieredOverrides
  })

  useEffect(() => {
    if (!projectPath) return
    void loadSkillRef.current()
    void loadTieredOverridesRef.current()
  }, [projectPath])

  async function handleSave() {
    if (!project) return
    setSaving(true)
    try {
      const skillPath = await join(project.path, "de-ai-skill.txt")
      await writeFileAtomic(skillPath, content)
      setMessage(t("components.novelC.deAiSkillEditor.saveSuccess"))
      setIsDefault(false)
    } catch (err) {
      logger.warn("de-ai-skill-editor", "save custom de-ai skill failed", { error: toErrorMessage(err) })
      setMessage(t("components.novelC.deAiSkillEditor.saveFailed"))
    } finally {
      setSaving(false)
      setTimeout(() => setMessage(""), 2000)
    }
  }

  async function handleReset() {
    setContent(DEFAULT_DE_AI_SKILL)
    flashMessage(t("components.novelC.deAiSkillEditor.resetSuccess"), 2000)
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-4 p-4">
      <div className="shrink-0">
        <h1 className="text-base font-semibold text-foreground">{t("novel.soul.deaiSkill")}</h1>
        <p className="text-sm text-muted-foreground mt-1">
          {t("components.novelC.deAiSkillEditor.description")}
        </p>
        {isDefault && activeTab === "free-text" && (
          <p className="text-xs text-warning-foreground mt-2">
            {t("components.novelC.deAiSkillEditor.defaultSkillNotice")}
          </p>
        )}
      </div>

      {/* 切换标签 */}
      <div className="flex shrink-0 gap-1 border-b">
        <button
          type="button"
          className={`px-4 py-2 text-sm font-medium transition-colors ${
            activeTab === "free-text"
              ? "border-b-2 border-primary text-primary"
              : "text-muted-foreground hover:text-foreground"
          }`}
          onClick={() => setActiveTab("free-text")}
        >
          {t("components.novelC.deAiSkillEditor.tabFreeText")}
        </button>
        <button
          type="button"
          className={`px-4 py-2 text-sm font-medium transition-colors ${
            activeTab === "tiered"
              ? "border-b-2 border-primary text-primary"
              : "text-muted-foreground hover:text-foreground"
          }`}
          onClick={() => setActiveTab("tiered")}
        >
          {t("components.novelC.deAiSkillEditor.tabTiered")}
          {tiered.dirtyCount > 0 && (
            <span className="ml-2 text-xs text-warning-foreground">
              {t("components.novelC.deAiSkillEditor.dirtyCountBadge", { count: tiered.dirtyCount })}
            </span>
          )}
        </button>
      </div>

      {activeTab === "free-text" && (
        <DeAiFreeTextTab
          content={content}
          saving={saving}
          message={message}
          onContentChange={setContent}
          onSave={handleSave}
          onReset={handleReset}
        />
      )}

      {activeTab === "tiered" && (
        <DeAiTieredTab tiered={tiered} saving={saving} message={message} hasProject={Boolean(project)} />
      )}
    </div>
  )
}

function DeAiFreeTextTab(props: {
  content: string
  saving: boolean
  message: string
  onContentChange: (value: string) => void
  onSave: () => void
  onReset: () => void
}) {
  const { t } = useTranslation()
  const { content, saving, message, onContentChange, onSave, onReset } = props
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <Textarea
        aria-label={t("novel.deai.rulePlaceholder")}
        className="field-sizing-fixed min-h-[260px] flex-1 resize-none font-mono text-sm"
        placeholder={t("novel.deai.rulePlaceholder")}
        value={content}
        onChange={(e) => onContentChange(e.target.value)}
      />
      <div className="flex shrink-0 items-center gap-2">
        <Button onClick={onSave} disabled={saving || content.trim() === ""}>
          {saving ? t("novel.deai.saving") : t("common.save")}
        </Button>
        <Button onClick={onReset} variant="outline" disabled={saving}>
          {t("components.novelC.deAiSkillEditor.resetToDefault")}
        </Button>
        {message && <span className="text-sm text-muted-foreground">{message}</span>}
      </div>
      <div className="shrink-0 rounded-md border bg-muted/20 p-3 text-xs text-muted-foreground">
        <div className="font-medium mb-2">{t("novel.deai.usageTips")}</div>
        <ul className="space-y-1 list-disc list-inside">
          <li>{t("novel.deai.tipSave")}</li>
          <li>{t("novel.deai.tipDefault")}</li>
          <li>{t("novel.deai.tipMultiline")}</li>
          <li>{t("novel.deai.tipFile")}</li>
          <li>{t("novel.deai.tipFullSystem")}</li>
        </ul>
      </div>
    </div>
  )
}

function DeAiTieredEntryRow(props: {
  entry: EditableTieredEntry
  onTierChange: (index: number, tier: TieredDeAiTier) => void
  onWeightChange: (index: number, weight: number) => void
  onSuggestionChange: (index: number, suggestion: string) => void
  onToggleDisabled: (index: number) => void
  onRemoveCustom: (index: number) => void
}) {
  const { t } = useTranslation()
  const { entry, onTierChange, onWeightChange, onSuggestionChange, onToggleDisabled, onRemoveCustom } = props
  return (
    <tr
      className={`border-b hover:bg-muted/30 ${
        entry.disabled ? "opacity-55 bg-muted/20" : entry.dirty ? "bg-warning/15" : ""
      }`}
    >
      <td className={`px-2 py-1.5 font-mono ${entry.disabled ? "line-through" : ""}`}>
        {entry.term}
        {entry.isCustom ? (
          <span className="ml-1 rounded bg-primary/10 px-1 text-[0.625rem] text-primary">
            {t("components.novelC.deAiSkillEditor.customBadge")}
          </span>
        ) : null}
      </td>
      <td className="px-2 py-1.5">
        <select
          aria-label={t("components.novelC.deAiSkillEditor.tierAria", { term: entry.term })}
          className={`h-7 w-14 rounded border bg-background px-1 text-xs font-medium ${
            entry.tier === "1A"
              ? "text-destructive"
              : entry.tier === "1B"
                ? "text-warning-foreground"
                : "text-info"
          }`}
          value={entry.tier}
          disabled={entry.disabled}
          onChange={(e) => onTierChange(entry.index, e.target.value as TieredDeAiTier)}
        >
          <option value="1A">1A</option>
          <option value="1B">1B</option>
          <option value="3">3</option>
        </select>
      </td>
      <td className="px-2 py-1.5 text-muted-foreground">{entry.category}</td>
      <td className="px-2 py-1.5">
        <div className="flex items-center gap-1">
          <input
            type="range"
            aria-label={t("components.novelC.deAiSkillEditor.weightAria", { term: entry.term })}
            min="0"
            max="1"
            step="0.1"
            className="w-12 h-3"
            disabled={entry.disabled}
            value={entry.weight}
            onChange={(e) => onWeightChange(entry.index, parseFloat(e.target.value))}
          />
          <span className="w-5 text-right">{entry.weight.toFixed(1)}</span>
        </div>
      </td>
      <td className="px-2 py-1.5">
        <div className="flex items-center gap-1.5">
          <input
            aria-label={t("components.novelC.deAiSkillEditor.suggestionAria", { term: entry.term })}
            className="flex-1 bg-transparent border-b border-dashed border-muted-foreground/30 text-xs px-1 py-0.5 focus:outline-none focus:border-primary"
            disabled={entry.disabled}
            value={entry.suggestion}
            onChange={(e) => onSuggestionChange(entry.index, e.target.value)}
          />
          <button
            type="button"
            data-testid={`deai-toggle-disabled-${entry.term}`}
            className={`shrink-0 rounded border px-1.5 py-0.5 text-[0.6875rem] ${
              entry.disabled
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-muted-foreground/30 text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => onToggleDisabled(entry.index)}
          >
            {entry.disabled
              ? t("novel.deai.restoreTerm")
              : t("novel.deai.exemptTerm")}
          </button>
          {entry.isCustom ? (
            <button
              type="button"
              data-testid={`deai-remove-custom-${entry.term}`}
              className="shrink-0 rounded border border-destructive/40 px-1.5 py-0.5 text-[0.6875rem] text-destructive"
              onClick={() => onRemoveCustom(entry.index)}
            >
              {t("novel.deai.deleteTerm")}
            </button>
          ) : null}
        </div>
      </td>
    </tr>
  )
}

function DeAiAddTermForm(props: {
  tiered: ReturnType<typeof useDeAiTieredState>
}) {
  const { t } = useTranslation()
  const { tiered } = props
  return (
    <div
      data-testid="deai-add-term-form"
      className="flex shrink-0 flex-wrap items-center gap-2 rounded-md border bg-muted/15 p-2.5 text-xs"
    >
      <Input
        data-testid="deai-new-term-input"
        className="h-8 w-36 text-xs"
        placeholder={t("novel.deai.addTermPlaceholder")}
        value={tiered.newTerm}
        onChange={(e) => tiered.setNewTerm(e.target.value)}
      />
      <select
        data-testid="deai-new-tier-select"
        className="h-8 rounded border bg-background px-2 text-xs"
        value={tiered.newTier}
        onChange={(e) => tiered.setNewTier(e.target.value as TieredDeAiTier)}
      >
        <option value="1A">1A</option>
        <option value="1B">1B</option>
        <option value="3">3</option>
      </select>
      <Input
        className="h-8 w-24 text-xs"
        placeholder={t("novel.deai.categoryPlaceholder")}
        value={tiered.newCategory}
        onChange={(e) => tiered.setNewCategory(e.target.value)}
      />
      <Input
        type="number"
        min="0"
        max="1"
        step="0.1"
        className="h-8 w-16 text-xs"
        value={tiered.newWeight}
        onChange={(e) => tiered.setNewWeight(parseFloat(e.target.value) || 0)}
      />
      <Input
        data-testid="deai-new-suggestion-input"
        className="h-8 min-w-[160px] flex-1 text-xs"
        placeholder={t("novel.deai.addSuggestionPlaceholder")}
        value={tiered.newSuggestion}
        onChange={(e) => tiered.setNewSuggestion(e.target.value)}
      />
      <Button
        type="button"
        size="sm"
        variant="secondary"
        data-testid="deai-add-term-btn"
        onClick={tiered.handleAddCustomTerm}
      >
        {t("novel.deai.addTermButton")}
      </Button>
    </div>
  )
}

function DeAiTieredTab(props: {
  tiered: ReturnType<typeof useDeAiTieredState>
  saving: boolean
  message: string
  hasProject: boolean
}) {
  const { t } = useTranslation()
  const { tiered, saving, message, hasProject } = props
  const { activeStats } = tiered
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {/* 统计概览 */}
      <div className="flex shrink-0 flex-wrap items-center gap-4 text-xs text-muted-foreground">
        <span>{t("components.novelC.deAiSkillEditor.statTotal", { count: activeStats.totalEntries })}</span>
        <span>{t("components.novelC.deAiSkillEditor.statTier1A", { count: activeStats.tierCounts["1A"] })}</span>
        <span>{t("components.novelC.deAiSkillEditor.statTier1B", { count: activeStats.tierCounts["1B"] })}</span>
        <span>{t("components.novelC.deAiSkillEditor.statTier3", { count: activeStats.tierCounts["3"] })}</span>
        {activeStats.customCount > 0 ? <span>{t("components.novelC.deAiSkillEditor.statCustom", { count: activeStats.customCount })}</span> : null}
        {activeStats.disabledCount > 0 ? <span>{t("components.novelC.deAiSkillEditor.statDisabled", { count: activeStats.disabledCount })}</span> : null}
        <span>{t("components.novelC.deAiSkillEditor.statWeightRange", { min: activeStats.weightRange.min, max: activeStats.weightRange.max })}</span>
        <span className="text-warning-foreground">{t("novel.deai.signalWarning")}</span>
      </div>

      {/* 过滤器 */}
      <div className="flex shrink-0 items-center gap-2">
        <select
          className="h-8 rounded border bg-background px-2 text-xs"
          value={tiered.filterTier}
          onChange={(e) => tiered.setFilterTier(e.target.value as TieredDeAiTier | "all")}
        >
          <option value="all">{t("novel.deai.allGrades")}</option>
          <option value="1A">{t("novel.deai.grade1A")}</option>
          <option value="1B">{t("novel.deai.grade1B")}</option>
          <option value="3">{t("novel.deai.grade3")}</option>
        </select>
        <Input
          className="h-8 w-48 text-xs"
          placeholder={t("novel.deai.searchPlaceholder")}
          value={tiered.searchTerm}
          onChange={(e) => tiered.setSearchTerm(e.target.value)}
        />
        <span className="text-xs text-muted-foreground">
          {t("components.novelC.deAiSkillEditor.showingCount", {
            shown: tiered.filteredEntries.length,
            total: tiered.entries.length,
          })}
        </span>
      </div>

      {/* 分级表 */}
      <div className="subtle-scroll min-h-[240px] flex-1 overflow-auto rounded-md border">
        <table className="w-full text-xs border-collapse">
          <thead className="sticky top-0 bg-muted/80 backdrop-blur">
            <tr className="border-b">
              <th className="px-2 py-1.5 text-left font-medium w-28">{t("novel.deai.term")}</th>
              <th className="px-2 py-1.5 text-left font-medium w-16">{t("novel.deai.grade")}</th>
              <th className="px-2 py-1.5 text-left font-medium w-20">{t("components.novelC.deAiSkillEditor.colCategory")}</th>
              <th className="px-2 py-1.5 text-left font-medium w-16">{t("graph.weight")}</th>
              <th className="px-2 py-1.5 text-left font-medium">{t("novel.deai.rewriteSuggestion")}</th>
            </tr>
          </thead>
          <tbody>
            {tiered.filteredEntries.map((entry) => (
              <DeAiTieredEntryRow
                key={entry.term}
                entry={entry}
                onTierChange={tiered.handleTierChange}
                onWeightChange={tiered.handleWeightChange}
                onSuggestionChange={tiered.handleSuggestionChange}
                onToggleDisabled={tiered.handleToggleDisabled}
                onRemoveCustom={tiered.handleRemoveCustomEntry}
              />
            ))}
          </tbody>
        </table>
      </div>

      <DeAiAddTermForm tiered={tiered} />

      <div className="flex shrink-0 items-center gap-2">
        <Button size="sm" data-testid="deai-save-table-btn" onClick={() => void tiered.handleSaveTable()} disabled={saving || !hasProject}>
          {saving
            ? t("novel.deai.saving")
            : t("novel.deai.saveTieredOverrides")}
        </Button>
        <Button variant="outline" size="sm" onClick={tiered.handleResetTable} disabled={saving}>
          {t("novel.deai.resetTieredTable")}
        </Button>
        {message && <span className="text-sm text-muted-foreground">{message}</span>}
      </div>

      <div className="shrink-0 rounded-md border bg-muted/20 p-3 text-xs text-muted-foreground">
        <div className="font-medium mb-2">{t("novel.deai.gradeNote")}</div>
        <ul className="space-y-1 list-disc list-inside">
          <li>
            <span className="text-destructive font-medium">{t("novel.deai.grade1A")}</span>
            {t("components.novelC.deAiSkillEditor.grade1ADesc", { count: activeStats.tierCounts["1A"] })}
          </li>
          <li>
            <span className="text-warning-foreground font-medium">{t("novel.deai.grade1B")}</span>
            {t("components.novelC.deAiSkillEditor.grade1BDesc", { count: activeStats.tierCounts["1B"] })}
          </li>
          <li>
            <span className="text-info font-medium">{t("novel.deai.grade3")}</span>
            {t("components.novelC.deAiSkillEditor.grade3Desc", { count: activeStats.tierCounts["3"] })}
          </li>
          <li className="text-warning-foreground">
            {t("components.novelC.deAiSkillEditor.signalPrinciple")}
          </li>
          <li>{t("novel.deai.fallbackNote")}</li>
        </ul>
      </div>
    </div>
  )
}
