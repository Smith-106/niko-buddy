import type React from "react"
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { AlertTriangle, Plus, Trash2, Loader2 } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useWikiStore } from "@/stores/wiki-store"
import { McpTransportSettings } from "@/components/settings/McpTransportSettings"
import { McpRemoteCredentialControl } from "@/components/settings/mcp-remote-credential-control"
import { SettingsSwitch } from "../settings-widgets"
import {
  createSampleGraphMcpServer,
  normalizeMcpConfig,
  normalizeMcpServerConfig,
  type McpConfig,
  type McpServerConfig,
  type McpTransport,
  DEFAULT_MCP_CONFIG,
} from "@/lib/mcp/config"
import { buildMcpRuntime } from "@/lib/mcp/runtime"
import { RealMcpConnector } from "@/lib/mcp/real-connector"
import type { McpStdioRegisteredEntry } from "@/lib/mcp/transport/stdio"
import { logger, toErrorMessage } from "@/lib/utils"
import { useDebouncedPersist } from "@/hooks/use-debounced-persist"
import { requestConfirm } from "@/lib/confirm-dialog"

interface TestState {
  loading: boolean
  status: "ok" | "error" | null
  toolCount: number
  message: string
}

function syncMergedRemoteToolsIfChanged(
  connector: RealMcpConnector,
  server: McpServerConfig,
  updateServer: (id: string, patch: Partial<McpServerConfig>) => void,
) {
  if (typeof connector.mergeRemoteTools !== "function") return
  const merged = connector.mergeRemoteTools(server.id, server.tools)
  if (merged !== server.tools && JSON.stringify(merged) !== JSON.stringify(server.tools)) {
    updateServer(server.id, { tools: merged })
  }
}

async function revokeMcpStdioEntry(
  entry: McpStdioRegisteredEntry,
  requestConfirm: (msg: string) => Promise<boolean>,
  confirmMsg: string,
): Promise<"cancelled" | "revoked"> {
  if (!(await requestConfirm(confirmMsg))) return "cancelled"
  await invokeTyped("mcp_stdio_unregister", { tupleSha256: entry.tuple_sha256 })
  return "revoked"
}

function parseArgsInput(raw: string): string[] | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === "string" && v.length > 0)
      }
    } catch (err) {
      // 非完整 JSON 数组时退回带引号 token 解析
      logger.warn("McpSection", "args input JSON parse fallback to token split", {
        error: toErrorMessage(err),
      })
    }
  }
  const tokens: string[] = []
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(trimmed)) !== null) {
    const value = match[1] ?? match[2] ?? match[3]
    if (value) tokens.push(value)
  }
  return tokens.length > 0 ? tokens : undefined
}

function formatArgsDisplay(args?: string[]): string {
  if (!args || args.length === 0) return ""
  return args.some((a) => /\s/.test(a)) ? JSON.stringify(args) : args.join(" ")
}

function omitRecordKey<T>(prev: Record<string, T>, key: string): Record<string, T> {
  const next = { ...prev }
  delete next[key]
  return next
}

function applyServerPatch(
  servers: McpServerConfig[],
  serverId: string,
  patch: Partial<McpServerConfig>,
): McpServerConfig[] {
  return servers.map((server: McpServerConfig) => {
    if (server.id !== serverId) return server
    const nextServer = { ...server, ...patch }
    if (patch.id || patch.name) {
      nextServer.tools = nextServer.tools.map((tool: import("@/lib/mcp/types").McpToolDescriptor) => ({
        ...tool,
        serverId: nextServer.id,
        serverName: nextServer.name,
      }))
    }
    return normalizeMcpServerConfig(nextServer) ?? server
  })
}

function buildNextSampleServer(existingServers: McpServerConfig[]): McpServerConfig {
  const sample = createSampleGraphMcpServer()
  const existingIds = new Set(existingServers.map((server: McpServerConfig) => server.id))
  let next = sample
  let index = 2
  while (existingIds.has(next.id)) {
    const id = `graph_${index}`
    next = {
      ...sample,
      id,
      name: `${sample.name} ${index}`,
      tools: sample.tools.map((tool) => ({
        ...tool,
        serverId: id,
        serverName: `${sample.name} ${index}`,
      })),
    }
    index += 1
  }
  return next
}

function parseEnvJsonInput(
  raw: string,
  objectErrorMsg: string,
  invalidJsonMsg: string,
): { ok: true; env: Record<string, string> | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, env: undefined }
  try {
    const parsed = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(objectErrorMsg)
    }
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k.trim() && typeof v === "string") env[k.trim()] = v
    }
    return { ok: true, env: Object.keys(env).length > 0 ? env : undefined }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : invalidJsonMsg }
  }
}

