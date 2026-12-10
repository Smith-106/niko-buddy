// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { safeUnlisten } from "./safe-unlisten"

describe("safeUnlisten", () => {
  it("ignores nullish values and runs normal sync callbacks", () => {
    const fn = vi.fn()
    safeUnlisten(null)
    safeUnlisten(undefined)
    safeUnlisten(fn)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it("swallows synchronous teardown throws", () => {
    expect(() =>
      safeUnlisten(() => {
        throw new Error("sync teardown failed")
      }),
    ).not.toThrow()
  })

  it("swallows rejected promises from async Tauri v2 unlisten callbacks", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    try {
      safeUnlisten(async () => {
        throw new Error("unregisterListener missing")
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })
})
