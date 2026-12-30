import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { buildCanonEdgeFilter, queryCanonEdges } from "@/lib/novel/canon"
import { applyBatchReplace, isGateDenied, isGateRequireConfirm, isTransactionRolledBack, preflightCanonEdgeGate, previewBatchReplace } from "@/lib/novel/review"
import type { PreWriteGateCode } from "@/lib/novel/canon"
import type { ReplaceRule } from "@/lib/novel/review"
import { assessSafety, changedFilesOnly, summarize } from "@/lib/novel/review"
import type { DiffSummary, FileDiffModel, SafetyIssue, SafetyIssueCode } from "@/lib/novel/review"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store";

import {
  applySelectiveBatchReplace,
  buildChangeKey,
  collectProjectMarkdownFiles,
  compileBatchReplaceRegex,
  extractVolumeGroups,
  filterExcludedDiffs,
  groupFileDiffsByDirectory,
  hasPartialLineExclusion,
  previewRegexBatchReplace,
  resolveScopeTargetFiles,
  type BatchReplaceScope,
} from "./batch-replace-scope-helper";

export interface BatchReplacePanelProps {
  /** 当前项目根路径。 */
  projectPath: string;
  /** 预选目标（项目相对路径）。 */
  targets: string[];
  /** 可选项目内全部候选 Markdown 文件（项目相对路径），用于全书/分卷/设定库范围切换。 */
  projectFiles?: string[];
}

type Phase = "idle" | "previewed" | "applied" | "confirm" | "denied" | "rolledback" | "error";

interface StatusState {
  phase: Phase;
  text: string;
}

/**
 * 安全结论码 → i18n 键。
 *
 * 文案只在面板层（本仓 UI 一律中文，英文诊断串会直接暴露给用户）；
 * `diff-model.ts` 只产出结论码，两边各守自己那一层。
 */
const REASON_LABEL_KEY: Record<SafetyIssueCode, string> = {
  empty_find_text: "batchreplace.reason.empty_find_text",
  no_target_files: "batchreplace.reason.no_target_files",
  too_many_files: "batchreplace.reason.too_many_files",
  unsafe_path: "batchreplace.reason.unsafe_path",
  nothing_to_replace: "batchreplace.reason.nothing_to_replace",
};

/** 写前门结论码 → i18n 键（lib 只产出码 + 诊断串，文案在本层）。 */
const CANON_GATE_LABEL_KEY: Record<PreWriteGateCode, string> = {
  block_endpoint_conflict: "batchreplace.canonGate.block",
  warn_temporal_advance: "batchreplace.canonGate.warn",
  duplicate_digest_overlap: "batchreplace.canonGate.duplicate",
};

/** 既有 canon 事实快照（仅写前门需要的字段）。 */
interface CanonEdgeSnapshot {
  id: string;
  sourceId: string;
  targetId: string;
  predicate: string;
  validAt?: number | null;
  invalidAt?: number | null;
}

/**
 * 批量替换面板（F-007）。
 *
 * 流程固定为「预览 → 写前门预检 → 提交」：预览只读；提交前拿**真实的既有 canon
 * 事实**跑写前门（旧实现恒传空数组，门永远不会命中，UI 却在宣称已检查）。
 *
 * 诚实的边界（实机核实）：
 *  - 写前门模式读 `NovelConfig.preWriteGateMode`（设置体系 / `.niko-buddy/novel-config.json`，
 *    与写路径 canon-dual-write 同一真源）：默认 `warn` 观察模式，BLOCK 级冲突会**降级为提示**；
 *    只有显式切到 `block` 才会真的禁用提交（`disabled` 分支保留即该模式的落地）；
 *    面板始终显示当前生效模式（观察/拦截），不让用户误以为一直在被保护；
 *  - 既有事实读不出来时门未评估，UI 显示“未评估（不等于通过）”，绝不显示为通过。
 *
 * 本面板自己不做任何文件写入。
 */
