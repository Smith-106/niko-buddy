// @vitest-environment jsdom
/** AppLockOverlay 行为测试（TASK-028：替代 C4 空壳）。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup } from "@testing-library/react";
import {
  fireEvent,
  render,
  screen,
  setupDomGlobals,
  waitFor,
} from "@/test-helpers/component-test-utils";
import { AppLockOverlay } from "./AppLockOverlay";
import {
  dispatchAppLockNow,
  notifyAppLockStateChanged,
} from "@/lib/app-lock-idle";

const APP_LOCK_IDLE_STORAGE_KEY = "niko.appLock.idleMinutes";

const mocks = vi.hoisted(() => ({
  lockState: vi.fn<() => Promise<string>>(),
  verifyPassphrase: vi.fn<(p: string) => Promise<boolean>>(),
  lockAppNow: vi.fn<() => Promise<string>>(),
  isTauri: vi.fn<() => boolean>(() => false),
}));

vi.mock("@/lib/app-lock/lock-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/app-lock/lock-client")>();
  return {
    ...actual,
    lockState: mocks.lockState,
    verifyPassphrase: mocks.verifyPassphrase,
  };
});

vi.mock("@/lib/app-lock-idle", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/app-lock-idle")>();
  return {
    ...actual,
    lockAppNow: mocks.lockAppNow,
  };
});

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>();
  return { ...actual, isTauri: mocks.isTauri };
});

beforeEach(() => {
  setupDomGlobals();
  localStorage.removeItem("qmai-app-lock-configured");
  localStorage.removeItem(APP_LOCK_IDLE_STORAGE_KEY);
  mocks.isTauri.mockReturnValue(false);
  mocks.lockState.mockReset();
  mocks.verifyPassphrase.mockReset();
  mocks.lockAppNow.mockReset();
  mocks.lockAppNow.mockResolvedValue("locked");
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
});

describe("AppLockOverlay — 受控 initialState", () => {
  it("initialState=locked 时渲染遮挡层（无关闭出口）", () => {
    render(<AppLockOverlay initialState="locked" />);
    const dialog = screen.getByTestId("app-lock-overlay");
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const labelledBy = dialog.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)).toBeTruthy();
    const input = screen.getByTestId("app-lock-input");
    const unlock = screen.getByTestId("app-lock-unlock");
    expect(input).toBeTruthy();
    expect(unlock).toBeTruthy();
    expect(input.id).toBe("app-lock-input-field");
    expect(input.getAttribute("aria-describedby")).toBe("app-lock-passphrase-hint");
    expect(document.querySelector('label[for="app-lock-input-field"]')).toBeTruthy();
    expect(document.getElementById("app-lock-passphrase-hint")).toBeTruthy();
    expect(input.className).toContain("min-h-8");
    expect(unlock.className).toContain("min-h-8");
    // 无关闭按钮：dialog 内只有解锁按钮
    expect(screen.queryByRole("button", { name: /关闭/ })).toBeNull();
  });

  it("initialState=not_configured 时不遮挡", () => {
    const { container } = render(<AppLockOverlay initialState="not_configured" />);
    expect(container.querySelector('[data-testid="app-lock-overlay"]')).toBeNull();
  });

  it("initialState=unlocked 时不遮挡", () => {
    const { container } = render(<AppLockOverlay initialState="unlocked" />);
    expect(container.querySelector('[data-testid="app-lock-overlay"]')).toBeNull();
  });

  it("解锁按钮在口令过短时禁用，达标后启用", () => {
    render(<AppLockOverlay initialState="locked" />);
    const btn = screen.getByTestId("app-lock-unlock") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("app-lock-input"), {
      target: { value: "123456" },
    });
    expect(btn.disabled).toBe(false);
  });
});

describe("AppLockOverlay — 自查询分支", () => {
  it("非 Tauri 环境直接放行（不调用 lockState）", async () => {
    mocks.isTauri.mockReturnValue(false);
    const { container } = render(<AppLockOverlay />);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="app-lock-overlay"]')).toBeNull();
    });
    expect(mocks.lockState).not.toHaveBeenCalled();
  });

  it("Tauri 环境查询 locked → 显示遮挡层", async () => {
    mocks.isTauri.mockReturnValue(true);
    mocks.lockState.mockResolvedValue("locked");
    render(<AppLockOverlay />);
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-overlay")).toBeTruthy();
    });
  });

  it("Tauri 环境查询 not_configured → 不遮挡", async () => {
    mocks.isTauri.mockReturnValue(true);
    mocks.lockState.mockResolvedValue("not_configured");
    const { container } = render(<AppLockOverlay />);
    await waitFor(() => {
      expect(mocks.lockState).toHaveBeenCalled();
    });
    expect(container.querySelector('[data-testid="app-lock-overlay"]')).toBeNull();
  });

  it("Tauri 环境 invoke 抛错 → fail-closed 进入阻断错误态并允许重试恢复", async () => {
    mocks.isTauri.mockReturnValue(true);
    mocks.lockState.mockRejectedValueOnce(new Error("no ipc"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<AppLockOverlay />);
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-overlay")).toBeTruthy();
    });
    expect(screen.getByTestId("app-lock-error").getAttribute("role")).toBe("alert");
    expect(screen.queryByTestId("app-lock-input")).toBeNull();
    const retryBtn = screen.getByTestId("app-lock-retry");
    expect(retryBtn).toBeTruthy();
    expect(retryBtn.className).toContain("min-h-8");
    expect(warn).toHaveBeenCalled();

    // 重试恢复：安全服务重新可达且返回 not_configured → 放行遮罩并清除已配置标记
    mocks.lockState.mockResolvedValueOnce("not_configured");
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("app-lock-overlay")).toBeNull();
    });
    expect(localStorage.getItem("qmai-app-lock-configured")).toBeNull();
  });

  it("非 Tauri 环境存在 qmai-app-lock-configured=1 标记且 invoke 失败 → fail-closed 阻断", async () => {
    mocks.isTauri.mockReturnValue(false);
    localStorage.setItem("qmai-app-lock-configured", "1");
    mocks.lockState.mockRejectedValueOnce(new Error("bridge missing"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<AppLockOverlay />);
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-overlay")).toBeTruthy();
    });
    expect(screen.getByTestId("app-lock-retry")).toBeTruthy();
  });
});

describe("AppLockOverlay — 提交流程", () => {
  it("口令正确 → 清空输入、回到 unlocked、回调 onUnlocked", async () => {
    mocks.verifyPassphrase.mockResolvedValue(true);
    const onUnlocked = vi.fn();
    render(<AppLockOverlay initialState="locked" onUnlocked={onUnlocked} />);
    fireEvent.change(screen.getByTestId("app-lock-input"), {
      target: { value: "correct1" },
    });
    fireEvent.click(screen.getByTestId("app-lock-unlock"));
    await waitFor(() => {
      expect(mocks.verifyPassphrase).toHaveBeenCalledWith("correct1");
    });
    await waitFor(() => {
      expect(onUnlocked).toHaveBeenCalledTimes(1);
    });
    // 解锁后遮挡层消失
    await waitFor(() => {
      expect(screen.queryByTestId("app-lock-overlay")).toBeNull();
    });
  });

  it("口令错误 → 显示 invalid 提示且不回调", async () => {
    mocks.verifyPassphrase.mockResolvedValue(false);
    const onUnlocked = vi.fn();
    render(<AppLockOverlay initialState="locked" onUnlocked={onUnlocked} />);
    fireEvent.change(screen.getByTestId("app-lock-input"), {
      target: { value: "wrongpw1" },
    });
    fireEvent.click(screen.getByTestId("app-lock-unlock"));
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-error")).toBeTruthy();
    });
    expect(onUnlocked).not.toHaveBeenCalled();
    // 仍在锁定态
    expect(screen.getByTestId("app-lock-overlay")).toBeTruthy();
  });

  it("verify 抛错 → 显示操作失败文案", async () => {
    mocks.verifyPassphrase.mockRejectedValue(new Error("ipc-down"));
    render(<AppLockOverlay initialState="locked" />);
    fireEvent.change(screen.getByTestId("app-lock-input"), {
      target: { value: "whatever1" },
    });
    fireEvent.click(screen.getByTestId("app-lock-unlock"));
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-error").textContent).toContain("ipc-down");
    });
  });

  it("Enter 键可提交（口令达标且非忙）", async () => {
    mocks.verifyPassphrase.mockResolvedValue(true);
    render(<AppLockOverlay initialState="locked" />);
    fireEvent.change(screen.getByTestId("app-lock-input"), {
      target: { value: "enterok1" },
    });
    fireEvent.keyDown(screen.getByTestId("app-lock-input"), { key: "Enter" });
    await waitFor(() => {
      expect(mocks.verifyPassphrase).toHaveBeenCalledWith("enterok1");
    });
  });

  it("Enter 口令过短时不提交", () => {
    mocks.verifyPassphrase.mockResolvedValue(true);
    render(<AppLockOverlay initialState="locked" />);
    fireEvent.change(screen.getByTestId("app-lock-input"), {
      target: { value: "abc" },
    });
    fireEvent.keyDown(screen.getByTestId("app-lock-input"), { key: "Enter" });
    expect(mocks.verifyPassphrase).not.toHaveBeenCalled();
  });

  it("忙碌时 Enter 不重复提交", async () => {
    let resolveVerify!: (v: boolean) => void;
    mocks.verifyPassphrase.mockReturnValue(
      new Promise<boolean>((r) => {
        resolveVerify = r;
      }),
    );
    render(<AppLockOverlay initialState="locked" />);
    fireEvent.change(screen.getByTestId("app-lock-input"), {
      target: { value: "busytest1" },
    });
    fireEvent.click(screen.getByTestId("app-lock-unlock"));
    await waitFor(() => {
      expect(mocks.verifyPassphrase).toHaveBeenCalledTimes(1);
    });
    // busy=true 期间按 Enter 不应再调用
    fireEvent.keyDown(screen.getByTestId("app-lock-input"), { key: "Enter" });
    expect(mocks.verifyPassphrase).toHaveBeenCalledTimes(1);
    resolveVerify(true);
  });

  it("卸载后 resolve 不再 setState（alive 守卫）", async () => {
    mocks.isTauri.mockReturnValue(true);
    let resolveState!: (v: string) => void;
    mocks.lockState.mockReturnValue(
      new Promise<string>((r) => {
        resolveState = r;
      }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { unmount } = render(<AppLockOverlay />);
    unmount();
    resolveState("locked");
    await new Promise((r) => setTimeout(r, 20));
    expect(warn).not.toHaveBeenCalled();
  });

  it("卸载后 reject 不再 setState（catch 内 alive 守卫）", async () => {
    mocks.isTauri.mockReturnValue(true);
    let rejectState!: (e: unknown) => void;
    mocks.lockState.mockReturnValue(
      new Promise<string>((_, rej) => {
        rejectState = rej;
      }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { unmount } = render(<AppLockOverlay />);
    unmount();
    rejectState(new Error("late-ipc-down"));
    await waitFor(() => {
      expect(warn).toHaveBeenCalled();
    });
  });

  it("Escape 在遮罩层被 preventDefault（无关闭语义）", () => {
    render(<AppLockOverlay initialState="locked" />);
    const overlay = screen.getByTestId("app-lock-overlay");
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    const prevented = !overlay.dispatchEvent(ev);
    expect(prevented).toBe(true);
  });

  it("W11 A-04: onReady 仅在 not_configured 或 unlocked 时幂等触发一次，locked/ipc_error 不触发", async () => {
    const onReadyA = vi.fn();
    render(<AppLockOverlay initialState="not_configured" onReady={onReadyA} />);
    await waitFor(() => {
      expect(onReadyA).toHaveBeenCalledTimes(1);
    });

    const onReadyB = vi.fn();
    mocks.isTauri.mockReturnValue(true);
    mocks.lockState.mockRejectedValueOnce(new Error("ipc down"));
    render(<AppLockOverlay onReady={onReadyB} />);
    await screen.findByTestId("app-lock-retry");
    expect(onReadyB).not.toHaveBeenCalled();

    const onReadyC = vi.fn();
    mocks.verifyPassphrase.mockResolvedValueOnce(true);
    render(<AppLockOverlay initialState="locked" onReady={onReadyC} />);
    expect(onReadyC).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId("app-lock-input"), { target: { value: "passok12" } });
    fireEvent.click(screen.getByTestId("app-lock-unlock"));
    await waitFor(() => {
      expect(onReadyC).toHaveBeenCalledTimes(1);
    });
  });

  it("收到 niko:app-lock-now 事件时调用 app_lock_lock_now 并切回 locked 遮罩，可再次验证解锁", async () => {
    mocks.lockAppNow.mockResolvedValueOnce("locked");
    mocks.verifyPassphrase.mockResolvedValueOnce(true);
    render(<AppLockOverlay initialState="unlocked" />);
    expect(screen.queryByTestId("app-lock-overlay")).toBeNull();

    dispatchAppLockNow();
    await waitFor(() => {
      expect(mocks.lockAppNow).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("app-lock-overlay")).toBeTruthy();
    });

    fireEvent.change(screen.getByTestId("app-lock-input"), { target: { value: "passok12" } });
    fireEvent.click(screen.getByTestId("app-lock-unlock"));
    await waitFor(() => {
      expect(screen.queryByTestId("app-lock-overlay")).toBeNull();
    });
  });

  it("niko:app-lock-now 调用失败时在解锁态 fail-closed 切入阻断错误遮罩", async () => {
    mocks.lockAppNow.mockRejectedValueOnce(new Error("lock ipc failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<AppLockOverlay initialState="unlocked" />);

    dispatchAppLockNow();
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-overlay")).toBeTruthy();
      expect(screen.getByTestId("app-lock-retry")).toBeTruthy();
    });
    expect(warn).toHaveBeenCalled();
  });

  it("解锁态挂载闲置监听器：配置 5 分钟超时后自动触发锁屏，初次设密广播后亦可自动武装", async () => {
    vi.useFakeTimers();
    localStorage.setItem(APP_LOCK_IDLE_STORAGE_KEY, "5");
    mocks.lockAppNow.mockResolvedValue("locked");
    render(<AppLockOverlay initialState="not_configured" />);
    expect(screen.queryByTestId("app-lock-overlay")).toBeNull();

    // 模拟用户在设置页初次配置口令后进入 unlocked 态
    act(() => {
      notifyAppLockStateChanged("unlocked");
    });

    // 4 分钟内按键重置计时器，不锁屏
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      window.dispatchEvent(new Event("keydown"));
      await vi.advanceTimersByTimeAsync(2 * 60_000);
    });
    expect(mocks.lockAppNow).not.toHaveBeenCalled();

    // 再过 3 分钟无操作到达 5 分钟阈值 → 自动锁屏
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
    });
    expect(mocks.lockAppNow).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("app-lock-overlay")).toBeTruthy();
  });

  it("SEC-03: reports lock state transitions via onLockStateChange and shields background shortcuts while locked", async () => {
    const onLockStateChange = vi.fn();
    const bgKeySpy = vi.fn();
    window.addEventListener("keydown", bgKeySpy);
    mocks.verifyPassphrase.mockResolvedValueOnce(true);
    try {
      render(
        <AppLockOverlay initialState="locked" onLockStateChange={onLockStateChange} />,
      );
      expect(onLockStateChange).toHaveBeenLastCalledWith(true);

      // Ctrl+K / Ctrl+S on window must be intercepted before reaching background listeners
      const shortcutEv = new KeyboardEvent("keydown", {
        key: "k",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(shortcutEv);
      expect(shortcutEv.defaultPrevented).toBe(true);
      expect(bgKeySpy).not.toHaveBeenCalled();

      // Unlocking notifies false and removes key shield
      fireEvent.change(screen.getByTestId("app-lock-input"), { target: { value: "passok12" } });
      fireEvent.click(screen.getByTestId("app-lock-unlock"));
      await waitFor(() => {
        expect(onLockStateChange).toHaveBeenLastCalledWith(false);
      });
    } finally {
      window.removeEventListener("keydown", bgKeySpy);
    }
  });
});