function unregisterStdioBestEffort(
  serverId: string,
  target: McpServerConfig | undefined,
  mountedRef: React.MutableRefObject<boolean>,
  refreshRegistered: () => Promise<void>,
) {
  const command = target?.command?.trim()
  if (!target || !command) return
  try {
    void Promise.resolve(
      invokeTyped("mcp_stdio_unregister", {
        options: { command, args: target.args, cwd: target.cwd, env: target.env },
      }),
    )
      .catch((err) => {
        logger.warn("McpSection", "mcp_stdio_unregister failed during server removal", {
          serverId,
          error: toErrorMessage(err),
        })
      })
      .finally(() => {
        if (mountedRef.current) {
          void refreshRegistered()
        }
      })
  } catch (err) {
    // best-effort 注销白名单，不阻塞 UI 删除
    logger.warn("McpSection", "mcp_stdio_unregister sync invoke threw during server removal", {
      serverId,
      error: toErrorMessage(err),
    })
  }
}

function useMcpConfigPersistence(
  setMcpConfig: (next: McpConfig) => void,
  mountedRef: React.MutableRefObject<boolean>,
  clearSavedTimer: () => void,
  savedTimerRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>,
) {
  const { t } = useTranslation()
  const [savedAt, setSavedAt] = useState<number | null>(null)
  /** 落盘失败提示（保存是乐观写入：内存态先更新，失败必须可见）。 */
  const [saveError, setSaveError] = useState<string | null>(null)
  const persistReqIdRef = useRef(0)

  async function persist(next: McpConfig) {
    const reqId = ++persistReqIdRef.current
    const normalized = normalizeMcpConfig(next)
    const { saveMcpConfig } = await import("@/lib/project-store")
    setMcpConfig(normalized)
    try {
      await saveMcpConfig(normalized)
      if (!mountedRef.current || reqId !== persistReqIdRef.current) return
      clearSavedTimer()
      setSaveError(null)
      setSavedAt(Date.now())
      savedTimerRef.current = setTimeout(() => {
        savedTimerRef.current = null
        if (mountedRef.current) setSavedAt(null)
      }, 1500)
    } catch (error) {
      if (!mountedRef.current || reqId !== persistReqIdRef.current) return
      // 旧实现把 Promise 直接 void 掉：落盘失败时界面照常显示新配置，重启后才回退。
      clearSavedTimer()
      setSavedAt(null)
      setSaveError(t("settings.sections.mcp.saveFailed", { message: toErrorMessage(error) }))
    }
  }

  return { savedAt, saveError, persist }
}

function useMcpRegisteredEntries(mountedRef: React.MutableRefObject<boolean>) {
  const { t } = useTranslation()
  const [registeredEntries, setRegisteredEntries] = useState<McpStdioRegisteredEntry[]>([])
  const [registeredListError, setRegisteredListError] = useState<string | null>(null)
  const [revokeError, setRevokeError] = useState<string | null>(null)
  const registeredReqIdRef = useRef(0)
  const unregisterReqIdRef = useRef(0)

  const refreshRegistered = useCallback(async () => {
    if (!mountedRef.current) return
    const reqId = ++registeredReqIdRef.current
    try {
      const entries = await invokeTyped("mcp_stdio_list_registered")
      if (!mountedRef.current || reqId !== registeredReqIdRef.current) return
      setRegisteredListError(null)
      setRegisteredEntries(Array.isArray(entries) ? entries : [])
    } catch (error) {
      if (!mountedRef.current || reqId !== registeredReqIdRef.current) return
      setRegisteredEntries([])
      setRegisteredListError(
        t("settings.sections.mcp.registeredLoadFailed", { message: toErrorMessage(error) }),
      )
    }
  }, [mountedRef, t])

  useEffect(() => {
    void refreshRegistered()
  }, [refreshRegistered])

  async function revokeRegistered(entry: McpStdioRegisteredEntry) {
    const reqId = ++unregisterReqIdRef.current
    setRevokeError(null)
    try {
      const outcome = await revokeMcpStdioEntry(
        entry,
        requestConfirm,
        t("settings.sections.mcp.registeredRevokeConfirm", { command: entry.command }),
      )
      if (outcome === "cancelled" || !mountedRef.current) return
      await refreshRegistered()
    } catch (error) {
      if (!mountedRef.current || reqId !== unregisterReqIdRef.current) return
      setRevokeError(t("settings.sections.mcp.registeredRevokeFailed", { message: toErrorMessage(error) }))
    }
  }

  return { registeredEntries, registeredListError, revokeError, refreshRegistered, revokeRegistered }
}

