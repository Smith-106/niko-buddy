// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Paper Ink Studio（书卷宣纸）共享编辑台原语（契约真源：QMAI/DESIGN.md）。
 *
 * 提供三区渐进式书卷布局：
 * - EditorialStudioShell：左分类目录 + 中央象牙纸白主容器 + 右侧状态与行动栏
 * - EditorialStudioBody：独立工作室滚动正文区辅助容器
 * - EditorialCategoryNav：无边框暖底胶囊选中态的左侧分类导航
 * - EditorialOverviewGrid：单容器内 2 列细线分隔门户网格（零嵌套卡片框）
 * - EditorialRailCard / EditorialPillButton：右侧状态与主/次胶囊行动卡
 */

import { useRef, type KeyboardEvent, type ReactNode } from "react"
import { ArrowRight } from "lucide-react"
import { cn } from "@/lib/utils"

export interface EditorialStudioShellProps {
  leftRail?: ReactNode
  main: ReactNode
  rightRail?: ReactNode
  header?: ReactNode
  mainAriaLabel?: string
  stretchMain?: boolean
  className?: string
  testId?: string
}

export function EditorialStudioShell({
  leftRail,
  main,
  rightRail,
  header,
  mainAriaLabel,
  stretchMain = true,
  className,
  testId,
}: EditorialStudioShellProps) {
  const gridColsClass = leftRail && rightRail
    ? "grid-cols-1 @[768px]/studio:grid-cols-[clamp(180px,12rem,200px)_minmax(0,1fr)] @[1160px]/studio:grid-cols-[clamp(184px,12.5rem,204px)_minmax(0,1fr)_clamp(248px,16.5rem,268px)] @[1360px]/studio:grid-cols-[clamp(196px,13.5rem,220px)_minmax(0,1fr)_clamp(268px,18.5rem,296px)] @[1760px]/studio:grid-cols-[clamp(212px,14.5rem,240px)_minmax(0,1fr)_clamp(296px,20.5rem,332px)]"
    : leftRail
      ? "grid-cols-1 @[768px]/studio:grid-cols-[clamp(180px,12rem,200px)_minmax(0,1fr)] @[1024px]/studio:grid-cols-[clamp(188px,13rem,212px)_minmax(0,1fr)] @[1360px]/studio:grid-cols-[clamp(200px,14rem,224px)_minmax(0,1fr)] @[1760px]/studio:grid-cols-[clamp(216px,15rem,244px)_minmax(0,1fr)]"
      : rightRail
        ? "grid-cols-1 @[1024px]/studio:grid-cols-[minmax(0,1fr)_clamp(248px,17rem,276px)] @[1360px]/studio:grid-cols-[minmax(0,1fr)_clamp(268px,19rem,300px)] @[1760px]/studio:grid-cols-[minmax(0,1fr)_clamp(296px,21rem,336px)]"
        : "grid-cols-1"

  return (
    <div
      data-testid={testId}
      className={cn(
        "editorial-studio-canvas flex h-full min-h-0 flex-col overflow-hidden text-foreground",
        className,
      )}
    >
      {header ? (
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/75 bg-card/85 px-5 py-3">
          {header}
        </header>
      ) : null}
      <div className="@container/studio min-h-0 flex-1 overflow-y-auto subtle-scroll">
        <div
          className={cn(
            "mx-auto grid min-h-full w-full max-w-[1760px] items-start gap-4 p-4 sm:p-5 @[1160px]/studio:gap-5 @[1360px]/studio:px-6 @[1600px]/studio:gap-6 @[1600px]/studio:px-7",
            gridColsClass,
          )}
        >
          {leftRail ? (
            <aside className="flex w-full min-w-0 flex-col @[768px]/studio:self-stretch">
              {leftRail}
            </aside>
          ) : null}
          <div
            role="region"
            aria-label={mainAriaLabel}
            className={cn("@container/main min-w-0", stretchMain && "flex flex-col self-stretch")}
          >
            {main}
          </div>
          {rightRail ? (
            <aside
              className={cn(
                "flex w-full min-w-0 flex-col gap-4",
                leftRail
                  ? "@[768px]/studio:col-span-full @[1160px]/studio:col-span-1 @[1160px]/studio:sticky @[1160px]/studio:top-4 @[1160px]/studio:self-start"
                  : "@[1024px]/studio:sticky @[1024px]/studio:top-4 @[1024px]/studio:self-start",
              )}
            >
              {rightRail}
            </aside>
          ) : null}
        </div>
      </div>
    </div>
  )
}

export interface EditorialStudioBodyProps {
  children: ReactNode
  className?: string
  contentClassName?: string
  testId?: string
}

export function EditorialStudioBody({
  children,
  className,
  contentClassName,
  testId,
}: EditorialStudioBodyProps) {
  return (
    <div
      data-testid={testId}
      className={cn("@container/studio subtle-scroll min-h-0 flex-1 overflow-y-auto", className)}
    >
      <div className={cn("mx-auto flex min-h-full w-full max-w-[1600px] flex-col gap-4 p-4 sm:p-5 @[1360px]/studio:p-6", contentClassName)}>
        {children}
      </div>
    </div>
  )
}

export interface EditorialCategoryNavItem {
  id: string
  label: string
  count?: number | string
  testId?: string
}

export interface EditorialCategoryNavProps {
  title: string
  items: readonly EditorialCategoryNavItem[]
  activeId: string
  onSelect: (id: string) => void
  className?: string
}

