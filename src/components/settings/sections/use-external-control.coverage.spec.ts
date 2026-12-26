// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import type {
  WriterPluginGlobalResult,
  WriterPluginStatus,
  WriterPluginSyncResult,
} from "@/lib/antigravity-acp-client"
import {
  isMcpTokenStatus,
  type AntigravityMcpConfigWriteResult,
  type McpServerStatus,
  type McpTokenStatus,
  type ProjectAntigravityMcpConfigWriteResult,
} from "@/commands/mcp-server"
import {
  buildProfiledEndpoint,
  useExternalControlAntigravity,
  useExternalControlServer,
  useExternalControlWriterPlugin,
} from "./use-external-control"

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mocks = vi.hoisted(() => ({
  getMcpServerStatus: vi.fn<() => Promise<McpServerStatus>>(),
  getMcpServerTokenStatus: vi.fn<() => Promise<McpTokenStatus>>(),
  grantMcpSessionFull: vi.fn<(sessionId: string) => Promise<void>>(),
  revokeMcpSessionFull: vi.fn<(sessionId: string) => Promise<void>>(),
  grantMcpSessionAuto: vi.fn<(sessionId: string) => Promise<void>>(),
  revokeMcpSessionAuto: vi.fn<(sessionId: string) => Promise<void>>(),
  rotateMcpServerToken: vi.fn<() => Promise<McpTokenStatus>>(),
  setMcpServerPort: vi.fn<(port: number) => Promise<McpServerStatus>>(),
  startMcpServer: vi.fn<(scope: string) => Promise<number>>(),
  stopMcpServer: vi.fn<() => Promise<void>>(),
  writeAntigravityMcpConfig: vi.fn<(profile: string) => Promise<AntigravityMcpConfigWriteResult>>(),
  writeProjectAntigravityMcpConfig: vi.fn<
    (projectPath: string, profile: string, options?: { dualProfile?: boolean; compact?: boolean }) => Promise<ProjectAntigravityMcpConfigWriteResult>
  >(),
  getWriterPluginStatus: vi.fn<(projectPath: string) => Promise<WriterPluginStatus>>(),
  syncProjectWriterPlugin: vi.fn<(projectPath: string, includeClaudeMd: boolean) => Promise<WriterPluginSyncResult>>(),
  installGlobalWriterPlugin: vi.fn<(enable: boolean) => Promise<WriterPluginGlobalResult>>(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock("@/commands/mcp-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/mcp-server")>()
  return {
    ...actual,
    getMcpServerStatus: mocks.getMcpServerStatus,
    getMcpServerTokenStatus: mocks.getMcpServerTokenStatus,
    grantMcpSessionFull: mocks.grantMcpSessionFull,
    revokeMcpSessionFull: mocks.revokeMcpSessionFull,
    grantMcpSessionAuto: mocks.grantMcpSessionAuto,
    revokeMcpSessionAuto: mocks.revokeMcpSessionAuto,
    rotateMcpServerToken: mocks.rotateMcpServerToken,
    setMcpServerPort: mocks.setMcpServerPort,
    startMcpServer: mocks.startMcpServer,
    stopMcpServer: mocks.stopMcpServer,
    writeAntigravityMcpConfig: mocks.writeAntigravityMcpConfig,
    writeProjectAntigravityMcpConfig: mocks.writeProjectAntigravityMcpConfig,
  }
})

vi.mock("@/lib/antigravity-acp-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/antigravity-acp-client")>()
  return {
    ...actual,
    getWriterPluginStatus: mocks.getWriterPluginStatus,
    syncProjectWriterPlugin: mocks.syncProjectWriterPlugin,
    installGlobalWriterPlugin: mocks.installGlobalWriterPlugin,
  }
})

const VALID_SERVER_STATUS: McpServerStatus = {
  running: false,
  port: null,
  tool_count: 5,
  tools: [],
  sessions: [],
  endpoint: "http://127.0.0.1:45871/mcp",
  scope: "read",
}

const VALID_TOKEN_STATUS: McpTokenStatus = {
  configured: true,
  prefix: "abcd",
  maskedPreview: "abcd••••",
  fingerprint: "deadbeef",
  length: 64,
}

const VALID_TOKEN_STATUS_WITH_PROFILES: McpTokenStatus = {
  ...VALID_TOKEN_STATUS,
  profiles: {
    "writer-sub": { ...VALID_TOKEN_STATUS },
    reviewer: {
      configured: true,
      prefix: "rev1",
      maskedPreview: "rev1••••",
      fingerprint: "11223344",
      length: 64,
    },
    architect: {
      configured: true,
      prefix: "arc2",
      maskedPreview: "arc2••••",
      fingerprint: "55667788",
      length: 64,
    },
    "full-legacy": {
      configured: true,
      prefix: "leg3",
      maskedPreview: "leg3••••",
      fingerprint: "99aabbcc",
      length: 64,
    },
  },
}

