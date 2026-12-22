import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Loader2, SlidersHorizontal } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DE_AI_STRUCTURED_RULES, getAllDeAiSkills, loadDeAiSkillConfig, saveDeAiSkillConfig, setDeAiSkillEnabled, type DeAiSkill, type DeAiSkillConfig } from "@/lib/novel/de-ai"
import { toErrorMessage } from "@/lib/utils"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { useWikiStore } from "@/stores/wiki-store"
import { ReportPage, ReportSection } from "./report-page"

const SEVERITY_LABEL_KEY: Record<string, string> = {
  critical: "components.novelA.antiAiRulesView.severityCritical",
  high: "components.novelA.antiAiRulesView.severityHigh",
  medium: "components.novelA.antiAiRulesView.severityMedium",
  low: "components.novelA.antiAiRulesView.severityLow",
}

const SEVERITY_CLASS: Record<string, string> = {
  critical: "bg-destructive/10 text-destructive",
  high: "bg-warning/15 text-warning-foreground",
  medium: "bg-muted text-foreground",
  low: "bg-muted text-muted-foreground",
}

export interface AntiAiRulesViewProps {
  readonly projectPath: string
}

/**
 * 反AI规则视图：7 类规则只读展示 + 技能启用/禁用开关（写盘）+ 生效预览统计。
 *
 * 数据源：
 * - 规则分类经 barrel 的 DE_AI_STRUCTURED_RULES 派生（保持 7 类只读展示一致）。
 * - 技能配置经 barrel 的 loadDeAiSkillConfig / saveDeAiSkillConfig /
 *   setDeAiSkillEnabled / getAllDeAiSkills（.niko-buddy/de-ai-skills.json，
 *   内部走 @/commands/fs + @tauri-apps/api/path）。
 *
 * barrel 缺口（已记下，未 deep import）：
 * - DE_AI_CATEGORIES / DeAiCategory / DE_AI_SEVERITIES 未在 @/lib/novel barrel 导出，
 *   本文件不从 @/lib/novel/de-ai-rules deep import，类别顺序从
 *   DE_AI_STRUCTURED_RULES 按首次出现顺序派生（期望 7 类）。
 */
