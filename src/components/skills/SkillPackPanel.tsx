import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { NBSKILL_PACK_EXTENSION, buildPack, importNbskillPack, serializePack } from "@/lib/novel/export-kit"
import { TRUST_LEVELS, mayEnterCanonTruth } from "@/lib/novel/governance"
import { SKILL_BUNDLE_TRUST_REVIEWED, canExportDeclarativeSkillMd, exportDeclarativeSkillMd, listInstalledSkillBundles, resolveBuiltinWritingSkillDisplayName, setSkillBundleReviewStatus } from "@/lib/novel/skills"
import type { ImportResult, PackExportWarning, PackValidationCode } from "@/lib/novel/export-kit"
import type { TrustLevel } from "@/lib/novel/governance"
import type { SkillBundleInstalledEntry, TrustedPublisherKey, UserSkill } from "@/lib/novel/skills"
import { isTauri, pickDirectory } from "@/lib/platform";
import { logger, toErrorMessage } from "@/lib/utils";
import { SkillTrustedPublishersSection } from "./SkillTrustedPublishersSection";

/**
 * 展示层文案键。
 *
 * `untrusted/reviewed/trusted` 与 `schema_invalid` 等是**机器码**，直接渲染会在中文
 * 界面里露出英文（实机回归：面板曾显示 `8 skills` / `3 imported · trustLevel: untrusted`）。
 * 结论码由 lib 产出，文案只在本层。
 */
const TRUST_LABEL_KEY: Record<TrustLevel, string> = {
  untrusted: "skillpack.trust.untrusted",
  reviewed: "skillpack.trust.reviewed",
  trusted: "skillpack.trust.trusted",
};

const ISSUE_LABEL_KEY: Record<PackValidationCode, string> = {
  schema_version_unsupported: "skillpack.issue.schema_version_unsupported",
  schema_invalid: "skillpack.issue.schema_invalid",
  name_invalid: "skillpack.issue.name_invalid",
  tool_category_not_allowed: "skillpack.issue.tool_category_not_allowed",
  tool_name_invalid: "skillpack.issue.tool_name_invalid",
  tool_name_forbidden: "skillpack.issue.tool_name_forbidden",
};

/** 导出告警文案键（lib 只给结论码，文案只在本层）。 */
const EXPORT_WARNING_KEY: Record<PackExportWarning["code"], string> = {
  stripped_tool_fields: "skillpack.export.warn.strippedToolFields",
  stripped_prompt_lines: "skillpack.export.warn.strippedPromptLines",
  no_skills_selected: "skillpack.export.warn.noSkillsSelected",
  stripped_pack_fields: "skillpack.export.warn.strippedPackFields",
};

export interface SkillPackPanelProps {
  /** 既有 user-skill-store 里可导出的技能集合。 */
  skills: UserSkill[];
  /** 目标分类 id（既有分类概念）。 */
  categoryId: string;
  /** 导入成功后落盘（由宿主走既有 store；面板自己不写盘）。 */
  onImported?: (result: ImportResult) => void;
  /** 已安装 nbskill/1 技能包的宿主落点根（如 `<projectPath>/user-assets`）。 */
  bundleDestRoot?: string | null;
  /** 可选项目根目录，用于推导默认导出目标目录（`<projectPath>/.agents/skills`）。 */
  projectPath?: string | null;
  /** 外部刷新已安装 nbskill/1 技能包列表的递增令牌。 */
  bundleRefreshToken?: number;
  /** 受控已安装技能包列表（测试或宿主直传时跳过挂载期 IPC 拉取）。 */
  installedBundles?: readonly SkillBundleInstalledEntry[];
  /** 受控受信任发布者列表（测试或宿主直传时跳过挂载期 IPC 拉取）。 */
  trustedPublishers?: readonly TrustedPublisherKey[];
  /** 可选导出目录选择器覆盖（测试或宿主注入）。 */
  onPickExportDir?: () => Promise<string | null>;
  /** 非 Tauri 环境的默认导出目录覆盖。 */
  defaultExportDir?: string;
}

type DeclarativeExportStatus =
  | { kind: "success"; path: string; declarativeOnly: boolean }
  | { kind: "cancelled" }
  | null;

