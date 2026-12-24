import { Component, type ReactNode } from "react"
import i18n from "@/i18n"
import { logger } from "@/lib/utils"

interface Props {
  children: ReactNode
  fallback?: ReactNode
  /** 当处于错误态且 resetKeys 浅比较变化时自动复位错误边界，正常切换不卸载子树。 */
  resetKeys?: readonly unknown[]
  /** 子树渲染异常回调（如通知 fail-closed 宿主已崩溃）。 */
  onError?: (error: Error, info: React.ErrorInfo) => void
}

function areResetKeysEqual(
  prev?: readonly unknown[],
  next?: readonly unknown[],
): boolean {
  if (prev === next) return true
  if (!prev || !next || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false
  }
  return true
}

interface State {
  hasError: boolean
  error: Error | null
  copied: boolean
  copyFailed: boolean
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props)
    this.state = { hasError: false, error: null, copied: false, copyFailed: false }
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error, copied: false, copyFailed: false }
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo) {
    logger.error("ErrorBoundary", error.message || "Uncaught React render error", {
      name: error.name,
      stack: error.stack,
      componentStack: info.componentStack,
    })
    this.props.onError?.(error, info)
  }

  override componentDidUpdate(prevProps: Props) {
    if (this.state.hasError && !areResetKeysEqual(prevProps.resetKeys, this.props.resetKeys)) {
      this.setState({ hasError: false, error: null, copied: false, copyFailed: false })
    }
  }

  private copyDetails() {
    const err = this.state.error
    const detail = err ? `${err.name}: ${err.message}\n${err.stack ?? ""}` : "unknown error"
    const done = () => this.setState({ copied: true, copyFailed: false })
    const fail = () => this.setState({ copied: false, copyFailed: true })
    // F15：clipboard API 不可用时不得假报“已复制”——明确失败态并向用户反馈
    if (!navigator.clipboard?.writeText) {
      fail()
      return
    }
    try {
      const maybePromise = navigator.clipboard.writeText(detail) as unknown
      if (maybePromise && typeof (maybePromise as Promise<void>).then === "function") {
        void (maybePromise as Promise<void>).then(done, fail)
      } else {
        done()
      }
    } catch {
      fail()
    }
  }

  override render() {
    if (this.state.hasError) {
      if (this.props.fallback !== undefined) return this.props.fallback
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground">
          <p className="text-destructive font-medium">{i18n.t("errorBoundary.title")}</p>
          <p className="text-xs max-w-md text-center">{this.state.error?.message}</p>
          <div className="flex items-center gap-2">
            <button
              className="rounded border px-3 py-1 text-xs hover:bg-muted"
              onClick={() => this.setState({ hasError: false, error: null, copied: false, copyFailed: false })}
            >
              {i18n.t("errorBoundary.retry")}
            </button>
            <button
              className="rounded border px-3 py-1 text-xs hover:bg-muted"
              onClick={() => this.copyDetails()}
            >
              {this.state.copied
                ? i18n.t("errorBoundary.detailsCopied")
                : i18n.t("errorBoundary.copyDetails")}
            </button>
            <button
              className="rounded border px-3 py-1 text-xs hover:bg-muted"
              onClick={() => window.location.reload()}
            >
              {i18n.t("errorBoundary.reloadPage")}
            </button>
          </div>
          {this.state.copyFailed ? (
            <p role="status" data-testid="error-boundary-copy-failed" className="text-xs text-destructive">
              {i18n.t("errorBoundary.copyFailed")}
            </p>
          ) : null}
        </div>
      )
    }
    return this.props.children
  }
}
