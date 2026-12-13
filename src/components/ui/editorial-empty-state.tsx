// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/** Paper Ink Studio（书卷宣纸）共享空态原语（契约真源：QMAI/DESIGN.md）。 */

import { useEffect, useRef, useState, type ReactNode } from "react"
import { Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"

export interface EditorialEmptyStateAction {
  label: string
  onClick: () => void | Promise<void>
  testId?: string
  disabled?: boolean
  icon?: ReactNode
}

export interface EditorialEmptyStateHint {
  title: string
  description: string
}

export interface EditorialEmptyStateProps {
  icon?: ReactNode
  title?: ReactNode
  titleAs?: "h1" | "h2"
  description?: ReactNode
  surface?: "sheet" | "plain"
  primaryAction?: EditorialEmptyStateAction
  secondaryAction?: EditorialEmptyStateAction
  hints?: ReadonlyArray<EditorialEmptyStateHint>
  className?: string
  testId?: string
  titleTestId?: string
  descriptionTestId?: string
  dataAttributes?: Record<string, string>
  children?: ReactNode
}

const PILL_BASE =
  "editorial-press inline-flex items-center justify-center gap-1.5 rounded-full text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"

function ActionPill({ action, variant }: { action: EditorialEmptyStateAction; variant: "primary" | "secondary" }) {
  const [settling, setSettling] = useState(false)
  const inFlightRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const tone =
    variant === "primary"
      ? "bg-primary px-5 py-2 text-primary-foreground hover:bg-primary/90"
      : "border border-border/75 bg-card px-4 py-2 text-foreground hover:bg-accent"

  const handleClick = () => {
    if (action.disabled || settling || inFlightRef.current) return
    const result = action.onClick()
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      inFlightRef.current = true
      setSettling(true)
      void Promise.resolve(result).finally(() => {
        inFlightRef.current = false
        if (mountedRef.current) setSettling(false)
      })
    }
  }

  return (
    <button
      type="button"
      data-testid={action.testId}
      disabled={Boolean(action.disabled || settling)}
      aria-busy={settling || undefined}
      onClick={handleClick}
      className={cn(PILL_BASE, tone)}
    >
      {settling ? (
        <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" />
      ) : action.icon ? (
        <span aria-hidden="true" className="shrink-0">{action.icon}</span>
      ) : null}
      <span>{action.label}</span>
    </button>
  )
}

function pickDataAttrs(attrs?: Record<string, string>): Record<`data-${string}`, string> | undefined {
  if (!attrs) return undefined
  const out: Record<`data-${string}`, string> = {}
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("data-")) out[k as `data-${string}`] = v
  }
  return out
}

export function EditorialEmptyState({
  icon, title, titleAs = "h2", description, surface = "sheet", primaryAction, secondaryAction,
  hints, className, testId, titleTestId, descriptionTestId, dataAttributes, children,
}: EditorialEmptyStateProps) {
  const HeadingTag = titleAs
  const innerClass =
    surface === "sheet"
      ? "editorial-paper-sheet flex w-full max-w-2xl flex-col items-center gap-4 p-6 text-center sm:p-8"
      : "flex w-full max-w-2xl flex-col items-center gap-4 p-4 text-center"
  return (
    <div
      {...pickDataAttrs(dataAttributes)}
      data-testid={testId ?? dataAttributes?.["data-testid"]}
      className={cn("flex min-h-full w-full flex-col items-center justify-center p-6 sm:p-8", className)}
    >
      <div className={innerClass}>
        {icon ? (
          <span aria-hidden="true" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-secondary/85 text-foreground">
            {icon}
          </span>
        ) : null}
        {title || description ? (
          <div className="space-y-1.5">
            {title ? <HeadingTag data-testid={titleTestId} className="text-base font-semibold tracking-tight text-foreground">{title}</HeadingTag> : null}
            {description ? <div data-testid={descriptionTestId} className="max-w-lg text-sm leading-relaxed text-muted-foreground">{description}</div> : null}
          </div>
        ) : null}
        {children}
        {primaryAction || secondaryAction ? (
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            {primaryAction ? <ActionPill action={primaryAction} variant="primary" /> : null}
            {secondaryAction ? <ActionPill action={secondaryAction} variant="secondary" /> : null}
          </div>
        ) : null}
        {hints && hints.length > 0 ? (
          <div className="grid w-full grid-cols-1 gap-3 border-t border-border/65 pt-4 text-left sm:grid-cols-2">
            {hints.map((hint, idx) => (
              <div key={`${hint.title}-${idx}`} className="space-y-1 rounded-xl bg-secondary/45 px-3.5 py-2.5">
                <div className="text-xs font-semibold text-foreground">{hint.title}</div>
                <div className="text-xs leading-relaxed text-muted-foreground">{hint.description}</div>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}
