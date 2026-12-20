import { logger, toErrorMessage } from "@/lib/utils"

let monacoLoadPromise: Promise<void> | null = null

/**
 * 配置 Monaco 在 Tauri webview 下纯离线本地加载（P1-3 CSP 零外联加固）。
 *
 * - 通过动态导入本地打包的 `monaco-editor` 注入 `@monaco-editor/react` loader，
 *   彻底移除对外部 `cdn.jsdelivr.net` 的网络依赖，与严格 `connect-src 'self' ipc: ...` CSP 完全兼容。
 * - 兜底设置本地 `blob:` Worker 适配器，避免外链脚本请求。
 */
export function configureMonaco(): void {
  const globalScope = self as unknown as {
    MonacoEnvironment?: {
      getWorkerUrl?: (moduleId?: string, label?: string) => string
      getWorker?: (moduleId?: string, label?: string) => Worker
    }
  }
  if (!globalScope.MonacoEnvironment) {
    globalScope.MonacoEnvironment = {
      getWorkerUrl: () => {
        if (typeof Blob !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
          const blob = new Blob(["self.onmessage = function() {};"], {
            type: "application/javascript",
          })
          return URL.createObjectURL(blob)
        }
        return "data:application/javascript,self.onmessage=function(){};"
      },
    }
  }

  if (!monacoLoadPromise) {
    monacoLoadPromise = Promise.all([
      import("@monaco-editor/react"),
      import("monaco-editor/esm/vs/editor/editor.api"),
    ])
      .then(([{ loader }, monaco]) => {
        loader.config({ monaco })
      })
      .catch((err: unknown) => {
        logger.warn("monaco-loader", "failed to load local monaco-editor api", {
          error: toErrorMessage(err),
        })
        monacoLoadPromise = null
      })
  }
}
