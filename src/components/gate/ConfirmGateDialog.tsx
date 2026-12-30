import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Loader2 } from "lucide-react";

import {
  GATE_TIMEOUT_MS,
  classifyGate,
  confirmGate,
  isExpired,
  rejectGate,
  remainingWindowMs,
} from "@/lib/novel/kernel"
import type { GateOutcome, PendingGate } from "@/lib/novel/kernel"
import { logger, toErrorMessage } from "@/lib/utils"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { MeterBar, StatusChip } from "@/components/ui/status-visuals"
import { useFocusTrap } from "@/hooks/use-focus-trap"

export interface ConfirmGateDialogProps {
  /** 待裁决请求；为空时不渲染。 */
  pending: PendingGate | null;
  /** 裁决完成回调；超时自动拒绝也会走这里。 */
  onResolved?: (outcome: GateOutcome) => void;
  /** 注入时钟，便于测试倒计时与超时分支。 */
  nowMs?: () => number;
}

const CLASS_LABEL: Record<PendingGate["class"], string> = {
  rebuildable: "gate.confirm.class.rebuildable",
  derived_rebuildable: "gate.confirm.class.derived",
  irreversible: "gate.confirm.class.irreversible",
};

const CRITERION_LABEL: Record<string, string> = {
  protected_prefix: "gate.confirm.criterion.protected",
  destructive_op: "gate.confirm.criterion.destructive",
  rebuildable: "gate.confirm.criterion.rebuildable",
  external_side_effect: "gate.confirm.criterion.external",
};

const GATE_CRITERION_ORDER = Object.keys(CRITERION_LABEL);

