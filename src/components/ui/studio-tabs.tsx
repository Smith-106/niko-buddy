// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 轻量级 WAI-ARIA Tabs 原语（纯 UI 层，严禁依赖任何业务领域模块）。
 *
 * 提供：
 * - 确定性 `getTabId` / `getPanelId` 标识配对（`id` / `aria-controls` / `role="tabpanel"` / `aria-labelledby`）；
 * - WAI-ARIA APG 键盘导航（`ArrowLeft` / `ArrowRight` / `Home` / `End`，纵向同步支持 `ArrowUp` / `ArrowDown`）
 *   与 roving `tabIndex`（仅当前焦点/激活 tab 为 `0`，其余为 `-1`）；
 * - 按需挂载保护：`panelMounted === false` 时自动省略 `aria-controls`，杜绝悬空 IDREF。
 */

import {
  useId,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type RefCallback,
} from "react"

export type StudioTabsOrientation = "horizontal" | "vertical"

export function sanitizeStudioTabSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, (ch) => `_u${(ch.codePointAt(0) ?? 0).toString(16)}_`)
}

export function getTabId(prefix: string, tabId: string): string {
  return `${prefix}-tab-${sanitizeStudioTabSegment(tabId)}`
}

export function getPanelId(prefix: string, tabId?: string): string {
  if (tabId === undefined) return `${prefix}-panel`
  return `${prefix}-panel-${sanitizeStudioTabSegment(tabId)}`
}

export interface UseStudioTabsOptions<T extends string> {
  readonly ids: readonly T[]
  readonly activeId: T | null
  readonly onSelect: (id: T) => void
  readonly orientation?: StudioTabsOrientation
  /** 可选自定义前缀；未传入时自动由 `useId()` 生成实例唯一前缀。 */
  readonly idPrefix?: string
  /** 可选固定共享面板 ID（例如兼容既有 `#character-station-panel` 契约）。 */
  readonly sharedPanelId?: string
  /** 当前对应的 tabpanel 是否处于挂载态；为 `false` 时省略 `aria-controls` 防止悬空引用。 */
  readonly panelMounted?: boolean
  /** 仅当所有 tab 的面板节点均已挂载在 DOM 中（如使用 `hidden` 切换）时设为 `true`。 */
  readonly allPanelsMounted?: boolean
  /** 允许横向/纵向同时响应全部四个方向键（用于兼容既有角色工位键盘测试）。 */
  readonly acceptAllArrows?: boolean
}

export interface StudioTabListProps {
  readonly role: "tablist"
  readonly "aria-orientation": StudioTabsOrientation
  readonly "aria-label"?: string
  readonly onBlur: (event: FocusEvent<HTMLDivElement>) => void
}

export interface StudioTabProps {
  readonly type: "button"
  readonly role: "tab"
  readonly id: string
  readonly "aria-selected": boolean
  readonly "aria-controls"?: string
  readonly tabIndex: 0 | -1
  readonly ref: RefCallback<HTMLButtonElement>
  readonly onClick: () => void
  readonly onFocus: () => void
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
}

export interface StudioTabPanelProps {
  readonly role: "tabpanel"
  readonly id: string
  readonly "aria-labelledby": string
}

export interface StudioTabsController<T extends string> {
  readonly baseId: string
  readonly getTabId: (id: T) => string
  readonly getPanelId: (id: T) => string
  readonly getTabListProps: (ariaLabel?: string) => StudioTabListProps
  readonly getTabProps: (id: T) => StudioTabProps
  readonly getTabPanelProps: (id: T) => StudioTabPanelProps
}

function resolveNavigationStep(
  key: string,
  orientation: StudioTabsOrientation,
  acceptAllArrows: boolean,
): { delta: number; edge: "start" | "end" | null } | null {
  if (key === "Home") return { delta: 0, edge: "start" }
  if (key === "End") return { delta: 0, edge: "end" }

  const allowHorizontal = orientation === "horizontal" || acceptAllArrows
  const allowVertical = orientation === "vertical" || acceptAllArrows

  if (allowHorizontal && key === "ArrowRight") return { delta: 1, edge: null }
  if (allowHorizontal && key === "ArrowLeft") return { delta: -1, edge: null }
  if (allowVertical && key === "ArrowDown") return { delta: 1, edge: null }
  if (allowVertical && key === "ArrowUp") return { delta: -1, edge: null }

  return null
}

