import i18n from "@/i18n"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { LlmProviderSection } from "@/components/settings/sections/llm-provider-section"

interface LlmConfigDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** 按需懒加载的独立模型配置弹窗，避免冷启动首屏预载 Base UI Dialog 与设置大模块。 */
export function LlmConfigDialog({ open, onOpenChange }: LlmConfigDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto overflow-x-hidden sm:max-w-2xl"
        closeLabel={i18n.t("common.close")}
      >
        <DialogHeader>
          <DialogTitle>{i18n.t("settings.sections.llm.title")}</DialogTitle>
          <DialogDescription>{i18n.t("settings.sections.llm.description")}</DialogDescription>
        </DialogHeader>
        {open ? <LlmProviderSection hideHeader /> : null}
      </DialogContent>
    </Dialog>
  )
}
