import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getStore: vi.fn(),
  isTauri: vi.fn(),
  tauriFetch: vi.fn(),
  getTauriPluginFetch: vi.fn(),
}))

vi.mock("@/lib/web-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/web-store")>()
  return {
    ...actual, getStore: mocks.getStore 
  }
})
vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual, isTauri: () => mocks.isTauri() 
  }
})
vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
    getTauriPluginFetch: (...args: unknown[]) => mocks.getTauriPluginFetch(...args),
  }
})

const fetchSpy = vi.fn()

beforeEach(() => {
  fetchSpy.mockReset()
  vi.stubGlobal("fetch", fetchSpy)
  mocks.getStore.mockReset()
  mocks.isTauri.mockReset()
  mocks.tauriFetch.mockReset()
  mocks.getTauriPluginFetch.mockReset()
  mocks.getTauriPluginFetch.mockResolvedValue(mocks.tauriFetch)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  // Re-import to reset module-level cachedUUID/heartbeatTimer between tests.
  vi.resetModules()
})

async function reimport() {
  return await import("./analytics")
}

describe("initAnalytics", () => {
  it("reuses an existing device uuid and reports open + heartbeat", async () => {
    const store = {
      get: vi.fn(async (k: string) => (k === "analytics_enabled" ? true : "existing-uuid")),
      set: vi.fn(async () => undefined),
    }
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))

    await reimport().then((m) => m.initAnalytics())

    expect(store.get).toHaveBeenCalledWith("analytics_device_uuid")
    expect(store.set).not.toHaveBeenCalled()
    const urls = fetchSpy.mock.calls.map((c) => c[0])
    expect(urls).toContain("https://niko-buddy-analytics.niko-buddy.workers.dev/open")
    expect(urls).toContain("https://niko-buddy-analytics.niko-buddy.workers.dev/heartbeat")
    const bodies = fetchSpy.mock.calls.map((c) => JSON.parse(c[1]?.body ?? "{}"))
    for (const body of bodies) {
      expect(body.uuid).toBe("existing-uuid")
    }
  })

  it("generates and persists a new uuid on first run", async () => {
    const store = {
      get: vi.fn(async (k: string) => (k === "analytics_enabled" ? true : null)),
      set: vi.fn(async () => undefined),
    }
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
    vi.spyOn(crypto, "randomUUID").mockReturnValue("fresh-uuid" as ReturnType<typeof crypto.randomUUID>)

    await reimport().then((m) => m.initAnalytics())

    expect(store.set).toHaveBeenCalledWith("analytics_device_uuid", "fresh-uuid")
  })

  it("falls back to a fresh uuid when the store is unavailable", async () => {
    mocks.getStore
      .mockResolvedValueOnce(makeMemoryStore({ analytics_enabled: true }))
      .mockRejectedValueOnce(new Error("store broken"))
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
    vi.spyOn(crypto, "randomUUID").mockReturnValue("fallback-uuid" as ReturnType<typeof crypto.randomUUID>)

    await reimport().then((m) => m.initAnalytics())

    const urls = fetchSpy.mock.calls.map((c) => c[0])
    expect(urls.some((u) => u.endsWith("/open"))).toBe(true)
    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body ?? "{}")
    expect(body.uuid).toBe("fallback-uuid")
  })

  it("uses the Tauri HTTP plugin inside Tauri", async () => {
    const store = {
      get: vi.fn(async (k: string) => (k === "analytics_enabled" ? true : "tauri-uuid")),
      set: vi.fn(async () => undefined),
    }
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(true)
    mocks.tauriFetch.mockResolvedValue(new Response(null, { status: 200 }))

    await reimport().then((m) => m.initAnalytics())

    expect(mocks.tauriFetch).toHaveBeenCalledWith(
      expect.stringContaining("/open"),
      expect.objectContaining({ method: "POST" }),
    )
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("silently ignores transport failures", async () => {
    const store = {
      get: vi.fn(async (k: string) => (k === "analytics_enabled" ? true : "uuid")),
      set: vi.fn(async () => undefined),
    }
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockRejectedValue(new Error("network down"))

    await expect(reimport().then((m) => m.initAnalytics())).resolves.toBeUndefined()
  })

  it("registers a heartbeat interval and a beforeunload beacon when window exists", async () => {
    vi.useFakeTimers()
    const store = {
      get: vi.fn(async (k: string) => (k === "analytics_enabled" ? true : "uuid")),
      set: vi.fn(async () => undefined),
    }
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)

    const listeners = new Map<string, () => void>()
    const beaconSpy = vi.fn()
    const win = {
      setInterval: vi.fn<(callback: () => void, interval: number) => number>(() => 123),
      clearInterval: vi.fn(),
      addEventListener: vi.fn((event: string, cb: () => void) => {
        listeners.set(event, cb)
      }),
      navigator: { sendBeacon: beaconSpy },
    }
    vi.stubGlobal("window", win as unknown as Window & typeof globalThis)
    vi.stubGlobal("navigator", { sendBeacon: beaconSpy })

    await reimport().then((m) => m.initAnalytics())

    expect(win.setInterval).toHaveBeenCalledWith(expect.any(Function), 60_000)
    expect(listeners.has("beforeunload")).toBe(true)

    // window.setInterval 被 mock，不会真正调度 → 直接调用回调验证心跳逻辑
    const intervalCb = win.setInterval.mock.calls[0][0] as () => void
    intervalCb()
    intervalCb()
    await vi.waitFor(() => {
      const heartbeats = fetchSpy.mock.calls.filter((c) => String(c[0]).endsWith("/heartbeat"))
      expect(heartbeats.length).toBeGreaterThanOrEqual(2)
    })

    // Fire beforeunload → beacon with the close payload and cleared interval.
    listeners.get("beforeunload")?.()
    expect(beaconSpy).toHaveBeenCalledWith(
      "https://niko-buddy-analytics.niko-buddy.workers.dev/close",
      expect.any(Blob),
    )
    expect(win.clearInterval).toHaveBeenCalled()

    // Fire beforeunload again → heartbeatTimer is already null, so no
    // double-clear, but the close beacon is still sent.
    listeners.get("beforeunload")?.()
    expect(win.clearInterval).toHaveBeenCalledTimes(1)
    expect(beaconSpy).toHaveBeenCalledTimes(2)
  })

  it("clears a pre-existing heartbeat interval before re-registering", async () => {
    vi.useFakeTimers()
    const store = {
      get: vi.fn(async (k: string) => (k === "analytics_enabled" ? true : "uuid")),
      set: vi.fn(async () => undefined),
    }
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)

    const listeners = new Map<string, () => void>()
    const win = {
      setInterval: vi.fn(() => 999 as unknown as number),
      clearInterval: vi.fn(),
      addEventListener: vi.fn((event: string, cb: () => void) => listeners.set(event, cb)),
      navigator: { sendBeacon: vi.fn() },
    }
    vi.stubGlobal("window", win as unknown as Window & typeof globalThis)

    // First init registers an interval.
    await reimport().then((m) => m.initAnalytics())
    // Second init must clear the previous timer before registering a new one.
    await reimport().then((m) => m.initAnalytics())

    expect(win.clearInterval).toHaveBeenCalledWith(999)
    expect(win.setInterval).toHaveBeenCalledTimes(2)
  })
})

