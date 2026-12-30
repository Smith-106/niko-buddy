// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { logger, toErrorMessage } from "@/lib/utils"
import { invokeTyped, type ProjectClientMcpConfigWriteResult } from "@/lib/tauri-ipc-contracts.generated"
import {
  getWriterPluginStatus,
  installGlobalWriterPlugin,
  isWriterPluginStatus,
  syncProjectWriterPlugin,
  type McpToolProfile,
  type WriterPluginStatus,
} from "@/lib/antigravity-acp-client"
import {
  getMcpServerStatus,
  getMcpServerTokenStatus,
  grantMcpSessionAuto,
  grantMcpSessionFull,
  inspectAntigravityMcpConfig,
  isMcpTokenStatus,
  revokeMcpSessionAuto,
  revokeMcpSessionFull,
  rotateMcpServerToken,
  setMcpServerPort,
  startMcpServer,
  stopMcpServer,
  writeAntigravityMcpConfig,
  writeProjectAntigravityMcpConfig,
  type AntigravityMcpConfigWriteResult,
  type McpScope,
  type McpServerStatus,
  type McpTokenStatus,
  type ProjectAntigravityMcpConfigWriteResult,
} from "@/commands/mcp-server"

const ANTIGRAVITY_PREFS_STORAGE_KEY =
  "niko-buddy.external-control.antigravity-prefs.v1"

interface PersistedAntigravityPrefs {
  dualProfile?: boolean
  compactMode?: boolean
  profile?: McpToolProfile
  clientTab?: ExternalMcpClientTab
}

const VALID_PROFILES = new Set<McpToolProfile>([
  "full-legacy",
  "writer-sub",
  "reviewer",
  "architect",
])

const VALID_CLIENT_TABS = new Set<ExternalMcpClientTab>([
  "antigravity",
  "claude-code",
  "codex",
  "cursor",
])

function readPersistedAntigravityPrefs(): PersistedAntigravityPrefs | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null
    const raw = window.localStorage.getItem(ANTIGRAVITY_PREFS_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const result: PersistedAntigravityPrefs = {}
    if (typeof parsed.dualProfile === "boolean") result.dualProfile = parsed.dualProfile
    if (typeof parsed.compactMode === "boolean") result.compactMode = parsed.compactMode
    if (typeof parsed.profile === "string" && VALID_PROFILES.has(parsed.profile as McpToolProfile)) {
      result.profile = parsed.profile as McpToolProfile
    }
    if (
      typeof parsed.clientTab === "string" &&
      VALID_CLIENT_TABS.has(parsed.clientTab as ExternalMcpClientTab)
    ) {
      result.clientTab = parsed.clientTab as ExternalMcpClientTab
    }
    return result
  } catch (err) {
    logger.warn("ExternalControl", "readPersistedAntigravityPrefs failed", {
      error: toErrorMessage(err),
    })
    return null
  }
}

function writePersistedAntigravityPrefs(prefs: PersistedAntigravityPrefs): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return
    window.localStorage.setItem(ANTIGRAVITY_PREFS_STORAGE_KEY, JSON.stringify(prefs))
  } catch (err) {
    logger.warn("ExternalControl", "writePersistedAntigravityPrefs failed", {
      error: toErrorMessage(err),
    })
  }
}

export const SCOPES: {
  value: McpScope
  labelKey: string
  fallback: string
  hintKey: string
  hintFallback: string
}[] = [
  {
    value: "read",
    labelKey: "settings.sections.externalControl.scopeRead",
    fallback: "Read only",
    hintKey: "settings.sections.externalControl.scopeReadHint",
    hintFallback:
      "Query tools only (projects, chapters, drafts, world, knowledge base, reference packs, and diagnostics). Nothing can be modified.",
  },
  {
    value: "settings",
    labelKey: "settings.sections.externalControl.scopeSettings",
    fallback: "Read + settings",
    hintKey: "settings.sections.externalControl.scopeSettingsHint",
    hintFallback:
      "Also allows settings.set, mcp.set_port, and mcp.sync_client_config. Every write is appended to the audit log and cannot be turned off.",
  },
  {
    value: "project",
    labelKey: "settings.sections.externalControl.scopeProject",
    fallback: "Read + project actions",
    hintKey: "settings.sections.externalControl.scopeProjectHint",
    hintFallback:
      "Also allows 45+ project tools (draft writing, gates, outline/world/character/timeline mutations, project lifecycle, export, and UI navigation). Prose output lands in drafts only.",
  },
  {
    value: "auto",
    labelKey: "settings.sections.externalControl.scopeAuto",
    fallback: "Auto orchestration (settings + project actions)",
    hintKey: "settings.sections.externalControl.scopeAutoHint",
    hintFallback:
      "Combines settings and project actions for end-to-end automated CLI workflows while keeping the Draft-first guardrail (never directly overwrites formal chapters or formal memory).",
  },
  {
    value: "full",
    labelKey: "settings.sections.externalControl.scopeFull",
    fallback: "Full write (includes direct chapter & memory edits)",
    hintKey: "settings.sections.externalControl.scopeFullHint",
    hintFallback:
      "Includes all Auto capabilities plus draft.accept, snapshot.commit, canon.* formal graph writes, chapter.write_direct, memory.write, and undo_last. Requires explicit confirmation; automatic snapshots and immutable audit logs remain enforced.",
  },
]

