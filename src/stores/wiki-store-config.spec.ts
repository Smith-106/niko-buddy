// @vitest-environment jsdom
// wiki-store-config：放弃未保存草稿的异步确认门（无宿主且未注册处理函数时 fail-closed）。
import { afterEach, describe, expect, it, vi } from "vitest"
import { resetConfirmDialogForTests, setConfirmDialogHandler } from "@/lib/confirm-dialog"
import { confirmDiscardSkillLibraryDraft } from "./wiki-store-config"

afterEach(() => {
  resetConfirmDialogForTests()
  vi.unstubAllGlobals()
})

describe("confirmDiscardSkillLibraryDraft", () => {
  it("自定义确认处理函数可用 → 返回用户选择", async () => {
    const confirmMock = vi.fn(() => false)
    setConfirmDialogHandler(confirmMock)
    await expect(confirmDiscardSkillLibraryDraft()).resolves.toBe(false)
    expect(confirmMock).toHaveBeenCalledTimes(1)

    setConfirmDialogHandler(() => true)
    await expect(confirmDiscardSkillLibraryDraft()).resolves.toBe(true)
  })

  it("未注册确认处理函数且未挂载宿主 → fail-closed 返回 false", async () => {
    await expect(confirmDiscardSkillLibraryDraft()).resolves.toBe(false)
  })
})
