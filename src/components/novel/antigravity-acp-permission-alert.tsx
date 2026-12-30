// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { memo, useState } from "react"
import type { TFunction } from "i18next"
import { CheckCheck, Loader2, Lock, ShieldAlert, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { AcpPendingPermission } from "@/lib/antigravity-acp-client"
import {
  assessPermissionWriteRisk,
  type PermissionWriteRiskAssessment,
} from "./antigravity-acp-permission-helpers"
import { extractPermissionRawInput } from "./antigravity-acp-view-helpers"

export interface AcpPermissionHighRiskAlertProps {
  requestId: string
  risk: PermissionWriteRiskAssessment
  t: TFunction
}

/** 渲染正式正文 / `.novel/status.json` 越权写盘的红色高危阻断提示条。 */
export const AcpPermissionHighRiskAlert = memo(function AcpPermissionHighRiskAlert({
  requestId,
  risk,
  t,
}: AcpPermissionHighRiskAlertProps) {
  if (risk.level !== "high") return null
  const hasStatusJson = risk.categories.includes("status_json")
  const hasFormalBody = risk.categories.includes("formal_manuscript")

  return (
    <div
      role="alert"
      data-testid={`acp-perm-high-risk-banner-${requestId}`}
      data-risk-categories={risk.categories.join(",")}
      className="space-y-1.5 rounded-md border border-destructive bg-destructive/15 p-2.5 text-xs text-destructive"
    >
      <div className="flex items-center gap-1.5 font-semibold">
        <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>{t("antigravityAcp.permission.highRiskTitle")}</span>
      </div>
      <ul className="list-inside list-disc space-y-0.5 text-[0.6875rem] leading-relaxed">
        {hasStatusJson && (
          <li data-testid={`acp-perm-risk-status-json-${requestId}`}>
            {t("antigravityAcp.permission.highRiskStatusJson")}
          </li>
        )}
        {hasFormalBody && (
          <li data-testid={`acp-perm-risk-formal-body-${requestId}`}>
            {t("antigravityAcp.permission.highRiskFormalBody")}
          </li>
        )}
      </ul>
      {risk.matchedPaths.length > 0 && (
        <div
          data-testid={`acp-perm-risk-paths-${requestId}`}
          className="flex flex-wrap gap-1 pt-0.5"
        >
          {risk.matchedPaths.map((p) => (
            <code
              key={p}
              className="rounded border border-destructive/40 bg-background/85 px-1.5 py-0.5 font-mono text-[0.625rem] break-all text-destructive"
            >
              {p}
            </code>
          ))}
        </div>
      )}
      <p className="text-[0.6875rem] font-medium">
        {t("antigravityAcp.permission.highRiskAdvice")}
      </p>
    </div>
  )
})

interface AcpPermissionCardProps {
  handlePermissionDecision: (
    requestId: string,
    optionId: string | null,
    confirmHighRiskOverride?: boolean,
  ) => Promise<void>
  perm: AcpPendingPermission
  submittingChoice: string | undefined
  t: TFunction
}

/** 与 Rust 端 `antigravity_acp_guard` 严格对齐的拒绝/取消选项判定（大小写不敏感）。 */
export function isRejectPermissionOption(opt: { kind?: string | null; optionId?: string | null }): boolean {
  const kindLower = (opt.kind ?? "").trim().toLowerCase()
  const idLower = (opt.optionId ?? "").trim().toLowerCase()
  return (
    kindLower.includes("reject") ||
    kindLower.includes("deny") ||
    idLower.includes("reject") ||
    idLower.includes("deny") ||
    idLower.includes("cancel")
  )
}

/** 与 Rust 端 `antigravity_acp_guard` 严格对齐的永久放行（`allow_always`）判定（大小写不敏感）。 */
export function isAllowAlwaysPermissionOption(opt: { kind?: string | null; optionId?: string | null }): boolean {
  const kindLower = (opt.kind ?? "").trim().toLowerCase()
  const idLower = (opt.optionId ?? "").trim().toLowerCase()
  return kindLower === "allow_always" || idLower === "allow_always"
}

/** 渲染单条待人工知情确认的权限审批卡片（对正文与 `.novel/status.json` 越权写盘启用 Rust+UI 双端硬护栏）。 */
const AcpPermissionCard = memo(function AcpPermissionCard({
  handlePermissionDecision,
  perm,
  submittingChoice,
  t,
}: AcpPermissionCardProps) {
  const [highRiskOverrideUnlocked, setHighRiskOverrideUnlocked] = useState(false)
  const isSubmitting = submittingChoice !== undefined
  const isCancelSubmitting = submittingChoice === "__cancel__"
  const rawInputPreview = extractPermissionRawInput(perm)
  const writeRisk = assessPermissionWriteRisk(perm)
  const isHighRisk = writeRisk.level === "high"
  const hasAllowAlwaysOption = perm.options.some(isAllowAlwaysPermissionOption)
  const hasNonRejectOption = perm.options.some(
    (opt) => !isRejectPermissionOption(opt) && !isAllowAlwaysPermissionOption(opt),
  )

  return (
    <div
      role="alertdialog"
      data-inline-alert="true"
      data-high-risk={isHighRisk ? "true" : "false"}
      aria-label={perm.title}
      data-testid={`acp-permission-${perm.requestId}`}
      className={
        isHighRisk
          ? "space-y-2 rounded-lg border-2 border-destructive bg-destructive/10 p-3 text-xs"
          : "space-y-2 rounded-lg border border-warning bg-warning/10 p-3 text-xs"
      }
    >
      <div className="flex flex-wrap items-center gap-2 font-semibold">
        {isHighRisk ? (
          <ShieldAlert className="h-4 w-4 text-destructive" aria-hidden="true" />
        ) : (
          <ShieldCheck className="h-4 w-4 text-warning-foreground" aria-hidden="true" />
        )}
        <span className={isHighRisk ? "text-destructive" : undefined}>
          {isHighRisk
            ? t("antigravityAcp.permission.highRiskCardTitle")
            : t("antigravityAcp.permissionTitle")}
        </span>
        {perm.toolKind && (
          <span
            data-testid={`acp-perm-kind-${perm.requestId}`}
            className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[0.6875rem] font-normal text-muted-foreground"
          >
            {t("antigravityAcp.permission.toolKind")}: {perm.toolKind}
          </span>
        )}
      </div>
      <AcpPermissionHighRiskAlert requestId={perm.requestId} risk={writeRisk} t={t} />
      <div className="font-mono">{perm.title}</div>

      {perm.locations && perm.locations.length > 0 && (
        <div
          data-testid={`acp-perm-locations-${perm.requestId}`}
          className="space-y-0.5 rounded border border-border/50 bg-background/60 p-2"
        >
          <div className="text-[0.6875rem] font-medium text-muted-foreground">
            {t("antigravityAcp.permission.locations")}
          </div>
          <ul className="list-inside list-disc space-y-0.5 font-mono text-[0.6875rem]">
            {perm.locations.map((loc, idx) => (
              <li key={`${loc}-${idx}`} className="break-all">
                {loc}
              </li>
            ))}
          </ul>
        </div>
      )}

      {rawInputPreview && (
        <details
          data-testid={`acp-perm-input-${perm.requestId}`}
          className="rounded border border-border/50 bg-background/60 px-2 py-1"
        >
          <summary className="cursor-pointer select-none text-[0.6875rem] text-muted-foreground">
            {t("antigravityAcp.permission.rawInput")}
          </summary>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[0.6875rem]">
            {rawInputPreview}
          </pre>
        </details>
      )}

      {hasAllowAlwaysOption && (
        <p
          data-testid={`acp-perm-always-warning-${perm.requestId}`}
          className="text-[0.6875rem] text-warning-foreground"
        >
          {isHighRisk
            ? t("antigravityAcp.permission.highRiskAllowAlwaysLocked")
            : t("antigravityAcp.permission.allowAlwaysWarning")}
        </p>
      )}

      {isHighRisk && hasNonRejectOption && (
        <label
          data-testid={`acp-perm-high-risk-override-label-${perm.requestId}`}
          className="flex cursor-pointer items-center gap-1.5 rounded border border-destructive/40 bg-background/80 px-2 py-1.5 text-[0.6875rem] text-destructive select-none"
        >
          <input
            type="checkbox"
            className="h-3.5 w-3.5 shrink-0"
            checked={highRiskOverrideUnlocked}
            disabled={isSubmitting}
            onChange={(e) => setHighRiskOverrideUnlocked(e.target.checked)}
            data-testid={`acp-perm-high-risk-override-${perm.requestId}`}
          />
          <span>{t("antigravityAcp.permission.highRiskOverrideCheckbox")}</span>
        </label>
      )}

      <div className="flex flex-wrap gap-2">
        {perm.options.map((opt) => {
          const isReject = isRejectPermissionOption(opt)
          const isAllowAlways = isAllowAlwaysPermissionOption(opt)
          const isLockedByGuard =
            isHighRisk && (isAllowAlways || (!isReject && !highRiskOverrideUnlocked))
          const isOptionSubmitting = submittingChoice === opt.optionId
          const buttonVariant = isHighRisk
            ? isReject
              ? "destructive"
              : "outline"
            : isReject || isAllowAlways
              ? "outline"
              : "default"
          const buttonClassName = isHighRisk
            ? !isReject
              ? "border-destructive/60 text-destructive hover:bg-destructive/15"
              : undefined
            : isAllowAlways
              ? "border-destructive/60 text-destructive hover:bg-destructive/10"
              : undefined
          return (
            <Button
              key={opt.optionId}
              type="button"
              size="sm"
              disabled={isSubmitting || isLockedByGuard}
              aria-busy={isOptionSubmitting}
              variant={buttonVariant}
              className={buttonClassName}
              title={
                isHighRisk && isAllowAlways
                  ? t("antigravityAcp.permission.highRiskAllowAlwaysLocked")
                  : isLockedByGuard
                    ? t("antigravityAcp.permission.highRiskAllowOnceLocked")
                    : undefined
              }
              data-guard-locked={isLockedByGuard ? "true" : undefined}
              data-recommended={isHighRisk && isReject ? "true" : undefined}
              onClick={() => {
                if (isHighRisk && !isReject) {
                  void handlePermissionDecision(perm.requestId, opt.optionId, true)
                } else {
                  void handlePermissionDecision(perm.requestId, opt.optionId)
                }
              }}
              data-testid={`acp-perm-opt-${perm.requestId}-${opt.optionId}`}
            >
              {isOptionSubmitting ? (
                <>
                  <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                  {t("antigravityAcp.permission.submitting")}
                </>
              ) : (
                <>
                  {isLockedByGuard && (
                    <Lock className="mr-1 h-3 w-3 shrink-0" aria-hidden="true" />
                  )}
                  {opt.name}
                </>
              )}
            </Button>
          )
        })}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={isSubmitting}
          aria-busy={isCancelSubmitting}
          onClick={() => void handlePermissionDecision(perm.requestId, null)}
          data-testid={`acp-perm-cancel-${perm.requestId}`}
        >
          {isCancelSubmitting ? (
            <>
              <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
              {t("antigravityAcp.permission.submitting")}
            </>
          ) : (
            t("antigravityAcp.permissionCancel")
          )}
        </Button>
      </div>
    </div>
  )
})

export interface AcpPermissionApprovalListProps {
  handlePermissionDecision: (
    requestId: string,
    optionId: string | null,
    confirmHighRiskOverride?: boolean,
  ) => Promise<void>
  pendingPermissions: AcpPendingPermission[]
  submittingPermIds: Record<string, string>
  t: TFunction
}

function findReadOnlyAllowOnceOptionId(perm: AcpPendingPermission): string | null {
  const explicitOnce = perm.options.find((opt) => {
    const kindLower = (opt.kind ?? "").trim().toLowerCase()
    const idLower = (opt.optionId ?? "").trim().toLowerCase()
    return kindLower === "allow_once" || idLower === "allow_once"
  })
  if (explicitOnce) return explicitOnce.optionId
  const fallback = perm.options.find(
    (opt) => !isRejectPermissionOption(opt) && !isAllowAlwaysPermissionOption(opt),
  )
  return fallback?.optionId ?? null
}

/** 渲染待审批权限卡片列表（多条纯只读查询支持人工一键批量放行，高危写盘永远隔离逐条硬护栏）。 */
export const AcpPermissionApprovalList = memo(function AcpPermissionApprovalList({
  handlePermissionDecision,
  pendingPermissions,
  submittingPermIds,
  t,
}: AcpPermissionApprovalListProps) {
  const batchableReadOnly = pendingPermissions
    .map((perm) => {
      const risk = assessPermissionWriteRisk(perm)
      if (!risk.isReadOnlyTool || risk.level !== "normal") return null
      if (submittingPermIds[perm.requestId] !== undefined) return null
      const optionId = findReadOnlyAllowOnceOptionId(perm)
      return optionId ? { requestId: perm.requestId, optionId } : null
    })
    .filter((entry): entry is { requestId: string; optionId: string } => entry !== null)

  return (
    <div className="space-y-2" data-testid="acp-permission-list">
      {batchableReadOnly.length >= 2 && (
        <div
          data-testid="acp-perm-batch-readonly-bar"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/35 bg-primary/5 px-3 py-1.5 text-xs"
        >
          <span className="text-muted-foreground">
            {t("antigravityAcp.permission.batchReadOnlyHint", { count: batchableReadOnly.length })}
          </span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-6 px-2 text-[0.6875rem]"
            data-testid="acp-perm-batch-readonly-btn"
            onClick={() => {
              for (const item of batchableReadOnly) {
                void handlePermissionDecision(item.requestId, item.optionId)
              }
            }}
          >
            <CheckCheck className="mr-1 h-3 w-3" aria-hidden="true" />
            {t("antigravityAcp.permission.batchReadOnlyBtn", { count: batchableReadOnly.length })}
          </Button>
        </div>
      )}
      {pendingPermissions.map((perm) => (
        <AcpPermissionCard
          key={perm.requestId}
          perm={perm}
          submittingChoice={submittingPermIds[perm.requestId]}
          handlePermissionDecision={handlePermissionDecision}
          t={t}
        />
      ))}
    </div>
  )
})