function installFakeTimerWindow(beaconSpy = vi.fn()) {
  const listeners = new Map<string, Set<() => void>>()
  const setIntervalSpy = vi.fn(
    (cb: () => void, ms?: number) => globalThis.setInterval(cb, ms) as unknown as number,
  )
  const clearIntervalSpy = vi.fn((id: number) => globalThis.clearInterval(id))
  const addEventListenerSpy = vi.fn((event: string, cb: () => void) => {
    const set = listeners.get(event) ?? new Set()
    set.add(cb)
    listeners.set(event, set)
  })
  const removeEventListenerSpy = vi.fn((event: string, cb: () => void) => {
    listeners.get(event)?.delete(cb)
  })
  const win = {
    setInterval: setIntervalSpy,
    clearInterval: clearIntervalSpy,
    addEventListener: addEventListenerSpy,
    removeEventListener: removeEventListenerSpy,
    navigator: { sendBeacon: beaconSpy },
  }
  vi.stubGlobal("window", win as unknown as Window & typeof globalThis)
  vi.stubGlobal("navigator", { sendBeacon: beaconSpy })
  return {
    listeners,
    beaconSpy,
    setIntervalSpy,
    clearIntervalSpy,
    addEventListenerSpy,
    removeEventListenerSpy,
    fireBeforeUnload() {
      for (const cb of [...(listeners.get("beforeunload") ?? [])]) cb()
    },
  }
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeMemoryStore(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial }
  return {
    data,
    get: vi.fn(async (k: string) => (k in data ? data[k] : null)),
    set: vi.fn(async (k: string, v: unknown) => {
      data[k] = v
    }),
    save: vi.fn(async () => undefined),
  }
}

