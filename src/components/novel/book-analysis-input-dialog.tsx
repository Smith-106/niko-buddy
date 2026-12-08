import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { FileText, AlertCircle } from "lucide-react"
import { isImeComposing } from "@/lib/keyboard-utils"
import { pickOpen } from "@/commands/fs"
import { CHAPTER_IMPORT_EXTENSIONS } from "@/lib/novel/chapter"
import { loadDepthPreference, saveDepthPreference } from "@/lib/novel/character"
import type { AnalysisDepth } from "@/lib/novel/character"

interface BookAnalysisInputDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (config: {
    sourceType: "file"
    sourcePath: string
    depth?: AnalysisDepth
  }) => void
}

export function BookAnalysisInputDialog({
  open,
  onOpenChange,
  onSubmit,
}: BookAnalysisInputDialogProps) {
  const { t } = useTranslation()
  const [filePath, setFilePath] = useState("")
  const [error, setError] = useState("")
  const [depth, setDepth] = useState<AnalysisDepth>(() => loadDepthPreference() ?? "standard")

  useEffect(() => {
    if (open) {
      setDepth(loadDepthPreference() ?? "standard")
    }
  }, [open])

  const handleDepthChange = (nextDepth: AnalysisDepth) => {
    setDepth(nextDepth)
    saveDepthPreference(nextDepth)
  }

  const handleSelectFile = async () => {
    try {
      const selected = await pickOpen({
        multiple: false,
        filters: [
          {
            name: t("bookAnalysis.fileFilterName", { defaultValue: "支持的小说文件" }),
            extensions: [...CHAPTER_IMPORT_EXTENSIONS],
          },
        ],
      })

      if (selected && typeof selected === "string") {
        setFilePath(selected)
        setError("")
      }
    } catch (err) {
      setError("选择文件失败")
      console.error(err)
    }
  }

  const handleSubmit = () => {
    setError("")

    if (!filePath.trim()) {
      setError(t("bookAnalysis.selectFileRequired", { defaultValue: "请选择一个小说文件（支持 TXT / MD / HTML / EPUB）" }))
      return
    }

    saveDepthPreference(depth)
    onSubmit({
      sourceType: "file",
      sourcePath: filePath,
      depth,
    })

    // 重置表单
    setFilePath("")
    setError("")
  }

  const handleCancel = () => {
    setError("")
    setFilePath("")
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-[500px]"
        onKeyDown={(e) => {
          if (isImeComposing(e)) return
          if (e.key === "Enter") {
            e.preventDefault()
            handleSubmit()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("bookAnalysis.title")}</DialogTitle>
        </DialogHeader>

        <div className="space-y-6 py-4">
          {/* 文件选择 */}
          <div className="space-y-2">
            <Label>{t("bookAnalysis.selectNovelFile")}</Label>
            <div className="flex gap-2">
              <Input
                value={filePath}
                placeholder={t("bookAnalysis.selectTxtHint")}
                readOnly
                className="flex-1"
              />
              <Button onClick={handleSelectFile} variant="outline">
                <FileText className="h-4 w-4 mr-2" />
                浏览
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {t("bookAnalysis.supportedFormatHint", {
                defaultValue: "支持 TXT（UTF-8/GBK）、MD、HTML/HTM 与 EPUB 格式，建议大小在 50MB 以内",
              })}
            </p>
          </div>

          {/* 错误提示 */}
          {error && (
            <div className="flex items-start gap-2 p-3 bg-destructive/10 text-destructive rounded-md">
              <AlertCircle className="h-4 w-4 mt-0.5 flex-shrink-0" />
              <span className="text-sm">{error}</span>
            </div>
          )}

          <BookAnalysisDepthSelector depth={depth} onSelect={handleDepthChange} t={t} />

          <BookAnalysisCapabilityNote />
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={handleCancel}>
            {t("common.cancel", { defaultValue: "取消" })}
          </Button>
          <Button onClick={handleSubmit}>{t("bookAnalysis.start")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function BookAnalysisDepthSelector({
  depth,
  onSelect,
  t,
}: {
  depth: AnalysisDepth
  onSelect: (nextDepth: AnalysisDepth) => void
  t: (key: string) => string
}) {
  return (
    <div className="space-y-2">
      <Label id="book-analysis-depth-label">{t("bookAnalysis.depth.label")}</Label>
      <div
        role="radiogroup"
        aria-labelledby="book-analysis-depth-label"
        className="grid grid-cols-1 gap-2 sm:grid-cols-3"
      >
        {(["fast", "standard", "deep"] as const).map((option) => {
          const selected = depth === option
          return (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onSelect(option)}
              className={`rounded-md border px-3 py-2 text-left text-xs transition-colors ${
                selected
                  ? "border-primary bg-primary/10 font-medium text-foreground"
                  : "border-border bg-background text-muted-foreground hover:bg-muted/60"
              }`}
            >
              {t(`bookAnalysis.depth.${option}`)}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function BookAnalysisCapabilityNote() {
  const { t } = useTranslation()
  return (
    <div className="p-4 bg-muted rounded-md text-sm text-muted-foreground space-y-2">
      <p className="font-medium text-foreground">{t("bookAnalysis.afterImport")}</p>
      <ul className="list-disc list-inside space-y-1 ml-2">
        <li>{t("bookAnalysis.capabilityChapters")}</li>
        <li>{t("bookAnalysis.capabilityCharacters")}</li>
        <li>{t("bookAnalysis.capabilitySkills")}</li>
        <li>{t("bookAnalysis.capabilityLibrary")}</li>
      </ul>
      <p className="text-xs mt-3 text-muted-foreground">
        💡 提示：大型小说（500+章）分析耗时较长，支持随时暂停和继续
      </p>
    </div>
  )
}