const VALID_PLUGIN_STATUS: WriterPluginStatus = {
  pluginName: "niko-buddy-writer",
  pluginVersion: "1.0.0",
  declarativeOnly: true,
  skillCount: 3,
  agentCount: 2,
  isolatedPluginPath: "/isolated",
  isolatedPluginUpToDate: true,
  projectPath: "/proj",
  projectState: "synced",
  projectVersion: "1.0.0",
  projectHasClaudeMd: true,
  globalInstalled: true,
  globalEnabled: false,
  globalUpToDate: true,
  globalPath: "/global",
  parentCodeRepoWarning: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getMcpServerStatus.mockResolvedValue(VALID_SERVER_STATUS)
  mocks.getMcpServerTokenStatus.mockResolvedValue(VALID_TOKEN_STATUS)
  mocks.grantMcpSessionFull.mockResolvedValue(undefined)
  mocks.revokeMcpSessionFull.mockResolvedValue(undefined)
  mocks.grantMcpSessionAuto.mockResolvedValue(undefined)
  mocks.revokeMcpSessionAuto.mockResolvedValue(undefined)
  mocks.rotateMcpServerToken.mockResolvedValue(VALID_TOKEN_STATUS)
  mocks.setMcpServerPort.mockResolvedValue({ ...VALID_SERVER_STATUS, port: 45872 })
  mocks.startMcpServer.mockResolvedValue(45871)
  mocks.stopMcpServer.mockResolvedValue(undefined)
  mocks.getWriterPluginStatus.mockResolvedValue(VALID_PLUGIN_STATUS)
})

afterEach(() => {
  vi.useRealTimers()
})

describe("buildProfiledEndpoint", () => {
  it("falls back to string concatenation with ? or & for non-URL endpoints", () => {
    expect(buildProfiledEndpoint("relative/mcp", "reviewer")).toBe(
      "relative/mcp?profile=reviewer",
    )
    expect(buildProfiledEndpoint("relative/mcp?v=1", "architect")).toBe(
      "relative/mcp?v=1&profile=architect",
    )
  })
})

describe("isMcpTokenStatus", () => {
  it("accepts legacy 5-field payloads and valid single-level optional profiles maps", () => {
    expect(isMcpTokenStatus(VALID_TOKEN_STATUS)).toBe(true)
    expect(isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: undefined })).toBe(true)
    expect(isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: {} })).toBe(true)
    expect(isMcpTokenStatus(VALID_TOKEN_STATUS_WITH_PROFILES)).toBe(true)

    const nullProtoProfiles = Object.assign(Object.create(null) as Record<string, McpTokenStatus>, {
      reviewer: { ...VALID_TOKEN_STATUS, prefix: "rev9", maskedPreview: "rev9••••" },
    })
    expect(isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: nullProtoProfiles })).toBe(true)
  })

  it("rejects non-plain values, invalid profiles maps, nested profiles, and cyclic objects", () => {
    expect(isMcpTokenStatus(null)).toBe(false)
    expect(isMcpTokenStatus(undefined)).toBe(false)
    expect(isMcpTokenStatus([])).toBe(false)
    expect(isMcpTokenStatus(new Date())).toBe(false)
    expect(isMcpTokenStatus({ configured: true })).toBe(false)

    // Invalid profiles container types
    expect(isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: null })).toBe(false)
    expect(isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: [] })).toBe(false)
    expect(isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: "writer-sub" })).toBe(false)
    expect(isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: 123 })).toBe(false)
    expect(isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: new Date() })).toBe(false)

    // Invalid entry key or value inside profiles
    expect(isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: { "": VALID_TOKEN_STATUS } })).toBe(
      false,
    )
    expect(
      isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: { "   ": VALID_TOKEN_STATUS } }),
    ).toBe(false)
    expect(isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: { reviewer: null } })).toBe(false)
    expect(isMcpTokenStatus({ ...VALID_TOKEN_STATUS, profiles: { reviewer: { bad: true } } })).toBe(
      false,
    )

    // Nested profiles and cyclic references must be rejected without deep recursion
    expect(
      isMcpTokenStatus({
        ...VALID_TOKEN_STATUS,
        profiles: {
          reviewer: {
            ...VALID_TOKEN_STATUS,
            profiles: {},
          },
        },
      }),
    ).toBe(false)

    const cyclic: Record<string, unknown> = { ...VALID_TOKEN_STATUS }
    cyclic.profiles = { self: cyclic }
    expect(isMcpTokenStatus(cyclic)).toBe(false)
  })
})

