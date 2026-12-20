import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  resolveActiveConfirm,
  subscribeConfirmDialog,
  type ConfirmDialogRequest,
} from "@/lib/confirm-dialog"

/** 全局异步确认弹窗宿主，由 App 根组件挂载，统一替代阻塞式 window.confirm。 */
export function ConfirmDialogHost() {
  const { t } = useTranslation()
  const [active, setActive] = useState<ConfirmDialogRequest | null>(null)
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => subscribeConfirmDialog(setActive), [])

  useEffect(() => {
    if (active?.variant !== "destructive") return
    const frame = requestAnimationFrame(() => {
      cancelBtnRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [active])

  const title = active?.title ?? t("common.confirmTitle")
  const cancelLabel = active?.cancelLabel ?? t("common.cancel")
  const confirmLabel = active?.confirmLabel ?? t("common.confirmOk")
  const confirmVariant = active?.variant === "destructive" ? "destructive" : "default"

  return (
    <Dialog
      open={active !== null}
      onOpenChange={(open) => {
        if (!open && active) {
          resolveActiveConfirm(false, active.id)
        }
      }}
    >
      <DialogContent data-testid="global-confirm-dialog">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="whitespace-pre-line">
            {active?.message ?? ""}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            ref={cancelBtnRef}
            type="button"
            variant="outline"
            data-testid="global-confirm-cancel"
            onClick={() => active && resolveActiveConfirm(false, active.id)}
          >
            {cancelLabel}
          </Button>
          <Button
            type="button"
            variant={confirmVariant}
            data-testid="global-confirm-accept"
            onClick={() => active && resolveActiveConfirm(true, active.id)}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
