// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 壳层侧栏断点订阅与展开信号（REV2-059 / CWE-1061 解耦模块）。
 *
 * 统一封装整书优化自动收起断点（`BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT`）的单一 `resize`
 * 共享订阅与类型化侧栏展开通道，替代跨组件的全局字符串 `CustomEvent` 与重复窗口监听器。
 */

import { useSyncExternalStore } from "react"
import { BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT } from "./view-chrome-policy"

export { BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT }

export type SidebarExpandListener = () => void

const breakpointListeners = new Set<() => void>()
const sidebarExpandListeners = new Set<SidebarExpandListener>()

function notifyBreakpointListeners(): void {
  for (const listener of [...breakpointListeners]) {
    listener()
  }
}

/** 判断给定视口宽度是否低于整书优化自动收起侧栏断点。 */
export function isBelowBookOptSidebarBreakpoint(viewportWidth: number | undefined): boolean {
  return (
    typeof viewportWidth === "number" &&
    Number.isFinite(viewportWidth) &&
    viewportWidth < BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT
  )
}

function subscribeBreakpoint(listener: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {}
  }
  if (breakpointListeners.size === 0) {
    window.addEventListener("resize", notifyBreakpointListeners)
  }
  breakpointListeners.add(listener)
  return () => {
    breakpointListeners.delete(listener)
    if (breakpointListeners.size === 0) {
      window.removeEventListener("resize", notifyBreakpointListeners)
    }
  }
}

function getBreakpointSnapshot(): boolean {
  return isBelowBookOptSidebarBreakpoint(typeof window !== "undefined" ? window.innerWidth : undefined)
}

function getServerBreakpointSnapshot(): boolean {
  return false
}

/**
 * 订阅视口是否低于 `BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT`（1360px）。
 * 多组件共用同一 `window.resize` 监听，仅在跨过断点布尔值变化时触发 React 重渲染。
 */
export function useIsBelowBookOptSidebarBreakpoint(): boolean {
  return useSyncExternalStore(
    subscribeBreakpoint,
    getBreakpointSnapshot,
    getServerBreakpointSnapshot,
  )
}

/** 订阅类型化的「展开左侧栏」请求信号，返回取消订阅清理函数。 */
export function subscribeSidebarExpand(listener: SidebarExpandListener): () => void {
  sidebarExpandListeners.add(listener)
  return () => {
    sidebarExpandListeners.delete(listener)
  }
}

/** 派发类型化的「展开左侧栏」请求信号（供审校中心等子视图通知壳层展开侧栏）。 */
export function requestSidebarExpand(): void {
  for (const listener of [...sidebarExpandListeners]) {
    listener()
  }
}
