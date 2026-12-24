import { memo } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import { Check, CheckCircle2, CircleAlert, ExternalLink, Loader2, ShieldAlert, Square, X } from "lucide-react"
import { MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES, resolveCanonicalProjectLifecycleAction } from "@/lib/novel/control-plane"
import type { MainControlStep } from "@/lib/novel/control-plane"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"

const PROJECT_LIFECYCLE_TOOL_SET = new Set<string>(MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES)
const STEP_PARAMS_MAX_CHARS = 120
const stepParamsSummaryCache = new WeakMap<Record<string, unknown>, string>()

function appendBoundedStepParamJson(
  value: unknown,
  out: string[],
  budget: { left: number },
  depth: number,
): void {
  if (budget.left <= 0) return
  const push = (chunk: string) => {
    if (budget.left <= 0) return
    if (chunk.length <= budget.left) {
      out.push(chunk)
      budget.left -= chunk.length
    } else {
      out.push(chunk.slice(0, budget.left))
      budget.left = 0
    }
  }
  if (value === null) {
    push("null")
    return
  }
  const kind = typeof value
  if (kind === "string") {
    const str = value as string
    const clipped = str.length > budget.left + 4 ? str.slice(0, budget.left + 4) : str
    push(JSON.stringify(clipped))
    return
  }
  if (kind === "number" || kind === "boolean") {
    push(String(value))
    return
  }
  if (kind !== "object") {
    push("null")
    return
  }
  if (depth >= 4) {
    push("…")
    return
  }
  if (Array.isArray(value)) {
    push("[")
    for (let i = 0; i < value.length && budget.left > 0; i += 1) {
      if (i > 0) push(",")
      appendBoundedStepParamJson(value[i], out, budget, depth + 1)
    }
    push("]")
    return
  }
  push("{")
  let first = true
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined || typeof v === "function" || typeof v === "symbol") continue
    if (budget.left <= 0) break
    if (!first) push(",")
    first = false
    push(JSON.stringify(k))
    push(":")
    appendBoundedStepParamJson(v, out, budget, depth + 1)
  }
  push("}")
}

function summarizeStepParams(params: Record<string, unknown>): string {
  const cached = stepParamsSummaryCache.get(params)
  if (cached !== undefined) return cached
  if (Object.keys(params).length === 0) {
    stepParamsSummaryCache.set(params, "")
    return ""
  }
  const out: string[] = []
  appendBoundedStepParamJson(params, out, { left: STEP_PARAMS_MAX_CHARS }, 0)
  const summary = out.join("")
  stepParamsSummaryCache.set(params, summary)
  return summary
}

