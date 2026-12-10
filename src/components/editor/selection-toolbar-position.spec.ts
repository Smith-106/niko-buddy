import { describe, expect, it } from "vitest"
import { clampSelectionToolbarPosition } from "./selection-toolbar-position"

describe("clampSelectionToolbarPosition", () => {
  it("正常居中选区放在选区上方且水平不偏移", () => {
    const pos = clampSelectionToolbarPosition({
      anchorLeft: 640,
      anchorTop: 240,
      anchorBottom: 264,
      viewportWidth: 1280,
    })
    expect(pos).toEqual({ top: 232, left: 640, placement: "above" })
  })

  it("靠近左边界时水平夹紧至 edgeMargin + halfWidth", () => {
    const pos = clampSelectionToolbarPosition({
      anchorLeft: 10,
      anchorTop: 200,
      anchorBottom: 224,
      viewportWidth: 1280,
      toolbarWidth: 180,
      edgeMargin: 12,
    })
    expect(pos).toEqual({ top: 192, left: 102, placement: "above" })
  })

  it("靠近右边界时水平夹紧至 viewportWidth - edgeMargin - halfWidth", () => {
    const pos = clampSelectionToolbarPosition({
      anchorLeft: 1275,
      anchorTop: 200,
      anchorBottom: 224,
      viewportWidth: 1280,
      toolbarWidth: 180,
      edgeMargin: 12,
    })
    expect(pos).toEqual({ top: 192, left: 1178, placement: "above" })
  })

  it("顶部距视口小于 56px（避让 40px TitleBar）时自动翻转至选区下方", () => {
    const pos = clampSelectionToolbarPosition({
      anchorLeft: 500,
      anchorTop: 42,
      anchorBottom: 68,
      viewportWidth: 1280,
    })
    expect(pos).toEqual({ top: 76, left: 500, placement: "below" })
  })

  it("极端窄视口或 0 宽视口回退安全坐标不产生 NaN", () => {
    const pos = clampSelectionToolbarPosition({
      anchorLeft: 50,
      anchorTop: 100,
      anchorBottom: 124,
      viewportWidth: 0,
    })
    expect(Number.isFinite(pos.left)).toBe(true)
    expect(pos.placement).toBe("above")
  })
})
