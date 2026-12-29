import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { TIMELINE_PAGE_SIZE, changedWorldStates, diffTotals, formatBytes, formatFieldDiff, hasNextPage, isEmptyDiff, listSnapshotChain, nextOffset, previewSnapshotPoint, restoreSnapshotAtomic, touchesTruthSurface, truncateValue } from "@/lib/novel/memory"
import type { RestoreOutcome, SnapshotChain, SnapshotDiff, SnapshotMeta } from "@/lib/novel/memory"

import { formatOperationError } from "@/lib/format-operation-error";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { MeterBar, StatusChip } from "@/components/ui/status-visuals";
import { useFocusTrap } from "@/hooks/use-focus-trap";

export interface SnapshotTimelineProps {
  projectPath: string;
  /** 恢复完成后通知宿主（例如刷新状态面板）。 */
  onRestored?: (outcome: RestoreOutcome) => void;
}

function SnapshotPointRow({
  point,
  isLeft,
  isRight,
  onSelectLeft,
  onSelectRight,
  onRestore,
}: {
  point: SnapshotMeta;
  isLeft: boolean;
  isRight: boolean;
  onSelectLeft: () => void;
  onSelectRight: () => void;
  onRestore: () => void;
}) {
  const { t } = useTranslation();
  return (
    <li
      data-testid="snapshot-point"
      className={`flex items-center justify-between rounded px-2 py-1 text-sm ${
        isLeft || isRight ? "bg-warning/15" : "hover:bg-muted"
      }`}
    >
      <button type="button" className="inline-flex min-h-6 items-center text-left" onClick={onSelectLeft}>
        <span className="font-mono">{point.id}</span>
        {point.chapter_span ? (
          <span className="ml-2 text-muted-foreground">
            {t("timemachine.chapterSpan", { span: point.chapter_span })}
          </span>
        ) : null}
        <span className="ml-2 text-muted-foreground">{formatBytes(point.size_bytes)}</span>
      </button>
      <span className="flex items-center gap-2">
        <button type="button" className="inline-flex min-h-6 items-center rounded px-1.5 hover:bg-accent" onClick={onSelectRight}>
          {t("timemachine.compareSelect")}
        </button>
        <button
          type="button"
          data-testid={`snapshot-restore-${point.id}`}
          className="inline-flex min-h-6 items-center rounded px-1.5 hover:bg-accent"
          onClick={onRestore}
        >
          {t("timemachine.restore.action")}
        </button>
      </span>
    </li>
  );
}

function SnapshotDiffSection({
  diff,
  leftId,
  rightId,
  totals,
  changed,
}: {
  diff: SnapshotDiff;
  leftId: string | null;
  rightId: string | null;
  totals: ReturnType<typeof diffTotals> | null;
  changed: ReturnType<typeof changedWorldStates>;
}) {
  const { t } = useTranslation();
  return (
    <section aria-label={t("timemachine.compareTitle")} data-testid="snapshot-diff">
      <p className="text-sm">
        {t("timemachine.compareTitle")} {leftId} {t("timemachine.diff.before")}
        {rightId ? ` / ${rightId}` : ` ${t("timemachine.diff.after")}`}
      </p>
      {isEmptyDiff(diff) ? (
        <p className="text-sm text-muted-foreground">{t("timemachine.diff.empty")}</p>
      ) : (
        <>
          <p className="text-xs text-muted-foreground" data-testid="snapshot-diff-totals">
            {t("timemachine.diff.totals", {
              status: totals?.statusChanges ?? 0,
              projection: totals?.projectionChanges ?? 0,
              world: totals?.worldStateChanges ?? 0,
            })}
          </p>
          <ul className="mt-1 space-y-0.5 text-xs">
            {[...diff.status_diff, ...diff.projection_status_diff]
              .slice(0, 20)
              .map((f) => (
                <li key={f.path} className="font-mono">
                  {truncateValue(formatFieldDiff(f))}
                </li>
              ))}
            {changed.flatMap((s) =>
              s.changed.slice(0, 10).map((c) => (
                <li key={`${s.state}:${c.path}`} className="font-mono">
                  [{s.state}] {truncateValue(formatFieldDiff(c))}
                </li>
              )),
            )}
          </ul>
        </>
      )}
    </section>
  );
}

