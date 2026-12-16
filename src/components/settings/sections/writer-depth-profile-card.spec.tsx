// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import { buildWriterDepthProfilePatch } from "@/lib/novel/skills"
import { WriterDepthProfileCard } from "./writer-depth-profile-card"

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && typeof opts.active === "number"
        ? `${key}:${opts.active}/${opts.total}:${opts.score}`
        : key,
  }),
}))

afterEach(() => {
  cleanup()
})

describe("WriterDepthProfileCard", () => {
  it("默认配置下展示就绪度与自定义提示，点击档位一键下发补丁", () => {
    const onApplyProfile = vi.fn()
    render(
      <WriterDepthProfileCard
        novelConfig={{ ...DEFAULT_NOVEL_CONFIG }}
        onApplyProfile={onApplyProfile}
      />,
    )

    expect(screen.getByTestId("writer-depth-profile-card")).toBeTruthy()
    expect(screen.getByTestId("writer-depth-custom-note")).toBeTruthy()
    expect(screen.getByTestId("writer-depth-readiness-badge").textContent).toContain("novel.settings.writerDepthReadiness:")

    fireEvent.click(screen.getByTestId("writer-depth-profile-balanced_pro"))
    expect(onApplyProfile).toHaveBeenCalledWith(
      buildWriterDepthProfilePatch("balanced_pro"),
      "balanced_pro",
    )
  })

  it("命中预设档位时高亮对应按钮并隐藏自定义提示", () => {
    render(
      <WriterDepthProfileCard
        novelConfig={{ ...DEFAULT_NOVEL_CONFIG, ...buildWriterDepthProfilePatch("deep_craft") }}
        onApplyProfile={vi.fn()}
      />,
    )

    expect(screen.getByTestId("writer-depth-profile-deep_craft").getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByTestId("writer-depth-profile-fast_serial").getAttribute("aria-pressed")).toBe("false")
    expect(screen.queryByTestId("writer-depth-custom-note")).toBeNull()
    expect(screen.getByTestId("writer-depth-readiness-badge").textContent).toContain("6/6:100")
  })
})
