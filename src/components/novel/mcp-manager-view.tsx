/**
 * mcp-manager-view.tsx — MCP 服务管理视图。
 *
 * ## 职责
 *   - 项目 MCP 配置只读装载 + 用户显式启停（enabled 开关经真实存在的
 *     `saveMcpConfig` 落盘；配置形态经 `normalizeMcpConfig` 规范化）；
 *   - 不做存活探测：状态列仅反映配置 `enabled`（已启用/已停用），不断言
 *     服务进程是否存活。
 *
 * ## 数据源（MCP 域，非 novel 域：直接导入，precedent 见 settings mcp-section）
 *   - `loadMcpConfig` / `saveMcpConfig`（`@/lib/project-store`，Tauri store
 *     全局 `mcpConfig` 键；缺失 → null → 回退 `DEFAULT_MCP_CONFIG`）；
 *   - `normalizeMcpConfig` / `DEFAULT_MCP_CONFIG`（`@/lib/mcp/config`）。
 *
 * ## 缺口记录（2026-10-19）
 *   - MCP 配置为全局配置（非项目级）：`projectPath === ""` 时按统一签名显示
 *     空态，不展示全局数据；未做按项目隔离（仓库内无此真源）。
 *   - 未展示实时连接状态：仓库内连接态只存在于运行时内存（buildMcpRuntime），
 *     无持久化真源，本页诚实只展示配置态。
 *
 * 中文 UI；启停之外的字段只读（增删/改命令请走设置页 MCP 分区）。
 *
 * @license MIT © Niko Buddy
 */

import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, Loader2, Server } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ReportPage, ReportSection, reportToneClass } from "./report-page"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { DEFAULT_MCP_CONFIG, normalizeMcpConfig, type McpConfig } from "@/lib/mcp/config"
import { loadMcpConfig, saveMcpConfig } from "@/lib/project-store"
import { useWikiStore } from "@/stores/wiki-store"

export interface McpManagerSnapshot {
  readonly config: McpConfig
  /** true = 来自全局 store；false = store 缺失，回退默认空配置。 */
  readonly fromStore: boolean
}

/** 装载：全局 MCP 配置；store 缺失 → 默认空配置（诚实「暂无服务」，不编造）。 */
export async function loadMcpManagerSnapshot(): Promise<McpManagerSnapshot> {
  const stored = await loadMcpConfig()
  if (stored === null) return { config: DEFAULT_MCP_CONFIG, fromStore: false }
  return { config: normalizeMcpConfig(stored), fromStore: true }
}

/** 纯函数：开关某服务 enabled（经 normalizeMcpConfig 规范化回写形状）。 */
export function toggleMcpServerEnabled(
  config: McpConfig,
  serverId: string,
  enabled: boolean,
): McpConfig {
  return normalizeMcpConfig({
    servers: config.servers.map((server) =>
      server.id === serverId ? { ...server, enabled } : server,
    ),
  })
}

export interface McpManagerViewProps {
  /** 项目根路径（统一签名；MCP 配置为全局，未指定时显示空态）。 */
  readonly projectPath: string
  /** 显式注入配置（测试/预览优先；提供后跳过全局 store 装载）。 */
  readonly config?: McpConfig | null
}

