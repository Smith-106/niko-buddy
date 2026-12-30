// @vitest-environment jsdom
/** BatchReplacePanel 行为测试（TASK-029：替代 C4 空壳；与 batch-replace-panel.spec.tsx 互补）。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import {
  fireEvent,
  render,
  screen,
  setupDomGlobals,
  waitFor,
} from "@/test-helpers/component-test-utils";
import { BatchReplacePanel } from "./BatchReplacePanel";
import { useWikiStore } from "@/stores/wiki-store";

const mocks = vi.hoisted(() => ({
  queryCanonEdges: vi.fn(),
  previewBatchReplace: vi.fn(),
  applyBatchReplace: vi.fn(),
  preflightCanonEdgeGate: vi.fn(),
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  t: vi.fn((key: string, opts?: Record<string, unknown>) =>
    opts?.detail !== undefined ? `${key}:${String(opts.detail)}` : key,
  ),
}));

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}));

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
    writeFileAtomic: mocks.writeFileAtomic,
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    queryCanonEdges: mocks.queryCanonEdges,
  }
})
vi.mock("@/lib/novel/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review")>()
  return {
    ...actual,
    previewBatchReplace: mocks.previewBatchReplace,
    applyBatchReplace: mocks.applyBatchReplace,
    preflightCanonEdgeGate: mocks.preflightCanonEdgeGate,
  }
});

const DIFF_OK = [
  {
    path: "book/c1.md",
    replacements: 2,
    changes: [{ line: 1, before: "林舟走进屋。", after: "林舟舟走进屋。" }],
  },
];

function renderPanel(targets: string[] = ["book/c1.md"]) {
  return render(<BatchReplacePanel projectPath="C:/proj" targets={targets} />);
}

async function setFindReplace(find: string, replace: string) {
  fireEvent.change(screen.getByTestId("batchreplace-find"), { target: { value: find } });
  fireEvent.change(screen.getByTestId("batchreplace-replace"), { target: { value: replace } });
}

beforeEach(() => {
  setupDomGlobals();
  useWikiStore.getState().setNovelConfig({ preWriteGateMode: "warn" });
  mocks.queryCanonEdges.mockReset();
  mocks.previewBatchReplace.mockReset();
  mocks.applyBatchReplace.mockReset();
  mocks.preflightCanonEdgeGate.mockReset();
  mocks.readFile.mockReset();
  mocks.writeFileAtomic.mockReset();
  mocks.writeFileAtomic.mockResolvedValue(undefined);
  mocks.queryCanonEdges.mockResolvedValue([]);
  mocks.preflightCanonEdgeGate.mockReturnValue({ state: "PASS", conflicts: [], notes: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  useWikiStore.getState().setNovelConfig({ preWriteGateMode: "warn" });
});

describe("BatchReplacePanel — 空态与预览", () => {
  it("未预览时显示引导，不显示结论区", () => {
    renderPanel();
    expect(screen.getByTestId("batchreplace-empty-hint")).toBeTruthy();
    expect(screen.queryByTestId("batchreplace-summary")).toBeNull();
    expect(screen.queryByTestId("batchreplace-safety")).toBeNull();
    expect(screen.queryByTestId("batchreplace-canon-gate-state")).toBeNull();
  });

  it("预览成功：摘要计数 + 文件列表 + 门 PASS", async () => {
    mocks.previewBatchReplace.mockResolvedValue(DIFF_OK);
    renderPanel();
    await setFindReplace("林舟", "林舟舟");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalled());
    // 摘要出现（非 none 分支）
    expect(await screen.findByTestId("batchreplace-summary")).toBeTruthy();
    // 文件列表渲染命中文件
    await waitFor(() => {
      expect(screen.getByTestId("batchreplace-files").textContent).toContain("book/c1.md");
    });
    // 门 PASS：state=ready 显示 label
    const gate = await screen.findByTestId("batchreplace-canon-gate-state");
    await waitFor(() => expect(gate).toHaveAttribute("data-state", "PASS"));
    expect(screen.queryByTestId("batchreplace-canon-gate")).toBeNull();
  });

  it("空 find 预览：既有边直接 ready([])，safety 报 empty_find_text", async () => {
    mocks.previewBatchReplace.mockResolvedValue([]);
    renderPanel();
    await setFindReplace("", "x");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalled());
    // 空 find 不查 canon，直接 ready
    expect(mocks.queryCanonEdges).not.toHaveBeenCalled();
    const safety = await screen.findByTestId("batchreplace-safety");
    expect(safety.textContent).toBeTruthy();
    // 空结果摘要走 none 分支
    expect(screen.getByTestId("batchreplace-summary")).toBeTruthy();
  });

  it("unsafe_path 结论带 detail（formatReason 插值分支）", async () => {
    mocks.previewBatchReplace.mockResolvedValue([
      { path: "/abs/evil.md", replacements: 1, changes: [{ line: 1, before: "a", after: "b" }] },
    ]);
    renderPanel();
    await setFindReplace("a", "b");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    const safety = await screen.findByTestId("batchreplace-safety");
    await waitFor(() => {
      expect(safety.textContent).toContain("/abs/evil.md");
    });
  });

  it("预览失败 → status error", async () => {
    mocks.previewBatchReplace.mockRejectedValue(new Error("preview-boom"));
    renderPanel();
    await setFindReplace("a", "b");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => {
      expect(screen.getByTestId("batchreplace-status")).toBeTruthy();
    });
    await waitFor(() => {
      expect(screen.getByTestId("batchreplace-status").getAttribute("data-phase")).toBe("error");
    });
  });

  it("门就绪后显示模式标签（ready 分支）", async () => {
    mocks.previewBatchReplace.mockResolvedValue(DIFF_OK);
    renderPanel();
    await setFindReplace("林舟", "林舟舟");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalled());
    const gate = await screen.findByTestId("batchreplace-canon-gate-state");
    await waitFor(() => expect(gate).toHaveAttribute("data-state", "PASS"));
    expect(gate).toHaveAttribute("data-mode", "warn");
  });
});

describe("BatchReplacePanel — 提交分支", () => {
  it("提交成功 → applied", async () => {
    mocks.previewBatchReplace.mockResolvedValue(DIFF_OK);
    mocks.applyBatchReplace.mockResolvedValue({ total_replacements: 2, drafts: [{ id: "d1" }] });
    renderPanel();
    await setFindReplace("林舟", "林舟舟");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("batchreplace-apply"));
    await waitFor(() => expect(mocks.applyBatchReplace).toHaveBeenCalled());
    await waitFor(() => {
      expect(screen.getByTestId("batchreplace-status").getAttribute("data-phase")).toBe("applied");
    });
  });

  it("提交被确认门拦截 → confirm", async () => {
    mocks.previewBatchReplace.mockResolvedValue(DIFF_OK);
    mocks.applyBatchReplace.mockRejectedValue(new Error("GATE_REQUIRE_CONFIRM:abc"));
    renderPanel();
    await setFindReplace("林舟", "林舟舟");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("batchreplace-apply"));
    await waitFor(() => {
      expect(screen.getByTestId("batchreplace-status").getAttribute("data-phase")).toBe("confirm");
    });
  });

  it("提交事务回滚 → rolledback + 回滚提示", async () => {
    mocks.previewBatchReplace.mockResolvedValue(DIFF_OK);
    mocks.applyBatchReplace.mockRejectedValue(new Error("BATCH_REPLACE_ROLLED_BACK"));
    renderPanel();
    await setFindReplace("林舟", "林舟舟");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("batchreplace-apply"));
    await waitFor(() => {
      expect(screen.getByTestId("batchreplace-status").getAttribute("data-phase")).toBe("rolledback");
    });
    expect(screen.getByTestId("batchreplace-rollback-notice")).toBeTruthy();
  });

  it("提交被拒绝 → denied", async () => {
    mocks.previewBatchReplace.mockResolvedValue(DIFF_OK);
    mocks.applyBatchReplace.mockRejectedValue(new Error("GATE_DENIED:nope"));
    renderPanel();
    await setFindReplace("林舟", "林舟舟");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("batchreplace-apply"));
    await waitFor(() => {
      expect(screen.getByTestId("batchreplace-status").getAttribute("data-phase")).toBe("denied");
    });
  });

  it("提交未知错误 → error", async () => {
    mocks.previewBatchReplace.mockResolvedValue(DIFF_OK);
    mocks.applyBatchReplace.mockRejectedValue(new Error("disk-gone"));
    renderPanel();
    await setFindReplace("林舟", "林舟舟");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("batchreplace-apply"));
    await waitFor(() => {
      expect(screen.getByTestId("batchreplace-status").getAttribute("data-phase")).toBe("error");
    });
  });

  it("BLOCK 门禁用提交按钮", async () => {
    mocks.previewBatchReplace.mockResolvedValue(DIFF_OK);
    mocks.preflightCanonEdgeGate.mockReturnValue({ state: "BLOCK", conflicts: [], notes: [] });
    renderPanel();
    await setFindReplace("林舟", "林舟舟");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalled());
    await waitFor(() => {
      expect((screen.getByTestId("batchreplace-apply") as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it("#165.2: 修改 find / replace 或切换 projectPath 立即作废旧预览并禁用应用按钮", async () => {
    mocks.previewBatchReplace.mockResolvedValue(DIFF_OK);
    const { rerender } = renderPanel();
    await setFindReplace("林舟", "林舟舟");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => {
      expect((screen.getByTestId("batchreplace-apply") as HTMLButtonElement).disabled).toBe(false);
    });

    // 修改 find 词 → 立即清空旧预览，禁用 Apply
    fireEvent.change(screen.getByTestId("batchreplace-find"), { target: { value: "陈远" } });
    expect((screen.getByTestId("batchreplace-apply") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("batchreplace-empty-hint")).toBeTruthy();
    expect(screen.queryByTestId("batchreplace-canon-gate-state")).toBeNull();

    // 重新预览后，修改 replace 词 → 再次失效
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => {
      expect((screen.getByTestId("batchreplace-apply") as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.change(screen.getByTestId("batchreplace-replace"), { target: { value: "陈远山" } });
    expect((screen.getByTestId("batchreplace-apply") as HTMLButtonElement).disabled).toBe(true);

    // 重新预览后，切书（projectPath 变更）→ 再次清空并禁用 Apply
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => {
      expect((screen.getByTestId("batchreplace-apply") as HTMLButtonElement).disabled).toBe(false);
    });
    rerender(<BatchReplacePanel projectPath="C:/proj-other" targets={["book/c1.md"]} />);
    expect((screen.getByTestId("batchreplace-apply") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("batchreplace-empty-hint")).toBeTruthy();
  });
});

describe("BatchReplacePanel — #176.1 多文件范围、正则开关与分组单条排除", () => {
  const PROJECT_FILES = [
    "chapters/vol-1/ch-01.md",
    "chapters/vol-1/ch-02.md",
    "chapters/vol-2/ch-03.md",
    "wiki/world/magic.md",
  ];

  it("支持全书 / 指定分卷 / 设定库范围切换并下发对应目标文件集", async () => {
    mocks.previewBatchReplace.mockResolvedValue([
      {
        path: "chapters/vol-1/ch-01.md",
        replacements: 1,
        changes: [{ line: 1, before: "旧词", after: "新词" }],
      },
      {
        path: "wiki/world/magic.md",
        replacements: 1,
        changes: [{ line: 2, before: "旧词", after: "新词" }],
      },
    ]);
    render(
      <BatchReplacePanel
        projectPath="C:/proj"
        targets={["chapters/vol-1/ch-01.md"]}
        projectFiles={PROJECT_FILES}
      />,
    );

    await setFindReplace("旧词", "新词");
    fireEvent.change(screen.getByTestId("batchreplace-scope"), { target: { value: "all" } });
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalledTimes(1));
    expect(mocks.previewBatchReplace.mock.calls[0]?.[0]?.files).toEqual(PROJECT_FILES);
    expect(await screen.findByTestId("batchreplace-group-chapters/vol-1")).toBeTruthy();
    expect(screen.getByTestId("batchreplace-group-wiki/world")).toBeTruthy();

    fireEvent.change(screen.getByTestId("batchreplace-scope"), { target: { value: "world" } });
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalledTimes(2));
    expect(mocks.previewBatchReplace.mock.calls[1]?.[0]?.files).toEqual(["wiki/world/magic.md"]);

    fireEvent.change(screen.getByTestId("batchreplace-scope"), { target: { value: "volume" } });
    fireEvent.change(screen.getByTestId("batchreplace-volume"), { target: { value: "chapters/vol-2" } });
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.previewBatchReplace).toHaveBeenCalledTimes(3));
    expect(mocks.previewBatchReplace.mock.calls[2]?.[0]?.files).toEqual(["chapters/vol-2/ch-03.md"]);
  });

  it("支持大小写敏感与正则开关（拦截非法正则，合法正则可预览并写回）", async () => {
    mocks.readFile.mockResolvedValue("第1章 标题\n第2章 尾声");
    render(
      <BatchReplacePanel
        projectPath="C:/proj"
        targets={["chapters/vol-1/ch-01.md"]}
        projectFiles={PROJECT_FILES}
      />,
    );

    fireEvent.click(screen.getByTestId("batchreplace-case-sensitive"));
    fireEvent.click(screen.getByTestId("batchreplace-regex"));
    await setFindReplace("[unclosed", "x");
    expect(screen.getByTestId("batchreplace-regex-error")).toBeTruthy();
    expect((screen.getByTestId("batchreplace-preview") as HTMLButtonElement).disabled).toBe(true);

    await setFindReplace("第(\\d+)章", "卷$1");
    expect(screen.queryByTestId("batchreplace-regex-error")).toBeNull();
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    await waitFor(() => expect(mocks.readFile).toHaveBeenCalledWith("C:/proj/chapters/vol-1/ch-01.md"));
    expect(await screen.findByTestId("batchreplace-change-toggle-chapters/vol-1/ch-01.md:1")).toBeTruthy();

    fireEvent.click(screen.getByTestId("batchreplace-apply"));
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "C:/proj/chapters/vol-1/ch-01.md",
      "卷1 标题\n卷2 尾声",
    ));
    expect(screen.getByTestId("batchreplace-status").getAttribute("data-phase")).toBe("applied");
  });

  it("支持单条排除：取消勾选某命中行后仅对未排除行执行写回", async () => {
    mocks.previewBatchReplace.mockResolvedValue([
      {
        path: "book/c1.md",
        replacements: 2,
        changes: [
          { line: 1, before: "林舟进门。", after: "沈舟进门。" },
          { line: 2, before: "林舟坐下。", after: "沈舟坐下。" },
        ],
      },
    ]);
    mocks.readFile.mockResolvedValue("林舟进门。\n林舟坐下。");
    renderPanel(["book/c1.md"]);

    await setFindReplace("林舟", "沈舟");
    fireEvent.click(screen.getByTestId("batchreplace-preview"));
    const line1Toggle = await screen.findByTestId("batchreplace-change-toggle-book/c1.md:1");
    fireEvent.click(line1Toggle);

    fireEvent.click(screen.getByTestId("batchreplace-apply"));
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "C:/proj/book/c1.md",
      "林舟进门。\n沈舟坐下。",
    ));
    expect(mocks.applyBatchReplace).not.toHaveBeenCalled();
  });
});
