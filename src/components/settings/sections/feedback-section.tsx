// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Send } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { submitFeedback, type FeedbackType } from "@/lib/feedback"
import { toErrorMessage } from "@/lib/utils"

/**
 * Feedback section allowing users to submit suggestions, bug reports,
 * and other feedback to the development team.
 */
export function FeedbackSection() {
  const { t } = useTranslation()
  const [type, setType] = useState<FeedbackType>("suggestion")
  const [message, setMessage] = useState("")
  const [contact, setContact] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [status, setStatus] = useState("")
  const [isErrorStatus, setIsErrorStatus] = useState(false)

  const canSubmit = message.trim().length > 0 && !submitting

  async function handleSubmit() {
    /* v8 ignore next */
    if (!canSubmit) return
    setSubmitting(true)
    setStatus("")
    setIsErrorStatus(false)
    try {
      await submitFeedback({ type, message, contact })
      setMessage("")
      setContact("")
      setStatus(t("settings.feedback.submitted"))
    } catch (err) {
      const text = toErrorMessage(err)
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
