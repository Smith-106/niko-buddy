// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { requestConfirm, resetConfirmDialogForTests } from "@/lib/confirm-dialog"
import { ConfirmDialogHost } from "./confirm-dialog-host"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"

setupDomGlobals()

describe("ConfirmDialogHost", () => {
  afterEach(() => {
    resetConfirmDialogForTests()
    cleanup()
  })

  it("renders confirmation dialog, preserves multiline text, and resolves accept/cancel/Escape", async () => {
    render(<ConfirmDialogHost />)
    expect(screen.queryByTestId("global-confirm-dialog")).toBeNull()

    let pending1!: Promise<boolean>
    act(() => {
      pending1 = requestConfirm("第一行\n第二行")
    })

    const dialog = screen.getByTestId("global-confirm-dialog")
    expect(dialog).toBeInTheDocument()
    expect(dialog).toHaveTextContent("第一行")
    expect(dialog).toHaveTextContent("第二行")

    fireEvent.click(screen.getByTestId("global-confirm-accept"))
    await expect(pending1).resolves.toBe(true)
    expect(screen.queryByTestId("global-confirm-dialog")).toBeNull()

    let pending2!: Promise<boolean>
    act(() => {
      pending2 = requestConfirm({
        title: "危险删除",
        message: "确认删除全部数据？",
        confirmLabel: "确认删除",
        cancelLabel: "保留",
        variant: "destructive",
      })
    })
    expect(screen.getByText("危险删除")).toBeInTheDocument()
    const acceptBtn = screen.getByTestId("global-confirm-accept")
    expect(acceptBtn).toHaveTextContent("确认删除")
    fireEvent.click(screen.getByTestId("global-confirm-cancel"))
    await expect(pending2).resolves.toBe(false)

    let pending3!: Promise<boolean>
    act(() => {
      pending3 = requestConfirm("按 Esc 取消")
    })
    fireEvent.keyDown(document.body, { key: "Escape" })
    await expect(pending3).resolves.toBe(false)
  })
})
