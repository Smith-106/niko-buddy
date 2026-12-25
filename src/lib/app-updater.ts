import { isTauri } from "@/lib/platform"
import type { Update } from "@tauri-apps/plugin-updater"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { getRustAirGapMode } from "@/lib/tauri-fetch"
import { isLocalAirGapEnabled } from "@/lib/privacy-consent"
import { openExternalUrl } from "@/lib/open-external-url"
import { logger, toErrorMessage } from "@/lib/utils"
import { requestConfirm } from "@/lib/confirm-dialog"
import { toast } from "@/lib/toast"
import i18n from "@/i18n"

/** GitHub Releases 下载页地址（便携版更新引导统一入口）。 */
export const GITHUB_RELEASES_URL = "https://github.com/Smith-106/niko-buddy/releases"

/** 发现可用新版本时在 window 上派发的 CustomEvent 名称。 */
export const UPDATE_AVAILABLE_EVENT = "niko:update-available"

/** `niko:update-available` 自定义事件载荷。 */
export interface UpdateAvailableEventDetail {
  version: string
  releaseNotes: string | null
  isPortable: boolean
  status: "update_available" | "portable_redirect"
}

/** 更新流程弹窗与通知选项（映射到应用主题化确认框与 Toast）。 */
export interface UpdaterDialogOptions {
  title?: string
  kind?: "info" | "warning" | "error"
  okLabel?: string
  cancelLabel?: string
}

type UpdaterBindings = {
  isTauri: boolean
  check: () => Promise<Update | null>
  confirm: (message: string, options?: string | UpdaterDialogOptions) => Promise<boolean>
  message: (message: string, options?: string | UpdaterDialogOptions) => Promise<unknown> | void
  isPortable?: () => Promise<boolean>
  openExternalUrl?: (url: string) => Promise<void>
}

export interface AppUpdateStatusEvent {
  phase: "downloading" | "downloaded" | "installing" | "installed" | "error"
  version: string
  detail?: string
}

export interface AppUpdateFlowOptions {
  mode?: "interactive" | "silent"
  offlineMode?: boolean
  isPortable?: () => Promise<boolean>
  onResult?: (result: AppUpdateFlowResult) => void
  onStatus?: (event: AppUpdateStatusEvent) => void
  onProgress?: Parameters<Update["download"]>[0]
}

export interface AppUpdateFlowResult {
  status:
    | "no_update"
    | "update_available"
    | "portable_redirect"
    | "declined"
    | "downloaded"
    | "installed"
  prompted: boolean
  version?: string
  releaseNotes?: string
}

const NORMAL_UPDATER_EXIT_PATTERNS = [
  "process exited with code 0",
  "process exited",
  "ipc channel closed",
  "application is exiting",
  "restarting for update",
] as const

/**
 * 仅匹配明确的宿主/安装器正常退出语义，避免将普通网络/IO 的 "closed" 或 "disconnected"
 * 误判为安装成功（供 app-updater 与 changelog-section 共用）。
 */
export function isNormalUpdaterExit(errMsg: string): boolean {
  const lowerMsg = errMsg.toLowerCase()
  return NORMAL_UPDATER_EXIT_PATTERNS.some((kw) => lowerMsg.includes(kw))
}

/**
 * 探测当前桌面端是否为便携版分发形态。
 * 非 Tauri 环境直接返回 false；IPC 失败时记录警告并安全降级为 false。
 */
export async function isPortableRuntime(): Promise<boolean> {
  if (!isTauri()) return false
  try {
    const info = await invokeTyped("get_app_runtime_info")
    return info?.is_portable === true || info?.distribution_mode === "portable"
  } catch (error) {
    logger.warn("app-updater", "get_app_runtime_info failed, defaulting to installed mode", {
      error: toErrorMessage(error),
    })
    return false
  }
}

let updateCheckStarted = false

async function resolvePortableFlag(
  bindings: UpdaterBindings,
  options: AppUpdateFlowOptions,
): Promise<boolean> {
  const detector = options.isPortable ?? bindings.isPortable
  if (!detector) return false
  try {
    return Boolean(await detector())
  } catch (error) {
    logger.warn("app-updater", "portable runtime check failed, defaulting to installed mode", {
      error: toErrorMessage(error),
    })
    return false
  }
}

