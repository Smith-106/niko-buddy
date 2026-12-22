import { useState, useMemo, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import {
  Trash2,
  Edit3,
  Eye,
  AlertTriangle,
  GitBranch,
  GitCompare,
  GitBranchPlus,
} from "lucide-react";
import { MODE_VISUAL_INFO } from "@/lib/novel/director"
import type { SimulationBranch } from "@/lib/novel/director"
import { Button } from "@/components/ui/button";
import { requestConfirm } from "@/lib/confirm-dialog";

interface BranchManagerPanelProps {
  branches: SimulationBranch[];
  activeBranchId: string | null;
  compareBranchIds: string[];
  isCompareMode: boolean;
  onSaveBranch: (name: string) => void;
  onDeleteBranch: (id: string) => void;
  onRenameBranch: (id: string, name: string) => void;
  onSwitchBranch: (id: string) => void;
  onToggleCompareBranch: (branchId: string) => void;
  onSetCompareMode: (enabled: boolean) => void;
  onClearCompareSelection: () => void;
}

function formatBranchDate(isoString: string): string {
  return new Date(isoString).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function BranchListItemCard({
  branch, isTop, isActive, isSelected, isEditing, editingName, inputRef,
  onEditingNameChange, onFinishRename, onRenameKeyDown, onToggleCompare,
  onSwitch, onStartRename, onDelete,
}: {
  branch: SimulationBranch;
  isTop: boolean;
  isActive: boolean;
  isSelected: boolean;
  isEditing: boolean;
  editingName: string;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onEditingNameChange: (name: string) => void;
  onFinishRename: () => void;
  onRenameKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onToggleCompare: (id: string) => void;
  onSwitch: (id: string) => void;
  onStartRename: (branch: SimulationBranch) => void;
  onDelete: (id: string, name: string) => void;
}) {
  const { t } = useTranslation();
  const modeInfo = MODE_VISUAL_INFO[branch.mode];
  return (
    <div
      className={`relative rounded-md border p-2.5 transition-colors ${
        isSelected ? "border-primary ring-2 ring-primary/20" : isActive ? "border-primary bg-primary/5" : "bg-background/70 hover:bg-muted/30"
      }`}
    >
      <label className="absolute left-2 top-2 z-10 flex h-4 w-4 cursor-pointer items-center justify-center">
        <input type="checkbox" checked={isSelected} onChange={() => onToggleCompare(branch.id)} className="h-3.5 w-3.5 cursor-pointer accent-primary" />
      </label>
      <div className="flex items-start gap-2 pl-5">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            {isTop && (
              <span className="shrink-0 rounded border border-warning/40 bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning-foreground">
                {t("storySimulation.recommended")}
              </span>
            )}
            {isEditing ? (
              <input
                ref={inputRef} type="text" value={editingName}
                onChange={(e) => onEditingNameChange(e.target.value)}
                onBlur={onFinishRename} onKeyDown={onRenameKeyDown}
                className="h-6 w-full rounded border border-input bg-background px-1.5 text-sm outline-none focus:ring-1 focus:ring-ring"
              />
            ) : (
              <span className="truncate text-sm font-medium">{branch.name}</span>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="font-semibold text-primary">
              {t("storySimulation.scorePoints", { score: branch.overallScore.toFixed(1) })}
            </span>
            <span className={`rounded px-1.5 py-0.5 ${modeInfo?.color || "bg-muted text-muted-foreground"}`}>
              {modeInfo
                ? t(`components.novelFinal.runtimeLabels.storySimulationModes.${branch.mode}.name`)
                : branch.mode}
            </span>
            <span>{formatBranchDate(branch.createdAt)}</span>
          </div>
          <div className="mt-1.5 grid grid-cols-4 gap-1 text-xs text-muted-foreground">
            <div className="text-center">
              <div className="font-medium text-foreground">{branch.scoreDetails.avgDirectorScore.toFixed(1)}</div>
              <div>{t("storySimulation.directorScore")}</div>
            </div>
            <div className="text-center">
              <div className="font-medium text-foreground">{branch.scoreDetails.eventCount}</div>
              <div>{t("storySimulation.eventCount")}</div>
            </div>
            <div className="text-center">
              <div className="font-medium text-foreground">{Math.round(branch.scoreDetails.characterDiversity * 100)}%</div>
              <div>{t("storySimulation.characterActivity")}</div>
            </div>
            <div className="text-center">
              <div className="font-medium text-foreground">{Math.round(branch.scoreDetails.plotProgression * 100)}%</div>
              <div>{t("storySimulation.plotProgression")}</div>
            </div>
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <Button type="button" variant="ghost" size="sm" onClick={() => onSwitch(branch.id)} className="h-7 w-7 p-0" title={t("storySimulation.viewBranch")}>
            <Eye className="h-3.5 w-3.5" />
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => onStartRename(branch)} className="h-7 w-7 p-0" title={t("storySimulation.rename")}>
            <Edit3 className="h-3.5 w-3.5" />
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => onDelete(branch.id, branch.name)} className="h-7 w-7 p-0 text-destructive hover:text-destructive" title={t("storySimulation.delete")}>
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      {isActive && (
        <div className="mt-1.5 border-t pt-1.5 text-xs text-primary">
          ● {t("storySimulation.currentBranchBadge")}
        </div>
      )}
    </div>
  );
}

function BranchCompareFooter({
  compareCount,
  onStartCompare,
}: {
  compareCount: number;
  onStartCompare: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-start border-t p-3">
      <Button type="button" size="sm" onClick={onStartCompare} disabled={compareCount < 2 || compareCount > 3} className="w-full sm:w-fit">
        <GitCompare className="h-3.5 w-3.5 mr-1.5" />
        {t("storySimulation.compareSelectedBranches")}
      </Button>
      {compareCount > 0 && compareCount < 2 && (
        <div className="mt-1.5 text-center text-xs text-muted-foreground">
          {t("storySimulation.selectMoreBranches", { count: 2 - compareCount })}
        </div>
      )}
      {compareCount > 3 && (
        <div className="mt-1.5 text-center text-xs text-warning-foreground">
          {t("storySimulation.maxBranchesForCompare")}
        </div>
      )}
    </div>
  );
}

export function BranchManagerPanel({
  branches, activeBranchId, compareBranchIds, isCompareMode,
  onSaveBranch, onDeleteBranch, onRenameBranch, onSwitchBranch,
  onToggleCompareBranch, onSetCompareMode, onClearCompareSelection,
}: BranchManagerPanelProps) {
  const { t } = useTranslation();
  const [newBranchName, setNewBranchName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const sortedBranches = useMemo(() => [...branches].sort((a, b) => b.overallScore - a.overallScore), [branches]);
  const isMaxBranches = branches.length >= 10;

  useEffect(() => {
    if (editingId && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editingId]);

  const handleSave = () => {
    const name = newBranchName.trim();
    if (!name || isMaxBranches) return;
    onSaveBranch(name);
    setNewBranchName("");
  };

  const handleFinishRename = () => {
    const name = editingName.trim();
    if (name) onRenameBranch(editingId!, name);
    setEditingId(null);
    setEditingName("");
  };

  const handleRenameKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") handleFinishRename();
    else if (e.key === "Escape") { setEditingId(null); setEditingName(""); }
  };

  const handleDelete = async (id: string, name: string) => {
    if (await requestConfirm(t("storySimulation.deleteBranchConfirm", { name }))) onDeleteBranch(id);
  };

  return (
    <div className="flex h-full min-h-0 flex-col rounded-lg border bg-muted/30">
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <GitBranch className="h-4 w-4 text-primary" />
        <span className="text-sm font-medium">{t("storySimulation.branchManagement")}</span>
        <span className="ml-auto text-xs text-muted-foreground">{branches.length}/10</span>
      </div>
      {compareBranchIds.length > 0 && !isCompareMode && (
        <div className="flex items-center gap-2 border-b bg-primary/5 px-3 py-2">
          <span className="text-xs text-muted-foreground">
            {t("storySimulation.selectedBranches", { count: compareBranchIds.length })}
          </span>
          <Button type="button" variant="ghost" size="sm" onClick={onClearCompareSelection} className="h-6 px-2 text-xs">
            {t("storySimulation.clearSelection")}
          </Button>
        </div>
      )}
      <div className="space-y-2 p-3">
        <div className="text-xs text-muted-foreground">{t("storySimulation.branchSaveHint")}</div>
        <div className="flex gap-2">
          <input
            type="text" value={newBranchName}
            onChange={(e) => setNewBranchName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") handleSave(); }}
            placeholder={t("storySimulation.branchNamePlaceholder")}
            disabled={isMaxBranches}
            className="h-8 flex-1 rounded border border-input bg-background px-2 text-sm outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
          />
          <Button type="button" size="sm" onClick={handleSave} disabled={!newBranchName.trim() || isMaxBranches} className="h-8">
            <GitBranchPlus className="h-3.5 w-3.5 mr-1" />
            {t("storySimulation.createBranch")}
          </Button>
        </div>
        {isMaxBranches && (
          <div className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning/10 px-2 py-1.5 text-xs text-warning-foreground">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{t("storySimulation.branchLimitReached")}</span>
          </div>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {sortedBranches.length === 0 ? (
          <div className="flex h-full items-center justify-center py-8 text-center text-xs text-muted-foreground">
            <div>
              <GitBranch className="mx-auto mb-2 h-8 w-8 opacity-30" />
              <div>{t("storySimulation.noBranches")}</div>
              <div className="mt-1">{t("storySimulation.noBranchesHint")}</div>
              <div className="mt-0.5">{t("storySimulation.branchSwitchHint")}</div>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {sortedBranches.map((branch, index) => (
              <BranchListItemCard
                key={branch.id} branch={branch} isTop={index === 0}
                isActive={activeBranchId === branch.id} isSelected={compareBranchIds.includes(branch.id)}
                isEditing={editingId === branch.id} editingName={editingName} inputRef={inputRef}
                onEditingNameChange={setEditingName} onFinishRename={handleFinishRename} onRenameKeyDown={handleRenameKeyDown}
                onToggleCompare={onToggleCompareBranch} onSwitch={onSwitchBranch}
                onStartRename={(b) => { setEditingId(b.id); setEditingName(b.name); }}
                onDelete={(id, name) => void handleDelete(id, name)}
              />
            ))}
          </div>
        )}
      </div>
      {sortedBranches.length >= 2 && (
        <BranchCompareFooter compareCount={compareBranchIds.length} onStartCompare={() => onSetCompareMode(true)} />
      )}
    </div>
  );
}
