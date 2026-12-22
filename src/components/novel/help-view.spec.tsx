// @vitest-environment jsdom
/**
 * help-view.spec.tsx — 帮助视图（纯静态）契约。
 *
 * 覆盖（本视图为静态内容，与项目无关，无磁盘装载）：
 *   1. 空 projectPath → 照常渲染帮助索引（静态内容不设项目门）；
 *   2. 指定项目 → 渲染内容一致；
 *   3. 关键词过滤 → 命中条目保留、不命中分区裁掉，无匹配时诚实文案。
 *
 * `projectPath` 保留统一签名，组件内部 void；`@/commands/fs` mock 按统一要求保留。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import i18n from "@/i18n"
import zhBundle from "@/i18n/zh.json"
import enBundle from "@/i18n/en.json"
import { KEYBOARD_SHORTCUTS } from "@/lib/keyboard-shortcuts"
import { useWikiStore } from "@/stores/wiki-store"

const i18nState = vi.hoisted(() => ({ lang: "zh" as "zh" | "en" }))

vi.mock("react-i18next", () => {
  const lookup = (bundle: unknown, key: string): string | undefined => {
    let cur: unknown = bundle
    for (const seg of key.split(".")) {
      if (cur == null || typeof cur !== "object") return undefined
      cur = (cur as Record<string, unknown>)[seg]
    }
    return typeof cur === "string" ? cur : undefined
  }
  return {
    initReactI18next: { type: "3rdParty", init: () => {} },
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        const bundle = i18nState.lang === "en" ? enBundle : zhBundle
        const base = lookup(bundle, key) ?? (typeof opts?.defaultValue === "string" ? opts.defaultValue : key)
        if (!opts) return base
        let out = base
        for (const [k, v] of Object.entries(opts)) out = out.split(`{{${k}}}`).join(String(v))
        return out
      },
      i18n: { language: i18nState.lang },
    }),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, readFile: vi.fn(), listDirectory: vi.fn() }
})

import { HelpView, filterHelpSections, HELP_SECTIONS } from "./help-view"

beforeEach(() => {
  useWikiStore.setState({ activeView: "help", activeSettingsCategory: null })
})

afterEach(cleanup)

describe("HelpView", () => {
  it("空 projectPath → 照常渲染帮助索引", () => {
    render(<HelpView projectPath="" />)
    expect(screen.getByTestId("help-view")).toBeTruthy()
    expect(screen.getByTestId("help-section-nav")).toBeTruthy()
    expect(screen.getByTestId("help-section-ops")).toBeTruthy()
    expect(screen.getByTestId("help-section-faq")).toBeTruthy()
    expect(screen.getAllByTestId("help-item").length).toBeGreaterThan(0)
  })

  it("指定项目 → 渲染内容一致（静态内容与项目无关）", () => {
    render(<HelpView projectPath="C:/proj" />)
    expect(screen.getByTestId("help-sections")).toBeTruthy()
    expect(screen.getAllByTestId("help-item")).toHaveLength(
      HELP_SECTIONS.reduce((total, section) => total + section.items.length, 0),
    )
  })

  it("关键词过滤 → 命中保留、无匹配诚实文案", () => {
    render(<HelpView projectPath="C:/proj" />)
    fireEvent.change(screen.getByTestId("help-search"), { target: { value: "MCP" } })
    // 命中「MCP 服务如何启停」所在分区，不命中分区被裁掉。
    expect(screen.getByTestId("help-section-ops")).toBeTruthy()
    expect(screen.queryByTestId("help-section-faq")).toBeNull()
    expect(screen.queryByTestId("help-no-match")).toBeNull()
    fireEvent.change(screen.getByTestId("help-search"), { target: { value: "不存在的关键词xyz" } })
    expect(screen.getByTestId("help-no-match").textContent).toContain("无匹配的帮助条目")
  })

  it("filterHelpSections：空关键词返回全量，大小写不敏感", () => {
    expect(filterHelpSections(HELP_SECTIONS, "  ")).toBe(HELP_SECTIONS)
    const hit = filterHelpSections(HELP_SECTIONS, "mcp")
    expect(hit).toHaveLength(1)
    expect(hit[0]?.id).toBe("ops")
    expect(filterHelpSections(HELP_SECTIONS, "不存在的关键词xyz")).toHaveLength(0)
  })

  it("命中分区标题时整节保留（不裁剪 items）", () => {
    // 既有用例的 MCP 是靠条目正文命中的；这里专门走标题命中分支
    const hit = filterHelpSections(HELP_SECTIONS, "导航")
    expect(hit).toHaveLength(1)
    expect(hit[0]?.id).toBe("nav")
    expect(hit[0]?.items).toEqual(HELP_SECTIONS[0]?.items)
  })

  it("展示共享的 7 个快捷键（含 Ctrl/⌘ + Shift + B 速览抽屉）与准确的 WorkflowEditorView 规则说明", () => {
    render(<HelpView projectPath="C:/proj" />)
    const text = screen.getByTestId("help-sections").textContent ?? ""
    expect(KEYBOARD_SHORTCUTS).toHaveLength(7)
    for (const entry of KEYBOARD_SHORTCUTS) {
      expect(text).toContain(entry.keys)
    }
    expect(text).toContain("Ctrl/⌘ + Shift + B")
    expect(text).toContain("WorkflowEditorView")
    expect(text).toContain(".novel/run-events.jsonl")
    expect(text).not.toContain("「运行模板与记录（只读）」为什么不能编辑？")
  })

  it("点击「打开使用说明与快捷键」按钮跳转到设置页 usage-guide 分区", () => {
    render(<HelpView projectPath="C:/proj" />)
    fireEvent.click(screen.getByTestId("help-open-usage-guide"))
    expect(useWikiStore.getState().activeSettingsCategory).toBe("usage-guide")
    expect(useWikiStore.getState().activeView).toBe("settings")
  })

  it("英文 locale 下渲染完整本地化英文标题、分区与 FAQ", () => {
    i18nState.lang = "en"
    try {
      render(<HelpView projectPath="C:/proj" />)
      const text = screen.getByTestId("help-view").textContent ?? ""
      expect(text).toContain("Help")
      expect(text).toContain("Feature Navigation")
      expect(text).toContain("Operations Guide")
      expect(text).toContain("FAQ")
      expect(text).not.toContain("帮助与常见问题")
      expect(text).not.toContain("功能导航")
    } finally {
      i18nState.lang = "zh"
    }
  })

  it("无匹配空态点击清除关键词按钮恢复全部帮助条目", () => {
    render(<HelpView projectPath="C:/proj" />)
    const input = screen.getByTestId("help-search") as HTMLInputElement
    fireEvent.change(input, { target: { value: "不存在的关键词xyz" } })
    const empty = screen.getByTestId("help-no-match")
    fireEvent.click(within(empty).getByRole("button"))
    expect(input.value).toBe("")
    expect(screen.getByTestId("help-sections")).toBeTruthy()
  })

  it("i18n 切至英文时 HELP_SECTIONS.ops.a3 与 HelpView 走非中文快捷键格式化分支", async () => {
    const prevLang = i18n.language
    await i18n.changeLanguage("en")
    i18nState.lang = "en"
    try {
      const ops = HELP_SECTIONS.find((s) => s.id === "ops")
      expect(ops?.items[2]?.a).toContain("Ctrl/⌘ + Shift + B")
      render(<HelpView projectPath="C:/proj" />)
      expect(screen.getByTestId("help-sections").textContent ?? "").toContain("Ctrl/⌘ + Shift + B")
    } finally {
      i18nState.lang = "zh"
      await i18n.changeLanguage(prevLang)
    }
  })
})
