import { useTranslation } from "react-i18next"
import { Check, CheckCircle2, CircleAlert, Loader2, ShieldAlert, Square, X } from "lucide-react"
import { MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES } from "@/lib/novel"
import type { MainControlStep } from "@/lib/novel/control-plane"

const PROJECT_LIFECYCLE_TOOL_SET = new Set<string>(MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES)

function resolveProjectLifecycleTargetWorkspace(step: MainControlStep): string | null {
  if (!PROJECT_LIFECYCLE_TOOL_SET.has(step.name)) return null
  if (step.name === "project_create") {
    const parent = typeof step.params.parentDir === "string" ? step.params.parentDir.trim() : ""
    const name = typeof step.params.name === "string" ? step.params.name.trim() : ""
    if (!parent && !name) return null
    const cleanParent = parent.replace(/\\/g, "/").replace(/\/+$/, "")
    return cleanParent && name ? `${cleanParent}/${name}` : cleanParent || name
  }
  const path = typeof step.params.path === "string" ? step.params.path.trim() : ""
  return path ? path.replace(/\\/g, "/") : null
}

export interface MainControlStepsBlockProps {
  steps: readonly MainControlStep[]
  busyApprovalCallId?: string | null
  onApproveStep?: (callId: string) => void
  onRejectStep?: (callId: string) => void
}

export const STEP_STATUS_BADGE: Record<MainControlStep["status"], { key: string; className: string }> = {
  running: {
    key: "mainControl.stepStatusRunning",
    className: "border-primary/40 bg-primary/10 text-primary",
  },
  done: {
    key: "mainControl.stepStatusDone",
    className: "border-success/40 bg-success/10 text-success",
  },
  error: {
    key: "mainControl.stepStatusError",
    className: "border-destructive/40 bg-destructive/10 text-destructive",
  },
  approval_required: {
    key: "mainControl.stepStatusApprovalRequired",
    className: "border-warning/60 bg-warning/15 text-warning-foreground",
  },
  cancelled: {
    key: "mainControl.stepStatusCancelled",
    className: "border-muted-foreground/40 bg-muted text-muted-foreground",
  },
}

export function StepIcon({ status }: { status: MainControlStep["status"] }) {
  if (status === "running") return <Loader2 className="h-3 w-3 animate-spin text-primary" />
  if (status === "error") return <CircleAlert className="h-3 w-3 text-destructive" />
  if (status === "approval_required") return <ShieldAlert className="h-3 w-3 text-warning-foreground" />
  if (status === "cancelled") return <Square className="h-3 w-3 text-muted-foreground" />
  return <CheckCircle2 className="h-3 w-3 text-success" />
}

/**
 * 主控 Agent 执行步骤列表（按 F1-F15 拆出）。
 * 真实渲染 running / done / error / approval_required / cancelled 五态，并在待确认步骤提供确认/拒绝操作。
 */
export function MainControlStepsBlock({
  steps,
  busyApprovalCallId = null,
  onApproveStep,
  onRejectStep,
}: MainControlStepsBlockProps) {
  const { t } = useTranslation()

  return (
    <div className="rounded-lg border p-2" data-testid="main-control-steps">
      <h3 className="mb-1 text-xs font-semibold">
        {t("mainControl.stepsTitle", { count: steps.length })}
      </h3>
      {steps.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("mainControl.stepsEmpty")}</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {steps.map((step) => {
            const badge = STEP_STATUS_BADGE[step.status]
            const busyThisStep = busyApprovalCallId === step.callId
            const previewText = step.preview ?? step.result
            const targetWorkspacePath = resolveProjectLifecycleTargetWorkspace(step)
            return (
              <li
                key={step.callId}
                className="flex flex-col gap-1"
                data-testid={`main-control-step-${step.name}`}
                data-step-status={step.status}
              >
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <StepIcon status={step.status} />
                  <code className="text-xs">{step.name}</code>
                  <span
                    className={`rounded border px-1 py-0.5 text-[11px] leading-none ${badge.className}`}
                    data-testid={`main-control-step-status-${step.callId}`}
                    data-status={step.status}
                  >
                    {t(badge.key)}
                  </span>
                  <span className="truncate text-muted-foreground">
                    {Object.keys(step.params).length > 0 ? JSON.stringify(step.params).slice(0, 120) : ""}
                  </span>
                </div>
                {step.status === "approval_required" ? (
                  <div
                    className="ml-4 flex flex-col gap-1 rounded border border-warning/40 bg-warning/10 p-1.5 text-xs"
                    data-testid={`main-control-step-approval-${step.callId}`}
                  >
                    {previewText ? (
                      <p className="line-clamp-4 whitespace-pre-wrap text-muted-foreground">
                        {t("mainControl.stepPreviewLabel")}：{previewText.slice(0, 400)}
                      </p>
                    ) : null}
                    {targetWorkspacePath ? (
                      <p
                        className="break-all font-mono text-xs text-foreground"
                        data-testid={`main-control-step-target-workspace-${step.callId}`}
                      >
                        {t("mainControl.projectLifecycleTargetPath", {
                          path: targetWorkspacePath,
                          defaultValue: "Target workspace: {{path}}",
                        })}
                      </p>
                    ) : null}
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={busyThisStep || !onApproveStep}
                        onClick={() => onApproveStep?.(step.callId)}
                        data-testid={`main-control-step-approve-${step.callId}`}
                        className="flex h-6 items-center gap-1 rounded border border-primary bg-primary px-2 text-xs font-medium text-primary-foreground disabled:opacity-50"
                      >
                        <Check className="h-3 w-3" />
                        {t("mainControl.stepApprove")}
                      </button>
                      <button
                        type="button"
                        disabled={busyThisStep || !onRejectStep}
                        onClick={() => onRejectStep?.(step.callId)}
                        data-testid={`main-control-step-reject-${step.callId}`}
                        className="flex h-6 items-center gap-1 rounded border px-2 text-xs hover:bg-accent disabled:opacity-50"
                      >
                        <X className="h-3 w-3" />
                        {t("mainControl.stepReject")}
                      </button>
                    </div>
                  </div>
                ) : step.result || step.error ? (
                  <p className="ml-4 line-clamp-3 whitespace-pre-wrap text-xs text-muted-foreground">
                    {(step.error ?? step.result ?? "").slice(0, 400)}
                  </p>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
