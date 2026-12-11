// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Paper Ink Studio（书卷宣纸）共享编辑台原语（契约真源：QMAI/DESIGN.md）。
 *
 * 提供三区渐进式书卷布局：
 * - EditorialStudioShell：左分类目录 + 中央象牙纸白主容器 + 右侧状态与行动栏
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
  className?: string
  testId?: string
}

export function EditorialStudioShell({
  leftRail,
  main,
  rightRail,
  header,
  mainAriaLabel,
  className,
  testId,
}: EditorialStudioShellProps) {
  const gridColsClass = leftRail && rightRail
    ? "grid-cols-1 @[48rem]/studio:grid-cols-[12rem_minmax(0,1fr)] @[64rem]/studio:grid-cols-[13rem_minmax(0,1fr)_18rem] @[88rem]/studio:grid-cols-[14rem_minmax(0,1fr)_20rem] @[112rem]/studio:grid-cols-[15rem_minmax(0,1fr)_22rem]"
    : leftRail
      ? "grid-cols-1 @[48rem]/studio:grid-cols-[12rem_minmax(0,1fr)] @[64rem]/studio:grid-cols-[13rem_minmax(0,1fr)] @[88rem]/studio:grid-cols-[14rem_minmax(0,1fr)] @[112rem]/studio:grid-cols-[15rem_minmax(0,1fr)]"
      : rightRail
        ? "grid-cols-1 @[64rem]/studio:grid-cols-[minmax(0,1fr)_18rem] @[88rem]/studio:grid-cols-[minmax(0,1fr)_20rem] @[112rem]/studio:grid-cols-[minmax(0,1fr)_22rem]"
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
            "grid min-h-full w-full items-start gap-5 p-4 sm:p-5 @[72rem]/studio:gap-6 @[72rem]/studio:px-6 @[100rem]/studio:gap-7 @[100rem]/studio:px-8",
            gridColsClass,
          )}
        >
          {leftRail ? (
            <aside className="flex w-full min-w-0 flex-col @[48rem]/studio:self-stretch">
              {leftRail}
            </aside>
          ) : null}
          <div role="region" aria-label={mainAriaLabel} className="@container/main min-w-0">
            {main}
          </div>
          {rightRail ? (
            <aside
              className={cn(
                "flex w-full min-w-0 flex-col gap-4 @[64rem]/studio:sticky @[64rem]/studio:top-4 @[64rem]/studio:self-start",
                leftRail ? "@[48rem]/studio:col-span-full @[64rem]/studio:col-span-1" : "",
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
        "editorial-paper-sheet flex flex-col gap-1 p-2.5 @[48rem]/studio:min-h-full",
        className,
      )}
    >
      <div className="flex flex-col gap-1 @[48rem]/studio:sticky @[48rem]/studio:top-4">
        <div className="px-2.5 py-1.5 text-xs text-muted-foreground">{title}</div>
        <div className="scroll-fade-x flex flex-row gap-1 overflow-x-auto pb-0.5 pr-6 @[48rem]/studio:mask-fade-none @[48rem]/studio:flex-col @[48rem]/studio:overflow-visible @[48rem]/studio:pb-0 @[48rem]/studio:pr-0">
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
    <section className={cn("editorial-paper-sheet p-5 sm:p-6 @[68rem]/main:p-7", className)}>
      <div className="pb-4 @[68rem]/main:pb-5">
        <h2 className="text-lg font-semibold tracking-tight text-foreground @[68rem]/main:text-xl">{heading}</h2>
        {subtitle ? (
          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{subtitle}</p>
        ) : null}
      </div>
      <div
        className={cn(
          "grid grid-cols-1 border-t border-border/70 @[34rem]/main:grid-cols-2 @[34rem]/main:gap-x-10",
          allowThreeCols && "@[68rem]/main:grid-cols-3 @[68rem]/main:gap-x-8",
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
              "editorial-press group flex items-start gap-4 border-b border-border/65 px-2.5 py-5 text-left hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring last:border-b-0 @[68rem]/main:py-6",
              isLastTwoColRow && "@[34rem]/main:border-b-0",
              allowThreeCols && isLastTwoColRow && !isLastThreeColRow && "@[68rem]/main:border-b",
              allowThreeCols && isLastThreeColRow && "@[68rem]/main:border-b-0",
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
                <span className="truncate text-[15px] font-semibold text-foreground @[68rem]/main:text-base">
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
              <span className="mt-1.5 block text-xs leading-relaxed text-muted-foreground @[68rem]/main:text-[13px]">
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
