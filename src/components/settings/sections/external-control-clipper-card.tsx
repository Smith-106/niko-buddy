// SPDX-License-Identifier: GPL-3.0-only

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, Check, Copy, KeyRound, Plus, RefreshCw, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  addClipperAllowedExtension,
  getClipperAllowedExtensions,
  getClipperPairingToken,
  getClipperTokenStatus,
  isMcpTokenStatus,
  removeClipperAllowedExtension,
  rotateClipperToken,
  type McpTokenStatus,
} from "@/commands/mcp-server"
import { toErrorMessage } from "@/lib/utils"

export interface ExternalControlClipperCardProps {
  /** 允许父组件在首轮状态探测完成后再拉取 Clipper 凭据与白名单。 */
  loadEnabled?: boolean
}

const EXTENSION_ID_PATTERN = /^[A-Za-z0-9-]{16,64}$/

function tryLegacyClipboardCopy(text: string): boolean {
  if (typeof document === "undefined" || typeof document.execCommand !== "function") {
    return false
  }
  const textarea = document.createElement("textarea")
  textarea.value = text
  textarea.setAttribute("readonly", "")
  textarea.style.position = "fixed"
  textarea.style.left = "-9999px"
  textarea.style.top = "0"
  textarea.style.opacity = "0"
  document.body.appendChild(textarea)
  try {
    textarea.focus()
    textarea.select()
    return document.execCommand("copy")
  } finally {
    textarea.value = ""
    document.body.removeChild(textarea)
  }
}

