/** C4 冒烟覆盖：src/lib/output-language.ts（自动生成，核心行为由专项 spec 加深） */
import { afterEach, describe, expect, it } from "vitest"
import {
  registerNovelHostPorts,
  resetNovelHostPortsForTest,
  type NovelWikiStorePort,
} from "./novel/host-port"
import { getOutputLanguage, buildLanguageDirective, buildLanguageReminder } from "./output-language"

describe("output-language.ts smoke", () => {
  afterEach(() => {
    resetNovelHostPortsForTest()
  })

  it("exports getOutputLanguage", () => {
    expect(getOutputLanguage).toBeDefined()
  })
  it("exports buildLanguageDirective", () => {
    expect(buildLanguageDirective).toBeDefined()
  })
  it("exports buildLanguageReminder", () => {
    expect(buildLanguageReminder).toBeDefined()
  })
  it("reads configured outputLanguage via WikiStorePort and falls back cleanly when unregistered", () => {
    resetNovelHostPortsForTest()
    expect(getOutputLanguage("Hello world chapter text")).toBe("English")
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ outputLanguage: "Japanese" }),
      } as unknown as NovelWikiStorePort,
    })
    expect(getOutputLanguage("Hello world")).toBe("Japanese")
    expect(buildLanguageReminder("Hello world")).toContain("Japanese")
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ outputLanguage: "auto" }),
      } as unknown as NovelWikiStorePort,
    })
    expect(getOutputLanguage("这是一段中文小说正文")).toBe("Chinese")
  })
})