function SnapshotRestoreConfirmDialog({
  pendingConfirm,
  diff,
  busy,
  dialogRef,
  onCancel,
  onConfirm,
}: {
  pendingConfirm: SnapshotMeta;
  diff: SnapshotDiff | null;
  busy: boolean;
  dialogRef: React.RefObject<HTMLDivElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onCancel(); }}>
      <DialogContent
        ref={dialogRef}
        showCloseButton={false}
        tabIndex={-1}
        aria-labelledby="snapshot-restore-confirm-title"
        data-testid="snapshot-restore-confirm"
        className="w-full max-w-md gap-2 p-4 sm:max-w-md"
      >
        <DialogTitle id="snapshot-restore-confirm-title" className="text-sm font-semibold">
          {t("timemachine.restore.confirm", { id: pendingConfirm.id })}
        </DialogTitle>
        {diff && touchesTruthSurface(diff) ? (
          <p className="text-xs text-warning-foreground" data-testid="snapshot-truth-surface-warning">
            {t("timemachine.restore.truthSurface")}
          </p>
        ) : null}
        <div className="mt-2 flex justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("common.close")}
          </button>
          <button
            type="button"
            disabled={busy}
            data-testid="snapshot-restore-confirm-run"
            onClick={onConfirm}
            className="rounded-md bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground hover:bg-destructive/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("timemachine.restore.action")}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function matchDiffForSnapshot(
  diff: SnapshotDiff | null,
  target: SnapshotMeta | null,
): SnapshotDiff | null {
  return diff && target && diff.snapshot_id === target.id ? diff : null
}

function clearConsumedConfirmToken(
  prev: SnapshotDiff | null,
  snapshotId: string,
): SnapshotDiff | null {
  return prev && prev.snapshot_id === snapshotId && prev.confirm_token
    ? { ...prev, confirm_token: undefined }
    : prev
}

async function resolveRestoreConfirmToken(
  projectPath: string,
  snapshotId: string,
  cachedDiff: SnapshotDiff | null,
): Promise<{ token: string | null; usedCachedToken: boolean }> {
  if (cachedDiff && cachedDiff.snapshot_id === snapshotId && cachedDiff.confirm_token) {
    return { token: cachedDiff.confirm_token, usedCachedToken: true }
  }
  const previewed = await previewSnapshotPoint(projectPath, snapshotId)
  const validToken =
    previewed?.confirm_token && (!previewed.snapshot_id || previewed.snapshot_id === snapshotId)
      ? previewed.confirm_token
      : null
  return { token: validToken, usedCachedToken: false }
}

/**
 * 快照时间线：枚举既有 `.novel/snapshots/` 链 + 双点选择对照 + [恢复到此处]。
 *
 * 恢复是**原子回滚**（Rust 侧 `snapshot_restore_atomic`），本组件只负责收集确认令牌；
 * 触及真源面时必须二次确认，且回滚过（rolled_back）一律展示为失败。
 */
