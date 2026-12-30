// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"
import {
  WRITER_DEPTH_PROFILES,
  assessWriterCapabilityReadiness,
  buildWriterDepthProfilePatch,
  resolveDefaultWritingPresetId,
  resolveRecommendedDepthProfileId,
  type OutOfBoxWritingPresetId,
  type WriterDepthProfileId,
} from "@/lib/novel/skills"
import { CreateProjectWritingPresetPicker } from "./create-project-writing-preset-picker"
import { WELCOME_WIZARD_DEPTH_PROFILE_KEY, type WriterGenreTone } from "./welcome-wizard"

function readStoredWizardDepthProfile(): WriterDepthProfileId | null {
  if (typeof localStorage === "undefined") return null
  const raw = localStorage.getItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY)
  return raw && WRITER_DEPTH_PROFILES.some((p) => p.id === raw)
    ? (raw as WriterDepthProfileId)
    : null
}

/** 建项弹窗开箱流派预设 + 深度能力档位联动状态 Hook（收敛至子模块，保持主弹窗紧凑）。 */
export function useCreateProjectOutOfBoxSelections(
  isOpen: boolean,
  novelMode: boolean,
  wizardTone: WriterGenreTone | null,
) {
  const recommendedWritingPresetId = resolveDefaultWritingPresetId(wizardTone)
  const [selectedWritingPresetId, setSelectedWritingPresetId] = useState<OutOfBoxWritingPresetId>(
    recommendedWritingPresetId,
  )
  const presetTouchedRef = useRef(false)
  const storedWizardDepthProfile = isOpen && novelMode ? readStoredWizardDepthProfile() : null
  const recommendedDepthProfileId = resolveRecommendedDepthProfileId(selectedWritingPresetId)
  const [selectedDepthProfileId, setSelectedDepthProfileId] = useState<WriterDepthProfileId>(
    storedWizardDepthProfile ?? recommendedDepthProfileId,
  )
  const depthProfileTouchedRef = useRef(false)

  useEffect(() => {
    if (!isOpen) {
      presetTouchedRef.current = false
      depthProfileTouchedRef.current = false
      return
    }
    if (!presetTouchedRef.current) {
      setSelectedWritingPresetId(recommendedWritingPresetId)
    }
  }, [isOpen, recommendedWritingPresetId])

  useEffect(() => {
    if (!isOpen || depthProfileTouchedRef.current) return
    setSelectedDepthProfileId(storedWizardDepthProfile ?? recommendedDepthProfileId)
  }, [isOpen, storedWizardDepthProfile, recommendedDepthProfileId])

  return {
    recommendedWritingPresetId,
    selectedWritingPresetId,
    recommendedDepthProfileId,
    selectedDepthProfileId,
    selectWritingPreset: (id: OutOfBoxWritingPresetId) => {
      presetTouchedRef.current = true
      setSelectedWritingPresetId(id)
    },
    selectDepthProfile: (profileId: WriterDepthProfileId) => {
      depthProfileTouchedRef.current = true
      setSelectedDepthProfileId(profileId)
    },
    resetSelections: () => {
      presetTouchedRef.current = false
      depthProfileTouchedRef.current = false
      setSelectedWritingPresetId(recommendedWritingPresetId)
      setSelectedDepthProfileId(resolveRecommendedDepthProfileId(recommendedWritingPresetId))
    },
  }
}

export function CreateProjectNovelPresetsSection({
  selectedWritingPresetId,
  recommendedWritingPresetId,
  selectedDepthProfileId,
  recommendedDepthProfileId,
  disabled,
  onSelectWritingPreset,
  onSelectDepthProfile,
}: {
  selectedWritingPresetId: OutOfBoxWritingPresetId
  recommendedWritingPresetId: ReturnType<typeof resolveDefaultWritingPresetId>
  selectedDepthProfileId: WriterDepthProfileId
  recommendedDepthProfileId: WriterDepthProfileId
  disabled?: boolean
  onSelectWritingPreset: (id: OutOfBoxWritingPresetId) => void
  onSelectDepthProfile: (profileId: WriterDepthProfileId) => void
}) {
  return (
    <>
      <CreateProjectWritingPresetPicker
        selected={selectedWritingPresetId}
        recommendedId={recommendedWritingPresetId}
        disabled={disabled}
        onSelect={onSelectWritingPreset}
      />
      <CreateProjectDepthProfilePicker
        selected={selectedDepthProfileId}
        recommendedId={recommendedDepthProfileId}
        disabled={disabled}
        onSelect={onSelectDepthProfile}
      />
    </>
  )
}

export interface CreateProjectDepthProfilePickerProps {
  selected: WriterDepthProfileId
  recommendedId: WriterDepthProfileId
  onSelect: (profileId: WriterDepthProfileId) => void
  disabled?: boolean
}

/** P1-1：新建小说项目开箱深度能力档位单选（与流派预设联动，默认一键 100% 激活核心写作能力）。 */
function CreateProjectDepthProfilePicker({
  selected,
  recommendedId,
  onSelect,
  disabled = false,
}: CreateProjectDepthProfilePickerProps) {
  const { t } = useTranslation()
  const readiness = useMemo(
    () => assessWriterCapabilityReadiness(buildWriterDepthProfilePatch(selected)),
    [selected],
  )

  return (
    <div data-testid="create-project-depth-profile-picker" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <Label>{t("project.depthProfileLabel")}</Label>
        <span
          data-testid="create-project-depth-readiness-badge"
          className="shrink-0 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-medium text-primary"
        >
          {t("novel.settings.writerDepthReadiness", {
            active: readiness.activeCount,
            total: readiness.totalCount,
            score: readiness.score,
          })}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        {t("project.depthProfileHint")}
      </p>
      <div
        role="group"
        aria-label={t("project.depthProfileLabel")}
        className="grid grid-cols-1 gap-2 sm:grid-cols-3"
      >
        {WRITER_DEPTH_PROFILES.map((profile) => {
          const isSelected = selected === profile.id
          const isRecommended = profile.id === recommendedId
          return (
            <button
              key={profile.id}
              type="button"
              disabled={disabled}
              data-testid={`depth-profile-option-${profile.id}`}
              aria-pressed={isSelected}
              onClick={() => onSelect(profile.id)}
              className={cn(
                "flex flex-col items-start gap-1 rounded-md border p-2 text-left transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50",
                isSelected
                  ? "border-primary bg-accent ring-1 ring-primary"
                  : "border-border bg-background",
              )}
            >
              <span className="flex w-full items-center justify-between gap-1">
                <span className="text-xs font-semibold leading-tight">
                  {t(`novel.settings.writerDepthProfiles.${profile.id}.label`)}
                </span>
                {isRecommended ? (
                  <span
                    data-testid={`depth-profile-recommended-${profile.id}`}
                    className="shrink-0 rounded bg-primary/15 px-1 py-0.5 text-[0.625rem] font-medium text-primary"
                  >
                    {t("project.writingPresetRecommended")}
                  </span>
                ) : null}
              </span>
              <span className="text-[0.6875rem] leading-snug text-muted-foreground">
                {t(`novel.settings.writerDepthProfiles.${profile.id}.desc`)}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
