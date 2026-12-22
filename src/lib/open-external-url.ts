// SPDX-License-Identifier: GPL-3.0-only
/**
 * Opens an external URL in the user's default browser.
 * Uses Tauri opener plugin when running as desktop app,
 * falls back to window.open for web environments.
 */

import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:"])

/** Returns true only for syntactically valid http: / https: external URLs. */
export function isSafeExternalUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!/^https?:\/\//i.test(trimmed)) return false
  if (typeof URL.canParse === "function" && !URL.canParse(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)
  } catch (err) {
    logger.warn("open-external-url", "rejected malformed external URL", {
      error: toErrorMessage(err),
    })
    return false
  }
}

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
        error instanceof Error ? { name: error.name, message: error.message } : toErrorMessage(error),
      )
    }
  }

  window.open(safeUrl, "_blank", "noopener,noreferrer")
}
