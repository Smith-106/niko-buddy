// SPDX-License-Identifier: GPL-3.0-only
// updater-store 状态机全口径单测：setAvailableUpdate / dismissCurrentUpdate / clearUpdate。

import { beforeEach, describe, expect, it } from "vitest"
import { useUpdaterStore } from "./updater-store"

beforeEach(() => {
  useUpdaterStore.getState().clearUpdate()
})

describe("useUpdaterStore", () => {
  it("初始化为空闲状态", () => {
    const state = useUpdaterStore.getState()
    expect(state.availableVersion).toBeNull()
    expect(state.releaseNotes).toBeNull()
    expect(state.isPortable).toBe(false)
    expect(state.dismissedVersion).toBeNull()
    expect(state.status).toBe("idle")
  })

  it("setAvailableUpdate 写入普通安装版可用更新并规范化空白", () => {
    useUpdaterStore.getState().setAvailableUpdate({
      version: " 2.52.0 ",
      releaseNotes: "  修复客户端更新提示条  ",
      isPortable: false,
    })

    const state = useUpdaterStore.getState()
    expect(state.availableVersion).toBe("2.52.0")
    expect(state.releaseNotes).toBe("修复客户端更新提示条")
    expect(state.isPortable).toBe(false)
    expect(state.dismissedVersion).toBeNull()
    expect(state.status).toBe("available")
  })

  it("setAvailableUpdate 写入便携版更新时进入 portable_redirect 状态", () => {
    useUpdaterStore.getState().setAvailableUpdate({
      version: "2.52.0",
      releaseNotes: "   ",
      isPortable: true,
    })

    const state = useUpdaterStore.getState()
    expect(state.availableVersion).toBe("2.52.0")
    expect(state.releaseNotes).toBeNull()
    expect(state.isPortable).toBe(true)
    expect(state.status).toBe("portable_redirect")
  })

  it("setAvailableUpdate 忽略空版本号", () => {
    useUpdaterStore.getState().setAvailableUpdate({
      version: "   ",
      releaseNotes: "ignored",
    })

    expect(useUpdaterStore.getState().status).toBe("idle")
    expect(useUpdaterStore.getState().availableVersion).toBeNull()
  })

  it("dismissCurrentUpdate 忽略当前版本且重复写入同一版本保持 dismissed", () => {
    useUpdaterStore.getState().dismissCurrentUpdate()
    expect(useUpdaterStore.getState().status).toBe("idle")

    useUpdaterStore.getState().setAvailableUpdate({
      version: "2.52.0",
      releaseNotes: "notes",
    })
    useUpdaterStore.getState().dismissCurrentUpdate()
    expect(useUpdaterStore.getState().dismissedVersion).toBe("2.52.0")
    expect(useUpdaterStore.getState().status).toBe("dismissed")

    // 同版本再次上报不重复打扰
    useUpdaterStore.getState().setAvailableUpdate({
      version: "2.52.0",
      releaseNotes: "updated notes",
      isPortable: true,
    })
    expect(useUpdaterStore.getState().status).toBe("dismissed")
    expect(useUpdaterStore.getState().dismissedVersion).toBe("2.52.0")
    expect(useUpdaterStore.getState().releaseNotes).toBe("updated notes")
    expect(useUpdaterStore.getState().isPortable).toBe(true)

    // 发现更新的版本号后重新激活提醒
    useUpdaterStore.getState().setAvailableUpdate({
      version: "2.53.0",
      releaseNotes: "new release",
      isPortable: false,
    })
    expect(useUpdaterStore.getState().status).toBe("available")
    expect(useUpdaterStore.getState().availableVersion).toBe("2.53.0")
    expect(useUpdaterStore.getState().dismissedVersion).toBeNull()
  })

  it("clearUpdate 重置全部状态", () => {
    useUpdaterStore.getState().setAvailableUpdate({
      version: "2.52.0",
      releaseNotes: "notes",
      isPortable: true,
    })
    useUpdaterStore.getState().dismissCurrentUpdate()
    useUpdaterStore.getState().clearUpdate()

    const state = useUpdaterStore.getState()
    expect(state.availableVersion).toBeNull()
    expect(state.releaseNotes).toBeNull()
    expect(state.isPortable).toBe(false)
    expect(state.dismissedVersion).toBeNull()
    expect(state.status).toBe("idle")
  })
})
