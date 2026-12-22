import { isTauri } from "@/lib/platform"
import type { Update } from "@tauri-apps/plugin-updater"
import { toErrorMessage } from "@/lib/utils"
import { requestConfirm } from "@/lib/confirm-dialog"
import { toast } from "@/lib/toast"
import i18n from "@/i18n"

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
}

export interface AppUpdateStatusEvent {
  phase: "downloading" | "downloaded" | "installing" | "installed" | "error"
  version: string
  detail?: string
}

export interface AppUpdateFlowOptions {
  mode?: "interactive" | "silent"
  onStatus?: (event: AppUpdateStatusEvent) => void
  onProgress?: Parameters<Update["download"]>[0]
}

export interface AppUpdateFlowResult {
  status: "no_update" | "update_available" | "declined" | "downloaded" | "installed"
  prompted: boolean
  version?: string
}

let updateCheckStarted = false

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

  if (mode === "silent") {
    return { status: "update_available", prompted: false, version: update.version }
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
    const msg = toErrorMessage(error)
    // 仅匹配明确的宿主/安装器退出语义，避免将普通网络/IO 的 "closed" 或 "disconnected" 误判为安装成功
    const lowerMsg = msg.toLowerCase()
    const normalExitPatterns = [
      "process exited with code 0",
      "process exited",
      "ipc channel closed",
      "application is exiting",
      "restarting for update",
    ]
    const isNormalExit = normalExitPatterns.some((kw) => lowerMsg.includes(kw))
    if (isNormalExit) {
      options.onStatus?.({ phase: "installed", version: update.version })
      return { status: "installed", prompted: true, version: update.version }
    }
    options.onStatus?.({ phase: "error", version: update.version, detail: msg })
    console.error("安装更新失败：", error)
    try {
      await bindings.message(
        i18n.t("updater.installFailedMessage", { error: msg }),
        {
          title: i18n.t("updater.installFailedTitle"),
          kind: "error",
          okLabel: i18n.t("updater.gotIt"),
        },
      )
    } catch {
      console.error("显示安装失败对话框也失败了：", error)
    }
    return { status: "downloaded", prompted: true, version: update.version }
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

export async function checkForAppUpdate(options: AppUpdateFlowOptions = {}) {
  if (!isTauri() || updateCheckStarted) return

  updateCheckStarted = true
  try {
    const { check } = await import("@tauri-apps/plugin-updater")
    await runAppUpdateFlow({
      isTauri: true,
      check,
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
  } catch (error) {
    console.warn("检查应用更新失败：", error)
  } finally {
    updateCheckStarted = false
  }
}