describe("useExternalControlServer coverage", () => {
  it("handles non-object initial/refresh status, token catch, invalid rotated token, and unmount guards", async () => {
    mocks.getMcpServerStatus.mockResolvedValueOnce(null as unknown as McpServerStatus)
    const { result, unmount } = renderHook(() => useExternalControlServer())
    await waitFor(() => {
      expect(result.current.initialStatusSettled).toBe(true)
    })
    expect(result.current.status).toBeNull()

    // refresh: token status rejects (caught -> null) and status is non-object
    mocks.getMcpServerStatus.mockResolvedValueOnce(null as unknown as McpServerStatus)
    mocks.getMcpServerTokenStatus.mockRejectedValueOnce(new Error("token probe failed"))
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.status).toBeNull()
    expect(result.current.error).toBeNull()

    // rotateToken: returns valid per-profile payload -> updates tokenStatus without plaintext fields
    mocks.rotateMcpServerToken.mockResolvedValueOnce(VALID_TOKEN_STATUS_WITH_PROFILES)
    mocks.getMcpServerStatus.mockResolvedValueOnce(VALID_SERVER_STATUS)
    mocks.getMcpServerTokenStatus.mockResolvedValueOnce(VALID_TOKEN_STATUS_WITH_PROFILES)
    await act(async () => {
      await result.current.rotateToken()
    })
    expect(result.current.tokenStatus).toEqual(VALID_TOKEN_STATUS_WITH_PROFILES)

    // rotateToken: returns invalid nested/malformed profiles payload -> skips setTokenStatus
    const malformedProfilesPayload = {
      ...VALID_TOKEN_STATUS,
      profiles: { reviewer: { ...VALID_TOKEN_STATUS, profiles: {} } },
    } as unknown as McpTokenStatus
    mocks.rotateMcpServerToken.mockResolvedValueOnce(malformedProfilesPayload)
    mocks.getMcpServerStatus.mockResolvedValueOnce(VALID_SERVER_STATUS)
    mocks.getMcpServerTokenStatus.mockResolvedValueOnce(malformedProfilesPayload)
    await act(async () => {
      await result.current.rotateToken()
    })
    expect(result.current.tokenStatus).toEqual(VALID_TOKEN_STATUS_WITH_PROFILES)

    // rotateToken: returns invalid token payload -> skips setTokenStatus
    mocks.rotateMcpServerToken.mockResolvedValueOnce({ bad: true } as unknown as McpTokenStatus)
    mocks.getMcpServerStatus.mockResolvedValueOnce(VALID_SERVER_STATUS)
    mocks.getMcpServerTokenStatus.mockResolvedValueOnce({ bad: true } as unknown as McpTokenStatus)
    await act(async () => {
      await result.current.rotateToken()
    })
    expect(result.current.tokenStatus).toEqual(VALID_TOKEN_STATUS_WITH_PROFILES)

    // refresh resolves after unmount -> L187 guard
    const refreshOk = createDeferred<McpServerStatus>()
    mocks.getMcpServerStatus.mockReturnValueOnce(refreshOk.promise)
    mocks.getMcpServerTokenStatus.mockResolvedValueOnce(VALID_TOKEN_STATUS)
    const pRefreshOk = result.current.refresh()

    // refresh rejects after unmount -> L195 guard
    const refreshErr = createDeferred<McpServerStatus>()
    mocks.getMcpServerStatus.mockReturnValueOnce(refreshErr.promise)
    mocks.getMcpServerTokenStatus.mockResolvedValueOnce(VALID_TOKEN_STATUS)
    const pRefreshErr = result.current.refresh()

    // mutation resolves after unmount -> L119 & L128 false branches
    const mutOk = createDeferred<void>()
    mocks.grantMcpSessionFull.mockReturnValueOnce(mutOk.promise)
    const pMutOk = result.current.toggleFull("s1", true)

    // mutation rejects after unmount -> L123 & L128 false branches
    const mutErr = createDeferred<void>()
    mocks.revokeMcpSessionFull.mockReturnValueOnce(mutErr.promise)
    const pMutErr = result.current.toggleFull("s1", false)

    unmount()

    refreshOk.resolve(VALID_SERVER_STATUS)
    refreshErr.reject(new Error("refresh boom"))
    mutOk.resolve(undefined)
    mutErr.reject(new Error("mutation boom"))
    await Promise.all([pRefreshOk, pRefreshErr, pMutOk, pMutErr])
  })

  it("covers changePort with valid and non-object server status payloads", async () => {
    const { result } = renderHook(() => useExternalControlServer())
    await waitFor(() => expect(result.current.initialStatusSettled).toBe(true))

    const updatedStatus: McpServerStatus = { ...VALID_SERVER_STATUS, running: true, port: 45880 }
    mocks.setMcpServerPort.mockResolvedValueOnce(updatedStatus)
    mocks.getMcpServerStatus.mockResolvedValueOnce(updatedStatus)
    await act(async () => {
      await result.current.changePort(45880)
    })
    expect(mocks.setMcpServerPort).toHaveBeenCalledWith(45880)
    expect(result.current.status?.port).toBe(45880)

    mocks.setMcpServerPort.mockResolvedValueOnce(null as unknown as McpServerStatus)
    mocks.getMcpServerStatus.mockResolvedValueOnce(updatedStatus)
    await act(async () => {
      await result.current.changePort(45881)
    })
    expect(mocks.setMcpServerPort).toHaveBeenCalledWith(45881)
  })
})

