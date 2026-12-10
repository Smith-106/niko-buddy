// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Safely invokes a Tauri event unlisten callback, swallowing environment-specific
 * cleanup failures (e.g., when running in a browser preview where
 * `window.__TAURI_INTERNALS__` is absent or the window is already tearing down).
 */
export function safeUnlisten(fn: (() => void) | null | undefined): void {
  if (typeof fn !== "function") return
  try {
    fn()
  } catch {
    // Non-fatal teardown failure (e.g., browser fallback or already-closed Tauri window).
  }
}
