// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { act, cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"

expect.extend(jestDomMatchers)

import { AntigravityAcpView } from "./antigravity-acp-view"
import {
  disposeAcpEventListener,
  useAntigravityAcpStore,
} from "@/stores/antigravity-acp-store"
import {
  clearPersistedAcpSlotSessions,
  loadPersistedAcpSlotSessions,
  savePersistedAcpSlotSession,
} from "@/stores/antigravity-acp-session-persistence"
import type { AcpEventPayload } from "@/lib/antigravity-acp-client"
import type { FileNode } from "@/types/wiki"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  isTauri: vi.fn(() => true),
  pickDirectory: vi.fn(async () => null as string | null),
  setActiveView: vi.fn(),
  setSelectedFile: vi.fn(),
  setActiveSettingsCategory: vi.fn(),
  setNovelConfig: vi.fn(),
  bumpDataVersion: vi.fn(),
  invalidateChapterCache: vi.fn(),
  writeDraft: vi.fn(),
  listChapterDrafts: vi.fn(async () => []),
  usePendingDraftCount: vi.fn(() => 0),
  storeState: {
    project: { path: "C:\\books\\demo", name: "Demo" } as { path: string; name: string } | null,
    fileTree: [] as FileNode[],
    selectedFile: "chapters/ch01.md" as string | null,
    fileContent: "Chapter 1 draft content should not leak on /compact",
    dataVersion: 0,
    llmConfig: undefined as Record<string, unknown> | undefined,
    novelConfig: undefined as Record<string, unknown> | undefined,
    embeddingConfig: undefined as Record<string, unknown> | undefined,
    providerConfigs: undefined as Record<string, unknown> | undefined,
    defaultLlmModel: "",
    aiChatModel: "",
  },
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }))
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }))
vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return { ...actual, isTauri: mocks.isTauri, pickDirectory: mocks.pickDirectory }
})
vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    invalidateChapterCache: mocks.invalidateChapterCache,
    writeDraft: mocks.writeDraft,
    listChapterDrafts: mocks.listChapterDrafts,
  }
})
vi.mock("@/components/layout/writing-workspace-widgets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/layout/writing-workspace-widgets")>()
  return {
    ...actual,
    usePendingDraftCount: mocks.usePendingDraftCount,
  }
})
vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  const stateProxy = () => ({
    ...mocks.storeState,
    setActiveView: mocks.setActiveView,
    setSelectedFile: mocks.setSelectedFile,
    setActiveSettingsCategory: mocks.setActiveSettingsCategory,
    setNovelConfig: mocks.setNovelConfig,
    bumpDataVersion: mocks.bumpDataVersion,
  })
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: ReturnType<typeof stateProxy>) => unknown) => selector(stateProxy()),
      { getState: stateProxy },
    ),
  }
})

const DISCONNECTED_STATUS = {
  connected: false,
  binaryPath: null,
  agentName: null,
  agentVersion: null,
  protocolVersion: null,
  authMethods: [],
  activeSessionId: null,
  cwd: null,
  configOptions: [],
  pendingPermissions: [],
  httpMcpEnabled: false,
  supportsLoadSession: true,
}

const CONNECTED_STATUS = {
  ...DISCONNECTED_STATUS,
  connected: true,
  binaryPath: "C:\\Users\\demo\\.gemini\\antigravity\\bin\\agy.exe",
  agentName: "Antigravity ACP Server",
  agentVersion: "1.5.14",
  protocolVersion: 1,
  cwd: "C:\\books\\demo",
}

