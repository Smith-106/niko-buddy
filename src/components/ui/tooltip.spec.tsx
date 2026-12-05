// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// Spec for src/components/ui/tooltip.tsx using real @base-ui/react/tooltip primitives.

import { afterEach, describe, expect, it } from "vitest"
import { cleanup } from "@testing-library/react"
import { render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip"

setupDomGlobals()

afterEach(() => {
  cleanup()
})

describe("Tooltip primitives (real Base UI)", () => {
  it("renders open TooltipContent with real data-open attribute and no Radix data-[state= classes", () => {
    render(
      <TooltipProvider delay={150}>
        <Tooltip open>
          <TooltipTrigger>Hover</TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={8} align="end" alignOffset={2} className="extra">
            the-tip
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    )

    const trigger = screen.getByText("Hover")
    expect(trigger).toHaveAttribute("data-slot", "tooltip-trigger")

    const popup = document.querySelector('[data-slot="tooltip-content"]') as HTMLElement
    expect(popup).not.toBeNull()
    expect(popup).toHaveAttribute("data-open")
    expect(popup).toHaveAttribute("data-side", "bottom")
    expect(popup).toHaveAttribute("data-align", "end")
    expect(popup).toHaveTextContent("the-tip")
    expect(popup.className).toContain("extra")
    expect(popup.className).toContain("data-open:animate-in")
    expect(popup.className).toContain("data-closed:animate-out")
    expect(popup.className).not.toContain("data-[state=")
    expect(popup.querySelector("svg") ?? popup.lastElementChild).not.toBeNull()
  })

  it("defaults TooltipProvider delay and TooltipContent side/align props", () => {
    render(
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger>Target</TooltipTrigger>
          <TooltipContent>default-tip</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    )

    const popup = document.querySelector('[data-slot="tooltip-content"]') as HTMLElement
    expect(popup).not.toBeNull()
    expect(popup).toHaveAttribute("data-side", "top")
    expect(popup).toHaveAttribute("data-align", "center")
    expect(popup).toHaveTextContent("default-tip")
  })
})
