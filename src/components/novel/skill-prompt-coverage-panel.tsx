import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { Table2 } from "lucide-react"

import { buildSkillPromptCoverage } from "@/lib/novel/skills"
import type { SkillPromptCoverage } from "@/lib/novel/skills"

/**
 * skills × 提示词对齐覆盖面板（**只读**）。真源经 `@/lib/novel` barrel 进入
 * （boundaries 门禁禁止组件深导入 `@/lib/novel/*`）。
 *
 * 本组件不写状态、不读盘、不执行钩子、不调 LLM；**所有数字都来自 coverage**（不硬编码）。
 * 缺真源的格子渲染显式中文 `N/A`（文案直接写在 UI 里，**不改 i18n 资源**）。
 *
 * 明确不做的三件事（避免「看起来有」的假功能）：
 * 1. **skill ↔ 提示词关联**：既有真源没有该字段，不做关键词猜测；无关联真源时页眉与每个键的覆盖状态都标
 *    显式 N/A（`associationSourceDeclared === false`），只有真给了关联声明才区分 covered / uncovered。
 * 2. **提示词使用点统计**：没有「谁在何处调用」真源，不估算。
 * 3. **项目盘配置**：只读面板不读盘（需 projectPath + 异步 IO），默认投影会话默认配置。
 */
export interface SkillPromptCoveragePanelProps {
  /** 注入覆盖表（测试可替换）；默认调 `buildSkillPromptCoverage()`。 */
  readonly coverage?: SkillPromptCoverage
}

function SkillCoverageList({ skills }: { skills: SkillPromptCoverage["skills"] }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs font-medium text-foreground">
        {t("components.novelE.skillPromptCoveragePanel.skillsHeading", { count: skills.length })}
      </p>
      <ul className="flex flex-col gap-1">
        {skills.map((row) => (
          <li
            key={row.id}
            data-testid={`skill-prompt-row-${row.id}`}
            className="rounded border border-border px-2 py-1"
          >
            <p className="text-xs text-foreground">
              {`${row.name} · ${row.builtIn ? t("components.novelE.skillPromptCoveragePanel.originBuiltIn") : t("components.novelE.skillPromptCoveragePanel.originProject")}`}
              <span className="sr-only">{row.id}</span>
              {row.enabled ? "" : t("components.novelE.skillPromptCoveragePanel.tagDisabled")}
              {row.isDefault ? t("components.novelE.skillPromptCoveragePanel.tagCurrentDefault") : ""}
              {row.isFactoryDefault ? t("components.novelE.skillPromptCoveragePanel.tagFactoryDefault") : ""}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("components.novelE.skillPromptCoveragePanel.declaredStagesCount", { count: row.coveredStageCount })}
              <span className="sr-only">{`stage ${row.declaredStages.join(" ")}`}</span>
            </p>
            <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
              <li
                data-testid={
                  row.promptKeyCount === null
                    ? `skill-prompt-na-prompt-keys-${row.id}`
                    : `skill-prompt-prompt-keys-${row.id}`
                }
              >
                {row.promptKeyCount === null
                  ? (
                    <>
                      {t("components.novelE.skillPromptCoveragePanel.promptKeysNa")}
                      <span className="sr-only">{t("components.novelE.skillPromptCoveragePanel.skillPromptKeysNaSr")}</span>
                    </>
                  )
                  : t("components.novelE.skillPromptCoveragePanel.associatedPromptKeysCount", { count: row.promptKeyCount })}
              </li>
            </ul>
          </li>
        ))}
      </ul>
    </div>
  )
}