export function McpManagerView({ projectPath, config: configOverride }: McpManagerViewProps) {
  const { t } = useTranslation()
  const storeMcpConfig = useWikiStore((s) => s.mcpConfig)
  const prevStoreMcpConfigRef = useRef<McpConfig | null>(storeMcpConfig)
  const loadEpochRef = useRef(0)
  const [config, setConfig] = useState<McpConfig | null>(configOverride ?? null)
  const [fromStore, setFromStore] = useState(configOverride !== undefined)
  const [loading, setLoading] = useState(configOverride === undefined && projectPath !== "")
  const [error, setError] = useState<string | null>(null)
  const [savingId, setSavingId] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)

  useEffect(() => {
    const prev = prevStoreMcpConfigRef.current
    prevStoreMcpConfigRef.current = storeMcpConfig
    if (configOverride !== undefined || projectPath === "") return
    if (storeMcpConfig === null || storeMcpConfig === prev) return
    loadEpochRef.current += 1
    setConfig(normalizeMcpConfig(storeMcpConfig))
    setFromStore(true)
    setLoading(false)
    setError(null)
  }, [storeMcpConfig, configOverride, projectPath])

  useEffect(() => {
    const epoch = ++loadEpochRef.current
    if (configOverride !== undefined) {
      setConfig(configOverride)
      setFromStore(true)
      setLoading(false)
      setError(null)
      return
    }
    if (projectPath === "") {
      setConfig(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    void loadMcpManagerSnapshot()
      .then((snapshot) => {
        if (cancelled || epoch !== loadEpochRef.current) return
        setConfig(snapshot.config)
        setFromStore(snapshot.fromStore)
      })
      .catch((err) => {
        if (cancelled || epoch !== loadEpochRef.current) return
        setConfig(null)
        setError(err instanceof Error && err.message ? err.message : t("mcpManager.loadFailed"))
      })
      .finally(() => {
        if (!cancelled && epoch === loadEpochRef.current) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, configOverride, t])

  async function handleToggle(serverId: string, nextEnabled: boolean) {
    if (config === null || savingId !== null) return
    const next = toggleMcpServerEnabled(config, serverId, nextEnabled)
    setSavingId(serverId)
    setSaveError(null)
    try {
      await saveMcpConfig(next)
      loadEpochRef.current += 1
      useWikiStore.getState().setMcpConfig(next)
      setConfig(next)
    } catch (err) {
      // 落盘失败不改内存态：开关保持原值，错误可见。
      setSaveError(err instanceof Error && err.message ? err.message : t("mcpManager.saveFailed"))
    } finally {
      setSavingId(null)
    }
  }

  const enabledCount = config ? config.servers.filter((server) => server.enabled).length : 0
  const totalCount = config ? config.servers.length : 0
  const disabledCount = totalCount - enabledCount
  const hasServers = !loading && error === null && config !== null && totalCount > 0

  return (
    <ReportPage
      testId="mcp-manager-view"
      title={t("mcpManager.title")}
      description={t("mcpManager.description")}
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="mcp-manager-open-settings"
          onClick={() => {
            const s = useWikiStore.getState()
            s.setActiveSettingsCategory("mcp")
            s.setActiveView("settings")
          }}
        >
          {t("mcp.manager.openSettings", { defaultValue: "Manage in Settings -> MCP" })}
        </Button>
      }
    >
      <McpSummaryStrip
        loading={loading}
        error={error}
        config={config}
        enabledCount={enabledCount}
        disabledCount={disabledCount}
        totalCount={totalCount}
        hasServers={hasServers}
        t={t}
      />

      <McpManagerBody
        loading={loading}
        error={error}
        config={config}
        fromStore={fromStore}
        saveError={saveError}
        savingId={savingId}
        onToggle={handleToggle}
        t={t}
      />
    </ReportPage>
  )
}

function McpManagerBody({
  loading,
  error,
  config,
  fromStore,
  saveError,
  savingId,
  onToggle,
  t,
}: {
  loading: boolean
  error: string | null
  config: McpConfig | null
  fromStore: boolean
  saveError: string | null
  savingId: string | null
  onToggle: (serverId: string, enabled: boolean) => Promise<void>
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  if (loading) {
    return (
      <EditorialEmptyState
        testId="mcp-loading"
        className="flex-1"
        icon={<Loader2 className="h-5 w-5 animate-spin" />}
        title={t("mcpManager.loadingText")}
        description={t("mcpManager.summaryLoading")}
      />
    )
  }
  if (error !== null) {
    return (
      <div data-testid="mcp-error" role="alert" className="flex flex-1 flex-col">
        <EditorialEmptyState
          className="flex-1"
          icon={<AlertTriangle className="h-5 w-5 text-destructive" />}
          title={t("mcpManager.summaryError")}
          description={t("mcpManager.readErrorNotice")}
        >
          <span className="sr-only">{error}</span>
        </EditorialEmptyState>
      </div>
    )
  }
  if (config === null) {
    return (
      <EditorialEmptyState
        testId="mcp-empty"
        className="flex-1"
        icon={<Server className="h-5 w-5" />}
        title={t("mcpManager.summaryNoProject")}
        description={t("mcpManager.noProjectNotice")}
      />
    )
  }
  if (config.servers.length === 0) {
    return (
      <EditorialEmptyState
        testId="mcp-empty"
        className="flex-1"
        icon={<Server className="h-5 w-5" />}
        title={t("mcpManager.summaryNoServers")}
        description={fromStore ? t("mcpManager.emptyConfigured") : t("mcpManager.emptyMissingStore")}
      />
    )
  }
  return (
    <>
      {saveError !== null ? (
        <div
          data-testid="mcp-save-error"
          role="alert"
          className={`w-full rounded-xl border px-4 py-2.5 text-xs ${reportToneClass("error")}`}
        >
          {t("mcpManager.saveErrorLine", { error: saveError })}
        </div>
      ) : null}
      <McpServerListSection servers={config.servers} savingId={savingId} onToggle={onToggle} t={t} />
    </>
  )
}

function McpSummaryStrip({
  loading,
  error,
  config,
  enabledCount,
  disabledCount,
  totalCount,
  hasServers,
  t,
}: {
  loading: boolean
  error: string | null
  config: McpConfig | null
  enabledCount: number
  disabledCount: number
  totalCount: number
  hasServers: boolean
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  return (
    <div className={hasServers ? "grid grid-cols-1 gap-3 md:grid-cols-2" : "w-full"}>
      <ReportSection title={t("mcpManager.nextStepTitle")} className="h-full">
        <p className="text-base font-semibold">
          {loading
            ? t("mcpManager.summaryLoading")
            : error !== null
              ? t("mcpManager.summaryError")
              : config === null
                ? t("mcpManager.summaryNoProject")
                : totalCount === 0
                  ? t("mcpManager.summaryNoServers")
                  : t("mcpManager.summaryActiveCount", {
                      enabled: enabledCount,
                      total: totalCount,
                    })}
        </p>
      </ReportSection>
      {hasServers ? (
        <ReportSection title={t("mcpManager.title")} className="h-full">
          <dl className="grid grid-cols-2 gap-3 text-xs text-muted-foreground">
            <div className="rounded-xl bg-secondary/45 px-3 py-2">
              <dt>{t("mcpManager.statusEnabled")}</dt>
              <dd className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                {enabledCount}
              </dd>
            </div>
            <div className="rounded-xl bg-secondary/45 px-3 py-2">
              <dt>{t("mcpManager.statusDisabled")}</dt>
              <dd className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                {disabledCount}
              </dd>
            </div>
          </dl>
        </ReportSection>
      ) : null}
    </div>
  )
}

function McpServerListSection({
  servers,
  savingId,
  onToggle,
  t,
}: {
  servers: McpConfig["servers"]
  savingId: string | null
  onToggle: (serverId: string, enabled: boolean) => Promise<void>
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  return (
    <ul
      data-testid="mcp-server-list"
      className="grid flex-1 content-start grid-cols-1 gap-3 lg:grid-cols-2 xl:grid-cols-3"
    >
      {servers.map((server) => (
        <li
          key={server.id}
          data-testid={`mcp-server-${server.id}`}
          className="flex h-full flex-col justify-between gap-2.5 rounded-2xl border border-border/75 bg-card p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
              <span className="truncate">{server.name}</span>
              <span
                data-testid={`mcp-server-status-${server.id}`}
                className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${
                  server.enabled
                    ? "bg-success/15 text-success-foreground"
                    : "bg-secondary text-muted-foreground"
                }`}
              >
                {server.enabled ? t("mcpManager.statusEnabled") : t("mcpManager.statusDisabled")}
              </span>
            </div>
            <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                role="switch"
                aria-checked={server.enabled}
                aria-label={t(server.enabled ? "mcpManager.disableAria" : "mcpManager.enableAria", {
                  name: server.name,
                })}
                checked={server.enabled}
                disabled={savingId !== null}
                onChange={(event) => void onToggle(server.id, event.target.checked)}
              />
              {savingId === server.id
                ? t("mcpManager.saving")
                : server.enabled
                  ? t("mcpManager.disable")
                  : t("mcpManager.enable")}
            </label>
          </div>
          <dl className="flex flex-wrap gap-x-4 gap-y-1.5 border-t border-border/65 pt-2.5 text-xs text-muted-foreground">
            <div className="flex gap-1">
              <dt>{t("mcpManager.transportLabel")}</dt>
              <dd className="font-mono text-foreground">{server.transport}</dd>
            </div>
            <div className="flex gap-1">
              <dt>{t("mcpManager.toolsLabel")}</dt>
              <dd className="tabular-nums text-foreground">
                {t("mcpManager.toolsCount", { count: server.tools.length })}
              </dd>
            </div>
            {server.command ? (
              <div className="flex gap-1">
                <dt>{t("mcpManager.commandLabel")}</dt>
                <dd className="font-mono text-foreground">{server.command}</dd>
              </div>
            ) : null}
          </dl>
        </li>
      ))}
    </ul>
  )
}
