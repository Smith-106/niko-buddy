import type { Page } from "@playwright/test"

/**
 * 等待浏览器完成所有 CSS 过渡动画、字体就绪与指定数量的渲染帧，替代硬编码 `page.waitForTimeout`。
 */
export async function waitForUiSettled(page: Page, frames = 2): Promise<void> {
  await page.evaluate(
    async (count) => {
      if (document.fonts && "ready" in document.fonts) {
        await document.fonts.ready.catch(() => {})
      }
      // 强制冲刷一次样式计算，确保刚切换的 class/token 立即触发对应 CSS transition
      void document.documentElement.offsetHeight
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      if (typeof document.getAnimations === "function") {
        for (let pass = 0; pass < 6; pass += 1) {
          const pending = document
            .getAnimations({ subtree: true })
            .filter((anim) => {
              if (anim.playState === "finished" || anim.playState === "idle") return false
              const timing = anim.effect?.getComputedTiming?.()
              if (!timing) return false
              if (timing.iterations === Infinity) return false
              const rawEnd = timing.endTime
              const endMs =
                typeof rawEnd === "number"
                  ? rawEnd
                  : rawEnd && typeof rawEnd === "object" && "value" in rawEnd
                    ? Number((rawEnd as { value: unknown }).value)
                    : Number(rawEnd)
              return Number.isFinite(endMs) && endMs <= 2000
            })
          if (pending.length === 0) break
          await Promise.all(pending.map((anim) => anim.finished.catch(() => {})))
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
        }
      }
      for (let i = 0; i < count; i += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      }
    },
    Math.max(1, frames),
  )
}