export const ANTIGRAVITY_PROFILE_META: Record<
  McpToolProfile,
  { toolCount: number; compactToolCount: number; descKey: string; descFallback: string }
> = {
  "full-legacy": {
    toolCount: 54,
    compactToolCount: 23,
    descKey: "settings.sections.externalControl.antigravityProfileDescFullLegacy",
    descFallback:
      "Full legacy profile: exposes all 54 domain-consolidated registered tools (23 core tools in ?compact=1 mode; includes settings.manage / mcp.admin under Settings scope, draft.accept / snapshot.commit / chapter.commit_bundle / canon.write under Full scope, workflow.prepare_chapter_bundle, review.audit_bundle, review.analyze, audit.read / audit.resolve, editorial.list_annotations / editorial.compile_patch_plan, planning.read / planning.upsert, world.read / world.upsert, character.read / character.upsert, rules.get / rules.upsert, gate.check, knowledge.query, web.fetch, skills.read, reference.query, creative.book_analysis_read / write, ops.read / ops.lease / ops.create_backup / ops.export_book, plus tools.describe + tools.invoke on-demand discovery & dispatch).",
  },
  "writer-sub": {
    toolCount: 47,
    compactToolCount: 16,
    descKey: "settings.sections.externalControl.antigravityProfileDescWriterSub",
    descFallback:
      "Writer compact profile (Recommended): zero internal API pipelines, Draft-first by default with 47 tools under Project scope (16 core tools in ?compact=1; expands to 51 tools with draft.accept, snapshot.commit, chapter.commit_bundle & canon.write when Full scope is explicitly granted) — includes workflow.prepare_chapter_bundle, chapter.write, draft.read / draft.patch / draft.rollback_if_regressed / draft.archive, gate.check, review.audit_bundle, review.analyze, audit.read / audit.resolve, editorial.list_annotations / editorial.compile_patch_plan, planning.read / planning.upsert, world.read / world.upsert, character.read / character.upsert, rules.get / rules.upsert, review.update_anti_ai_rule, creative.book_analysis_read / write, ops.read / ops.lease / ops.create_backup / ops.export_book, and ui.navigate (isolates draft.record_review to Reviewer).",
  },
  reviewer: {
    toolCount: 27,
    compactToolCount: 12,
    descKey: "settings.sections.externalControl.antigravityProfileDescReviewer",
    descFallback:
      "Reviewer profile: 26 read-only tools + draft.record_review (27 tools total; 12 core tools in ?compact=1 mode via tools.describe + tools.invoke) for isolated review — includes app.info, project.state, workflow.next, workflow.prepare_chapter_bundle, chapter.read, draft.read, context.prepare_write, rules.get, gate.check, review.audit_bundle, review.analyze, audit.read, editorial.list_annotations, canon.query, outline.read, planning.read, world.read, character.read, knowledge.query, web.fetch, skills.read, reference.query, creative.book_analysis_read, ops.read, and draft.record_review (persists gate verdicts pending -> ready only; never accepts prose, writes plans, or switches active projects).",
  },
  architect: {
    toolCount: 40,
    compactToolCount: 15,
    descKey: "settings.sections.externalControl.antigravityProfileDescArchitect",
    descFallback:
      "Architect / outline profile: focused on book setup and arc planning (40 tools under Project scope, 15 core tools in ?compact=1; expands to 42 tools with snapshot.commit & canon.write under Full scope) — includes all 26 read-only tools plus project.manage, ui.navigate, workflow.settle_arc, rules.upsert, audit.resolve, ops.lease, snapshot.stage_candidate / snapshot.maintenance, outline.write, planning.upsert, world.upsert, character.upsert, and creative.book_analysis_write.",
  },
}

export type ExternalMcpClientTab = "antigravity" | "claude-code" | "codex" | "cursor"
export type ProjectSyncMcpClient = "claude-code" | "cursor"
export interface ExternalControlClientSyncContext { endpoint?: string; profile: McpToolProfile; dualProfile: boolean; compactMode: boolean; onTokenStatus?: (status: McpTokenStatus) => void }
let latestClientSyncCtx: ExternalControlClientSyncContext = { profile: "writer-sub", dualProfile: false, compactMode: true }
export function getExternalControlClientSyncContext(): ExternalControlClientSyncContext { return latestClientSyncCtx }
export async function syncProjectClientMcpConfig(params: { projectPath: string; client: ProjectSyncMcpClient; profile?: McpToolProfile; dualProfile?: boolean; compact?: boolean }): Promise<ProjectClientMcpConfigWriteResult> {
  const dualProfile = params.dualProfile ?? latestClientSyncCtx.dualProfile
  const compact = params.compact ?? latestClientSyncCtx.compactMode
  const profile = dualProfile ? "writer-sub" : (params.profile ?? latestClientSyncCtx.profile)
  const res = await invokeTyped("mcp_server_write_project_client_mcp_config", { projectPath: params.projectPath.trim(), client: params.client, profile, dualProfile, compact })
  if (isMcpTokenStatus(res?.tokenStatus)) latestClientSyncCtx.onTokenStatus?.(res.tokenStatus)
  return res
}

