// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * useResponsiveEChart — 统一管理 ECharts Canvas 实例生命周期与 rAF 节流响应尺寸。
 *
 * 设计要点（REV2-035）：
 * 1. 仅使用单一 `requestAnimationFrame` 节流的 `ResizeObserver`（零冗余 `window.resize` 监听）；
 * 2. 仅当容器宽高均 > 0 且尺寸实际变化时才触发 `chart.resize()`，避免隐藏态或重复布局重排；
 * 3. `setOption(option, { notMerge })` 与实例初始化分离，更新配置时不附加无条件 `chart.resize()`；
 * 4. 点击事件经稳定 ref 桥接，回调引用变更不会重建 ECharts 实例；在 jsdom/SSR 或单测 mock 下安全降级。
 */

import { useEffect, useRef, type RefObject } from "react"
import * as echarts from "echarts/core"
import type { EChartsCoreOption } from "echarts/core"

export interface EChartClickParams {
  readonly dataIndex?: number
  readonly seriesIndex?: number
  readonly name?: string
  readonly value?: unknown
}

export interface UseResponsiveEChartOptions {
  /** 传递给 `chart.setOption(option, { notMerge })`，默认 `true`。 */
  readonly notMerge?: boolean
  /** 完整点击事件回调（稳定 ref 桥接，变更不会重建图表实例）。 */
  readonly onClick?: (params: EChartClickParams) => void
  /** 便捷索引点击回调：仅在 `params.dataIndex` 为数字时触发（稳定 ref 桥接）。 */
  readonly onDataIndexClick?: (dataIndex: number) => void
}

export function useResponsiveEChart<TOption extends EChartsCoreOption = EChartsCoreOption>(
  containerRef: RefObject<HTMLDivElement | null>,
  option: TOption | null,
  config?: UseResponsiveEChartOptions,
): void {
  const notMerge = config?.notMerge ?? true
  const onClick = config?.onClick
  const onDataIndexClick = config?.onDataIndexClick

  const chartRef = useRef<echarts.ECharts | null>(null)
  const onClickRef = useRef(onClick)
  const onDataIndexClickRef = useRef(onDataIndexClick)

  useEffect(() => {
    onClickRef.current = onClick
    onDataIndexClickRef.current = onDataIndexClick
  }, [onClick, onDataIndexClick])

  const hasOption = option !== null

  useEffect(() => {
    if (!hasOption) return
    const el = containerRef.current
    if (!el) return

    const chart = echarts.init(el, undefined, { renderer: "canvas" })
    chartRef.current = chart

    let disposed = false
    let lastWidth = el.clientWidth
    let lastHeight = el.clientHeight
    let rafId: number | null = null
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null

    const handleClick = (params: EChartClickParams) => {
      onClickRef.current?.(params)
      if (typeof params.dataIndex === "number") {
        onDataIndexClickRef.current?.(params.dataIndex)
      }
    }

    const clickAttached = typeof chart.on === "function"
    if (clickAttached) {
      chart.on("click", handleClick)
    }

    const flushResize = () => {
      rafId = null
      fallbackTimer = null
      if (disposed) return
      const width = el.clientWidth
      const height = el.clientHeight
      if (width <= 0 || height <= 0) return
      if (width === lastWidth && height === lastHeight) return
      lastWidth = width
      lastHeight = height
      chart.resize()
    }

    const scheduleResize = () => {
      if (disposed || rafId !== null || fallbackTimer !== null) return
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(flushResize)
      } else {
        fallbackTimer = setTimeout(flushResize, 16)
      }
    }

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(scheduleResize)
      resizeObserver.observe(el)
    }

    return () => {
      disposed = true
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
      resizeObserver?.disconnect()
      if (clickAttached && typeof chart.off === "function") {
        chart.off("click", handleClick)
      }
      chart.dispose()
      chartRef.current = null
    }
  }, [containerRef, hasOption])

  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !option) return
    chart.setOption(option, { notMerge })
  }, [notMerge, option])
}