export function SnapshotTimeline({ projectPath, onRestored }: SnapshotTimelineProps) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const [chain, setChain] = useState<SnapshotChain | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [leftId, setLeftId] = useState<string | null>(null);
  const [rightId, setRightId] = useState<string | null>(null);
  const [diff, setDiff] = useState<SnapshotDiff | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<SnapshotMeta | null>(null);
  const [restoreResult, setRestoreResult] = useState<RestoreOutcome | null>(null);
  const [busy, setBusy] = useState(false);

  /**
   * 代数计数器：项目切换后旧分页响应不得覆盖新链。
   * 旧实现直接 setChain，切换项目时旧请求回包会把上一个项目的快照链写回。
   */
  const loadRunRef = useRef(0);

  const load = useCallback(
    async (offset: number) => {
      const runId = ++loadRunRef.current;
      try {
        const page = await listSnapshotChain(projectPath, offset, TIMELINE_PAGE_SIZE);
        if (runId !== loadRunRef.current) return;
        setChain((prev) =>
          prev && offset > 0
            ? { ...page, offset: 0, points: [...prev.points, ...page.points] }
            : page,
        );
        setError(null);
      } catch (e) {
        if (runId !== loadRunRef.current) return;
        setError(formatOperationError(tRef.current, e));
      }
    },
    [projectPath],
  );

  useEffect(() => {
    setLeftId(null); setRightId(null); setDiff(null); setPendingConfirm(null); setRestoreResult(null); setError(null);
    void load(0);
  }, [load]);

  useEffect(() => {
    if (!leftId) { setDiff(null); return; }
    let alive = true;
    void (async () => {
      try {
        const d = await previewSnapshotPoint(projectPath, leftId);
        if (alive) setDiff(d);
      } catch (e) {
        if (alive) setError(formatOperationError(tRef.current, e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [projectPath, leftId]);

  const confirmDialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(confirmDialogRef, {
    active: Boolean(pendingConfirm),
    autoFocus: true,
    onEscape: busy ? undefined : () => setPendingConfirm(null),
  });

  const totals = useMemo(() => (diff ? diffTotals(diff) : null), [diff]);
  const changed = useMemo(() => (diff ? changedWorldStates(diff) : []), [diff]);

  const runRestore = useCallback(
    async (snapshot: SnapshotMeta) => {
      setBusy(true);
      let usedCachedToken = false;
      try {
        const resolved = await resolveRestoreConfirmToken(projectPath, snapshot.id, diff);
        usedCachedToken = resolved.usedCachedToken;
        if (!resolved.token) {
          setError(t("timemachine.restore.missingConfirmToken", {
            defaultValue: "Missing server confirmation token; restore aborted.",
          }));
          return;
        }
        const outcome = await restoreSnapshotAtomic(projectPath, snapshot.id, resolved.token);
        setRestoreResult(outcome);
        setPendingConfirm(null);
        onRestored?.(outcome);
      } catch (e) {
        setError(formatOperationError(t, e));
      } finally {
        if (usedCachedToken) {
          setDiff((prev) => clearConsumedConfirmToken(prev, snapshot.id));
        }
        setBusy(false);
      }
    },
    [projectPath, diff, onRestored, t],
  );

  return (
    <section data-testid="snapshot-timeline" className="flex h-full flex-col gap-3 p-4">
      <header className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">{t("timemachine.title")}</h2>
        <div className="flex flex-wrap items-center justify-end gap-2" data-testid="snapshot-status-rail">
          <span className="text-xs text-muted-foreground">
            {t("timemachine.count", { count: chain?.total ?? 0 })}
          </span>
          <MeterBar
            label={t("timemachine.title")}
            value={chain?.points.length ?? 0}
            max={Math.max(chain?.total ?? 0, chain?.points.length ?? 0, 1)}
          />
          {error ? (
            <StatusChip label={error} tone="danger" />
          ) : leftId || rightId ? (
            <StatusChip label={t("timemachine.compareTitle")} tone="info" />
          ) : null}
        </div>
      </header>

      {error ? (
        <p role="alert" className="text-sm text-destructive" data-testid="snapshot-error">
          {error}
        </p>
      ) : null}

      <ol className="flex-1 space-y-1 overflow-auto" data-testid="snapshot-chain">
        {(chain?.points ?? []).map((point) => (
          <SnapshotPointRow
            key={point.id}
            point={point}
            isLeft={point.id === leftId}
            isRight={point.id === rightId}
            onSelectLeft={() => setLeftId(point.id)}
            onSelectRight={() => setRightId(point.id)}
            onRestore={() => setPendingConfirm(point)}
          />
        ))}
      </ol>

      {chain && hasNextPage(chain) ? (
        <button
          type="button"
          className="self-start rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
          onClick={() => void load(nextOffset(chain))}
        >
          {t("timemachine.loadMore")}
        </button>
      ) : null}

      {diff ? (
        <SnapshotDiffSection diff={diff} leftId={leftId} rightId={rightId} totals={totals} changed={changed} />
      ) : null}

      {pendingConfirm ? (
        <SnapshotRestoreConfirmDialog
          pendingConfirm={pendingConfirm}
          diff={matchDiffForSnapshot(diff, pendingConfirm)}
          busy={busy}
          dialogRef={confirmDialogRef}
          onCancel={() => setPendingConfirm(null)}
          onConfirm={() => void runRestore(pendingConfirm)}
        />
      ) : null}

      {restoreResult ? (
        <p data-testid="snapshot-restore-result" className="text-sm">
          {restoreResult.rolled_back
            ? t("timemachine.restore.rolledBack")
            : t("timemachine.restore.done", { count: restoreResult.restored.length })}
          {restoreResult.verify && !restoreResult.verify.verified
            ? ` — ${t("timemachine.verify.failed")}`
            : null}
        </p>
      ) : null}
    </section>
  );
}

export default SnapshotTimeline;
