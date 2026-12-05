export interface ConfirmDialogOptions {
  title?: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  variant?: "default" | "destructive"
}

export interface ConfirmDialogRequest extends ConfirmDialogOptions {
  id: number
}

export type ConfirmDialogHandler = (
  options: ConfirmDialogOptions,
) => boolean | Promise<boolean>

type ConfirmListener = (active: ConfirmDialogRequest | null) => void

interface QueueEntry {
  request: ConfirmDialogRequest
  resolve: (accepted: boolean) => void
}

const listeners = new Set<ConfirmListener>()
const queue: QueueEntry[] = []
let nextId = 1
let customHandler: ConfirmDialogHandler | null = null

function notifyListeners(): void {
  const head = queue[0]?.request ?? null
  for (const listener of listeners) {
    listener(head)
  }
}

function normalizeConfirmInput(
  input: string | ConfirmDialogOptions,
): ConfirmDialogOptions {
  return typeof input === "string" ? { message: input } : input
}

/** 请求全局异步确认弹窗；测试未挂载宿主且未注册处理函数时默认 fail-closed 返回 false。 */
export function requestConfirm(
  input: string | ConfirmDialogOptions,
): Promise<boolean> {
  const options = normalizeConfirmInput(input)
  if (customHandler) {
    return Promise.resolve(customHandler(options)).then(Boolean)
  }
  if (listeners.size === 0) {
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    queue.push({
      request: {
        ...options,
        id: nextId++,
      },
      resolve,
    })
    if (queue.length === 1) {
      notifyListeners()
    }
  })
}

/** 订阅当前待确认弹窗请求；最后一个监听者卸载时释放积压请求，避免悬垂 Promise。 */
export function subscribeConfirmDialog(listener: ConfirmListener): () => void {
  listeners.add(listener)
  listener(queue[0]?.request ?? null)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && queue.length > 0) {
      const pending = queue.splice(0, queue.length)
      for (const entry of pending) {
        entry.resolve(false)
      }
    }
  }
}

/** 结束当前队首确认请求，并按 FIFO 顺序推进下一条。 */
export function resolveActiveConfirm(
  accepted: boolean,
  requestId?: number,
): void {
  const head = queue[0]
  if (!head) return
  if (requestId !== undefined && head.request.id !== requestId) return
  queue.shift()
  head.resolve(accepted)
  notifyListeners()
}

/** 仅供测试注入确定性确认回调；传 null 恢复默认弹窗队列模式。 */
export function setConfirmDialogHandler(
  handler: ConfirmDialogHandler | null,
): void {
  customHandler = handler
}

/** 重置全部挂起确认队列与自定义处理器，用于测试 afterEach 清理。 */
export function resetConfirmDialogForTests(): void {
  customHandler = null
  const pending = queue.splice(0, queue.length)
  for (const entry of pending) {
    entry.resolve(false)
  }
  notifyListeners()
}
