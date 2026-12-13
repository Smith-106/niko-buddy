/**
 * help-view.tsx — 帮助视图（纯静态内容）。
 *
 * ## 职责
 *   - 静态帮助：功能导航 / 操作说明 / 常见问题，文案全部写死在组件内；
 *   - 本地关键词过滤（纯前端过滤，无磁盘/网络 IO）。
 *
 * ## 数据源
 *   - 无：静态文案（`HELP_SECTIONS`）。刻意不断言未经核实的快捷键与外部链接；
 *     未引用 i18n（不新增 i18n key，见任务约束）。
 *
 * 中文 UI；只读；与项目无关（`projectPath` 保留统一签名，内部 void 以过 lint）。
 *
 * @license MIT © Niko Buddy
 */

import { useState } from "react"
import { Search } from "lucide-react"
import { ReportPage, ReportSection } from "./report-page"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"

export interface HelpItem {
  readonly q: string
  readonly a: string
}

export interface HelpSection {
  readonly id: string
  readonly title: string
  readonly items: readonly HelpItem[]
}

export const HELP_SECTIONS: readonly HelpSection[] = [
  {
    id: "nav",
    title: "功能导航",
    items: [
      {
        q: "各视图是什么关系？",
        a: "左侧面板在各功能视图间切换：题材基底库/写法引擎等为只读浏览或受控操作；备份导出负责项目备份包，导出中心负责书稿导出（TXT / Word / EPUB / PDF），两者不要混用。",
      },
      {
        q: "只读视图会改我的文稿吗？",
        a: "不会。标注「只读」的视图只展示磁盘与配置现状，不写盘、不调模型；凡涉及写盘的操作都有明确按钮与二次确认。",
      },
      {
        q: "「运行模板与记录（只读）」为什么不能编辑？",
        a: "「运行模板与记录（只读）」用于查看内置写作模板和最近生成、审稿记录，仅供查阅，不会改写你的文稿或配置。",
      },
    ],
  },
  {
    id: "ops",
    title: "操作说明",
    items: [
      {
        q: "如何导出书稿？",
        a: "打开导出中心：确认已有已定稿章节（或按需勾选包含草稿用于审阅），选择导出 TXT、Word、EPUB 或整本 PDF，也可挑选单章进行精细 PDF 排版；导出记录会自动持久保存，可随时查看并一键打开所在文件夹。",
      },
      {
        q: "MCP 服务如何启停？",
        a: "打开 MCP 服务管理：开关立即落盘到全局配置；状态列只反映配置开关，不代表服务进程存活，增删与改命令请走设置页 MCP 分区。",
      },
      {
        q: "操作以按钮为准还是快捷键为准？",
        a: "所有核心功能都提供界面按钮与菜单入口，同时也支持高频快捷键：Ctrl/⌘+K 打开命令面板（直达章节、视图、设置与主题）、Ctrl/⌘+\\ 切换专注写作模式、Ctrl/⌘+J 展开或收起 AI 对话栏、Ctrl/⌘+, 打开设置中心、Ctrl/⌘+S 保存当前章节、Esc 关闭当前弹窗或抽屉。",
      },
    ],
  },
  {
    id: "faq",
    title: "常见问题",
    items: [
      {
        q: "页面显示「未指定项目路径」怎么办？",
        a: "先在应用内打开一个项目再进入该视图；项目级视图需要项目路径才能装载磁盘数据。",
      },
      {
        q: "页面显示「暂无」「未生成」「数据未接入」是故障吗？",
        a: "不是故障，是诚实空态：对应数据在磁盘或配置中确实缺失，本应用不编造占位数据。按文案指引先完成上游步骤（如先生成题材基底、接入数据源）。",
      },
      {
        q: "页面显示「读取失败」怎么办？",
        a: "先检查项目文件权限与磁盘空间后重试；记录文件读取失败时会展示具体错误行，便于定位到损坏文件。",
      },
    ],
  },
]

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
  const [keyword, setKeyword] = useState("")
  const visible = filterHelpSections(HELP_SECTIONS, keyword)

  return (
    <ReportPage testId="help-view" title="帮助" description="先搜索，再看对应说明。">
      <ReportSection title="下一步">
        <p className="text-base font-semibold">在下面搜一个词。没有匹配就换个说法，不要把整页当说明书往下读。</p>
        <div className="flex flex-wrap items-center gap-2.5 pt-1">
          <label htmlFor="help-search" className="shrink-0 text-xs text-muted-foreground">
            搜索帮助
          </label>
          <div className="min-w-0 flex-1 max-w-md">
            <input
              id="help-search"
              data-testid="help-search"
              type="search"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="输入关键词过滤，如：导出"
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
          title="无匹配的帮助条目"
          description={`当前关键词「${keyword.trim()}」没有命中帮助内容，请换个关键词再试。`}
          primaryAction={{
            label: "清空关键词",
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
                    <dt className="text-xs font-semibold text-foreground">问：{item.q}</dt>
                    <dd className="mt-1 text-xs leading-5 text-muted-foreground">答：{item.a}</dd>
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
