// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import i18n from "@/i18n"
import zhLocale from "@/i18n/zh.json"
import enLocale from "@/i18n/en.json"
import { OUT_OF_BOX_WRITING_PRESETS } from "@/lib/novel/skills"
import { act, fireEvent, render, screen } from "@/test-helpers/component-test-utils"
import {
  CreateProjectWritingPresetPicker,
  type CreateProjectWritingPresetPickerProps,
} from "./create-project-writing-preset-picker"

// 绕过全局测试 setup 固定为中文的 react-i18next mock，直接绑定真实 i18n 实例以验证中/英文渲染。
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => i18n.t(key, options),
    i18n,
  }),
}))

type PresetLocaleEntry = {
  label: string
  description: string
  tags: Record<string, string>
}

function renderPicker(overrides: Partial<CreateProjectWritingPresetPickerProps> = {}) {
  const onSelect = overrides.onSelect ?? vi.fn()
  const props: CreateProjectWritingPresetPickerProps = {
    selected: "commercial-thrill",
    recommendedId: "commercial-thrill",
    ...overrides,
    onSelect,
  }
  const view = render(<CreateProjectWritingPresetPicker {...props} />)
  return { ...view, onSelect }
}

afterEach(async () => {
  cleanup()
  await act(async () => {
    await i18n.changeLanguage("zh")
  })
})

describe("CreateProjectWritingPresetPicker (STD-REV-003 i18n + coverage)", () => {
  it("中文语言下完整渲染 4 套预设标题、描述、推荐徽标与全部 12 个中文流派标签", async () => {
    await act(async () => {
      await i18n.changeLanguage("zh")
    })
    const { onSelect } = renderPicker({
      selected: "deathgame-puzzle",
      recommendedId: "commercial-thrill",
    })

    expect(screen.getByText(zhLocale.project.writingPresetLabel)).toBeInTheDocument()
    expect(screen.getByTestId("writing-preset-option-none")).toHaveTextContent(
      zhLocale.project.writingPresetNone,
    )
    expect(screen.getByTestId("writing-preset-option-none")).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByTestId("writing-preset-recommended-commercial-thrill")).toHaveTextContent(
      zhLocale.project.writingPresetRecommended,
    )
    expect(screen.queryByTestId("writing-preset-recommended-deathgame-puzzle")).not.toBeInTheDocument()

    const zhPresets = zhLocale.project.writingPreset as Record<string, PresetLocaleEntry>
    for (const preset of OUT_OF_BOX_WRITING_PRESETS) {
      const card = screen.getByTestId(`writing-preset-option-${preset.id}`)
      expect(card).toHaveAttribute("aria-pressed", preset.id === "deathgame-puzzle" ? "true" : "false")
      expect(card).toHaveTextContent(zhPresets[preset.id].label)
      expect(card).toHaveTextContent(zhPresets[preset.id].description)
      for (const tagKey of preset.genreTagKeys) {
        expect(screen.getByTestId(`writing-preset-tag-${preset.id}-${tagKey}`)).toHaveTextContent(
          zhPresets[preset.id].tags[tagKey],
        )
      }
    }

    fireEvent.click(screen.getByTestId("writing-preset-option-cuttlefish-mystery"))
    expect(onSelect).toHaveBeenLastCalledWith("cuttlefish-mystery")
    fireEvent.click(screen.getByTestId("writing-preset-option-none"))
    expect(onSelect).toHaveBeenLastCalledWith("none")
  })

  it("英文语言下 4 套预设与全部 12 个流派标签切换为英文且零中文泄漏", async () => {
    await act(async () => {
      await i18n.changeLanguage("en")
    })
    renderPicker({
      selected: "none",
      recommendedId: "literary-wuxia-history",
      disabled: true,
    })

    const root = screen.getByTestId("create-project-writing-preset-picker")
    expect(root.textContent).not.toMatch(/[\u4e00-\u9fff]/)

    const noneButton = screen.getByTestId("writing-preset-option-none")
    expect(noneButton).toHaveTextContent(enLocale.project.writingPresetNone)
    expect(noneButton).toHaveAttribute("aria-pressed", "true")
    expect(noneButton).toBeDisabled()

    expect(screen.getByTestId("writing-preset-recommended-literary-wuxia-history")).toHaveTextContent(
      enLocale.project.writingPresetRecommended,
    )

    const enPresets = enLocale.project.writingPreset as Record<string, PresetLocaleEntry>
    for (const preset of OUT_OF_BOX_WRITING_PRESETS) {
      const card = screen.getByTestId(`writing-preset-option-${preset.id}`)
      expect(card).toBeDisabled()
      expect(card).toHaveAttribute("aria-pressed", "false")
      expect(card).toHaveTextContent(enPresets[preset.id].label)
      expect(card).toHaveTextContent(enPresets[preset.id].description)
      for (const tagKey of preset.genreTagKeys) {
        const tagEl = screen.getByTestId(`writing-preset-tag-${preset.id}-${tagKey}`)
        expect(tagEl).toHaveTextContent(enPresets[preset.id].tags[tagKey])
        expect(tagEl.textContent).not.toMatch(/[\u4e00-\u9fff]/)
      }
    }
  })
})
