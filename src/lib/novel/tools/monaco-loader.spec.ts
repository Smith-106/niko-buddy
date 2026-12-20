import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const loaderConfigMock = vi.fn()
const mockMonacoModule = { editor: { create: vi.fn() } }
vi.mock("@monaco-editor/react", () => ({
  loader: { config: (...args: unknown[]) => loaderConfigMock(...args) },
}))
vi.mock("monaco-editor/esm/vs/editor/editor.api", () => mockMonacoModule)

import { configureMonaco } from "./monaco-loader"

// source uses `self` (browser global); alias it to globalThis in node env
;(globalThis as unknown as { self: unknown }).self = globalThis

const globalScope = globalThis as unknown as {
  MonacoEnvironment?: { getWorkerUrl?: () => string }
}

describe("monaco-loader configureMonaco", () => {
  const originalEnv = globalScope.MonacoEnvironment

  beforeEach(() => {
    loaderConfigMock.mockReset()
  })

  afterEach(() => {
    globalScope.MonacoEnvironment = originalEnv
  })

  it("creates local offline MonacoEnvironment without CDN and configures bundled monaco", async () => {
    delete globalScope.MonacoEnvironment
    configureMonaco()
    expect(globalScope.MonacoEnvironment).toBeDefined()
    const workerUrl = globalScope.MonacoEnvironment!.getWorkerUrl!()
    expect(workerUrl).not.toContain("cdn.jsdelivr.net")
    expect(workerUrl.startsWith("blob:") || workerUrl.startsWith("data:")).toBe(true)
    await vi.waitFor(() => {
      expect(loaderConfigMock).toHaveBeenCalledWith({
        monaco: expect.objectContaining({ editor: expect.any(Object) }),
      })
    })
  })

  it("keeps existing MonacoEnvironment without overwriting it", () => {
    globalScope.MonacoEnvironment = { getWorkerUrl: () => "existing-worker" }
    configureMonaco()
    expect(globalScope.MonacoEnvironment!.getWorkerUrl!()).toBe("existing-worker")
  })

  it("falls back to data: worker URL when URL.createObjectURL is unavailable and warns on import failure", async () => {
    delete globalScope.MonacoEnvironment
    const savedCreateObjectUrl = URL.createObjectURL
    ;(URL as unknown as { createObjectURL?: unknown }).createObjectURL = undefined
    try {
      vi.resetModules()
      vi.doMock("monaco-editor/esm/vs/editor/editor.api", () => {
        throw new Error("monaco load boom")
      })
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
      try {
        const fresh = await import("./monaco-loader")
        fresh.configureMonaco()
        expect(globalScope.MonacoEnvironment!.getWorkerUrl!()).toMatch(/^data:application\/javascript,/)
        await vi.waitFor(() => {
          expect(warnSpy).toHaveBeenCalled()
        })
      } finally {
        warnSpy.mockRestore()
        vi.doUnmock("monaco-editor/esm/vs/editor/editor.api")
        vi.resetModules()
      }
    } finally {
      URL.createObjectURL = savedCreateObjectUrl
    }
  })
})