async function executeBatchReplaceApply(params: {
  projectPath: string;
  targets: string[];
  files: FileDiffModel[];
  excludedKeys: ReadonlySet<string>;
  rule: ReplaceRule;
  useRegex: boolean;
}): Promise<{ totalReplacements: number; totalDrafts: number }> {
  const { projectPath, targets, files, excludedKeys, rule, useRegex } = params;
  const activeFiles = filterExcludedDiffs(files, excludedKeys).filter((file) => file.replacements > 0);
  const fullFilesForIpc: string[] = [];
  const selectiveFiles: FileDiffModel[] = [];
  for (const file of files) {
    const filtered = activeFiles.find((item) => item.path === file.path);
    if (!filtered || filtered.replacements === 0) continue;
    if (useRegex || hasPartialLineExclusion(file, excludedKeys)) selectiveFiles.push(file);
    else fullFilesForIpc.push(file.path);
  }
  let totalReplacements = 0;
  let totalDrafts = 0;
  if (fullFilesForIpc.length > 0 || (selectiveFiles.length === 0 && !useRegex)) {
    const ipcTargets = fullFilesForIpc.length > 0 ? fullFilesForIpc : targets;
    const report = await applyBatchReplace({ projectPath, files: ipcTargets, rule });
    totalReplacements += report.total_replacements;
    totalDrafts += report.drafts.length;
  }
  if (selectiveFiles.length > 0) {
    const selective = await applySelectiveBatchReplace({
      projectPath,
      files: selectiveFiles,
      rule,
      useRegex,
      excludedKeys,
    });
    totalReplacements += selective.totalReplacements;
  }
  return { totalReplacements, totalDrafts };
}

async function fetchCanonEdgesForBatchReplace(
  projectPath: string,
  find: string,
): Promise<{ ok: true; edges: CanonEdgeSnapshot[] } | { ok: false }> {
  if (find.trim().length === 0) return { ok: true, edges: [] };
  try {
    const facts = await queryCanonEdges(
      projectPath,
      buildCanonEdgeFilter({ predicates: ["replaced_by"], entityIds: [find] }),
    );
    return {
      ok: true,
      edges: facts.map((fact) => ({
        id: fact.id,
        sourceId: fact.sourceId,
        targetId: fact.targetId,
        predicate: fact.predicate,
        validAt: fact.validAt ?? null,
        invalidAt: fact.invalidAt ?? null,
      })),
    };
  } catch (err) {
    logger.warn("BatchReplacePanel", "queryCanonEdges failed", {
      projectPath,
      error: toErrorMessage(err),
    });
    return { ok: false };
  }
}

function resolveBatchReplaceApplyErrorStatus(
  error: unknown,
  t: ReturnType<typeof useTranslation>["t"],
): StatusState {
  if (isGateRequireConfirm(error)) return { phase: "confirm", text: t("batchreplace.apply.confirm") };
  if (isTransactionRolledBack(error)) return { phase: "rolledback", text: t("batchreplace.transaction.rollback") };
  return { phase: isGateDenied(error) ? "denied" : "error", text: String(error) };
}

