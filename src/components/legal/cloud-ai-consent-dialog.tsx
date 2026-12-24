// SPDX-License-Identifier: GPL-3.0-only

import { useCallback, useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Globe, ShieldAlert } from "lucide-react"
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
  registerCloudAiConsentPromptHandler,
  type CloudAiConsentPromptRequest,
} from "@/lib/privacy-consent"

interface PendingConsentPrompt {
  req: CloudAiConsentPromptRequest
  resolve: (accepted: boolean) => void
}

/**
 * 全局首次云端 AI 书稿外发知情同意弹窗宿主。
 * 挂载时向 `privacy-consent` 注册交互处理器，在发起首次公网 AI 请求前提示用户确认数据边界。
 */
export function CloudAiConsentDialog() {
  const { t } = useTranslation()
  const baseId = useId()
  const titleId = `${baseId}-title`
  const descId = `${baseId}-desc`
  const [pending, setPending] = useState<PendingConsentPrompt | null>(null)
  const pendingRef = useRef<PendingConsentPrompt | null>(null)

  const settlePrompt = useCallback((accepted: boolean) => {
    const current = pendingRef.current
    if (!current) return
    pendingRef.current = null
    setPending(null)
    current.resolve(accepted)
  }, [])

  useEffect(() => {
    const unregister = registerCloudAiConsentPromptHandler(
      (req) =>
        new Promise<boolean>((resolve) => {
          if (pendingRef.current) {
            pendingRef.current.resolve(false)
          }
          const next: PendingConsentPrompt = { req, resolve }
          pendingRef.current = next
          setPending(next)
        }),
    )
    return () => {
      unregister()
      if (pendingRef.current) {
        const orphan = pendingRef.current
        pendingRef.current = null
        orphan.resolve(false)
      }
    }
  }, [])

  return (
    <Dialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) settlePrompt(false)
      }}
    >
      <DialogContent
        data-testid="cloud-ai-consent-dialog"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle id={titleId} className="flex items-center gap-2 text-base">
            <ShieldAlert className="h-5 w-5 shrink-0 text-warning-foreground" aria-hidden="true" />
            <span>
              {t("settings.sections.privacy.consentDialog.title", {
                defaultValue: "首次向第三方云端 AI 发送书稿上下文确认",
              })}
            </span>
          </DialogTitle>
          <DialogDescription id={descId}>
            {t("settings.sections.privacy.consentDialog.description", {
              defaultValue:
                "检测到您即将连接公网第三方 AI 端点。为保护您的书稿隐私，请在首次外发前确认已知悉以下传输边界：",
            })}
          </DialogDescription>
        </DialogHeader>

        {pending ? (
          <div className="space-y-3 text-sm">
            <div className="rounded-md border border-border bg-muted/40 px-3 py-2">
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {t("settings.sections.privacy.consentDialog.targetHostLabel", {
                    defaultValue: "即将连接的第三方主机",
                  })}
                </span>
              </div>
              <p
                data-testid="cloud-ai-consent-host"
                className="mt-1 break-all font-mono text-xs font-semibold text-foreground"
              >
                {pending.req.endpointHost || pending.req.endpointUrl}
              </p>
            </div>

            <ul className="list-disc space-y-1.5 pl-5 text-xs leading-relaxed text-muted-foreground">
              <li>
                {t("settings.sections.privacy.consentDialog.scopePoint", {
                  defaultValue:
                    "外发范围：仅将当前写作、检索或审查所需的提示词与相关书稿片段由本机直连发往您配置的第三方接口，绝不经 Niko Buddy 服务器中转。",
                })}
              </li>
              <li>
                {t("settings.sections.privacy.consentDialog.policyPoint", {
                  defaultValue:
                    "服务商条款：第三方服务商的数据保留与模型训练策略由该服务商决定，请务必提前核对所选服务商的隐私政策。",
                })}
              </li>
              <li>
                {t("settings.sections.privacy.consentDialog.controlPoint", {
                  defaultValue:
                    "随时撤回：您可随时在「设置 → 数据管理 → 隐私与本地数据声明」撤销本次授权，或切换至本机回环模型（Ollama / LM Studio）与物理断网模式。",
                })}
              </li>
            </ul>
          </div>
        ) : null}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-8"
            data-testid="cloud-ai-consent-decline"
            onClick={() => settlePrompt(false)}
          >
            {t("settings.sections.privacy.consentDialog.declineButton", {
              defaultValue: "取消（改用本地模型）",
            })}
          </Button>
          <Button
            type="button"
            className="min-h-8"
            data-testid="cloud-ai-consent-accept"
            onClick={() => settlePrompt(true)}
          >
            {t("settings.sections.privacy.consentDialog.acceptButton", {
              defaultValue: "同意并继续发送",
            })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
