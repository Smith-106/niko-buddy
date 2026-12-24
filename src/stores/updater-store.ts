// SPDX-License-Identifier: GPL-3.0-only
// 客户端应用更新可用态轻量 Zustand Store（承载冷启动静默检查与手动检查结果）。

import { create } from "zustand"

/** 更新提示条状态枚举。 */
export type UpdaterStatus = "idle" | "available" | "portable_redirect" | "dismissed"

/** 写入可用更新时的载荷。 */
export interface AvailableUpdatePayload {
  version: string
  releaseNotes?: string | null
  isPortable?: boolean
}

/** 更新状态 Store 契约。 */
export interface UpdaterStoreState {
  availableVersion: string | null
  releaseNotes: string | null
  isPortable: boolean
  dismissedVersion: string | null
  status: UpdaterStatus
  setAvailableUpdate: (update: AvailableUpdatePayload) => void
  dismissCurrentUpdate: () => void
  clearUpdate: () => void
}

/**
 * 轻量更新可用态 Store：连接冷启动静默检查、自定义更新事件与顶部非侵入式提示条。
 */
export const useUpdaterStore = create<UpdaterStoreState>((set) => ({
  availableVersion: null,
  releaseNotes: null,
  isPortable: false,
  dismissedVersion: null,
  status: "idle",
  setAvailableUpdate: ({ version, releaseNotes = null, isPortable = false }) =>
    set((state) => {
      const normalizedVersion = version.trim()
      if (!normalizedVersion) return state
      const normalizedNotes = releaseNotes?.trim() ? releaseNotes.trim() : null
      const portable = Boolean(isPortable)
      if (state.dismissedVersion === normalizedVersion) {
        return {
          availableVersion: normalizedVersion,
          releaseNotes: normalizedNotes,
          isPortable: portable,
          dismissedVersion: state.dismissedVersion,
          status: "dismissed",
        }
      }
      return {
        availableVersion: normalizedVersion,
        releaseNotes: normalizedNotes,
        isPortable: portable,
        dismissedVersion: null,
        status: portable ? "portable_redirect" : "available",
      }
    }),
  dismissCurrentUpdate: () =>
    set((state) => {
      if (!state.availableVersion) return state
      return {
        dismissedVersion: state.availableVersion,
        status: "dismissed",
      }
    }),
  clearUpdate: () =>
    set({
      availableVersion: null,
      releaseNotes: null,
      isPortable: false,
      dismissedVersion: null,
      status: "idle",
    }),
}))
