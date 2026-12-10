import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { fetchLoopState, listPendingGates, resumeAfterHalt } from "@/lib/novel/kernel";
import type { LoopState, PendingGate } from "@/lib/novel/kernel";
import { isTauri } from "@/lib/platform";
import { useWikiStore } from "@/stores/wiki-store";

import { ConfirmGateDialog, GateHaltBanner } from "./ConfirmGateDialog";

export interface GateHostProps {
  /** 轮询间隔（毫秒）。 */
  pollMs?: number;
  /** 宿主开关；未显式传入时仅在 Tauri 桌面端且已打开项目时启用。 */
  enabled?: boolean;
}

/** 连续查询失败达到该次数 → 挂「门服务不可用」角标（恢复即消）。 */
export const GATE_HOST_FAILURE_THRESHOLD = 3;

/** 连续空闲轮询达到该次数后，平滑退避到较低频轮询。 */
const IDLE_BACKOFF_STREAK_THRESHOLD = 2;

function isSameStringArray(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isSamePendingGate(prev: PendingGate | null, next: PendingGate | null): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.request_id === next.request_id &&
    prev.op === next.op &&
    prev.target === next.target &&
    prev.class === next.class &&
    prev.actor === next.actor &&
    prev.created_at_ms === next.created_at_ms &&
    prev.deadline_ms === next.deadline_ms &&
    prev.diff_summary === next.diff_summary &&
    isSameStringArray(prev.hit_criteria, next.hit_criteria)
  );
}

function isSameLoopState(prev: LoopState | null, next: LoopState | null): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.halted === next.halted &&
    prev.fingerprint === next.fingerprint &&
    prev.halt_request_id === next.halt_request_id &&
    prev.count === next.count &&
    prev.window_ms === next.window_ms &&
    prev.threshold === next.threshold &&
    prev.since_ms === next.since_ms &&
    prev.reason === next.reason
  );
}

function useGatePollingEffect(
  isActive: boolean,
  pollMs: number,
  refresh: () => Promise<boolean>,
  idleStreakRef: MutableRefObject<number>,
): void {
  useEffect(() => {
    if (!isActive) {
      idleStreakRef.current = 0;
      return;
    }

    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cycleId = 0;

    const clearScheduled = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const scheduleNext = (delayMs: number, expectedCycleId: number) => {
      if (disposed || expectedCycleId !== cycleId) return;
      if (typeof document !== "undefined" && document.hidden) return;
      clearScheduled();
      timer = setTimeout(() => {
        timer = null;
        void runCycle(expectedCycleId);
      }, delayMs);
    };

    const runCycle = async (expectedCycleId: number) => {
      if (disposed || expectedCycleId !== cycleId) return;
      if (typeof document !== "undefined" && document.hidden) return;
      const isIdle = await refresh();
      if (disposed || expectedCycleId !== cycleId) return;
      idleStreakRef.current = isIdle ? idleStreakRef.current + 1 : 0;
      const nextDelay =
        idleStreakRef.current >= IDLE_BACKOFF_STREAK_THRESHOLD
          ? Math.max(pollMs * 3, 3000)
          : pollMs;
      scheduleNext(nextDelay, expectedCycleId);
    };

    const wakeNow = () => {
      if (disposed) return;
      if (typeof document !== "undefined" && document.hidden) {
        clearScheduled();
        return;
      }
      idleStreakRef.current = 0;
      cycleId += 1;
      clearScheduled();
      void runCycle(cycleId);
    };

    wakeNow();

    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.hidden) {
        clearScheduled();
        return;
      }
      wakeNow();
    };

    const handleFocus = () => wakeNow();

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleFocus);
    }

    return () => {
      disposed = true;
      clearScheduled();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleFocus);
      }
    };
  }, [isActive, pollMs, refresh, idleStreakRef]);
}

/**
 * 写入确认门的宿主（B-F-001 接线）。
 *
 * 门此前只有 IPC 入口、应用壳层没有宿主，真实应用里既看不到确认弹窗也看不到熔断提示。
 * 本组件只把「待裁决请求 + 熔断状态」两个查询挂到壳层，裁决仍由既有
 * `confirm_gate_resolve` 落回 Rust 侧——这里不新增任何判定逻辑。
 */
export function GateHost({ pollMs = 1000, enabled }: GateHostProps) {
  const { t } = useTranslation();
  const hasProject = useWikiStore((s) => Boolean(s.project));
  const isActive = enabled ?? (isTauri() && hasProject);
  const [pending, setPending] = useState<PendingGate | null>(null);
  const [loop, setLoop] = useState<LoopState | null>(null);
  // C3：连续失败计数 → 达阈值给用户可见的「门服务不可用」角标，恢复后自动消失。
  const [consecutiveFailures, setConsecutiveFailures] = useState(0);
  const [resuming, setResuming] = useState(false);
  const idleStreakRef = useRef(0);

  const refresh = useCallback(async (): Promise<boolean> => {
    try {
      const [gates, state] = await Promise.all([listPendingGates(), fetchLoopState()]);
      const firstGate = Array.isArray(gates) ? gates[0] : null;
      const validGate = firstGate && typeof firstGate.request_id === "string" ? firstGate : null;
      const nextLoop = state && typeof state === "object" ? state : null;
      setPending((prev) => (isSamePendingGate(prev, validGate) ? prev : validGate));
      setLoop((prev) => (isSameLoopState(prev, nextLoop) ? prev : nextLoop));
      setConsecutiveFailures((prev) => (prev === 0 ? prev : 0));
      return validGate === null && nextLoop?.halted !== true;
    } catch {
      // 门不可用（命令未注册 / 浏览器预览 / 无项目）时不阻断写作；
      // 但连续失败必须可见——计入计数，达阈值后挂角标。
      setConsecutiveFailures((n) => n + 1);
      return false;
    }
  }, []);

  useGatePollingEffect(isActive, pollMs, refresh, idleStreakRef);

  // 熔断只能由携带 halt_request_id 的 resume_after_halt 解除。
  const haltRequestId = loop?.halt_request_id ?? null;
  const handleResume = useCallback(() => {
    /* v8 ignore next -- 台账 GateHost.tsx L62：handleResume 只经 onResume={haltRequestId ? handleResume : undefined}（L80）下传，haltRequestId 为 null 时根本不会传入，故守卫恒不成立 */
    if (!haltRequestId || resuming) return;
    setResuming(true);
    void resumeAfterHalt(haltRequestId, "resumed from host banner").finally(() => {
      setResuming(false);
      idleStreakRef.current = 0;
      void refresh();
    });
  }, [haltRequestId, resuming, refresh]);

  const handleResolved = useCallback(() => {
    idleStreakRef.current = 0;
    void refresh();
  }, [refresh]);

  if (!isActive) return null;

  return (
    <>
      {/* 壳层内容多为 fixed inset-0：横幅使用 fixed 顶置在 40px 标题栏下方，避免被推至视口外。 */}
      <div className="fixed top-10 inset-x-0 z-[70]">
        <GateHaltBanner
          halted={loop?.halted === true}
          resuming={resuming}
          onResume={haltRequestId ? handleResume : undefined}
        />
        {consecutiveFailures >= GATE_HOST_FAILURE_THRESHOLD ? (
          <div
            role="status"
            data-testid="gate-service-unavailable"
            className="bg-warning/15 px-4 py-2 text-xs text-foreground"
          >
            {t("gate.unavailable.badge")}
          </div>
        ) : null}
      </div>
      <ConfirmGateDialog pending={pending} onResolved={handleResolved} />
    </>
  );
}

export default GateHost;