function useMcpConnectionTester(
  projectPath: string,
  mountedRef: React.MutableRefObject<boolean>,
  updateServer: (id: string, patch: Partial<McpServerConfig>) => void,
  refreshRegistered: () => Promise<void>,
) {
  const { t } = useTranslation()
  const [testStates, setTestStates] = useState<Record<string, TestState>>({})
  const testReqIdsRef = useRef<Record<string, number>>({})

  function clearServerTestState(serverId: string) {
    testReqIdsRef.current[serverId] = (testReqIdsRef.current[serverId] ?? 0) + 1
    setTestStates((prev) => omitRecordKey(prev, serverId))
  }

  async function testConnection(server: McpServerConfig) {
    if (!server.enabled) {
      testReqIdsRef.current[server.id] = (testReqIdsRef.current[server.id] ?? 0) + 1
      setTestStates((prev) => ({
        ...prev,
        [server.id]: { loading: false, status: "error", toolCount: 0, message: t("settings.sections.mcp.testNotAllowed") },
      }))
      return
    }
    if (server.transport === "stdio" && !server.command?.trim()) {
      testReqIdsRef.current[server.id] = (testReqIdsRef.current[server.id] ?? 0) + 1
      setTestStates((prev) => ({
        ...prev,
        [server.id]: { loading: false, status: "error", toolCount: 0, message: t("settings.sections.mcp.testNeedCommand") },
      }))
      return
    }
    const reqId = (testReqIdsRef.current[server.id] ?? 0) + 1
    testReqIdsRef.current[server.id] = reqId
    setTestStates((prev) => ({
      ...prev,
      [server.id]: { loading: true, status: null, toolCount: 0, message: "" },
    }))
    const connector = new RealMcpConnector({ servers: [server] }, { projectPath })
    try {
      const result = await connector.testConnection(server.id)
      if (!mountedRef.current || testReqIdsRef.current[server.id] !== reqId) return
      if (result.status === "ok") {
        syncMergedRemoteToolsIfChanged(connector, server, updateServer)
      }
      let extraCapabilitiesDetail = ""
      if (result.status === "ok") {
        const caps =
          typeof connector.getServerCapabilities === "function"
            ? connector.getServerCapabilities(server.id)
            : null
        const pingRes =
          typeof connector.ping === "function"
            ? await connector.ping(server.id).catch((err) => {
                logger.warn("McpSection", "ping probe failed after testConnection", {
                  serverId: server.id,
                  error: toErrorMessage(err),
                })
                return null
              })
            : null
        const resources =
          caps?.resources && typeof connector.listRemoteResources === "function"
            ? await connector.listRemoteResources(server.id).catch((err) => {
                logger.warn("McpSection", "listRemoteResources probe failed", {
                  serverId: server.id,
                  error: toErrorMessage(err),
                })
                return []
              })
            : []
        const prompts =
          caps?.prompts && typeof connector.listRemotePrompts === "function"
            ? await connector.listRemotePrompts(server.id).catch((err) => {
                logger.warn("McpSection", "listRemotePrompts probe failed", {
                  serverId: server.id,
                  error: toErrorMessage(err),
                })
                return []
              })
            : []
        if (caps) {
          const latencyDisplay = pingRes?.ok ? pingRes.latencyMs : "N/A"
          const resourcePreview =
            resources.length > 0
              ? ` [${resources.slice(0, 3).map((r) => r.name || r.uri).join(", ")}]`
              : ""
          const promptPreview =
            prompts.length > 0
              ? ` [${prompts.slice(0, 3).map((p) => p.name).join(", ")}]`
              : ""
          extraCapabilitiesDetail = ` (${t("settings.sections.mcp.testCapabilitiesSummary", {
            protocol: caps.protocolVersion,
            latencyMs: latencyDisplay,
            resources: resources.length,
            prompts: prompts.length,
          })}${resourcePreview}${promptPreview})`
        }
      }
      if (!mountedRef.current || testReqIdsRef.current[server.id] !== reqId) return
      setTestStates((prev) => ({
        ...prev,
        [server.id]: {
          loading: false,
          status: result.status,
          toolCount: result.toolCount,
          message: result.status === "ok"
            ? `${t("settings.sections.mcp.testOk", { count: result.toolCount })}${extraCapabilitiesDetail}`
            : result.message,
        },
      }))
    } catch (error) {
      if (!mountedRef.current || testReqIdsRef.current[server.id] !== reqId) return
      // 连接器抛错时必须复位 loading：旧实现只有 finally，按钮会永远卡在「测试中」。
      setTestStates((prev) => ({
        ...prev,
        [server.id]: {
          loading: false,
          status: "error",
          toolCount: 0,
          message: t("settings.sections.mcp.testFailed", { message: toErrorMessage(error) }),
        },
      }))
    } finally {
      await connector.closeAll().catch((err) => {
        logger.warn("McpSection", "connector.closeAll failed after testConnection", {
          serverId: server.id,
          error: toErrorMessage(err),
        })
      })
      if (mountedRef.current) {
        void refreshRegistered()
      }
    }
  }

  return { testStates, clearServerTestState, testConnection }
}

