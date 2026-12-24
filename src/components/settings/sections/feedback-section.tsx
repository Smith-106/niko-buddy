// SPDX-License-Identifier: GPL-3.0-only

import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Send } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  collectFeedbackDiagnosticSummary,
  submitFeedback,
  type FeedbackType,
} from "@/lib/feedback"
import { toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"

/**
 * Feedback section allowing users to submit suggestions, bug reports,
 * and other feedback to the development team.
 */
export function FeedbackSection() {
  const { t } = useTranslation()
  const hasOpenProject = Boolean(useWikiStore((s) => s.project))
  const [type, setType] = useState<FeedbackType>("suggestion")
  const [message, setMessage] = useState("")
  const [contact, setContact] = useState("")
  const [attachDiagnostics, setAttachDiagnostics] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [status, setStatus] = useState("")
  const [isErrorStatus, setIsErrorStatus] = useState(false)

  const canSubmit = message.trim().length > 0 && !submitting

  async function handleSubmit() {
    setSubmitting(true)
    setStatus("")
    setIsErrorStatus(false)
    try {
      const diagnosticSummary = attachDiagnostics
        ? await collectFeedbackDiagnosticSummary({ hasOpenProject })
        : undefined
      await submitFeedback({
        type,
        message,
        contact,
        ...(diagnosticSummary ? { diagnosticSummary } : {}),
      })
      setMessage("")
      setContact("")
      setAttachDiagnostics(false)
      setStatus(t("settings.feedback.submitted"))
    } catch (err) {
      const text = toErrorMessage(err)
      console.warn("[feedback-section] Failed to submit feedback:", text)
      setStatus(text)
      setIsErrorStatus(true)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="@container space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t("settings.feedback.title")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.feedback.description")}
        </p>
      </div>

      <div className="space-y-4 rounded-lg border border-border/80 bg-card p-5">
        {/* Feedback type selector & optional contact side-by-side */}
        <div className="grid grid-cols-1 gap-4 @[640px]:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="feedback-type">{t("settings.feedback.type")}</Label>
            <select
              id="feedback-type"
              value={type}
              onChange={(event) => setType(event.target.value as FeedbackType)}
              className="h-9 w-full max-w-md rounded-md border border-input bg-background px-3 py-1 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <option value="suggestion">{t("settings.feedback.feature")}</option>
              <option value="bug">{t("settings.feedback.bug")}</option>
              <option value="other">{t("settings.feedback.other")}</option>
            </select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="feedback-contact">{t("settings.feedback.contact")}</Label>
            <Input
              id="feedback-contact"
              value={contact}
              onChange={(event) => setContact(event.target.value)}
              maxLength={200}
              placeholder={t("settings.feedback.contactPlaceholder")}
              className="max-w-lg"
            />
          </div>
        </div>

        {/* Message textarea */}
        <div className="space-y-2">
          <Label htmlFor="feedback-message">{t("settings.feedback.content")}</Label>
          <Textarea
            id="feedback-message"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            maxLength={3000}
            rows={7}
            placeholder={t("settings.feedback.contentPlaceholder")}
          />
          <p className="text-xs text-muted-foreground">
            {t("settings.feedback.privacyHint")}
          </p>
        </div>

        {/* Opt-in redacted diagnostic summary */}
        <div className="rounded-md border border-border/70 bg-muted/30 p-3">
          <label
            htmlFor="feedback-attach-diagnostics"
            className="flex cursor-pointer items-start gap-2.5 text-sm text-foreground"
          >
            <input
              id="feedback-attach-diagnostics"
              type="checkbox"
              checked={attachDiagnostics}
              onChange={(event) => setAttachDiagnostics(event.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-input accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <span className="space-y-1">
              <span className="block font-medium">
                {t("settings.feedback.attachDiagnostics", {
                  defaultValue: "附加脱敏诊断摘要（仅含版本、平台与错误计数，不含正文与路径）",
                })}
              </span>
              <span className="block text-xs text-muted-foreground">
                {t("settings.feedback.attachDiagnosticsHint", {
                  defaultValue:
                    "勾选后将在提交反馈时附带应用版本、运行平台、近期崩溃次数与错误分类计数，绝不包含任何小说正文、提示词、文件路径或凭据。",
                })}
              </span>
            </span>
          </label>
        </div>

        {/* Submit row */}
        <div className="flex items-center justify-between gap-3">
          <p
            role={isErrorStatus ? "alert" : "status"}
            aria-live={isErrorStatus ? "assertive" : "polite"}
            className={`text-sm ${isErrorStatus ? "text-destructive" : "text-muted-foreground"}`}
          >
            {status}
          </p>
          <Button type="button" onClick={() => void handleSubmit()} disabled={!canSubmit} className="gap-2">
            <Send aria-hidden="true" className="h-4 w-4" />
            {submitting ? t("settings.feedback.submitting") : t("settings.feedback.submit")}
          </Button>
        </div>
      </div>
    </div>
  )
}
