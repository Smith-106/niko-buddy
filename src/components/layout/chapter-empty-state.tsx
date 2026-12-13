// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { ArrowLeft, BookOpen, FileText, Network, PlusCircle, Trash2 } from "lucide-react"
import { useTranslation } from "react-i18next"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { useWikiStore } from "@/stores/wiki-store"

export interface RecentChapterFile {
  path: string
  label: string
}

interface ChapterEmptyStateProps {
  /** 按章号倒序的最近章节（最多 6 条），来自文件树的只读投影。 */
  recentChapters: RecentChapterFile[]
  onSelectChapter: (path: string) => void
}

/**
 * 写作区空态（未选章节）。
 *
 * 背景（多专家 UI 审计 P0，2026-10-16）：主写作区未选章时只渲染一行
 * `preview.empty`（"选择文件以预览"），在 1440x900 下是一整屏空白 + 一句无动作指令，
 * 新手卡在「我该点哪里」。这里把空态改成可操作的下一步：
 *   ① 一句「去哪点」的指引；② 最近章节快捷入口（点击即打开，复用 setSelectedFile）；
 *   ③ 键盘入口提示（Ctrl/⌘+K 命令面板）。
 *
 * 纯展示层：不新增写路径、不触碰 Draft-first 门控，章节列表数据来自 store 的 fileTree。
 */
export function ChapterEmptyState({ recentChapters, onSelectChapter }: ChapterEmptyStateProps) {
  const { t } = useTranslation()
  // 空态直达新建：经 store nonce 复用 sidebar 已有创建链路（编号/落盘/选中），不经 Props 回调。
  const requestChapterCreate = useWikiStore((s) => s.requestChapterCreate)
  // 无项目时新建链路静默无操作（sidebar 守卫 + App 层 WelcomeScreen 拦截），此时只给图谱跳转。
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const activeView = useWikiStore((s) => s.activeView)
  const hasRecent = recentChapters.length > 0
  // 大纲库 / 回收站复用同一预览区：空态文案按所在视图说清「这里该点什么」，不再一律提示章节。
  const variant = activeView === "sources" ? "outline" : activeView === "trash" ? "trash" : "chapter"
  const title = variant === "outline"
    ? t("preview.emptyState.outlineTitle")
    : variant === "trash"
      ? t("preview.emptyState.trashTitle")
      : t("preview.emptyState.title")
  const hint = variant === "outline"
    ? t("preview.emptyState.outlineHint")
    : variant === "trash"
      ? t("preview.emptyState.trashHint")
      : t("preview.emptyState.hint")

  const icon = variant === "trash" ? (
    <Trash2 className="h-5 w-5" />
  ) : variant === "outline" ? (
    <FileText className="h-5 w-5" />
  ) : (
    <BookOpen className="h-5 w-5" />
  )

  return (
    <EditorialEmptyState
      testId="preview-empty-state"
      className="editorial-studio-canvas subtle-scroll h-full overflow-y-auto"
      icon={icon}
    >
      <div className="space-y-1.5">
        <h1 className="text-lg font-semibold tracking-tight text-foreground">
          {title}
        </h1>
        <p className="max-w-lg text-sm leading-relaxed text-muted-foreground">
          {hint}
        </p>
      </div>

      {hasRecent && variant === "chapter" ? (
        <div className="w-full max-w-xl space-y-2.5 pt-1" data-testid="preview-empty-recent">
          <div className="text-xs font-semibold text-muted-foreground">
            {t("preview.emptyState.recentTitle")}
          </div>
          <div className="flex flex-wrap justify-center gap-2">
            {recentChapters.map((chapter) => (
              <button
                key={chapter.path}
                type="button"
                onClick={() => onSelectChapter(chapter.path)}
                title={chapter.path}
                className="editorial-press inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/75 bg-background px-3.5 py-1.5 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">{chapter.label}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
        {project && variant === "chapter" ? (
          <button
            type="button"
            onClick={requestChapterCreate}
            data-testid="preview-empty-create"
            className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-5 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <PlusCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t("sidebar.newChapter")}</span>
          </button>
        ) : null}
        {variant === "trash" ? (
          <button
            type="button"
            onClick={() => setActiveView("wiki")}
            data-testid="preview-empty-back-writing"
            className="editorial-press inline-flex items-center gap-1.5 rounded-full border border-border/75 bg-card px-4 py-2 text-sm font-semibold text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t("preview.emptyState.backToWriting")}</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setActiveView("graph")}
            data-testid="preview-empty-graph"
            className="editorial-press inline-flex items-center gap-1.5 rounded-full border border-border/75 bg-card px-4 py-2 text-sm font-semibold text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Network className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t("preview.emptyState.viewGraph")}</span>
          </button>
        )}
      </div>

      <div className="w-full space-y-1 border-t border-border/65 pt-3 text-xs text-muted-foreground">
        {!project ? (
          <div>{t("preview.emptyState.noProjectHint")}</div>
        ) : null}
        <div>{t("preview.emptyState.commandHint")}</div>
      </div>
    </EditorialEmptyState>
  )
}
