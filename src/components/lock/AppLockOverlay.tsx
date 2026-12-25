import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFocusTrap } from "@/hooks/use-focus-trap";

import {
  MIN_PASSPHRASE_LEN,
  isPassphraseAcceptable,
  lockState,
  shouldShowOverlay,
  verifyPassphrase,
  type LockState,
} from "@/lib/app-lock/lock-client";
import {
  APP_LOCK_NOW_EVENT,
  APP_LOCK_STATE_CHANGED_EVENT,
  dispatchAppLockNow,
  getAppLockIdleMinutes,
  lockAppNow,
  notifyAppLockStateChanged,
  startAppLockIdleMonitor,
} from "@/lib/app-lock-idle";

import { formatOperationError } from "@/lib/format-operation-error";
import { isTauri } from "@/lib/platform";
import { safeStorageGet } from "@/lib/utils";

export const APP_LOCK_CONFIGURED_STORAGE_KEY = "qmai-app-lock-configured";
type OverlayState = LockState | "ipc_error" | null;

function syncLockConfiguredMarker(state: LockState): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (state === "locked" || state === "unlocked") {
      localStorage.setItem(APP_LOCK_CONFIGURED_STORAGE_KEY, "1");
    } else if (state === "not_configured") {
      localStorage.removeItem(APP_LOCK_CONFIGURED_STORAGE_KEY);
    }
  } catch {
    // 浏览器隐私模式等 localStorage 不可用时静默跳过标记同步
  }
}

export interface AppLockOverlayProps {
  /** 已通过验证后的回调（宿主据此决定是否渲染主界面）。 */
  onUnlocked?: () => void;
  /** 锁状态确认可放行时触发（not_configured 或 unlocked）；仅触发一次，用于延后宿主初始化。 */
  onReady?: () => void;
  /** 运行期锁屏/解锁双向同步回调：进入锁定/阻断态传 `true`，确认放行传 `false`。 */
  onLockStateChange?: (locked: boolean) => void;
  /** 测试/受控场景下直接给定初始状态；省略则启动时自查询。 */
  initialState?: LockState;
}

interface AppLockIpcErrorPaneProps {
  errorLabel: string;
  retryLabel: string;
  retrying: boolean;
  onRetry: () => void;
}

function AppLockIpcErrorPane({
  errorLabel,
  retryLabel,
  retrying,
  onRetry,
}: AppLockIpcErrorPaneProps) {
  return (
    <>
      <p role="alert" data-testid="app-lock-error" className="text-xs text-destructive">
        {errorLabel}
      </p>
      <button
        type="button"
        data-testid="app-lock-retry"
        className="min-h-8 w-full rounded border px-2 py-1 text-sm"
        disabled={retrying}
        onClick={onRetry}
      >
        {retryLabel}
      </button>
    </>
  );
}

interface AppLockPassphraseFormProps {
  passphrase: string;
  passphraseLabel: string;
  passphraseHint: string;
  placeholder: string;
  error: string | null;
  busy: boolean;
  unlockLabel: string;
  onPassphraseChange: (value: string) => void;
  onSubmit: () => void;
}

function AppLockPassphraseForm({
  passphrase,
  passphraseLabel,
  passphraseHint,
  placeholder,
  error,
  busy,
  unlockLabel,
  onPassphraseChange,
  onSubmit,
}: AppLockPassphraseFormProps) {
  return (
    <>
      <label htmlFor="app-lock-input-field" className="block text-xs font-medium text-foreground">
        {passphraseLabel}
      </label>
      <input
        id="app-lock-input-field"
        type="password"
        autoFocus
        aria-describedby="app-lock-passphrase-hint"
        data-testid="app-lock-input"
        className="min-h-8 w-full rounded border px-2 py-1 text-sm"
        value={passphrase}
        placeholder={placeholder}
        onChange={(e) => onPassphraseChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && isPassphraseAcceptable(passphrase) && !busy) {
            onSubmit();
          }
        }}
      />
      <p id="app-lock-passphrase-hint" className="text-xs text-muted-foreground">
        {passphraseHint}
      </p>
      {error ? (
        <p role="alert" data-testid="app-lock-error" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        data-testid="app-lock-unlock"
        className="min-h-8 w-full rounded border px-2 py-1 text-sm"
        disabled={busy || !isPassphraseAcceptable(passphrase)}
        onClick={onSubmit}
      >
        {unlockLabel}
      </button>
    </>
  );
}