export function buildExternalClientMcpSnippet(
  client: ExternalMcpClientTab,
  endpoint: string | undefined,
  profile: McpToolProfile,
  dualProfile: boolean,
  compactMode: boolean,
): string {
  const baseEndpoint = endpoint ?? "http://127.0.0.1:45871/mcp"
  if (client === "antigravity") {
    return buildAntigravityMcpSnippet(endpoint, profile, dualProfile, compactMode)
  }
  const entries = dualProfile
    ? [
        {
          name: "niko-buddy-writer",
          url: buildProfiledEndpoint(baseEndpoint, "writer-sub", compactMode),
        },
        {
          name: "niko-buddy-reviewer",
          url: buildProfiledEndpoint(baseEndpoint, "reviewer", compactMode),
        },
      ]
    : [
        {
          name: "niko-buddy",
          url: buildProfiledEndpoint(baseEndpoint, profile, compactMode),
        },
      ]

  if (client === "codex") {
    return entries
      .map((item) =>
        [
          `[mcp_servers."${item.name}"]`,
          `url = "${item.url}"`,
          `http_headers = { Authorization = "Bearer <YOUR_BEARER_TOKEN>" }`,
          `tool_timeout_sec = 600`,
        ].join("\n"),
      )
      .join("\n\n")
  }

  const mcpServers: Record<string, Record<string, unknown>> = {}
  for (const item of entries) {
    mcpServers[item.name] =
      client === "claude-code"
        ? {
            type: "http",
            url: item.url,
            headers: { Authorization: "Bearer <YOUR_BEARER_TOKEN>" },
          }
        : {
            url: item.url,
            headers: { Authorization: "Bearer <YOUR_BEARER_TOKEN>" },
          }
  }
  return JSON.stringify({ mcpServers }, null, 2)
}

export function buildProfiledEndpoint(
  baseEndpoint: string,
  profile: McpToolProfile,
  compact = false,
): string {
  try {
    const url = new URL(baseEndpoint)
    url.searchParams.set("profile", profile)
    if (compact) {
      url.searchParams.set("compact", "1")
    } else {
      url.searchParams.delete("compact")
    }
    return url.toString()
  } catch (err) {
    logger.warn("ExternalControl", "buildProfiledEndpoint URL parse failed, falling back to concat", { error: toErrorMessage(err) })
    const separator = baseEndpoint.includes("?") ? "&" : "?"
    const compactSuffix = compact ? "&compact=1" : ""
    return `${baseEndpoint}${separator}profile=${encodeURIComponent(profile)}${compactSuffix}`
  }
}

interface McpMutationOptions {
  mountedRef: RefObject<boolean>
  setBusy: (busy: boolean) => void
  setError: (error: string | null) => void
  refresh: (options?: { preserveError?: boolean }) => Promise<void>
  refreshOnError?: boolean
  task: () => Promise<unknown>
}

async function executeMcpMutation(options: McpMutationOptions): Promise<void> {
  options.setBusy(true)
  options.setError(null)
  try {
    await options.task()
    if (options.mountedRef.current) {
      await options.refresh()
    }
  } catch (e) {
    if (options.mountedRef.current) options.setError(toErrorMessage(e))
    if (options.refreshOnError) {
      await options.refresh({ preserveError: true })
    }
  } finally {
    if (options.mountedRef.current) options.setBusy(false)
  }
}

function loadInitialServerState(
  isCancelled: () => boolean,
  mountedRef: RefObject<boolean>,
  handlers: {
    setStatus: (status: McpServerStatus) => void
    setWantScope: (scope: McpScope) => void
    setTokenStatus: (token: McpTokenStatus) => void
    setError: (error: string | null) => void
    setInitialStatusSettled: (settled: boolean) => void
  },
): void {
  void getMcpServerStatus().then(
    (next) => {
      if (isCancelled() || !mountedRef.current) return
      if (next && typeof next === "object") {
        handlers.setStatus(next)
        if (next.running) handlers.setWantScope(next.scope)
      }
      handlers.setError(null)
      handlers.setInitialStatusSettled(true)
    },
    (e: unknown) => {
      logger.warn("ExternalControl", "getMcpServerStatus initial load failed", { error: toErrorMessage(e) })
      if (isCancelled() || !mountedRef.current) return
      handlers.setError(toErrorMessage(e))
      handlers.setInitialStatusSettled(true)
    },
  )
  void Promise.resolve(getMcpServerTokenStatus()).then(
    (nextToken) => {
      if (isCancelled() || !mountedRef.current) return
      if (isMcpTokenStatus(nextToken)) {
        handlers.setTokenStatus(nextToken)
      }
    },
    (err: unknown) => {
      // 脱敏凭据状态探测失败不阻塞主状态渲染。
      logger.warn("ExternalControl", "getMcpServerTokenStatus probe failed", { error: toErrorMessage(err) })
    },
  )
}

async function refreshMcpServerState(
  mountedRef: RefObject<boolean>,
  handlers: {
    setStatus: (status: McpServerStatus) => void
    setWantScope: (scope: McpScope) => void
    setTokenStatus: (token: McpTokenStatus) => void
    setError: (error: string | null) => void
  },
  options?: { preserveError?: boolean },
): Promise<void> {
  try {
    const [next, nextTokenStatus] = await Promise.all([
      getMcpServerStatus(),
      Promise.resolve(getMcpServerTokenStatus()).catch((err: unknown) => { logger.warn("ExternalControl", "refresh token status probe failed", { error: toErrorMessage(err) }); return null }),
    ])
    if (!mountedRef.current) return
    if (next && typeof next === "object") {
      handlers.setStatus(next)
      if (next.running) handlers.setWantScope(next.scope)
    }
    if (isMcpTokenStatus(nextTokenStatus)) handlers.setTokenStatus(nextTokenStatus)
    if (!options?.preserveError) handlers.setError(null)
  } catch (e) {
    if (!mountedRef.current) return
    handlers.setError(toErrorMessage(e))
  }
}

