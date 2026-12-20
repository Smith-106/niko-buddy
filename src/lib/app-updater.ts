import { isTauri } from "@/lib/platform"
import type { Update } from "@tauri-apps/plugin-updater"
import { toErrorMessage } from "@/lib/utils"

/** 对话框选项（@tauri-apps/plugin-dialog 的选项接口未导出，按实际使用面建模）。 */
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
  message: (message: string, options?: string | UpdaterDialogOptions) => Promise<unknown>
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

  const notes = update.body?.trim() ? `\n\n更新说明：\n${update.body.trim()}` : ""
  const confirmed = await bindings.confirm(
    `检测到新版本 ${update.version}。是否立即下载并安装？${notes}`,
    {
      title: "发现新版本",
      kind: "info",
      okLabel: "立即更新",
      cancelLabel: "稍后再说",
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
      `下载更新失败：${errMsg}\n\n请稍后重试或前往 GitHub 手动下载安装包。`,
      {
        title: "下载失败",
        kind: "error",
        okLabel: "知道了",
      },
    )
    return { status: "declined", prompted: true, version: update.version }
  }

  // 下载完成后，提示用户即将退出并安装
  const installConfirmed = await bindings.confirm(
    "更新已下载完成。点击「立即安装」将关闭软件并开始安装，请确保已保存编辑内容。",
    {
      title: "准备安装",
      kind: "info",
      okLabel: "立即安装",
      cancelLabel: "稍后安装",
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
        `安装更新失败：${msg}\n\n请稍后重试或前往 GitHub 手动下载安装包。`,
        {
          title: "安装失败",
          kind: "error",
          okLabel: "知道了",
        },
      )
    } catch {
      console.error("显示安装失败对话框也失败了：", error)
    }
    return { status: "downloaded", prompted: true, version: update.version }
  }
}

export async function checkForAppUpdate(options: AppUpdateFlowOptions = {}) {
  if (!isTauri() || updateCheckStarted) return

  updateCheckStarted = true
  try {
    const [{ check }, { confirm, message }] = await Promise.all([
      import("@tauri-apps/plugin-updater"),
      import("@tauri-apps/plugin-dialog"),
    ])
    await runAppUpdateFlow({
      isTauri: true,
      check,
      confirm,
      message,
    }, options)
  } catch (error) {
    console.warn("检查应用更新失败：", error)
  } finally {
    updateCheckStarted = false
  }
}
