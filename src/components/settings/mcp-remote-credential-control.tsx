import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  deleteRemoteCredential,
  hasRemoteCredential,
  setRemoteCredential,
} from "@/lib/mcp/remote-transport"
import { logger, toErrorMessage } from "@/lib/utils"

export interface McpRemoteCredentialControlProps {
  serverId: string
  idPrefix?: string
  onCredentialChange?: (configured: boolean) => void
}

type BusyAction = "save" | "clear" | null
type StatusNotice = { kind: "ok" | "error"; text: string } | null

function useRemoteCredentialState(
  serverId: string,
  onCredentialChange?: (configured: boolean) => void,
) {
  const { t } = useTranslation()
  const trimmedServerId = serverId.trim()
  const [tokenInput, setTokenInput] = useState("")
  const [configured, setConfigured] = useState(false)
  const [busyAction, setBusyAction] = useState<BusyAction>(null)
  const [statusNotice, setStatusNotice] = useState<StatusNotice>(null)
  const mountedRef = useRef(true)
  const probeReqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const reqId = ++probeReqRef.current
    if (!trimmedServerId) {
      setConfigured(false)
      setStatusNotice(null)
      return
    }
    void hasRemoteCredential(trimmedServerId)
      .then((present) => {
        if (!mountedRef.current || probeReqRef.current !== reqId) return
        setConfigured(Boolean(present))
      })
      .catch((err) => {
        logger.warn("McpRemoteCredentialControl", "hasRemoteCredential probe failed", { serverId: trimmedServerId, error: toErrorMessage(err) })
        if (!mountedRef.current || probeReqRef.current !== reqId) return
        setConfigured(false)
      })
  }, [trimmedServerId])

  const busy = busyAction !== null

  async function runCredentialMutation(
    action: "save" | "clear",
    operation: () => Promise<boolean>,
    successKey: string,
    nextConfigured: boolean,
  ) {
    setBusyAction(action)
    setStatusNotice(null)
    try {
      await operation()
      if (!mountedRef.current) return
      setTokenInput("")
      setConfigured(nextConfigured)
      setStatusNotice({ kind: "ok", text: t(successKey) })
      onCredentialChange?.(nextConfigured)
    } catch (err) {
      if (!mountedRef.current) return
      setStatusNotice({
        kind: "error",
        text: t("mcp.transport.credential.error", { message: toErrorMessage(err) }),
      })
    } finally {
      if (mountedRef.current) setBusyAction(null)
    }
  }

  async function handleSave() {
    const token = tokenInput.trim()
    if (!trimmedServerId) {
      setStatusNotice({ kind: "error", text: t("mcp.transport.credential.needServerId") })
      return
    }
    if (!token || busy) return
    await runCredentialMutation(
      "save",
      () => setRemoteCredential(trimmedServerId, token),
      "mcp.transport.credential.saved",
      true,
    )
  }

  async function handleClear() {
    if (!trimmedServerId) {
      setStatusNotice({ kind: "error", text: t("mcp.transport.credential.needServerId") })
      return
    }
    if (busy) return
    await runCredentialMutation(
      "clear",
      () => deleteRemoteCredential(trimmedServerId),
      "mcp.transport.credential.cleared",
      false,
    )
  }

  return {
    t,
    trimmedServerId,
    tokenInput,
    setTokenInput,
    configured,
    busy,
    statusNotice,
    handleSave,
    handleClear,
  }
}

export function McpRemoteCredentialControl({
  serverId,
  idPrefix = "mcp-remote",
  onCredentialChange,
}: McpRemoteCredentialControlProps) {
  const {
    t,
    trimmedServerId,
    tokenInput,
    setTokenInput,
    configured,
    busy,
    statusNotice,
    handleSave,
    handleClear,
  } = useRemoteCredentialState(serverId, onCredentialChange)

  const inputId = `${idPrefix}-credential-input`
  const hintId = `${idPrefix}-credential-hint`

  return (
    <div className="space-y-1.5" data-testid={`${idPrefix}-credential-control`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label htmlFor={inputId}>{t("mcp.transport.credential.label")}</Label>
        <span
          className="text-xs text-muted-foreground"
          data-testid={`${idPrefix}-credential-status`}
        >
          {configured
            ? t("mcp.transport.credential.present")
            : t("mcp.transport.credential.absent")}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={inputId}
          type="password"
          autoComplete="off"
          className="min-w-[12rem] flex-1"
          aria-describedby={hintId}
          disabled={busy || !trimmedServerId}
          value={tokenInput}
          onChange={(event) => setTokenInput(event.target.value)}
          placeholder={t("mcp.transport.credential.placeholder")}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || !trimmedServerId || !tokenInput.trim()}
          data-testid={`${idPrefix}-credential-save`}
          onClick={() => void handleSave()}
        >
          {t("mcp.transport.credential.save")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || !trimmedServerId || !configured}
          data-testid={`${idPrefix}-credential-clear`}
          onClick={() => void handleClear()}
        >
          {t("mcp.transport.credential.clear")}
        </Button>
      </div>
      <p id={hintId} className="text-xs text-muted-foreground">
        {t("mcp.transport.credential.hint")}
      </p>
      {statusNotice ? (
        <p
          role={statusNotice.kind === "error" ? "alert" : "status"}
          className={
            statusNotice.kind === "error"
              ? "text-xs text-destructive"
              : "text-xs text-muted-foreground"
          }
          data-testid={`${idPrefix}-credential-notice`}
        >
          {statusNotice.text}
        </p>
      ) : null}
    </div>
  )
}