describe("useExternalControlWriterPlugin coverage", () => {
  it("covers invalid status, probe reject (mounted + cancelled), null-project early return, fallback fields, and busy guards", async () => {
    // invalid initial status -> null
    mocks.getWriterPluginStatus.mockResolvedValueOnce({ bad: true } as unknown as WriterPluginStatus)
    const { result, rerender, unmount } = renderHook(
      ({ p }: { p: string | null }) => useExternalControlWriterPlugin(p),
      { initialProps: { p: "/proj-a" as string | null } },
    )
    await waitFor(() => {
      expect(mocks.getWriterPluginStatus).toHaveBeenCalledWith("/proj-a")
    })
    expect(result.current.writerPluginStatus).toBeNull()

    // probe rejection while mounted -> sets null
    mocks.getWriterPluginStatus.mockRejectedValueOnce(new Error("probe fail"))
    rerender({ p: "/proj-b" })
    await waitFor(() => {
      expect(mocks.getWriterPluginStatus).toHaveBeenCalledWith("/proj-b")
    })
    expect(result.current.writerPluginStatus).toBeNull()

    // probe rejection after projectPath changed (cancelled = true)
    const pendingProbe = createDeferred<WriterPluginStatus>()
    mocks.getWriterPluginStatus.mockReturnValueOnce(pendingProbe.promise)
    rerender({ p: "/proj-c" })
    rerender({ p: null })
    pendingProbe.reject(new Error("cancelled probe"))
    await Promise.resolve()

    // sync early return when projectPath === null
    await act(async () => {
      await result.current.handleSyncProjectWriterPlugin()
    })
    expect(mocks.syncProjectWriterPlugin).not.toHaveBeenCalled()

    // install global when projectPath === null -> skips refresh, uses fallback commands
    mocks.installGlobalWriterPlugin.mockResolvedValueOnce({
      ok: true,
      pluginName: "niko-buddy-writer",
      pluginVersion: "1.0.0",
      installPath: "/global/path",
      enabled: false,
      disabled: true,
      writtenFiles: [],
      unchangedFiles: [],
      enableCommand: "",
      disableCommand: "",
    })
    await act(async () => {
      await result.current.handleInstallGlobalWriterPlugin()
    })
    expect(result.current.pluginFeedback).toContain("agy plugin enable niko-buddy-writer")
    expect(result.current.pluginFeedback).toContain("agy plugin disable niko-buddy-writer")

    // install global error while mounted
    mocks.installGlobalWriterPlugin.mockRejectedValueOnce(new Error("global err mounted"))
    await act(async () => {
      await result.current.handleInstallGlobalWriterPlugin()
    })
    expect(result.current.pluginError).toContain("global err mounted")

    // install global busy guard
    const globalHold = createDeferred<WriterPluginGlobalResult>()
    mocks.installGlobalWriterPlugin.mockReturnValueOnce(globalHold.promise)
    let pGlobal!: Promise<void>
    act(() => {
      pGlobal = result.current.handleInstallGlobalWriterPlugin()
    })
    await act(async () => {
      await result.current.handleInstallGlobalWriterPlugin()
    })
    expect(mocks.installGlobalWriterPlugin).toHaveBeenCalledTimes(3)
    globalHold.resolve({
      ok: true,
      pluginName: "niko-buddy-writer",
      pluginVersion: "1.0.0",
      installPath: "/g2",
      enabled: false,
      disabled: true,
      writtenFiles: [],
      unchangedFiles: [],
      enableCommand: "en",
      disableCommand: "dis",
    })
    await act(async () => {
      await pGlobal
    })

    // sync when writerPluginStatus is null (projectHasClaudeMd ?? false) & missing writtenFiles/unchangedFiles
    mocks.getWriterPluginStatus.mockResolvedValueOnce({ bad: true } as unknown as WriterPluginStatus)
    rerender({ p: "/proj-d" })
    await waitFor(() => {
      expect(mocks.getWriterPluginStatus).toHaveBeenCalledWith("/proj-d")
    })
    const syncHold = createDeferred<WriterPluginSyncResult>()
    mocks.syncProjectWriterPlugin.mockReturnValueOnce(syncHold.promise)
    let pSync!: Promise<void>
    act(() => {
      pSync = result.current.handleSyncProjectWriterPlugin()
    })
    // busy guard
    await act(async () => {
      await result.current.handleSyncProjectWriterPlugin()
    })
    expect(mocks.syncProjectWriterPlugin).toHaveBeenCalledTimes(1)
    expect(mocks.syncProjectWriterPlugin).toHaveBeenCalledWith("/proj-d", false)
    syncHold.resolve({
      status: VALID_PLUGIN_STATUS,
      writtenFiles: undefined,
      unchangedFiles: undefined,
    } as unknown as WriterPluginSyncResult)
    await act(async () => {
      await pSync
    })
    expect(result.current.pluginFeedback).toContain('"written":0')
    expect(result.current.pluginFeedback).toContain('"unchanged":0')
    unmount()
  })

  it("covers unmount guards in handleSyncProjectWriterPlugin and handleInstallGlobalWriterPlugin", async () => {
    // 1) sync resolves after unmount (L405 & L423)
    const h1 = renderHook(() => useExternalControlWriterPlugin("/p1"))
    await waitFor(() => expect(h1.result.current.writerPluginStatus).not.toBeNull())
    const d1 = createDeferred<WriterPluginSyncResult>()
    mocks.syncProjectWriterPlugin.mockReturnValueOnce(d1.promise)
    const p1 = h1.result.current.handleSyncProjectWriterPlugin()
    h1.unmount()
    d1.resolve({ status: VALID_PLUGIN_STATUS, writtenFiles: [], unchangedFiles: [] } as unknown as WriterPluginSyncResult)
    await p1

    // 2) sync returns invalid status -> refreshWriterPluginStatusSafely -> unmount mid-refresh (L345 & L411)
    const h2 = renderHook(() => useExternalControlWriterPlugin("/p2"))
    await waitFor(() => expect(h2.result.current.writerPluginStatus).not.toBeNull())
    const refresh2 = createDeferred<WriterPluginStatus>()
    mocks.syncProjectWriterPlugin.mockResolvedValueOnce({
      status: null,
      writtenFiles: [],
      unchangedFiles: [],
    } as unknown as WriterPluginSyncResult)
    mocks.getWriterPluginStatus.mockReturnValueOnce(refresh2.promise)
    const p2 = h2.result.current.handleSyncProjectWriterPlugin()
    await waitFor(() => expect(mocks.getWriterPluginStatus).toHaveBeenCalledTimes(3))
    h2.unmount()
    refresh2.resolve(VALID_PLUGIN_STATUS)
    await p2

    // 3) sync rejects after unmount (L421)
    const h3 = renderHook(() => useExternalControlWriterPlugin("/p3"))
    await waitFor(() => expect(h3.result.current.writerPluginStatus).not.toBeNull())
    const d3 = createDeferred<WriterPluginSyncResult>()
    mocks.syncProjectWriterPlugin.mockReturnValueOnce(d3.promise)
    const p3 = h3.result.current.handleSyncProjectWriterPlugin()
    h3.unmount()
    d3.reject(new Error("sync unmount err"))
    await p3

    // 4) global install resolves after unmount (L434 & L451)
    const h4 = renderHook(() => useExternalControlWriterPlugin("/p4"))
    await waitFor(() => expect(h4.result.current.writerPluginStatus).not.toBeNull())
    const d4 = createDeferred<WriterPluginGlobalResult>()
    mocks.installGlobalWriterPlugin.mockReturnValueOnce(d4.promise)
    const p4 = h4.result.current.handleInstallGlobalWriterPlugin()
    h4.unmount()
    d4.resolve({
      ok: true,
      pluginName: "p",
      pluginVersion: "1",
      installPath: "/g",
      enabled: false,
      disabled: true,
      writtenFiles: [],
      unchangedFiles: [],
      enableCommand: "e",
      disableCommand: "d",
    })
    await p4

    // 5) global install with projectPath unmounts during refresh (L438)
    const h5 = renderHook(() => useExternalControlWriterPlugin("/p5"))
    await waitFor(() => expect(h5.result.current.writerPluginStatus).not.toBeNull())
    const refresh5 = createDeferred<WriterPluginStatus>()
    mocks.installGlobalWriterPlugin.mockResolvedValueOnce({
      ok: true,
      pluginName: "p",
      pluginVersion: "1",
      installPath: "/g",
      enabled: false,
      disabled: true,
      writtenFiles: [],
      unchangedFiles: [],
      enableCommand: "e",
      disableCommand: "d",
    })
    mocks.getWriterPluginStatus.mockReturnValueOnce(refresh5.promise)
    const p5 = h5.result.current.handleInstallGlobalWriterPlugin()
    await waitFor(() => expect(mocks.installGlobalWriterPlugin).toHaveBeenCalledTimes(2))
    h5.unmount()
    refresh5.resolve(VALID_PLUGIN_STATUS)
    await p5

    // 6) global install rejects after unmount (L449 false branch)
    const h6 = renderHook(() => useExternalControlWriterPlugin(null))
    const d6 = createDeferred<WriterPluginGlobalResult>()
    mocks.installGlobalWriterPlugin.mockReturnValueOnce(d6.promise)
    const p6 = h6.result.current.handleInstallGlobalWriterPlugin()
    h6.unmount()
    d6.reject(new Error("global unmount err"))
    await p6
  })

  it("initializes includeClaudeMd from status, honors explicit toggles, and resets on project switch", async () => {
    mocks.syncProjectWriterPlugin.mockResolvedValue({
      ok: true,
      pluginName: "niko-buddy-writer",
      pluginVersion: "1.0.0",
      projectPath: "/proj-claude",
      includeClaudeMd: true,
      writtenFiles: ["AGENTS.md"],
      unchangedFiles: [],
      agentsMdPreservedUserContent: true,
      parentCodeRepoWarning: null,
      status: VALID_PLUGIN_STATUS,
    })

    const { result, rerender } = renderHook(
      ({ p }: { p: string | null }) => useExternalControlWriterPlugin(p),
      { initialProps: { p: "/proj-claude" as string | null } },
    )
    await waitFor(() => {
      expect(result.current.includeClaudeMd).toBe(true)
    })

    // Sync passes initialized true
    await act(async () => {
      await result.current.handleSyncProjectWriterPlugin()
    })
    expect(mocks.syncProjectWriterPlugin).toHaveBeenLastCalledWith("/proj-claude", true)

    // Explicit toggle false -> sync passes false
    act(() => {
      result.current.setIncludeClaudeMd(false)
    })
    expect(result.current.includeClaudeMd).toBe(false)
    await act(async () => {
      await result.current.handleSyncProjectWriterPlugin()
    })
    expect(mocks.syncProjectWriterPlugin).toHaveBeenLastCalledWith("/proj-claude", false)

    // Explicit toggle true before pending status resolves -> late status load must not overwrite
    const pendingFalseStatus = createDeferred<WriterPluginStatus>()
    mocks.getWriterPluginStatus.mockReturnValueOnce(pendingFalseStatus.promise)
    rerender({ p: "/proj-pending" })
    expect(result.current.includeClaudeMd).toBe(false)
    act(() => {
      result.current.setIncludeClaudeMd(true)
    })
    await act(async () => {
      pendingFalseStatus.resolve({
        ...VALID_PLUGIN_STATUS,
        projectPath: "/proj-pending",
        projectHasClaudeMd: false,
      })
      await Promise.resolve()
    })
    expect(result.current.includeClaudeMd).toBe(true)

    // Explicit toggle true before pending status rejects -> rejection must not overwrite
    const pendingErr = createDeferred<WriterPluginStatus>()
    mocks.getWriterPluginStatus.mockReturnValueOnce(pendingErr.promise)
    rerender({ p: "/proj-err" })
    act(() => {
      result.current.setIncludeClaudeMd(true)
    })
    await act(async () => {
      pendingErr.reject(new Error("status err"))
      await Promise.resolve()
    })
    expect(result.current.includeClaudeMd).toBe(true)

    // Switching to null resets includeClaudeMd to false
    rerender({ p: null })
    expect(result.current.includeClaudeMd).toBe(false)
  })

  it("STD-005 回归：同步进行中切换项目，旧项目的成功/失败回调与全局安装刷新均不污染新项目状态", async () => {
    const statusA: WriterPluginStatus = { ...VALID_PLUGIN_STATUS, projectPath: "/proj-a", projectState: "needs_update" }
    const statusASynced: WriterPluginStatus = { ...VALID_PLUGIN_STATUS, projectPath: "/proj-a", projectState: "synced" }
    const statusB: WriterPluginStatus = { ...VALID_PLUGIN_STATUS, projectPath: "/proj-b", projectState: "not_synced" }

    mocks.getWriterPluginStatus.mockImplementation(async (p: string) =>
      p === "/proj-b" ? statusB : statusA,
    )

    const { result, rerender } = renderHook(
      ({ p }: { p: string | null }) => useExternalControlWriterPlugin(p),
      { initialProps: { p: "/proj-a" as string | null } },
    )
    await waitFor(() => expect(result.current.writerPluginStatus).toEqual(statusA))

    // 场景 1：/proj-a 同步返回成功时已切到 /proj-b，不得覆盖 status/feedback/busy
    const syncADeferred = createDeferred<WriterPluginSyncResult>()
    mocks.syncProjectWriterPlugin.mockReturnValueOnce(syncADeferred.promise)
    let pSyncA!: Promise<void>
    act(() => {
      pSyncA = result.current.handleSyncProjectWriterPlugin()
    })
    expect(result.current.pluginSyncBusy).toBe(true)

    rerender({ p: "/proj-b" })
    await waitFor(() => expect(result.current.writerPluginStatus).toEqual(statusB))
    expect(result.current.pluginSyncBusy).toBe(false)

    // 在 /proj-b 启动新的同步以验证旧 /proj-a finally 不会清掉 /proj-b 的 busy
    const syncBDeferred = createDeferred<WriterPluginSyncResult>()
    mocks.syncProjectWriterPlugin.mockReturnValueOnce(syncBDeferred.promise)
    let pSyncB!: Promise<void>
    act(() => {
      pSyncB = result.current.handleSyncProjectWriterPlugin()
    })
    expect(result.current.pluginSyncBusy).toBe(true)

    syncADeferred.resolve({
      ok: true,
      pluginName: "niko-buddy-writer",
      pluginVersion: "1.0.0",
      projectPath: "/proj-a",
      includeClaudeMd: true,
      writtenFiles: ["A.md"],
      unchangedFiles: [],
      agentsMdPreservedUserContent: true,
      parentCodeRepoWarning: null,
      status: statusASynced,
    })
    await act(async () => {
      await pSyncA
    })

    expect(result.current.writerPluginStatus).toEqual(statusB)
    expect(result.current.pluginFeedback).toBeNull()
    expect(result.current.pluginError).toBeNull()
    expect(result.current.pluginSyncBusy).toBe(true)

    // 结束 /proj-b 同步
    const statusBSynced: WriterPluginStatus = { ...statusB, projectState: "synced" }
    syncBDeferred.resolve({
      ok: true,
      pluginName: "niko-buddy-writer",
      pluginVersion: "1.0.0",
      projectPath: "/proj-b",
      includeClaudeMd: true,
      writtenFiles: ["B.md"],
      unchangedFiles: [],
      agentsMdPreservedUserContent: true,
      parentCodeRepoWarning: null,
      status: statusBSynced,
    })
    await act(async () => {
      await pSyncB
    })
    expect(result.current.writerPluginStatus).toEqual(statusBSynced)
    expect(result.current.pluginSyncBusy).toBe(false)

    // 场景 2：切回 /proj-a 后同步抛错晚于切到 /proj-b，不得写入 pluginError 或覆盖 statusB
    rerender({ p: "/proj-a" })
    await waitFor(() => expect(result.current.writerPluginStatus).toEqual(statusA))
    const syncAErrDeferred = createDeferred<WriterPluginSyncResult>()
    mocks.syncProjectWriterPlugin.mockReturnValueOnce(syncAErrDeferred.promise)
    let pSyncAErr!: Promise<void>
    act(() => {
      pSyncAErr = result.current.handleSyncProjectWriterPlugin()
    })
    expect(result.current.pluginSyncBusy).toBe(true)

    rerender({ p: "/proj-b" })
    await waitFor(() => expect(result.current.writerPluginStatus).toEqual(statusB))
    expect(result.current.pluginSyncBusy).toBe(false)

    syncAErrDeferred.reject(new Error("proj-a sync boom"))
    await act(async () => {
      await pSyncAErr
    })
    expect(result.current.writerPluginStatus).toEqual(statusB)
    expect(result.current.pluginError).toBeNull()
    expect(result.current.pluginFeedback).toBeNull()
    expect(result.current.pluginSyncBusy).toBe(false)

    // 场景 3：全局安装刷新挂起期间切换项目，旧项目的刷新结果不覆盖新项目状态
    rerender({ p: "/proj-a" })
    await waitFor(() => expect(result.current.writerPluginStatus).toEqual(statusA))
    const staleRefresh = createDeferred<WriterPluginStatus>()
    mocks.installGlobalWriterPlugin.mockResolvedValueOnce({
      ok: true,
      pluginName: "niko-buddy-writer",
      pluginVersion: "1.0.0",
      installPath: "/g",
      enabled: false,
      disabled: true,
      writtenFiles: [],
      unchangedFiles: [],
      enableCommand: "en",
      disableCommand: "dis",
    })
    mocks.getWriterPluginStatus.mockImplementationOnce(() => staleRefresh.promise)
    let pGlobal!: Promise<void>
    act(() => {
      pGlobal = result.current.handleInstallGlobalWriterPlugin()
    })
    await waitFor(() => expect(mocks.installGlobalWriterPlugin).toHaveBeenCalledTimes(1))

    rerender({ p: "/proj-b" })
    await waitFor(() => expect(result.current.writerPluginStatus).toEqual(statusB))

    staleRefresh.resolve(statusASynced)
    await act(async () => {
      await pGlobal
    })
    expect(result.current.writerPluginStatus).toEqual(statusB)
  })
})

