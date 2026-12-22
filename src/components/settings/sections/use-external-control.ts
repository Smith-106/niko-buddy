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
    hintFallback: "Query tools only. Nothing in the project or the settings can be changed.",
  },
  {
    value: "settings",
    labelKey: "settings.sections.externalControl.scopeSettings",
    fallback: "Read + settings",
    hintKey: "settings.sections.externalControl.scopeSettingsHint",
    hintFallback: "Also allows settings.set. Every write is appended to the project audit log.",
  },
  {
    value: "project",
    labelKey: "settings.sections.externalControl.scopeProject",
    fallback: "Read + project actions",
    hintKey: "settings.sections.externalControl.scopeProjectHint",
    hintFallback:
      "Also allows chapter.write, pipeline.run_chapter and gate.run. Output only ever lands in the draft area.",
  },
]

export const ANTIGRAVITY_PROFILE_META: Record<
  McpToolProfile,
  { toolCount: number; descKey: string; descFallback: string }
> = {
  "full-legacy": {
    toolCount: 98,
    descKey: "settings.sections.externalControl.antigravityProfileDescFullLegacy",
    descFallback:
      "Full legacy profile: exposes all 98 registered tools (including internal API pipelines, project lifecycle tools project.create / project.open / project.switch, 7-domain studio Steward tools, offline FTS5 reference pack tools reference.inspect_pack / reference.search_pack, zero-LLM atomic read & health tools workflow.next, foreshadowing.list, character.read, outline.read, style.exemplars, chapter.search, draft.diff, audit.longform_health, skills.list, skills.get, canon.facts_known_by, canon.episodes, deduction.list, deduction.read, plus draft.patch / draft.record_review, workflow.settle_arc, and planning writes).",
  },
  "writer-sub": {
    toolCount: 83,
    descKey: "settings.sections.externalControl.antigravityProfileDescWriterSub",
    descFallback:
      "Writer compact profile (Recommended): zero internal API pipelines, strict Draft-first, 83 tools — includes project.create / project.open / project.switch, workflow.next, workflow.settle_arc, context.prepare_write, 7-domain studio Steward tools, offline reference pack tools reference.inspect_pack / reference.search_pack, foreshadowing.list, character.read, outline.read, style.exemplars, chapter.search, draft.diff, audit.longform_health, skills.list, skills.get, canon.facts_known_by, canon.episodes, deduction.list, deduction.read, plus draft-safe writes chapter.write, draft.patch, outline.write, character.upsert, and zero-LLM planning writes (review gate write-back is delegated to the isolated reviewer profile).",
  },
  reviewer: {
    toolCount: 59,
    descKey: "settings.sections.externalControl.antigravityProfileDescReviewer",
    descFallback:
      "Reviewer profile: 58 read-only tools + draft.record_review (59 tools total) for isolated review — includes workflow.next, draft.list, draft.read, draft.diff, audit.longform_health, gate.check_mechanical, context.prepare_write, read-only studio Steward & reference pack tools (reference.inspect_pack / reference.search_pack), foreshadowing.list, character.read, outline.read, style.exemplars, chapter.search, skills.list, skills.get, canon.facts_known_by, canon.episodes, deduction.list, deduction.read, and draft.record_review (persists gate verdicts pending -> ready only; never accepts prose, writes plans, or switches active projects).",
  },
  architect: {
    toolCount: 74,
    descKey: "settings.sections.externalControl.antigravityProfileDescArchitect",
    descFallback:
      "Architect / outline profile: focused on book setup and arc planning (74 tools) — includes project.create / project.open / project.switch, workflow.next, workflow.settle_arc, director.check, audit.longform_health, context.prepare_write, planning/world/character Steward tools & offline reference packs (reference.inspect_pack / reference.search_pack), foreshadowing.list, character.read, outline.read, chapter.search, skills.list, skills.get, canon.facts_known_by, canon.episodes, deduction.list, deduction.read, plus planning writes outline.write, character.upsert, director.upsert_world, director.commit_phase, rules.upsert_book_rules, compass.update, foreshadowing.upsert, and subplot.upsert (excludes chapter drafting and draft comparison/patching/review).",
  },
}