describe("AntigravityAcpView ROI reinforcements (Items 1-3)", () => {
  let eventHandler: ((ev: { payload: AcpEventPayload }) => void) | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    clearPersistedAcpSlotSessions()
    disposeAcpEventListener()
    useAntigravityAcpStore.getState().reset()
    eventHandler = null
    mocks.listen.mockImplementation(async (_name, cb) => {
      eventHandler = cb as (ev: { payload: AcpEventPayload }) => void
      return () => {
        eventHandler = null
      }
    })
  })

  afterEach(() => {
    cleanup()
    clearPersistedAcpSlotSessions()
    disposeAcpEventListener()
    useAntigravityAcpStore.getState().reset()
  })

  it("Item 1: hydrates persisted slot session on cold start, shows resume entry + slot dot, auto-connects & loads session, and supports dismiss", async () => {
    savePersistedAcpSlotSession("C:\\books\\demo", {
      slot: "writer",
      sessionId: "sess-persisted-writer-42",
      cwd: "C:\\books\\demo",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
    })
    savePersistedAcpSlotSession("C:\\books\\demo", {
      slot: "reviewer",
      sessionId: "sess-persisted-rev-99",
      cwd: "C:\\books\\demo",
      attachLocalMcp: true,
      mcpProfile: "reviewer",
    })

    let connectedNow = false
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "antigravity_acp_status") {
        return connectedNow ? CONNECTED_STATUS : DISCONNECTED_STATUS
      }
      if (cmd === "mcp_server_status") {
        return { running: true, url: "http://127.0.0.1:41234/mcp", scope: "project", port: 41234 }
      }
      if (cmd === "antigravity_acp_connect") {
        connectedNow = true
        return CONNECTED_STATUS
      }
      if (cmd === "antigravity_acp_load_session") {
        return {
          sessionId: "sess-persisted-writer-42",
          cwd: "C:\\books\\demo",
          configOptions: [],
          attachedMcpServers: ["niko-buddy-local"],
          replayedEventCount: 3,
          mcpProfile: "writer-sub",
        }
      }
      return null
    })

    render(<AntigravityAcpView />)

    // Both header banner, onboarding resume button, and slot resumable dot appear on cold start
    await waitFor(() => {
      expect(screen.getByTestId("acp-resume-session-banner")).toBeInTheDocument()
      expect(screen.getByTestId("acp-onboarding-resume-btn")).toBeInTheDocument()
      expect(screen.getByTestId("acp-slot-resumable-writer")).toBeInTheDocument()
      expect(screen.getByTestId("acp-slot-resumable-reviewer")).toBeInTheDocument()
    })

    // Clicking onboarding resume auto-connects and calls antigravity_acp_load_session
    fireEvent.click(screen.getByTestId("acp-onboarding-resume-btn"))
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("antigravity_acp_connect", expect.anything())
      expect(mocks.invoke).toHaveBeenCalledWith(
        "antigravity_acp_load_session",
        expect.objectContaining({
          sessionId: "sess-persisted-writer-42",
          cwd: "C:\\books\\demo",
          attachLocalMcp: true,
        }),
      )
    })

    // Switching to reviewer slot and clicking dismiss clears its persisted pointer
    fireEvent.click(screen.getByTestId("acp-slot-tab-reviewer"))
    await waitFor(() => {
      expect(screen.getByTestId("acp-resume-dismiss-btn")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("acp-resume-dismiss-btn"))
    await waitFor(() => {
      expect(screen.queryByTestId("acp-resume-session-banner")).not.toBeInTheDocument()
    })
    expect(loadPersistedAcpSlotSessions("C:\\books\\demo").slots.reviewer).toBeUndefined()
  })

  it("Item 2: renders availableCommands chips, pre-fills composer on click, and sends one-click /compact without attaching document context", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "antigravity_acp_status") {
        return { ...CONNECTED_STATUS, activeSessionId: "sess-live-1" }
      }
      if (cmd === "mcp_server_status") {
        return { running: true, url: "http://127.0.0.1:41234/mcp", scope: "project", port: 41234 }
      }
      if (cmd === "antigravity_acp_prompt") {
        return { stopReason: "end_turn" }
      }
      return null
    })

    render(<AntigravityAcpView />)

    await waitFor(() => {
      expect(screen.getByTestId("acp-available-commands-bar")).toBeInTheDocument()
    })

    // Simulate ACP available_commands_update event
    await act(async () => {
      eventHandler?.({
        payload: {
          kind: "session_update",
          params: {
            sessionId: "sess-live-1",
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [
                { name: "compact", description: "Compact conversation history" },
                { name: "plan", description: "Switch to planning mode" },
                { name: "review", description: "Review draft" },
              ],
            },
          },
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId("acp-command-chip-plan")).toBeInTheDocument()
      expect(screen.getByTestId("acp-command-chip-review")).toBeInTheDocument()
      expect(screen.getByTestId("acp-one-click-compact-btn")).toHaveAttribute(
        "data-command-advertised",
        "true",
      )
    })

    // Clicking a non-compact command chip pre-fills "/plan " in composer without sending
    fireEvent.click(screen.getByTestId("acp-command-chip-plan"))
    expect(screen.getByTestId("acp-prompt-input")).toHaveValue("/plan ")
    expect(mocks.invoke).not.toHaveBeenCalledWith("antigravity_acp_prompt", expect.anything())

    // Enable attachCurrentDoc then click one-click /compact -> must NOT attach fileContent!
    const attachCheckbox = screen.getByTestId("acp-attach-context") as HTMLInputElement
    if (!attachCheckbox.checked) {
      fireEvent.click(attachCheckbox)
    }
    fireEvent.click(screen.getByTestId("acp-one-click-compact-btn"))

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        "antigravity_acp_prompt",
        expect.objectContaining({
          sessionId: "sess-live-1",
          text: "/compact",
          contextTitle: null,
          contextText: null,
        }),
      )
    })
  })

  it("Item 3: highlights high-risk .novel/status.json and formal manuscript writes in red with recommended reject button, while keeping safe draft permissions normal", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "antigravity_acp_status") {
        return { ...CONNECTED_STATUS, activeSessionId: "sess-perm-1" }
      }
      if (cmd === "mcp_server_status") {
        return { running: true, url: "http://127.0.0.1:41234/mcp", scope: "project", port: 41234 }
      }
      return null
    })

    render(<AntigravityAcpView />)

    await waitFor(() => {
      expect(screen.getByTestId("acp-connected-badge")).toBeInTheDocument()
      expect(eventHandler).not.toBeNull()
    })

    await act(async () => {
      // High-risk permission targeting both .novel/status.json and formal chapter
      eventHandler?.({
        payload: {
          kind: "permission_request",
          permission: {
            requestId: "req-danger",
            sessionId: "sess-perm-1",
            title: "Overwrite files",
            toolKind: "edit",
            locations: ["C:\\books\\demo\\.novel\\status.json", "C:\\books\\demo\\canon\\第3章.md"],
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        },
      })
      // Normal safe draft permission
      eventHandler?.({
        payload: {
          kind: "permission_request",
          permission: {
            requestId: "req-safe",
            sessionId: "sess-perm-1",
            title: "Write draft",
            toolKind: "mcp",
            locations: [".qm-drafts/draft-001.md"],
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId("acp-permission-req-danger")).toHaveAttribute("data-high-risk", "true")
      expect(screen.getByTestId("acp-perm-high-risk-banner-req-danger")).toBeInTheDocument()
      expect(screen.getByTestId("acp-perm-risk-status-json-req-danger")).toBeInTheDocument()
      expect(screen.getByTestId("acp-perm-risk-formal-body-req-danger")).toBeInTheDocument()
      expect(screen.getByTestId("acp-perm-risk-paths-req-danger")).toHaveTextContent(".novel\\status.json")
      expect(screen.getByTestId("acp-perm-opt-req-danger-reject_once")).toHaveAttribute(
        "data-recommended",
        "true",
      )

      expect(screen.getByTestId("acp-permission-req-safe")).toHaveAttribute("data-high-risk", "false")
      expect(screen.queryByTestId("acp-perm-high-risk-banner-req-safe")).not.toBeInTheDocument()
    })
  })
})
