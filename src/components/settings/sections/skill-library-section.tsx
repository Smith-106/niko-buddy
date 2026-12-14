import { BookOpen, ExternalLink } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { useWikiStore } from "@/stores/wiki-store"

/**
 * 技能库设置入口卡片：直达统一技能库（UnifiedSkillLibraryView），
 * 消除旧只读 3 卡片硬编码占位与失真文案。
 */
export function SkillLibrarySection() {
  const { t } = useTranslation()
  const title = t("settings.sections.skillLibrary.title", {
    defaultValue: "Skill Library",
  })

  return (
    <section
      className="space-y-4"
      aria-label={title}
      data-testid="skill-library-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-card p-4">
        <div className="flex items-start gap-3">
          <BookOpen className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
          <div className="space-y-1">
            <h2 className="text-base font-semibold">{title}</h2>
            <p className="text-sm text-muted-foreground">
              {t("settings.sections.skillLibrary.description", {
                defaultValue:
                  "Browse, toggle, and customize built-in and custom de-AI, writing, and soul skills in the unified Skill Library.",
              })}
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="default"
          size="sm"
          data-testid="skill-library-open-unified"
          onClick={() => useWikiStore.getState().setActiveView("skillLibrary")}
        >
          <ExternalLink className="h-4 w-4" />
          {t("settings.sections.skillLibrary.openUnifiedBtn", {
            defaultValue: "Open Skill Library",
          })}
        </Button>
      </div>
    </section>
  )
}
