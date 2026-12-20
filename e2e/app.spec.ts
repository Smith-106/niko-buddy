import { test, expect } from "@playwright/test";

// 冒烟 + 真实浏览器冷启动耗时预算（D7.4）：
// 验证预构建生产产物在真实 Chromium 中：① 标题正确、#root 非空；
// ② 零同步脚本崩溃（TDZ / SyntaxError / ReferenceError）；
// ③ 首次渲染耗时在硬预算内（< 8000ms，适配本地与 CI 共享 runner）。
test("app boots: title, root render, zero JS boot crashes, and render budget", async ({ page }) => {
  const fatalBootErrors: string[] = [];
  page.on("pageerror", (err) => {
    const msg = `${err.name}: ${err.message}`;
    // 仅放行无 Tauri shell 时的 IPC 降级噪音，严拒 TDZ / SyntaxError / ReferenceError 等打包拆分故障
    if (/ReferenceError|SyntaxError|TypeError: Cannot access|Cannot read properties of undefined/i.test(msg)) {
      fatalBootErrors.push(msg);
    }
  });

  const t0 = Date.now();
  await page.goto("/");
  await expect(page).toHaveTitle("Niko Buddy");
  await expect(page.locator("#root")).not.toBeEmpty();
  const rootRenderMs = Date.now() - t0;

  const navTiming = await page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    return nav
      ? {
          domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd - nav.startTime),
          loadEventMs: Math.round(nav.loadEventEnd - nav.startTime),
        }
      : null;
  });

  expect(fatalBootErrors, "Zero fatal JS/TDZ boot errors after chunk splitting").toEqual([]);
  expect(rootRenderMs, `Real browser #root first render ${rootRenderMs}ms must stay within 8000ms budget`).toBeLessThan(8000);
  if (navTiming) {
    expect(navTiming.domContentLoadedMs).toBeGreaterThanOrEqual(0);
    expect(navTiming.domContentLoadedMs).toBeLessThan(8000);
  }
});