function McpSectionOverviewHeader(props: {
  serverCount: number
  toolCount: number
  capabilityCount: number
  savedAt: number | null
  saveError: string | null
  warnings: readonly string[]
  onAddSample: () => void
}) {
  const { t } = useTranslation()
  const { serverCount, toolCount, capabilityCount, savedAt, saveError, warnings, onAddSample } = props
  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">{t("settings.sections.mcp.title")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t("settings.sections.mcp.description")}</p>
        </div>
        <Button type="button" size="sm" className="shrink-0 gap-2" onClick={onAddSample}>
          <Plus className="h-4 w-4" />
          {t("settings.sections.mcp.addSample")}
        </Button>
      </div>

      <div className="rounded-md border bg-muted/30 p-3 text-xs text-muted-foreground">
        {t("settings.sections.mcp.summary", {
          servers: serverCount,
          tools: toolCount,
          capabilities: capabilityCount,
        })}
        {savedAt ? <span className="ml-2 text-success-foreground">{t("settings.sections.mcp.saved")}</span> : null}
        {saveError ? (
          <span data-testid="mcp-save-error" role="alert" className="ml-2 text-destructive">
            {saveError}
          </span>
        ) : null}
      </div>

      {warnings.length > 0 ? (
        <div
          role="note"
          data-testid="mcp-runtime-warnings"
          className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
        >
          <div className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning-foreground" aria-hidden="true" />
            {t("settings.sections.mcp.warnings")}
          </div>
          {warnings.map((warning) => (
            <div key={warning}>{warning}</div>
          ))}
        </div>
      ) : null}
    </>
  )
}

function useMcpServerDraftEditors(
  updateServer: (serverId: string, patch: Partial<McpServerConfig>, immediate?: boolean) => void,
) {
  const { t } = useTranslation()
  const [jsonErrors, setJsonErrors] = useState<Record<string, string>>({})
  const [toolJsonDrafts, setToolJsonDrafts] = useState<Record<string, string>>({})
  const [argsDrafts, setArgsDrafts] = useState<Record<string, string>>({})
  const [envDrafts, setEnvDrafts] = useState<Record<string, string>>({})
  const [envErrors, setEnvErrors] = useState<Record<string, string>>({})

  function updateArgs(serverId: string, nextVal: string) {
    setArgsDrafts((prev) => ({ ...prev, [serverId]: nextVal }))
    updateServer(serverId, { args: parseArgsInput(nextVal) })
  }

  function updateEnvFromJson(server: McpServerConfig, value: string) {
    setEnvDrafts((prev) => ({ ...prev, [server.id]: value }))
    const parsed = parseEnvJsonInput(
      value,
      t("settings.sections.mcp.envJsonObjectError"),
      t("settings.sections.mcp.invalidJson"),
    )
    if (!parsed.ok) {
      setEnvErrors((prev) => ({ ...prev, [server.id]: parsed.error }))
      return
    }
    setEnvErrors((prev) => omitRecordKey(prev, server.id))
    updateServer(server.id, { env: parsed.env })
  }

  function updateToolsFromJson(server: McpServerConfig, value: string) {
    setToolJsonDrafts((prev) => ({ ...prev, [server.id]: value }))
    try {
      const parsed = JSON.parse(value)
      const normalized = normalizeMcpServerConfig({ ...server, tools: parsed })
      if (!normalized) throw new Error(t("settings.sections.mcp.invalidTools"))
      setJsonErrors((prev) => omitRecordKey(prev, server.id))
      setToolJsonDrafts((prev) => omitRecordKey(prev, server.id))
      updateServer(server.id, { tools: normalized.tools })
    } catch (error) {
      setJsonErrors((prev) => ({
        ...prev,
        [server.id]: error instanceof Error ? error.message : t("settings.sections.mcp.invalidJson"),
      }))
    }
  }

  function clearToolJsonDraft(serverId: string) {
    setToolJsonDrafts((prev) => omitRecordKey(prev, serverId))
  }

  return { jsonErrors, toolJsonDrafts, argsDrafts, envDrafts, envErrors, updateArgs, updateEnvFromJson, updateToolsFromJson, clearToolJsonDraft }
}

