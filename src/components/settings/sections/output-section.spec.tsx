// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// 100% coverage spec for src/components/settings/sections/output-section.tsx

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useState } from "react"
import { cleanup } from "@testing-library/react"
import {
  fireEvent,
  render,
  screen,
} from "@/test-helpers/component-test-utils"
import { OutputSection } from "./output-section"
import { OUTPUT_LANGUAGE_OPTIONS } from "@/lib/output-language-options"
import type { SettingsDraft, DraftSetter } from "../settings-types"

const mocks = vi.hoisted(() => ({
  t: vi.fn<(key: string, opts?: Record<string, unknown>) => string>((key: string) => key),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

function makeDraft(overrides: Partial<SettingsDraft> = {}): SettingsDraft {
  return {
    outputLanguage: "auto",
    ...overrides,
  } as SettingsDraft
}

function ControlledSection({
  initial,
  setDraftSpy,
}: {
  initial?: SettingsDraft
  setDraftSpy?: DraftSetter
}) {
  const [draft, setDraft] = useState(initial ?? makeDraft())
  const setter: DraftSetter = (key, value) => {
    setDraftSpy?.(key, value)
    setDraft((prev) => ({ ...prev, [key]: value }))
  }
  return <OutputSection draft={draft} setDraft={setter} />
}

beforeEach(() => {
  mocks.t.mockClear()
})

afterEach(() => {
  cleanup()
})

describe("OutputSection", () => {
  it("renders every language option from the shared constant", () => {
    render(<ControlledSection />)
    const select = screen.getByRole("combobox") as HTMLSelectElement
    expect(select.options.length).toBe(OUTPUT_LANGUAGE_OPTIONS.length)
    expect(select.value).toBe("auto")
    expect(screen.getByText(OUTPUT_LANGUAGE_OPTIONS[1].label)).toBeInTheDocument()
  })

  it("changing the output language updates the draft", () => {
    const setDraftSpy = vi.fn()
    render(<ControlledSection setDraftSpy={setDraftSpy as DraftSetter} />)
    const select = screen.getByRole("combobox") as HTMLSelectElement
    fireEvent.change(select, { target: { value: "Chinese" } })
    expect(setDraftSpy).toHaveBeenCalledWith("outputLanguage", "Chinese")
  })

  it("renders only the AI output language selector and no history-length controls", () => {
    render(<ControlledSection />)
    expect(screen.getByText("settings.sections.output.aiLanguage")).toBeInTheDocument()
    expect(screen.queryByText("settings.sections.output.historyLength")).not.toBeInTheDocument()
    expect(screen.queryAllByRole("button")).toHaveLength(0)
  })
})
