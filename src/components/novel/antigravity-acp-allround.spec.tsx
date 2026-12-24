// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/** @vitest-environment jsdom */
import { createRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
  pickDirectory: vi.fn<() => Promise<string | null>>(async () => null),
  listChapterDrafts: vi.fn<
    (projectPath: string) => Promise<Array<{ chapterName: string; content: string; status: string; createdAt?: number }>>
  >(async () => []),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
  pickDirectory: () => mocks.pickDirectory(),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: (projectPath: string) => mocks.listChapterDrafts(projectPath),
  }
})

import {
  AcpFileMentionPalette,
  AcpSlashCommandPalette,
} from "./antigravity-acp-composer-palettes"
import {
  computeContextWindowFill,
  detectActiveComposerTrigger,
  extractAllWorkspaceFilesFromTree,
  filterSlashCommands,
  filterWorkspaceFiles,
  readImageFileAsAttachment,
  replaceComposerTriggerSlice,
} from "./antigravity-acp-context-helpers"
import {
  AcpComposerAttachmentsBar,
  useAcpComposerAttachments,
} from "./antigravity-acp-composer-attachments"
import { AcpToolCallChip } from "./antigravity-acp-tool-chip"
import { AcpNativeEcosystemCard } from "./antigravity-acp-native-ecosystem-card"
import {
  buildPromptUserAttachments,
  readAttachedFilesAsContexts,
  resolvePromptContextSnippet,
  runForkSessionAction,
  runListRemoteSessionsAction,
  runSetModeAction,
} from "./antigravity-acp-allround-actions"
import {
  useAcpKeyboardShortcuts,
  useAntigravityAcpAllround,
} from "./use-antigravity-acp-allround"
import {
  runConfigChangeAction,
  runConnectAcpAction,
  runConnectAndStartAction,
  runLoadHistorySessionAction,
  runRebuildSessionWithMcpAction,
  runResumeSessionAction,
  runSendAcpPromptAction,
} from "./antigravity-acp-action-helpers"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import type { AcpConfigOption } from "@/lib/antigravity-acp-client"
import { AntigravityAcpCommandsBar } from "./antigravity-acp-commands-bar"
import {
  AcpDisconnectedOnboardingCard,
  AcpPromptComposer,
  AcpSessionHeaderBanners,
  AcpTranscriptMessageItem,
} from "./antigravity-acp-transcript-sections"
import { AntigravityAcpContextSidebar } from "./antigravity-acp-context-sidebar"
import { AcpCapabilitiesStrip } from "./antigravity-acp-view-sections"

const t = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

beforeEach(() => {
  mocks.invoke.mockReset()
  mocks.isTauri.mockReturnValue(true)
  mocks.pickDirectory.mockReset()
  mocks.pickDirectory.mockResolvedValue(null)
  mocks.listChapterDrafts.mockReset()
  mocks.listChapterDrafts.mockResolvedValue([])
})

afterEach(() => {
  cleanup()
})

describe("ACP composer palettes & attachments helpers", () => {
  it("detects /slash and @mention triggers and replaces ranges cleanly", () => {
    const slash = detectActiveComposerTrigger("/com", 4)
    expect(slash).toEqual({ kind: "slash", query: "com", start: 0, end: 4 })
    expect(replaceComposerTriggerSlice("/com now", slash!, "/compact")).toBe("/compact now")

    const mention = detectActiveComposerTrigger("check @out", 10)
    expect(mention).toEqual({ kind: "mention", query: "out", start: 6, end: 10 })
    expect(replaceComposerTriggerSlice("check @out", mention!, "@outline.md ")).toBe(
      "check @outline.md ",
    )

    expect(detectActiveComposerTrigger("http://example.com/a", 20)).toBeNull()
    expect(detectActiveComposerTrigger("/path/nested", 12)).toBeNull()
    expect(detectActiveComposerTrigger("plain text", 10)).toBeNull()
  })

  it("filters slash commands and workspace files with prefix priority", () => {
    const cmds = filterSlashCommands(
      [
        { name: "/review", description: "Audit prose" },
        { name: "compact", description: "Shrink window" },
        { name: "plan", description: "Create review plan" },
        { name: "review", description: "Duplicate" },
      ],
      "rev",
    )
    expect(cmds.map((c) => c.name)).toEqual(["review", "plan"])

    const files = filterWorkspaceFiles(
      [
        { path: "/p/src/outline.md", name: "outline.md", relativePath: "src/outline.md" },
        { path: "/p/docs/out-notes.md", name: "out-notes.md", relativePath: "docs/out-notes.md" },
        { path: "/p/other.md", name: "other.md", relativePath: "other.md" },
      ],
      "out",
    )
    expect(files.map((f) => f.name)).toEqual(["outline.md", "out-notes.md"])
  })

  it("validates image files in readImageFileAsAttachment", async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71])
    const good = new File([pngBytes], "shot.png", { type: "image/png" })
    const encoded = await readImageFileAsAttachment(good)
    expect(encoded.mimeType).toBe("image/png")
    expect(encoded.name).toBe("shot.png")
    expect(encoded.dataBase64.length).toBeGreaterThan(0)

    const badMime = new File(["<svg/>"], "x.svg", { type: "image/svg+xml" })
    await expect(readImageFileAsAttachment(badMime)).rejects.toThrow("Unsupported image MIME")

    const empty = new File([], "empty.png", { type: "image/png" })
    await expect(readImageFileAsAttachment(empty)).rejects.toThrow("empty")
  })

  it("renders slash & mention palettes and attachments bar callbacks", () => {
    const onSelectCmd = vi.fn()
    render(
      <AcpSlashCommandPalette
        commands={[{ name: "plan", description: "Plan work" }]}
        selectedIndex={0}
        onSelect={onSelectCmd}
        t={t}
      />,
    )
    fireEvent.mouseDown(screen.getByTestId("acp-slash-item-plan"))
    expect(onSelectCmd).toHaveBeenCalledWith("plan")

    const onSelectFile = vi.fn()
    render(
      <AcpFileMentionPalette
        files={[{ path: "/p/a.ts", name: "a.ts", relativePath: "src/a.ts" }]}
        selectedIndex={0}
        onSelect={onSelectFile}
        t={t}
      />,
    )
    fireEvent.mouseDown(screen.getByTestId("acp-mention-item-0"))
    expect(onSelectFile).toHaveBeenCalledWith({
      path: "/p/a.ts",
      name: "a.ts",
      relativePath: "src/a.ts",
    })

    const onRemoveImage = vi.fn()
    const onRemoveFile = vi.fn()
    const onInsertMention = vi.fn()
    render(
      <AcpComposerAttachmentsBar
        images={[{ mimeType: "image/png", dataBase64: "iVBORw==", name: "fig.png" }]}
        files={[{ path: "/p/a.ts", name: "a.ts", relativePath: "src/a.ts" }]}
        supportsImagePrompt
        hasWorkspaceFiles
        disabled={false}
        onAddImageFiles={vi.fn()}
        onRemoveImage={onRemoveImage}
        onRemoveFile={onRemoveFile}
        onInsertMentionTrigger={onInsertMention}
        t={t}
      />,
    )
    fireEvent.click(screen.getByTestId("acp-remove-image-0"))
    fireEvent.click(screen.getByTestId("acp-remove-file-0"))
    fireEvent.click(screen.getByTestId("acp-insert-mention-btn"))
    expect(onRemoveImage).toHaveBeenCalledWith(0)
    expect(onRemoveFile).toHaveBeenCalledWith("/p/a.ts")
    expect(onInsertMention).toHaveBeenCalledTimes(1)
  })
})