function resolveProjectLifecycleTargetWorkspace(step: MainControlStep): string | null {
  const canonical = resolveCanonicalProjectLifecycleAction(step)
  if (!canonical || !PROJECT_LIFECYCLE_TOOL_SET.has(canonical)) return null
  if (canonical === "project_create") {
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

export const StepIcon = memo(function StepIcon({ status }: { status: MainControlStep["status"] }) {
  if (status === "running") return <Loader2 className="h-3 w-3 animate-spin text-primary" />
  if (status === "error") return <CircleAlert className="h-3 w-3 text-destructive" />
  if (status === "approval_required") return <ShieldAlert className="h-3 w-3 text-warning-foreground" />
  if (status === "cancelled") return <Square className="h-3 w-3 text-muted-foreground" />
  return <CheckCircle2 className="h-3 w-3 text-success" />
})

interface MainControlStepRowProps {
  step: MainControlStep
  busyThisStep: boolean
  onApproveStep?: (callId: string) => void
  onRejectStep?: (callId: string) => void
  t: TFunction
}

function isAntigravitySubagentStep(step: MainControlStep): boolean {
  if (step.name === "delegate_antigravity_subagent") return true
  return (
    step.name === "maintenance_ops_studio"
    && typeof step.params.action === "string"
    && step.params.action === "delegate_antigravity_subagent"
  )
}

function parseSubagentBudgetWarning(step: MainControlStep): string | null {
  if (!isAntigravitySubagentStep(step) || !step.result) return null
  if (!step.result.includes("BUDGET_EXCEEDED")) return null
  try {
    const parsed = JSON.parse(step.result) as { status?: unknown; error?: unknown }
    if (parsed.status === "BUDGET_EXCEEDED") {
      return typeof parsed.error === "string" && parsed.error.trim()
        ? parsed.error.trim()
        : step.result.slice(0, 400)
    }
  } catch (error) {
    logger.warn("MainControlStepsBlock", "failed to parse subagent budget warning JSON", {
      error: toErrorMessage(error),
    })
    return step.result.slice(0, 400)
  }
  return null
}

const MainControlStepRow = memo(function MainControlStepRow({
  step,
  busyThisStep,
  onApproveStep,
  onRejectStep,
  t,
}: MainControlStepRowProps) {
  const isSubagentStep = isAntigravitySubagentStep(step)
  const budgetWarningMsg = parseSubagentBudgetWarning(step)
  const effectiveBadge = budgetWarningMsg
    ? {
        key: "mainControl.stepStatusBudgetExceeded",
        className: "border-warning/60 bg-warning/15 text-warning-foreground",
      }
    : STEP_STATUS_BADGE[step.status]
  const previewText = step.preview ?? step.result
  const targetWorkspacePath = resolveProjectLifecycleTargetWorkspace(step)
  const paramSummary = summarizeStepParams(step.params)
  const setActiveView = useWikiStore((s) => s.setActiveView)

  return (
    <li
      className="flex flex-col gap-1"
      data-testid={`main-control-step-${step.name}`}
      data-step-status={budgetWarningMsg ? "budget_exceeded" : step.status}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        {budgetWarningMsg ? (
          <ShieldAlert className="h-3 w-3 text-warning-foreground" />
        ) : (
          <StepIcon status={step.status} />
        )}
        <code className="text-xs">{step.name}</code>
        <span
          className={`rounded border px-1 py-0.5 text-[11px] leading-none ${effectiveBadge.className}`}
          data-testid={`main-control-step-status-${step.callId}`}
          data-status={budgetWarningMsg ? "budget_exceeded" : step.status}
        >
          {t(effectiveBadge.key, { defaultValue: "Budget exceeded" })}
        </span>
        <span className="truncate text-muted-foreground">{paramSummary}</span>
      </div>
      {step.status === "approval_required" ? (
        <div
          className="ml-4 flex flex-col gap-1 rounded border border-warning/40 bg-warning/10 p-1.5 text-xs"
          data-testid={`main-control-step-approval-${step.callId}`}
        >
          {previewText ? (
            <p
              className={
                isSubagentStep
                  ? "max-h-48 overflow-y-auto whitespace-pre-wrap text-muted-foreground"
                  : "line-clamp-4 whitespace-pre-wrap text-muted-foreground"
              }
            >
              {t("mainControl.stepPreviewLabel")}：
              {isSubagentStep ? previewText.slice(0, 1600) : previewText.slice(0, 400)}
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
          <div className="flex flex-wrap items-center gap-1.5">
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
            {isSubagentStep ? (
              <button
                type="button"
                onClick={() => setActiveView?.("antigravityAcp")}
                data-testid={`main-control-step-open-acp-${step.callId}`}
                className="flex h-6 items-center gap-1 rounded border border-primary/40 bg-primary/10 px-2 text-xs text-primary hover:bg-primary/20"
              >
                <ExternalLink className="h-3 w-3" />
                {t("mainControl.switchToAntigravityAcp", {
                  defaultValue: "Switch to Antigravity ACP Panel (B2)",
                })}
              </button>
            ) : null}
          </div>
        </div>
      ) : budgetWarningMsg ? (
        <div
          className="ml-4 flex flex-col gap-1.5 rounded border border-warning/50 bg-warning/10 p-2 text-xs text-warning-foreground"
          data-testid={`main-control-step-budget-warning-${step.callId}`}
        >
          <p className="whitespace-pre-wrap">{budgetWarningMsg}</p>
          <div>
            <button
              type="button"
              onClick={() => setActiveView?.("antigravityAcp")}
              data-testid={`main-control-step-open-acp-${step.callId}`}
              className="inline-flex h-6 items-center gap-1 rounded border border-primary bg-primary px-2 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              <ExternalLink className="h-3 w-3" />
              {t("mainControl.switchToAntigravityAcp", {
                defaultValue: "Switch to Antigravity ACP Panel (B2)",
              })}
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
})

/**
 * 主控 Agent 执行步骤列表（按 F1-F15 拆出）。
 * 真实渲染 running / done / error / approval_required / cancelled 五态，并在待确认步骤提供确认/拒绝操作。
 */
export const MainControlStepsBlock = memo(function MainControlStepsBlock({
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
          {steps.map((step) => (
            <MainControlStepRow
              key={step.callId}
              step={step}
              busyThisStep={busyApprovalCallId === step.callId}
              onApproveStep={onApproveStep}
              onRejectStep={onRejectStep}
              t={t}
            />
          ))}
        </ul>
      )}
    </div>
  )
})