async function handlePortableRedirect(
  bindings: UpdaterBindings,
  update: Update,
  mode: "interactive" | "silent",
): Promise<AppUpdateFlowResult> {
  if (mode === "silent") {
    return {
      status: "portable_redirect",
      prompted: false,
      version: update.version,
      releaseNotes: update.body,
    }
  }
  const trimmedBody = update.body?.trim()
  const notes = trimmedBody
    ? `\n\n${i18n.t("updater.releaseNotesHeader")}\n${trimmedBody}`
    : ""
  const openReleases = await bindings.confirm(
    `${i18n.t("updater.portableRedirectMessage", {
      version: update.version,
      url: GITHUB_RELEASES_URL,
      defaultValue: `检测到新版本 v${update.version}。当前为便携版，不支持应用内覆盖更新，请前往 GitHub Releases 手动下载最新便携包：${GITHUB_RELEASES_URL}`,
    })}${notes}`,
    {
      title: i18n.t("updater.portableRedirectTitle", {
        defaultValue: "发现新版本（便携版）",
      }),
      kind: "info",
      okLabel: i18n.t("updater.downloadPortable", {
        defaultValue: "下载便携包",
      }),
      cancelLabel: i18n.t("updater.later"),
    },
  )
  if (openReleases) {
    try {
      const openUrl = bindings.openExternalUrl ?? openExternalUrl
      await openUrl(GITHUB_RELEASES_URL)
    } catch (error) {
      logger.warn("app-updater", "failed to open portable releases URL", {
        error: toErrorMessage(error),
      })
    }
  }
  return {
    status: "portable_redirect",
    prompted: true,
    version: update.version,
    releaseNotes: update.body,
  }
}

async function reportInstallFailure(
  bindings: UpdaterBindings,
  options: AppUpdateFlowOptions,
  version: string,
  error: unknown,
): Promise<AppUpdateFlowResult> {
  const msg = toErrorMessage(error)
  if (isNormalUpdaterExit(msg)) {
    options.onStatus?.({ phase: "installed", version })
    return { status: "installed", prompted: true, version }
  }
  options.onStatus?.({ phase: "error", version, detail: msg })
  logger.error("app-updater", "install update failed", { error: msg })
  try {
    await bindings.message(
      i18n.t("updater.installFailedMessage", { error: msg }),
      {
        title: i18n.t("updater.installFailedTitle"),
        kind: "error",
        okLabel: i18n.t("updater.gotIt"),
      },
    )
  } catch (dialogError) {
    logger.error("app-updater", "failed to display install failure dialog", {
      error: toErrorMessage(dialogError),
    })
  }
  return { status: "downloaded", prompted: true, version }
}

export async function runAppUpdateFlow(
  bindings: UpdaterBindings,
  options: AppUpdateFlowOptions = {},
): Promise<AppUpdateFlowResult> {
  if (!bindings.isTauri) {
    return { status: "no_update", prompted: false }
  }

  const mode = options.mode ?? "interactive"

  const update = await bindings.check()
  if (!update) {
    return { status: "no_update", prompted: false }
  }

  const portable = await resolvePortableFlag(bindings, options)
  if (portable) {
    return handlePortableRedirect(bindings, update, mode)
  }

  if (mode === "silent") {
    return {
      status: "update_available",
      prompted: false,
      version: update.version,
      ...(update.body !== undefined ? { releaseNotes: update.body } : {}),
    }
  }

  const trimmedBody = update.body?.trim()
  const notes = trimmedBody
    ? `\n\n${i18n.t("updater.releaseNotesHeader")}\n${trimmedBody}`
    : ""
  const confirmed = await bindings.confirm(
    `${i18n.t("updater.availableMessage", { version: update.version })}${notes}`,
    {
      title: i18n.t("updater.availableTitle"),
      kind: "info",
      okLabel: i18n.t("updater.updateNow"),
      cancelLabel: i18n.t("updater.later"),
    },
  )
  if (!confirmed) {
    return { status: "declined", prompted: true, version: update.version }
  }

  // 先下载更新包（非阻塞通知状态回调，不再在 download() 前弹出阻塞式模态确认框）
  try {
    options.onStatus?.({ phase: "downloading", version: update.version })
    await update.download(options.onProgress)
    options.onStatus?.({ phase: "downloaded", version: update.version })
  } catch (error) {
    const errMsg = toErrorMessage(error)
    options.onStatus?.({ phase: "error", version: update.version, detail: errMsg })
    await bindings.message(
      i18n.t("updater.downloadFailedMessage", { error: errMsg }),
      {
        title: i18n.t("updater.downloadFailedTitle"),
        kind: "error",
        okLabel: i18n.t("updater.gotIt"),
      },
    )
    return { status: "declined", prompted: true, version: update.version }
  }

  // 下载完成后，提示用户即将退出并安装
  const installConfirmed = await bindings.confirm(
    i18n.t("updater.readyToInstallMessage"),
    {
      title: i18n.t("updater.readyToInstallTitle"),
      kind: "info",
      okLabel: i18n.t("updater.installNow"),
      cancelLabel: i18n.t("updater.installLater"),
    },
  )
  if (!installConfirmed) {
    return { status: "downloaded", prompted: true, version: update.version }
  }

  // 调用安装，软件会在安装前自动退出
  try {
    options.onStatus?.({ phase: "installing", version: update.version })
    await update.install()
    options.onStatus?.({ phase: "installed", version: update.version })
    return { status: "installed", prompted: true, version: update.version }
  } catch (error) {
    return reportInstallFailure(bindings, options, update.version, error)
  }
}