function useAppLockAutoLock(
  state: OverlayState,
  mountedRef: React.MutableRefObject<boolean>,
  setState: React.Dispatch<React.SetStateAction<OverlayState>>,
  clearLockInputs: () => void,
) {
  const stateRef = useRef<OverlayState>(state);
  stateRef.current = state;
  const lockingRef = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleStateChanged = (event: Event) => {
      const next = (event as CustomEvent<LockState>).detail;
      if (next === "unlocked" && stateRef.current !== "locked") {
        syncLockConfiguredMarker("unlocked");
        setState("unlocked");
      }
    };
    const handleLockNow = () => {
      if (lockingRef.current || stateRef.current === "locked") return;
      lockingRef.current = true;
      void lockAppNow()
        .then((next) => {
          if (!mountedRef.current) return;
          syncLockConfiguredMarker(next);
          if (next === "locked") {
            clearLockInputs();
          }
          setState(next);
          notifyAppLockStateChanged(next);
        })
        .catch((e) => {
          console.warn("[AppLock] app_lock_lock_now invoke failed:", e);
          if (!mountedRef.current) return;
          if (stateRef.current === "unlocked") {
            setState("ipc_error");
          }
        })
        .finally(() => {
          lockingRef.current = false;
        });
    };
    window.addEventListener(APP_LOCK_STATE_CHANGED_EVENT, handleStateChanged);
    window.addEventListener(APP_LOCK_NOW_EVENT, handleLockNow);
    return () => {
      window.removeEventListener(APP_LOCK_STATE_CHANGED_EVENT, handleStateChanged);
      window.removeEventListener(APP_LOCK_NOW_EVENT, handleLockNow);
    };
  }, [clearLockInputs, mountedRef, setState]);

  useEffect(() => {
    if (state !== "unlocked") return;
    return startAppLockIdleMonitor({
      getIdleMinutes: getAppLockIdleMinutes,
      onIdleLock: dispatchAppLockNow,
    });
  }, [state]);
}

function useAppLockKeyShield(
  visible: boolean,
  dialogRef: React.RefObject<HTMLDivElement | null>,
) {
  // 捕获阶段全局按键护盾：锁屏遮罩激活期间拦截所有落于遮罩外或全局快捷键，
  // 防止底层业务快捷键（如 Ctrl+K / Ctrl+S / Ctrl+/ / Escape）在锁屏态继续响应。
  useEffect(() => {
    if (!visible || typeof window === "undefined") return;
    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      const insideOverlay = Boolean(
        typeof Node !== "undefined" &&
          target instanceof Node &&
          dialogRef.current?.contains(target),
      );
      if (!insideOverlay) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", handleCaptureKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleCaptureKeyDown, true);
    };
  }, [visible, dialogRef]);
}

/**
 * 启动遮挡层（F-004）。
 *
 * 约束：
 * * 覆盖全窗口（`fixed inset-0` + 最高层级），**没有关闭按钮**，Esc 不关闭；
 * * 唯一出口是「通过口令验证」；口令错误只提示，不累计放行；
 * * 未配置口令（`not_configured`）时不遮挡——否则全新项目会被自己的锁挡在门外。
 *
 * 说明（诚实边界）：devtools 快捷键无法从前端 JS 彻底禁用，产品侧需要 WebView2
 * 层的快捷键策略配合；本组件只保证 UI 层无出口。
 */