export function useExternalControlServer() {
  const [status, setStatus] = useState<McpServerStatus | null>(null)
  const [tokenStatus, setTokenStatus] = useState<McpTokenStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 首轮 mcp_server_status 查询完成后再放行受信任根目录加载，确保现有状态错误处理与顺序不变。
  const [initialStatusSettled, setInitialStatusSettled] = useState(false)
  // 停止状态下先记住用户想要的权限域，下次启动时带上去。
  const [wantScope, setWantScope] = useState<McpScope>("read")
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const running = status?.running ?? false
  /** 界面上应显示的权限域：运行中读真实状态，停止时显示待生效的意图。 */
  const currentScope: McpScope = running ? (status?.scope ?? "read") : wantScope

  const refresh = useCallback(
    (options?: { preserveError?: boolean }) =>
      refreshMcpServerState(
        mountedRef,
        { setStatus, setWantScope, setTokenStatus, setError },
        options,
      ),
    [],
  )

  useEffect(() => {
    let cancelled = false
    loadInitialServerState(() => cancelled, mountedRef, {
      setStatus,
      setWantScope,
      setTokenStatus,
      setError,
      setInitialStatusSettled,
    })
    return () => {
      cancelled = true
    }
  }, [])

  const runMutation = useCallback(
    (task: () => Promise<unknown>, refreshOnError = false) =>
      executeMcpMutation({ mountedRef, setBusy, setError, refresh, refreshOnError, task }),
    [refresh],
  )

  /** 逐会话授予 / 吊销完整写入（`full`）。 */
  const toggleFull = useCallback(
    (sessionId: string, grant: boolean) =>
      runMutation(() => (grant ? grantMcpSessionFull(sessionId) : revokeMcpSessionFull(sessionId))),
    [runMutation],
  )

  /** 逐会话授予 / 吊销自动编排（`auto`）。 */
  const toggleAuto = useCallback(
    (sessionId: string, grant: boolean) =>
      runMutation(() => (grant ? grantMcpSessionAuto(sessionId) : revokeMcpSessionAuto(sessionId))),
    [runMutation],
  )

  const toggle = useCallback(
    (next: boolean) => runMutation(() => (next ? startMcpServer(wantScope) : stopMcpServer()), true),
    [runMutation, wantScope],
  )

  /** 切换权限域；服务端在跑时立即重启，没在跑时只记住意图。 */
  const changeScope = useCallback(
    async (next: McpScope) => {
      if (next === currentScope) return
      setWantScope(next)
      if (!running) return
      await runMutation(() => startMcpServer(next), true)
    },
    [currentScope, runMutation, running],
  )

  const rotateToken = useCallback(
    () =>
      runMutation(async () => {
        const nextToken = await rotateMcpServerToken()
        if (mountedRef.current && isMcpTokenStatus(nextToken)) setTokenStatus(nextToken)
      }, true),
    [runMutation],
  )

  /** 修改并持久化本地回环监听端口（运行中自动事务性切换并刷新状态与配置片段）。 */
  const changePort = useCallback(
    (port: number) =>
      runMutation(async () => {
        const nextStatus = await setMcpServerPort(port)
        if (mountedRef.current && nextStatus && typeof nextStatus === "object") {
          setStatus(nextStatus)
        }
      }, true),
    [runMutation],
  )

  return {
    status,
    tokenStatus,
    setTokenStatus,
    busy,
    error,
    setError,
    initialStatusSettled,
    running,
    currentScope,
    refresh,
    toggleFull,
    toggleAuto,
    toggle,
    changeScope,
    changePort,
    rotateToken,
  }
}

async function refreshWriterPluginStatusSafely(
  projectPath: string,
  mountedRef: RefObject<boolean>,
  setWriterPluginStatus: (status: WriterPluginStatus | null) => void,
  isStale: () => boolean,
): Promise<void> {
  try {
    const next = await getWriterPluginStatus(projectPath)
    if (!mountedRef.current || isStale()) return
    if (isWriterPluginStatus(next)) {
      setWriterPluginStatus(next)
    }
  } catch (err) {
    logger.warn("ExternalControl", "refreshWriterPluginStatusSafely failed", { error: toErrorMessage(err) })
  }
}

