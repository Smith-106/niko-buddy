/**
 * 人物域覆盖层（Q15-preview-split：从 preview-panel 抽出的纯展示块）。
 *
 * 零逻辑：不读 store、不发请求、不持状态；显隐与数据全部由调用方注入。
 */
import { useRef } from "react"
import { CognitionPanel } from "@/components/novel/cognition-panel"
import { useFocusTrap } from "@/hooks/use-focus-trap"

export interface PreviewCognitionOverlaysProps {
  showCognition: boolean
  /** 调用方 project.path；null 时遮罩不渲染（与原 `&& project` 等价）。 */
  projectPath: string | null
  onCloseCognition: () => void
  t: (key: string) => string
}

export function PreviewCognitionOverlays({
  showCognition,
  projectPath,
  onCloseCognition,
  t,
}: PreviewCognitionOverlaysProps) {
  const cognitionRef = useRef<HTMLDivElement | null>(null)
  useFocusTrap(cognitionRef, {
    active: Boolean(showCognition && projectPath),
    autoFocus: true,
  })

  return (
    <>
      {showCognition && projectPath ? (
        <div
          ref={cognitionRef}
          tabIndex={-1}
          className="absolute inset-0 z-20 bg-background"
          role="dialog"
          aria-modal="true"
          aria-label={t("preview.cognitionTitle")}
        >
          <CognitionPanel
            projectPath={projectPath}
            onClose={onCloseCognition}
          />
        </div>
      ) : null}
    </>
  )
}