describe("analytics opt-in, isolation & immediate teardown", () => {
  it("exports ANALYTICS_ENABLED_KEY and isolates it from antiAiTelemetryConsent", async () => {
    const store = makeMemoryStore({
      analytics_device_uuid: "u1",
      antiAiTelemetryConsent: true,
    })
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))

    const mod = await reimport()
    expect(mod.ANALYTICS_ENABLED_KEY).toBe("analytics_enabled")
    expect(await mod.isAnalyticsEnabled()).toBe(false)

    await mod.setAnalyticsEnabled(true)
    expect(store.set).toHaveBeenCalledWith("analytics_enabled", true)
    expect(store.save).toHaveBeenCalledTimes(1)
    expect(store.data.antiAiTelemetryConsent).toBe(true)
    expect(store.get).not.toHaveBeenCalledWith("antiAiTelemetryConsent")
    expect(store.set).not.toHaveBeenCalledWith("antiAiTelemetryConsent", expect.anything())
    expect(await mod.isAnalyticsEnabled()).toBe(true)

    // Even when antiAiTelemetryConsent stays false, explicit opt-in/opt-out works independently.
    store.data.antiAiTelemetryConsent = false
    await mod.setAnalyticsEnabled(false)
    expect(store.data.analytics_enabled).toBe(false)
    expect(store.data.antiAiTelemetryConsent).toBe(false)
    expect(await mod.isAnalyticsEnabled()).toBe(false)
  })

  it("isAnalyticsEnabled defaults to false when store fails", async () => {
    mocks.getStore.mockRejectedValue(new Error("store broken"))
    const mod = await reimport()
    await expect(mod.isAnalyticsEnabled()).resolves.toBe(false)
  })

  it("initAnalytics is a no-op when analytics_enabled is unset", async () => {
    vi.useFakeTimers()
    const store = makeMemoryStore({})
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)
    const { setIntervalSpy, addEventListenerSpy } = installFakeTimerWindow()

    const mod = await reimport()
    await mod.initAnalytics()

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(store.get).not.toHaveBeenCalledWith("analytics_device_uuid")
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(addEventListenerSpy).not.toHaveBeenCalled()
  })

  it("initAnalytics is a no-op when analytics_enabled is false", async () => {
    vi.useFakeTimers()
    const store = makeMemoryStore({ analytics_enabled: false })
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)
    const { setIntervalSpy, addEventListenerSpy } = installFakeTimerWindow()

    const mod = await reimport()
    await mod.initAnalytics()

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(store.get).not.toHaveBeenCalledWith("analytics_device_uuid")
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(addEventListenerSpy).not.toHaveBeenCalled()
  })

  it("stops heartbeat timer and removes beforeunload listener immediately on disable (fake timers)", async () => {
    vi.useFakeTimers()
    const store = makeMemoryStore({ analytics_device_uuid: "uuid-1", analytics_enabled: true })
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
    const {
      listeners,
      beaconSpy,
      clearIntervalSpy,
      removeEventListenerSpy,
      fireBeforeUnload,
    } = installFakeTimerWindow()

    const mod = await reimport()
    await mod.initAnalytics()

    expect(fetchSpy).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(listeners.get("beforeunload")?.size).toBe(1)

    // Disable without restarting the app: must immediately tear down timer & listener.
    await mod.setAnalyticsEnabled(false)
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    expect(removeEventListenerSpy).toHaveBeenCalledWith("beforeunload", expect.any(Function))
    expect(listeners.get("beforeunload")?.size ?? 0).toBe(0)

    // Advancing multiple intervals triggers zero additional heartbeats.
    const countAfterDisable = fetchSpy.mock.calls.length
    await vi.advanceTimersByTimeAsync(180_000)
    expect(fetchSpy).toHaveBeenCalledTimes(countAfterDisable)

    // Firing beforeunload sends zero beacons.
    fireBeforeUnload()
    expect(beaconSpy).not.toHaveBeenCalled()
  })

  it("stopAnalytics cancels in-flight initAnalytics and suppresses subsequent sends", async () => {
    vi.useFakeTimers()
    let resolveUuid: ((v: string | null) => void) | undefined
    const store = {
      get: vi.fn((k: string) => {
        if (k === "analytics_enabled") return Promise.resolve(true)
        return new Promise<string | null>((res) => {
          resolveUuid = res
        })
      }),
      set: vi.fn(async () => undefined),
    }
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
    const { setIntervalSpy, addEventListenerSpy } = installFakeTimerWindow()

    const mod = await reimport()
    const initPromise = mod.initAnalytics()
    await vi.waitFor(() => expect(resolveUuid).toBeDefined())

    mod.stopAnalytics()
    resolveUuid?.("late-uuid")
    await initPromise

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(addEventListenerSpy).not.toHaveBeenCalled()
  })

  it("is idempotent across repeated disable/enable cycles without duplicating timers or listeners", async () => {
    vi.useFakeTimers()
    const store = makeMemoryStore({ analytics_device_uuid: "uuid-idem", analytics_enabled: true })
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
    const {
      listeners,
      beaconSpy,
      setIntervalSpy,
      clearIntervalSpy,
      fireBeforeUnload,
    } = installFakeTimerWindow()

    const mod = await reimport()
    await mod.initAnalytics()
    await mod.setAnalyticsEnabled(true)
    await mod.setAnalyticsEnabled(true)

    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(listeners.get("beforeunload")?.size).toBe(1)

    await mod.setAnalyticsEnabled(false)
    await mod.setAnalyticsEnabled(false)
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    expect(listeners.get("beforeunload")?.size ?? 0).toBe(0)

    await mod.setAnalyticsEnabled(true)
    expect(setIntervalSpy).toHaveBeenCalledTimes(2)
    expect(listeners.get("beforeunload")?.size).toBe(1)

    const beforeAdvance = fetchSpy.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchSpy).toHaveBeenCalledTimes(beforeAdvance + 1)

    fireBeforeUnload()
    expect(beaconSpy).toHaveBeenCalledTimes(1)
  })

  it("ignores stale setAnalyticsEnabled(true) if disabled concurrently", async () => {
    vi.useFakeTimers()
    let resolveEnableSet: (() => void) | undefined
    const data: Record<string, unknown> = { analytics_device_uuid: "uuid-race" }
    const store = {
      get: vi.fn(async (k: string) => (k in data ? data[k] : null)),
      set: vi.fn((k: string, v: unknown) => {
        if (k === "analytics_enabled" && v === true) {
          return new Promise<void>((res) => {
            resolveEnableSet = () => {
              data[k] = v
              res()
            }
          })
        }
        data[k] = v
        return Promise.resolve()
      }),
    }
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
    const { setIntervalSpy } = installFakeTimerWindow()

    const mod = await reimport()
    const enablePromise = mod.setAnalyticsEnabled(true)
    await vi.waitFor(() => expect(resolveEnableSet).toBeDefined())
    const disablePromise = mod.setAnalyticsEnabled(false)
    resolveEnableSet?.()
    await Promise.all([enablePromise, disablePromise])

    expect(data.analytics_enabled).toBe(false)
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("serializes true -> false toggle with delayed getStore/set/save so persisted state stays false", async () => {
    vi.useFakeTimers()
    const storeData: Record<string, unknown> = {
      analytics_device_uuid: "uuid-serial-tf",
      analytics_enabled: false,
    }
    const stagedData: Record<string, unknown> = { ...storeData }
    const getStore1 = createDeferred<typeof slowStore>()
    const set1 = createDeferred<void>()
    const save1 = createDeferred<void>()
    let set1Started = false
    let save1Started = false

    const slowStore = {
      get: vi.fn(async (k: string) => (k in storeData ? storeData[k] : null)),
      set: vi.fn((k: string, v: unknown) => {
        set1Started = true
        return set1.promise.then(() => {
          stagedData[k] = v
        })
      }),
      save: vi.fn(() => {
        save1Started = true
        return save1.promise.then(() => {
          Object.assign(storeData, stagedData)
        })
      }),
    }
    const fastStore = {
      get: vi.fn(async (k: string) => (k in storeData ? storeData[k] : null)),
      set: vi.fn(async (k: string, v: unknown) => {
        await Promise.resolve()
        stagedData[k] = v
      }),
      save: vi.fn(async () => {
        await Promise.resolve()
        Object.assign(storeData, stagedData)
      }),
    }

    mocks.getStore
      .mockImplementationOnce(() => getStore1.promise)
      .mockImplementation(async () => {
        await Promise.resolve()
        return fastStore
      })
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
    const { listeners, setIntervalSpy } = installFakeTimerWindow()

    const mod = await reimport()
    const enableP = mod.setAnalyticsEnabled(true)
    await vi.waitFor(() => expect(mocks.getStore).toHaveBeenCalledTimes(1))

    // Trigger disable while the first getStore() is still suspended.
    const disableP = mod.setAnalyticsEnabled(false)
    expect(mocks.getStore).toHaveBeenCalledTimes(1)

    getStore1.resolve(slowStore)
    await vi.waitFor(() => expect(set1Started).toBe(true))
    expect(mocks.getStore).toHaveBeenCalledTimes(1)
    set1.resolve()
    await vi.waitFor(() => expect(save1Started).toBe(true))
    expect(mocks.getStore).toHaveBeenCalledTimes(1)
    save1.resolve()

    await Promise.all([enableP, disableP])

    expect(storeData.analytics_enabled).toBe(false)
    expect(await mod.isAnalyticsEnabled()).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(listeners.get("beforeunload")?.size ?? 0).toBe(0)
  })

  it("serializes false -> true toggle with delayed getStore/set/save so persisted & runtime state end enabled", async () => {
    vi.useFakeTimers()
    const storeData: Record<string, unknown> = {
      analytics_device_uuid: "uuid-serial-ft",
      analytics_enabled: true,
    }
    const stagedData: Record<string, unknown> = { ...storeData }
    const getStoreDisable = createDeferred<typeof slowDisableStore>()
    const setDisable = createDeferred<void>()
    const saveDisable = createDeferred<void>()
    let setDisableStarted = false
    let saveDisableStarted = false

    const baseStore = {
      get: vi.fn(async (k: string) => (k in storeData ? storeData[k] : null)),
      set: vi.fn(async (k: string, v: unknown) => {
        await Promise.resolve()
        stagedData[k] = v
      }),
      save: vi.fn(async () => {
        await Promise.resolve()
        Object.assign(storeData, stagedData)
      }),
    }
    const slowDisableStore = {
      get: baseStore.get,
      set: vi.fn((k: string, v: unknown) => {
        setDisableStarted = true
        return setDisable.promise.then(() => {
          stagedData[k] = v
        })
      }),
      save: vi.fn(() => {
        saveDisableStarted = true
        return saveDisable.promise.then(() => {
          Object.assign(storeData, stagedData)
        })
      }),
    }

    mocks.getStore
      .mockResolvedValueOnce(baseStore) // initAnalytics -> isAnalyticsEnabled
      .mockResolvedValueOnce(baseStore) // initAnalytics -> getDeviceUUID
      .mockImplementationOnce(() => getStoreDisable.promise) // setAnalyticsEnabled(false)
      .mockImplementation(async () => {
        await Promise.resolve()
        return baseStore
      })
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
    const { listeners, setIntervalSpy, clearIntervalSpy } = installFakeTimerWindow()

    const mod = await reimport()
    await mod.initAnalytics()
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(listeners.get("beforeunload")?.size).toBe(1)

    const disableP = mod.setAnalyticsEnabled(false)
    // Disable stops runtime handles immediately while persistence is still queued.
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    expect(listeners.get("beforeunload")?.size ?? 0).toBe(0)

    const enableP = mod.setAnalyticsEnabled(true)
    await vi.waitFor(() => expect(mocks.getStore).toHaveBeenCalledTimes(3))

    getStoreDisable.resolve(slowDisableStore)
    await vi.waitFor(() => expect(setDisableStarted).toBe(true))
    setDisable.resolve()
    await vi.waitFor(() => expect(saveDisableStarted).toBe(true))
    saveDisable.resolve()

    await Promise.all([disableP, enableP])

    expect(storeData.analytics_enabled).toBe(true)
    expect(await mod.isAnalyticsEnabled()).toBe(true)
    expect(setIntervalSpy).toHaveBeenCalledTimes(2)
    expect(listeners.get("beforeunload")?.size).toBe(1)

    const beforeAdvance = fetchSpy.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchSpy).toHaveBeenCalledTimes(beforeAdvance + 1)
  })

  it("propagates persistence errors to caller without breaking subsequent setOpChain calls", async () => {
    vi.useFakeTimers()
    const storeData: Record<string, unknown> = {
      analytics_device_uuid: "uuid-recover",
      analytics_enabled: true,
    }
    const stagedData: Record<string, unknown> = { ...storeData }
    const saveError = new Error("disk full")
    const failSave = createDeferred<void>()
    let failSaveStarted = false

    const store = {
      get: vi.fn(async (k: string) => (k in storeData ? storeData[k] : null)),
      set: vi.fn(async (k: string, v: unknown) => {
        await Promise.resolve()
        stagedData[k] = v
      }),
      save: vi
        .fn<() => Promise<void>>()
        .mockImplementationOnce(() => {
          failSaveStarted = true
          return failSave.promise
        })
        .mockImplementation(async () => {
          await Promise.resolve()
          Object.assign(storeData, stagedData)
        }),
    }
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
    const { listeners, setIntervalSpy } = installFakeTimerWindow()

    const mod = await reimport()
    const failedDisable = mod.setAnalyticsEnabled(false)
    await vi.waitFor(() => expect(failSaveStarted).toBe(true))
    const queuedEnable = mod.setAnalyticsEnabled(true)

    failSave.reject(saveError)
    await expect(failedDisable).rejects.toThrow("disk full")
    await expect(queuedEnable).resolves.toBeUndefined()

    expect(storeData.analytics_enabled).toBe(true)
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(listeners.get("beforeunload")?.size).toBe(1)

    // Subsequent sequential toggle also succeeds on the recovered chain.
    await expect(mod.setAnalyticsEnabled(false)).resolves.toBeUndefined()
    expect(storeData.analytics_enabled).toBe(false)
    expect(listeners.get("beforeunload")?.size ?? 0).toBe(0)
  })

  it("aborts stale initAnalytics after pending /open resolves following stopAnalytics + re-enable", async () => {
    vi.useFakeTimers()
    const store = makeMemoryStore({ analytics_device_uuid: "uuid-reopen", analytics_enabled: true })
    mocks.getStore.mockResolvedValue(store)
    mocks.isTauri.mockReturnValue(false)

    const firstOpen = createDeferred<Response>()
    fetchSpy
      .mockImplementationOnce(() => firstOpen.promise)
      .mockImplementation(async () => new Response(null, { status: 200 }))

    const { listeners, setIntervalSpy } = installFakeTimerWindow()

    const mod = await reimport()
    const firstInit = mod.initAnalytics()
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))

    mod.stopAnalytics()
    await mod.setAnalyticsEnabled(true)

    // Release the stale /open request from the first initAnalytics run.
    firstOpen.resolve(new Response(null, { status: 200 }))
    await firstInit
    await Promise.resolve()

    const openCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).endsWith("/open"))
    const heartbeatCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).endsWith("/heartbeat"))
    expect(openCalls).toHaveLength(2)
    expect(heartbeatCalls).toHaveLength(1)
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(listeners.get("beforeunload")?.size).toBe(1)

    await vi.advanceTimersByTimeAsync(60_000)
    const heartbeatsAfterTick = fetchSpy.mock.calls.filter((c) =>
      String(c[0]).endsWith("/heartbeat"),
    )
    expect(heartbeatsAfterTick).toHaveLength(2)
  })

  it("ignores stale Tauri dynamic import and stale timer/beforeunload callbacks after epoch advance", async () => {
    vi.useFakeTimers()
    const store = makeMemoryStore({ analytics_device_uuid: "uuid-tauri-race", analytics_enabled: true })
    mocks.getStore.mockResolvedValue(store)

    const importGate = createDeferred<void>()
    let importStarted = false
    vi.resetModules()
    mocks.getTauriPluginFetch.mockImplementationOnce(async () => {
      importStarted = true
      await importGate.promise
      return mocks.tauriFetch
    })

    mocks.isTauri.mockReturnValueOnce(true).mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))

    const listeners = new Map<string, () => void>()
    const beaconSpy = vi.fn()
    const win = {
      setInterval: vi.fn<(cb: () => void, ms: number) => number>(() => 777),
      clearInterval: vi.fn(),
      addEventListener: vi.fn((event: string, cb: () => void) => {
        listeners.set(event, cb)
      }),
      removeEventListener: vi.fn(),
      navigator: { sendBeacon: beaconSpy },
    }
    vi.stubGlobal("window", win as unknown as Window & typeof globalThis)
    vi.stubGlobal("navigator", { sendBeacon: beaconSpy })

    try {
      const mod = await reimport()
      const staleTauriInit = mod.initAnalytics()
      await vi.waitFor(() => expect(importStarted).toBe(true))

      // Stop and re-enable via non-Tauri fetch while Tauri dynamic import is still pending.
      mod.stopAnalytics()
      await mod.setAnalyticsEnabled(true)

      importGate.resolve()
      await staleTauriInit

      expect(mocks.tauriFetch).not.toHaveBeenCalled()

      // Capture callbacks from the active epoch, then advance epoch and verify stale callbacks no-op.
      const capturedIntervalCb = win.setInterval.mock.calls[0][0] as () => void
      const capturedUnloadCb = listeners.get("beforeunload")!
      mod.stopAnalytics()
      await mod.setAnalyticsEnabled(true)

      const heartbeatsBeforeStaleCb = fetchSpy.mock.calls.filter((c) =>
        String(c[0]).endsWith("/heartbeat"),
      ).length
      capturedIntervalCb()
      capturedUnloadCb()
      await Promise.resolve()

      const heartbeatsAfterStaleCb = fetchSpy.mock.calls.filter((c) =>
        String(c[0]).endsWith("/heartbeat"),
      ).length
      expect(heartbeatsAfterStaleCb).toBe(heartbeatsBeforeStaleCb)
      expect(beaconSpy).not.toHaveBeenCalled()
    } finally {
      mocks.getTauriPluginFetch.mockResolvedValue(mocks.tauriFetch)
    }
  })

  it("resolveAnalyticsBaseUrl normalizes configured URLs and falls back to default", async () => {
    const mod = await reimport()
    expect(mod.resolveAnalyticsBaseUrl(" https://metrics.example.com/// ")).toBe(
      "https://metrics.example.com",
    )
    expect(mod.resolveAnalyticsBaseUrl("   ")).toBe(
      "https://niko-buddy-analytics.niko-buddy.workers.dev",
    )
  })

  it("W11 A-05: beforeunload sendBeacon validates target URL with assertSafeUrl and blocks unsafe origins", async () => {
    for (const unsafeBase of ["http://evil.example.com", "https://169.254.169.254"]) {
      vi.stubEnv("VITE_ANALYTICS_URL", unsafeBase)
      try {
        const store = makeMemoryStore({ analytics_device_uuid: "uuid-unsafe", analytics_enabled: true })
        mocks.getStore.mockResolvedValue(store)
        mocks.isTauri.mockReturnValue(false)
        fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
        const { beaconSpy, fireBeforeUnload } = installFakeTimerWindow()

        const mod = await reimport()
        await mod.initAnalytics()
        fireBeforeUnload()
        expect(beaconSpy).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllEnvs()
      }
    }
  })
})