export function AppLockOverlay({ onUnlocked, onReady, onLockStateChange, initialState }: AppLockOverlayProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<OverlayState>(initialState ?? null);
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const mountedRef = useRef(true);
  const probeSeqRef = useRef(0);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onLockStateChangeRef = useRef(onLockStateChange);
  onLockStateChangeRef.current = onLockStateChange;
  const readyNotifiedRef = useRef(false);

  useEffect(() => {
    if (state === null) return;
    const isUnlocked = state === "not_configured" || state === "unlocked";
    onLockStateChangeRef.current?.(!isUnlocked);
    if (isUnlocked && !readyNotifiedRef.current) {
      readyNotifiedRef.current = true;
      onReadyRef.current?.();
    }
  }, [state]);

  const probeLockState = useCallback(() => {
    const seq = ++probeSeqRef.current;
    setRetrying(true);
    void lockState()
      .then((s) => {
        if (!mountedRef.current || seq !== probeSeqRef.current) return;
        syncLockConfiguredMarker(s);
        setState(s);
      })
      .catch((e) => {
        console.warn("[AppLock] lockState invoke failed, entering fail-closed blocking state:", e);
        if (!mountedRef.current || seq !== probeSeqRef.current) return;
        setState("ipc_error");
      })
      .finally(() => {
        if (mountedRef.current && seq === probeSeqRef.current) {
          setRetrying(false);
        }
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (initialState !== undefined) return;
    const configuredHint = safeStorageGet(APP_LOCK_CONFIGURED_STORAGE_KEY) === "1";
    // 非 Tauri 环境且本地无已配置标记时才放行，避免纯前端预览被误锁；
    // 一旦处于桌面环境或存在已配置标记，IPC 失败一律 fail-closed 阻断。
    if (!isTauri() && !configuredHint) {
      setState("not_configured");
      return;
    }
    probeLockState();
  }, [initialState, probeLockState]);

  const clearLockInputs = useCallback(() => {
    setPassphrase("");
    setError(null);
  }, []);

  useAppLockAutoLock(state, mountedRef, setState, clearLockInputs);

  const submit = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const ok = await verifyPassphrase(passphrase);
      if (!ok) {
        setError(t("lock.overlay.invalid"));
        return;
      }
      setPassphrase("");
      syncLockConfiguredMarker("unlocked");
      setState("unlocked");
      notifyAppLockStateChanged("unlocked");
      onUnlocked?.();
    } catch (e) {
      setError(formatOperationError(t, e));
    } finally {
      setBusy(false);
    }
  }, [passphrase, onUnlocked, t]);

  const isIpcError = state === "ipc_error";
  const visible = isIpcError || (state !== null && shouldShowOverlay(state));

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef, {
    active: visible,
    autoFocus: true,
    restoreFocus: false,
  });
  useAppLockKeyShield(visible, dialogRef);

  if (!visible) return null;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      data-testid="app-lock-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="app-lock-dialog-title"
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-background/95 backdrop-blur"
      onKeyDown={(e) => {
        // 遮罩层不接受任何「关闭」语义的按键。
        if (e.key === "Escape") e.preventDefault();
      }}
    >
      <div className="w-80 space-y-3 rounded border p-4">
        <h2 id="app-lock-dialog-title" className="text-base font-semibold">{t("lock.overlay.title")}</h2>
        {isIpcError ? (
          <AppLockIpcErrorPane
            errorLabel={t("lock.overlay.ipcError")}
            retryLabel={t("lock.overlay.retry")}
            retrying={retrying}
            onRetry={probeLockState}
          />
        ) : (
          <AppLockPassphraseForm
            passphrase={passphrase}
            passphraseLabel={t("lock.overlay.passphraseLabel")}
            passphraseHint={t("lock.overlay.passphraseHint", { count: MIN_PASSPHRASE_LEN })}
            placeholder={t("lock.overlay.placeholder", { count: MIN_PASSPHRASE_LEN })}
            error={error}
            busy={busy}
            unlockLabel={t("lock.overlay.unlock")}
            onPassphraseChange={setPassphrase}
            onSubmit={() => void submit()}
          />
        )}
      </div>
    </div>
  );
}
