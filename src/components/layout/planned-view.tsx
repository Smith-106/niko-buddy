// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import { Construction, LayoutDashboard } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { useWikiStore } from "@/stores/wiki-store"
import { getPlannedView } from "./planned-views"

/**
 * 计划态视图占位页。
 *
 * `activeView` 联合类型里的计划模块可以被 setActiveView / 深链赋值。没有这个
 * 占位页时它们会落到 content-area 的 `default`（聊天面板）——用户被送到一个
 * 与所选模块无关的页面。现在它们渲染一个如实说明「即将上线」的页面，
 * 并给回工作台的出口。
 */
export function PlannedView({ view }: { view: string }) {
  const { t } = useTranslation()
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const spec = getPlannedView(view)

  return (
    <EditorialEmptyState
      testId="planned-view"
      dataAttributes={{ "data-planned-view": view }}
      className="editorial-studio-canvas h-full"
      icon={<Construction className="h-5 w-5" />}
      secondaryAction={{
        label: t("wb.plannedView.back"),
        testId: "planned-view-back",
        icon: <LayoutDashboard className="h-4 w-4" />,
        onClick: () => setActiveView("workbench"),
      }}
    >
      <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs text-muted-foreground">
        {t("wb.planned")}
      </span>
      <div className="space-y-1.5">
        <h1 className="text-lg font-semibold tracking-tight text-foreground" data-testid="planned-view-title">
          {spec ? t(spec.labelKey) : view}
        </h1>
        {spec ? (
          <p className="max-w-lg text-sm leading-relaxed text-muted-foreground" data-testid="planned-view-desc">
            {t(spec.descKey)}
          </p>
        ) : null}
      </div>
      <p className="max-w-lg text-xs leading-relaxed text-muted-foreground">{t("wb.plannedView.hint")}</p>
    </EditorialEmptyState>
  )
}
