// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import {
  WRITER_DEPTH_PROFILES,
  assessWriterCapabilityReadiness,
  buildWriterDepthProfilePatch,
  detectActiveWriterDepthProfile,
  type WriterDepthProfileId,
} from "@/lib/novel/skills"
import type { NovelConfig } from "@/types/app-config"

export interface WriterDepthProfileCardProps {
  novelConfig: Partial<NovelConfig>
  onApplyProfile: (patch: Partial<NovelConfig>, profileId: WriterDepthProfileId) => void | Promise<void>
}

/**
 * 面向普通网文作者的「深度写作能力一键激活」卡片（口径 B）：
 * 展示当前 6 项核心深度能力的激活就绪度，并提供 3 档透明预设一键启用。
 */
export function WriterDepthProfileCard({
  novelConfig,
  onApplyProfile,
}: WriterDepthProfileCardProps) {
  const { t } = useTranslation()
  const activeProfile = useMemo(
    () => detectActiveWriterDepthProfile(novelConfig),
    [novelConfig],
  )
  const readiness = useMemo(
    () => assessWriterCapabilityReadiness(novelConfig),
    [novelConfig],
  )

  return (
    <div
      data-testid="writer-depth-profile-card"
      className="space-y-2.5 rounded-md border border-border bg-card/50 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h4 className="text-sm font-medium text-foreground">
            {t("novel.settings.writerDepthProfileTitle")}
          </h4>
          <p className="text-xs text-muted-foreground">
            {t("novel.settings.writerDepthProfileHint")}
          </p>
        </div>
        <span
          data-testid="writer-depth-readiness-badge"
          className="shrink-0 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary"
        >
          {t("novel.settings.writerDepthReadiness", {
            active: readiness.activeCount,
            total: readiness.totalCount,
            score: readiness.score,
          })}
        </span>
      </div>

      <div
        role="group"
        aria-label={t("novel.settings.writerDepthProfileTitle")}
        className="grid grid-cols-1 gap-2 sm:grid-cols-3"
      >
        {WRITER_DEPTH_PROFILES.map((profile) => {
          const isActive = activeProfile === profile.id
          return (
            <button
              key={profile.id}
              type="button"
              data-testid={`writer-depth-profile-${profile.id}`}
              aria-pressed={isActive}
              onClick={() => void onApplyProfile(buildWriterDepthProfilePatch(profile.id), profile.id)}
              className={`flex flex-col items-start gap-1 rounded-md border p-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                isActive
                  ? "border-primary bg-primary/10 text-foreground ring-1 ring-primary"
                  : "border-border bg-background hover:bg-accent"
              }`}
            >
              <span className="flex w-full items-center justify-between gap-1">
                <span className="text-xs font-semibold">
                  {t(`novel.settings.writerDepthProfiles.${profile.id}.label`)}
                </span>
                {profile.id === "balanced_pro" ? (
                  <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[0.625rem] font-medium text-primary">
                    {t("novel.settings.writerDepthRecommended")}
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

      {activeProfile === "custom" ? (
        <p data-testid="writer-depth-custom-note" className="text-[0.6875rem] text-muted-foreground">
          {t("novel.settings.writerDepthCustomNote")}
        </p>
      ) : null}
    </div>
  )
}
