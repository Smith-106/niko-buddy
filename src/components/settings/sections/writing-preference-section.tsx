// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Plus, Trash2 } from "lucide-react"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { useWikiStore } from "@/stores/wiki-store"
import {
  listPreferences,
  addPreferenceForProject,
  deletePreferenceForProject,
} from "@/lib/user-memory/session"
import type { UserPreference } from "@/lib/user-memory/types"
import { DE_AI_CATEGORIES } from "@/lib/novel/kernel"
import { logger, toErrorMessage } from "@/lib/utils"

/**
 * 人类可读标签 → 内部 key 前缀映射（PR8 录入门槛：普通作者零内部记号暴露）。
 * 标签即下拉选项；value 由用户输入（数值/文本）。
 */
const PREFERENCE_PRESETS: Array<{ labelKey: string; key: string; category: UserPreference["category"]; hintKey: string }> = [
  { labelKey: "settings.sections.novel.writingPreference.presets.factsWeight", key: "dim:facts", category: "review", hintKey: "settings.sections.novel.writingPreference.presets.factsWeightHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.plotWeight", key: "dim:plot", category: "review", hintKey: "settings.sections.novel.writingPreference.presets.plotWeightHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.characterWeight", key: "dim:character", category: "review", hintKey: "settings.sections.novel.writingPreference.presets.characterWeightHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.pacingWeight", key: "dim:pacing", category: "review", hintKey: "settings.sections.novel.writingPreference.presets.pacingWeightHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.continuityWeight", key: "dim:continuity", category: "review", hintKey: "settings.sections.novel.writingPreference.presets.continuityWeightHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.pullWeight", key: "dim:pull", category: "review", hintKey: "settings.sections.novel.writingPreference.presets.pullWeightHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.vocabBoost", key: `deai_boost:${DE_AI_CATEGORIES[0]}`, category: "vocabulary", hintKey: "settings.sections.novel.writingPreference.presets.boostHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.sentenceBoost", key: `deai_boost:${DE_AI_CATEGORIES[1]}`, category: "vocabulary", hintKey: "settings.sections.novel.writingPreference.presets.boostHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.narrativeBoost", key: `deai_boost:${DE_AI_CATEGORIES[2]}`, category: "vocabulary", hintKey: "settings.sections.novel.writingPreference.presets.boostHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.rhythmBoost", key: `deai_boost:${DE_AI_CATEGORIES[6]}`, category: "vocabulary", hintKey: "settings.sections.novel.writingPreference.presets.boostHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.dialogBoost", key: `deai_boost:${DE_AI_CATEGORIES[3]}`, category: "vocabulary", hintKey: "settings.sections.novel.writingPreference.presets.boostHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.psychBoost", key: `deai_boost:${DE_AI_CATEGORIES[4]}`, category: "vocabulary", hintKey: "settings.sections.novel.writingPreference.presets.boostHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.sceneBoost", key: `deai_boost:${DE_AI_CATEGORIES[5]}`, category: "vocabulary", hintKey: "settings.sections.novel.writingPreference.presets.boostHint" },
  { labelKey: "settings.sections.novel.writingPreference.presets.avoidWords", key: "avoid_words", category: "vocabulary", hintKey: "settings.sections.novel.writingPreference.presets.avoidWordsHint" },
]