export function AntiAiRulesView({ projectPath }: AntiAiRulesViewProps) {
  const { t } = useTranslation()
  const [config, setConfig] = useState<DeAiSkillConfig | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<{ kind: "noProject" } | { kind: "failed"; message: string } | null>(null)
  const [saveError, setSaveError] = useState<{ name: string; message: string } | null>(null)
  const [savingId, setSavingId] = useState<string | null>(null)

  // 7 类顺序：从结构化规则按首次出现派生（barrel 未导出 DE_AI_CATEGORIES 的替代）。
  const categories = useMemo(() => {
    const ordered: string[] = []
    for (const item of DE_AI_STRUCTURED_RULES) {
      if (!ordered.includes(item.category)) {
        ordered.push(item.category)
      }
    }
    return ordered
  }, [])

  const rulesByCategory = useMemo(() => {
    const grouped = new Map<string, typeof DE_AI_STRUCTURED_RULES>()
    for (const category of categories) {
      grouped.set(
        category,
        DE_AI_STRUCTURED_RULES.filter((item) => item.category === category),
      )
    }
    return grouped
  }, [categories])

  useEffect(() => {
    if (!projectPath) {
      setConfig(null)
      setLoading(false)
      setLoadError({ kind: "noProject" })
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setSaveError(null)
    void loadDeAiSkillConfig(projectPath)
      .then((loaded) => {
        if (!cancelled) {
          setConfig(loaded)
          setLoading(false)
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          const message = toErrorMessage(error)
          setConfig(null)
          setLoadError({ kind: "failed", message })
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [projectPath])

  const skills: readonly DeAiSkill[] = useMemo(() => (config ? getAllDeAiSkills(config) : []), [config])
  const disabledIds = useMemo(() => new Set(config?.disabledSkillIds ?? []), [config])
  const enabledCount = useMemo(() => skills.filter((skill) => !disabledIds.has(skill.id)).length, [skills, disabledIds])
  const disabledCount = skills.length - enabledCount

  async function handleToggle(skill: DeAiSkill, enabled: boolean): Promise<void> {
    const next = setDeAiSkillEnabled(config!, skill.id, !enabled)
    setSavingId(skill.id)
    setSaveError(null)
    try {
      await saveDeAiSkillConfig(projectPath, next)
      useWikiStore.getState().bumpDataVersion()
      setConfig(next)
    } catch (error: unknown) {
      setSaveError({ name: skill.name, message: toErrorMessage(error) })
    } finally {
      setSavingId(null)
    }
  }

  return (
    <ReportPage
      testId="anti-ai-rules-view"
      title={t("components.novelA.antiAiRulesView.title")}
      description={t("components.novelA.antiAiRulesView.description")}
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="anti-ai-open-skill-library"
          onClick={() => useWikiStore.getState().setActiveView("skillLibrary")}
        >
          {t("antiAi.openSkillLibrary", { defaultValue: "Manage in Skill Library" })}
        </Button>
      }
    >
      <ReportSection title={t("components.novelA.antiAiRulesView.nextStepTitle")}>
        <p className="text-base font-medium">{t("components.novelA.antiAiRulesView.nextStepBody")}</p>
      </ReportSection>

      <div className="flex w-full flex-col gap-2 rounded-2xl border border-border/75 bg-card px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p data-testid="anti-ai-preview" className="text-sm font-semibold text-foreground">
            {loading
              ? t("components.novelA.antiAiRulesView.countingSkills")
              : t("components.novelA.antiAiRulesView.previewSummary", { enabled: enabledCount, disabled: disabledCount, total: skills.length })}
          </p>
          <span className="text-xs tabular-nums text-muted-foreground">
            {t("components.novelA.antiAiRulesView.categoriesSummaryBadge", { count: categories.length })}
          </span>
        </div>
        {loadError ? (
          <p data-testid="anti-ai-load-error" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {loadError.kind === "noProject"
              ? t("components.novelA.antiAiRulesView.noProjectPath")
              : t("components.novelA.antiAiRulesView.loadFailed", { message: loadError.message })}
          </p>
        ) : null}
        {saveError ? (
          <p data-testid="anti-ai-save-error" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {t("components.novelA.antiAiRulesView.saveFailed", { name: saveError.name, message: saveError.message })}
          </p>
        ) : null}
      </div>

      <div className="flex flex-1 flex-col gap-4">
        <AntiAiCategoriesGrid categories={categories} rulesByCategory={rulesByCategory} />
        <AntiAiSkillsGrid loading={loading} skills={skills} disabledIds={disabledIds} savingId={savingId} onToggle={handleToggle} />
      </div>
    </ReportPage>
  )
}

function AntiAiCategoriesGrid({
  categories,
  rulesByCategory,
}: {
  categories: readonly string[]
  rulesByCategory: ReadonlyMap<string, typeof DE_AI_STRUCTURED_RULES>
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="anti-ai-categories" className="order-2 flex flex-1 flex-col gap-2.5">
      <h3 className="text-sm font-semibold text-foreground">
        {t("components.novelA.antiAiRulesView.categoriesHeading", { count: categories.length })}
      </h3>
      <ul className="columns-1 gap-3 md:columns-2 xl:columns-3">
        {categories.map((category) => {
          const rules = rulesByCategory.get(category) ?? []
          return (
            <li
              key={category}
              data-testid={`anti-ai-category-${category}`}
              className="mb-3 break-inside-avoid rounded-2xl border border-border/75 bg-card p-4"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border/70 pb-2">
                <span className="text-[15px] font-semibold text-foreground">{category}</span>
                <span className="rounded-full bg-secondary px-2 py-0.5 text-xs tabular-nums text-muted-foreground">
                  {t("components.novelA.antiAiRulesView.ruleCount", { count: rules.length })}
                </span>
              </div>
              <ul className="mt-2.5 space-y-2 text-sm leading-6 text-foreground">
                {rules.map((item, index) => {
                  const severityKey = SEVERITY_LABEL_KEY[item.severity]
                  return (
                    <li key={`${category}-${index}`} className="flex items-start gap-2">
                      <span className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-xs leading-4 ${SEVERITY_CLASS[item.severity] ?? "bg-muted text-foreground"}`}>
                        {severityKey ? t(severityKey) : item.severity}
                      </span>
                      <span className="min-w-0">{item.rule}</span>
                    </li>
                  )
                })}
              </ul>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function AntiAiSkillsGrid({
  loading,
  skills,
  disabledIds,
  savingId,
  onToggle,
}: {
  loading: boolean
  skills: readonly DeAiSkill[]
  disabledIds: ReadonlySet<string>
  savingId: string | null
  onToggle: (skill: DeAiSkill, enabled: boolean) => Promise<void>
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="anti-ai-skills" className="order-1 flex flex-col gap-3 rounded-2xl border border-border/75 bg-card p-4 sm:p-5">
      <h3 className="border-b border-border/70 pb-2 text-sm font-semibold text-foreground">
        {t("components.novelA.antiAiRulesView.skillsHeading")}
      </h3>
      {loading ? (
        <EditorialEmptyState
          surface="plain"
          className="min-h-[140px] p-4 sm:p-5"
          icon={<Loader2 className="h-4 w-4 animate-spin" />}
          title={t("components.novelA.antiAiRulesView.loadingSkills")}
        />
      ) : skills.length === 0 ? (
        <EditorialEmptyState
          surface="plain"
          testId="anti-ai-empty"
          className="min-h-[140px] p-4 sm:p-5"
          icon={<SlidersHorizontal className="h-4 w-4" />}
          title={t("components.novelA.antiAiRulesView.emptySkillsTitle")}
          description={t("components.novelA.antiAiRulesView.emptySkillsDesc")}
        />
      ) : (
        <ul className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
          {skills.map((skill) => {
            const enabled = !disabledIds.has(skill.id)
            const saving = savingId === skill.id
            const builtInKey =
              skill.source === "built-in" && !skill.updatedAt ? skill.templateId : undefined
            const displayName = builtInKey
              ? t(`components.novelFinal.runtimeLabels.skillMeta.builtInDeAi.${builtInKey}.name`, {
                  defaultValue: skill.name,
                })
              : skill.name
            const displayDescription = builtInKey
              ? t(`components.novelFinal.runtimeLabels.skillMeta.builtInDeAi.${builtInKey}.description`, {
                  defaultValue: skill.description,
                })
              : skill.description
            return (
              <li
                key={skill.id}
                data-testid={`anti-ai-skill-${skill.id}`}
                className="flex items-center justify-between gap-3 rounded-xl bg-secondary/45 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-sm font-semibold text-foreground">{displayName}</span>
                  {displayDescription ? (
                    <span className="text-xs text-muted-foreground">{displayDescription}</span>
                  ) : null}
                  <span className="sr-only">{skill.id}</span>
                  <span
                    data-testid={`anti-ai-skill-status-${skill.id}`}
                    className={`text-xs ${enabled ? "text-success-foreground" : "text-muted-foreground"}`}
                  >
                    {enabled
                      ? t("components.novelA.antiAiRulesView.statusEnabled")
                      : t("components.novelA.antiAiRulesView.statusDisabled")}
                  </span>
                </div>
                <button
                  type="button"
                  data-testid={`anti-ai-toggle-${skill.id}`}
                  aria-label={
                    enabled
                      ? t("components.novelA.antiAiRulesView.disableSkillAria", { name: displayName })
                      : t("components.novelA.antiAiRulesView.enableSkillAria", { name: displayName })
                  }
                  disabled={savingId !== null}
                  onClick={() => void onToggle(skill, enabled)}
                  className="shrink-0 rounded-full border border-border/75 bg-card px-3 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  {saving
                    ? t("components.novelA.antiAiRulesView.saving")
                    : enabled
                      ? t("components.novelA.antiAiRulesView.disable")
                      : t("components.novelA.antiAiRulesView.enable")}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
