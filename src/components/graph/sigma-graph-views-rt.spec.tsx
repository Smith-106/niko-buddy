// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import Graph from "graphology";
const fa2 = vi.hoisted(() => ({ inferSettings: vi.fn(() => ({})), assign: vi.fn() }));
vi.mock("graphology-layout-forceatlas2", () => ({ default: fa2 }));
const sm = vi.hoisted(() => ({ refresh: vi.fn(), loadGraph: vi.fn() }));
vi.mock("@react-sigma/core", () => ({
  useSigma: () => ({ getContainer: () => document.createElement("div"), refresh: sm.refresh, getGraph: () => new Graph(), getCamera: () => ({ animate: vi.fn() }) }),
  useLoadGraph: () => (g: unknown) => sm.loadGraph(g),
  useRegisterEvents: () => () => {},
}));
import { GraphLoader } from "./sigma-graph-views";
import { getGraphVisualSettings } from "@/lib/graph-layout";
describe("GraphLoader native rAF", () => {
  afterEach(() => {
    cleanup();
  });

  it("settles", async () => {
    const settled = vi.fn();
    let live: unknown = null;
    sm.loadGraph.mockImplementation((g: unknown) => { live = g; });
    render(<GraphLoader nodes={[{ id: "a", label: "A", type: "character", path: "/a.md", linkCount: 2, community: 0 },{ id: "b", label: "B", type: "character", path: "/b.md", linkCount: 1, community: 1 }]} edges={[{ source: "a", target: "b", weight: 1 }]} colorMode="type" novelMode={false} graphMode="overview" labelDisplayMode="all" edgeColorHex="#7f8ea3" edgeStrengthPercent={100} edgeLabelsAlwaysVisible={false} visualSettings={getGraphVisualSettings(2)} foreshadowingStatusMap={new Map()} layoutPreset="compact" onLayoutSettled={settled} />);
    expect(live).not.toBeNull();
    const g = live as Graph;
    // 真实引擎 + assign 空实现 → 输出恒等于初始坐标：断言落定后坐标与初始一致
    const ax0 = g.getNodeAttribute("a", "x");
    const by0 = g.getNodeAttribute("b", "y");
    const deadline = Date.now() + 12000;
    for (;;) {
      if (settled.mock.calls.length > 0) break;
      if (Date.now() > deadline) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(live).not.toBeNull();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(sm.refresh.mock.calls.length).toBeGreaterThan(5);
    expect((live as Graph).getNodeAttribute("a", "x")).toBe(ax0);
    expect((live as Graph).getNodeAttribute("b", "y")).toBe(by0);
  }, 15000);

  it("A-09: 卸载时取消 rAF 且卸载后不再触发节点刷新或 onLayoutSettled", async () => {
    const settled = vi.fn();
    let nextId = 100;
    const queuedCallbacks = new Map<number, (ts: number) => void>();
    const requestRafMock = vi.fn((cb: (ts: number) => void) => {
      const id = ++nextId;
      queuedCallbacks.set(id, cb);
      return id;
    });
    const cancelRafMock = vi.fn((id: number) => {
      queuedCallbacks.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", requestRafMock);
    vi.stubGlobal("cancelAnimationFrame", cancelRafMock);
    try {
      sm.refresh.mockClear();
      const view = render(
        <GraphLoader
          nodes={[
            { id: "c", label: "C", type: "character", path: "/c.md", linkCount: 2, community: 0 },
            { id: "d", label: "D", type: "character", path: "/d.md", linkCount: 1, community: 1 },
          ]}
          edges={[{ source: "c", target: "d", weight: 1 }]}
          colorMode="type"
          novelMode={false}
          graphMode="overview"
          labelDisplayMode="all"
          edgeColorHex="#7f8ea3"
          edgeStrengthPercent={100}
          edgeLabelsAlwaysVisible={false}
          visualSettings={getGraphVisualSettings(2)}
          foreshadowingStatusMap={new Map()}
          layoutPreset="compact"
          onLayoutSettled={settled}
        />,
      );
      const deadline = Date.now() + 3000;
      while (requestRafMock.mock.calls.length === 0) {
        if (Date.now() > deadline) throw new Error("timeout waiting rAF");
        await new Promise((r) => setTimeout(r, 20));
      }
      const scheduledHandle = requestRafMock.mock.results[0]?.value as number;
      const staleStep = queuedCallbacks.get(scheduledHandle);
      expect(typeof staleStep).toBe("function");

      view.unmount();
      expect(cancelRafMock).toHaveBeenCalledWith(scheduledHandle);

      const refreshCountAtUnmount = sm.refresh.mock.calls.length;
      staleStep?.(performance.now() + 1000);
      expect(sm.refresh.mock.calls.length).toBe(refreshCountAtUnmount);
      expect(settled).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
