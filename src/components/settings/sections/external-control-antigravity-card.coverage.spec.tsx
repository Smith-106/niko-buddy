// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ExternalControlAntigravityCard } from "./external-control-antigravity-card"

describe("ExternalControlAntigravityCard Scheme B hardening snippet copy coverage", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("copies allowlist and hook snippets, resets copied state on timer, and handles clipboard errors", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    render(
      <ExternalControlAntigravityCard
        hasProject={true}
        projectPath="C:/book"
        hasStatus={true}
        running={true}
        copiedAntigravity={false}
        antigravityProfile="writer-sub"
        antigravityDualProfile={true}
        antigravityMcpSnippet="{}"
        antigravityCopyWarning={null}
        writeConfigBusy={false}
        writeConfigResult={null}
        writeConfigError={null}
        writerPluginStatus={null}
        includeClaudeMd={false}
        pluginSyncBusy={false}
        pluginGlobalBusy={false}
        pluginFeedback={null}
        pluginError={null}
        onSelectProfile={vi.fn()}
        onSelectDualProfile={vi.fn()}
        onWriteAntigravityConfig={vi.fn()}
        onCopyAntigravityConfig={vi.fn()}
        onOpenAntigravityAcp={vi.fn()}
        onIncludeClaudeMdChange={vi.fn()}
        onSyncProjectWriterPlugin={vi.fn()}
        onInstallGlobalWriterPlugin={vi.fn()}
      />,
    )

    const allowBtn = screen.getByTestId("external-control-copy-scheme-b-allowlist")
    const hookBtn = screen.getByTestId("external-control-copy-scheme-b-hook")

    await act(async () => {
      fireEvent.click(allowBtn)
      await Promise.resolve()
    })
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("niko-buddy-reviewer"))

    // Clicking hook before allowlist timer expires covers prev === kind false branch too
    await act(async () => {
      fireEvent.click(hookBtn)
      await Promise.resolve()
    })
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("PreToolUse"))

    await act(async () => {
      vi.advanceTimersByTime(1900)
    })

    // Clipboard reject branch
    writeText.mockRejectedValueOnce(new Error("clipboard blocked"))
    await act(async () => {
      fireEvent.click(allowBtn)
      await Promise.resolve()
    })
    expect(writeText).toHaveBeenCalledTimes(3)
  })
})
