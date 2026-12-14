// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { BookOpen, FileText, Keyboard, Sparkles } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { KEYBOARD_SHORTCUTS } from "@/lib/keyboard-shortcuts"
import { useWikiStore } from "@/stores/wiki-store"
import { ResourceLink } from "../resource-link"

/** External documentation links displayed in the usage guide panel. */
const GUIDE_LINKS = [
  {
    titleKey: "settings.sections.usageGuide.links.fullGuideTitle",
    descriptionKey: "settings.sections.usageGuide.links.fullGuideDesc",
    url: "https://tcnk9ik08e1c.feishu.cn/wiki/EgjtwCVpCiuOISky1HMcRCQhnhf?from=from_copylink",
    icon: BookOpen,
  },
  {
    titleKey: "settings.sections.usageGuide.links.userManualTitle",
    descriptionKey: "settings.sections.usageGuide.links.userManualDesc",
    url: "https://tcnk9ik08e1c.feishu.cn/wiki/C7riwVB4HiImwjkOZ6wc7TR3n7f?from=from_copylink",
    icon: FileText,
  },
  {
    titleKey: "settings.sections.usageGuide.links.novelIntroTitle",
    descriptionKey: "settings.sections.usageGuide.links.novelIntroDesc",
    url: "https://tcnk9ik08e1c.feishu.cn/wiki/AX0cwcCL5it4fFkAi01c4oA5nFb?from=from_copylink",
    icon: Sparkles,
  },
] as const

/**
 * Usage guide section listing external documentation and help resources.
 */
export function UsageGuideSection() {
  const { t } = useTranslation()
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

      <div className="space-y-3">
        {GUIDE_LINKS.map((item) => {
          const Icon = item.icon
          const title = t(item.titleKey)
          return (
            <div key={item.url} className="rounded-lg border border-border p-4">
              <div className="flex items-start gap-3">
                <div className="rounded-md bg-primary/10 p-2 text-primary">
                  <Icon className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-medium">{title}</h3>
                    <ResourceLink href={item.url} title={title}>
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
