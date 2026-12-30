// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 项目级双门控验证自动采纳开关栏（仅限 UI 勾选，默认关闭，严禁经 `settings.set` 远程修改）。
 */

import { useCallback, useState } from "react"
import { useTranslation } from "react-i18next"
import { ShieldCheck } from "lucide-react"
import { persistNovelConfigPatch } from "@/lib/novel/control-plane"
import { toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"

export interface AntigravityAcpVerifiedAutoAcceptBarProps {
  projectPath: string
}

export function AntigravityAcpVerifiedAutoAcceptBar({
  projectPath,
}: AntigravityAcpVerifiedAutoAcceptBarProps) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const setNovelConfig = useWikiStore((s) => s.setNovelConfig)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const enabled = novelConfig?.verifiedAutoAcceptEnabled === true
  const trimmedPath = projectPath.trim()

  const handleToggle = useCallback(
    async (next: boolean) => {
      if (!trimmedPath || busy) return
      setBusy(true)
      setError(null)
      try {
        await persistNovelConfigPatch({
          patch: { verifiedAutoAcceptEnabled: next },
          prev: novelConfig,
          projectId: project?.id,
          projectPath: trimmedPath,
          apply: (patch) => setNovelConfig(patch),
        })
      } catch (err: unknown) {
        setError(toErrorMessage(err))
      } finally {
        setBusy(false)
      }
    },
    [busy, novelConfig, project?.id, setNovelConfig, trimmedPath],
  )

  if (!trimmedPath) return null

  return (
    <div
      data-testid="acp-verified-auto-accept-bar"
      className="border-b border-border/50 bg-muted/15 px-3 py-2 text-xs"
    >
      <label className="flex cursor-pointer items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5 h-3.5 w-3.5 shrink-0"
          checked={enabled}
          disabled={busy}
          data-testid="acp-verified-auto-accept-toggle"
          onChange={(e) => void handleToggle(e.target.checked)}
        />
        <span className="min-w-0 space-y-0.5">
          <span className="flex items-center gap-1 font-medium text-foreground">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            {t("antigravityAcp.draftDrawer.verifiedAutoAcceptLabel", {
              defaultValue: "Dual-gate verified auto-accept (UI opt-in)",
            })}
          </span>
          <span className="block text-[0.6875rem] leading-snug text-muted-foreground">
            {t("antigravityAcp.draftDrawer.verifiedAutoAcceptHint", {
              defaultValue:
                "Off by default and blocked from settings.set. Only commits when mechanical gate (full) has zero P0/P1 errors, independent reviewer PASS matches expectedSha256, with mandatory timeline snapshot and audit log.",
            })}
          </span>
        </span>
      </label>
      {error ? (
        <p
          role="alert"
          data-testid="acp-verified-auto-accept-error"
          className="mt-1 text-[0.6875rem] text-destructive"
        >
          {t("antigravityAcp.draftDrawer.verifiedAutoAcceptError", {
            defaultValue: "Failed to save auto-accept setting (reverted): {{reason}}",
            reason: error,
          })}
        </p>
      ) : null}
    </div>
  )
}