describe("ACP all-round UI components & actions", () => {
  it("renders tool call chip with diff block and status icons", () => {
    render(
      <AcpToolCallChip
        tool={{
          id: "t-edit",
          title: "edit_file",
          status: "completed",
          kind: "edit",
          diff: { path: "src/foo.ts", oldText: "oldLine", newText: "newLine" },
        }}
        t={t}
      />,
    )
    expect(screen.getByTestId("acp-tool-detail-t-edit")).toBeTruthy()
    const diffEl = screen.getByTestId("acp-tool-diff-t-edit")
    expect(diffEl.textContent).toContain("src/foo.ts")
    expect(diffEl.textContent).toContain("- oldLine")
    expect(diffEl.textContent).toContain("+ newLine")
  })

  it("renders native ecosystem card and wires extra dirs, agent, and sandbox controls", () => {
    const onRefresh = vi.fn()
    const onAddDir = vi.fn()
    const onRemoveDir = vi.fn()
    const onAgent = vi.fn()
    const onSandbox = vi.fn()
    render(
      <AcpNativeEcosystemCard
        ecosystemInfo={{
          available: true,
          cliVersion: "1.6.0",
          mcpServers: [{ name: "weknora", transport: "stdio", enabled: true }],
          plugins: [{ name: "agy-fast", enabled: true, version: "2.1.0", summary: "5 tools" }],
          agents: ["architect-pro"],
        }}
        ecosystemLoading={false}
        onRefreshEcosystem={onRefresh}
        additionalDirs={["/extra/repo"]}
        onAddExtraDir={onAddDir}
        onRemoveExtraDir={onRemoveDir}
        selectedAgent=""
        onSelectedAgentChange={onAgent}
        sandboxMode={false}
        onSandboxModeChange={onSandbox}
        connected={false}
        busy={false}
        prompting={false}
        t={t}
      />,
    )
    expect(screen.getByTestId("acp-native-ecosystem-card").textContent).toContain("weknora")
    fireEvent.click(screen.getByTestId("acp-ecosystem-agent-architect-pro"))
    expect(onAgent).toHaveBeenCalledWith("architect-pro")
    fireEvent.click(screen.getByTestId("acp-add-extra-dir-btn"))
    expect(onAddDir).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("acp-remove-extra-dir-0"))
    expect(onRemoveDir).toHaveBeenCalledWith("/extra/repo")
    fireEvent.click(screen.getByTestId("acp-sandbox-toggle"))
    expect(onSandbox).toHaveBeenCalledWith(true)
    fireEvent.click(screen.getByTestId("acp-ecosystem-refresh-btn"))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it("collapses > 6 commands in commands bar and displays live context window fill", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ name: `cmd${i + 1}`, description: `desc ${i + 1}` }))
    render(
      <AntigravityAcpCommandsBar
        activeSessionId="s-1"
        availableCommands={many}
        contextWindowUsed={160_000}
        contextWindowSize={200_000}
        disabled={false}
        onCompact={vi.fn()}
        onSelectCommand={vi.fn()}
        t={t}
      />,
    )
    expect(screen.getByTestId("acp-context-fill-meter").getAttribute("data-fill-level")).toBe("warn")
    expect(screen.queryByTestId("acp-command-chip-cmd9")).toBeNull()
    fireEvent.click(screen.getByTestId("acp-commands-expand-btn"))
    expect(screen.getByTestId("acp-command-chip-cmd9")).toBeTruthy()
  })

  it("renders Fork button, Reviewer-locked Mode select, Onboarding Pick Folder, and Attachment pills", () => {
    const onFork = vi.fn()
    const onSetMode = vi.fn()
    render(
      <AcpSessionHeaderBanners
        activeSessionId="s-1"
        activeSlot="reviewer"
        authMethods={[]}
        authRequired={false}
        busy={false}
        configOptions={[]}
        connected
        currentMode="plan"
        error={null}
        handleAuthenticate={vi.fn(async () => {})}
        handleConfigChange={vi.fn(async () => {})}
        handleResumeSession={vi.fn(async () => {})}
        onForkSession={onFork}
        onSetMode={onSetMode}
        prompting={false}
        resumableCwd={null}
        resumableSessionId={null}
        status={{
          connected: true,
          binaryPath: null,
          agentName: "Antigravity",
          agentVersion: "1.6.1",
          protocolVersion: 1,
          authMethods: [],
          activeSessionId: "s-1",
          cwd: "/repo",
          configOptions: [],
          pendingPermissions: [],
          httpMcpEnabled: true,
          attachedLocalMcp: true,
          inFlightPrompt: false,
          supportsForkSession: true,
        }}
        t={t}
        workspacePath="/repo"
      />,
    )
    const modeSelect = screen.getByTestId("acp-mode-select") as HTMLSelectElement
    const autoOpt = Array.from(modeSelect.options).find((o) => o.value === "auto")
    expect(autoOpt?.disabled).toBe(true)
    fireEvent.change(modeSelect, { target: { value: "default" } })
    expect(onSetMode).toHaveBeenCalledWith("default")
    fireEvent.click(screen.getByTestId("acp-fork-session-btn"))
    expect(onFork).toHaveBeenCalledTimes(1)

    const onPickWorkspace = vi.fn()
    render(
      <AcpDisconnectedOnboardingCard
        busy={false}
        canConnect
        onConnectAndStart={vi.fn()}
        onPickWorkspace={onPickWorkspace}
        onToggleOpsExpanded={vi.fn()}
        prompting={false}
        t={t}
        workspacePath=""
      />,
    )
    fireEvent.click(screen.getByTestId("acp-onboarding-pick-workspace-btn"))
    expect(onPickWorkspace).toHaveBeenCalledTimes(1)

    render(
      <AcpTranscriptMessageItem
        item={{
          id: "u-1",
          role: "user",
          text: "Check these",
          attachments: { imageNames: ["cap.png"], fileNames: ["notes.md"] },
        }}
        hasProjectPath={false}
        isStreamingMessage={false}
        snapshotCandidate={null}
        savedDraftChapter={undefined}
        openMessageSnapshotPreview={vi.fn()}
        handleSaveMessageAsDraft={vi.fn(async () => {})}
        handleCopyMessage={vi.fn(async () => {})}
        t={t}
      />,
    )
    const pills = screen.getByTestId("acp-msg-attachments-u-1")
    expect(pills.textContent).toContain("cap.png")
    expect(pills.textContent).toContain("@notes.md")
  })

  it("supports keyboard navigation in composer slash palette and image-only sends", async () => {
    const handleSend = vi.fn(async () => {})
    const setComposerText = vi.fn()
    const inputRef = createRef<HTMLTextAreaElement>()
    const { rerender } = render(
      <AcpPromptComposer
        activeProfile="writer-sub"
        activeSessionId="s-1"
        attachContext={false}
        attachedSnippet={null}
        availableCommands={[
          { name: "plan", description: "Plan" },
          { name: "review", description: "Review" },
        ]}
        chapterContext={{
          currentChapter: 1,
          currentChapterPath: null,
          latestChapter: 1,
          nextChapter: 2,
          chapterCount: 1,
        }}
        composerText="/"
        fileContent=""
        handleCancel={vi.fn(async () => {})}
        handleSelectQuickActionPrompt={vi.fn()}
        handleSend={handleSend}
        pendingDraftCount={0}
        promptInputRef={inputRef}
        prompting={false}
        selectedFile={null}
        selectedFileDisplayName=""
        setAttachContext={vi.fn()}
        setComposerText={setComposerText}
        supportsImagePrompt
        workspaceFiles={[{ path: "/p/a.ts", name: "a.ts", relativePath: "src/a.ts" }]}
        t={t}
      />,
    )
    const input = screen.getByTestId("acp-prompt-input") as HTMLTextAreaElement
    input.setSelectionRange(1, 1)
    fireEvent.click(input)
    await waitFor(() => expect(screen.getByTestId("acp-slash-palette")).toBeTruthy())
    fireEvent.keyDown(input, { key: "ArrowDown" })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(setComposerText).toHaveBeenCalledWith("/review ")

    rerender(
      <AcpPromptComposer
        activeProfile="writer-sub"
        activeSessionId="s-1"
        attachContext={false}
        attachedSnippet={null}
        availableCommands={[]}
        chapterContext={{
          currentChapter: 1,
          currentChapterPath: null,
          latestChapter: 1,
          nextChapter: 2,
          chapterCount: 1,
        }}
        composerText=""
        fileContent=""
        handleCancel={vi.fn(async () => {})}
        handleSelectQuickActionPrompt={vi.fn()}
        handleSend={handleSend}
        pendingDraftCount={0}
        promptInputRef={inputRef}
        prompting={false}
        selectedFile={null}
        selectedFileDisplayName=""
        setAttachContext={vi.fn()}
        setComposerText={setComposerText}
        supportsImagePrompt
        workspaceFiles={[]}
        t={t}
      />,
    )
    const fileInput = screen.getByTestId("acp-attach-image-input") as HTMLInputElement
    const png = new File([new Uint8Array([1, 2, 3])], "clip.png", { type: "image/png" })
    fireEvent.change(fileInput, { target: { files: [png] } })
    await waitFor(() => expect(screen.getByTestId("acp-attached-image-chip-0")).toBeTruthy())
    const sendBtn = screen.getByTestId("acp-send-btn") as HTMLButtonElement
    expect(sendBtn.disabled).toBe(false)
    fireEvent.click(sendBtn)
    expect(handleSend).toHaveBeenCalledWith(
      "",
      expect.objectContaining({
        images: [expect.objectContaining({ mimeType: "image/png", name: "clip.png" })],
      }),
    )
  })

  it("renders remote sessions in context sidebar without a novel project & all-round capability pills", () => {
    const onLoad = vi.fn()
    const onRefresh = vi.fn()
    render(
      <AntigravityAcpContextSidebar
        open
        onClose={vi.fn()}
        projectPath=""
        workspacePath="/general/repo"
        fileTree={[]}
        selectedFile={null}
        activeSlot="writer"
        activeSessionId={null}
        sessionHistory={[]}
        connected
        supportsListSessions
        supportsLoadSession
        remoteSessions={[
          { sessionId: "remote-1234", cwd: "/general/repo", title: "Bug hunt", updatedAt: "now" },
        ]}
        onRefreshRemoteSessions={onRefresh}
        busy={false}
        prompting={false}
        onSelectChapterFile={vi.fn()}
        onOpenDraftDrawer={vi.fn()}
        onPrefillPrompt={vi.fn()}
        onLoadHistorySession={onLoad}
      />,
    )
    expect(screen.queryByTestId("acp-context-sidebar-drafts")).toBeNull()
    expect(screen.getByTestId("acp-context-sidebar-remote-sessions").textContent).toContain("Bug hunt")
    fireEvent.click(screen.getByTestId("acp-remote-session-load-remote-1234"))
    expect(onLoad).toHaveBeenCalledWith("remote-1234", "/general/repo")
    fireEvent.click(screen.getByTestId("acp-remote-sessions-refresh"))
    expect(onRefresh).toHaveBeenCalledTimes(1)

    render(
      <AcpCapabilitiesStrip
        t={t}
        projectHasPath={false}
        enableHttpMcp
        mcpRunning
        externalSelectedCount={1}
        externalTotalCount={2}
        offlineMode={false}
        webSearchProviderLabel="Tavily"
        nativeMcpCount={3}
        nativePluginCount={2}
        availableCommandsCount={11}
        supportsImagePrompt
        additionalDirsCount={2}
        onToggleOpsExpanded={vi.fn()}
        onOpenMcpSettings={vi.fn()}
        onOpenWebSearchSettings={vi.fn()}
      />,
    )
    expect(screen.getByTestId("acp-cap-native-eco")).toBeTruthy()
    expect(screen.getByTestId("acp-cap-skills")).toBeTruthy()
    expect(screen.getByTestId("acp-cap-vision")).toBeTruthy()
    expect(screen.getByTestId("acp-cap-extra-dirs")).toBeTruthy()
  })

  it("runs all-round action runners: readAttachedFilesAsContexts, fork, setMode, listRemoteSessions", async () => {
    mocks.invoke.mockResolvedValueOnce("file body text")
    const ctxs = await readAttachedFilesAsContexts([
      { path: "/repo/a.md", name: "a.md", relativePath: "docs/a.md" },
    ])
    expect(ctxs).toEqual([{ title: "docs/a.md", text: "file body text" }])

    const setError = vi.fn()
    const handleAcpEvent = vi.fn()
    const setConfigOptions = vi.fn()
    const blocked = await runSetModeAction({
      activeSessionId: "s-1",
      activeSlot: "reviewer",
      statusActiveSlot: "reviewer",
      modeId: "accept-edits",
      prompting: false,
      handleAcpEvent,
      setConfigOptions,
      setError,
      t,
    })
    expect(blocked).toBe(false)
    expect(setError).toHaveBeenCalled()

    mocks.invoke.mockResolvedValueOnce({ ok: true })
    const allowed = await runSetModeAction({
      activeSessionId: "s-1",
      activeSlot: "reviewer",
      statusActiveSlot: "reviewer",
      modeId: "plan",
      prompting: false,
      handleAcpEvent,
      setConfigOptions,
      setError,
      t,
    })
    expect(allowed).toBe(true)
    expect(handleAcpEvent).toHaveBeenCalled()

    const applySessionCreated = vi.fn()
    mocks.invoke.mockResolvedValueOnce({
      sessionId: "s-forked",
      cwd: "/repo",
      attachedLocalMcp: true,
      configOptions: [],
      raw: {},
    })
    const forked = await runForkSessionAction({
      activeSessionId: "s-1",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      workspacePath: "/repo",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      busy: false,
      prompting: false,
      mountedRef: { current: true },
      applySessionCreated,
      setAuthRequired: vi.fn(),
      setBusy: vi.fn(),
      setError,
      t,
    })
    expect(forked?.sessionId).toBe("s-forked")
    expect(applySessionCreated).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s-forked" }),
      expect.any(String),
      "writer",
      { preserveTranscript: true },
    )

    mocks.invoke.mockResolvedValueOnce([{ sessionId: "r-1", cwd: "/repo" }])
    const listed = await runListRemoteSessionsAction("/repo")
    expect(listed).toHaveLength(1)
  })

  it("covers useAcpComposerAttachments paste, drop, cap limits, error handling, and bar edge cases", async () => {
    const onAttachmentError = vi.fn()
    const { result: disabledHook } = renderHook(() =>
      useAcpComposerAttachments({ supportsImagePrompt: false, onAttachmentError }),
    )
    const png1 = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" })
    await act(async () => {
      await disabledHook.current.handleAddImageFiles([png1])
    })
    expect(disabledHook.current.pendingImages).toHaveLength(0)

    const { result } = renderHook(() =>
      useAcpComposerAttachments({ supportsImagePrompt: true, onAttachmentError }),
    )
    const badFile = new File(["x"], "bad.svg", { type: "image/svg+xml" })
    const fivePngs = Array.from(
      { length: 5 },
      (_, i) => new File([new Uint8Array([i + 1])], `img-${i}.png`, { type: "image/png" }),
    )
    await act(async () => {
      await result.current.handleAddImageFiles([badFile, ...fivePngs])
    })
    expect(onAttachmentError).toHaveBeenCalledTimes(1)
    expect(result.current.pendingImages).toHaveLength(4)

    // Remove one, then test paste (empty, non-image, valid image)
    act(() => result.current.handleRemoveImage(0))
    expect(result.current.pendingImages).toHaveLength(3)

    const emptyPastePrevent = vi.fn()
    act(() => {
      result.current.handlePaste({
        clipboardData: { items: [] },
        preventDefault: emptyPastePrevent,
      } as unknown as React.ClipboardEvent<HTMLTextAreaElement>)
      result.current.handlePaste({
        clipboardData: { items: [{ type: "text/plain", getAsFile: () => null }] },
        preventDefault: emptyPastePrevent,
      } as unknown as React.ClipboardEvent<HTMLTextAreaElement>)
    })
    expect(emptyPastePrevent).not.toHaveBeenCalled()

    const imgPastePrevent = vi.fn()
    await act(async () => {
      result.current.handlePaste({
        clipboardData: {
          items: [
            { type: "image/png", getAsFile: () => null },
            { type: "image/png", getAsFile: () => png1 },
          ],
        },
        preventDefault: imgPastePrevent,
      } as unknown as React.ClipboardEvent<HTMLTextAreaElement>)
    })
    expect(imgPastePrevent).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(result.current.pendingImages).toHaveLength(4))

    // Clear images and test drop (empty, non-image, valid image)
    act(() => result.current.clearAttachments())
    const noDropPrevent = vi.fn()
    act(() => {
      result.current.handleDrop({
        dataTransfer: { files: [] },
        preventDefault: noDropPrevent,
      } as unknown as React.DragEvent<HTMLDivElement>)
      result.current.handleDrop({
        dataTransfer: { files: [new File(["hi"], "a.txt", { type: "text/plain" })] },
        preventDefault: noDropPrevent,
      } as unknown as React.DragEvent<HTMLDivElement>)
    })
    expect(noDropPrevent).not.toHaveBeenCalled()

    const dropPrevent = vi.fn()
    await act(async () => {
      result.current.handleDrop({
        dataTransfer: { files: [png1] },
        preventDefault: dropPrevent,
      } as unknown as React.DragEvent<HTMLDivElement>)
    })
    expect(dropPrevent).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(result.current.pendingImages).toHaveLength(1))

    // Multi-file attach dedup, max 8 cap, remove, and clear
    act(() => {
      for (let i = 0; i < 10; i++) {
        result.current.addAttachedFile({ path: `/p/f${i}.ts`, name: `f${i}.ts` })
      }
      result.current.addAttachedFile({ path: "/p/f0.ts", name: "f0.ts" })
    })
    expect(result.current.pendingFiles).toHaveLength(8)
    act(() => result.current.handleRemoveFile("/p/f0.ts"))
    expect(result.current.pendingFiles).toHaveLength(7)
    act(() => result.current.clearAttachments())
    expect(result.current.pendingFiles).toHaveLength(0)

    // Bar edge cases: supportsImagePrompt=false hides attach button, empty file change, fallback labels
    const onAdd = vi.fn()
    const { rerender } = render(
      <AcpComposerAttachmentsBar
        images={[{ mimeType: "image/png", dataBase64: "AA==" }]}
        files={[{ path: "/p/bare.md", name: "bare.md" }]}
        supportsImagePrompt={false}
        hasWorkspaceFiles={false}
        disabled={false}
        onAddImageFiles={onAdd}
        onRemoveImage={vi.fn()}
        onRemoveFile={vi.fn()}
        t={t}
      />,
    )
    expect(screen.queryByTestId("acp-attach-image-btn")).toBeNull()
    expect(screen.getByTestId("acp-attached-image-chip-0").textContent).toContain("image-1")
    fireEvent.change(screen.getByTestId("acp-attach-image-input"), { target: { files: [] } })
    expect(onAdd).not.toHaveBeenCalled()

    rerender(
      <AcpComposerAttachmentsBar
        images={[]}
        files={[]}
        supportsImagePrompt
        hasWorkspaceFiles={false}
        disabled={false}
        onAddImageFiles={onAdd}
        onRemoveImage={vi.fn()}
        onRemoveFile={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(screen.getByTestId("acp-attach-image-btn"))
  })

  it("covers useAntigravityAcpAllround hook lifecycle, lazy loading, rehydration, dir picker, and shortcuts", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const applySessionCreated = vi.fn()
    const handleAcpEvent = vi.fn()
    const setAuthRequired = vi.fn()
    const setBusy = vi.fn()
    const setConfigOptions = vi.fn()
    const setError = vi.fn()
    const mountedRef = { current: true }

    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "antigravity_acp_ecosystem_info") {
        return {
          available: true,
          cliVersion: "1.6.2",
          mcpServers: [{ name: "kb", transport: "http", enabled: true }],
          plugins: [{ name: "fast", enabled: true }],
          agents: ["pro"],
        }
      }
      if (cmd === "antigravity_acp_list_sessions") {
        return [{ sessionId: "rem-1", cwd: "/repo", title: "Session 1" }]
      }
      if (cmd === "antigravity_acp_fork_session") {
        return { sessionId: "fork-9", cwd: "/repo", attachedLocalMcp: true, configOptions: [], raw: {} }
      }
      if (cmd === "antigravity_acp_set_mode") {
        return { ok: true }
      }
      return undefined
    })

    const baseProps = {
      activeSessionId: "s-1",
      activeSlot: "writer" as const,
      allowWriterFullLegacy: false,
      busy: false,
      connected: true,
      contextSidebarOpen: false,
      enableHttpMcp: true,
      extraMcpServers: [],
      mcpProfile: "writer-sub" as const,
      mountedRef,
      opsExpanded: false,
      prompting: false,
      status: {
        connected: true,
        binaryPath: null,
        agentName: "agy",
        agentVersion: "1.6.2",
        protocolVersion: 1,
        authMethods: [],
        activeSessionId: "s-1",
        activeSlot: "writer" as const,
        cwd: "/repo",
        configOptions: [],
        pendingPermissions: [],
        httpMcpEnabled: true,
        attachedLocalMcp: true,
        inFlightPrompt: false,
        supportsListSessions: true,
        additionalDirs: ["/hydrated"],
        selectedAgent: "writer-pro",
        sandbox: true,
      },
      workspacePath: "/repo",
      applySessionCreated,
      handleAcpEvent,
      setAuthRequired,
      setBusy,
      setConfigOptions,
      setError,
      t,
    }

    const { result, rerender } = renderHook(
      (p: typeof baseProps) => useAntigravityAcpAllround(p),
      { initialProps: baseProps },
    )
    // Re-hydrated from status; ecosystemInfo NOT fetched before opsExpanded
    expect(result.current.additionalDirs).toEqual(["/hydrated"])
    expect(result.current.selectedAgent).toBe("writer-pro")
    expect(result.current.sandboxMode).toBe(true)
    expect(mocks.invoke).not.toHaveBeenCalledWith("antigravity_acp_ecosystem_info", expect.anything())

    // Opening opsExpanded lazily loads ecosystem info; opening contextSidebarOpen lazily loads remote sessions
    rerender({ ...baseProps, opsExpanded: true, contextSidebarOpen: true })
    await waitFor(() => expect(result.current.ecosystemInfo?.available).toBe(true))
    await waitFor(() => expect(result.current.remoteSessions).toHaveLength(1))

    // Add & remove extra dirs (valid, duplicate, empty, error)
    mocks.pickDirectory.mockResolvedValueOnce("/extra-1")
    await act(async () => {
      await result.current.handleAddExtraDir()
    })
    expect(result.current.additionalDirs).toEqual(["/hydrated", "/extra-1"])
    mocks.pickDirectory.mockResolvedValueOnce("/extra-1")
    await act(async () => {
      await result.current.handleAddExtraDir()
    })
    expect(result.current.additionalDirs).toHaveLength(2)
    mocks.pickDirectory.mockRejectedValueOnce(new Error("picker denied"))
    await act(async () => {
      await result.current.handleAddExtraDir()
    })
    expect(setError).toHaveBeenCalledWith("picker denied")
    act(() => result.current.handleRemoveExtraDir("/extra-1"))
    expect(result.current.additionalDirs).toEqual(["/hydrated"])

    // Fork & SetMode delegates
    await act(async () => {
      await result.current.handleForkSession()
      await result.current.handleSetMode("plan")
    })
    expect(applySessionCreated).toHaveBeenCalled()
    expect(handleAcpEvent).toHaveBeenCalled()

    // Error paths on manual refresh + supportsListSessions=false + non-Tauri guard
    mocks.invoke.mockRejectedValueOnce(new Error("eco fail")).mockRejectedValueOnce(new Error("list fail"))
    await act(async () => {
      await result.current.refreshEcosystemInfo()
      await result.current.refreshRemoteSessions()
    })
    rerender({
      ...baseProps,
      opsExpanded: true,
      contextSidebarOpen: true,
      status: { ...baseProps.status, supportsListSessions: false },
    })
    await waitFor(() => expect(result.current.remoteSessions).toEqual([]))

    mocks.isTauri.mockReturnValue(false)
    await act(async () => {
      await result.current.refreshEcosystemInfo()
    })

    // Keyboard shortcuts hook
    const onSwitchSlot = vi.fn()
    const onToggleDraftDrawer = vi.fn()
    const onToggleContextSidebar = vi.fn()
    const { rerender: rerenderKeys } = renderHook(
      (p: { busy: boolean; projectHasPath: boolean; canOpenContextSidebar: boolean }) =>
        useAcpKeyboardShortcuts({
          ...p,
          onSwitchSlot,
          onToggleDraftDrawer,
          onToggleContextSidebar,
        }),
      { initialProps: { busy: false, projectHasPath: true, canOpenContextSidebar: true } },
    )
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", altKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", altKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "3", altKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "d", ctrlKey: true, shiftKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, shiftKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", altKey: true, isComposing: true }))
    })
    expect(onSwitchSlot).toHaveBeenCalledTimes(3)
    expect(onToggleDraftDrawer).toHaveBeenCalledTimes(1)
    expect(onToggleContextSidebar).toHaveBeenCalledTimes(1)

    rerenderKeys({ busy: true, projectHasPath: false, canOpenContextSidebar: false })
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", altKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "d", ctrlKey: true, shiftKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, shiftKey: true }))
    })
    expect(onSwitchSlot).toHaveBeenCalledTimes(3)
    expect(onToggleDraftDrawer).toHaveBeenCalledTimes(1)
    expect(onToggleContextSidebar).toHaveBeenCalledTimes(1)
    warnSpy.mockRestore()
  })

  it("covers allround action runners edge/error branches, composer palettes, ecosystem card, and context helpers", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    // readAttachedFilesAsContexts edge cases
    expect(await readAttachedFilesAsContexts([])).toEqual([])
    mocks.invoke
      .mockResolvedValueOnce("   ")
      .mockRejectedValueOnce(new Error("read err"))
      .mockResolvedValueOnce("A".repeat(65_000))
      .mockResolvedValueOnce("B".repeat(65_000))
      .mockResolvedValueOnce("C".repeat(65_000))
      .mockResolvedValueOnce("D".repeat(65_000))
      .mockResolvedValueOnce("E".repeat(100))
    const manyCtx = await readAttachedFilesAsContexts([
      { path: "/blank.md", name: "blank.md" },
      { path: "/err.md", name: "err.md" },
      { path: "/1.md", name: "1.md" },
      { path: "/2.md", name: "2.md" },
      { path: "/3.md", name: "3.md" },
      { path: "/4.md", name: "4.md" },
      { path: "/5.md", name: "5.md" },
    ])
    expect(manyCtx).toHaveLength(4)
    expect(manyCtx[0]?.title).toBe("1.md")
    mocks.invoke.mockReset()

    // buildPromptUserAttachments & resolvePromptContextSnippet
    expect(buildPromptUserAttachments([], [])).toBeUndefined()
    expect(
      buildPromptUserAttachments(
        [{ mimeType: "image/png", dataBase64: "AA==" }],
        [{ path: "/a.ts", name: "a.ts" }],
      ),
    ).toEqual({ imageNames: ["image-1"], fileNames: ["a.ts"] })

    expect(
      await resolvePromptContextSnippet({
        mode: "selected_file",
        selectedFile: "ch1.md",
        fileContent: "hello",
      }),
    ).toEqual({ contextTitle: "ch1.md", contextText: "hello" })
    expect(
      await resolvePromptContextSnippet({
        mode: "none",
        selectedFile: "ch1.md",
        fileContent: "hello",
      }),
    ).toEqual({ contextTitle: null, contextText: null })

    mocks.listChapterDrafts.mockResolvedValueOnce([
      { chapterName: "ch1", content: "old", status: "saved", createdAt: 300 },
      { chapterName: "ch2", content: "draft-body", status: "draft", createdAt: 200 },
      { chapterName: "ch3", content: "newer-body", status: "draft", createdAt: 250 },
    ])
    expect(
      await resolvePromptContextSnippet({
        mode: "latest_draft",
        projectPath: "/proj",
        selectedFile: null,
        fileContent: "",
      }),
    ).toEqual({ contextTitle: "[Draft] ch3", contextText: "newer-body" })

    mocks.listChapterDrafts.mockRejectedValueOnce(new Error("draft io err"))
    expect(
      await resolvePromptContextSnippet({
        mode: "latest_draft",
        projectPath: "/proj",
        selectedFile: null,
        fileContent: "",
      }),
    ).toEqual({ contextTitle: null, contextText: null })

    // runForkSessionAction guards & auth error & unmounted branch
    const setError = vi.fn()
    const setAuthRequired = vi.fn()
    const setBusy = vi.fn()
    const applySessionCreated = vi.fn()
    expect(
      await runForkSessionAction({
        activeSessionId: null,
        activeSlot: "writer",
        statusActiveSlot: "writer",
        workspacePath: "/repo",
        enableHttpMcp: true,
        mcpProfile: "writer-sub",
        busy: false,
        prompting: false,
        mountedRef: { current: true },
        applySessionCreated,
        setAuthRequired,
        setBusy,
        setError,
        t,
      }),
    ).toBeNull()
    expect(
      await runForkSessionAction({
        activeSessionId: "s1",
        activeSlot: "writer",
        statusActiveSlot: "writer",
        workspacePath: "   ",
        enableHttpMcp: true,
        mcpProfile: "writer-sub",
        busy: false,
        prompting: false,
        mountedRef: { current: true },
        applySessionCreated,
        setAuthRequired,
        setBusy,
        setError,
        t,
      }),
    ).toBeNull()
    mocks.invoke.mockRejectedValueOnce(new Error("-32000 Authentication required"))
    expect(
      await runForkSessionAction({
        activeSessionId: "s1",
        activeSlot: "writer",
        statusActiveSlot: "writer",
        workspacePath: "/repo",
        enableHttpMcp: true,
        mcpProfile: "full-legacy",
        allowFullLegacy: true,
        extraMcpServers: [{ name: "ext", transport: "http", url: "https://e.test" }],
        additionalDirs: ["/d1"],
        busy: false,
        prompting: false,
        mountedRef: { current: true },
        applySessionCreated,
        setAuthRequired,
        setBusy,
        setError,
        t,
      }),
    ).toBeNull()
    expect(setAuthRequired).toHaveBeenCalledWith(true)

    mocks.invoke.mockResolvedValueOnce({ sessionId: "s-unm", cwd: "/repo", attachedLocalMcp: false, configOptions: [], raw: {} })
    expect(
      await runForkSessionAction({
        activeSessionId: "s1",
        activeSlot: "writer",
        statusActiveSlot: "writer",
        workspacePath: "/repo",
        enableHttpMcp: false,
        mcpProfile: "writer-sub",
        busy: false,
        prompting: false,
        mountedRef: { current: false },
        applySessionCreated,
        setAuthRequired,
        setBusy,
        setError,
        t,
      }),
    ).toMatchObject({ sessionId: "s-unm" })

    // runSetModeAction guards, updater execution, and error path
    expect(
      await runSetModeAction({
        activeSessionId: null,
        activeSlot: "writer",
        statusActiveSlot: "writer",
        modeId: "plan",
        prompting: false,
        handleAcpEvent: vi.fn(),
        setConfigOptions: vi.fn(),
        setError,
        t,
      }),
    ).toBe(false)
    let capturedOpts: AcpConfigOption[] = [
      { id: "mode", name: "Mode", currentValue: "default", options: [] },
      { id: "model", name: "Model", currentValue: "m1", options: [] },
    ]
    mocks.invoke.mockResolvedValueOnce({ ok: true })
    await runSetModeAction({
      activeSessionId: "s1",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      modeId: "plan",
      prompting: false,
      handleAcpEvent: vi.fn(),
      setConfigOptions: (upd) => {
        capturedOpts = typeof upd === "function" ? upd(capturedOpts) : upd
      },
      setError,
      t,
    })
    expect(capturedOpts[0]?.currentValue).toBe("plan")
    expect(capturedOpts[1]?.currentValue).toBe("m1")
    mocks.invoke.mockRejectedValueOnce(new Error("mode fail"))
    expect(
      await runSetModeAction({
        activeSessionId: "s1",
        activeSlot: "writer",
        statusActiveSlot: "writer",
        modeId: "plan",
        prompting: false,
        handleAcpEvent: vi.fn(),
        setConfigOptions: vi.fn(),
        setError,
        t,
      }),
    ).toBe(false)

    // runListRemoteSessionsAction blank / non-Tauri
    expect(await runListRemoteSessionsAction("   ")).toEqual([])
    mocks.isTauri.mockReturnValue(false)
    expect(await runListRemoteSessionsAction("/repo")).toEqual([])
    mocks.isTauri.mockReturnValue(true)

    // Palettes empty returns null; composer @mention keyboard + Escape + Tab + Ctrl+Enter + dragOver
    const { container } = render(
      <>
        <AcpSlashCommandPalette commands={[]} selectedIndex={0} onSelect={vi.fn()} t={t} />
        <AcpFileMentionPalette files={[]} selectedIndex={0} onSelect={vi.fn()} t={t} />
      </>,
    )
    expect(container.textContent).toBe("")

    const handleSend = vi.fn(async () => {})
    const setComposerText = vi.fn()
    const inputRef = createRef<HTMLTextAreaElement>()
    const wsFiles = [
      { path: "/p/a.ts", name: "a.ts", relativePath: "src/a.ts" },
      { path: "/p/b.ts", name: "b.ts", relativePath: "src/b.ts" },
    ]
    render(
      <AcpPromptComposer
        activeProfile="writer-sub"
        activeSessionId="s-1"
        attachContext={false}
        attachedSnippet={null}
        availableCommands={[{ name: "plan", description: "Plan" }]}
        chapterContext={{ currentChapter: 1, currentChapterPath: null, latestChapter: 1, nextChapter: 2, chapterCount: 1 }}
        composerText="check @"
        fileContent=""
        handleCancel={vi.fn(async () => {})}
        handleSelectQuickActionPrompt={vi.fn()}
        handleSend={handleSend}
        pendingDraftCount={0}
        promptInputRef={inputRef}
        prompting={false}
        selectedFile={null}
        selectedFileDisplayName=""
        setAttachContext={vi.fn()}
        setComposerText={setComposerText}
        supportsImagePrompt
        workspaceFiles={wsFiles}
        t={t}
      />,
    )
    const input = screen.getByTestId("acp-prompt-input") as HTMLTextAreaElement
    input.setSelectionRange(7, 7)
    fireEvent.keyUp(input)
    fireEvent.select(input)
    await waitFor(() => expect(screen.getByTestId("acp-mention-palette")).toBeTruthy())
    fireEvent.keyDown(input, { key: "ArrowUp" })
    fireEvent.keyDown(input, { key: "Tab" })
    expect(setComposerText).toHaveBeenCalledWith("check @b.ts ")
    // Attached file chip now present -> Ctrl+Enter submits with extraFiles and clears attachments
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
    expect(handleSend).toHaveBeenCalledWith(
      "check @",
      expect.objectContaining({ extraFiles: [expect.objectContaining({ name: "b.ts" })] }),
    )
    // Click @ insert button and test Escape dismiss + dragOver
    fireEvent.click(screen.getByTestId("acp-insert-mention-btn"))
    fireEvent.keyDown(input, { key: "Escape" })
    fireEvent.dragOver(input.closest("div")!.parentElement!, {
      dataTransfer: { types: ["Files"] },
    })

    // Ecosystem card empty / loading / unavailable / connected / agent input / deselect
    const onAgent = vi.fn()
    const { rerender: rerenderEco } = render(
      <AcpNativeEcosystemCard
        ecosystemInfo={null}
        ecosystemLoading
        onRefreshEcosystem={vi.fn()}
        additionalDirs={[]}
        onAddExtraDir={vi.fn()}
        onRemoveExtraDir={vi.fn()}
        selectedAgent=""
        onSelectedAgentChange={onAgent}
        sandboxMode={false}
        onSandboxModeChange={vi.fn()}
        connected
        busy={false}
        prompting={false}
        t={t}
      />,
    )
    expect(screen.getByTestId("acp-native-ecosystem-card").textContent).toContain("loading")
    rerenderEco(
      <AcpNativeEcosystemCard
        ecosystemInfo={{
          available: true,
          mcpServers: [{ name: "off-mcp", transport: "stdio", enabled: false }],
          plugins: [{ name: "p-no-ver", enabled: false }],
          agents: ["solo"],
        }}
        ecosystemLoading={false}
        onRefreshEcosystem={vi.fn()}
        additionalDirs={[]}
        onAddExtraDir={vi.fn()}
        onRemoveExtraDir={vi.fn()}
        selectedAgent="solo"
        onSelectedAgentChange={onAgent}
        sandboxMode={false}
        onSandboxModeChange={vi.fn()}
        connected={false}
        busy={false}
        prompting={false}
        t={t}
      />,
    )
    fireEvent.click(screen.getByTestId("acp-ecosystem-agent-solo"))
    expect(onAgent).toHaveBeenCalledWith("")
    fireEvent.change(screen.getByTestId("acp-agent-input"), { target: { value: "custom-ag" } })
    expect(onAgent).toHaveBeenCalledWith("custom-ag")
    rerenderEco(
      <AcpNativeEcosystemCard
        ecosystemInfo={{ available: true, mcpServers: [], plugins: [], agents: [] }}
        ecosystemLoading={false}
        onRefreshEcosystem={vi.fn()}
        additionalDirs={[]}
        onAddExtraDir={vi.fn()}
        onRemoveExtraDir={vi.fn()}
        selectedAgent=""
        onSelectedAgentChange={onAgent}
        sandboxMode={false}
        onSandboxModeChange={vi.fn()}
        connected={false}
        busy={false}
        prompting={false}
        t={t}
      />,
    )
    expect(screen.getByTestId("acp-native-ecosystem-card").textContent).toContain("noneDetected")

    // Context helpers edge branches
    const huge = new File([new Uint8Array(4 * 1024 * 1024 + 1)], "huge.png", { type: "image/png" })
    await expect(readImageFileAsAttachment(huge)).rejects.toThrow("4 MiB")
    const unnamed = new File([new Uint8Array([1])], "", { type: "image/png" })
    expect((await readImageFileAsAttachment(unnamed)).name).toBe("pasted-image")
    expect(filterSlashCommands([{ name: "" }, { name: "alpha", description: "beta" }], "")).toHaveLength(1)
    expect(filterSlashCommands([{ name: "alpha", description: "findme" }], "findme")).toHaveLength(1)
    expect(filterWorkspaceFiles(wsFiles, "")).toHaveLength(2)
    expect(filterWorkspaceFiles(wsFiles, "src/b")).toHaveLength(1)
    expect(computeContextWindowFill(null, null, 0, null)).toBeNull()
    expect(computeContextWindowFill(null, null, 1000, { used: 100, size: 1000 })?.level).toBe("normal")
    expect(
      extractAllWorkspaceFilesFromTree(
        [
          { name: "empty", path: "/empty", is_dir: true, children: [] },
          { name: "a.md", path: "/a.md", is_dir: false },
          { name: "a.md", path: "/a.md", is_dir: false },
          { name: "b.md", path: "/b.md", is_dir: false },
        ],
        1,
      ),
    ).toHaveLength(1)
    warnSpy.mockRestore()
  })

  it("covers all-round launch/prompt forwarding branches in antigravity-acp-action-helpers", async () => {
    const mountedRef = { current: true }
    const fetchMcpStatus = vi.fn(async () => null)
    const applyStatusSnapshot = vi.fn()
    const applySessionCreated = vi.fn()
    const clearSavedDraftsForSlot = vi.fn()
    const setBusy = vi.fn()
    const setError = vi.fn()
    const setAuthRequired = vi.fn()
    const setMcpStatus = vi.fn()
    const setEnableHttpMcp = vi.fn()
    const setConfigOptions = vi.fn()

    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "antigravity_acp_connect") {
        return { connected: true, authMethods: [], httpMcpEnabled: true, supportsLoadSession: true }
      }
      if (cmd === "antigravity_acp_new_session" || cmd === "antigravity_acp_load_session") {
        return { sessionId: "s-allround", cwd: "/repo", attachedLocalMcp: true, configOptions: [], raw: {} }
      }
      if (cmd === "antigravity_acp_status") {
        return { connected: true, authMethods: [], httpMcpEnabled: true }
      }
      if (cmd === "read_file") return "attached content"
      if (cmd === "antigravity_acp_prompt") return { stopReason: "end_turn", raw: {} }
      return undefined
    })

    const launchOpts = { additionalDirs: ["/extra-dir"], agent: "architect-pro", sandbox: true }

    await runConnectAcpAction({
      workspacePath: "/repo",
      enableHttpMcp: true,
      ...launchOpts,
      mountedRef,
      fetchMcpStatus,
      applyStatusSnapshot,
      setBusy,
      setError,
      setAuthRequired,
      setMcpStatus,
    })

    await runConnectAndStartAction({
      canConnect: true,
      prompting: false,
      workspacePath: "/repo",
      activeSlot: "writer",
      enableHttpMcp: true,
      mcpRunning: true,
      mcpProfile: "writer-sub",
      ...launchOpts,
      mountedRef,
      transcript: [],
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      setBusy,
      setError,
      setAuthRequired,
      setMcpStatus,
      t,
    })

    await runRebuildSessionWithMcpAction({
      startLocalMcpFirst: false,
      activeSlot: "writer",
      activeSessionId: "s-old",
      supportsLoadSession: true,
      applySessionCreated,
      applyStatusSnapshot,
      busy: false,
      clearSavedDraftsForSlot,
      connected: false,
      fetchMcpStatus,
      mcpProfile: "writer-sub",
      mountedRef,
      prompting: false,
      setAuthRequired,
      setBusy,
      setEnableHttpMcp,
      setError,
      setMcpStatus,
      statusActiveSlot: "writer",
      statusHttpMcpEnabled: false,
      ...launchOpts,
      t,
      transcript: [],
      workspacePath: "/repo",
    })

    const baseSlots = useAntigravityAcpStore.getInitialState().slots
    await runResumeSessionAction({
      prompting: false,
      busy: false,
      connected: false,
      mcpRunning: true,
      activeSlot: "writer",
      slots: {
        ...baseSlots,
        writer: {
          ...baseSlots.writer,
          resumableSessionId: "s-persisted",
          resumableCwd: "/repo",
          resumableSource: "persisted",
          resumableAttachLocalMcp: true,
          resumableMcpProfile: "writer-sub",
        },
      },
      workspacePath: "/repo",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      ...launchOpts,
      mountedRef,
      fetchMcpStatus,
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t,
    })

    await runLoadHistorySessionAction({
      sessionId: "s-hist",
      sessionCwd: "/repo",
      prompting: false,
      busy: false,
      connected: false,
      mcpRunning: true,
      activeSlot: "writer",
      workspacePath: "/repo",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      ...launchOpts,
      mountedRef,
      fetchMcpStatus,
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t,
    })

    // Reviewer mode guard in runConfigChangeAction
    await runConfigChangeAction({
      configId: "mode",
      value: "accept-edits",
      activeSessionId: "s-1",
      activeSlot: "reviewer",
      statusActiveSlot: "reviewer",
      setConfigOptions,
      setError,
    })
    expect(setError).toHaveBeenCalledWith(expect.stringContaining("Reviewer slot is read-only"))

    // Multimodal images + extraFiles in runSendAcpPromptAction (and image-only prompt with empty text)
    const beginPromptTurn = vi.fn()
    const finishPromptTurn = vi.fn()
    await runSendAcpPromptAction({
      activeSlot: "writer",
      activeSessionId: "s-allround",
      composerText: "",
      prompting: false,
      statusActiveSlot: "writer",
      attachContext: false,
      selectedFile: null,
      fileContent: "",
      images: [{ mimeType: "image/png", dataBase64: "AA==", name: "pic.png" }],
      extraFiles: [{ path: "/repo/doc.md", name: "doc.md", relativePath: "doc.md" }],
      setSlotComposerText: vi.fn(),
      beginPromptTurn,
      finishPromptTurn,
      setAuthRequired,
      setError,
    })
    expect(beginPromptTurn).toHaveBeenCalledWith("", "writer", {
      imageNames: ["pic.png"],
      fileNames: ["doc.md"],
    })
    expect(mocks.invoke).toHaveBeenCalledWith(
      "antigravity_acp_prompt",
      expect.objectContaining({
        extraContexts: [{ title: "doc.md", text: "attached content" }],
        images: [{ mimeType: "image/png", dataBase64: "AA==", name: "pic.png" }],
      }),
    )
  })

  it("covers remote-session sidebar branches, tool-chip statuses, FileReader errors, and extraDir max cap", async () => {
    // Context sidebar remote session states: loading, empty, unsupported, active session, missing title/updatedAt
    const { rerender: rerenderSidebar } = render(
      <AntigravityAcpContextSidebar
        open
        onClose={vi.fn()}
        projectPath=""
        workspacePath="/repo"
        fileTree={[]}
        selectedFile={null}
        activeSlot="writer"
        activeSessionId="rem-active"
        sessionHistory={[]}
        connected
        supportsListSessions
        supportsLoadSession
        remoteSessions={[]}
        remoteSessionsLoading
        busy={false}
        prompting={false}
        onSelectChapterFile={vi.fn()}
        onOpenDraftDrawer={vi.fn()}
        onPrefillPrompt={vi.fn()}
      />,
    )
    expect(screen.getByTestId("acp-context-sidebar-remote-sessions")).toBeTruthy()
    rerenderSidebar(
      <AntigravityAcpContextSidebar
        open
        onClose={vi.fn()}
        projectPath=""
        workspacePath="/repo"
        fileTree={[]}
        selectedFile={null}
        activeSlot="writer"
        activeSessionId="rem-active"
        sessionHistory={[]}
        connected
        supportsListSessions={false}
        supportsLoadSession={false}
        remoteSessions={[]}
        remoteSessionsLoading={false}
        busy={false}
        prompting={false}
        onSelectChapterFile={vi.fn()}
        onOpenDraftDrawer={vi.fn()}
        onPrefillPrompt={vi.fn()}
      />,
    )
    rerenderSidebar(
      <AntigravityAcpContextSidebar
        open
        onClose={vi.fn()}
        projectPath=""
        workspacePath="/repo"
        fileTree={[]}
        selectedFile={null}
        activeSlot="writer"
        activeSessionId="rem-active"
        sessionHistory={[]}
        connected
        supportsListSessions
        supportsLoadSession={false}
        remoteSessions={[
          { sessionId: "rem-active", cwd: "/repo" },
          { sessionId: "rem-other-1234", cwd: "/repo" },
        ]}
        remoteSessionsLoading={false}
        busy={false}
        prompting={false}
        onSelectChapterFile={vi.fn()}
        onOpenDraftDrawer={vi.fn()}
        onPrefillPrompt={vi.fn()}
        onLoadHistorySession={vi.fn()}
      />,
    )
    expect(screen.getByTestId("acp-context-sidebar-remote-sessions").textContent).toContain("rem-acti")

    // Tool-call chip statuses (failed, in_progress, unknown), plain chip without details, single-sided diffs
    render(
      <>
        <AcpToolCallChip tool={{ id: "t-fail", title: "run_cmd", status: "failed" }} t={t} />
        <AcpToolCallChip tool={{ id: "t-prog", title: "search", status: "in_progress" }} t={t} />
        <AcpToolCallChip tool={{ id: "t-unk", title: "noop", status: "queued" }} t={t} />
        <AcpToolCallChip
          tool={{
            id: "t-del",
            title: "delete_lines",
            status: "completed",
            diff: { path: "a.ts", oldText: "removed", newText: null },
          }}
          t={t}
        />
        <AcpToolCallChip
          tool={{
            id: "t-add",
            title: "add_lines",
            status: "completed",
            diff: { path: "b.ts", oldText: null, newText: "added" },
          }}
          t={t}
        />
      </>,
    )
    expect(screen.getByTestId("acp-tool-diff-t-del").textContent).toContain("- removed")
    expect(screen.getByTestId("acp-tool-diff-t-add").textContent).toContain("+ added")

    // Palettes with multiple items (active + inactive styling, missing description)
    render(
      <>
        <AcpSlashCommandPalette
          commands={[{ name: "a" }, { name: "b", description: "desc b" }]}
          selectedIndex={1}
          onSelect={vi.fn()}
          t={t}
        />
        <AcpFileMentionPalette
          files={[
            { path: "/1.ts", name: "1.ts", relativePath: "1.ts" },
            { path: "/2.ts", name: "2.ts", relativePath: "2.ts" },
          ]}
          selectedIndex={1}
          onSelect={vi.fn()}
          t={t}
        />
      </>,
    )

    // Context helpers: replaceComposerTriggerSlice spacing + FileReader error/non-string/empty-base64
    expect(
      replaceComposerTriggerSlice("/cmdfoo", { kind: "slash", query: "cmd", start: 0, end: 4 }, "/plan"),
    ).toBe("/plan foo")
    expect(filterSlashCommands([{ name: "xyz" }], "nope")).toEqual([])

    const OrigFileReader = globalThis.FileReader
    try {
      class ErrReader {
        error: Error | null = new Error("disk read boom")
        onerror: (() => void) | null = null
        onload: (() => void) | null = null
        readAsDataURL() {
          queueMicrotask(() => this.onerror?.())
        }
      }
      globalThis.FileReader = ErrReader as unknown as typeof FileReader
      await expect(
        readImageFileAsAttachment(new File([new Uint8Array([1])], "a.png", { type: "image/png" })),
      ).rejects.toThrow("disk read boom")

      class NonStringReader {
        result: unknown = new ArrayBuffer(2)
        onload: (() => void) | null = null
        readAsDataURL() {
          queueMicrotask(() => this.onload?.())
        }
      }
      globalThis.FileReader = NonStringReader as unknown as typeof FileReader
      await expect(
        readImageFileAsAttachment(new File([new Uint8Array([1])], "a.png", { type: "image/png" })),
      ).rejects.toThrow("data URL")

      class EmptyB64Reader {
        result = "data:image/png;base64,   "
        onload: (() => void) | null = null
        readAsDataURL() {
          queueMicrotask(() => this.onload?.())
        }
      }
      globalThis.FileReader = EmptyB64Reader as unknown as typeof FileReader
      await expect(
        readImageFileAsAttachment(new File([new Uint8Array([1])], "a.png", { type: "image/png" })),
      ).rejects.toThrow("empty")
    } finally {
      globalThis.FileReader = OrigFileReader
    }

    // useAntigravityAcpAllround max 8 dirs cap + blank pick + unmounted pick
    const mountedRef = { current: true }
    const { result } = renderHook(() =>
      useAntigravityAcpAllround({
        activeSessionId: "s-1",
        activeSlot: "writer",
        allowWriterFullLegacy: false,
        busy: false,
        connected: false,
        contextSidebarOpen: false,
        enableHttpMcp: true,
        extraMcpServers: [],
        mcpProfile: "writer-sub",
        mountedRef,
        opsExpanded: false,
        prompting: false,
        status: null,
        workspacePath: "/repo",
        applySessionCreated: vi.fn(),
        handleAcpEvent: vi.fn(),
        setAuthRequired: vi.fn(),
        setBusy: vi.fn(),
        setConfigOptions: vi.fn(),
        setError: vi.fn(),
        t,
      }),
    )
    mocks.pickDirectory.mockResolvedValueOnce("   ")
    await act(async () => {
      await result.current.handleAddExtraDir()
    })
    expect(result.current.additionalDirs).toHaveLength(0)

    for (let i = 0; i < 8; i++) {
      mocks.pickDirectory.mockResolvedValueOnce(`/dir-${i}`)
      await act(async () => {
        await result.current.handleAddExtraDir()
      })
    }
    expect(result.current.additionalDirs).toHaveLength(8)
    // Calling again at max 8 hits early return
    await act(async () => {
      await result.current.handleAddExtraDir()
    })
    expect(result.current.additionalDirs).toHaveLength(8)

    // Transcript sections extra branch closure: composer attach checkboxes, prompting cancel, onboarding memory modes, message states
    const setAttachContext = vi.fn()
    const setAttachContextMode = vi.fn()
    const handleCancel = vi.fn(async () => {})
    const compRef = createRef<HTMLTextAreaElement>()
    const { rerender: rerenderComp } = render(
      <AcpPromptComposer
        activeProfile="writer-sub"
        activeSessionId="s-1"
        attachContext
        attachedSnippet={{ text: "snippet", truncated: true }}
        chapterContext={{ currentChapter: 1, currentChapterPath: null, latestChapter: 1, nextChapter: 2, chapterCount: 1 }}
        composerText="hello"
        fileContent="chapter body"
        handleCancel={handleCancel}
        handleSelectQuickActionPrompt={vi.fn()}
        handleSend={vi.fn(async () => {})}
        pendingDraftCount={2}
        promptInputRef={compRef}
        prompting={false}
        selectedFile="wiki/chapters/ch01.md"
        selectedFileDisplayName="ch01.md"
        setAttachContext={setAttachContext}
        setAttachContextMode={setAttachContextMode}
        setComposerText={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(screen.getByTestId("acp-attach-context"))
    fireEvent.click(screen.getByTestId("acp-attach-latest-draft"))
    expect(setAttachContext).toHaveBeenCalled()
    expect(setAttachContextMode).toHaveBeenCalledWith("latest_draft")
    expect(screen.getByTestId("acp-context-truncated-badge")).toBeTruthy()
    rerenderComp(
      <AcpPromptComposer
        activeProfile="writer-sub"
        activeSessionId="s-1"
        attachContext={false}
        attachContextMode="latest_draft"
        attachedSnippet={null}
        chapterContext={{ currentChapter: 1, currentChapterPath: null, latestChapter: 1, nextChapter: 2, chapterCount: 1 }}
        composerText=""
        fileContent=""
        handleCancel={handleCancel}
        handleSelectQuickActionPrompt={vi.fn()}
        handleSend={vi.fn(async () => {})}
        pendingDraftCount={0}
        promptInputRef={compRef}
        prompting
        selectedFile={null}
        selectedFileDisplayName=""
        setAttachContext={setAttachContext}
        setAttachContextMode={setAttachContextMode}
        setComposerText={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(screen.getByTestId("acp-cancel-btn"))
    expect(handleCancel).toHaveBeenCalledTimes(1)

    const onRefill = vi.fn()
    const onSaveDraft = vi.fn(async () => {})
    const onLoadSnap = vi.fn()
    render(
      <>
        <AcpTranscriptMessageItem
          item={{ id: "u-refill", role: "user", text: "prompt text" }}
          hasProjectPath
          isStreamingMessage={false}
          onRefillToComposer={onRefill}
          snapshotCandidate={null}
          savedDraftChapter={undefined}
          openMessageSnapshotPreview={onLoadSnap}
          handleSaveMessageAsDraft={onSaveDraft}
          handleCopyMessage={vi.fn(async () => {})}
          t={t}
        />
        <AcpTranscriptMessageItem
          item={{
            id: "a-rich",
            role: "assistant",
            text: "draft output",
            thought: "thinking steps",
            usage: { totalTokens: 1200, inputTokens: 800, outputTokens: 400 },
          }}
          hasProjectPath
          isStreamingMessage={false}
          chapterOverrideNumber={4}
          isCopied
          snapshotCandidate={{ rawJson: "{}", chapterNumber: null, detectedFields: [] }}
          savedDraftChapter={undefined}
          openMessageSnapshotPreview={onLoadSnap}
          handleSaveMessageAsDraft={onSaveDraft}
          handleCopyMessage={vi.fn(async () => {})}
          t={t}
        />
        <AcpTranscriptMessageItem
          item={{ id: "a-saving", role: "assistant", text: "saving" }}
          hasProjectPath
          isStreamingMessage={false}
          isSavingDraft
          snapshotCandidate={null}
          savedDraftChapter="ch04"
          openMessageSnapshotPreview={onLoadSnap}
          handleSaveMessageAsDraft={onSaveDraft}
          handleCopyMessage={vi.fn(async () => {})}
          t={t}
        />
        <AcpTranscriptMessageItem
          item={{ id: "sys-1", role: "system", text: "system notice" }}
          hasProjectPath={false}
          isStreamingMessage={false}
          snapshotCandidate={null}
          savedDraftChapter={undefined}
          openMessageSnapshotPreview={onLoadSnap}
          handleSaveMessageAsDraft={onSaveDraft}
          handleCopyMessage={vi.fn(async () => {})}
          t={t}
        />
      </>,
    )
    fireEvent.click(screen.getByTestId("acp-refill-msg-u-refill"))
    fireEvent.click(screen.getByTestId("acp-save-draft-msg-a-rich"))
    fireEvent.click(screen.getByTestId("acp-load-snapshot-msg-a-rich"))
    expect(onRefill).toHaveBeenCalledWith("prompt text")
    expect(onSaveDraft).toHaveBeenCalledWith("a-rich", "draft output", 4)
    expect(onLoadSnap).toHaveBeenCalledWith("{}", null)

    const onOneClickHybrid = vi.fn()
    const onOpenRoutes = vi.fn()
    const onResume = vi.fn()
    render(
      <>
        <AcpDisconnectedOnboardingCard
          busy={false}
          canConnect
          memoryModeInfo={{
            mode: "pure_subscription",
            canAutoExtract: false,
            autoIngestOnSave: false,
            autoIngestReady: false,
            embeddingEnabled: false,
            extractModelLabel: null,
            reasonCode: "no_extract_model_configured",
          }}
          recommendedHybridModelKey="gemini-flash"
          onOneClickEnableHybrid={onOneClickHybrid}
          onConnectAndStart={vi.fn()}
          onResumeSession={onResume}
          onToggleOpsExpanded={vi.fn()}
          prompting={false}
          resumableSessionId="sess-last-1234"
          resumableCwd="/repo"
          t={t}
          workspacePath="/repo"
        />
        <AcpDisconnectedOnboardingCard
          busy={false}
          canConnect
          memoryModeInfo={{
            mode: "pure_subscription",
            canAutoExtract: false,
            autoIngestOnSave: false,
            autoIngestReady: false,
            embeddingEnabled: false,
            extractModelLabel: null,
            reasonCode: "no_extract_model_configured",
          }}
          onOpenModelRoutes={onOpenRoutes}
          onConnectAndStart={vi.fn()}
          onToggleOpsExpanded={vi.fn()}
          prompting={false}
          t={t}
          workspacePath="/repo"
        />
        <AcpDisconnectedOnboardingCard
          busy={false}
          canConnect
          memoryModeInfo={{
            mode: "golden_hybrid",
            canAutoExtract: true,
            autoIngestOnSave: true,
            autoIngestReady: true,
            embeddingEnabled: false,
            extractModelLabel: "deepseek-chat",
            reasonCode: "dedicated_extract_model_configured",
          }}
          onConnectAndStart={vi.fn()}
          onToggleOpsExpanded={vi.fn()}
          prompting={false}
          t={t}
          workspacePath="/repo"
        />
        <AcpDisconnectedOnboardingCard
          busy={false}
          canConnect
          memoryModeInfo={{
            mode: "full_api",
            canAutoExtract: true,
            autoIngestOnSave: true,
            autoIngestReady: true,
            embeddingEnabled: true,
            extractModelLabel: "gpt-4o",
            reasonCode: "full_api_configured",
          }}
          onConnectAndStart={vi.fn()}
          onToggleOpsExpanded={vi.fn()}
          prompting={false}
          t={t}
          workspacePath="/repo"
        />
      </>,
    )
    fireEvent.click(screen.getByTestId("acp-onboarding-enable-hybrid-btn"))
    fireEvent.click(screen.getByTestId("acp-onboarding-setup-hybrid-btn"))
    fireEvent.click(screen.getByTestId("acp-onboarding-resume-btn"))
    expect(onOneClickHybrid).toHaveBeenCalledWith("gemini-flash")
    expect(onOpenRoutes).toHaveBeenCalledTimes(1)
    expect(onResume).toHaveBeenCalledTimes(1)
  })
})