describe("useExternalControlAntigravity coverage", () => {
  it("covers copy timer reset/expiry, clipboard errors, write config busy/invalid token, and unmount guards", async () => {
    vi.useFakeTimers()
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {})
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })
    const onError = vi.fn()
    const onTokenStatus = vi.fn()

    const { result, unmount } = renderHook(() =>
      useExternalControlAntigravity({
        endpoint: undefined,
        running: false,
        onError,
        onTokenStatus,
      }),
    )

    // 连续两次复制触发 clearTimeout (L528) 并在 1500ms 后复位 copiedAntigravity (L529-531)
    await act(async () => {
      await result.current.copyAntigravityConfig()
    })
    expect(result.current.copiedAntigravity).toBe(true)
    expect(result.current.antigravityCopyWarning).toBe("stopped_and_masked")
    await act(async () => {
      await result.current.copyAntigravityConfig()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(result.current.copiedAntigravity).toBe(false)

    // 复制失败（挂载中 -> L534 true）
    writeText.mockRejectedValueOnce(new Error("clipboard denied"))
    await act(async () => {
      await result.current.copyAntigravityConfig()
    })
    expect(onError).toHaveBeenCalledWith("clipboard denied")

    // writeAntigravityConfig: busy 守卫 (L539) + 无效 tokenStatus (L547 false)
    const cfgHold = createDeferred<AntigravityMcpConfigWriteResult>()
    mocks.writeAntigravityMcpConfig.mockReturnValueOnce(cfgHold.promise)
    let pCfg!: Promise<void>
    act(() => {
      pCfg = result.current.writeAntigravityConfig()
    })
    await act(async () => {
      await result.current.writeAntigravityConfig()
    })
    expect(mocks.writeAntigravityMcpConfig).toHaveBeenCalledTimes(1)
    cfgHold.resolve({
      configPath: "/cfg.json",
      serverName: "niko-buddy",
      endpoint: "http://127.0.0.1:45871/mcp",
      profile: "writer-sub",
      tokenStatus: null as unknown as McpTokenStatus,
    })
    await act(async () => {
      await pCfg
    })
    expect(onTokenStatus).not.toHaveBeenCalled()

    // unmount 期间 copy resolve / copy reject / write resolve / write reject
    const copyOk = createDeferred<void>()
    writeText.mockReturnValueOnce(copyOk.promise)
    const pCopyOk = result.current.copyAntigravityConfig()

    const copyErr = createDeferred<void>()
    writeText.mockReturnValueOnce(copyErr.promise)
    const pCopyErr = result.current.copyAntigravityConfig()

    const writeOk = createDeferred<AntigravityMcpConfigWriteResult>()
    mocks.writeAntigravityMcpConfig.mockReturnValueOnce(writeOk.promise)
    const pWriteOk = result.current.writeAntigravityConfig()

    unmount()

    copyOk.resolve(undefined)
    copyErr.reject(new Error("clip unmounted"))
    writeOk.resolve({
      configPath: "/c",
      serverName: "s",
      endpoint: "e",
      profile: "writer-sub",
      tokenStatus: VALID_TOKEN_STATUS,
    })
    await Promise.all([pCopyOk, pCopyErr, pWriteOk])

    // write rejects after unmount (L551 false & L553 false)
    const h2 = renderHook(() =>
      useExternalControlAntigravity({
        endpoint: "http://127.0.0.1:45871/mcp",
        running: true,
        onError,
        onTokenStatus,
      }),
    )
    const writeErr = createDeferred<AntigravityMcpConfigWriteResult>()
    mocks.writeAntigravityMcpConfig.mockReturnValueOnce(writeErr.promise)
    const pWriteErr = h2.result.current.writeAntigravityConfig()
    h2.unmount()
    writeErr.reject(new Error("write unmounted"))
    await pWriteErr
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it("covers writeProjectAntigravityConfig empty path, single/dual profile, busy guard, error, and unmount guards", async () => {
    const onError = vi.fn()
    const onTokenStatus = vi.fn()
    const makeRes = (tokenStatus: McpTokenStatus): ProjectAntigravityMcpConfigWriteResult => ({
      projectPath: "/book/demo",
      gitignorePath: "/book/demo/.gitignore",
      gitignoreUpdated: true,
      registered: true,
      config: {
        configPath: "/book/demo/.agents/plugins/nb-local/mcp_config.json",
        serverName: "niko-buddy",
        endpoint: "http://127.0.0.1:45871/mcp",
        profile: "writer-sub",
        tokenStatus,
      },
    })

    // 空项目路径直接跳过
    const hEmpty = renderHook(() =>
      useExternalControlAntigravity({
        endpoint: "http://127.0.0.1:45871/mcp",
        running: true,
        projectPath: "   ",
        onError,
        onTokenStatus,
      }),
    )
    await act(async () => {
      await hEmpty.result.current.writeProjectAntigravityConfig()
    })
    expect(mocks.writeProjectAntigravityMcpConfig).not.toHaveBeenCalled()
    hEmpty.unmount()

    // 单档位写入成功并触发 onTokenStatus
    const h = renderHook(() =>
      useExternalControlAntigravity({
        endpoint: "http://127.0.0.1:45871/mcp",
        running: true,
        projectPath: "/book/demo",
        onError,
        onTokenStatus,
      }),
    )
    mocks.writeProjectAntigravityMcpConfig.mockResolvedValueOnce(makeRes(VALID_TOKEN_STATUS))
    await act(async () => {
      await h.result.current.writeProjectAntigravityConfig()
    })
    expect(mocks.writeProjectAntigravityMcpConfig).toHaveBeenLastCalledWith(
      "/book/demo",
      "writer-sub",
      { compact: true },
    )
    expect(onTokenStatus).toHaveBeenCalledWith(VALID_TOKEN_STATUS)
    expect(h.result.current.writeProjectConfigResult?.registered).toBe(true)

    // 双档位写入 + busy 防重入 + 无效 tokenStatus 不触发 onTokenStatus
    onTokenStatus.mockClear()
    act(() => {
      h.result.current.setAntigravityDualProfile(true)
    })
    const hold = createDeferred<ProjectAntigravityMcpConfigWriteResult>()
    mocks.writeProjectAntigravityMcpConfig.mockReturnValueOnce(hold.promise)
    let p1!: Promise<void>
    act(() => {
      p1 = h.result.current.writeProjectAntigravityConfig()
    })
    await act(async () => {
      await h.result.current.writeProjectAntigravityConfig()
    })
    expect(mocks.writeProjectAntigravityMcpConfig).toHaveBeenCalledTimes(2)
    expect(mocks.writeProjectAntigravityMcpConfig).toHaveBeenLastCalledWith(
      "/book/demo",
      "writer-sub",
      { dualProfile: true, compact: true },
    )
    hold.resolve(makeRes(null as unknown as McpTokenStatus))
    await act(async () => {
      await p1
    })
    expect(onTokenStatus).not.toHaveBeenCalled()

    // 失败写入 writeProjectConfigError
    mocks.writeProjectAntigravityMcpConfig.mockRejectedValueOnce(new Error("proj write boom"))
    await act(async () => {
      await h.result.current.writeProjectAntigravityConfig()
    })
    expect(h.result.current.writeProjectConfigError).toBe("proj write boom")

    // 卸载竞态：resolve / reject 不报错
    const lateOk = createDeferred<ProjectAntigravityMcpConfigWriteResult>()
    mocks.writeProjectAntigravityMcpConfig.mockReturnValueOnce(lateOk.promise)
    const pLateOk = h.result.current.writeProjectAntigravityConfig()
    h.unmount()
    lateOk.resolve(makeRes(VALID_TOKEN_STATUS))
    await pLateOk

    const hErr = renderHook(() =>
      useExternalControlAntigravity({
        endpoint: "http://127.0.0.1:45871/mcp",
        running: true,
        projectPath: "/book/demo",
        onError,
        onTokenStatus,
      }),
    )
    const lateErr = createDeferred<ProjectAntigravityMcpConfigWriteResult>()
    mocks.writeProjectAntigravityMcpConfig.mockReturnValueOnce(lateErr.promise)
    const pLateErr = hErr.result.current.writeProjectAntigravityConfig()
    hErr.unmount()
    lateErr.reject(new Error("late proj err"))
    await pLateErr
  })
})