export function buildProfiledEndpoint(baseEndpoint: string, profile: McpToolProfile): string {
  try {
    const url = new URL(baseEndpoint)
    url.searchParams.set("profile", profile)
    return url.toString()
  } catch (err) {
    logger.warn("ExternalControl", "buildProfiledEndpoint URL parse failed, falling back to concat", { error: toErrorMessage(err) })
    const separator = baseEndpoint.includes("?") ? "&" : "?"
    return `${baseEndpoint}${separator}profile=${encodeURIComponent(profile)}`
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

  /** 逐会话授予 / 吊销完整写入（`full`）。 */
  const toggleFull = useCallback(
    (sessionId: string, grant: boolean) =>
      executeMcpMutation({
        mountedRef,
        setBusy,
        setError,
        refresh,
        task: () => (grant ? grantMcpSessionFull(sessionId) : revokeMcpSessionFull(sessionId)),
      }),
    [refresh],
  )

  /** 逐会话授予 / 吊销自动编排（`auto`）。 */
  const toggleAuto = useCallback(
    (sessionId: string, grant: boolean) =>
      executeMcpMutation({
        mountedRef,
        setBusy,
        setError,
        refresh,
        task: () => (grant ? grantMcpSessionAuto(sessionId) : revokeMcpSessionAuto(sessionId)),
      }),
    [refresh],
  )

  const toggle = useCallback(
    (next: boolean) =>
      executeMcpMutation({
        mountedRef,
        setBusy,
        setError,
        refresh,
        refreshOnError: true,
        task: () => (next ? startMcpServer(wantScope) : stopMcpServer()),
      }),
    [refresh, wantScope],
  )

  /** 切换权限域；服务端在跑时立即重启，没在跑时只记住意图。 */
  const changeScope = useCallback(
    async (next: McpScope) => {
      if (next === currentScope) return
      setWantScope(next)
      if (!running) return
      await executeMcpMutation({
        mountedRef,
        setBusy,
        setError,
        refresh,
        refreshOnError: true,
        task: () => startMcpServer(next),
      })
    },
    [currentScope, refresh, running],
  )

  const rotateToken = useCallback(
    () =>
      executeMcpMutation({
        mountedRef,
        setBusy,
        setError,
        refresh,
        refreshOnError: true,
        task: async () => {
          const nextToken = await rotateMcpServerToken()
          if (mountedRef.current && isMcpTokenStatus(nextToken)) setTokenStatus(nextToken)
        },
      }),
    [refresh],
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

export function useExternalControlAntigravity(options: {
  endpoint: string | undefined
  running: boolean
  onError: (msg: string) => void
  onTokenStatus: (status: McpTokenStatus) => void
}) {
  const { endpoint, running, onError, onTokenStatus } = options
  const [copiedAntigravity, setCopiedAntigravity] = useState(false)
  const [antigravityProfile, setAntigravityProfile] = useState<McpToolProfile>("writer-sub")
  const [antigravityDualProfile, setAntigravityDualProfile] = useState(false)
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

  const antigravityMcpSnippet = useMemo(() => {
    const baseEndpoint = endpoint ?? "http://127.0.0.1:45871/mcp"
    if (antigravityDualProfile) {
      return JSON.stringify(
        {
          mcpServers: {
            "niko-buddy-writer": {
              serverUrl: buildProfiledEndpoint(baseEndpoint, "writer-sub"),
              headers: {
                Authorization: "Bearer <YOUR_BEARER_TOKEN>",
              },
              timeoutSeconds: 600,
            },
            "niko-buddy-reviewer": {
              serverUrl: buildProfiledEndpoint(baseEndpoint, "reviewer"),
              headers: {
                Authorization: "Bearer <YOUR_BEARER_TOKEN>",
              },
              timeoutSeconds: 600,
            },
          },
        },
        null,
        2,
      )
    }
    const profiledEndpoint = buildProfiledEndpoint(baseEndpoint, antigravityProfile)
    return JSON.stringify(
      {
        mcpServers: {
          "niko-buddy": {
            serverUrl: profiledEndpoint,
            headers: {
              Authorization: "Bearer <YOUR_BEARER_TOKEN>",
            },
            timeoutSeconds: 600,
          },
        },
      },
      null,
      2,
    )
  }, [antigravityDualProfile, antigravityProfile, endpoint])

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
        ? await writeAntigravityMcpConfig("writer-sub", { dualProfile: true })
        : await writeAntigravityMcpConfig(antigravityProfile)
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
  }, [antigravityDualProfile, antigravityProfile, onTokenStatus, writeConfigBusy])

  return {
    copiedAntigravity,
    antigravityProfile,
    setAntigravityProfile: selectAntigravityProfile,
    antigravityDualProfile,
    setAntigravityDualProfile: selectAntigravityDualProfile,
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