export function McpSection() {
  const { t } = useTranslation()
  const fieldIdBase = useId()
  const mcpConfig = useWikiStore((s) => s.mcpConfig ?? DEFAULT_MCP_CONFIG)
  const projectPath = useWikiStore((s) => s.project)?.path ?? ""
  const setMcpConfig = useWikiStore((s) => s.setMcpConfig)
  const mountedRef = useRef(true)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mcpConfigRef = useRef(mcpConfig)
  mcpConfigRef.current = mcpConfig
  const runtime = useMemo(() => buildMcpRuntime(mcpConfig), [mcpConfig])

  const clearSavedTimer = useCallback(() => {
    if (savedTimerRef.current !== null) {
      clearTimeout(savedTimerRef.current)
      savedTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearSavedTimer()
    }
  }, [clearSavedTimer])

  const { savedAt, saveError, persist } = useMcpConfigPersistence(setMcpConfig, mountedRef, clearSavedTimer, savedTimerRef)
  const { registeredEntries, registeredListError, revokeError, refreshRegistered, revokeRegistered } =
    useMcpRegisteredEntries(mountedRef)

  const debouncedPersistServer = useDebouncedPersist<McpConfig>((next) => {
    void persist(next)
  }, 150)

  function updateServer(serverId: string, patch: Partial<McpServerConfig>, immediate = false) {
    const next = { servers: applyServerPatch(mcpConfigRef.current.servers, serverId, patch) }
    const normalized = normalizeMcpConfig(next)
    mcpConfigRef.current = normalized
    if (immediate) {
      debouncedPersistServer.cancel()
      void persist(normalized)
      return
    }
    setMcpConfig(normalized)
    debouncedPersistServer.schedule(normalized)
  }

  const { testStates, clearServerTestState, testConnection } = useMcpConnectionTester(
    projectPath,
    mountedRef,
    (id, patch) => updateServer(id, patch, true),
    refreshRegistered,
  )
  const {
    jsonErrors, toolJsonDrafts, argsDrafts, envDrafts, envErrors,
    updateArgs, updateEnvFromJson, updateToolsFromJson, clearToolJsonDraft,
  } = useMcpServerDraftEditors(updateServer)

  async function removeServer(serverId: string) {
    if (!(await requestConfirm(t("settings.sections.mcp.deleteConfirm")))) return
    const target = mcpConfig.servers.find((server: McpServerConfig) => server.id === serverId)
    debouncedPersistServer.cancel()
    void persist({ servers: mcpConfig.servers.filter((server: McpServerConfig) => server.id !== serverId) })
    unregisterStdioBestEffort(serverId, target, mountedRef, refreshRegistered)
    clearServerTestState(serverId)
    clearToolJsonDraft(serverId)
  }

  return (
    <div className="space-y-4">
      <McpSectionOverviewHeader
        serverCount={mcpConfig.servers.length}
        toolCount={runtime.mcpTools.length}
        capabilityCount={runtime.mcpCapabilities.length}
        savedAt={savedAt}
        saveError={saveError}
        warnings={runtime.warnings}
        onAddSample={() => {
          debouncedPersistServer.cancel()
          void persist({ servers: [...mcpConfig.servers, buildNextSampleServer(mcpConfig.servers)] })
        }}
      />

      {mcpConfig.servers.length === 0 ? (
        <div className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
          {t("settings.sections.mcp.empty")}
        </div>
      ) : (
        <div className="space-y-3">
          {mcpConfig.servers.map((server: McpServerConfig, index: number) => (
            <McpServerCard
              key={server.id}
              // 服务 ID 可被用户编辑，不能直接拼进 DOM id；用 useId 前缀 + 行序号。
              fid={`${fieldIdBase}-${index}`}
              index={index}
              server={server}
              argsValue={argsDrafts[server.id] ?? formatArgsDisplay(server.args)}
              envValue={envDrafts[server.id] ?? (server.env ? JSON.stringify(server.env) : "")}
              envError={envErrors[server.id]}
              toolJsonValue={toolJsonDrafts[server.id] ?? JSON.stringify(server.tools, null, 2)}
              jsonError={jsonErrors[server.id]}
              testState={testStates[server.id]}
              onUpdate={(patch, immediate) => updateServer(server.id, patch, immediate)}
              onRemove={() => removeServer(server.id)}
              onArgsChange={(nextVal) => updateArgs(server.id, nextVal)}
              onEnvChange={(val) => updateEnvFromJson(server, val)}
              onTestConnection={() => testConnection(server)}
              onToolsJsonChange={(val) => updateToolsFromJson(server, val)}
            />
          ))}
        </div>
      )}

      <McpRegisteredWhitelistCard
        entries={registeredEntries}
        listError={registeredListError}
        revokeError={revokeError}
        onRevoke={(entry) => void revokeRegistered(entry)}
      />

      {/* 远程传输（F-005）：模式 + HTTP/SSE 显式 opt-in + 远端连接。
          此前无壳层入口；面板自身不写库，远端取回内容先过审计门。 */}
      <div className="rounded-md border" data-testid="mcp-remote-transport-section">
        <McpTransportSettings projectPath={projectPath} />
      </div>
    </div>
  )
}

