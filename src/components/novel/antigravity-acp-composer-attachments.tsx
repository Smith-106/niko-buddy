// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Multimodal image & multi-file attachment bar for the Antigravity ACP composer.
 *
 * Encodes pasted/dropped/selected images into base64 ACP `image` content blocks
 * with strict MIME & byte-size guards matching Rust `antigravity_acp_attachments.rs`.
 */

import {
  memo,
  useCallback,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
} from "react"
import type { TFunction } from "i18next"
import { FileText, ImagePlus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { AcpPromptImageAttachment } from "@/lib/antigravity-acp-client"
import { toErrorMessage } from "@/lib/utils"
import { readImageFileAsAttachment } from "./antigravity-acp-context-helpers"

const MAX_COMPOSER_IMAGES = 4
const MAX_COMPOSER_FILES = 8

export interface PendingAttachedFile {
  path: string
  name: string
  relativePath?: string
}

export function useAcpComposerAttachments(params: {
  supportsImagePrompt?: boolean
  onAttachmentError?: (msg: string) => void
}) {
  const { supportsImagePrompt, onAttachmentError } = params
  const [pendingImages, setPendingImages] = useState<AcpPromptImageAttachment[]>([])
  const [pendingFiles, setPendingFiles] = useState<PendingAttachedFile[]>([])

  const handleAddImageFiles = useCallback(
    async (fileList: FileList | File[]) => {
      if (supportsImagePrompt === false) return
      const files = Array.from(fileList)
      const added: AcpPromptImageAttachment[] = []
      for (const file of files) {
        if (pendingImages.length + added.length >= MAX_COMPOSER_IMAGES) break
        try {
          added.push(await readImageFileAsAttachment(file))
        } catch (err) {
          onAttachmentError?.(toErrorMessage(err))
        }
      }
      if (added.length > 0) {
        setPendingImages((prev) => [...prev, ...added].slice(0, MAX_COMPOSER_IMAGES))
      }
    },
    [onAttachmentError, pendingImages.length, supportsImagePrompt],
  )

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items
      if (!items || items.length === 0) return
      const imageFiles: File[] = []
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const f = item.getAsFile()
          if (f) imageFiles.push(f)
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault()
        void handleAddImageFiles(imageFiles)
      }
    },
    [handleAddImageFiles],
  )

  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      const files = e.dataTransfer?.files
      if (!files || files.length === 0) return
      const imageFiles = Array.from(files).filter((f) => f.type.startsWith("image/"))
      if (imageFiles.length > 0) {
        e.preventDefault()
        void handleAddImageFiles(imageFiles)
      }
    },
    [handleAddImageFiles],
  )

  const handleRemoveImage = useCallback((index: number) => {
    setPendingImages((prev) => prev.filter((_, i) => i !== index))
  }, [])

  const handleRemoveFile = useCallback((path: string) => {
    setPendingFiles((prev) => prev.filter((f) => f.path !== path))
  }, [])

  const addAttachedFile = useCallback((file: PendingAttachedFile) => {
    setPendingFiles((prev) => {
      if (prev.some((f) => f.path === file.path) || prev.length >= MAX_COMPOSER_FILES) return prev
      return [...prev, file]
    })
  }, [])

  const clearAttachments = useCallback(() => {
    setPendingImages([])
    setPendingFiles([])
  }, [])

  return {
    pendingImages,
    pendingFiles,
    handleAddImageFiles,
    handlePaste,
    handleDrop,
    handleRemoveImage,
    handleRemoveFile,
    addAttachedFile,
    clearAttachments,
  }
}

export interface AcpComposerAttachmentsBarProps {
  images: readonly AcpPromptImageAttachment[]
  files: readonly PendingAttachedFile[]
  supportsImagePrompt?: boolean
  hasWorkspaceFiles: boolean
  disabled: boolean
  onAddImageFiles: (files: FileList | File[]) => void
  onRemoveImage: (index: number) => void
  onRemoveFile: (path: string) => void
  onInsertMentionTrigger?: () => void
  t: TFunction
}

export const AcpComposerAttachmentsBar = memo(function AcpComposerAttachmentsBar({
  images,
  files,
  supportsImagePrompt,
  hasWorkspaceFiles,
  disabled,
  onAddImageFiles,
  onRemoveImage,
  onRemoveFile,
  onInsertMentionTrigger,
  t,
}: AcpComposerAttachmentsBarProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const imageAllowed = supportsImagePrompt !== false
  const canAddMoreImages = imageAllowed && images.length < MAX_COMPOSER_IMAGES

  return (
    <div
      data-testid="acp-composer-attachments-bar"
      className="flex flex-wrap items-center gap-1.5 text-xs"
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        className="hidden"
        data-testid="acp-attach-image-input"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onAddImageFiles(e.target.files)
          }
          e.target.value = ""
        }}
      />

      {imageAllowed && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-6 gap-1 px-2 text-[0.6875rem]"
          disabled={disabled || !canAddMoreImages}
          onClick={() => fileInputRef.current?.click()}
          data-testid="acp-attach-image-btn"
          title={t("antigravityAcp.attachments.attachImageHint")}
        >
          <ImagePlus className="h-3 w-3" aria-hidden="true" />
          <span>{t("antigravityAcp.attachments.attachImageBtn")}</span>
        </Button>
      )}

      {hasWorkspaceFiles && onInsertMentionTrigger && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-[0.6875rem] text-muted-foreground"
          disabled={disabled || files.length >= MAX_COMPOSER_FILES}
          onClick={onInsertMentionTrigger}
          data-testid="acp-insert-mention-btn"
          title={t("antigravityAcp.attachments.mentionFileHint")}
        >
          <FileText className="h-3 w-3" aria-hidden="true" />
          <span>@ {t("antigravityAcp.attachments.mentionFileBtn")}</span>
        </Button>
      )}

      {images.map((img, idx) => (
        <span
          key={`${img.name ?? "img"}-${idx}`}
          data-testid={`acp-attached-image-chip-${idx}`}
          className="inline-flex items-center gap-1.5 rounded-md border border-primary/35 bg-primary/10 py-0.5 pl-1 pr-1.5 text-[0.6875rem] text-foreground"
        >
          <img
            src={`data:${img.mimeType};base64,${img.dataBase64}`}
            alt={img.name ?? "image"}
            className="h-5 w-5 rounded object-cover"
          />
          <span className="max-w-[120px] truncate">{img.name || `image-${idx + 1}`}</span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onRemoveImage(idx)}
            aria-label={t("antigravityAcp.attachments.removeAttachment")}
            data-testid={`acp-remove-image-${idx}`}
            className="rounded p-0.5 text-muted-foreground hover:bg-background/80 hover:text-foreground"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </span>
      ))}

      {files.map((file, idx) => (
        <span
          key={file.path}
          data-testid={`acp-attached-file-chip-${idx}`}
          title={file.relativePath || file.path}
          className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-2 py-0.5 font-mono text-[0.6875rem] text-foreground"
        >
          <FileText className="h-3 w-3 shrink-0 text-primary" aria-hidden="true" />
          <span className="max-w-[140px] truncate">@{file.name}</span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onRemoveFile(file.path)}
            aria-label={t("antigravityAcp.attachments.removeAttachment")}
            data-testid={`acp-remove-file-${idx}`}
            className="rounded p-0.5 text-muted-foreground hover:bg-background/80 hover:text-foreground"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </span>
      ))}
    </div>
  )
})
