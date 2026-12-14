// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { SkillLibrarySection } from "./skill-library-section"

describe("SkillLibrarySection", () => {
  beforeEach(() => {
    useWikiStore.setState({ activeView: "settings" })
    render(<SkillLibrarySection />)
  })

  afterEach(() => {
    cleanup()
  })

  it("渲染本地化技能库入口卡片且不含旧只读错别字占位文案", () => {
    const section = screen.getByTestId("skill-library-section")
    expect(section).toBeInTheDocument()
    expect(screen.getByText("技能库")).toBeInTheDocument()
    expect(section.textContent).toContain("统一技能库")
    expect(section.textContent).not.toContain("避避咚")
    expect(section.textContent).not.toContain("避谣")
    expect(section.textContent).not.toContain("只读浏览")
  })

  it("点击跳转按钮打开统一技能库视图（skillLibrary）", () => {
    fireEvent.click(screen.getByTestId("skill-library-open-unified"))
    expect(useWikiStore.getState().activeView).toBe("skillLibrary")
  })
})
