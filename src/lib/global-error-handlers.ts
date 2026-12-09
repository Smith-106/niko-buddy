// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { logger, toErrorMessage } from "@/lib/utils"

interface GlobalErrorTarget {
  addEventListener(type: "error", listener: (event: ErrorEvent) => void): void
  addEventListener(type: "unhandledrejection", listener: (event: PromiseRejectionEvent) => void): void
  removeEventListener(type: "error", listener: (event: ErrorEvent) => void): void
  removeEventListener(type: "unhandledrejection", listener: (event: PromiseRejectionEvent) => void): void
}

/**
 * AUD-O09: Installs process-wide WebView error and unhandled promise rejection
 * listeners routed into the structured `logger.error` pipeline (ring buffer +
 * secret redaction + Rust `log_diagnostic` bridge). Returns an idempotent disposer.
 */
export function installGlobalErrorHandlers(
  target: GlobalErrorTarget | undefined = typeof window !== "undefined" ? window : undefined,
): () => void {
  if (!target) return () => {}

  const onError = (event: ErrorEvent): void => {
    const err = event.error instanceof Error ? event.error : undefined
    logger.error("global.error", err?.message || event.message || "Uncaught window error", {
      filename: event.filename || undefined,
      lineno: event.lineno || undefined,
      colno: event.colno || undefined,
      name: err?.name,
      stack: err?.stack,
    })
  }

  const onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    const reason = event.reason
    const err = reason instanceof Error ? reason : undefined
    logger.error(
      "global.unhandledrejection",
      err?.message || toErrorMessage(reason) || "Unhandled promise rejection",
      {
        name: err?.name,
        stack: err?.stack,
      },
    )
  }

  target.addEventListener("error", onError)
  target.addEventListener("unhandledrejection", onUnhandledRejection)

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    target.removeEventListener("error", onError)
    target.removeEventListener("unhandledrejection", onUnhandledRejection)
  }
}