function orderedHitCriteria(hits: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(hits)) return [];
  const rank = (key: string) => {
    const index = GATE_CRITERION_ORDER.indexOf(key);
    return index === -1 ? GATE_CRITERION_ORDER.length : index;
  };
  return [...hits].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function ConfirmGateActions({
  rejectRef,
  busy,
  expired,
  dangerous,
  lastAttempt,
  onSettle,
  rejectLabel,
  acceptLabel,
}: {
  rejectRef: React.Ref<HTMLButtonElement>;
  busy: boolean;
  expired: boolean;
  dangerous: boolean;
  lastAttempt: boolean | null;
  onSettle: (accept: boolean) => void;
  rejectLabel: string;
  acceptLabel: string;
}) {
  return (
    <div className="mt-4 flex justify-end gap-2">
      <button
        ref={rejectRef}
        type="button"
        disabled={busy}
        aria-busy={busy && lastAttempt === false ? true : undefined}
        data-testid="confirm-gate-reject"
        onClick={() => onSettle(false)}
        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium transition-colors hover:bg-accent active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      >
        {busy && lastAttempt === false ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
        {rejectLabel}
      </button>
      <button
        type="button"
        disabled={busy || expired}
        aria-busy={busy && lastAttempt === true ? true : undefined}
        data-testid="confirm-gate-accept"
        onClick={() => onSettle(true)}
        className={
          dangerous
            ? "inline-flex items-center gap-1.5 rounded-md bg-destructive px-3 py-1.5 text-sm font-medium text-destructive-foreground transition-colors hover:bg-destructive/90 active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            : "inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        }
      >
        {busy && lastAttempt === true ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
        {acceptLabel}
      </button>
    </div>
  );
}

function isDangerousGate(pending: PendingGate, safeHits: readonly string[]): boolean {
  return pending.class === "irreversible" || safeHits.includes("destructive_op");
}

/**
 * 写入确认门对话框：展示 op / target / 三分类 / 四判据命中 / diff 摘要，
 * 提供 [确认] [拒绝]；窗口到期自动关闭并按拒绝处理（与 Rust 侧同义）。
 */
// 默认时钟必须是稳定引用：clock 是倒计时 effect 的依赖，若每次渲染新建函数，
// effect 会每次重跑并 setRemaining(新的 Date.now 差值) → 再渲染 → 死循环
// （Maximum update depth exceeded，全量并发负载下稳定复现）。
const defaultClock = (): number => Date.now();

/** 从后端或测试 stub 返回值中安全提取策略判定字符串。 */
function normalizePolicyDecision(raw: unknown): string | null {
  if (typeof raw === "string" && raw.length > 0) return raw
  if (raw && typeof raw === "object" && "decision" in raw) {
    const inner = (raw as { decision?: unknown }).decision
    if (typeof inner === "string" && inner.length > 0) return inner
  }
  return null
}

/** 只读查询后端确认门策略判定（非阻断诊断芯片）。 */
function useGatePolicyDecision(pending: PendingGate | null): string | null {
  const [policyDecision, setPolicyDecision] = useState<string | null>(null)
  useEffect(() => {
    if (!pending) {
      setPolicyDecision(null)
      return
    }
    let cancelled = false
    void Promise.resolve()
      .then(() => classifyGate(pending.op, pending.target))
      .then((decision) => {
        if (!cancelled) setPolicyDecision(normalizePolicyDecision(decision))
      })
      .catch((err: unknown) => {
        logger.warn("ConfirmGateDialog", "classifyGate unavailable for policy chip", {
          op: pending.op,
          error: toErrorMessage(err),
        })
        if (!cancelled) setPolicyDecision(null)
      })
    return () => {
      cancelled = true
    }
  }, [pending])
  return policyDecision
}

/** 渲染后端确认门策略判定标签芯片。 */
function GatePolicyDecisionChip({ decision }: { decision: string | null }) {
  if (!decision) return null
  return (
    <span
      data-testid="confirm-gate-policy-decision"
      className="ml-2 rounded bg-muted px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground"
    >
      {decision}
    </span>
  )
}

function ConfirmGateDetails({
  pending,
  safeHits,
  dangerous,
  classLabelKey,
  policyDecision,
  t,
}: {
  pending: PendingGate;
  safeHits: readonly string[];
  dangerous: boolean;
  classLabelKey: string | undefined;
  policyDecision: string | null;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  return (
    <>
      <dl className="mt-3 space-y-1 text-sm">
        <div className="flex gap-2">
          <dt className="w-20 shrink-0 text-muted-foreground">{t("gate.confirm.opLabel")}</dt>
          <dd className="font-mono">{pending.op}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-20 shrink-0 text-muted-foreground">{t("gate.confirm.targetLabel")}</dt>
          <dd className="break-all font-mono" data-testid="confirm-gate-target">
            {pending.target}
          </dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-20 shrink-0 text-muted-foreground">{t("gate.confirm.classLabel")}</dt>
          <dd data-testid="confirm-gate-class" className={dangerous ? "font-medium text-destructive" : undefined}>
            {classLabelKey ? t(classLabelKey) : String(pending.class ?? "")}
            <GatePolicyDecisionChip decision={policyDecision} />
          </dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-20 shrink-0 text-muted-foreground">{t("gate.confirm.criteriaLabel")}</dt>
          <dd className="flex min-w-0 flex-col gap-1" data-testid="confirm-gate-criteria">
            <MeterBar
              label={t("gate.confirm.criteriaLabel")}
              value={safeHits.length}
              max={Math.max(GATE_CRITERION_ORDER.length, safeHits.length)}
              tone={dangerous ? "risk" : "default"}
            />
            <div className="flex flex-wrap gap-1">
              {safeHits.map((c) => (
                <StatusChip
                  key={c}
                  tone={c === "destructive_op" ? "danger" : "warning"}
                  label={CRITERION_LABEL[c] ? t(CRITERION_LABEL[c]) : c}
                />
              ))}
            </div>
          </dd>
        </div>
      </dl>
      <details className="mt-3">
        <summary className="cursor-pointer text-xs text-muted-foreground transition-colors hover:text-foreground">
          {t("gate.confirm.diffLabel")}
        </summary>
        <pre
          className="mt-1 max-h-32 overflow-auto rounded bg-muted p-2 text-xs"
          data-testid="confirm-gate-diff"
        >
          {pending.diff_summary ?? ""}
        </pre>
      </details>
    </>
  );
}

export function ConfirmGateDialog({ pending, onResolved, nowMs }: ConfirmGateDialogProps) {
  const { t } = useTranslation();
  const clock = nowMs ?? defaultClock;
  const [busy, setBusy] = useState(false);
  const [remaining, setRemaining] = useState(0);
  // C3：裁决 IPC 失败必须给可修复反馈（错误态 + 重试），不允许静默无响应。
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastAttempt, setLastAttempt] = useState<boolean | null>(null);
  const policyDecision = useGatePolicyDecision(pending);
  // 自动超时裁决去重：按 request_id 记录，同一请求只自动发起一次；
  // 失败后交给用户重试，不因果主轮询导致 pending 对象身份变化被反复重发（重试风暴）。
  const autoSettledRequestIdRef = useRef<string | null>(null);
  // 宿主每次轮询都会传入新的 pending 对象；错误态/去重标记只在
  // request_id 变化（真正的新请求）时重置，不能被轮询身份变化清掉。
  const activeRequestIdRef = useRef<string | null>(null);

  useEffect(() => {
    const requestId = pending?.request_id ?? null;
    if (requestId === activeRequestIdRef.current) return;
    activeRequestIdRef.current = requestId;
    autoSettledRequestIdRef.current = null;
    setErrorMessage(null);
    setLastAttempt(null);
  }, [pending]);

  useEffect(() => {
    if (!pending) return;
    setRemaining(remainingWindowMs(pending, clock()));
    const timer = setInterval(() => {
      setRemaining(remainingWindowMs(pending, clock()));
    }, 1000);
    return () => clearInterval(timer);
  }, [pending, clock]);

  const settle = useCallback(
    async (accept: boolean) => {
      if (!pending || busy) return;
      setBusy(true);
      setLastAttempt(accept);
      setErrorMessage(null);
      try {
        const outcome = accept
          ? await confirmGate(pending.request_id)
          : await rejectGate(pending.request_id, "rejected in dialog");
        onResolved?.(outcome);
      } catch (error) {
        // 裁决失败 → 错误态；用户可通过重试按钮重发最后一次尝试。
        setErrorMessage(toErrorMessage(error));
      } finally {
        setBusy(false);
      }
    },
    [pending, busy, onResolved],
  );

  // 120s 无响应 = 拒绝；与 Rust 侧的超时裁决保持一致。
  // 每个 request_id 只自动裁决一次；失败进入错误态后由用户决定是否重试。
  useEffect(() => {
    if (!pending || busy) return;
    if (autoSettledRequestIdRef.current === pending.request_id) return;
    if (remaining > 0) return;
    const deadline = pending.deadline_ms;
    if (clock() < deadline) return;
    autoSettledRequestIdRef.current = pending.request_id;
    void settle(false);
  }, [pending, busy, remaining, clock, settle]);

  // 安全聚焦（WAI-ARIA AlertDialog / WCAG 2.4.3）：默认聚焦安全按钮「拒绝」，防误敲 Enter 放行高危写入。
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const rejectRef = useRef<HTMLButtonElement | null>(null);
  const focusedForRequestRef = useRef<string | null>(null);
  const pendingRequestId = pending?.request_id ?? null;

  const handleEscapeReject = useCallback(() => {
    if (busy) return;
    if (document.querySelector('[data-testid="app-lock-overlay"]')) return;
    void settle(false);
  }, [busy, settle]);

  useFocusTrap(dialogRef, {
    active: Boolean(pending),
    initialFocusRef: rejectRef,
    autoFocus: true,
    restoreFocus: true,
    onEscape: handleEscapeReject,
  });

  // Base UI Dialog Portal 挂载完成时同步将初始焦点落在「拒绝」按钮上（同一请求仅聚焦一次）。
  const bindRejectRef = useCallback(
    (el: HTMLButtonElement | null) => {
      rejectRef.current = el;
      if (el && pendingRequestId && focusedForRequestRef.current !== pendingRequestId) {
        focusedForRequestRef.current = pendingRequestId;
        if (!el.disabled) {
          el.focus();
        }
      } else if (!el && !pendingRequestId) {
        focusedForRequestRef.current = null;
      }
    },
    [pendingRequestId],
  );

  if (!pending) return null;

  const expired = isExpired(pending, clock());
  const seconds = Math.ceil(remaining / 1000);
  const safeHits = orderedHitCriteria(pending.hit_criteria);
  const dangerous = isDangerousGate(pending, safeHits);
  const classLabelKey = CLASS_LABEL[pending.class];

  return (
    <Dialog open modal={false}>
      <DialogContent
        ref={dialogRef}
        initialFocus={false}
        showCloseButton={false}
        tabIndex={-1}
        aria-labelledby="confirm-gate-title"
        data-testid="confirm-gate-dialog"
        data-gate-timeout-ms={GATE_TIMEOUT_MS}
        className="z-[80] w-full max-w-lg max-h-[90dvh] gap-0 overflow-y-auto p-5 sm:max-w-lg"
      >
        <DialogTitle id="confirm-gate-title" className="flex items-center gap-2 text-lg font-semibold">
          {dangerous ? <AlertTriangle className="h-5 w-5 shrink-0 text-destructive" aria-hidden="true" /> : null}
          <span>{t("gate.confirm.title")}</span>
        </DialogTitle>

        <ConfirmGateDetails
          pending={pending}
          safeHits={safeHits}
          dangerous={dangerous}
          classLabelKey={classLabelKey}
          policyDecision={policyDecision}
          t={t}
        />

        <p className="mt-2 text-xs tabular-nums text-muted-foreground" data-testid="confirm-gate-timeout">
          {expired ? t("gate.confirm.timeout") : t("gate.confirm.windowNotice", { seconds })}
        </p>

        {errorMessage ? (
          <div
            role="alert"
            data-testid="confirm-gate-error"
            className="mt-3 flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-foreground"
          >
            <span className="break-all">{t("gate.confirm.error", { message: errorMessage })}</span>
            <button
              type="button"
              disabled={busy}
              data-testid="confirm-gate-retry"
              onClick={() => void settle(lastAttempt ?? false)}
              className="shrink-0 rounded border border-destructive/50 bg-background px-2 py-0.5 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50"
            >
              {t("gate.confirm.retry")}
            </button>
          </div>
        ) : null}

        <ConfirmGateActions
          rejectRef={bindRejectRef}
          busy={busy}
          expired={expired}
          dangerous={dangerous}
          lastAttempt={lastAttempt}
          onSettle={(accept) => void settle(accept)}
          rejectLabel={t("gate.confirm.reject")}
          acceptLabel={t("gate.confirm.accept")}
        />
      </DialogContent>
    </Dialog>
  );
}

/** 熔断横幅：停机等待人工，不因重启自动恢复。 */
export function GateHaltBanner({
  halted,
  resuming = false,
  onResume,
}: {
  halted: boolean;
  resuming?: boolean;
  onResume?: () => void;
}) {
  const { t } = useTranslation();
  if (!halted) return null;
  return (
    <div
      role="alert"
      data-testid="gate-halt-banner"
      className="flex items-center justify-between gap-3 border-b border-destructive/30 bg-background/95 px-4 py-2 text-sm elevation-2"
    >
      <span className="flex items-center gap-2 text-destructive font-medium">
        <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>{t("gate.halt.banner")}</span>
      </span>
      {onResume ? (
        <button
          type="button"
          disabled={resuming}
          aria-busy={resuming || undefined}
          onClick={onResume}
          data-testid="gate-halt-resume"
          className="inline-flex shrink-0 items-center gap-1.5 rounded border border-destructive/50 bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
        >
          {resuming ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : null}
          {t("gate.halt.resume")}
        </button>
      ) : null}
    </div>
  );
}
