// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { cleanup } from "@testing-library/react"
import { render, screen } from "@/test-helpers/component-test-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { SkillLibrarySection } from "./skill-library-section"

describe("SkillLibrarySection", () => {
  beforeEach(() => {
    useWikiStore.setState({ activeView: "settings", skillLibraryTab: "de-ai" })
    render(<SkillLibrarySection />)
  })

  afterEach(() => {
    cleanup()
  })

  it("渲染本地化技能库标题与内嵌统一技能库工作区且不含旧只读错别字占位文案", () => {
    const section = screen.getByTestId("skill-library-section")
    expect(section).toBeInTheDocument()
    expect(screen.getAllByRole("heading", { name: "技能库" }).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByTestId("skill-library-embedded-workspace")).toBeInTheDocument()
    expect(screen.getByTestId("unified-skill-library-sidebar")).toBeInTheDocument()
    expect(section.textContent).not.toContain("避避咚")
    expect(section.textContent).not.toContain("避谣")
    expect(section.textContent).not.toContain("只读浏览")
  })

  it("直接在设置页内嵌渲染统一技能库，无需跳转到已移除的独立 skillLibrary 顶层视图", () => {
    expect(screen.queryByTestId("skill-library-open-unified")).toBeNull()
    expect(useWikiStore.getState().activeView).toBe("settings")
  })
})
