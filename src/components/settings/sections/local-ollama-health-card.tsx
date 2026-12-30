// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 本地 Ollama（严格回环）一键探测健康管理卡片。
 * 供设置页 LLM 分组通过 `React.lazy` 按需挂载，零静态引用 `src/lib/novel/canon/**`。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Activity,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import {
  assertLoopbackOllamaBaseUrl,
  DEFAULT_LOCAL_OLLAMA_BASE_URL,
  probeLocalOllamaHealth,
  type LocalOllamaHealthResult,
  type LocalOllamaModelInfo,
  type OllamaCapabilityBadge,
} from "@/lib/ollama-health-probe"
import { toErrorMessage } from "@/lib/utils"

const K = "settings.ollamaHealth"

const BADGE_STYLE_MAP: Readonly<Record<OllamaCapabilityBadge, string>> = {
  embedding: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  tools: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  thinking: "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300",
  vision: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
}

const BADGE_FALLBACK_LABEL: Readonly<Record<OllamaCapabilityBadge, string>> = {
  embedding: "Embedding",
  tools: "Tools",
  thinking: "Thinking",
  vision: "Vision",
}

export interface LocalOllamaHealthCardProps {
  /** 当前配置的 Ollama 服务地址（默认回退至 `http://127.0.0.1:11434`）。 */
  baseUrl?: string
  /** 可选：点击模型条目上的选用按钮时回传模型名。 */
  onSelectModel?: (modelName: string) => void
}

function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0"
  if (tokens >= 1024 && tokens % 1024 === 0) {
    return `${tokens / 1024}K`
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K`
  }
  return String(tokens)
}

function formatModelSize(bytes: number | null): string | null {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return null
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 1) {
    return `${gb.toFixed(1)} GB`
  }
  const mb = bytes / (1024 * 1024)
  return `${Math.max(1, Math.round(mb))} MB`
}

function CapabilityBadgeChip({ badge }: { badge: OllamaCapabilityBadge }) {
  const { t } = useTranslation()
  return (
    <span
      data-testid={`ollama-cap-badge-${badge}`}
      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[0.6875rem] font-medium leading-none ${BADGE_STYLE_MAP[badge]}`}
    >
      {t(`${K}.badge.${badge}`, { defaultValue: BADGE_FALLBACK_LABEL[badge] })}
    </span>
  )
}

function OllamaModelRow({
  model,
  onSelectModel,
}: {
  model: LocalOllamaModelInfo
  onSelectModel?: (modelName: string) => void
}) {
  const { t } = useTranslation()
  const sizeLabel = formatModelSize(model.sizeBytes)
  const ctxLabel = formatContextWindow(model.contextLength)

  return (
    <li
      data-testid={`ollama-model-item-${model.name}`}
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background/80 px-2.5 py-2"
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate font-mono text-xs font-medium text-foreground">
            {model.name}
          </span>
          {model.parameterSize ? (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground">
              {model.parameterSize}
            </span>
          ) : null}
          {sizeLabel ? (
            <span className="text-[0.6875rem] text-muted-foreground">{sizeLabel}</span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            data-testid={`ollama-model-ctx-${model.name}`}
            className="inline-flex items-center rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground leading-none"
          >
            {t(`${K}.contextWindow`, {
              size: ctxLabel,
              defaultValue: `Ctx ${ctxLabel}`,
            })}
          </span>
          {model.capabilityBadges.map((badge) => (
            <CapabilityBadgeChip key={badge} badge={badge} />
          ))}
        </div>
      </div>

      {onSelectModel ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => onSelectModel(model.name)}
          className="h-7 shrink-0 px-2 text-xs"
          data-testid={`ollama-select-model-${model.name}`}
        >
          {t(`${K}.useModelAction`, { defaultValue: "Use" })}
        </Button>
      ) : null}
    </li>
  )
}