interface McpServerCardProps {
  fid: string
  index: number
  server: McpServerConfig
  argsValue: string
  envValue: string
  envError?: string
  toolJsonValue: string
  jsonError?: string
  testState?: TestState
  onUpdate: (patch: Partial<McpServerConfig>, immediate?: boolean) => void
  onRemove: () => void
  onArgsChange: (value: string) => void
  onEnvChange: (value: string) => void
  onTestConnection: () => void
  onToolsJsonChange: (value: string) => void
}

function McpServerCard(props: McpServerCardProps) {
  const { t } = useTranslation()
  const { fid, index, server, argsValue, envValue, envError, toolJsonValue, jsonError, testState } = props
  const { onUpdate, onRemove, onArgsChange, onEnvChange, onTestConnection, onToolsJsonChange } = props
  return (
    <div className="rounded-md border p-3">
      <div className="mb-3 flex items-center gap-2">
        <SettingsSwitch
          checked={server.enabled}
          onCheckedChange={(next) => onUpdate({ enabled: next }, true)}
          label={t("settings.sections.mcp.enableServer", { name: server.name || server.id })}
          data-testid={`mcp-server-enabled-${index}`}
        />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{server.name}</div>
          <div className="truncate text-xs text-muted-foreground">{server.id}</div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onRemove}
          aria-label={t("settings.sections.mcp.delete")}
          title={t("settings.sections.mcp.delete")}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${fid}-id`}>{t("settings.sections.mcp.serverId")}</Label>
          <Input id={`${fid}-id`} value={server.id} onChange={(event) => onUpdate({ id: event.target.value })} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${fid}-name`}>{t("settings.sections.mcp.serverName")}</Label>
          <Input id={`${fid}-name`} value={server.name} onChange={(event) => onUpdate({ name: event.target.value })} />
        </div>
      </div>

      <div className="mt-3 space-y-1.5">
        <Label htmlFor={`${fid}-transport`}>{t("settings.sections.mcp.transport")}</Label>
        <select
          id={`${fid}-transport`}
          aria-describedby={`${fid}-transport-hint`}
          className="w-full rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          value={server.transport}
          onChange={(event) => onUpdate({ transport: event.target.value as McpTransport }, true)}
        >
          <option value="stdio">{t("settings.sections.mcp.transportStdio")}</option>
          <option value="http">{t("settings.sections.mcp.transportHttp")}</option>
          <option value="sse">{t("settings.sections.mcp.transportSse")}</option>
        </select>
        <p id={`${fid}-transport-hint`} className="text-xs text-muted-foreground">{t("settings.sections.mcp.transportHint")}</p>
      </div>

      <McpServerLicenseField
        fid={fid}
        index={index}
        license={server.license}
        onLicenseChange={(license) => onUpdate({ license })}
      />

      <McpServerConnectionField fid={fid} server={server} onUpdate={onUpdate} />

      {server.transport !== "http" && server.transport !== "sse" ? (
        <McpServerStdioProcessFields
          fid={fid}
          cwd={server.cwd}
          argsValue={argsValue}
          envValue={envValue}
          envError={envError}
          onArgsChange={onArgsChange}
          onCwdChange={(cwd) => onUpdate({ cwd })}
          onEnvChange={onEnvChange}
        />
      ) : null}

      <div className="mt-3 flex items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={testState?.loading} onClick={onTestConnection}>
          {testState?.loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          {testState?.loading ? t("settings.sections.mcp.testing") : t("settings.sections.mcp.testConnection")}
        </Button>
        {testState?.status === "ok" ? (
          <span className="text-xs text-success-foreground">{testState.message}</span>
        ) : null}
        {testState?.status === "error" ? (
          <span className="text-xs text-destructive">
            {t("settings.sections.mcp.testFail")}: {testState.message}
          </span>
        ) : null}
      </div>

      <div className="mt-3 space-y-1.5">
        <Label htmlFor={`${fid}-tools`}>{t("settings.sections.mcp.toolsJson")}</Label>
        <textarea
          id={`${fid}-tools`}
          value={toolJsonValue}
          onChange={(event) => onToolsJsonChange(event.target.value)}
          className="min-h-44 w-full resize-y rounded-md border bg-background px-3 py-2 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          spellCheck={false}
        />
        {jsonError ? (
          <p className="text-xs text-destructive">{jsonError}</p>
        ) : (
          <p className="text-xs text-muted-foreground">{t("settings.sections.mcp.toolsJsonHint")}</p>
        )}
      </div>
    </div>
  )
}