function useExternalControlClipper(loadEnabled: boolean) {
  const { t } = useTranslation()
  const [tokenStatus, setTokenStatus] = useState<McpTokenStatus | null>(null)
  const [extensions, setExtensions] = useState<string[]>([])
  const [inputId, setInputId] = useState("")
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!loadEnabled) return
    let cancelled = false
    void Promise.all([getClipperTokenStatus(), getClipperAllowedExtensions()])
      .then(([status, allowlist]) => {
        if (cancelled || !mountedRef.current) return
        setTokenStatus(isMcpTokenStatus(status) ? status : null)
        setExtensions(Array.isArray(allowlist) ? allowlist : [])
        setError(null)
      })
      .catch((e: unknown) => {
        const msg = toErrorMessage(e)
        console.warn("[external-control] Failed to load Clipper credentials:", msg)
        if (!cancelled && mountedRef.current) setError(msg)
      })
    return () => {
      cancelled = true
    }
  }, [loadEnabled])

  const copyToken = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const pairingToken = await getClipperPairingToken()
      try {
        await navigator.clipboard.writeText(pairingToken)
      } catch (clipboardErr: unknown) {
        if (!tryLegacyClipboardCopy(pairingToken)) {
          throw clipboardErr
        }
      }
      if (!mountedRef.current) return
      setCopied(true)
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null
        if (mountedRef.current) setCopied(false)
      }, 1500)
    } catch (e: unknown) {
      const msg = toErrorMessage(e)
      console.warn("[external-control] Failed to copy Clipper token:", msg)
      if (mountedRef.current) setError(msg)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [])

  const rotateToken = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const next = await rotateClipperToken()
      if (mountedRef.current) setTokenStatus(isMcpTokenStatus(next) ? next : null)
    } catch (e: unknown) {
      const msg = toErrorMessage(e)
      console.warn("[external-control] Failed to rotate Clipper token:", msg)
      if (mountedRef.current) setError(msg)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [])

  const addExtension = useCallback(async () => {
    const trimmed = inputId.trim()
    if (!EXTENSION_ID_PATTERN.test(trimmed)) {
      setError(
        t("settings.sections.externalControl.clipper.allowlistPlaceholder", {
          defaultValue: "Paste browser extension ID (16-64 letters, digits, or hyphens)",
        }),
      )
      return
    }
    setBusy(true)
    setError(null)
    try {
      const next = await addClipperAllowedExtension(trimmed)
      if (!mountedRef.current) return
      setExtensions(Array.isArray(next) ? next : [])
      setInputId("")
    } catch (e: unknown) {
      const msg = toErrorMessage(e)
      console.warn("[external-control] Failed to add Clipper extension ID:", msg)
      if (mountedRef.current) setError(msg)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [inputId, t])

  const removeExtension = useCallback(async (extensionId: string) => {
    setBusy(true)
    setError(null)
    try {
      const next = await removeClipperAllowedExtension(extensionId)
      if (mountedRef.current) setExtensions(Array.isArray(next) ? next : [])
    } catch (e: unknown) {
      const msg = toErrorMessage(e)
      console.warn("[external-control] Failed to remove Clipper extension ID:", msg)
      if (mountedRef.current) setError(msg)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [])

  return {
    tokenStatus,
    extensions,
    inputId,
    setInputId,
    busy,
    copied,
    error,
    copyToken,
    rotateToken,
    addExtension,
    removeExtension,
  }
}

interface ClipperAllowlistSectionProps {
  extensions: string[]
  inputId: string
  busy: boolean
  onInputChange: (next: string) => void
  onAdd: () => void
  onRemove: (extensionId: string) => void
}

function ClipperAllowlistSection({
  extensions,
  inputId,
  busy,
  onInputChange,
  onAdd,
  onRemove,
}: ClipperAllowlistSectionProps) {
  const { t } = useTranslation()

  return (
    <div className="space-y-2">
      <div className="text-xs font-medium">
        {t("settings.sections.externalControl.clipper.allowlistTitle", {
          defaultValue: "Allowed Browser Extension IDs",
        })}
      </div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          onAdd()
        }}
      >
        <input
          type="text"
          value={inputId}
          disabled={busy}
          onChange={(e) => onInputChange(e.target.value)}
          aria-label={t("settings.sections.externalControl.clipper.allowlistTitle")}
          placeholder={t("settings.sections.externalControl.clipper.allowlistPlaceholder", {
            defaultValue: "Paste browser extension ID (16-64 letters, digits, or hyphens)",
          })}
          data-testid="clipper-extension-input"
          className="h-8 min-w-[220px] flex-1 rounded-md border border-border/60 bg-background px-2.5 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
        />
        <Button type="submit" size="sm" disabled={busy} data-testid="clipper-extension-add">
          <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          {t("settings.sections.externalControl.clipper.allowlistAdd", {
            defaultValue: "Add Extension ID",
          })}
        </Button>
      </form>

      {extensions.length === 0 ? (
        <p
          className="rounded-md border border-dashed border-border/60 px-3 py-2.5 text-center text-xs text-muted-foreground"
          data-testid="clipper-extension-empty"
        >
          {t("settings.sections.externalControl.clipper.allowlistEmpty", {
            defaultValue:
              "No extension IDs registered yet (all browser extension cross-origin requests are denied by default).",
          })}
        </p>
      ) : (
        <ul
          className="divide-y divide-border/60 rounded-md border border-border/60"
          data-testid="clipper-extension-list"
        >
          {extensions.map((extId, idx) => (
            <li
              key={extId}
              data-testid={`clipper-extension-item-${idx}`}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <code
                className="min-w-0 flex-1 break-all font-mono text-xs"
                data-testid={`clipper-extension-id-${idx}`}
              >
                {extId}
              </code>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                className="h-6 px-2 text-[0.6875rem]"
                data-testid={`clipper-extension-remove-${idx}`}
                onClick={() => onRemove(extId)}
              >
                <Trash2 className="mr-1 h-3 w-3" aria-hidden="true" />
                {t("settings.sections.externalControl.clipper.allowlistRemove", {
                  defaultValue: "Remove",
                })}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * Web Clipper 最小权限专属凭据与浏览器扩展 ID 白名单管理卡片（Wave 2 G-23）。
 *
 * - Clipper 令牌与 MCP 工具令牌完全隔离，仅允许访问 `/clipper/*`。
 * - 常规渲染仅展示脱敏预览与指纹；仅在用户显式点击「复制」时读取一次性配对令牌并立即写入剪贴板。
 * - 浏览器扩展 Origin 默认 fail-closed，只有登记在此白名单中的扩展 ID 才可跨域写入。
 */
export function ExternalControlClipperCard({
  loadEnabled = true,
}: ExternalControlClipperCardProps) {
  const { t } = useTranslation()
  const clipper = useExternalControlClipper(loadEnabled)

  return (
    <div
      className="space-y-4 rounded-lg border border-border/60 p-4"
      data-testid="external-control-clipper-card"
    >
      <div>
        <div className="flex items-center gap-1.5 text-sm font-medium">
          <KeyRound className="h-4 w-4 text-primary" aria-hidden="true" />
          <span>
            {t("settings.sections.externalControl.clipper.title", {
              defaultValue: "Web Clipper Dedicated Credentials",
            })}
          </span>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("settings.sections.externalControl.clipper.description", {
            defaultValue:
              "The browser clipper extension uses a dedicated least-privilege token that cannot invoke MCP tools, and must register its extension ID below before cross-origin requests are allowed.",
          })}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/20 px-3 py-2">
        <div className="min-w-0 text-xs">
          <code className="font-mono" data-testid="clipper-token-preview">
            {clipper.tokenStatus?.configured ? clipper.tokenStatus.maskedPreview : "—"}
          </code>
          {clipper.tokenStatus?.fingerprint ? (
            <span className="ml-2 text-muted-foreground" data-testid="clipper-token-fingerprint">
              #{clipper.tokenStatus.fingerprint}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={clipper.busy}
            data-testid="clipper-copy-token"
            onClick={() => void clipper.copyToken()}
          >
            {clipper.copied ? (
              <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Copy className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            )}
            {clipper.copied
              ? t("settings.sections.externalControl.clipper.copiedToken", {
                  defaultValue: "Clipper Token Copied",
                })
              : t("settings.sections.externalControl.clipper.copyToken", {
                  defaultValue: "Copy Clipper Token",
                })}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={clipper.busy}
            data-testid="clipper-rotate-token"
            onClick={() => void clipper.rotateToken()}
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {t("settings.sections.externalControl.clipper.rotateToken", {
              defaultValue: "Rotate Clipper Token",
            })}
          </Button>
        </div>
      </div>

      <ClipperAllowlistSection
        extensions={clipper.extensions}
        inputId={clipper.inputId}
        busy={clipper.busy}
        onInputChange={clipper.setInputId}
        onAdd={() => void clipper.addExtension()}
        onRemove={(id) => void clipper.removeExtension(id)}
      />

      {clipper.error ? (
        <div
          role="alert"
          data-testid="clipper-card-error"
          className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{clipper.error}</span>
        </div>
      ) : null}
    </div>
  )
}