function useBatchReplaceWorkflow(params: {
  projectPath: string;
  targets: string[];
  find: string;
  replace: string;
  rule: ReplaceRule;
  useRegex: boolean;
  scopeKey: string;
  t: ReturnType<typeof useTranslation>["t"];
}) {
  const { projectPath, targets, find, replace, rule, useRegex, scopeKey, t } = params;
  const [files, setFiles] = useState<FileDiffModel[]>([]);
  const [excludedKeys, setExcludedKeys] = useState<Set<string>>(() => new Set());
  const [status, setStatus] = useState<StatusState>({ phase: "idle", text: "" });
  const [previewed, setPreviewed] = useState(false);
  const [existingEdges, setExistingEdges] = useState<CanonEdgeSnapshot[] | null>(null);
  const [canonGateState, setCanonGateState] = useState<"idle" | "checking" | "ready" | "failed">("idle");
  const previewSeqRef = useRef(0);

  // #165.2 + #176.1: 查找词、替换词、项目或匹配选项/范围变化时立即作废旧预览与排除集合
  useEffect(() => {
    previewSeqRef.current += 1;
    setFiles([]);
    setExcludedKeys(new Set());
    setPreviewed(false);
    setExistingEdges(null);
    setCanonGateState("idle");
    setStatus({ phase: "idle", text: "" });
  }, [find, replace, projectPath, rule.caseSensitive, useRegex, scopeKey]);

  const formatSummaryText = useCallback(
    (value: DiffSummary) =>
      value.totalReplacements === 0
        ? t("batchreplace.summary.none")
        : t("batchreplace.summary.count", {
            replacements: value.totalReplacements,
            files: value.changedFiles,
            lines: value.touchedLines,
          }),
    [t],
  );

  const runPreview = async () => {
    const seq = ++previewSeqRef.current;
    setExcludedKeys(new Set());
    setPreviewed(true);
    setCanonGateState(find.trim().length > 0 ? "checking" : "ready");
    const edgeOutcome = await fetchCanonEdgesForBatchReplace(projectPath, find);
    if (previewSeqRef.current !== seq) return;
    setExistingEdges(edgeOutcome.ok ? edgeOutcome.edges : null);
    setCanonGateState(edgeOutcome.ok ? "ready" : "failed");
    try {
      const diffs = useRegex
        ? await previewRegexBatchReplace({
            projectPath, files: targets, pattern: find, replace, caseSensitive: Boolean(rule.caseSensitive),
          })
        : await previewBatchReplace({ projectPath, files: targets, rule });
      if (previewSeqRef.current !== seq) return;
      setFiles(diffs);
      setStatus({ phase: "previewed", text: formatSummaryText(summarize(diffs)) });
    } catch (error) {
      if (previewSeqRef.current !== seq) return;
      setFiles([]);
      setStatus({ phase: "error", text: String(error) });
    }
  };

  const toggleChangeExcluded = useCallback((filePath: string, line: number) => {
    const key = buildChangeKey(filePath, line);
    setExcludedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleFileExcluded = useCallback((file: FileDiffModel) => {
    const keys = file.changes.map((change) => buildChangeKey(file.path, change.line));
    if (keys.length === 0) return;
    setExcludedKeys((prev) => {
      const next = new Set(prev);
      const allExcluded = keys.every((key) => next.has(key));
      for (const key of keys) {
        if (allExcluded) next.delete(key);
        else next.add(key);
      }
      return next;
    });
  }, []);

  const runApply = async () => {
    try {
      const { totalReplacements, totalDrafts } = await executeBatchReplaceApply({
        projectPath, targets, files, excludedKeys, rule, useRegex,
      });
      setStatus({
        phase: "applied",
        text: t("batchreplace.status.applied", { replacements: totalReplacements, drafts: totalDrafts }),
      });
    } catch (error) {
      setStatus(resolveBatchReplaceApplyErrorStatus(error, t));
    }
  };

  return {
    files, excludedKeys, status, previewed, existingEdges, canonGateState,
    formatSummaryText, runPreview, runApply, toggleChangeExcluded, toggleFileExcluded,
  };
}

function BatchReplaceGroupedPreview({
  groups,
  excludedKeys,
  onToggleFile,
  onToggleChange,
  t,
}: {
  groups: ReturnType<typeof groupFileDiffsByDirectory>;
  excludedKeys: ReadonlySet<string>;
  onToggleFile: (file: FileDiffModel) => void;
  onToggleChange: (filePath: string, line: number) => void;
  t: ReturnType<typeof useTranslation>["t"];
}) {
  return (
    <div data-testid="batchreplace-files" className="flex-1 space-y-2 overflow-auto text-xs">
      {groups.map(({ group, files: groupFiles }) => (
        <div key={group} data-testid={`batchreplace-group-${group}`} className="rounded border border-border/70 p-2">
          <div className="mb-1 text-[0.6875rem] font-medium text-muted-foreground">
            {t("batchreplace.preview.groupLabel", { group, count: groupFiles.length })}
          </div>
          <ul className="space-y-1.5">
            {groupFiles.map((file) => {
              const keptCount = file.changes.filter(
                (change) => !excludedKeys.has(buildChangeKey(file.path, change.line)),
              ).length;
              const allExcluded = file.changes.length > 0 && keptCount === 0;
              return (
                <li key={file.path} className="space-y-1 rounded bg-muted/20 p-1.5">
                  <label className="flex items-center gap-1.5 font-mono">
                    <input
                      type="checkbox"
                      data-testid={`batchreplace-file-toggle-${file.path}`}
                      checked={!allExcluded}
                      onChange={() => onToggleFile(file)}
                    />
                    <span className={allExcluded ? "line-through opacity-50" : undefined}>
                      {file.path} · {file.replacements}
                    </span>
                  </label>
                  {file.changes.length > 0 ? (
                    <ul className="space-y-0.5 pl-5">
                      {file.changes.map((change) => {
                        const excluded = excludedKeys.has(buildChangeKey(file.path, change.line));
                        return (
                          <li key={`${file.path}:${change.line}`} className="flex items-start gap-1.5">
                            <input
                              type="checkbox"
                              data-testid={`batchreplace-change-toggle-${file.path}:${change.line}`}
                              aria-label={t("batchreplace.preview.toggleLineAria", {
                                path: file.path,
                                line: change.line,
                              })}
                              checked={!excluded}
                              onChange={() => onToggleChange(file.path, change.line)}
                            />
                            <div className={`min-w-0 flex-1 font-mono text-[0.6875rem] ${excluded ? "opacity-45 line-through" : ""}`}>
                              <span className="mr-1 text-muted-foreground">L{change.line}</span>
                              <span className="text-destructive/80">{change.before}</span>
                              <span className="mx-1 text-muted-foreground">→</span>
                              <span className="text-success-foreground">{change.after}</span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

function BatchReplaceScopeBar({
  scope,
  volumeGroups,
  effectiveVolume,
  caseSensitive,
  useRegex,
  onScopeChange,
  onVolumeChange,
  onCaseSensitiveChange,
  onUseRegexChange,
  t,
}: {
  scope: BatchReplaceScope;
  volumeGroups: string[];
  effectiveVolume: string;
  caseSensitive: boolean;
  useRegex: boolean;
  onScopeChange: (next: BatchReplaceScope) => void;
  onVolumeChange: (next: string) => void;
  onCaseSensitiveChange: (next: boolean) => void;
  onUseRegexChange: (next: boolean) => void;
  t: ReturnType<typeof useTranslation>["t"];
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <label className="flex items-center gap-1">
        <span className="text-muted-foreground">{t("batchreplace.scope.label")}</span>
        <select
          data-testid="batchreplace-scope"
          aria-label={t("batchreplace.scope.label")}
          className="rounded border bg-background px-2 py-1 text-xs"
          value={scope}
          onChange={(e) => onScopeChange(e.target.value as BatchReplaceScope)}
        >
          <option value="current">{t("batchreplace.scope.current")}</option>
          <option value="all">{t("batchreplace.scope.all")}</option>
          <option value="volume" disabled={volumeGroups.length === 0}>{t("batchreplace.scope.volume")}</option>
          <option value="world">{t("batchreplace.scope.world")}</option>
        </select>
      </label>
      {scope === "volume" && volumeGroups.length > 0 ? (
        <select
          data-testid="batchreplace-volume"
          aria-label={t("batchreplace.scope.volumeSelectAria")}
          className="rounded border bg-background px-2 py-1 text-xs"
          value={effectiveVolume}
          onChange={(e) => onVolumeChange(e.target.value)}
        >
          {volumeGroups.map((group) => (
            <option key={group} value={group}>{group}</option>
          ))}
        </select>
      ) : null}
      <label className="inline-flex cursor-pointer items-center gap-1">
        <input
          type="checkbox"
          data-testid="batchreplace-case-sensitive"
          checked={caseSensitive}
          onChange={(e) => onCaseSensitiveChange(e.target.checked)}
        />
        <span>{t("batchreplace.options.caseSensitive")}</span>
      </label>
      <label className="inline-flex cursor-pointer items-center gap-1">
        <input
          type="checkbox"
          data-testid="batchreplace-regex"
          checked={useRegex}
          onChange={(e) => onUseRegexChange(e.target.checked)}
        />
        <span>{t("batchreplace.options.regex")}</span>
      </label>
    </div>
  );
}

function BatchReplaceCanonGateNotice({
  previewed,
  hasFiles,
  canonGateState,
  canonGate,
  preWriteGateMode,
  t,
}: {
  previewed: boolean;
  hasFiles: boolean;
  canonGateState: "idle" | "checking" | "ready" | "failed";
  canonGate: ReturnType<typeof preflightCanonEdgeGate> | null;
  preWriteGateMode: "warn" | "block";
  t: ReturnType<typeof useTranslation>["t"];
}) {
  if (!previewed || !hasFiles) return null;
  const statusText =
    canonGateState === "failed"
      ? t("batchreplace.canonGate.unavailable")
      : canonGateState === "checking"
        ? t("batchreplace.canonGate.checking")
        : `${t("batchreplace.canonGate.label")}（${preWriteGateMode}）：${canonGate?.state ?? "PASS"}`;
  const hasConflict = Boolean(canonGate && canonGate.state !== "PASS");
  return (
    <>
      <p
        data-testid="batchreplace-canon-gate-state"
        data-state={canonGateState === "failed" ? "unevaluated" : (canonGate?.state ?? "checking")}
        data-mode={preWriteGateMode}
        className="text-xs opacity-70"
      >
        {statusText}
      </p>
      {hasConflict && canonGate ? (
        <>
          <ul data-testid="batchreplace-canon-gate" className="text-xs text-warning-foreground">
            {canonGate.conflicts.map((conflict) => (
              <li key={`${conflict.newEdgeId}-${conflict.code}`} title={conflict.reason}>
                {t(CANON_GATE_LABEL_KEY[conflict.code])}
              </li>
            ))}
          </ul>
          <p data-testid="batchreplace-canon-gate-advisory" data-mode={preWriteGateMode} className="text-xs opacity-70">
            {preWriteGateMode === "block"
              ? t("batchreplace.canonGate.advisoryBlock")
              : t("batchreplace.canonGate.advisory")}
          </p>
        </>
      ) : null}
    </>
  );
}

export function BatchReplacePanel({ projectPath, targets, projectFiles }: BatchReplacePanelProps) {
  const { t } = useTranslation();
  const [find, setFind] = useState("");
  const [replace, setReplace] = useState("");
  const [scope, setScope] = useState<BatchReplaceScope>("current");
  const [selectedVolume, setSelectedVolume] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const storeFileTree = useWikiStore((s) => s.fileTree);
  const preWriteGateMode = useWikiStore((s) =>
    s.novelConfig.preWriteGateMode === "block" ? "block" : "warn",
  );
  const availableProjectFiles = useMemo(
    () => (projectFiles?.length ? projectFiles : collectProjectMarkdownFiles(storeFileTree, projectPath)),
    [projectFiles, projectPath, storeFileTree],
  );
  const volumeGroups = useMemo(() => extractVolumeGroups(availableProjectFiles), [availableProjectFiles]);
  const effectiveVolume = selectedVolume && volumeGroups.includes(selectedVolume) ? selectedVolume : (volumeGroups[0] ?? "");
  const effectiveTargets = useMemo(
    () => resolveScopeTargetFiles({ scope, selectedVolume: effectiveVolume, targets, projectFiles: availableProjectFiles }),
    [availableProjectFiles, effectiveVolume, scope, targets],
  );
  const regexCheck = useMemo(
    () => (useRegex ? compileBatchReplaceRegex(find, caseSensitive) : { regex: null, error: null }),
    [caseSensitive, find, useRegex],
  );
  const rule: ReplaceRule = useMemo(() => ({ find, replace, caseSensitive }), [caseSensitive, find, replace]);
  const scopeKey = `${scope}:${effectiveVolume}:${effectiveTargets.join("|")}`;
  const {
    files, excludedKeys, status, previewed, existingEdges, canonGateState,
    formatSummaryText, runPreview, runApply, toggleChangeExcluded, toggleFileExcluded,
  } = useBatchReplaceWorkflow({ projectPath, targets: effectiveTargets, find, replace, rule, useRegex, scopeKey, t });
  const effectiveFiles = useMemo(() => filterExcludedDiffs(files, excludedKeys), [excludedKeys, files]);
  const groupedChanged = useMemo(() => groupFileDiffsByDirectory(changedFilesOnly(files)), [files]);
  const summary = useMemo(() => summarize(effectiveFiles), [effectiveFiles]);
  const safety = useMemo(() => assessSafety(effectiveFiles, find), [effectiveFiles, find]);
  const canonGate = useMemo(
    () => (effectiveFiles.length > 0 && existingEdges !== null ? preflightCanonEdgeGate(effectiveFiles, rule, existingEdges, { mode: preWriteGateMode }) : null),
    [effectiveFiles, rule, existingEdges, preWriteGateMode],
  );
  const formatReason = useCallback(
    (issue: SafetyIssue) => (issue.detail ? t(REASON_LABEL_KEY[issue.code], { detail: issue.detail }) : t(REASON_LABEL_KEY[issue.code])),
    [t],
  );
  const applyDisabled = !previewed || !safety.ok || Boolean(regexCheck.error) || canonGateState === "checking" || canonGate?.state === "BLOCK";

  return (
    <section data-testid="batch-replace-panel" className="flex h-full flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{t("batchreplace.preview.title")}</h2>
        <BatchReplaceScopeBar
          scope={scope} volumeGroups={volumeGroups} effectiveVolume={effectiveVolume}
          caseSensitive={caseSensitive} useRegex={useRegex}
          onScopeChange={setScope} onVolumeChange={setSelectedVolume}
          onCaseSensitiveChange={setCaseSensitive} onUseRegexChange={setUseRegex} t={t}
        />
      </div>

      <div className="flex flex-wrap gap-2">
        <input className="rounded border px-2 py-1 text-sm" data-testid="batchreplace-find" placeholder={t("batchreplace.find.label")} value={find} onChange={(e) => setFind(e.target.value)} />
        <input className="rounded border px-2 py-1 text-sm" data-testid="batchreplace-replace" placeholder={t("batchreplace.replace.label")} value={replace} onChange={(e) => setReplace(e.target.value)} />
        <button type="button" data-testid="batchreplace-preview" disabled={Boolean(regexCheck.error)} onClick={() => void runPreview()}>
          {t("batchreplace.preview.action")}
        </button>
        <button type="button" data-testid="batchreplace-apply" disabled={applyDisabled} onClick={() => void runApply()}>
          {t("batchreplace.apply.confirm")}
        </button>
      </div>

      {regexCheck.error ? (
        <p data-testid="batchreplace-regex-error" role="alert" className="text-xs text-destructive">
          {t("batchreplace.options.invalidRegex", { detail: regexCheck.error })}
        </p>
      ) : null}

      {previewed ? (
        <p data-testid="batchreplace-summary" className="text-xs">{formatSummaryText(summary)}</p>
      ) : (
        <p data-testid="batchreplace-empty-hint" className="text-xs text-muted-foreground">{t("batchreplace.empty.hint")}</p>
      )}

      {previewed && !safety.ok ? (
        <ul data-testid="batchreplace-safety" className="text-xs text-warning-foreground">
          {safety.issues.map((issue) => (
            <li key={`${issue.code}:${issue.detail ?? ""}`}>{formatReason(issue)}</li>
          ))}
        </ul>
      ) : null}

      <BatchReplaceCanonGateNotice
        previewed={previewed} hasFiles={effectiveFiles.length > 0}
        canonGateState={canonGateState} canonGate={canonGate} preWriteGateMode={preWriteGateMode} t={t}
      />

      <BatchReplaceGroupedPreview groups={groupedChanged} excludedKeys={excludedKeys} onToggleFile={toggleFileExcluded} onToggleChange={toggleChangeExcluded} t={t} />

      <p data-testid="batchreplace-status" data-phase={status.phase} className="text-xs">{status.text}</p>
      {status.phase === "rolledback" ? (
        <p data-testid="batchreplace-rollback-notice" className="text-xs text-destructive">{t("batchreplace.transaction.rollback")}</p>
      ) : null}
    </section>
  );
}

export default BatchReplacePanel;
