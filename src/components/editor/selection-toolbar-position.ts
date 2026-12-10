// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 选区浮动工具条视口夹紧与上下翻转算法（纯函数，避免 WritingTextarea 突破体积棘轮）。
 */

export type SelectionToolbarPlacement = "above" | "below"

export interface FloatingToolbarPosition {
  top: number
  left: number
  placement: SelectionToolbarPlacement
}

export interface ClampSelectionToolbarInput {
  anchorLeft: number
  anchorTop: number
  anchorBottom: number
  viewportWidth: number
  toolbarWidth?: number
  topClearance?: number
  edgeMargin?: number
  verticalOffset?: number
}

const DEFAULT_TOOLBAR_WIDTH = 176
const DEFAULT_TOP_CLEARANCE = 56
const DEFAULT_EDGE_MARGIN = 12
const DEFAULT_VERTICAL_OFFSET = 8

export function clampSelectionToolbarPosition({
  anchorLeft,
  anchorTop,
  anchorBottom,
  viewportWidth,
  toolbarWidth = DEFAULT_TOOLBAR_WIDTH,
  topClearance = DEFAULT_TOP_CLEARANCE,
  edgeMargin = DEFAULT_EDGE_MARGIN,
  verticalOffset = DEFAULT_VERTICAL_OFFSET,
}: ClampSelectionToolbarInput): FloatingToolbarPosition {
  const halfWidth = toolbarWidth / 2
  const safeViewport = viewportWidth > 0 ? viewportWidth : toolbarWidth + edgeMargin * 2
  const minLeft = edgeMargin + halfWidth
  const maxLeft = Math.max(minLeft, safeViewport - edgeMargin - halfWidth)
  const left = Math.min(Math.max(anchorLeft, minLeft), maxLeft)

  if (anchorTop < topClearance) {
    return {
      top: anchorBottom + verticalOffset,
      left,
      placement: "below",
    }
  }

  return {
    top: anchorTop - verticalOffset,
    left,
    placement: "above",
  }
}