function WritingPreferenceCard({
  t,
  selectedPreset,
  setSelectedPreset,
  preset,
  value,
  setValue,
  busy,
  prefs,
  onAdd,
  onDelete,
}: {
  t: ReturnType<typeof useTranslation>["t"]
  selectedPreset: string
  setSelectedPreset: (value: string) => void
  preset: (typeof PREFERENCE_PRESETS)[number]
  value: string
  setValue: (value: string) => void
  busy: boolean
  prefs: UserPreference[]
  onAdd: () => void
  onDelete: (id: string) => void
}) {
  return (
    <div className="grid gap-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-40 flex-1 space-y-1">
          <Label htmlFor="writing-preference-preset" className="text-xs">
            {t("settings.sections.novel.writingPreference.preset")}
          </Label>
          <select
            id="writing-preference-preset"
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
            value={selectedPreset}
            onChange={(e) => setSelectedPreset(e.target.value)}
          >
            {PREFERENCE_PRESETS.map((p) => (
              <option key={p.key} value={p.key}>{t(p.labelKey)}</option>
            ))}
          </select>
          <p className="text-xs text-muted-foreground">{t(preset.hintKey)}</p>
        </div>
        <div className="min-w-40 flex-1 space-y-1">
          <Label htmlFor="writing-preference-value" className="text-xs">
            {t("settings.sections.novel.writingPreference.value")}
          </Label>
          <Input
            id="writing-preference-value"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={
              preset.category === "review"
                ? "0.3"
                : t("settings.sections.novel.writingPreference.wordsPlaceholder")
            }
          />
        </div>
        <Button type="button" size="sm" onClick={onAdd} disabled={busy || !value.trim()}>
          <Plus className="mr-1 h-4 w-4" />
          {t("settings.sections.novel.writingPreference.add")}
        </Button>
      </div>

      {prefs.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t("settings.sections.novel.writingPreference.empty")}
        </p>
      ) : (
        <ul className="divide-y rounded-md border">
          {prefs.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
              <div className="min-w-0">
                <span className="font-medium">{p.label ?? p.key}</span>
                <span className="ml-2 text-muted-foreground">{p.value}</span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                disabled={busy}
                onClick={() => onDelete(p.id)}
                aria-label={t("settings.sections.novel.writingPreference.delete")}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** 写作偏好区块：平铺列表 + 新增/删除（编辑降级为删后重建，GLM Q2 最小形态）。 */
export function WritingPreferenceSection({ hideHeader = false }: { hideHeader?: boolean } = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const [prefs, setPrefs] = useState<UserPreference[]>([])
  const [selectedPreset, setSelectedPreset] = useState(PREFERENCE_PRESETS[0]!.key)
  const [value, setValue] = useState("")
  const [busy, setBusy] = useState(false)

  const projectPath = project?.path
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const projectPathRef = useRef(projectPath)
  projectPathRef.current = projectPath

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(
    async (targetPath: string | undefined = projectPath) => {
      const seq = ++requestSeqRef.current
      if (!targetPath) {
        if (mountedRef.current) setPrefs([])
        return
      }
      try {
        const items = await listPreferences(targetPath)
        if (!mountedRef.current || requestSeqRef.current !== seq) return
        setPrefs(items)
      } catch (error) {
        logger.warn("WritingPreferenceSection", "listPreferences failed", { error: toErrorMessage(error) })
      }
    },
    [projectPath],
  )

  useEffect(() => {
    void refresh(projectPath)
  }, [projectPath, refresh])

  const preset = useMemo(
    () => PREFERENCE_PRESETS.find((p) => p.key === selectedPreset)!,
    [selectedPreset],
  )

  const handleAdd = async () => {
    const targetPath = projectPath
    const trimmed = value.trim()
    if (!targetPath || !trimmed) return
    setBusy(true)
    try {
      await addPreferenceForProject(targetPath, {
        key: preset.key,
        value: trimmed,
        category: preset.category,
        label: t(preset.labelKey),
      })
      if (mountedRef.current && projectPathRef.current === targetPath) {
        setValue("")
        await refresh(targetPath)
      }
    } catch (error) {
      logger.warn("WritingPreferenceSection", "addPreferenceForProject failed", { error: toErrorMessage(error) })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleDelete = async (id: string) => {
    const targetPath = projectPath
    if (!targetPath) return
    setBusy(true)
    try {
      await deletePreferenceForProject(targetPath, id)
      if (mountedRef.current && projectPathRef.current === targetPath) {
        await refresh(targetPath)
      }
    } catch (error) {
      logger.warn("WritingPreferenceSection", "deletePreferenceForProject failed", { error: toErrorMessage(error) })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  return (
    <div className="space-y-2">
      {hideHeader ? null : (
        <div>
          <h3 className="text-sm leading-none font-medium">
            {t("settings.sections.novel.writingPreference.title")}
          </h3>
          <p className="text-xs text-muted-foreground">
            {t("settings.sections.novel.writingPreference.description", {
              defaultValue: "Manually configure personalized review scoring weights and de-AI writing preferences for this project.",
            })}
          </p>
        </div>
      )}

      <WritingPreferenceCard
        t={t}
        selectedPreset={selectedPreset}
        setSelectedPreset={setSelectedPreset}
        preset={preset}
        value={value}
        setValue={setValue}
        busy={busy}
        prefs={prefs}
        onAdd={() => void handleAdd()}
        onDelete={(id) => void handleDelete(id)}
      />
    </div>
  )
}
