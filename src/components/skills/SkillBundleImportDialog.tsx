/**
 * SkillBundleImportDialog.tsx — F-002 技能包导入对话框（TASK-006）。
 *
 * 设计要点：
 *   - **导入前的逐项确认不是装饰**：勾选框状态直接作为 Rust `confirmed` 参数传入，
 *     用户资产域（`RequireGate`）在未确认时由写入权威矩阵机械拒绝。
 *   - **信任级别以 UI 明示**：untrusted 徽标恒定展示，不随包内自述变化。
 *   - **可写产物清单前置**：`writable_artifacts` 为空时显式提示「未声明」，避免
 *     「没列出来 = 没权限」被误读为「没列出来 = 随便写」。
 *   - 校验结论（拒绝项 / 哈希不匹配）逐条展示，存在任一条即禁用导入按钮。
 */

import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { SKILL_BUNDLE_TRUST_UNTRUSTED, importSkillBundle, summarizeImportGate, verifySkillBundle } from "@/lib/novel/skills"
import type { SkillBundleImportResult, SkillBundleVerifyResult } from "@/lib/novel/skills"
import { toErrorMessage } from "@/lib/utils"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { useFocusTrap } from "@/hooks/use-focus-trap"
import { SkillSignatureBadge } from "./SkillPackPanel"

export interface SkillBundleImportDialogProps {
  /** 是否打开。 */
  open: boolean
  /** 待校验/导入的技能包路径（null 表示未选择）。 */
  bundlePath: string | null
  /** 导入落点根（用户资产域根；由宿主传入，用户不可在弹窗内改写）。 */
  destRoot: string | null
  onClose: () => void
  onImported?: (result: SkillBundleImportResult) => void
}

function SkillBundleManifestDetails({
  verify,
  t,
}: {
  verify: SkillBundleVerifyResult
  t: (key: string) => string
}) {
  const manifest = verify.manifest
  if (!manifest) return null
  return (
    <>
      <dl className="mb-3 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">id</dt>
        <dd className="font-mono">{manifest.id}</dd>
        <dt className="text-muted-foreground">name</dt>
        <dd>{manifest.name}</dd>
        <dt className="text-muted-foreground">version</dt>
        <dd className="font-mono">{manifest.version}</dd>
        <dt className="text-muted-foreground">schema</dt>
        <dd className="font-mono">
          {manifest.schema} (v{manifest.schema_version})
        </dd>
        <dt className="text-muted-foreground">min_nb_version</dt>
        <dd className="font-mono">{manifest.min_nb_version}</dd>
        <dt className="text-muted-foreground">source</dt>
        <dd>{manifest.source}</dd>
        <dt className="text-muted-foreground">signature</dt>
        <dd data-testid="skillbundle-signature-status" className="text-xs">
          <SkillSignatureBadge
            signatureStatus={verify.signature_status}
            publisherVerified={verify.publisher_verified}
            publisherId={verify.publisher_id}
            testId="skillbundle-verify-sig-badge"
          />
        </dd>
      </dl>

      <section className="mb-3 text-sm">
        <h3 className="mb-1 font-medium">{t("skillbundle.import.readableState")}</h3>
        <ul className="ml-4 list-disc">
          {manifest.allowlist.readable_state.length === 0 ? (
            <li>{t("skillbundle.import.noneDeclared")}</li>
          ) : (
            manifest.allowlist.readable_state.map((key) => <li key={key}>{key}</li>)
          )}
        </ul>
        <h3 className="mt-2 mb-1 font-medium">{t("skillbundle.import.writableArtifacts")}</h3>
        <ul className="ml-4 list-disc">
          {manifest.allowlist.writable_artifacts.length === 0 ? (
            <li>{t("skillbundle.import.noneDeclared")}</li>
          ) : (
            manifest.allowlist.writable_artifacts.map((artifact) => (
              <li key={artifact} className="font-mono">
                {artifact}
              </li>
            ))
          )}
        </ul>
      </section>
    </>
  )
}

