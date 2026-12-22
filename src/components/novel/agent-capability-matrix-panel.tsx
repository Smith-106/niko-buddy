/**
 * agent-capability-matrix-panel.tsx — agent 角色 × 技能覆盖矩阵（只读）。
 *
 * 回答「这本书/这个场景该给哪个 agent 配哪些技能，还缺什么」。
 * 不生成技能、不改技能库、不决定模型路由；未装载技能库时整段 N/A。
 */

import { useMemo, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Users } from "lucide-react"

import { projectAgentCapabilityMatrix, type AgentCapabilityMatrixInput, type AgentCapabilityMatrixProjection } from "@/lib/novel/tools"

export interface AgentCapabilityMatrixPanelProps {
  /** 注入投影结果（测试可替换）。 */
  readonly projection?: AgentCapabilityMatrixProjection
  /** 注入输入（未给 projection 时用于计算）。 */
  readonly input?: AgentCapabilityMatrixInput
}

const EMPTY_INPUT: AgentCapabilityMatrixInput = { skills: [], roles: [], skillsLoaded: false }

/**
 * 技能名清单可能上百条（技能库真实规模）：文本只列前 N 项，全量放 `title`。
 * 这样面板能塞进侧栏而不把列表挤爆，也不至于「看着像全量其实截断」。
 */
const NAME_LIMIT = 3

type TranslateFn = ReturnType<typeof useTranslation>["t"]

function summarizeNames(names: readonly string[], t: TranslateFn): { text: ReactNode; title: string } {
  const sep = t("components.novelA.agentCapabilityMatrixPanel.listSeparator")
  if (names.length === 0) return { text: t("components.novelA.agentCapabilityMatrixPanel.notApplicableNoSkills"), title: "" }
  if (names.length <= NAME_LIMIT)
    return {
      text: (
        <span className="inline-flex flex-wrap items-center gap-1">
          {names?.map((n, i) => (
            <span
              key={`${n}-${i}`}
              className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-foreground"
            >
              {n}
            </span>
          ))}
        </span>
      ),
      title: names.join(sep),
    }
  return {
    text: (
      <span className="inline-flex flex-wrap items-center gap-1">
        {names?.slice(0, NAME_LIMIT).map((n, i) => (
          <span
            key={`${n}-${i}`}
            className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-foreground"
          >
            {n}
          </span>
        ))}
        <span className="text-xs text-muted-foreground">
          {t("components.novelA.agentCapabilityMatrixPanel.andMoreTotal", { count: names.length })}
        </span>
      </span>
    ),
    title: names.join(sep),
  }
}

