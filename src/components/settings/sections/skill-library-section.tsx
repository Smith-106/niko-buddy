import { BookOpen } from "lucide-react"
import { useTranslation } from "react-i18next"
import { UnifiedSkillLibraryView } from "@/components/skill-library/unified-skill-library-view"
import { UnifiedSkillLibrarySidebarPanel } from "@/components/skill-library/unified-skill-library-sidebar-panel"

/**
 * 技能库设置分区：直接内嵌统一技能库（侧栏筛选 + 主编辑器），
 * Epic #100 Tier 2.3 收编后用户零功能损失，无需跳转独立顶层视图。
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
      <div className="flex items-start gap-3 rounded-lg border bg-card p-4">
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
      <div
        data-testid="skill-library-embedded-workspace"
        className="flex h-[680px] min-h-[520px] overflow-hidden rounded-lg border bg-card"
      >
        <div className="w-64 shrink-0 overflow-hidden border-r">
          <UnifiedSkillLibrarySidebarPanel />
        </div>
        <div className="min-w-0 flex-1 overflow-hidden">
          <UnifiedSkillLibraryView />
        </div>
      </div>
    </section>
  )
}