export function useStudioTabs<T extends string>(
  options: UseStudioTabsOptions<T>,
): StudioTabsController<T> {
  const {
    ids,
    activeId,
    onSelect,
    orientation = "horizontal",
    idPrefix,
    sharedPanelId,
    panelMounted = true,
    allPanelsMounted = false,
    acceptAllArrows = false,
  } = options

  const autoId = useId()
  const baseId = idPrefix ?? autoId
  const [focusedId, setFocusedId] = useState<T | null>(null)
  const tabRefs = useRef(new Map<T, HTMLButtonElement>())

  const resolveTabId = (id: T): string => getTabId(baseId, id)
  const resolvePanelId = (id: T): string => sharedPanelId ?? getPanelId(baseId, id)

  const hasValidFocus = focusedId !== null && ids.includes(focusedId)
  const hasValidActive = activeId !== null && ids.includes(activeId)

  const moveFocus = (delta: number, edge: "start" | "end" | null) => {
    if (ids.length === 0) return
    const currentId = focusedId ?? activeId
    const currentIdx = currentId !== null ? ids.indexOf(currentId) : -1
    let nextIdx: number
    if (edge === "start") {
      nextIdx = 0
    } else if (edge === "end") {
      nextIdx = ids.length - 1
    } else if (currentIdx < 0) {
      nextIdx = delta > 0 ? 0 : ids.length - 1
    } else {
      nextIdx = (currentIdx + delta + ids.length) % ids.length
    }
    const target = ids[nextIdx]
    if (target === undefined) return
    setFocusedId(target)
    onSelect(target)
    tabRefs.current.get(target)?.focus()
  }

  const getTabListProps = (ariaLabel?: string): StudioTabListProps => ({
    role: "tablist",
    "aria-orientation": orientation,
    ...(ariaLabel !== undefined ? { "aria-label": ariaLabel } : {}),
    onBlur: (event) => {
      const nextTarget = event.relatedTarget as Node | null
      if (!nextTarget || !event.currentTarget.contains(nextTarget)) {
        setFocusedId(null)
      }
    },
  })

  const getTabProps = (id: T): StudioTabProps => {
    const idx = ids.indexOf(id)
    const selected = activeId === id
    const isTabbable = hasValidFocus
      ? focusedId === id
      : hasValidActive
        ? selected
        : idx === 0
    const ariaControls = !panelMounted
      ? undefined
      : sharedPanelId || allPanelsMounted || selected
        ? resolvePanelId(id)
        : undefined

    return {
      type: "button",
      role: "tab",
      id: resolveTabId(id),
      "aria-selected": selected,
      ...(ariaControls !== undefined ? { "aria-controls": ariaControls } : {}),
      tabIndex: isTabbable ? 0 : -1,
      ref: (el) => {
        if (el) tabRefs.current.set(id, el)
        else tabRefs.current.delete(id)
      },
      onClick: () => {
        setFocusedId(id)
        onSelect(id)
      },
      onFocus: () => {
        setFocusedId(id)
      },
      onKeyDown: (event) => {
        const nav = resolveNavigationStep(event.key, orientation, acceptAllArrows)
        if (!nav) return
        event.preventDefault()
        moveFocus(nav.delta, nav.edge)
      },
    }
  }

  const getTabPanelProps = (id: T): StudioTabPanelProps => ({
    role: "tabpanel",
    id: resolvePanelId(id),
    "aria-labelledby": resolveTabId(id),
  })

  return {
    baseId,
    getTabId: resolveTabId,
    getPanelId: resolvePanelId,
    getTabListProps,
    getTabProps,
    getTabPanelProps,
  }
}
