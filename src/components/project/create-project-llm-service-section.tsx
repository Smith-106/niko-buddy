import { useId } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import type { LlmHealth } from "@/lib/llm-health"

export interface CreateProjectLlmServiceSectionProps {
  llmHealth: LlmHealth
  expanded: boolean
  onToggleExpanded: () => void
  onConfigureClick: () => void
}

/** J01-T01：新建项目弹窗中的可折叠模型服务健康检查区块（从 CreateProjectDialog 抽出以严守 311 行棘轮）。 */
export function CreateProjectLlmServiceSection({
  llmHealth,
  expanded,
  onToggleExpanded,
  onConfigureClick,
}: CreateProjectLlmServiceSectionProps) {
  const { t } = useTranslation()
  // PAT-U5（ISS-20260712-006 batch-2）：折叠触发点补 aria-controls + region。
  const llmPanelId = useId()
  const llmTone = llmHealth.canWrite ? "text-success-foreground" : "text-warning-foreground"

  return (
    <div className="rounded-md border px-3 py-2">
      <button
        type="button"
        className="flex w-full items-center justify-between text-left text-sm"
        onClick={onToggleExpanded}
        aria-expanded={expanded}
        aria-controls={llmPanelId}
      >
        <span className="flex items-center gap-2">
          <span className={llmTone}>●</span>
          <span>{t("project.llmService")}</span>
          <span className={`text-xs ${llmTone}`}>{t(llmHealth.labelKey, { defaultValue: llmHealth.label })}</span>
        </span>
        <span className="text-xs text-muted-foreground">
          {t(expanded ? "project.llmServiceCollapse" : "project.llmServiceExpand")}
        </span>
      </button>
      {expanded && (
        <div
          id={llmPanelId}
          role="region"
          aria-label={t("project.llmService")}
          className="mt-2 flex flex-col gap-2 border-t pt-2 text-xs text-muted-foreground"
        >
          {!llmHealth.canWrite && llmHealth.nextStep && (
            <p>{llmHealth.nextStepKey ? t(llmHealth.nextStepKey, { defaultValue: llmHealth.nextStep }) : llmHealth.nextStep}</p>
          )}
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onConfigureClick}
            >
              {t("project.llmConfigure")}
            </Button>
            <span>{t("project.llmSkipHint")}</span>
          </div>
          <p className="text-muted-foreground">{t("project.llmAntigravityHint")}</p>
        </div>
      )}
    </div>
  )
}
