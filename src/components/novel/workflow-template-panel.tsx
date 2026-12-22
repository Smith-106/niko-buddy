import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { ListChecks } from "lucide-react"

import { groupWorkflowTemplates, listWorkflowTemplateRegistry } from "@/lib/novel/pipeline"
import type { WorkflowTemplateEntry, WorkflowTemplateGroup } from "@/lib/novel/pipeline"

/**
 * 工作流/大纲模板注册表面板（**只读**）。真源 = `outline-templates.ts` + `novel-skill-hooks.ts`，
 * 本面板只展示登记项：必填字段名、枚举取值、`源文件:符号名`、一次哨兵渲染的首行。
 *
 * 明确不做的事（避免「看起来有」的假功能，缺真源就写 N/A）：
 * 1. **使用点统计**：真源里没有「谁在何处渲染该模板」，不做估算。
 * 2. **模板版本/变更历史**：真源没有版本号字段，不伪造版本。
 * 3. **stage 执行顺序/启用状态**：真源只有 stage 名，顺序与启用由调用方决定。
 */
export interface WorkflowTemplatePanelProps {
  /** 注入分组（测试/回放可替换）；默认 `groupWorkflowTemplates(listWorkflowTemplateRegistry())`。 */
  readonly groups?: readonly WorkflowTemplateGroup[]
}

const KIND_LABEL_KEYS: Readonly<Record<string, string>> = {
  volume: "components.novelE.workflowTemplatePanel.kindVolume",
  chapter: "components.novelE.workflowTemplatePanel.kindChapter",
  enum: "components.novelE.workflowTemplatePanel.kindEnum",
  "skill-stage": "components.novelE.workflowTemplatePanel.kindSkillStage",
}

function kindLabel(kind: string, t: TFunction): string {
  const key = KIND_LABEL_KEYS[kind]
  return key ? t(key) : kind
}

/** 只读 Badge Flow：一组短文本横向换行徽章展示，替代 join("、"/"；")文本墙。 */
function BadgeFlow({ items }: { readonly items: readonly string[] }) {
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      {items.map((item, index) => (
        <span
          key={`${item}-${index}`}
          className="inline-flex items-center gap-1 rounded-full border bg-background px-2 py-0.5 text-xs"
        >
          {item}
        </span>
      ))}
    </span>
  )
}

function EntryRow({ entry }: { readonly entry: WorkflowTemplateEntry }) {
  const { t } = useTranslation()
  const hasRequired = entry.requiredFields.length > 0
  const hasEnums = entry.enums.length > 0
  const enumPlainItems = entry.enums.map((ref) =>
    t("components.novelE.workflowTemplatePanel.enumPlainItem", {
      field: ref.linkedField ?? t("components.novelE.workflowTemplatePanel.unlinkedField"),
      count: ref.valueCount,
    }),
  )
  const enumLocked =
    entry.enums.length > 0
      ? entry.enums
          .map((ref) =>
            t("components.novelE.workflowTemplatePanel.enumLockedItem", {
              name: ref.name,
              field: ref.linkedField ?? t("components.novelE.workflowTemplatePanel.unlinkedTemplateField"),
              count: ref.valueCount,
            }),
          )
          .join(t("components.novelE.workflowTemplatePanel.enumLockedSeparator"))
      : null
  return (
    <li
      data-testid={`workflow-template-${entry.id}`}
      className="flex flex-col gap-0.5 rounded bg-muted/40 px-2 py-1 text-xs"
    >
      <p className="font-medium text-foreground">
        {entry.title}
        <span className="ml-1 text-muted-foreground">{kindLabel(entry.kind, t)}</span>
        <span className="sr-only">{`[${entry.kind}]`}</span>
      </p>
      {hasRequired ? (
        <p data-testid={`workflow-template-${entry.id}-required-fields`}>
          {t("components.novelE.workflowTemplatePanel.requiredFieldsLabel", {
            count: entry.requiredFieldCount,
          })}
          <BadgeFlow items={entry.requiredFields} />
        </p>
      ) : (
        <p data-testid={`workflow-template-na-${entry.id}-required-fields`}>
          {t("components.novelE.workflowTemplatePanel.requiredFieldsNa")}
          <span className="sr-only">N/A</span>
        </p>
      )}
      {hasEnums ? (
        <p data-testid={`workflow-template-${entry.id}-enums`}>
          {t("components.novelE.workflowTemplatePanel.optionalEnumsLabel", {
            listCount: entry.enumListCount,
            valueCount: entry.enumValueCount,
          })}
          <BadgeFlow items={enumPlainItems} />
          <span className="sr-only">{enumLocked}</span>
        </p>
      ) : (
        <p data-testid={`workflow-template-na-${entry.id}-enums`}>
          {t("components.novelE.workflowTemplatePanel.optionalEnumsNa")}
          <span className="sr-only">N/A</span>
        </p>
      )}
      {entry.kind === "enum"
        ? entry.enums.map((ref) => (
            <p
              key={ref.name}
              data-testid={`workflow-template-${entry.id}-values-${ref.name}`}
              className="text-muted-foreground"
            >
              <BadgeFlow items={ref.values} />
              <span className="sr-only">{ref.name}</span>
            </p>
          ))
        : null}
      {entry.missingRequiredFieldNames !== null && entry.missingRequiredFieldNames.length > 0 ? (
        <p data-testid={`workflow-template-${entry.id}-missing`} className="text-warning-foreground">
          {t("components.novelE.workflowTemplatePanel.missingRequiredPrefix")}
          <BadgeFlow items={entry.missingRequiredFieldNames} />
          {t("components.novelE.workflowTemplatePanel.missingRequiredSuffix")}
        </p>
      ) : null}
      {entry.templateStatus === "failed" ? (
        <p data-testid={`workflow-template-${entry.id}-template`}>
          {t("components.novelE.workflowTemplatePanel.renderFailedPrefix")}
          <span data-testid={`workflow-template-${entry.id}-error`}>
            {entry.error ?? t("components.novelE.workflowTemplatePanel.unknownError")}
          </span>
        </p>
      ) : entry.templateHead === null ? (
        <p data-testid={`workflow-template-na-${entry.id}-template`}>
          {t("components.novelE.workflowTemplatePanel.templateNa")}
          <span className="sr-only">N/A</span>
        </p>
      ) : (
        <p data-testid={`workflow-template-${entry.id}-template`}>
          {t("components.novelE.workflowTemplatePanel.templateHeadSummary", {
            head: entry.templateHead,
            length: entry.templateLength,
          })}
        </p>
      )}
      <p data-testid={`workflow-template-${entry.id}-source`} className="text-muted-foreground">
        {t("components.novelE.workflowTemplatePanel.sourceLabel")}
        <span className="sr-only">
          {t("components.novelE.workflowTemplatePanel.sourceSr", { source: entry.source })}
        </span>
      </p>
    </li>
  )
}

