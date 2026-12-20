// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { BookOpen, Compass, FileText, Keyboard, RotateCcw, Sparkles } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { KEYBOARD_SHORTCUTS } from "@/lib/keyboard-shortcuts"
import {
  computeOnboardingCompletionRate,
  isOnboardingFunnelOptedIn,
  readOnboardingFunnelMetrics,
  restartOnboardingWizard,
  setOnboardingFunnelOptIn,
} from "@/lib/onboarding-funnel"
import { toast } from "@/lib/toast"
import { useWikiStore } from "@/stores/wiki-store"
import { ResourceLink } from "../resource-link"

/** External documentation links displayed in the usage guide panel (locale-aware). */
const GUIDE_LINKS = [
  {
    titleKey: "settings.sections.usageGuide.links.fullGuideTitle",
    descriptionKey: "settings.sections.usageGuide.links.fullGuideDesc",
    urlZh: "https://tcnk9ik08e1c.feishu.cn/wiki/EgjtwCVpCiuOISky1HMcRCQhnhf?from=from_copylink",
    urlEn: "https://smith-106.github.io/niko-buddy/quickstart/",
    icon: BookOpen,
  },
  {
    titleKey: "settings.sections.usageGuide.links.userManualTitle",
    descriptionKey: "settings.sections.usageGuide.links.userManualDesc",
    urlZh: "https://tcnk9ik08e1c.feishu.cn/wiki/C7riwVB4HiImwjkOZ6wc7TR3n7f?from=from_copylink",
    urlEn: "https://smith-106.github.io/niko-buddy/features/writing-workspace/",
    icon: FileText,
  },
  {
    titleKey: "settings.sections.usageGuide.links.novelIntroTitle",
    descriptionKey: "settings.sections.usageGuide.links.novelIntroDesc",
    urlZh: "https://tcnk9ik08e1c.feishu.cn/wiki/AX0cwcCL5it4fFkAi01c4oA5nFb?from=from_copylink",
    urlEn: "https://smith-106.github.io/niko-buddy/features/continuity-engine/",
    icon: Sparkles,
  },
] as const

/**
 * Usage guide section listing external documentation and help resources.
 */
function UsageGuideOnboardingCard() {
  const { t } = useTranslation()
  const [funnelOptIn, setFunnelOptIn] = useState<boolean>(isOnboardingFunnelOptedIn)
  const [funnel, setFunnel] = useState(() => readOnboardingFunnelMetrics())
  const summary = computeOnboardingCompletionRate(funnel)
  const rateText = summary.completionRate === null ? "—" : `${Math.round(summary.completionRate * 100)}%`

  const handleToggleOptIn = () => {
    const next = !funnelOptIn
    setOnboardingFunnelOptIn(next)
    setFunnelOptIn(next)
    setFunnel(readOnboardingFunnelMetrics())
  }

  const handleReplayOnboarding = () => {
    const restarted = restartOnboardingWizard()
    setFunnel(restarted)
    toast.success(t("settings.sections.usageGuide.onboardingReplayDone"))
  }

  return (
    <section
      data-testid="usage-guide-onboarding"
      aria-label={t("settings.sections.usageGuide.onboardingTitle")}
      className="soft-card p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="rounded-md bg-primary/10 p-2 text-primary">
            <Compass className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0 space-y-1">
            <h3 className="text-sm font-medium">
              {t("settings.sections.usageGuide.onboardingTitle")}
            </h3>
            <p className="text-xs leading-5 text-muted-foreground">
              {t("settings.sections.usageGuide.onboardingDesc")}
            </p>
            <p
              data-testid="usage-guide-onboarding-stats"
              className="text-xs tabular-nums text-muted-foreground"
            >
              {!funnelOptIn
                ? t("settings.sections.usageGuide.onboardingOptedOut")
                : summary.totalClosed > 0
                  ? t("settings.sections.usageGuide.onboardingRate", {
                      rate: rateText,
                      completed: summary.completed,
                      skipped: summary.skipped,
                      steps: funnel?.visitedSteps.length ?? 0,
                    })
                  : t("settings.sections.usageGuide.onboardingRateNone", {
                      steps: funnel?.visitedSteps.length ?? 0,
                    })}
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="usage-guide-onboarding-reset"
          onClick={handleReplayOnboarding}
          className="gap-1.5"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          {t("settings.sections.usageGuide.onboardingReplay")}
        </Button>
      </div>
      <div className="mt-3 flex items-center justify-between gap-3 border-t border-border/60 pt-3">
        <span id="usage-guide-onboarding-optin-label" className="text-xs text-muted-foreground">
          {t("settings.sections.usageGuide.onboardingOptInLabel")}
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={funnelOptIn}
          aria-labelledby="usage-guide-onboarding-optin-label"
          data-testid="usage-guide-onboarding-optin"
          onClick={handleToggleOptIn}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors ${
            funnelOptIn ? "border-primary bg-primary" : "border-border bg-muted"
          }`}
        >
          <span
            className={`inline-block h-4 w-4 rounded-full bg-background shadow-sm transition-transform ${
              funnelOptIn ? "translate-x-5" : "translate-x-1"
            }`}
          />
        </button>
      </div>
    </section>
  )
}

export function UsageGuideSection() {
  const { t, i18n } = useTranslation()
  const isEnglish = typeof i18n?.language === "string" && i18n.language.toLowerCase().startsWith("en")
  const setActiveView = useWikiStore((s) => s.setActiveView)

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">{t("settings.sections.usageGuide.title")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("settings.sections.usageGuide.description")}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="usage-guide-open-help"
          onClick={() => setActiveView("help")}
        >
          {t("settings.sections.usageGuide.openHelp", { defaultValue: "Open In-App Help & FAQ" })}
        </Button>
      </div>

      {isEnglish && (
        <p
          data-testid="usage-guide-zh-docs-notice"
          className="rounded-md border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          {t("settings.sections.usageGuide.externalZhNotice")}
        </p>
      )}

      <div className="space-y-3">
        {GUIDE_LINKS.map((item) => {
          const Icon = item.icon
          const title = t(item.titleKey)
          const href = isEnglish ? item.urlEn : item.urlZh
          return (
            <div key={item.titleKey} className="rounded-lg border border-border p-4">
              <div className="flex items-start gap-3">
                <div className="rounded-md bg-primary/10 p-2 text-primary">
                  <Icon className="h-4 w-4" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-medium">{title}</h3>
                    <ResourceLink href={href} title={title}>
                      {t("settings.sections.usageGuide.open")}
                    </ResourceLink>
                  </div>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    {t(item.descriptionKey)}
                  </p>
                </div>
              </div>
            </div>
          )
        })}
      </div>
      <UsageGuideOnboardingCard />
      <section
        data-testid="usage-guide-shortcuts"
        aria-label={t("settings.sections.usageGuide.shortcutsTitle")}
        className="soft-card p-4"
      >
        <div className="flex items-start gap-3">
          <div className="rounded-md bg-primary/10 p-2 text-primary">
            <Keyboard className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-medium">{t("settings.sections.usageGuide.shortcutsTitle")}</h3>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t("settings.sections.usageGuide.shortcutsDesc")}
            </p>
            <dl className="mt-3 grid gap-2 sm:grid-cols-2">
              {KEYBOARD_SHORTCUTS.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5 text-xs"
                >
                  <dt className="min-w-0 text-muted-foreground">{t(item.labelKey)}</dt>
                  <dd className="shrink-0">
                    <kbd className="rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground">
                      {item.keys}
                    </kbd>
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      </section>
    </div>
  )
}