export function EditorialCategoryNav({
  title,
  items,
  activeId,
  onSelect,
  className,
}: EditorialCategoryNavProps) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([])

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (items.length === 0) return
    let nextIndex: number | null = null
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (index + 1) % items.length
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = (index - 1 + items.length) % items.length
    } else if (event.key === "Home") {
      nextIndex = 0
    } else if (event.key === "End") {
      nextIndex = items.length - 1
    }
    if (nextIndex === null) return
    event.preventDefault()
    const target = items[nextIndex]
    if (!target) return
    onSelect(target.id)
    buttonRefs.current[nextIndex]?.focus()
  }

  const hasActive = items.some((item) => item.id === activeId)

  return (
    <nav
      aria-label={title}
      className={cn(
        "editorial-paper-sheet flex flex-col gap-1 p-2.5 @[768px]/studio:min-h-full",
        className,
      )}
    >
      <div className="flex flex-col gap-1 @[768px]/studio:sticky @[768px]/studio:top-4">
        <div className="px-2.5 py-1.5 text-xs text-muted-foreground">{title}</div>
        <div className="scroll-fade-x flex flex-row gap-1 overflow-x-auto pb-0.5 pr-6 @[768px]/studio:mask-fade-none @[768px]/studio:flex-col @[768px]/studio:overflow-visible @[768px]/studio:pb-0 @[768px]/studio:pr-0">
          {items.map((item, idx) => {
            const isActive = item.id === activeId
            return (
              <button
                key={item.id}
                ref={(el) => { buttonRefs.current[idx] = el }}
                type="button"
                tabIndex={isActive || (!hasActive && idx === 0) ? 0 : -1}
                data-testid={item.testId}
                aria-current={isActive ? "page" : undefined}
                onClick={() => onSelect(item.id)}
                onKeyDown={(e) => handleKeyDown(e, idx)}
                className={cn(
                  "editorial-press flex shrink-0 items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isActive
                    ? "bg-accent font-semibold text-foreground"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full transition-opacity",
                      isActive ? "bg-primary opacity-100" : "opacity-0",
                    )}
                  />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.count !== undefined ? (
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {item.count}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      </div>
    </nav>
  )
}

export interface EditorialOverviewTile {
  id: string
  title: string
  description: string
  icon: ReactNode
  meta?: string
  testId?: string
  onClick: () => void
}

export interface EditorialOverviewGridProps {
  heading: string
  subtitle?: string
  tiles: readonly EditorialOverviewTile[]
  className?: string
}

export function EditorialOverviewGrid({
  heading,
  subtitle,
  tiles,
  className,
}: EditorialOverviewGridProps) {
  const allowThreeCols = tiles.length >= 7
  return (
    <section className={cn("editorial-paper-sheet p-5 sm:p-6 @[960px]/main:p-7", className)}>
      <div className="pb-4 @[960px]/main:pb-5">
        <h2 className="text-lg font-semibold tracking-tight text-foreground @[960px]/main:text-xl">{heading}</h2>
        {subtitle ? (
          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{subtitle}</p>
        ) : null}
      </div>
      <div
        className={cn(
          "grid grid-cols-1 border-t border-border/70 @[520px]/main:grid-cols-2 @[520px]/main:gap-x-10",
          allowThreeCols && "@[960px]/main:grid-cols-3 @[960px]/main:gap-x-8",
        )}
      >
        {tiles.map((tile, idx) => {
          const lastTwoColStart = tiles.length - (tiles.length % 2 === 0 ? 2 : 1)
          const lastThreeColRem = tiles.length % 3
          const lastThreeColStart = tiles.length - (lastThreeColRem === 0 ? 3 : lastThreeColRem)
          const isLastTwoColRow = idx >= lastTwoColStart
          const isLastThreeColRow = idx >= lastThreeColStart
          return (
          <button
            key={tile.id}
            type="button"
            data-testid={tile.testId}
            onClick={tile.onClick}
            className={cn(
              "editorial-press group flex items-start gap-4 border-b border-border/65 px-2.5 py-5 text-left hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring last:border-b-0 @[960px]/main:py-6",
              isLastTwoColRow && "@[520px]/main:border-b-0",
              allowThreeCols && isLastTwoColRow && !isLastThreeColRow && "@[960px]/main:border-b",
              allowThreeCols && isLastThreeColRow && "@[960px]/main:border-b-0",
            )}
          >
            <span
              aria-hidden="true"
              className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-secondary/85 text-foreground"
            >
              {tile.icon}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center justify-between gap-2">
                <span className="truncate text-[15px] font-semibold text-foreground @[960px]/main:text-base">
                  {tile.title}
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
                  {tile.meta ? <span>{tile.meta}</span> : null}
                  <ArrowRight
                    aria-hidden="true"
                    className="h-4 w-4 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
                  />
                </span>
              </span>
              <span className="mt-1.5 block text-xs leading-relaxed text-muted-foreground @[960px]/main:text-[13px]">
                {tile.description}
              </span>
            </span>
          </button>
          )
        })}
      </div>
    </section>
  )
}

export interface EditorialRailCardProps {
  title: string
  icon?: ReactNode
  description?: string
  children?: ReactNode
  className?: string
  testId?: string
}

export function EditorialRailCard({
  title,
  icon,
  description,
  children,
  className,
  testId,
}: EditorialRailCardProps) {
  return (
    <section
      data-testid={testId}
      className={cn("editorial-paper-sheet flex flex-col gap-3 p-4 sm:p-5", className)}
    >
      <div className="flex items-center gap-2">
        {icon ? (
          <span aria-hidden="true" className="shrink-0 text-foreground">
            {icon}
          </span>
        ) : null}
        <h3 className="text-[15px] font-semibold text-foreground">{title}</h3>
      </div>
      {description ? (
        <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
      ) : null}
      {children}
    </section>
  )
}
