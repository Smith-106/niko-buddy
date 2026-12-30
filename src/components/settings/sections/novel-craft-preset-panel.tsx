// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ALL_OPTIONAL_WRITING_SKILLS, BUILT_IN_CRAFT_PRESETS, DEFAULT_BUILTIN_WRITING_SKILLS, applyCraftPresetToProject, computeMissingPresetSkills, computeRuntimeSkillBudgetTokens, loadCraftPresetJournal, loadCustomCraftPresets, loadUserSkillConfig, parseCustomCraftPresetsJson, resolveBuiltinSkillTagDisplayLabel, resolveBuiltinWritingSkillDisplayName, resolveEnabledWritingSkills, rollbackLastCraftPreset, saveCustomCraftPresets } from "@/lib/novel/skills"
import type { CraftPresetDefinition, CraftPresetJournalEntry, UserSkill } from "@/lib/novel/skills"
import { estimateTokens } from "@/lib/token-estimator"
import { toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"
import type { NovelConfig, TaskPromptKey } from "@/stores/wiki-store"
import { NOVEL_GROUP_HEADING_CLASS } from "./novel-section-style"

export interface NovelCraftPresetPanelProps {
  projectPath?: string
  novelConfig: NovelConfig
  availableSkills?: readonly UserSkill[]
  windowTokens?: number
  onPresetApplied: (nextNovelConfig: NovelConfig) => void
  onRollbackApplied: () => Promise<void>
  /** 由外层折叠容器承接标题与外框时设为 true，避免重复 h3 与双层边框。 */
  hideHeader?: boolean
}

export function NovelCraftPresetPanel({
  projectPath,
  novelConfig,
  availableSkills,
  onPresetApplied,
  onRollbackApplied,
  hideHeader = false,
}: NovelCraftPresetPanelProps) {
  const { t } = useTranslation()
  const [customPresets, setCustomPresets] = useState<CraftPresetDefinition[]>([])
  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    novelConfig.activeCraftPresetId || BUILT_IN_CRAFT_PRESETS[0].id,
  )
  const [busy, setBusy] = useState(false)
  const [journalEntries, setJournalEntries] = useState<CraftPresetJournalEntry[]>([])
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const allPresets = useMemo(() => {
    const byId = new Map<string, CraftPresetDefinition>()
    for (const p of BUILT_IN_CRAFT_PRESETS) byId.set(p.id, p)
    for (const p of customPresets) byId.set(p.id, p)
    return [...byId.values()]
  }, [customPresets])

  const lastCommitted = useMemo(
    () => [...journalEntries].reverse().find((e) => e.status === "committed") ?? null,
    [journalEntries],
  )

  useEffect(() => {
    if (novelConfig.activeCraftPresetId) {
      setSelectedPresetId(novelConfig.activeCraftPresetId)
    }
  }, [novelConfig.activeCraftPresetId])

  useEffect(() => {
    if (!projectPath) {
      setJournalEntries([])
      setCustomPresets([])
      return
    }
    let cancelled = false
    loadCraftPresetJournal(projectPath)
      .then((journal) => {
        if (!cancelled) setJournalEntries(journal.entries)
      })
      .catch(() => {
        if (!cancelled) setJournalEntries([])
      })
    loadCustomCraftPresets(projectPath)
      .then((loaded) => {
        if (!cancelled) setCustomPresets(loaded)
      })
      .catch(() => {
        if (!cancelled) setCustomPresets([])
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, novelConfig.activeCraftPresetId])

  const selectedPreset = useMemo(
    () => allPresets.find((p) => p.id === selectedPresetId) ?? allPresets[0] ?? BUILT_IN_CRAFT_PRESETS[0],
    [allPresets, selectedPresetId],
  )

  const missingSkills = useMemo(() => {
    if (!availableSkills) return []
    return computeMissingPresetSkills(selectedPreset, availableSkills)
  }, [selectedPreset, availableSkills])

  async function handleApply() {
    if (!projectPath || busy) return
    setBusy(true)
    try {
      const result = await applyCraftPresetToProject(projectPath, selectedPreset, {
        baseNovelConfig: novelConfig,
      })
      onPresetApplied(result.updatedNovelConfig)
      const journal = await loadCraftPresetJournal(projectPath)
      setJournalEntries(journal.entries)
      toast.success(
        t("novel.craftPreset.applySuccess", {
          name: t(`novel.craftPreset.presets.${selectedPreset.id}.name`, {
            defaultValue: selectedPreset.name,
          }),
        }),
      )
    } catch (err) {
      toast.error(toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleRollback() {
    if (!projectPath || busy || !lastCommitted) return
    setBusy(true)
    try {
      const res = await rollbackLastCraftPreset(projectPath)
      await onRollbackApplied()
      const journal = await loadCraftPresetJournal(projectPath)
      setJournalEntries(journal.entries)
      toast.success(
        t("novel.craftPreset.rollbackSuccess", { name: res.presetName }),
      )
    } catch (err) {
      toast.error(toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleImportJsonFile(file: File | null | undefined) {
    if (!file) return
    try {
      const raw = await file.text()
      const imported = parseCustomCraftPresetsJson(raw)
      const mergedMap = new Map<string, CraftPresetDefinition>()
      for (const p of customPresets) mergedMap.set(p.id, p)
      for (const p of imported) mergedMap.set(p.id, p)
      const nextCustom = [...mergedMap.values()]
      setCustomPresets(nextCustom)
      setSelectedPresetId(imported[0].id)
      if (projectPath) {
        await saveCustomCraftPresets(projectPath, nextCustom)
      }
      toast.success(
        t("novel.craftPreset.importSuccess", { count: imported.length }),
      )
    } catch (err) {
      toast.error(toErrorMessage(err))
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = ""
    }
  }

  return (
    <div
      className={hideHeader ? "space-y-3" : "space-y-3 rounded-lg border p-4"}
      data-testid="novel-craft-preset-panel"
    >
      {hideHeader ? null : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className={NOVEL_GROUP_HEADING_CLASS}>
              {t("novel.craftPreset.title")}
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              {t("novel.craftPreset.description")}
            </p>
          </div>
          {novelConfig.activeCraftPresetId ? (
            <span className="rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
              {t("novel.craftPreset.activeBadge", { id: novelConfig.activeCraftPresetId })}
            </span>
          ) : null}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <select
          data-testid="craft-preset-select"
          aria-label={t("novel.craftPreset.selectAria")}
          value={selectedPresetId}
          onChange={(e) => setSelectedPresetId(e.target.value)}
          className="h-9 min-w-[260px] flex-1 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
        >
          {allPresets.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {t(`novel.craftPreset.presets.${preset.id}.name`, { defaultValue: preset.name })}
            </option>
          ))}
        </select>
        <Button
          type="button"
          size="sm"
          data-testid="craft-preset-apply"
          disabled={!projectPath || busy}
          onClick={() => void handleApply()}
        >
          {busy
            ? t("novel.craftPreset.applying")
            : t("novel.craftPreset.apply")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="craft-preset-rollback"
          disabled={!projectPath || busy || !lastCommitted}
          onClick={() => void handleRollback()}
        >
          {t("novel.craftPreset.rollback")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="craft-preset-import"
          disabled={busy}
          onClick={() => fileInputRef.current?.click()}
        >
          {t("novel.craftPreset.importJson")}
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          data-testid="craft-preset-import-input"
          className="hidden"
          onChange={(e) => void handleImportJsonFile(e.target.files?.[0])}
        />
      </div>

      <div className="space-y-1 rounded-md border bg-muted/20 p-3 text-xs text-muted-foreground">
        <div>
          <strong className="text-foreground">{t("novel.craftPreset.genresLabel")}</strong>
          {t(`novel.craftPreset.presets.${selectedPreset.id}.genres`, {
            defaultValue: selectedPreset.genres.join(" / "),
          })}
        </div>
        <div>
          <strong className="text-foreground">{t("novel.craftPreset.expertsLabel")}</strong>
          {selectedPreset.primaryExpert}{selectedPreset.secondaryExpert ? ` + ${selectedPreset.secondaryExpert}` : ""}
        </div>
        <div>
          <strong className="text-foreground">{t("novel.craftPreset.writingSkillsLabel")}</strong>
          {selectedPreset.taskSkillNames.writing
            .map((name) => resolveTaskSkillDisplayName(name, undefined, t))
            .join(", ")}
        </div>
        <div>
          <strong className="text-foreground">{t("novel.craftPreset.hintLabel")}</strong>
          {t(`novel.craftPreset.presets.${selectedPreset.id}.hint`, {
            defaultValue: selectedPreset.extraPromptHint,
          })}
        </div>
      </div>

      {missingSkills.length > 0 ? (
        <div
          data-testid="craft-preset-missing-skills"
          className="space-y-1 rounded-md border border-warning/60 bg-warning/10 p-3 text-xs text-warning-foreground"
        >
          <div className="font-medium">
            {t("novel.craftPreset.missingSkillsTitle", { count: missingSkills.length })}
          </div>
          <div className="font-mono break-words">
            {missingSkills.map((name) => resolveTaskSkillDisplayName(name, undefined, t)).join(", ")}
          </div>
          <div>
            {t("novel.craftPreset.missingSkillsHint")}
          </div>
        </div>
      ) : null}

      {journalEntries.length > 0 ? (
        <details
          data-testid="craft-preset-history"
          className="rounded-md border bg-muted/10 px-3 py-2 text-xs text-muted-foreground"
        >
          <summary className="cursor-pointer font-medium text-foreground">
            {t("novel.craftPreset.historyTitle", { count: journalEntries.length })}
          </summary>
          <ul className="mt-2 space-y-1.5">
            {[...journalEntries].reverse().slice(0, 10).map((entry) => (
              <li
                key={entry.txId}
                className="flex flex-wrap items-center justify-between gap-2 border-t pt-1.5"
              >
                <span className="truncate font-medium text-foreground">{entry.presetName}</span>
                <span className="flex items-center gap-2">
                  <span
                    className={`rounded px-1.5 py-0.5 text-[0.6875rem] ${
                      entry.status === "committed"
                        ? "bg-success/15 text-success-foreground"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {entry.status === "committed"
                      ? t("novel.craftPreset.statusCommitted")
                      : t("novel.craftPreset.statusRolledBack")}
                  </span>
                  <span className="font-mono text-[0.6875rem]">{entry.appliedAt.slice(0, 19).replace("T", " ")}</span>
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  )
}

const DEFAULT_BUILTIN_WRITING_SKILL_BY_NAME = new Map(
  [...(DEFAULT_BUILTIN_WRITING_SKILLS ?? []), ...(ALL_OPTIONAL_WRITING_SKILLS ?? [])].map(
    (skill) => [skill.name, skill] as const,
  ),
)

function resolveTaskSkillDisplayName(
  name: string,
  skillByName: ReadonlyMap<string, UserSkill> | undefined,
  t: (key: string, options?: { defaultValue?: string }) => string,
): string {
  const matched = skillByName?.get(name) ?? DEFAULT_BUILTIN_WRITING_SKILL_BY_NAME.get(name)
  return matched ? resolveBuiltinWritingSkillDisplayName(matched, t) : name
}

export interface TaskSkillChipPickerProps {
  taskKey: TaskPromptKey
  selectedNames: readonly string[]
  availableSkills: readonly UserSkill[]
  windowTokens?: number
  onChange: (nextNames: string[]) => void
}

export function TaskSkillChipPicker({
  taskKey,
  selectedNames,
  availableSkills,
  windowTokens,
  onChange,
}: TaskSkillChipPickerProps) {
  const { t } = useTranslation()
  const [search, setSearch] = useState("")

  const stageForBudget =
    taskKey === "outline"
      ? "outline"
      : taskKey === "review"
        ? "review"
        : taskKey === "summary"
          ? "summary"
          : taskKey === "extract"
            ? "extract"
            : "writing"
  const budgetTokens = computeRuntimeSkillBudgetTokens(stageForBudget, windowTokens)

  const skillByName = useMemo(() => {
    const map = new Map<string, UserSkill>()
    for (const s of availableSkills) {
      if (!map.has(s.name)) map.set(s.name, s)
    }
    return map
  }, [availableSkills])

  const estimatedUsedTokens = useMemo(() => {
    let total = 0
    for (const name of selectedNames) {
      const skill = skillByName.get(name)
      const body = skill?.content?.trim() || skill?.contentCache?.trim() || ""
      total += body ? estimateTokens(`### ${name}\n${body}`) : 350
    }
    return total
  }, [selectedNames, skillByName])

  const filteredCandidates = useMemo(() => {
    const q = search.trim().toLowerCase()
    return availableSkills
      .filter((skill) => {
        if (!q) return true
        const displayName = resolveBuiltinWritingSkillDisplayName(skill, t)
        return (
          skill.name.toLowerCase().includes(q)
          || displayName.toLowerCase().includes(q)
          || skill.description.toLowerCase().includes(q)
          || skill.tags.some(
            (tag) =>
              tag.toLowerCase().includes(q)
              || resolveBuiltinSkillTagDisplayLabel(tag, t).toLowerCase().includes(q),
          )
        )
      })
      .slice(0, 16)
  }, [availableSkills, search, t])

  const overBudget = estimatedUsedTokens > budgetTokens
  const searchSkillLabel = t("novel.craftPreset.searchSkillPlaceholder")

  function toggleName(name: string) {
    if (selectedNames.includes(name)) {
      onChange(selectedNames.filter((n) => n !== name))
    } else {
      onChange([...selectedNames, name])
    }
  }

  return (
    <div className="space-y-2 rounded-md border bg-muted/10 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-xs font-normal text-muted-foreground">
          {t("novel.craftPreset.chipPickerTitle")}
        </span>
        <span
          data-testid={`task-skill-budget-${taskKey}`}
          className={overBudget ? "font-medium text-destructive" : "text-muted-foreground"}
        >
          {t("novel.craftPreset.budgetUsage", { used: estimatedUsedTokens, budget: budgetTokens })}
          {overBudget ? t("novel.craftPreset.budgetOver") : ""}
        </span>
      </div>

      {selectedNames.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {selectedNames.map((name) => {
            const exists = skillByName.has(name)
            return (
              <button
                key={name}
                type="button"
                onClick={() => toggleName(name)}
                className={`inline-flex min-h-6 items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${
                  exists
                    ? "border-primary/40 bg-primary/10 text-primary"
                    : "border-warning/60 bg-warning/10 text-warning-foreground"
                }`}
                title={
                  exists
                    ? t("novel.craftPreset.removeSkillTitle")
                    : t("novel.craftPreset.missingSkillChipTitle")
                }
              >
                <span>{resolveTaskSkillDisplayName(name, skillByName, t)}</span>
                <span aria-hidden="true">×</span>
              </button>
            )
          })}
        </div>
      ) : null}

      {availableSkills.length > 0 ? (
        <div className="space-y-1.5">
          <Input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label={searchSkillLabel}
            placeholder={searchSkillLabel}
            className="h-7 text-xs"
          />
          <div className="flex flex-wrap gap-1">
            {filteredCandidates.map((skill) => {
              const active = selectedNames.includes(skill.name)
              return (
                <button
                  key={skill.id}
                  type="button"
                  onClick={() => toggleName(skill.name)}
                  className={`inline-flex min-h-6 items-center rounded border px-2 py-0.5 text-xs transition-colors ${
                    active
                      ? "border-primary bg-primary text-primary-foreground"
                      : "bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  {active ? "✓ " : "+ "}
                  {resolveBuiltinWritingSkillDisplayName(skill, t)}
                </button>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function useProjectAvailableWritingSkills(projectPath?: string): UserSkill[] {
  const [skills, setSkills] = useState<UserSkill[]>([])
  useEffect(() => {
    let cancelled = false
    loadUserSkillConfig(projectPath)
      .then((cfg) => {
        if (!cancelled) setSkills(resolveEnabledWritingSkills(cfg))
      })
      .catch(() => {
        if (!cancelled) setSkills([])
      })
    return () => {
      cancelled = true
    }
  }, [projectPath])
  return skills
}