function showThemedUpdaterMessage(
  text: string,
  dialogOpts?: string | UpdaterDialogOptions,
): void {
  const opts = typeof dialogOpts === "string" ? { title: dialogOpts } : dialogOpts
  const fullText = opts?.title ? `${opts.title}\n${text}` : text
  if (opts?.kind === "error") {
    toast.error(fullText)
  } else if (opts?.kind === "warning") {
    toast.warning(fullText)
  } else {
    toast.info(fullText)
  }
}

function dispatchUpdateAvailableEvent(detail: UpdateAvailableEventDetail): void {
  if (typeof window === "undefined" || typeof CustomEvent !== "function") return
  try {
    window.dispatchEvent(new CustomEvent<UpdateAvailableEventDetail>(UPDATE_AVAILABLE_EVENT, { detail }))
  } catch (error) {
    logger.warn("app-updater", "failed to dispatch update-available event", {
      error: toErrorMessage(error),
    })
  }
}

/**
 * 校验应用更新器网络外联是否被离线 / 物理断网（Air-Gap）模式阻断。
 * 供后台静默检查（`checkForAppUpdate`）与设置页手动检查/下载（`ChangelogSection`）统一复用。
 */
export async function assertUpdaterNetworkAllowed(offlineMode?: boolean): Promise<void> {
  if (offlineMode || isLocalAirGapEnabled() || (await getRustAirGapMode())) {
    throw new Error(
      i18n.t("updater.airGapBlocked", {
        defaultValue: "离线 / 物理断网（Air-Gap）模式已启用，已阻止联网检查或下载应用更新。",
      }),
    )
  }
}

export async function checkForAppUpdate(
  options: AppUpdateFlowOptions = {},
): Promise<AppUpdateFlowResult | null> {
  if (!isTauri() || updateCheckStarted) return null

  updateCheckStarted = true
  try {
    // SEC-P0-1：离线/Rust 物理断网（Air-Gap）生效期间禁止发起任何应用更新检查外联。
    if (options.offlineMode || isLocalAirGapEnabled() || (await getRustAirGapMode())) {
      logger.info("app-updater", "skipping app update check while offline/air-gap mode is active")
      return null
    }
    const { check } = await import("@tauri-apps/plugin-updater")
    const result = await runAppUpdateFlow({
      isTauri: true,
      check,
      isPortable: options.isPortable ?? isPortableRuntime,
      openExternalUrl,
      confirm: (text, dialogOpts) => {
        const opts = typeof dialogOpts === "string" ? { title: dialogOpts } : dialogOpts
        return requestConfirm({
          title: opts?.title,
          message: text,
          confirmLabel: opts?.okLabel,
          cancelLabel: opts?.cancelLabel,
          variant: opts?.kind === "error" ? "destructive" : "default",
        })
      },
      message: showThemedUpdaterMessage,
    }, options)

    options.onResult?.(result)
    if (
      (result.status === "update_available" || result.status === "portable_redirect") &&
      result.version
    ) {
      dispatchUpdateAvailableEvent({
        version: result.version,
        releaseNotes: result.releaseNotes?.trim() ? result.releaseNotes.trim() : null,
        isPortable: result.status === "portable_redirect",
        status: result.status,
      })
    }
    return result
  } catch (error) {
    logger.warn("app-updater", "checkForAppUpdate failed", {
      error: toErrorMessage(error),
    })
    return null
  } finally {
    updateCheckStarted = false
  }
}