function OllamaBlockedNotice({
  reason,
  isRedirectBlock,
}: {
  reason?: string
  isRedirectBlock?: boolean
}) {
  const { t } = useTranslation()
  return (
    <div
      role="alert"
      data-testid="ollama-health-blocked"
      className="flex items-start gap-2 rounded-md border border-warning/50 bg-warning/10 px-2.5 py-2 text-xs text-warning-foreground"
    >
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="font-medium">
          {t(`${K}.blockedTitle`, {
            defaultValue: "Probe disabled for non-loopback endpoint",
          })}
        </div>
        <p className="text-muted-foreground">
          {isRedirectBlock
            ? t(`${K}.redirectBlockedDesc`, {
                defaultValue:
                  "The local endpoint returned a redirect response and was blocked by security policy.",
              })
            : t(`${K}.blockedDesc`, {
                defaultValue:
                  "To prevent SSRF and air-gap egress, local health probing only allows http://127.0.0.1, http://localhost, or http://[::1] and blocks cross-host redirects.",
              })}
        </p>
        {reason ? (
          <p className="break-all font-mono text-[0.6875rem] text-muted-foreground">{reason}</p>
        ) : null}
      </div>
    </div>
  )
}

function OllamaOfflineNotice({ result }: { result: LocalOllamaHealthResult }) {
  const { t } = useTranslation()
  let message: string
  if (result.errorCode === "timeout") {
    message = t(`${K}.offlineTimeout`, {
      defaultValue:
        "Timed out connecting to local Ollama. Ensure the local Ollama daemon is running and reachable.",
    })
  } else if (result.errorCode === "http_error") {
    const detail = result.errorMessage ?? "HTTP error"
    message = t(`${K}.offlineHttpError`, {
      detail,
      defaultValue: `Local Ollama returned an error response (${detail}).`,
    })
  } else {
    message = t(`${K}.offlineNetwork`, {
      defaultValue:
        "Unable to reach local Ollama. Start Ollama locally (e.g. ollama serve) and retry.",
    })
  }

  return (
    <div
      role="status"
      data-testid="ollama-health-status-offline"
      className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-2.5 py-2 text-xs text-destructive"
    >
      <XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="font-medium">
          {t(`${K}.statusOffline`, { defaultValue: "Offline" })}
        </div>
        <p>{message}</p>
        {result.errorMessage ? (
          <p className="break-all font-mono text-[0.6875rem] text-muted-foreground">
            {result.errorMessage}
          </p>
        ) : null}
      </div>
    </div>
  )
}

function OllamaOnlineSection({
  result,
  onSelectModel,
}: {
  result: LocalOllamaHealthResult
  onSelectModel?: (modelName: string) => void
}) {
  const { t } = useTranslation()
  const summaryText =
    result.latencyMs !== null
      ? t(`${K}.onlineSummary`, {
          count: result.models.length,
          latencyMs: result.latencyMs,
          defaultValue: `Connected to local Ollama, found ${result.models.length} model(s) (${result.latencyMs} ms)`,
        })
      : t(`${K}.onlineSummaryNoLatency`, {
          count: result.models.length,
          defaultValue: `Connected to local Ollama, found ${result.models.length} model(s)`,
        })

  return (
    <div className="space-y-2" data-testid="ollama-health-status-online">
      <div
        role="status"
        className="flex items-center gap-2 rounded-md border border-success/40 bg-success/5 px-2.5 py-1.5 text-xs text-success-foreground"
      >
        <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="font-medium">
          {t(`${K}.statusOnline`, { defaultValue: "Online" })}
        </span>
        <span className="text-muted-foreground">{summaryText}</span>
      </div>

      {result.models.length === 0 ? (
        <p className="rounded-md border border-dashed border-border px-2.5 py-2 text-xs text-muted-foreground">
          {t(`${K}.noModels`, {
            defaultValue:
              "Service is online, but no local models are installed yet. Run ollama pull to install a model.",
          })}
        </p>
      ) : (
        <ul
          data-testid="ollama-health-model-list"
          className="max-h-60 space-y-1.5 overflow-y-auto pr-0.5"
        >
          {result.models.map((model) => (
            <OllamaModelRow
              key={model.name}
              model={model}
              onSelectModel={onSelectModel}
            />
          ))}
        </ul>
      )}
    </div>
  )
}

