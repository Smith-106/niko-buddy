// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { logger, toErrorMessage } from "@/lib/utils"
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
    toolCount: 130,
    compactToolCount: 29,
    descKey: "settings.sections.externalControl.antigravityProfileDescFullLegacy",
    descFallback:
      "Full legacy profile: exposes all 130 registered tools (29 core tools in ?compact=1 mode including C1 pipeline.run_chapter / pipeline.status / gate.run / chapter.batch, draft.accept / snapshot.commit / chapter.batch_import_verified under Full scope, draft.archive / projection.rebuild_community_summary / proposals.list / proposals.resolve, bulk.seed_planning_graph, creative.upsert_simulation / creative.upsert_style_engine / creative.* book-analysis tools, knowledge.search / knowledge.read, web.search / web.read_page, plus tools.describe + tools.invoke on-demand discovery & dispatch).",
  },
  "writer-sub": {
    toolCount: 107,
    compactToolCount: 21,
    descKey: "settings.sections.externalControl.antigravityProfileDescWriterSub",
    descFallback:
      "Writer compact profile (Recommended): zero internal API pipelines, Draft-first by default with 107 tools under Project scope (21 core tools in ?compact=1; expands to 116 tools with draft.accept, snapshot.commit, chapter.batch_import_verified, canon.* formal writes, chapter.write_direct, memory.write & undo_last when Full scope is explicitly granted) — includes draft.archive, projection.rebuild_community_summary, proposals.list / proposals.resolve, bulk.seed_planning_graph, creative.upsert_simulation / creative.upsert_style_engine / creative.* book-analysis tools, and draft-safe writing tools.",
  },
  reviewer: {
    toolCount: 72,
    compactToolCount: 15,
    descKey: "settings.sections.externalControl.antigravityProfileDescReviewer",
    descFallback:
      "Reviewer profile: 71 read-only tools + draft.record_review (72 tools total; 15 core tools in ?compact=1 mode via tools.describe + tools.invoke) for isolated review — includes proposals.list, knowledge.search / knowledge.list / knowledge.read, web.search / web.read_page, workflow.next, review.audit_bundle, review.l9_diagnose, draft.list, draft.read, draft.diff, audit.longform_health, gate.check_mechanical, context.prepare_write, read-only studio Steward, book-analysis read/compare & reference pack tools, and draft.record_review (persists gate verdicts pending -> ready only; never accepts prose, writes plans, or switches active projects).",
  },
  architect: {
    toolCount: 94,
    compactToolCount: 22,
    descKey: "settings.sections.externalControl.antigravityProfileDescArchitect",
    descFallback:
      "Architect / outline profile: focused on book setup and arc planning (94 tools under Project scope, 22 core tools in ?compact=1; expands to 98 tools with snapshot.commit & canon.* graph writes under Full scope) — includes projection.rebuild_community_summary, proposals.list / proposals.resolve, bulk.seed_planning_graph, creative.upsert_simulation / creative.upsert_style_engine / creative.* book-analysis tools, project lifecycle, and planning writes.",
  },
}

export type ExternalMcpClientTab = "antigravity" | "claude-code" | "codex" | "cursor"

function buildExternalClientMcpSnippet(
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
  const [writeConfigResult, setWriteConfigResult] = useState<AntigravityMcpConfigWriteResult | null>(
    null,
  )
  const [writeConfigError, setWriteConfigError] = useState<string | null>(null)

  const clearGlobalWriteConfigFeedback = useCallback(() => {
    setWriteConfigResult(null)
    setWriteConfigError(null)
  }, [])

  const writeAntigravityConfig = useCallback(async () => {
    if (writeConfigBusy) return
    setWriteConfigBusy(true)
    setWriteConfigResult(null)
    setWriteConfigError(null)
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
      if (mountedRef.current) setWriteConfigBusy(false)
    }
  }, [
    antigravityCompactMode,
    antigravityDualProfile,
    antigravityProfile,
    mountedRef,
    onTokenStatus,
    writeConfigBusy,
  ])

  return {
    writeConfigBusy,
    writeConfigResult,
    writeConfigError,
    clearGlobalWriteConfigFeedback,
    writeAntigravityConfig,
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
  const [copiedAntigravity, setCopiedAntigravity] = useState(false)
  const [antigravityClientTab, setAntigravityClientTab] =
    useState<ExternalMcpClientTab>("antigravity")
  const [antigravityProfile, setAntigravityProfile] = useState<McpToolProfile>("writer-sub")
  const [antigravityDualProfile, setAntigravityDualProfile] = useState(false)
  const [antigravityCompactMode, setAntigravityCompactMode] = useState(true)
  const [antigravityCopyWarning, setAntigravityCopyWarning] = useState<
    "stopped_and_masked" | "masked" | null
  >(null)
  const mountedRef = useRef(true)
  const copiedAntigravityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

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

  const selectAntigravityProfile = useCallback(
    (profile: McpToolProfile) => {
      setAntigravityProfile(profile)
      clearWriteConfigFeedback()
      setAntigravityCopyWarning(null)
    },
    [clearWriteConfigFeedback],
  )

  const selectAntigravityDualProfile = useCallback(
    (dual: boolean) => {
      setAntigravityDualProfile(dual)
      clearWriteConfigFeedback()
      setAntigravityCopyWarning(null)
    },
    [clearWriteConfigFeedback],
  )

  const selectAntigravityCompactMode = useCallback(
    (compact: boolean) => {
      setAntigravityCompactMode(compact)
      clearWriteConfigFeedback()
      setAntigravityCopyWarning(null)
    },
    [clearWriteConfigFeedback],
  )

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
    setAntigravityClientTab,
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
    writeProjectConfigBusy: projectWriter.writeProjectConfigBusy,
    writeProjectConfigResult: projectWriter.writeProjectConfigResult,
    writeProjectConfigError: projectWriter.writeProjectConfigError,
    antigravityMcpSnippet,
    copyAntigravityConfig,
    writeAntigravityConfig: globalWriter.writeAntigravityConfig,
    writeProjectAntigravityConfig: projectWriter.writeProjectAntigravityConfig,
    clearWriteConfigFeedback,
  }
}
