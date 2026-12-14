import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Loader2, SlidersHorizontal } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DE_AI_STRUCTURED_RULES, getAllDeAiSkills, loadDeAiSkillConfig, saveDeAiSkillConfig, setDeAiSkillEnabled, type DeAiSkill, type DeAiSkillConfig } from "@/lib/novel/de-ai"
import { toErrorMessage } from "@/lib/utils"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { useWikiStore } from "@/stores/wiki-store"
import { ReportPage, ReportSection } from "./report-page"

const SEVERITY_LABEL: Record<string, string> = {
  critical: "严重",
  high: "高",
  medium: "中",
  low: "低",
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
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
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
      setLoadError("未选择项目路径")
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
          setLoadError(`加载失败：${message}`)
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [projectPath])

  const skills: readonly DeAiSkill[] = useMemo(
    () => (config ? getAllDeAiSkills(config) : []),
    [config],
  )
  const disabledIds = useMemo(
    () => new Set(config?.disabledSkillIds ?? []),
    [config],
  )
  const enabledCount = useMemo(
    () => skills.filter((skill) => !disabledIds.has(skill.id)).length,
    [skills, disabledIds],
  )
  const disabledCount = skills.length - enabledCount

  async function handleToggle(skill: DeAiSkill, enabled: boolean): Promise<void> {
    /* v8 ignore next -- 台账 anti-ai-rules-view.tsx L121：config 缺失时技能列表恒空（L107）故无触发按钮；savingId 非空时按钮 disabled（L233） */
    if (!config || savingId !== null) return
    const next = setDeAiSkillEnabled(config, skill.id, !enabled)
    setSavingId(skill.id)
    setSaveError(null)
    try {
      await saveDeAiSkillConfig(projectPath, next)
      useWikiStore.getState().bumpDataVersion()
      setConfig(next)
    } catch (error: unknown) {
      const message = toErrorMessage(error)
      setSaveError(`保存失败：${skill.name}切换失败，请重试（${message}）`)
    } finally {
      setSavingId(null)
    }
  }

  return (
    <ReportPage
      testId="anti-ai-rules-view"
      title="反AI规则"
      description="先拨技能开关。规则说明在下面，只读。"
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
      <ReportSection title="下一步">
        <p className="text-base font-medium">先看技能开关。要收紧或放开某一项，直接点启用或禁用。规则分类只是说明。</p>
      </ReportSection>

      <div className="flex w-full flex-col gap-2 rounded-2xl border border-border/75 bg-card px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p data-testid="anti-ai-preview" className="text-sm font-semibold text-foreground">
            {loading
              ? "正在统计生效技能…"
              : `当前启用 ${enabledCount} 个技能，禁用 ${disabledCount} 个，共 ${skills.length} 个`}
          </p>
          <span className="text-xs tabular-nums text-muted-foreground">
            规则分类 {categories.length} 类 · 只读
          </span>
        </div>
        {loadError ? (
          <p data-testid="anti-ai-load-error" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {loadError}
          </p>
        ) : null}
        {saveError ? (
          <p data-testid="anti-ai-save-error" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {saveError}
          </p>
        ) : null}
      </div>

      <div className="flex flex-1 flex-col gap-4">
        <AntiAiCategoriesGrid categories={categories} rulesByCategory={rulesByCategory} />
        <AntiAiSkillsGrid
          loading={loading}
          skills={skills}
          disabledIds={disabledIds}
          savingId={savingId}
          onToggle={handleToggle}
        />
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
  return (
    <div data-testid="anti-ai-categories" className="order-2 flex flex-1 flex-col gap-2.5">
      <h3 className="text-sm font-semibold text-foreground">规则分类（{categories.length} 类 · 只读）</h3>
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
                  {rules.length} 条
                </span>
              </div>
              <ul className="mt-2.5 space-y-2 text-sm leading-6 text-foreground">
                {rules.map((item, index) => (
                  <li key={`${category}-${index}`} className="flex items-start gap-2">
                    <span className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-xs leading-4 ${SEVERITY_CLASS[item.severity] ?? "bg-muted text-foreground"}`}>
                      {SEVERITY_LABEL[item.severity] ?? item.severity}
                    </span>
                    <span className="min-w-0">{item.rule}</span>
                  </li>
                ))}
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
  return (
    <div data-testid="anti-ai-skills" className="order-1 flex flex-col gap-3 rounded-2xl border border-border/75 bg-card p-4 sm:p-5">
      <h3 className="border-b border-border/70 pb-2 text-sm font-semibold text-foreground">技能开关</h3>
      {loading ? (
        <EditorialEmptyState
          surface="plain"
          className="min-h-[140px] p-4 sm:p-5"
          icon={<Loader2 className="h-4 w-4 animate-spin" />}
          title="正在读取技能配置…"
        />
      ) : skills.length === 0 ? (
        <EditorialEmptyState
          surface="plain"
          testId="anti-ai-empty"
          className="min-h-[140px] p-4 sm:p-5"
          icon={<SlidersHorizontal className="h-4 w-4" />}
          title="暂无可用技能"
          description="暂无可用技能（当前版本未内置可切换项）"
        />
      ) : (
        <ul className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
          {skills.map((skill) => {
            const enabled = !disabledIds.has(skill.id)
            const saving = savingId === skill.id
            return (
              <li
                key={skill.id}
                data-testid={`anti-ai-skill-${skill.id}`}
                className="flex items-center justify-between gap-3 rounded-xl bg-secondary/45 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-sm font-semibold text-foreground">{skill.name}</span>
                  {skill.description ? (
                    <span className="text-xs text-muted-foreground">{skill.description}</span>
                  ) : null}
                  <span className="sr-only">{skill.id}</span>
                  <span
                    data-testid={`anti-ai-skill-status-${skill.id}`}
                    className={`text-xs ${enabled ? "text-success-foreground" : "text-muted-foreground"}`}
                  >
                    {enabled ? "已启用" : "已禁用"}
                  </span>
                </div>
                <button
                  type="button"
                  data-testid={`anti-ai-toggle-${skill.id}`}
                  aria-label={enabled ? `禁用 ${skill.name}` : `启用 ${skill.name}`}
                  disabled={savingId !== null}
                  onClick={() => void onToggle(skill, enabled)}
                  className="shrink-0 rounded-full border border-border/75 bg-card px-3 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  {saving ? "保存中…" : enabled ? "禁用" : "启用"}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
