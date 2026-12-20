// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { useEffect, useState } from "react"
import { WifiOff, X } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useNetworkOnline } from "@/lib/network-status"

/**
 * 离线降级提示横幅：检测到断网时提示用户本地写作、草稿保存与本地模型（如 Ollama）仍可用，
 * 云端 AI 请求将在网络恢复后自动恢复；支持临时关闭并在下次断网时重新唤醒。
 */
export function NetworkStatusBanner() {
  const { t } = useTranslation()
  const online = useNetworkOnline()
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    if (online && dismissed) {
      setDismissed(false)
    }
  }, [online, dismissed])

  if (online || dismissed) return null

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="network-offline-banner"
      className="flex items-center justify-between gap-3 border-b border-warning/30 bg-warning/10 px-4 py-1.5 text-xs text-foreground"
    >
      <div className="flex min-w-0 items-center gap-2">
        <WifiOff className="h-3.5 w-3.5 shrink-0 text-warning-foreground" aria-hidden="true" />
        <span className="truncate">
          {t("appLayout.offlineBanner")}
        </span>
      </div>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label={t("common.close")}
        data-testid="network-offline-banner-dismiss"
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}