export function SkillBundleImportDialog({
  open,
  bundlePath,
  destRoot,
  onClose,
  onImported,
}: SkillBundleImportDialogProps) {
  const { t } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const [verify, setVerify] = useState<SkillBundleVerifyResult | null>(null)
  const [busy, setBusy] = useState(false)
  /**
   * 错误状态是结构化的：
   *  - `message` 本地化后的可读文案；
   *  - `detail` 原始终端/IO 错误串（英文诊断），只能进「诊断详情」折叠区。
   * 旧实现把 `String(cause)` 直接渲染，中文界面会直接露出英文报错。
   */
  const [error, setError] = useState<{ message: string; detail: string } | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [imported, setImported] = useState<SkillBundleImportResult | null>(null)

  useEffect(() => {
    if (!open || !bundlePath) return
    let cancelled = false
    setBusy(true)
    setError(null)
    setImported(null)
    setConfirmed(false)
    verifySkillBundle(bundlePath, destRoot ?? undefined)
      .then((result) => {
        if (!cancelled) setVerify(result)
      })
      .catch((cause: unknown) => {
        if (!cancelled)
          setError({
            message: tRef.current("skillbundle.import.verifyFailed"),
            detail: toErrorMessage(cause),
          })
      })
      .finally(() => {
        if (!cancelled) setBusy(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, bundlePath, destRoot])

  const dialogRef = useRef<HTMLDivElement | null>(null)
  useFocusTrap(dialogRef, { active: open, autoFocus: true, onEscape: busy ? undefined : onClose })

  if (!open) return null

  const gate = verify ? summarizeImportGate(verify) : null
  const canImport = Boolean(gate?.canImport && destRoot && confirmed && !imported)

  const handleImport = async () => {
    if (!bundlePath || !destRoot || !canImport) return
    setBusy(true)
    setError(null)
    try {
      const result = await importSkillBundle(bundlePath, destRoot, confirmed)
      setImported(result)
      onImported?.(result)
    } catch (cause: unknown) {
      setError({ message: t("skillbundle.import.importFailed"), detail: toErrorMessage(cause) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose() }}>
      <DialogContent
        ref={dialogRef}
        showCloseButton={false}
        tabIndex={-1}
        aria-labelledby="skillbundle-import-title"
        className="flex max-h-[85vh] w-full max-w-[640px] flex-col gap-0 overflow-hidden p-0 sm:max-w-[640px]"
      >
        <div className="shrink-0 px-6 pt-5 pb-3">
          <DialogTitle id="skillbundle-import-title" className="text-lg font-semibold">
            {t("skillbundle.import.title")}
          </DialogTitle>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-3">
        {/* 信任级别恒定展示：untrusted 不由包内自述决定。 */}
        <p className="mb-3 rounded border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
          <span className="font-mono">{SKILL_BUNDLE_TRUST_UNTRUSTED}</span> —{" "}
          {t("skillbundle.import.trustUntrusted")}
        </p>

        {busy && <p className="text-sm text-muted-foreground">…</p>}
        {error && (
          <div data-testid="skillbundle-import-error" role="alert" className="mb-3 text-sm text-destructive">
            <div>{error.message}</div>
            <details className="mt-1 text-destructive">
              <summary className="cursor-pointer">{t("skillbundle.import.diagnostics")}</summary>
              <span className="font-mono text-xs break-all">{error.detail}</span>
            </details>
          </div>
        )}

        {verify && <SkillBundleManifestDetails verify={verify} t={t} />}

        {verify && verify.rejected.length > 0 && (
          <section className="mb-3 text-sm">
            <h3 className="mb-1 font-medium text-destructive">{t("skillbundle.import.rejected")}</h3>
            {/* 校验器拒绝原因是英文诊断串（Rust 侧 Vec<String>）：不进主文案，只进诊断详情。 */}
            <details className="ml-4">
              <summary className="cursor-pointer text-muted-foreground">
                {t("skillbundle.import.diagnostics")}
              </summary>
              <ul className="ml-4 list-disc font-mono text-xs">
                {verify.rejected.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </details>
          </section>
        )}

        {verify && verify.mismatched.length > 0 && (
          <section className="mb-3 text-sm">
            <h3 className="mb-1 font-medium text-destructive">{t("skillbundle.import.mismatched")}</h3>
            <ul className="ml-4 list-disc font-mono">
              {verify.mismatched.map((path) => (
                <li key={path}>{path}</li>
              ))}
            </ul>
          </section>
        )}

        {gate && !gate.canImport && (
          <p className="mb-3 text-sm text-destructive">{t("skillbundle.import.gateDenied")}</p>
        )}

        <label className="mb-4 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={confirmed}
            disabled={!gate?.canImport || Boolean(imported)}
            onChange={(event) => setConfirmed(event.target.checked)}
          />
          <span>{t("skillbundle.import.confirm")}</span>
        </label>

        {imported && (
          <section className="mb-4 rounded border border-success/40 bg-success/10 p-3 text-sm">
            <p className="font-mono">{imported.installed_dir}</p>
            <div data-testid="skillbundle-imported-signature" className="mt-1 text-xs">
              <SkillSignatureBadge signatureStatus={imported.signature_status} publisherVerified={imported.publisher_verified} publisherId={imported.publisher_id} testId="skillbundle-imported-sig-badge" />
            </div>
            {imported.warnings.length > 0 ? (
              <details className="mt-1">
                <summary className="cursor-pointer text-muted-foreground">
                  {t("skillbundle.import.diagnostics")}
                </summary>
                <ul className="ml-4 list-disc font-mono text-xs">
                  {imported.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </details>
            ) : null}
          </section>
        )}
        </div>

        <div className="flex shrink-0 justify-end gap-2 border-t border-border px-6 py-4">
          <button type="button" onClick={onClose} disabled={busy}>
            {t("common.close")}
          </button>
          <button type="button" onClick={handleImport} disabled={!canImport || busy}>
            {t("skillbundle.import.submit")}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default SkillBundleImportDialog
