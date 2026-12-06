/**
 * Opens an external URL in the user's default browser.
 * Uses Tauri opener plugin when running as desktop app,
 * falls back to window.open for web environments.
 * MIT licensed implementation.
 */

import { isTauri } from "@/lib/platform"

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:"])

function assertSafeExternalUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`[openExternalUrl] Invalid external URL: ${trimmed.slice(0, 120)}`)
  }
  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `[openExternalUrl] Blocked unsafe URL protocol '${parsed.protocol}'. Only http: and https: are allowed.`,
    )
  }
  return trimmed
}

/**
 * Opens a URL in the user's default browser.
 * Only http: and https: URLs are permitted.
 * @param url - The URL to open
 */
export async function openExternalUrl(url: string): Promise<void> {
  const safeUrl = assertSafeExternalUrl(url)
  if (isTauri()) {
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener")
      await openUrl(safeUrl)
      return
    } catch (error) {
      console.warn(
        "[openExternalUrl] Tauri opener failed, falling back to window.open:",
        error,
      )
    }
  }

  window.open(safeUrl, "_blank", "noopener,noreferrer")
}
