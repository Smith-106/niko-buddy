// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { ExternalLink } from "lucide-react"
import type { ReactNode } from "react"
import { isSafeExternalUrl, openExternalUrl } from "@/lib/open-external-url"
import { logger, toErrorMessage } from "@/lib/utils"

interface ResourceLinkProps {
  href: string
  title?: string
  children: ReactNode
}

/**
 * An external resource link that opens in the system browser.
 * Renders as a styled pill with an external-link icon.
 */
export function ResourceLink({ href, title, children }: ResourceLinkProps) {
  const trimmed = href.trim()
  const safeExternal = isSafeExternalUrl(trimmed)
  return (
    <a
      href={safeExternal ? trimmed : undefined}
      target={safeExternal ? "_blank" : undefined}
      rel={safeExternal ? "noopener noreferrer" : undefined}
      title={title}
      onClick={(event) => {
        event.preventDefault()
        if (!safeExternal) return
        void openExternalUrl(trimmed).catch((err) => {
          logger.warn("resource-link", "failed to open external URL", { error: toErrorMessage(err) })
        })
      }}
      className="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary/5 px-2 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary/10"
    >
      <ExternalLink className="h-3.5 w-3.5" />
      <span>{children}</span>
    </a>
  )
}