/** 已授权的本地 MCP 子进程白名单：支持查看摘要与按指纹撤销。 */
function McpRegisteredWhitelistCard(props: {
  entries: McpStdioRegisteredEntry[]
  listError: string | null
  revokeError: string | null
  onRevoke: (entry: McpStdioRegisteredEntry) => void
}) {
  const { t } = useTranslation()
  const { entries, listError, revokeError, onRevoke } = props
  return (
    <div className="space-y-2 rounded-md border p-4" data-testid="mcp-registered-list">
      <div>
        <h4 className="text-sm font-medium">{t("settings.sections.mcp.registeredTitle")}</h4>
        <p className="text-xs text-muted-foreground">{t("settings.sections.mcp.registeredDescription")}</p>
      </div>
      {revokeError ? (
        <div
          role="alert"
          data-testid="mcp-registered-revoke-error"
          className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{revokeError}</span>
        </div>
      ) : null}
      {listError ? (
        <div
          role="alert"
          data-testid="mcp-registered-error"
          className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{listError}</span>
        </div>
      ) : entries.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="mcp-registered-empty">
          {t("settings.sections.mcp.registeredEmpty")}
        </p>
      ) : (
        <ul className="divide-y rounded-md border">
          {entries.map((entry) => (
            <li
              key={entry.tuple_sha256}
              data-testid="mcp-registered-row"
              className="flex flex-wrap items-start justify-between gap-2 px-3 py-2 text-xs"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2 font-mono">
                  <span className="font-medium text-foreground">{entry.command}</span>
                  <span className="text-muted-foreground">{entry.tuple_sha256.slice(0, 12)}</span>
                  <span className="text-muted-foreground">{entry.registered_at}</span>
                </div>
                <div className="truncate font-mono text-muted-foreground">{entry.program}</div>
                {entry.args.length > 0 ? (
                  <div className="truncate font-mono text-muted-foreground">{entry.args.join(" ")}</div>
                ) : null}
                {entry.env_keys.length > 0 ? (
                  <div className="truncate font-mono text-muted-foreground">
                    <span>{t("settings.sections.mcp.registeredEnvKeys")}</span>{" "}
                    <span>{entry.env_keys.join(", ")}</span>
                  </div>
                ) : null}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="mcp-registered-revoke"
                onClick={() => onRevoke(entry)}
              >
                {t("settings.sections.mcp.registeredRevoke")}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** 渲染单个 MCP 服务的开源许可证输入与 stdio 缺失警示（满足 W5-2 与函数体积棘轮）。 */
function McpServerLicenseField(props: {
  fid: string
  index: number
  license?: string
  onLicenseChange: (license: string | undefined) => void
}) {
  const { t } = useTranslation()
  const { fid, index, license, onLicenseChange } = props
  return (
    <div className="mt-3 space-y-1.5">
      <Label htmlFor={`${fid}-license`}>{t("settings.sections.mcp.license")}</Label>
      <Input
        id={`${fid}-license`}
        list={`${fid}-license-presets`}
        aria-describedby={`${fid}-license-hint`}
        value={license ?? ""}
        onChange={(event) => onLicenseChange(event.target.value.trim() || undefined)}
        placeholder={t("settings.sections.mcp.licensePlaceholder")}
      />
      <datalist id={`${fid}-license-presets`}>
        <option value="MIT" />
        <option value="Apache-2.0" />
        <option value="BSD-3-Clause" />
        <option value="CC-BY-4.0" />
        <option value="CC0" />
      </datalist>
      <p id={`${fid}-license-hint`} className="text-xs text-muted-foreground">
        {t("settings.sections.mcp.licenseHint")}
      </p>
      {!license ? (
        <p
          data-testid={`mcp-license-warning-${index}`}
          className="flex items-start gap-1.5 text-xs text-warning-foreground"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t("settings.sections.mcp.licenseMissingWarning")}</span>
        </p>
      ) : null}
    </div>
  )
}

/** 渲染单个 MCP 服务的工作目录与环境变量输入行。 */
function McpServerCwdEnvFields(props: {
  fid: string
  cwd?: string
  envValue: string
  envError?: string
  onCwdChange: (cwd: string | undefined) => void
  onEnvChange: (value: string) => void
}) {
  const { fid, cwd, envValue, envError, onCwdChange, onEnvChange } = props
  const { t } = useTranslation()
  return (
    <div className="mt-3 grid gap-3 md:grid-cols-2">
      <div className="space-y-1.5">
        <Label htmlFor={`${fid}-cwd`}>{t("settings.sections.mcp.cwd")}</Label>
        <Input
          id={`${fid}-cwd`}
          value={cwd ?? ""}
          onChange={(event) => onCwdChange(event.target.value.trim() || undefined)}
          placeholder={t("settings.sections.mcp.cwdPlaceholder")}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${fid}-env`}>{t("settings.sections.mcp.env")}</Label>
        <Input
          id={`${fid}-env`}
          value={envValue}
          onChange={(event) => onEnvChange(event.target.value)}
          placeholder={t("settings.sections.mcp.envPlaceholder")}
        />
        {envError ? <p className="text-xs text-destructive">{envError}</p> : null}
      </div>
    </div>
  )
}

/** 渲染 stdio MCP 服务专属的启动参数、工作目录与环境变量字段。 */
function McpServerStdioProcessFields(props: {
  fid: string
  cwd?: string
  argsValue: string
  envValue: string
  envError?: string
  onArgsChange: (value: string) => void
  onCwdChange: (cwd: string | undefined) => void
  onEnvChange: (value: string) => void
}) {
  const { fid, cwd, argsValue, envValue, envError, onArgsChange, onCwdChange, onEnvChange } = props
  const { t } = useTranslation()
  return (
    <>
      <div className="mt-3 space-y-1.5">
        <Label htmlFor={`${fid}-args`}>{t("settings.sections.mcp.startupArgs")}</Label>
        <Input
          id={`${fid}-args`}
          value={argsValue}
          onChange={(event) => onArgsChange(event.target.value)}
          placeholder={t("settings.sections.mcp.startupArgsHint")}
        />
        <p className="text-xs text-muted-foreground">
          {t("settings.sections.mcp.startupArgsHint")}{t("settings.sections.mcp.startupArgsQuotingNote")}
        </p>
      </div>
      <McpServerCwdEnvFields
        fid={fid}
        cwd={cwd}
        envValue={envValue}
        envError={envError}
        onCwdChange={onCwdChange}
        onEnvChange={onEnvChange}
      />
    </>
  )
}

function McpServerConnectionField(props: {
  fid: string
  server: McpServerConfig
  onUpdate: (patch: Partial<McpServerConfig>) => void
}) {
  const { fid, server, onUpdate } = props
  const { t } = useTranslation()
  if (server.transport === "http" || server.transport === "sse") {
    return (
      <div className="mt-3 space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor={`${fid}-endpoint`}>{t("settings.sections.mcp.endpoint")}</Label>
          <Input
            id={`${fid}-endpoint`}
            aria-describedby={`${fid}-endpoint-hint`}
            value={server.endpoint ?? ""}
            onChange={(event) => onUpdate({ endpoint: event.target.value.trim() || undefined })}
            placeholder={t("settings.sections.mcp.endpointPlaceholder")}
          />
          <p id={`${fid}-endpoint-hint`} className="text-xs text-muted-foreground">
            {t("settings.sections.mcp.endpointHint")}
          </p>
        </div>
        <McpRemoteCredentialControl serverId={server.id} idPrefix={fid} />
      </div>
    )
  }
  return (
    <div className="mt-3 space-y-1.5">
      <Label htmlFor={`${fid}-command`}>{t("settings.sections.mcp.startup")}</Label>
      <Input
        id={`${fid}-command`}
        aria-describedby={`${fid}-command-hint`}
        value={server.command ?? ""}
        onChange={(event) => onUpdate({ command: event.target.value || undefined })}
        placeholder={t("settings.sections.mcp.startupPlaceholder")}
      />
      <p id={`${fid}-command-hint`} className="text-xs text-muted-foreground">
        {t("settings.sections.mcp.startupHint")}
      </p>
    </div>
  )
}
