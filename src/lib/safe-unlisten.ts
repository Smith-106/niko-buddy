// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { logger, toErrorMessage } from "@/lib/utils"

/**
 * Safely invokes a Tauri event unlisten callback, swallowing environment-specific
 * cleanup failures (e.g., when running in a browser preview where
 * `window.__TAURI_INTERNALS__` is absent or the window is already tearing down).
 */
export function safeUnlisten(fn: (() => void | Promise<void>) | null | undefined): void {
  if (typeof fn !== "function") return
  try {
    const result = fn()
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(result).catch((err: unknown) => {
        logger.warn("safe-unlisten", "unlisten rejected", { error: toErrorMessage(err) })
      })
    }
  } catch (err) {
    // Non-fatal teardown failure (e.g., browser fallback or already-closed Tauri window).
    logger.warn("safe-unlisten", "unlisten failed", { error: toErrorMessage(err) })
  }
}