export function useExternalControlWriterPlugin(projectPath: string | null) {
  const { t } = useTranslation()
  const [writerPluginStatus, setWriterPluginStatus] = useState<WriterPluginStatus | null>(null)
  const [includeClaudeMd, setIncludeClaudeMdState] = useState(false)
  const [pluginSyncBusy, setPluginSyncBusy] = useState(false)
  const [pluginGlobalBusy, setPluginGlobalBusy] = useState(false)
  const [pluginFeedback, setPluginFeedback] = useState<string | null>(null)
  const [pluginError, setPluginError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const includeClaudeMdTouchedRef = useRef(false)
  const projectEpochRef = useRef(0)

  const setIncludeClaudeMd = useCallback((next: boolean) => {
    includeClaudeMdTouchedRef.current = true
    setIncludeClaudeMdState(next)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // 仅当存在已打开小说项目时才查询写作插件状态，避免无项目场景发出额外 invoke。
  useEffect(() => {
    const epoch = ++projectEpochRef.current
    includeClaudeMdTouchedRef.current = false
    setPluginSyncBusy(false)
    if (!projectPath) {
      setWriterPluginStatus(null)
      setIncludeClaudeMdState(false)
      setPluginFeedback(null)
      setPluginError(null)
      return
    }
    let cancelled = false
    setIncludeClaudeMdState(false)
    setPluginFeedback(null)
    setPluginError(null)
    void getWriterPluginStatus(projectPath).then(
      (raw) => {
        if (cancelled || !mountedRef.current || epoch !== projectEpochRef.current) return
        const validStatus = isWriterPluginStatus(raw) ? raw : null
        setWriterPluginStatus(validStatus)
        if (!includeClaudeMdTouchedRef.current) {
          setIncludeClaudeMdState(validStatus?.projectHasClaudeMd ?? false)
        }
      },
      (err: unknown) => {
        logger.warn("ExternalControl", "getWriterPluginStatus failed", { error: toErrorMessage(err) })
        if (cancelled || !mountedRef.current || epoch !== projectEpochRef.current) return
        setWriterPluginStatus(null)
        if (!includeClaudeMdTouchedRef.current) {
          setIncludeClaudeMdState(false)
        }
      },
    )
    return () => {
      cancelled = true
    }
  }, [projectPath])

  const handleSyncProjectWriterPlugin = useCallback(async () => {
    if (!projectPath || pluginSyncBusy) return
    const epoch = projectEpochRef.current
    const isStale = () => epoch !== projectEpochRef.current
    setPluginSyncBusy(true)
    setPluginFeedback(null)
    setPluginError(null)
    try {
      const res = await syncProjectWriterPlugin(projectPath, includeClaudeMd)
      if (!mountedRef.current || isStale()) return
      if (isWriterPluginStatus(res?.status)) {
        setWriterPluginStatus(res.status)
      } else {
        await refreshWriterPluginStatusSafely(projectPath, mountedRef, setWriterPluginStatus, isStale)
      }
      if (!mountedRef.current || isStale()) return
      setPluginFeedback(
        t("settings.sections.externalControl.writerPluginSyncSuccess", {
          defaultValue:
            "Synced project writer agent config ({{written}} written, {{unchanged}} unchanged).",
          written: res?.writtenFiles?.length ?? 0,
          unchanged: res?.unchangedFiles?.length ?? 0,
        }),
      )
    } catch (e) {
      if (mountedRef.current && !isStale()) setPluginError(toErrorMessage(e))
    } finally {
      if (mountedRef.current && !isStale()) setPluginSyncBusy(false)
    }
  }, [includeClaudeMd, pluginSyncBusy, projectPath, t])

  const handleInstallGlobalWriterPlugin = useCallback(async () => {
    if (pluginGlobalBusy) return
    const epoch = projectEpochRef.current
    const isStale = () => epoch !== projectEpochRef.current
    setPluginGlobalBusy(true)
    setPluginFeedback(null)
    setPluginError(null)
    try {
      const res = await installGlobalWriterPlugin(false)
      if (!mountedRef.current) return
      if (projectPath && !isStale()) {
        await refreshWriterPluginStatusSafely(projectPath, mountedRef, setWriterPluginStatus, isStale)
      }
      if (!mountedRef.current) return
      setPluginFeedback(
        t("settings.sections.externalControl.writerPluginGlobalSuccess", {
          defaultValue:
            "Installed disabled global plugin at {{path}}. Enable: {{enableCmd}}; disable: {{disableCmd}}.",
          path: res.installPath,
          enableCmd: res.enableCommand || "agy plugin enable niko-buddy-writer",
          disableCmd: res.disableCommand || "agy plugin disable niko-buddy-writer",
        }),
      )
    } catch (e) {
      if (mountedRef.current) setPluginError(toErrorMessage(e))
    } finally {
      if (mountedRef.current) setPluginGlobalBusy(false)
    }
  }, [pluginGlobalBusy, projectPath, t])

  return {
    writerPluginStatus,
    includeClaudeMd,
    setIncludeClaudeMd,
    pluginSyncBusy,
    pluginGlobalBusy,
    pluginFeedback,
    pluginError,
    handleSyncProjectWriterPlugin,
    handleInstallGlobalWriterPlugin,
  }
}

function buildAntigravityMcpSnippet(
  endpoint: string | undefined,
  antigravityProfile: McpToolProfile,
  antigravityDualProfile: boolean,
  antigravityCompactMode: boolean,
): string {
  const baseEndpoint = endpoint ?? "http://127.0.0.1:45871/mcp"
  if (antigravityDualProfile) {
    return JSON.stringify(
      {
        mcpServers: {
          "niko-buddy-writer": {
            serverUrl: buildProfiledEndpoint(baseEndpoint, "writer-sub", antigravityCompactMode),
            headers: { Authorization: "Bearer <YOUR_BEARER_TOKEN>" },
            timeoutSeconds: 600,
          },
          "niko-buddy-reviewer": {
            serverUrl: buildProfiledEndpoint(baseEndpoint, "reviewer", antigravityCompactMode),
            headers: { Authorization: "Bearer <YOUR_BEARER_TOKEN>" },
            timeoutSeconds: 600,
          },
        },
      },
      null,
      2,
    )
  }
  const profiledEndpoint = buildProfiledEndpoint(
    baseEndpoint,
    antigravityProfile,
    antigravityCompactMode,
  )
  return JSON.stringify(
    {
      mcpServers: {
        "niko-buddy": {
          serverUrl: profiledEndpoint,
          headers: { Authorization: "Bearer <YOUR_BEARER_TOKEN>" },
          timeoutSeconds: 600,
        },
      },
    },
    null,
    2,
  )
}

function useProjectAntigravityConfigWriter(options: {
  projectPath: string | null
  antigravityProfile: McpToolProfile
  antigravityDualProfile: boolean
  antigravityCompactMode: boolean
  mountedRef: RefObject<boolean>
  onTokenStatus: (status: McpTokenStatus) => void
}) {
  const {
    projectPath,
    antigravityProfile,
    antigravityDualProfile,
    antigravityCompactMode,
    mountedRef,
    onTokenStatus,
  } = options
  const [writeProjectConfigBusy, setWriteProjectConfigBusy] = useState(false)
  const [writeProjectConfigResult, setWriteProjectConfigResult] =
    useState<ProjectAntigravityMcpConfigWriteResult | null>(null)
  const [writeProjectConfigError, setWriteProjectConfigError] = useState<string | null>(null)

  const clearProjectWriteConfigFeedback = useCallback(() => {
    setWriteProjectConfigResult(null)
    setWriteProjectConfigError(null)
  }, [])

  const writeProjectAntigravityConfig = useCallback(async () => {
    const trimmed = projectPath?.trim()
    if (!trimmed || writeProjectConfigBusy) return
    setWriteProjectConfigBusy(true)
    setWriteProjectConfigResult(null)
    setWriteProjectConfigError(null)
    try {
      const res = antigravityDualProfile
        ? await writeProjectAntigravityMcpConfig(trimmed, "writer-sub", {
            dualProfile: true,
            compact: antigravityCompactMode,
          })
        : await writeProjectAntigravityMcpConfig(trimmed, antigravityProfile, {
            compact: antigravityCompactMode,
          })
      if (!mountedRef.current) return
      setWriteProjectConfigResult(res)
      if (isMcpTokenStatus(res?.config?.tokenStatus)) {
        onTokenStatus(res.config.tokenStatus)
      }
    } catch (e) {
      if (mountedRef.current) setWriteProjectConfigError(toErrorMessage(e))
    } finally {
      if (mountedRef.current) setWriteProjectConfigBusy(false)
    }
  }, [
    antigravityCompactMode,
    antigravityDualProfile,
    antigravityProfile,
    mountedRef,
    onTokenStatus,
    projectPath,
    writeProjectConfigBusy,
  ])

  return {
    writeProjectConfigBusy,
    writeProjectConfigResult,
    writeProjectConfigError,
    clearProjectWriteConfigFeedback,
    writeProjectAntigravityConfig,
  }
}

function useGlobalAntigravityConfigWriter(options: {
  antigravityProfile: McpToolProfile
  antigravityDualProfile: boolean
  antigravityCompactMode: boolean
  mountedRef: RefObject<boolean>
  onTokenStatus: (status: McpTokenStatus) => void
}) {
  const {
    antigravityProfile,
    antigravityDualProfile,
    antigravityCompactMode,
    mountedRef,
    onTokenStatus,
  } = options
  const [writeConfigBusy, setWriteConfigBusy] = useState(false)
  const writeConfigBusyRef = useRef(false)
  const [writeConfigResult, setWriteConfigResult] = useState<AntigravityMcpConfigWriteResult | null>(
    null,
  )
  const [writeConfigError, setWriteConfigError] = useState<string | null>(null)
  const [pendingSingleOverwriteConfirm, setPendingSingleOverwriteConfirm] = useState(false)

  const clearGlobalWriteConfigFeedback = useCallback(() => {
    setWriteConfigResult(null)
    setWriteConfigError(null)
    setPendingSingleOverwriteConfirm(false)
  }, [])

  const executeWriteAntigravityConfig = useCallback(async () => {
    setWriteConfigResult(null)
    setWriteConfigError(null)
    setPendingSingleOverwriteConfirm(false)
    try {
      const res = antigravityDualProfile
        ? await writeAntigravityMcpConfig("writer-sub", {
            dualProfile: true,
            compact: antigravityCompactMode,
          })
        : await writeAntigravityMcpConfig(antigravityProfile, {
            compact: antigravityCompactMode,
          })
      if (!mountedRef.current) return
      setWriteConfigResult(res)
      if (isMcpTokenStatus(res?.tokenStatus)) {
        onTokenStatus(res.tokenStatus)
      }
    } catch (e) {
      if (mountedRef.current) setWriteConfigError(toErrorMessage(e))
    } finally {
      writeConfigBusyRef.current = false
      if (mountedRef.current) setWriteConfigBusy(false)
    }
  }, [
    antigravityCompactMode,
    antigravityDualProfile,
    antigravityProfile,
    mountedRef,
    onTokenStatus,
  ])

  const writeAntigravityConfig = useCallback(async () => {
    if (writeConfigBusyRef.current) return
    writeConfigBusyRef.current = true
    setWriteConfigBusy(true)
    // Issue #71：单配置模式写入前探测磁盘现有配置；若已存在双配置隔离（含 niko-buddy-reviewer），
    // 先弹窗/内联确认，防止静默覆盖导致独立审校通道丢失。
    if (!antigravityDualProfile) {
      try {
        const inspected = await inspectAntigravityMcpConfig()
        if (!mountedRef.current) {
          writeConfigBusyRef.current = false
          return
        }
        if (inspected && (inspected.isDualProfile || inspected.hasReviewerEntry)) {
          setWriteConfigResult(null)
          setWriteConfigError(null)
          setPendingSingleOverwriteConfirm(true)
          writeConfigBusyRef.current = false
          setWriteConfigBusy(false)
          return
        }
      } catch (err) {
        logger.warn("ExternalControl", "inspectAntigravityMcpConfig probe failed before write", {
          error: toErrorMessage(err),
        })
      }
    }
    await executeWriteAntigravityConfig()
  }, [antigravityDualProfile, executeWriteAntigravityConfig, mountedRef])

  const confirmSingleOverwriteWrite = useCallback(async () => {
    if (writeConfigBusyRef.current) return
    writeConfigBusyRef.current = true
    setWriteConfigBusy(true)
    await executeWriteAntigravityConfig()
  }, [executeWriteAntigravityConfig])

  const cancelSingleOverwriteWrite = useCallback(() => {
    setPendingSingleOverwriteConfirm(false)
  }, [])

  return {
    writeConfigBusy,
    writeConfigResult,
    writeConfigError,
    pendingSingleOverwriteConfirm,
    clearGlobalWriteConfigFeedback,
    writeAntigravityConfig,
    confirmSingleOverwriteWrite,
    cancelSingleOverwriteWrite,
  }
}

function useAntigravityPreferences(
  mountedRef: RefObject<boolean>,
  onResetFeedback: () => void,
) {
  const initialPrefsRef = useRef<PersistedAntigravityPrefs | null | undefined>(undefined)
  if (initialPrefsRef.current === undefined) {
    initialPrefsRef.current = readPersistedAntigravityPrefs()
  }
  const initialPrefs = initialPrefsRef.current
  const [antigravityClientTab, setAntigravityClientTabState] = useState<ExternalMcpClientTab>(
    initialPrefs?.clientTab ?? "antigravity",
  )
  const [antigravityProfile, setAntigravityProfile] = useState<McpToolProfile>(
    initialPrefs?.profile ?? "writer-sub",
  )
  const [antigravityDualProfile, setAntigravityDualProfile] = useState<boolean>(
    initialPrefs?.dualProfile ?? false,
  )
  const [antigravityCompactMode, setAntigravityCompactMode] = useState<boolean>(
    initialPrefs?.compactMode ?? true,
  )
  const userTouchedPrefsRef = useRef(initialPrefs !== null)

  // Issue #71：首次挂载且 localStorage 尚无记录时，静默探测全局 mcp_config.json；
  // 若磁盘已配置双配置隔离，自动将 UI 初始化为双配置模式，避免回弹到单服务。
  useEffect(() => {
    if (userTouchedPrefsRef.current) return
    let cancelled = false
    void Promise.resolve(inspectAntigravityMcpConfig()).then(
      (inspected) => {
        if (cancelled || !mountedRef.current || userTouchedPrefsRef.current || !inspected) return
        if (inspected.isDualProfile || inspected.hasReviewerEntry) {
          setAntigravityDualProfile(true)
          if (typeof inspected.compact === "boolean") {
            setAntigravityCompactMode(inspected.compact)
          }
        }
      },
      (err: unknown) => {
        logger.warn("ExternalControl", "inspectAntigravityMcpConfig initial probe failed", {
          error: toErrorMessage(err),
        })
      },
    )
    return () => {
      cancelled = true
    }
  }, [mountedRef])

  // 用户修改任一配置偏好后持久化至 localStorage，刷新/重开设置页自动记忆。
  useEffect(() => {
    if (!userTouchedPrefsRef.current) return
    writePersistedAntigravityPrefs({
      dualProfile: antigravityDualProfile,
      compactMode: antigravityCompactMode,
      profile: antigravityProfile,
      clientTab: antigravityClientTab,
    })
  }, [
    antigravityClientTab,
    antigravityCompactMode,
    antigravityDualProfile,
    antigravityProfile,
  ])

  const selectAntigravityClientTab = useCallback((tab: ExternalMcpClientTab) => {
    userTouchedPrefsRef.current = true
    setAntigravityClientTabState(tab)
  }, [])

  const selectAntigravityProfile = useCallback(
    (profile: McpToolProfile) => {
      userTouchedPrefsRef.current = true
      setAntigravityProfile(profile)
      onResetFeedback()
    },
    [onResetFeedback],
  )

  const selectAntigravityDualProfile = useCallback(
    (dual: boolean) => {
      userTouchedPrefsRef.current = true
      setAntigravityDualProfile(dual)
      onResetFeedback()
    },
    [onResetFeedback],
  )

  const selectAntigravityCompactMode = useCallback(
    (compact: boolean) => {
      userTouchedPrefsRef.current = true
      setAntigravityCompactMode(compact)
      onResetFeedback()
    },
    [onResetFeedback],
  )

  return {
    antigravityClientTab,
    antigravityProfile,
    antigravityDualProfile,
    antigravityCompactMode,
    selectAntigravityClientTab,
    selectAntigravityProfile,
    selectAntigravityDualProfile,
    selectAntigravityCompactMode,
  }
}

export function useExternalControlAntigravity(options: {
  endpoint: string | undefined
  running: boolean
  projectPath?: string | null
  onError: (msg: string) => void
  onTokenStatus: (status: McpTokenStatus) => void
}) {
  const { endpoint, running, projectPath = null, onError, onTokenStatus } = options
  const mountedRef = useRef(true)
  const copiedAntigravityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const resetFeedbackRef = useRef<() => void>(() => {})
  const [copiedAntigravity, setCopiedAntigravity] = useState(false)
  const [antigravityCopyWarning, setAntigravityCopyWarning] = useState<
    "stopped_and_masked" | "masked" | null
  >(null)
  const invokeResetFeedback = useCallback(() => {
    resetFeedbackRef.current()
  }, [])
  const {
    antigravityClientTab,
    antigravityProfile,
    antigravityDualProfile,
    antigravityCompactMode,
    selectAntigravityClientTab,
    selectAntigravityProfile,
    selectAntigravityDualProfile,
    selectAntigravityCompactMode,
  } = useAntigravityPreferences(mountedRef, invokeResetFeedback)
  latestClientSyncCtx = { endpoint, profile: antigravityProfile, dualProfile: antigravityDualProfile, compactMode: antigravityCompactMode, onTokenStatus }

  const globalWriter = useGlobalAntigravityConfigWriter({
    antigravityProfile,
    antigravityDualProfile,
    antigravityCompactMode,
    mountedRef,
    onTokenStatus,
  })
  const projectWriter = useProjectAntigravityConfigWriter({
    projectPath,
    antigravityProfile,
    antigravityDualProfile,
    antigravityCompactMode,
    mountedRef,
    onTokenStatus,
  })
  const { clearGlobalWriteConfigFeedback } = globalWriter
  const { clearProjectWriteConfigFeedback } = projectWriter

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copiedAntigravityTimerRef.current !== null) {
        clearTimeout(copiedAntigravityTimerRef.current)
        copiedAntigravityTimerRef.current = null
      }
    }
  }, [])

  const clearWriteConfigFeedback = useCallback(() => {
    clearGlobalWriteConfigFeedback()
    clearProjectWriteConfigFeedback()
  }, [clearGlobalWriteConfigFeedback, clearProjectWriteConfigFeedback])

  resetFeedbackRef.current = () => {
    clearWriteConfigFeedback()
    setAntigravityCopyWarning(null)
  }

  const switchToDualAndCancelOverwrite = useCallback(() => {
    selectAntigravityDualProfile(true)
  }, [selectAntigravityDualProfile])

  const antigravityMcpSnippet = useMemo(
    () =>
      buildExternalClientMcpSnippet(
        antigravityClientTab,
        endpoint,
        antigravityProfile,
        antigravityDualProfile,
        antigravityCompactMode,
      ),
    [antigravityClientTab, antigravityCompactMode, antigravityDualProfile, antigravityProfile, endpoint],
  )

  const copyAntigravityConfig = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(antigravityMcpSnippet)
      if (!mountedRef.current) return
      setCopiedAntigravity(true)
      setAntigravityCopyWarning(!running ? "stopped_and_masked" : "masked")
      if (copiedAntigravityTimerRef.current !== null) clearTimeout(copiedAntigravityTimerRef.current)
      copiedAntigravityTimerRef.current = setTimeout(() => {
        copiedAntigravityTimerRef.current = null
        if (mountedRef.current) setCopiedAntigravity(false)
      }, 1500)
    } catch (e) {
      if (mountedRef.current) onError(toErrorMessage(e))
    }
  }, [antigravityMcpSnippet, onError, running])

  return {
    copiedAntigravity,
    antigravityClientTab,
    setAntigravityClientTab: selectAntigravityClientTab,
    antigravityProfile,
    setAntigravityProfile: selectAntigravityProfile,
    antigravityDualProfile,
    setAntigravityDualProfile: selectAntigravityDualProfile,
    antigravityCompactMode,
    setAntigravityCompactMode: selectAntigravityCompactMode,
    antigravityCopyWarning,
    writeConfigBusy: globalWriter.writeConfigBusy,
    writeConfigResult: globalWriter.writeConfigResult,
    writeConfigError: globalWriter.writeConfigError,
    pendingSingleOverwriteConfirm: globalWriter.pendingSingleOverwriteConfirm,
    writeProjectConfigBusy: projectWriter.writeProjectConfigBusy,
    writeProjectConfigResult: projectWriter.writeProjectConfigResult,
    writeProjectConfigError: projectWriter.writeProjectConfigError,
    antigravityMcpSnippet,
    copyAntigravityConfig,
    writeAntigravityConfig: globalWriter.writeAntigravityConfig,
    confirmSingleOverwriteWrite: globalWriter.confirmSingleOverwriteWrite,
    cancelSingleOverwriteWrite: globalWriter.cancelSingleOverwriteWrite,
    switchToDualAndCancelOverwrite,
    writeProjectAntigravityConfig: projectWriter.writeProjectAntigravityConfig,
    clearWriteConfigFeedback,
  }
}
