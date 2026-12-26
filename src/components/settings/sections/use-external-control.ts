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
  type AntigravityMcpConfigWriteResult,
  type McpScope,
  type McpServerStatus,
  type McpTokenStatus,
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
    toolCount: 118,
    compactToolCount: 29,
    descKey: "settings.sections.externalControl.antigravityProfileDescFullLegacy",
    descFallback:
      "Full legacy profile: exposes all 118 registered tools (29 core tools in ?compact=1 mode including C1 pipeline.run_chapter / pipeline.status / gate.run / chapter.batch, draft.accept / snapshot.commit under Full scope, knowledge.search / knowledge.read, web.search / web.read_page, plus tools.describe + tools.invoke on-demand discovery & dispatch; includes internal API pipelines, settings.* & mcp.set_port / mcp.sync_client_config administration tools, project lifecycle tools, 7-domain studio Steward tools, offline FTS5 reference packs, single-roundtrip bundles workflow.prepare_chapter_bundle / review.audit_bundle, L9 diagnostic & rollback review.l9_diagnose / draft.rollback_if_regressed, snapshot staging & commit, planning entity.upsert, Canon graph writes, and zero-LLM atomic read/planning tools).",
  },
  "writer-sub": {
    toolCount: 96,
    compactToolCount: 21,
    descKey: "settings.sections.externalControl.antigravityProfileDescWriterSub",
    descFallback:
      "Writer compact profile (Recommended): zero internal API pipelines, Draft-first by default with 96 tools under Project scope (21 core tools in ?compact=1; expands to 104 tools / 23 compact with draft.accept, snapshot.commit, canon.* formal writes, chapter.write_direct, memory.write & undo_last when Full scope is explicitly granted) — includes project.create / project.open / project.switch, entity.upsert, knowledge.search / knowledge.list / knowledge.read, web.search / web.read_page, workflow.next, workflow.prepare_chapter_bundle, workflow.settle_arc, context.prepare_write, 7-domain studio Steward tools, offline reference packs, review.l9_diagnose, draft.rollback_if_regressed, snapshot.stage_candidate, plus draft-safe writes chapter.write, draft.patch, outline.write, character.upsert, and zero-LLM planning writes (review gate write-back stays isolated to the reviewer profile).",
  },
  reviewer: {
    toolCount: 69,
    compactToolCount: 15,
    descKey: "settings.sections.externalControl.antigravityProfileDescReviewer",
    descFallback:
      "Reviewer profile: 68 read-only tools + draft.record_review (69 tools total; 15 core tools in ?compact=1 mode via tools.describe + tools.invoke) for isolated review — includes knowledge.search / knowledge.list / knowledge.read, web.search / web.read_page, workflow.next, review.audit_bundle, review.l9_diagnose, draft.list, draft.read, draft.diff, audit.longform_health, gate.check_mechanical, context.prepare_write, read-only studio Steward & reference pack tools, and draft.record_review (persists gate verdicts pending -> ready only; never accepts prose, writes plans, or switches active projects).",
  },
  architect: {
    toolCount: 84,
    compactToolCount: 22,
    descKey: "settings.sections.externalControl.antigravityProfileDescArchitect",
    descFallback:
      "Architect / outline profile: focused on book setup and arc planning (84 tools under Project scope, 22 core tools in ?compact=1; expands to 88 tools / 23 compact with snapshot.commit & canon.* graph writes under Full scope) — includes project.create / project.open / project.switch, entity.upsert, knowledge.search / knowledge.list / knowledge.read, web.search / web.read_page, workflow.next, workflow.prepare_chapter_bundle, workflow.settle_arc, director.check, audit.longform_health, context.prepare_write, planning/world/character Steward tools & offline reference packs, plus planning writes outline.write, character.upsert, director.upsert_world, director.commit_phase, rules.upsert_book_rules, compass.update, foreshadowing.upsert, and subplot.upsert (excludes chapter drafting and draft comparison/patching/review).",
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

export function useExternalControlAntigravity(options: {
  endpoint: string | undefined
  running: boolean
  onError: (msg: string) => void
  onTokenStatus: (status: McpTokenStatus) => void
}) {
  const { endpoint, running, onError, onTokenStatus } = options
  const [copiedAntigravity, setCopiedAntigravity] = useState(false)
  const [antigravityClientTab, setAntigravityClientTab] =
    useState<ExternalMcpClientTab>("antigravity")
  const [antigravityProfile, setAntigravityProfile] = useState<McpToolProfile>("writer-sub")
  const [antigravityDualProfile, setAntigravityDualProfile] = useState(false)
  const [antigravityCompactMode, setAntigravityCompactMode] = useState(true)
  const [antigravityCopyWarning, setAntigravityCopyWarning] = useState<
    "stopped_and_masked" | "masked" | null
  >(null)
  const [writeConfigBusy, setWriteConfigBusy] = useState(false)
  const [writeConfigResult, setWriteConfigResult] = useState<AntigravityMcpConfigWriteResult | null>(
    null,
  )
  const [writeConfigError, setWriteConfigError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const copiedAntigravityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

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
    setWriteConfigResult(null)
    setWriteConfigError(null)
  }, [])

  const selectAntigravityProfile = useCallback((profile: McpToolProfile) => {
    setAntigravityProfile(profile)
    setWriteConfigResult(null)
    setWriteConfigError(null)
    setAntigravityCopyWarning(null)
  }, [])

  const selectAntigravityDualProfile = useCallback((dual: boolean) => {
    setAntigravityDualProfile(dual)
    setWriteConfigResult(null)
    setWriteConfigError(null)
    setAntigravityCopyWarning(null)
  }, [])

  const selectAntigravityCompactMode = useCallback((compact: boolean) => {
    setAntigravityCompactMode(compact)
    setWriteConfigResult(null)
    setWriteConfigError(null)
    setAntigravityCopyWarning(null)
  }, [])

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
    onTokenStatus,
    writeConfigBusy,
  ])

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
    writeConfigBusy,
    writeConfigResult,
    writeConfigError,
    antigravityMcpSnippet,
    copyAntigravityConfig,
    writeAntigravityConfig,
    clearWriteConfigFeedback,
  }
}