export function WorkflowTemplatePanel({ groups }: WorkflowTemplatePanelProps) {
  const { t } = useTranslation()
  // 注入的分组按**注入顺序**原样渲染（不在面板里再排序，注入即所见）。
  const resolved = useMemo(
    () => groups ?? groupWorkflowTemplates(listWorkflowTemplateRegistry()),
    [groups],
  )
  const entryCount = resolved.reduce((sum, group) => sum + group.entries.length, 0)

  return (
    <section data-testid="workflow-template-panel" className="flex flex-col gap-2">
      <h3 className="flex items-center gap-1 text-sm font-semibold text-foreground">
        <ListChecks className="h-4 w-4" />
        {t("components.novelE.workflowTemplatePanel.panelTitle", {
          entries: entryCount,
          groups: resolved.length,
        })}
      </h3>
      <p className="text-xs text-muted-foreground" data-testid="workflow-template-scope">
        {t("components.novelE.workflowTemplatePanel.scopeNote")}
      </p>
      <ul className="flex flex-col gap-2">
        {resolved.map((group) => (
          <li key={group.kind} data-testid={`workflow-template-group-${group.kind}`}>
            <p className="text-xs font-medium text-foreground">
              {t("components.novelE.workflowTemplatePanel.groupHeading", {
                kind: kindLabel(group.kind, t),
                count: group.entries.length,
              })}
              <span className="sr-only">{group.kind}</span>
            </p>
            <ul className="flex flex-col gap-1">
              {group.entries.map((entry) => (
                <EntryRow key={entry.id} entry={entry} />
              ))}
            </ul>
          </li>
        ))}
      </ul>
      <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
        <li data-testid="workflow-template-na-usage">
          {t("components.novelE.workflowTemplatePanel.naUsage")}
          <span className="sr-only">{t("components.novelE.workflowTemplatePanel.naUsageSr")}</span>
        </li>
        <li data-testid="workflow-template-na-version">
          {t("components.novelE.workflowTemplatePanel.naVersion")}
          <span className="sr-only">{t("components.novelE.workflowTemplatePanel.naVersionSr")}</span>
        </li>
        <li data-testid="workflow-template-na-stage-order">
          {t("components.novelE.workflowTemplatePanel.naStageOrder")}
          <span className="sr-only">{t("components.novelE.workflowTemplatePanel.naStageOrderSr")}</span>
        </li>
      </ul>
    </section>
  )
}