export function AgentCapabilityMatrixPanel({
  projection,
  input,
}: AgentCapabilityMatrixPanelProps) {
  const { t } = useTranslation()
  const resolved = useMemo<AgentCapabilityMatrixProjection>(
    () => projection ?? projectAgentCapabilityMatrix(input ?? EMPTY_INPUT),
    [input, projection],
  )

  const { counts } = resolved

  return (
    <section
      data-testid="agent-capability-panel"
      className="space-y-2 rounded-md border border-border p-3"
    >
      <header className="space-y-1">
        <h3 className="flex items-center gap-1 text-sm font-semibold text-foreground">
          <Users className="h-4 w-4" />
          {t("components.novelA.agentCapabilityMatrixPanel.title")}
        </h3>
        <p className="text-xs text-muted-foreground" data-testid="agent-capability-scope">
          {t("components.novelA.agentCapabilityMatrixPanel.scope")}
        </p>
      </header>

      <p className="text-xs text-muted-foreground" data-testid="agent-capability-summary">
        {resolved.skillsLoaded ? (
          <>
            {t("components.novelA.agentCapabilityMatrixPanel.summaryRolesLabel")}
            <b className="text-foreground">{counts.roles}</b>
            {t("components.novelA.agentCapabilityMatrixPanel.summarySkillsLabel")}
            <b className="text-foreground">{counts.skills}</b>
            {t("components.novelA.agentCapabilityMatrixPanel.summaryCoveredRolesLabel")}
            <b className="text-foreground">{counts.coveredRoles}</b>
            {t("components.novelA.agentCapabilityMatrixPanel.summaryMissingCapabilitiesLabel")}
            <b className="text-foreground">{resolved.missingCapabilities.length}</b>
            {t("components.novelA.agentCapabilityMatrixPanel.summaryUnusedSkillsLabel")}
            <b className="text-foreground">{resolved.unusedSkills.length}</b>
          </>
        ) : (
          <>
            {t("components.novelA.agentCapabilityMatrixPanel.skillsUnloadedSummary")}
            <span className="sr-only">N/A</span>
          </>
        )}
      </p>

      {resolved.rows.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="agent-capability-empty">
          {t("components.novelA.agentCapabilityMatrixPanel.emptyRoles")}
        </p>
      ) : (
        <ul className="space-y-1" data-testid="agent-capability-rows">
          {resolved.rows.map((row) => (
            <li
              key={row.roleId}
              data-testid={`agent-capability-row-${row.roleId}`}
              className={
                !resolved.skillsLoaded || row.matchedSkills.length > 0
                  ? "rounded border border-border p-1.5 text-xs"
                  : "rounded border border-warning/40 bg-warning/5 p-1.5 text-xs text-warning-foreground"
              }
            >
              <b>{row.label}</b>
              <div
                className="text-xs text-muted-foreground"
                title={summarizeNames(row.matchedSkills, t).title}
              >
                {t("components.novelA.agentCapabilityMatrixPanel.availableSkillsLabel")}
                {resolved.skillsLoaded ? (
                  summarizeNames(row.matchedSkills, t).text
                ) : (
                  <>
                    {t("components.novelA.agentCapabilityMatrixPanel.notApplicableUnloaded")}
                    <span className="sr-only">{t("components.novelA.agentCapabilityMatrixPanel.srNotApplicableUnloaded")}</span>
                  </>
                )}
              </div>
              {row.missingCapabilities.length > 0 ? (
                <div
                  className="text-xs text-warning-foreground"
                  data-testid={`agent-capability-missing-${row.roleId}`}
                >
                  {t("components.novelA.agentCapabilityMatrixPanel.gapLabel")}
                  <span className="inline-flex flex-wrap items-center gap-1">
                    {row.missingCapabilities?.map((m, i) => (
                      <span
                        key={`${m}-${i}`}
                        className="inline-flex items-center rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs text-warning-foreground"
                      >
                        {m}
                      </span>
                    ))}
                  </span>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {resolved.missingCapabilities.length > 0 ? (
        <p
          className="text-xs text-warning-foreground"
          data-testid="agent-capability-global-missing"
        >
          {t("components.novelA.agentCapabilityMatrixPanel.globalMissingLabel")}
          <span className="inline-flex flex-wrap items-center gap-1">
            {resolved.missingCapabilities?.map((m, i) => (
              <span
                key={`${m}-${i}`}
                className="inline-flex items-center rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs text-warning-foreground"
              >
                {m}
              </span>
            ))}
          </span>
        </p>
      ) : null}

      {resolved.unusedSkills.length > 0 ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="agent-capability-unused"
          title={summarizeNames(resolved.unusedSkills, t).title}
        >
          {t("components.novelA.agentCapabilityMatrixPanel.unusedSkillsLabel")}
          {summarizeNames(resolved.unusedSkills, t).text}
        </p>
      ) : null}

      <ul className="space-y-0.5 text-xs text-muted-foreground" data-testid="agent-capability-na">
        <li className="font-medium text-foreground">
          {t("components.novelA.agentCapabilityMatrixPanel.naHeading")}
          <span className="sr-only">N/A</span>
        </li>
        {resolved.na.length === 0 ? <li>{t("components.novelA.agentCapabilityMatrixPanel.none")}</li> : null}
        {resolved.na.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  )
}