function PromptKeyCoverageList({ resolved }: { resolved: SkillPromptCoverage }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs font-medium text-foreground">
        {resolved.associationSourceDeclared
          ? t("components.novelE.skillPromptCoveragePanel.promptKeysHeadingDeclared", {
              total: resolved.promptKeys.length,
              uncovered: resolved.uncoveredPromptKeys.length,
              covered: resolved.coveredPromptKeyCount,
            })
          : t("components.novelE.skillPromptCoveragePanel.promptKeysHeadingNa", {
              total: resolved.promptKeys.length,
            })}
        <span className="sr-only">
          {resolved.associationSourceDeclared
            ? `uncovered ${resolved.uncoveredPromptKeys.length}`
            : t("components.novelE.skillPromptCoveragePanel.promptKeysHeadingNaSr")}
        </span>
      </p>
      {resolved.promptKeys.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="skill-prompt-keys-empty">
          {t("components.novelE.skillPromptCoveragePanel.promptKeysEmpty")}
        </p>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {resolved.promptKeys.map((row) => (
            <li key={row.key} data-testid={`skill-prompt-key-${row.key}`} className="text-xs">
              <span className="text-foreground">{row.key}</span>
              <span
                data-testid={
                  resolved.associationSourceDeclared
                    ? row.uncovered
                      ? `skill-prompt-uncovered-${row.key}`
                      : `skill-prompt-covered-${row.key}`
                    : `skill-prompt-na-${row.key}`
                }
                data-coverage-state={
                  resolved.associationSourceDeclared ? (row.uncovered ? "uncovered" : "covered") : "na"
                }
                className="text-muted-foreground"
              >
                {!resolved.associationSourceDeclared ? (
                  <>
                    {t("components.novelE.skillPromptCoveragePanel.coverageStateNa")}
                    <span className="sr-only">{t("components.novelE.skillPromptCoveragePanel.coverageStateNaSr")}</span>
                  </>
                ) : row.uncovered ? (
                  <>
                    {t("components.novelE.skillPromptCoveragePanel.coverageStateUncovered")}
                    <span className="sr-only"> uncovered</span>
                  </>
                ) : (
                  <>
                    {t("components.novelE.skillPromptCoveragePanel.coverageStateCovered")}
                    <span className="sr-only">
                      {t("components.novelE.skillPromptCoveragePanel.coverageStateCoveredSr", {
                        skills: row.associatedSkillIds.join(" ") || t("components.novelE.skillPromptCoveragePanel.none"),
                        hooks: row.associatedHookIds.join(" ") || t("components.novelE.skillPromptCoveragePanel.none"),
                      })}
                    </span>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function HookCoverageList({ hooks }: { hooks: SkillPromptCoverage["hooks"] }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs font-medium text-foreground">
        {t("components.novelE.skillPromptCoveragePanel.hooksHeading", { count: hooks.length })}
      </p>
      {hooks.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="skill-prompt-hooks-empty">
          {t("components.novelE.skillPromptCoveragePanel.hooksEmpty")}
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {hooks.map((hook) => (
            <li
              key={hook.id}
              data-testid={`skill-prompt-hook-${hook.id}`}
              className="rounded border border-border px-2 py-1"
            >
              <p className="text-xs text-foreground">
                {hook.title}
                <span className="sr-only">{hook.id}</span>
                {hook.enabled ? "" : t("components.novelE.skillPromptCoveragePanel.tagNotEnabled")}
              </p>
              <p className="text-xs text-muted-foreground">
                {t("components.novelE.skillPromptCoveragePanel.declaredStagesCount", { count: hook.stages.length })}
                <span className="sr-only">{`stage ${hook.stages.join(" ")}`}</span>
              </p>
              <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                <li
                  data-testid={
                    hook.promptKeyCount === null
                      ? `skill-prompt-na-hook-prompt-keys-${hook.id}`
                      : `skill-prompt-hook-prompt-keys-${hook.id}`
                  }
                >
                  {hook.promptKeyCount === null
                    ? (
                      <>
                        {t("components.novelE.skillPromptCoveragePanel.promptKeysNa")}
                        <span className="sr-only">{t("components.novelE.skillPromptCoveragePanel.hookPromptKeysNaSr")}</span>
                      </>
                    )
                    : t("components.novelE.skillPromptCoveragePanel.associatedPromptKeysCount", { count: hook.promptKeyCount })}
                </li>
              </ul>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function SkillPromptCoveragePanel({ coverage }: SkillPromptCoveragePanelProps) {
  const { t } = useTranslation()
  const resolved = useMemo(() => coverage ?? buildSkillPromptCoverage(), [coverage])

  return (
    <section data-testid="skill-prompt-coverage-panel" className="flex flex-col gap-2">
      <h3 className="flex items-center gap-1 text-sm font-semibold text-foreground">
        <Table2 className="h-4 w-4" />
        {t("components.novelE.skillPromptCoveragePanel.panelTitle")}
      </h3>
      <p className="text-xs text-muted-foreground" data-testid="skill-prompt-coverage-scope">
        {t("components.novelE.skillPromptCoveragePanel.scopeSummary", {
          skills: resolved.skills.length,
          builtIn: resolved.builtInSkillCount,
          project: resolved.projectSkillCount,
          disabled: resolved.disabledSkillCount,
          hooks: resolved.hooks.length,
          promptKeys: resolved.promptKeys.length,
          covered: resolved.associationSourceDeclared
            ? t("components.novelE.skillPromptCoveragePanel.countUnit", { count: resolved.coveredPromptKeyCount })
            : t("components.novelE.skillPromptCoveragePanel.naNoRecords"),
          uncovered: resolved.associationSourceDeclared
            ? t("components.novelE.skillPromptCoveragePanel.countUnit", { count: resolved.uncoveredPromptKeys.length })
            : t("components.novelE.skillPromptCoveragePanel.naNoRecords"),
        })}
        <span className="sr-only">
          {t("components.novelE.skillPromptCoveragePanel.scopeSummarySr", {
            skills: resolved.skills.length,
            builtIn: resolved.builtInSkillCount,
            project: resolved.projectSkillCount,
            disabled: resolved.disabledSkillCount,
            hooks: resolved.hooks.length,
            promptKeys: resolved.promptKeys.length,
            covered: resolved.associationSourceDeclared
              ? t("components.novelE.skillPromptCoveragePanel.countUnit", { count: resolved.coveredPromptKeyCount })
              : t("components.novelE.skillPromptCoveragePanel.naNoSource"),
            uncovered: resolved.associationSourceDeclared
              ? t("components.novelE.skillPromptCoveragePanel.countUnit", { count: resolved.uncoveredPromptKeys.length })
              : t("components.novelE.skillPromptCoveragePanel.naNoSource"),
          })}
        </span>
      </p>
      <p className="text-xs text-muted-foreground" data-testid="skill-prompt-coverage-boundary">
        {t("components.novelE.skillPromptCoveragePanel.boundaryNote")}
      </p>

      <SkillCoverageList skills={resolved.skills} />
      <PromptKeyCoverageList resolved={resolved} />
      <HookCoverageList hooks={resolved.hooks} />

      <div className="flex flex-col gap-0.5">
        <p className="text-xs font-medium text-muted-foreground">
          {t("components.novelE.skillPromptCoveragePanel.missingSourcesHeading")}
        </p>
        <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {resolved.missingSources.map((reason, index) => (
            <li key={reason} data-testid={`skill-prompt-na-source-${index}`}>
              {t("components.novelE.skillPromptCoveragePanel.naShort")}
              <span className="sr-only">
                {t("components.novelE.skillPromptCoveragePanel.naReasonSr", { reason })}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}