type DeclarativeErrorState = { message: string; detail: string } | null;

function formatPackExportWarning(
  warning: PackExportWarning,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (warning.code) {
    case "stripped_tool_fields":
    case "stripped_pack_fields":
      /* v8 ignore next -- 台账 SkillPackPanel.tsx：stripped_tool_fields / stripped_pack_fields 两个 code 在本组件里无法产生。组件固定调用 buildPack(skillsToExport, { name: "niko-skills", version: "2.0.0", schemaVersion: 2 })，不传 tools —— 而 stripped_tool_fields 只在 options.tools 非空且含凭据类键时产生（pack-export.ts）；stripped_pack_fields 需要 stripCredentialKeys(pack) 命中凭据类键名，但 pack 顶层键固定为 schemaVersion/kind/name/version/author/tools/prompts/trustLevel，均不含 CREDENTIAL_KEY_PARTS 任一片段。故此处只可能收到 stripped_prompt_lines / no_skills_selected */
      return t(EXPORT_WARNING_KEY[warning.code], { fields: warning.fields.join(", ") });
    case "stripped_prompt_lines":
      return t(EXPORT_WARNING_KEY[warning.code], { n: warning.n });
    default:
      return t(EXPORT_WARNING_KEY.no_skills_selected);
  }
}

function downloadSkillPack(exportPreview: ReturnType<typeof buildPack>) {
  const blob = new Blob([serializePack(exportPreview)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = exportPreview.fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

function useDeclarativeSkillBundles(options: {
  bundleDestRoot?: string | null;
  projectPath?: string | null;
  bundleRefreshToken?: number;
  installedBundles?: readonly SkillBundleInstalledEntry[];
  onPickExportDir?: () => Promise<string | null>;
  defaultExportDir?: string;
}) {
  const { t } = useTranslation();
  const { bundleDestRoot, projectPath, bundleRefreshToken, installedBundles, onPickExportDir, defaultExportDir } = options;
  const [bundles, setBundles] = useState<SkillBundleInstalledEntry[]>(() =>
    installedBundles ? [...installedBundles] : [],
  );
  const [loadingBundles, setLoadingBundles] = useState(false);
  const [attestations, setAttestations] = useState<Record<string, boolean>>({});
  const [reviewBusyDir, setReviewBusyDir] = useState<string | null>(null);
  const [exportBusyDir, setExportBusyDir] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState<DeclarativeExportStatus>(null);
  const [declarativeError, setDeclarativeError] = useState<DeclarativeErrorState>(null);

  useEffect(() => {
    if (installedBundles !== undefined) {
      setBundles([...installedBundles]);
      setLoadingBundles(false);
      return;
    }
    if (!bundleDestRoot || !isTauri()) {
      setBundles([]);
      setLoadingBundles(false);
      return;
    }
    let cancelled = false;
    setLoadingBundles(true);
    listInstalledSkillBundles(bundleDestRoot)
      .then((entries) => {
        if (!cancelled) setBundles(Array.isArray(entries) ? entries : []);
      })
      .catch((err) => {
        logger.warn("SkillPackPanel", "listInstalledSkillBundles failed", {
          bundleDestRoot,
          error: toErrorMessage(err),
        });
        if (!cancelled) setBundles([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingBundles(false);
      });
    return () => {
      cancelled = true;
    };
  }, [installedBundles, bundleDestRoot, bundleRefreshToken]);

  const handleUpdateReview = async (bundle: SkillBundleInstalledEntry, reviewed: boolean) => {
    if (reviewed && !attestations[bundle.installed_dir]) return;
    setReviewBusyDir(bundle.installed_dir);
    setDeclarativeError(null);
    try {
      const res = await setSkillBundleReviewStatus(bundle.installed_dir, reviewed, true);
      setBundles((prev) =>
        prev.map((item) =>
          item.installed_dir === bundle.installed_dir
            ? { ...item, trust_level: res.trust_level, reviewed_at: res.reviewed_at }
            : item,
        ),
      );
      if (!reviewed) {
        setAttestations((prev) => ({ ...prev, [bundle.installed_dir]: false }));
      }
    } catch (cause: unknown) {
      setDeclarativeError({
        message: t("skillbundle.declarative.reviewFailed"),
        detail: toErrorMessage(cause),
      });
    } finally {
      setReviewBusyDir(null);
    }
  };

  const handleExportDeclarative = async (bundle: SkillBundleInstalledEntry) => {
    const gate = canExportDeclarativeSkillMd({
      trustLevel: bundle.trust_level,
      integrityOk: bundle.integrity_ok,
    });
    if (bundle.trust_level !== SKILL_BUNDLE_TRUST_REVIEWED || !gate.canExport) return;
    setDeclarativeError(null);
    setExportStatus(null);

    let destDir: string | null = null;
    try {
      if (onPickExportDir) {
        destDir = await onPickExportDir();
      } else if (isTauri()) {
        destDir = await pickDirectory();
      } else {
        destDir =
          defaultExportDir ??
          (projectPath ? `${projectPath.replace(/[\\/]+$/, "")}/.agents/skills` : null);
      }
    } catch (cause: unknown) {
      setDeclarativeError({ message: t("skillbundle.declarative.exportFailed"), detail: toErrorMessage(cause) });
      return;
    }
    if (!destDir) {
      setExportStatus({ kind: "cancelled" });
      return;
    }

    setExportBusyDir(bundle.installed_dir);
    try {
      const res = await exportDeclarativeSkillMd(bundle.installed_dir, destDir, {
        trustLevel: bundle.trust_level,
      });
      setExportStatus({ kind: "success", path: res.skill_md_path, declarativeOnly: res.declarative_only });
    } catch (cause: unknown) {
      setDeclarativeError({ message: t("skillbundle.declarative.exportFailed"), detail: toErrorMessage(cause) });
    } finally {
      setExportBusyDir(null);
    }
  };

  return {
    bundles,
    loadingBundles,
    attestations,
    setAttestations,
    reviewBusyDir,
    exportBusyDir,
    exportStatus,
    declarativeError,
    handleUpdateReview,
    handleExportDeclarative,
  };
}

function SkillPackImportFeedback({ result }: { result: ImportResult | null }) {
  const { t } = useTranslation();
  if (!result) return null;
  if (!result.ok) {
    return (
      <ul role="alert" data-testid="skillpack-errors" className="text-xs text-destructive">
        {result.issues.map((issue) => (
          <li key={`${issue.code}:${issue.at}`} title={issue.detail}>
            {t(ISSUE_LABEL_KEY[issue.code])}
            {issue.at ? `（${issue.at}）` : ""}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <>
      <p data-testid="skillpack-import-result" className="text-xs">
        {t("skillpack.imported", {
          n: result.skills.length,
          level: t(TRUST_LABEL_KEY[result.trustLevel]),
        })}
      </p>
      {result.trustReclassified ? (
        <p data-testid="skillpack-trust-reclassified" className="text-xs text-warning-foreground">
          {t("skillpack.trustReclassified", {
            declared: t(TRUST_LABEL_KEY[result.trustReclassified.declared]),
            effective: t(TRUST_LABEL_KEY[result.trustReclassified.effective]),
          })}
        </p>
      ) : null}
    </>
  );
}

export function SkillSignatureBadge({
  signatureStatus,
  publisherVerified,
  publisherId,
  testId,
}: {
  signatureStatus?: string;
  publisherVerified?: boolean;
  publisherId?: string | null;
  testId: string;
}) {
  const { t } = useTranslation();
  const sigStatus = signatureStatus ?? "unsigned";
  let text: string;
  let className: string;
  if (sigStatus === "verified_trusted" && publisherVerified) {
    text = t("skillbundle.declarative.sigVerifiedTrusted", { publisher: publisherId ?? "" });
    className = "rounded border border-success/40 bg-success/10 px-1.5 py-0.5 text-success-foreground";
  } else if (sigStatus === "verified_untrusted_key") {
    text = t("skillbundle.declarative.sigVerifiedUntrustedKey", { publisher: publisherId ?? "" });
    className = "rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-warning-foreground";
  } else if (sigStatus === "revoked") {
    text = t("skillbundle.declarative.sigRevoked");
    className = "rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-destructive";
  } else if (sigStatus === "invalid") {
    text = t("skillbundle.declarative.sigInvalid");
    className = "rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-destructive";
  } else {
    text = t("skillbundle.declarative.sigUnsigned");
    className = "rounded border px-1.5 py-0.5 text-muted-foreground";
  }
  return (
    <span data-testid={testId} className={className}>
      {text}
    </span>
  );
}

function SkillBundleDeclarativeItem(props: {
  bundle: SkillBundleInstalledEntry;
  attested: boolean;
  isReviewBusy: boolean;
  isExportBusy: boolean;
  onToggleAttested: (checked: boolean) => void;
  onUpdateReview: (reviewed: boolean) => void;
  onExport: () => void;
}) {
  const { t } = useTranslation();
  const { bundle, attested, isReviewBusy, isExportBusy, onToggleAttested, onUpdateReview, onExport } = props;
  const isReviewed = bundle.trust_level === SKILL_BUNDLE_TRUST_REVIEWED;
  const gate = canExportDeclarativeSkillMd({
    trustLevel: bundle.trust_level,
    integrityOk: bundle.integrity_ok,
  });
  const exportAllowed = isReviewed && gate.canExport;
  const safeVersionSlug = bundle.version.replace(/[^a-zA-Z0-9_-]/g, "_");
  const disabledHintId = `skillbundle-export-disabled-hint-${bundle.id}-${safeVersionSlug}`;

  return (
    <li
      data-testid={`skillbundle-item-${bundle.id}`}
      className="space-y-2 rounded border p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{bundle.name}</span>
          <span className="font-mono text-muted-foreground">v{bundle.version}</span>
          <span className="text-muted-foreground">
            {t("skillbundle.declarative.fileCount", { count: bundle.file_count })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <SkillSignatureBadge
            signatureStatus={bundle.signature_status}
            publisherVerified={bundle.publisher_verified}
            publisherId={bundle.publisher_id}
            testId={`skillbundle-sig-badge-${bundle.id}`}
          />
          <span
            data-testid={`skillbundle-trust-badge-${bundle.id}`}
            className={
              isReviewed
                ? "rounded border border-success/40 bg-success/10 px-1.5 py-0.5 text-success-foreground"
                : "rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-warning-foreground"
            }
          >
            {isReviewed
              ? t("skillbundle.declarative.trustReviewed")
              : t("skillbundle.declarative.trustUntrusted")}
          </span>
        </div>
      </div>

      {!isReviewed ? (
        <div className="space-y-1.5">
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              data-testid={`skillbundle-review-checkbox-${bundle.id}`}
              checked={attested}
              disabled={isReviewBusy}
              onChange={(e) => onToggleAttested(e.target.checked)}
            />
            <span>{t("skillbundle.declarative.reviewAttestation")}</span>
          </label>
          <button
            type="button"
            data-testid={`skillbundle-mark-reviewed-${bundle.id}`}
            disabled={!attested || isReviewBusy}
            onClick={() => onUpdateReview(true)}
            className="rounded border px-2 py-1 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("skillbundle.declarative.markReviewedBtn")}
          </button>
        </div>
      ) : (
        <div>
          <button
            type="button"
            data-testid={`skillbundle-revoke-review-${bundle.id}`}
            disabled={isReviewBusy}
            onClick={() => onUpdateReview(false)}
            className="rounded border px-2 py-1 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("skillbundle.declarative.revokeReviewBtn")}
          </button>
        </div>
      )}

      <div className="space-y-1">
        <button
          type="button"
          data-testid={`skillbundle-export-skillmd-${bundle.id}`}
          disabled={!exportAllowed || isExportBusy}
          aria-disabled={!exportAllowed || isExportBusy}
          aria-describedby={!exportAllowed ? disabledHintId : undefined}
          onClick={onExport}
          className="rounded border px-2 py-1 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isExportBusy
            ? t("skillbundle.declarative.exporting")
            : t("skillbundle.declarative.exportBtn")}
        </button>
        {!exportAllowed ? (
          <p
            id={disabledHintId}
            data-testid={`skillbundle-export-disabled-hint-${bundle.id}`}
            className="text-muted-foreground"
          >
            {t("skillbundle.declarative.exportDisabledHint")}
          </p>
        ) : null}
      </div>
    </li>
  );
}

function SkillBundleDeclarativeSection(props: {
  state: ReturnType<typeof useDeclarativeSkillBundles>;
}) {
  const { t } = useTranslation();
  const { state } = props;
  const { bundles, loadingBundles, attestations, setAttestations, reviewBusyDir, exportBusyDir, exportStatus, declarativeError } = state;

  return (
    <section data-testid="skillbundle-declarative-section" className="space-y-2 border-t pt-3">
      <div className="space-y-0.5">
        <h3 className="text-sm font-semibold">{t("skillbundle.declarative.sectionTitle")}</h3>
        <p className="text-xs text-muted-foreground">{t("skillbundle.declarative.sectionHint")}</p>
      </div>

      {exportStatus ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="skillbundle-export-status"
          className="space-y-1 rounded border border-success/40 bg-success/10 p-2 text-xs"
        >
          {exportStatus.kind === "cancelled" ? (
            <p>{t("skillbundle.declarative.exportCancelled")}</p>
          ) : (
            <>
              <p className="break-all">
                {t("skillbundle.declarative.exportSuccess", { path: exportStatus.path })}
              </p>
              {exportStatus.declarativeOnly ? (
                <span
                  data-testid="skillbundle-zero-script-badge"
                  className="inline-block rounded border border-success/40 bg-background px-1.5 py-0.5 text-[0.6875rem] font-medium"
                >
                  {t("skillbundle.declarative.zeroScriptBadge")}
                </span>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {declarativeError ? (
        <div
          role="alert"
          data-testid="skillbundle-declarative-error"
          className="rounded border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive"
        >
          <div>{declarativeError.message}</div>
          <details className="mt-1 opacity-80">
            <summary className="cursor-pointer">{t("skillbundle.import.diagnostics")}</summary>
            <span className="font-mono text-[0.6875rem] break-all">{declarativeError.detail}</span>
          </details>
        </div>
      ) : null}

      {loadingBundles ? (
        <p className="text-xs text-muted-foreground">{t("skillbundle.declarative.loading")}</p>
      ) : bundles.length === 0 ? (
        <p data-testid="skillbundle-declarative-empty" className="text-xs text-muted-foreground">
          {t("skillbundle.declarative.empty")}
        </p>
      ) : (
        <ul className="space-y-2">
          {bundles.map((bundle) => (
            <SkillBundleDeclarativeItem
              key={bundle.installed_dir}
              bundle={bundle}
              attested={Boolean(attestations[bundle.installed_dir])}
              isReviewBusy={reviewBusyDir === bundle.installed_dir}
              isExportBusy={exportBusyDir === bundle.installed_dir}
              onToggleAttested={(checked) =>
                setAttestations((prev) => ({ ...prev, [bundle.installed_dir]: checked }))
              }
              onUpdateReview={(reviewed) => void state.handleUpdateReview(bundle, reviewed)}
              onExport={() => void state.handleExportDeclarative(bundle)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

async function importSkillPackFile(
  file: File,
  categoryId: string,
  t: ReturnType<typeof useTranslation>["t"],
  onImported?: (result: ImportResult) => void,
): Promise<ImportResult> {
  // 读取也可能失败（权限/磁盘）；旧实现把它留在 try 之外，调用处的 void 会吞掉 rejection。
  let text: string;
  try {
    text = await file.text();
  } catch (err) {
    logger.warn("SkillPackPanel", "read skill pack file failed", {
      fileName: file.name,
      error: toErrorMessage(err),
    });
    return {
      ok: false,
      issues: [{ code: "schema_invalid", at: "", detail: t("skillpack.issueDetail.readFailed") }],
    };
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    logger.warn("SkillPackPanel", "parse skill pack JSON failed", {
      fileName: file.name,
      error: toErrorMessage(err),
    });
    return {
      ok: false,
      issues: [{ code: "schema_invalid", at: "", detail: t("skillpack.issueDetail.invalidJson") }],
    };
  }
  const imported = importNbskillPack(parsed, { categoryId });
  if (imported.ok) {
    // 描述文案在 UI 层生成：lib 不得产出用户可见自然语言；v2 包若自带描述则优先保留。
    const level = t(TRUST_LABEL_KEY[imported.trustLevel]);
    onImported?.({
      ...imported,
      skills: imported.skills.map((skill) => ({
        ...skill,
        description: skill.description.trim()
          ? skill.description
          : t("skillpack.importedDescription", {
              name: imported.packName,
              version: imported.packVersion,
              level,
            }),
      })),
    });
  }
  return imported;
}

function SkillPackToolbar(props: {
  totalCount: number;
  customCount: number;
  selectedCount: number;
  exportScope: "all" | "custom" | "selected";
  inputRef: React.RefObject<HTMLInputElement | null>;
  onExport: () => void;
  onChangeScope: (scope: "all" | "custom" | "selected") => void;
  onFileSelected: (file: File) => void;
}) {
  const { t } = useTranslation();
  const { totalCount, customCount, selectedCount, exportScope, inputRef, onExport, onChangeScope, onFileSelected } = props;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" data-testid="skillpack-export" onClick={onExport}>
        {t("skillpack.export")}
      </button>
      <button type="button" data-testid="skillpack-import" onClick={() => inputRef.current?.click()}>
        {t("skillpack.import")}
      </button>
      <div className="ml-auto flex items-center gap-1 text-xs">
        <button
          type="button"
          data-testid="skillpack-scope-all"
          className={`min-h-6 rounded border px-2 py-1 ${exportScope === "all" ? "bg-primary text-primary-foreground" : "hover:bg-accent"}`}
          onClick={() => onChangeScope("all")}
        >
          {t("components.skills.skillPackPanel.scopeAll", { count: totalCount })}
        </button>
        <button
          type="button"
          data-testid="skillpack-scope-custom"
          className={`min-h-6 rounded border px-2 py-1 ${exportScope === "custom" ? "bg-primary text-primary-foreground" : "hover:bg-accent"}`}
          onClick={() => onChangeScope("custom")}
        >
          {t("components.skills.skillPackPanel.scopeCustom", { count: customCount })}
        </button>
        <button
          type="button"
          data-testid="skillpack-scope-selected"
          className={`min-h-6 rounded border px-2 py-1 ${exportScope === "selected" ? "bg-primary text-primary-foreground" : "hover:bg-accent"}`}
          onClick={() => onChangeScope("selected")}
        >
          {t("components.skills.skillPackPanel.scopeSelected", { count: selectedCount })}
        </button>
      </div>
      <input
        ref={inputRef}
        type="file"
        hidden
        accept={NBSKILL_PACK_EXTENSION}
        data-testid="skillpack-file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onFileSelected(file);
        }}
      />
    </div>
  );
}

/**
 * 技能包面板（F-006 + Phase 3 人工复核与声明式 SKILL.md 单向导出）：
 * 导出 / 导入 / 逐条信任徽标 / 非法分类错误列表 / nbskill/1 人工复核门与单向声明式导出。
 *
 * 无托管市场、无账号绑定、无任何网络请求：导入靠本地文件选择，导出靠本地 Blob 下载或本地目录导出。
 * 默认没有任何写入动作——落盘由宿主经既有 `user-skill-store` 或显式人工确认的本地 IPC 完成。
 */
export function SkillPackPanel({
  skills,
  categoryId,
  onImported,
  bundleDestRoot,
  projectPath,
  bundleRefreshToken,
  installedBundles,
  trustedPublishers,
  onPickExportDir,
  defaultExportDir,
}: SkillPackPanelProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [exportScope, setExportScope] = useState<"all" | "custom" | "selected">("all");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const showDeclarativeSection = installedBundles !== undefined || Boolean(bundleDestRoot);
  const declarativeState = useDeclarativeSkillBundles({
    bundleDestRoot,
    projectPath,
    bundleRefreshToken,
    installedBundles,
    onPickExportDir,
    defaultExportDir,
  });

  const skillsToExport = useMemo(() => {
    if (exportScope === "custom") return skills.filter((s) => s.source !== "built-in");
    if (exportScope === "selected") return skills.filter((s) => selectedIds.has(s.id));
    return skills;
  }, [skills, exportScope, selectedIds]);

  const exportPreview = useMemo(
    () => buildPack(skillsToExport, { name: "niko-skills", version: "2.0.0", schemaVersion: 2 }),
    [skillsToExport],
  );

  const toggleSkillSelection = (skillId: string) => {
    setExportScope("selected");
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(skillId)) next.delete(skillId);
      else next.add(skillId);
      return next;
    });
  };

  const badges: { level: TrustLevel; count: number }[] = useMemo(() => {
    const counts = new Map<TrustLevel, number>();
    for (const level of TRUST_LEVELS) counts.set(level, 0);
    if (result?.ok) {
      counts.set(result.trustLevel, (counts.get(result.trustLevel) ?? 0) + result.skills.length);
    }
    return TRUST_LEVELS.map((level) => ({ level, count: counts.get(level) ?? 0 }));
  }, [result]);

  const handleFile = async (file: File) => {
    setResult(await importSkillPackFile(file, categoryId, t, onImported));
  };

  return (
    <section data-testid="skill-pack-panel" className="flex h-full flex-col gap-3 p-4">
      <header className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">{t("skillpack.title")}</h2>
        <span className="text-xs opacity-70">{t("skillpack.skillCount", { n: skills.length })}</span>
      </header>

      <SkillPackToolbar
        totalCount={skills.length}
        customCount={skills.filter((s) => s.source !== "built-in").length}
        selectedCount={selectedIds.size}
        exportScope={exportScope}
        inputRef={inputRef}
        onExport={() => downloadSkillPack(exportPreview)}
        onChangeScope={setExportScope}
        onFileSelected={(file) => { void handleFile(file); }}
      />

      {exportPreview.warnings.length > 0 ? (
        <ul className="text-xs text-warning-foreground" data-testid="skillpack-export-warnings">
          {exportPreview.warnings.map((warning) => (
            <li
              key={`${warning.code}:${"fields" in warning ? warning.fields.join(",") : "n" in warning ? warning.n : ""}`}
            >
              {formatPackExportWarning(warning, t)}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex gap-2" data-testid="skillpack-trust-badges">
        {badges.map((badge) => (
          <span
            key={badge.level}
            data-testid={`skillpack-badge-${badge.level}`}
            className="rounded border px-2 py-0.5 text-xs"
            title={t(
              mayEnterCanonTruth(badge.level)
                ? "skillpack.badge.mayEnterTruth"
                : "skillpack.badge.notTruthEligible",
            )}
          >
            {t("skillpack.trustLevel")}: {t(TRUST_LABEL_KEY[badge.level])} ({badge.count})
          </span>
        ))}
      </div>

      <ul className="grid flex-1 grid-cols-1 gap-1.5 overflow-auto text-xs sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4" data-testid="skillpack-skills">
        {skills.map((skill) => {
          const checked = exportScope === "all"
            ? true
            : exportScope === "custom"
              ? skill.source !== "built-in"
              : selectedIds.has(skill.id);
          const displayName = resolveBuiltinWritingSkillDisplayName(skill, t);
          return (
            <li key={skill.id} className="font-mono">
              <label className="flex min-h-6 cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleSkillSelection(skill.id)}
                  aria-label={t("components.skills.skillPackPanel.selectExportAria", { name: displayName })}
                  className="h-3.5 w-3.5 accent-primary"
                />
                <span>{displayName}</span>
              </label>
            </li>
          );
        })}
      </ul>

      <SkillPackImportFeedback result={result} />

      {showDeclarativeSection ? <SkillBundleDeclarativeSection state={declarativeState} /> : null}
      {showDeclarativeSection || trustedPublishers !== undefined ? (
        <SkillTrustedPublishersSection
          bundleDestRoot={bundleDestRoot}
          refreshToken={bundleRefreshToken}
          initialPublishers={trustedPublishers}
        />
      ) : null}
    </section>
  );
}

export default SkillPackPanel;