export function LocalOllamaHealthCard({
  baseUrl,
  onSelectModel,
}: LocalOllamaHealthCardProps) {
  const { t } = useTranslation()
  const effectiveBaseUrl = baseUrl?.trim() || DEFAULT_LOCAL_OLLAMA_BASE_URL

  const loopbackCheck = useMemo(() => {
    try {
      return {
        ok: true as const,
        normalizedUrl: assertLoopbackOllamaBaseUrl(effectiveBaseUrl),
      }
    } catch (err) {
      console.warn("[local-ollama-health-card] blocked non-loopback endpoint:", err)
      return {
        ok: false as const,
        reason: toErrorMessage(err),
      }
    }
  }, [effectiveBaseUrl])

  const [probing, setProbing] = useState(false)
  const [result, setResult] = useState<LocalOllamaHealthResult | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const seqRef = useRef(0)

  useEffect(() => {
    abortRef.current?.abort()
    abortRef.current = null
    seqRef.current += 1
    setProbing(false)
    setResult(null)
    return () => {
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [effectiveBaseUrl])

  const handleProbe = useCallback(async () => {
    if (!loopbackCheck.ok) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const currentSeq = seqRef.current + 1
    seqRef.current = currentSeq

    setProbing(true)
    try {
      const probed = await probeLocalOllamaHealth(loopbackCheck.normalizedUrl, {
        bypassCapabilityCache: true,
        signal: controller.signal,
      })
      if (seqRef.current === currentSeq) {
        setResult(probed)
      }
    } catch (err) {
      console.warn("[local-ollama-health-card] unexpected probe exception:", err)
      if (seqRef.current === currentSeq) {
        setResult({
          status: "offline",
          baseUrl: loopbackCheck.normalizedUrl,
          latencyMs: null,
          models: [],
          errorCode: "network_error",
          errorMessage: toErrorMessage(err),
        })
      }
    } finally {
      if (seqRef.current === currentSeq) {
        setProbing(false)
      }
    }
  }, [loopbackCheck])

  return (
    <section
      data-testid="local-ollama-health-card"
      className="space-y-2.5 rounded-lg border border-border/70 bg-muted/20 p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <Activity className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span>{t(`${K}.title`, { defaultValue: "Local Ollama Health" })}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {t(`${K}.subtitle`, {
              defaultValue:
                "Strictly loopback-only (127.0.0.1 / localhost / [::1]) probe for installed models and capabilities",
            })}
          </p>
        </div>

        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!loopbackCheck.ok || probing}
          onClick={() => void handleProbe()}
          data-testid="ollama-health-probe-btn"
          className="shrink-0 gap-1.5 text-xs"
        >
          {probing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>
            {probing
              ? t(`${K}.probingButton`, { defaultValue: "Probing..." })
              : t(`${K}.probeButton`, { defaultValue: "Probe Local Ollama" })}
          </span>
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <span>{t(`${K}.endpointLabel`, { defaultValue: "Loopback endpoint" })}:</span>
        <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[0.6875rem] text-foreground">
          {loopbackCheck.ok ? loopbackCheck.normalizedUrl : effectiveBaseUrl}
        </code>
      </div>

      {!loopbackCheck.ok ? (
        <OllamaBlockedNotice reason={loopbackCheck.reason} />
      ) : result === null ? (
        <p data-testid="ollama-health-idle" className="text-xs text-muted-foreground">
          {t(`${K}.idleHint`, {
            defaultValue:
              "Click Probe to inspect local Ollama status, installed models, context windows, and capability badges.",
          })}
        </p>
      ) : result.status === "blocked" ? (
        <OllamaBlockedNotice
          reason={result.errorMessage}
          isRedirectBlock={result.errorCode === "redirect_blocked"}
        />
      ) : result.status === "offline" ? (
        <OllamaOfflineNotice result={result} />
      ) : (
        <OllamaOnlineSection result={result} onSelectModel={onSelectModel} />
      )}
    </section>
  )
}
