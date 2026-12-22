/**
 * help-view.tsx — 帮助视图（纯静态内容）。
 *
 * ## 职责
 *   - 静态帮助：功能导航 / 操作说明 / 常见问题，文案全部接入 `i18n`（`helpView.*`，中英对称）；
 *   - 本地关键词过滤（纯前端过滤，无磁盘/网络 IO）。
 *
 * ## 数据源
 *   - 本地化帮助文案（`HELP_SECTIONS` 为默认导出结构，运行时经 `useTranslation()` 解析），快捷键列表复用 `@/lib/keyboard-shortcuts` 单一真源，
 *     并提供直达「设置 → 使用说明」的交叉跳转入口。
 *
 * 中英文 UI（跟随 `i18n`）；只读；与项目无关（`projectPath` 保留统一签名，内部 void 以过 lint）。
 *
 * @license MIT © Niko Buddy
 */

import { useMemo, useState } from "react"
import { Search } from "lucide-react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { Button } from "@/components/ui/button"
import { ReportPage, ReportSection } from "./report-page"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { KEYBOARD_SHORTCUTS, formatShortcutsSummaryZh } from "@/lib/keyboard-shortcuts"
import { useWikiStore } from "@/stores/wiki-store"

export interface HelpItem {
  readonly q: string
  readonly a: string
}

export interface HelpSection {
  readonly id: string
  readonly title: string
  readonly items: readonly HelpItem[]
}

const HELP_SECTION_SPECS = [
  { id: "nav", count: 3 },
  { id: "ops", count: 3 },
  { id: "faq", count: 3 },
] as const

function formatLocalizedShortcuts(
  translate: (key: string, opts?: Record<string, unknown>) => string,
  lang?: string,
): string {
  if (lang && /^zh\b/i.test(lang)) {
    return formatShortcutsSummaryZh(KEYBOARD_SHORTCUTS)
  }
  const sep = translate("helpView.shortcutsSeparator")
  return KEYBOARD_SHORTCUTS
    .map((item) => `${item.keys} ${translate(item.labelKey, { defaultValue: item.zhLabel })}`)
    .join(sep)
}

function createHelpItem(secId: string, n: number): HelpItem {
  return {
    get q() {
      return i18n.t(`helpView.sections.${secId}.q${n}`)
    },
    get a() {
      if (secId === "ops" && n === 3) {
        return i18n.t("helpView.sections.ops.a3", {
          shortcuts: formatLocalizedShortcuts((key, opts) => i18n.t(key, opts) as string, i18n.resolvedLanguage ?? i18n.language),
        })
      }
      return i18n.t(`helpView.sections.${secId}.a${n}`)
    },
  }
}

export const HELP_SECTIONS: readonly HelpSection[] = HELP_SECTION_SPECS.map((sec) => {
  const items: readonly HelpItem[] = Array.from({ length: sec.count }, (_, idx) =>
    createHelpItem(sec.id, idx + 1),
  )
  return {
    id: sec.id,
    get title() {
      return i18n.t(`helpView.sections.${sec.id}.title`)
    },
    items,
  }
})

/** 纯函数：关键词过滤（标题/问/答包含即保留；空关键词返回全量）。 */
export function filterHelpSections(
  sections: readonly HelpSection[],
  keyword: string,
): readonly HelpSection[] {
  const normalized = keyword.trim().toLowerCase()
  if (normalized === "") return sections
  const kept: HelpSection[] = []
  for (const section of sections) {
    if (section.title.toLowerCase().includes(normalized)) {
      kept.push(section)
      continue
    }
    const items = section.items.filter(
      (item) =>
        item.q.toLowerCase().includes(normalized) || item.a.toLowerCase().includes(normalized),
    )
    if (items.length > 0) kept.push({ ...section, items })
  }
  return kept
}

export interface HelpViewProps {
  /** 项目根路径（统一签名；帮助为静态内容，与项目无关）。 */
  readonly projectPath: string
}

export function HelpView({ projectPath }: HelpViewProps) {
  void projectPath
  const { t } = useTranslation()
  const [keyword, setKeyword] = useState("")
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const setActiveView = useWikiStore((s) => s.setActiveView)

  const localizedSections = useMemo<readonly HelpSection[]>(() => {
    const shortcutsSummary = formatLocalizedShortcuts((key, opts) => t(key, opts), i18n.resolvedLanguage ?? i18n.language)
    return HELP_SECTION_SPECS.map((sec) => ({
      id: sec.id,
      title: t(`helpView.sections.${sec.id}.title`),
      items: Array.from({ length: sec.count }, (_, idx) => {
        const n = idx + 1
        const q = t(`helpView.sections.${sec.id}.q${n}`)
        const a = sec.id === "ops" && n === 3
          ? t("helpView.sections.ops.a3", { shortcuts: shortcutsSummary })
          : t(`helpView.sections.${sec.id}.a${n}`)
        return { q, a }
      }),
    }))
  }, [t])

  const visible = filterHelpSections(localizedSections, keyword)

  return (
    <ReportPage
      testId="help-view"
      title={t("helpView.title")}
      description={t("helpView.description")}
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="help-open-usage-guide"
          onClick={() => {
            setActiveSettingsCategory("usage-guide")
            setActiveView("settings")
          }}
        >
          {t("helpView.openUsageGuide")}
        </Button>
      }
    >
      <ReportSection title={t("helpView.nextStepTitle")}>
        <p className="text-base font-semibold">
          {t("helpView.nextStepLead")}
        </p>
        <div className="flex flex-wrap items-center gap-2.5 pt-1">
          <label htmlFor="help-search" className="shrink-0 text-xs text-muted-foreground">
            {t("helpView.searchLabel")}
          </label>
          <div className="min-w-0 flex-1 max-w-md">
            <input
              id="help-search"
              data-testid="help-search"
              type="search"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder={t("helpView.searchPlaceholder")}
              className="w-full max-w-md rounded-lg border border-border bg-background px-3 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
        </div>
      </ReportSection>

      {visible.length === 0 ? (
        <EditorialEmptyState
          testId="help-no-match"
          className="flex-1"
          icon={<Search className="h-5 w-5" />}
          title={t("helpView.noMatchTitle")}
          description={t("helpView.noMatchDesc", { keyword: keyword.trim() })}
          primaryAction={{
            label: t("helpView.clearKeyword"),
            onClick: () => setKeyword(""),
          }}
        />
      ) : (
        <div
          data-testid="help-sections"
          className="grid flex-1 content-start grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3"
        >
          {visible.map((section) => (
            <div
              key={section.id}
              data-testid={`help-section-${section.id}`}
              className="flex h-full flex-col rounded-2xl border border-border/75 bg-card p-4 sm:p-5"
            >
              <p className="border-b border-border/70 pb-2 text-[15px] font-semibold text-foreground">
                {section.title}
              </p>
              <dl className="mt-3 flex flex-col gap-3">
                {section.items.map((item) => (
                  <div key={item.q} data-testid="help-item">
                    <dt className="text-xs font-semibold text-foreground">
                      {t("helpView.qPrefix")}{item.q}
                    </dt>
                    <dd className="mt-1 text-xs leading-5 text-muted-foreground">
                      {t("helpView.aPrefix")}{item.a}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      )}
    </ReportPage>
  )
}
