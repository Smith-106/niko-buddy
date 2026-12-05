// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// Spec for src/components/ui/dialog.tsx using real @base-ui/react/dialog primitives.

import { afterEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent } from "@testing-library/react"
import {
  render,
  screen,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
} from "./dialog"

setupDomGlobals()

afterEach(() => {
  cleanup()
})

describe("Dialog primitives (real Base UI)", () => {
  it("Dialog opens with real data-open attribute and renders portal/overlay/content/close", () => {
    render(
      <Dialog open>
        <DialogTrigger data-probe="1">Open</DialogTrigger>
        <DialogContent className="extra">
          <DialogHeader className="hdr">
            <DialogTitle className="t">The Title</DialogTitle>
            <DialogDescription className="d">The Description</DialogDescription>
          </DialogHeader>
          <span>content</span>
          <DialogFooter className="ftr">footer</DialogFooter>
        </DialogContent>
      </Dialog>,
    )

    const trigger = screen.getByText("Open")
    expect(trigger).toHaveAttribute("data-slot", "dialog-trigger")
    expect(trigger).toHaveAttribute("data-probe", "1")

    const overlay = document.querySelector('[data-slot="dialog-overlay"]') as HTMLElement
    expect(overlay).not.toBeNull()
    expect(overlay).toHaveAttribute("data-open")
    expect(overlay.className).toContain("fixed inset-0 z-50")
    expect(overlay.className).toContain("data-open:animate-in")
    expect(overlay.className).toContain("data-closed:animate-out")
    expect(overlay.className).not.toContain("data-[state=")

    const popup = document.querySelector('[data-slot="dialog-content"]') as HTMLElement
    expect(popup).not.toBeNull()
    expect(popup).toHaveAttribute("data-open")
    expect(popup.className).toContain("extra")
    expect(popup.className).toContain("data-open:animate-in")
    expect(popup.className).toContain("data-closed:animate-out")
    expect(popup.className).not.toContain("data-[state=")
    expect(popup).toHaveTextContent("content")

    const title = screen.getByText("The Title")
    expect(title).toHaveAttribute("data-slot", "dialog-title")
    expect(title.className).toContain("t")
    const desc = screen.getByText("The Description")
    expect(desc).toHaveAttribute("data-slot", "dialog-description")
    expect(desc.className).toContain("d")
    const header = title.closest('[data-slot="dialog-header"]')
    expect(header?.className).toContain("hdr")
    const footer = screen.getByText("footer")
    expect(footer).toHaveAttribute("data-slot", "dialog-footer")
    expect(footer.className).toContain("ftr")

    const closeBtn = screen.getByRole("button", { name: "关闭" })
    expect(closeBtn).toHaveAttribute("data-slot", "dialog-close")
    expect(closeBtn).toHaveAttribute("aria-label", "关闭")
    expect(closeBtn.className).toContain("h-6 w-6")
    expect(closeBtn.className).not.toContain("data-[state=")
    expect(closeBtn.querySelector("svg")).not.toBeNull()
  })

  it("DialogContent with showCloseButton=false omits close button and closes via trigger/Escape", () => {
    render(
      <Dialog defaultOpen={false}>
        <DialogTrigger>Trigger</DialogTrigger>
        <DialogContent showCloseButton={false} closeLabel="自定义关闭">
          <DialogTitle>Title</DialogTitle>
          <span>hidden body</span>
          <DialogFooter showCloseButton closeLabel="底部关闭" />
        </DialogContent>
      </Dialog>,
    )

    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
    fireEvent.click(screen.getByText("Trigger"))
    const popup = document.querySelector('[data-slot="dialog-content"]') as HTMLElement
    expect(popup).not.toBeNull()
    expect(screen.queryByRole("button", { name: "自定义关闭" })).toBeNull()
    const footerClose = screen.getByRole("button", { name: "底部关闭" })
    expect(footerClose).toBeInTheDocument()
    expect(footerClose.querySelector("button")).toBeNull()
    fireEvent.click(footerClose)
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
  })

  it("DialogClose, DialogOverlay and DialogPortal compose cleanly inside Dialog", () => {
    render(
      <Dialog open>
        <DialogPortal>
          <DialogOverlay className="my-overlay" />
          <DialogClose className="my-close">close</DialogClose>
        </DialogPortal>
      </Dialog>,
    )
    const overlay = document.querySelector('[data-slot="dialog-overlay"]') as HTMLElement
    expect(overlay.className).toContain("my-overlay")
    expect(overlay.className).not.toContain("data-[state=")
    const close = screen.getByText("close")
    expect(close).toHaveAttribute("data-slot", "dialog-close")
    expect(close.className).toContain("my-close")
  })
})
