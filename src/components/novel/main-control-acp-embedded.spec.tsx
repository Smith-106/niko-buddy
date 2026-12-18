// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { TFunction } from "i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import {
  MAIN_CONTROL_ENGINE_STORAGE_KEY,
  MainControlAcpEmbeddedPane,
  MainControlEngineSwitcher,
  loadMainControlEngineMode,
  saveMainControlEngineMode,
} from "./main-control-acp-embedded"

const mockEmbeddedProps = vi.fn()

vi.mock("./antigravity-acp-view", () => ({
  AntigravityAcpView: (props: { embedded?: boolean; onOpenDraftsTab?: () => void }) => {
    mockEmbeddedProps(props)
    return (
      <div data-testid="mock-embedded-acp-view" data-embedded={props.embedded ? "true" : "false"}>
        <button
          type="button"
          data-testid="mock-acp-open-drafts"
          onClick={() => props.onOpenDraftsTab?.()}
        >
          Open Drafts
        </button>
      </div>
    )
  },
}))

const t = ((key: string) => key) as unknown as TFunction

describe("main-control-acp-embedded", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    useAntigravityAcpStore.getState().reset()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("loads and persists engine mode with safe fallback on invalid value or storage error", () => {
    expect(loadMainControlEngineMode()).toBe("builtin")

    saveMainControlEngineMode("acp")
    expect(window.localStorage.getItem(MAIN_CONTROL_ENGINE_STORAGE_KEY)).toBe("acp")
    expect(loadMainControlEngineMode()).toBe("acp")

    window.localStorage.setItem(MAIN_CONTROL_ENGINE_STORAGE_KEY, "unexpected")
    expect(loadMainControlEngineMode()).toBe("builtin")

    saveMainControlEngineMode("builtin")
    expect(loadMainControlEngineMode()).toBe("builtin")

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage read denied")
    })
    expect(loadMainControlEngineMode()).toBe("builtin")

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage write denied")
    })
    expect(() => saveMainControlEngineMode("acp")).not.toThrow()
  })

  it("renders MainControlEngineSwitcher with live ACP connection dot and pending permission badge", () => {
    const onChange = vi.fn()
    useAntigravityAcpStore.setState((state) => ({
      ...state,
      status: {
        connected: true,
        binaryPath: "agy",
        agentName: "antigravity",
        agentVersion: "1.0.0",
        protocolVersion: 1,
        authMethods: [],
        activeSessionId: "sid-1",
        cwd: "C:/book",
        configOptions: [],
        pendingPermissions: [],
        httpMcpEnabled: true,
      },
      slots: {
        ...state.slots,
        writer: {
          ...state.slots.writer,
          pendingPermissions: [
            { requestId: "p1", sessionId: "sid-1", title: "write", options: [] },
          ],
        },
        reviewer: {
          ...state.slots.reviewer,
          pendingPermissions: [
            { requestId: "p2", sessionId: "sid-2", title: "read", options: [] },
          ],
        },
      },
    }))

    const { rerender } = render(
      <MainControlEngineSwitcher engineMode="builtin" onChange={onChange} t={t} />,
    )

    expect(screen.getByTestId("main-control-engine-builtin").getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByTestId("main-control-engine-acp").getAttribute("aria-pressed")).toBe("false")
    expect(screen.getByTestId("main-control-engine-acp-connected-dot")).toBeTruthy()
    expect(screen.getByTestId("main-control-engine-acp-perm-badge").textContent).toBe("2")

    fireEvent.click(screen.getByTestId("main-control-engine-acp"))
    expect(onChange).toHaveBeenCalledWith("acp")

    rerender(<MainControlEngineSwitcher engineMode="acp" onChange={onChange} t={t} />)
    expect(screen.getByTestId("main-control-engine-acp").getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(screen.getByTestId("main-control-engine-builtin"))
    expect(onChange).toHaveBeenCalledWith("builtin")
  })

  it("renders MainControlAcpEmbeddedPane, prefills goal into writer slot without auto-sending, and forwards callbacks", async () => {
    const onOpenDraftsTab = vi.fn()
    const onOpenStandaloneAcp = vi.fn()

    const { rerender } = render(
      <MainControlAcpEmbeddedPane
        goalText="  为第 12 章生成草稿  "
        onOpenDraftsTab={onOpenDraftsTab}
        onOpenStandaloneAcp={onOpenStandaloneAcp}
        t={t}
      />,
    )

    // Prefill button visible when goalText is non-empty
    fireEvent.click(screen.getByTestId("main-control-acp-prefill-goal"))
    expect(useAntigravityAcpStore.getState().slots.writer.composerText).toBe("为第 12 章生成草稿")

    // Standalone button forwards callback
    fireEvent.click(screen.getByTestId("main-control-acp-open-standalone"))
    expect(onOpenStandaloneAcp).toHaveBeenCalledTimes(1)

    // Lazy AntigravityAcpView resolves with embedded=true and onOpenDraftsTab wired
    const embedded = await screen.findByTestId("mock-embedded-acp-view")
    expect(embedded.getAttribute("data-embedded")).toBe("true")
    fireEvent.click(screen.getByTestId("mock-acp-open-drafts"))
    expect(onOpenDraftsTab).toHaveBeenCalledTimes(1)

    // Empty goalText hides prefill button
    rerender(
      <MainControlAcpEmbeddedPane
        goalText="   "
        onOpenDraftsTab={onOpenDraftsTab}
        onOpenStandaloneAcp={onOpenStandaloneAcp}
        t={t}
      />,
    )
    expect(screen.queryByTestId("main-control-acp-prefill-goal")).toBeNull()
  })
})
