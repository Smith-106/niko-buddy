import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  clearVaultDegradationState,
  getVaultDegradationState,
  isOsVaultAvailable,
  subscribeVaultDegradation,
  type VaultDegradationState,
} from "@/lib/credential-ref-helpers"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"

/**
 * 显式呈现桌面端 OS 钥匙串降级至 `enc::v2` 的安全提示与一键重试入口（D4.1）。
 * 正常使用 OS Keyring 时零渲染开销，仅在降级发生时显示可见告警。
 */
export function VaultStatusBanner({
  onRetryMigrate,
}: {
  onRetryMigrate?: () => Promise<void>
}) {
  const { t } = useTranslation()
  const [state, setState] = useState<VaultDegradationState>(() => getVaultDegradationState())
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    setState(getVaultDegradationState())
    return subscribeVaultDegradation((next) => setState(next))
  }, [])

  if (!state.degraded) return null

  async function handleRetry() {
    setRetrying(true)
    try {
      const available = await isOsVaultAvailable()
      if (!available) {
        toast.info(t("settings.sections.llm.vaultDegradedStillUnavailable"))
        return
      }
      const beforeCount = getVaultDegradationState().failedKeyCount
      let reportedFailures = 0
      if (onRetryMigrate) {
        await onRetryMigrate()
      } else {
        const { migrateAllSecretsToVault } = await import("@/lib/project-store")
        const report = await migrateAllSecretsToVault()
        if (!report.vaultAvailable) {
          toast.info(t("settings.sections.llm.vaultDegradedStillUnavailable"))
          return
        }
        reportedFailures = report.failedCount
      }
      const afterState = getVaultDegradationState()
      if (reportedFailures > 0 || afterState.failedKeyCount > beforeCount) {
        toast.error(
          t("settings.sections.llm.vaultRetryFailed", {
            message: afterState.reason || "vault_put_secret failed",
          }),
        )
        return
      }
      clearVaultDegradationState()
      toast.success(t("settings.sections.llm.vaultRecovered"))
    } catch (err) {
      toast.error(
        t("settings.sections.llm.vaultRetryFailed", {
          message: toErrorMessage(err),
        }),
      )
    } finally {
      setRetrying(false)
    }
  }

  return (
    <div
      role="alert"
      data-testid="vault-degradation-banner"
      className="rounded-lg border border-warning/60 bg-warning/10 px-4 py-3 text-xs space-y-1.5"
    >
      <div className="font-semibold text-foreground">
        {t("settings.sections.llm.vaultDegradedTitle")}
      </div>
      <p className="text-muted-foreground">
        {t("settings.sections.llm.vaultDegradedDesc", {
          count: state.failedKeyCount,
        })}
        {state.reason ? ` (${state.reason})` : ""}
      </p>
      <div className="pt-1">
        <button
          type="button"
          disabled={retrying}
          data-testid="vault-degradation-retry-btn"
          onClick={() => void handleRetry()}
          className="rounded-md border border-border bg-background px-3 py-1 text-xs font-medium hover:bg-accent disabled:opacity-50"
        >
          {retrying
            ? t("settings.sections.llm.vaultRetrying")
            : t("settings.sections.llm.vaultRetryBtn")}
        </button>
      </div>
    </div>
  )
}
