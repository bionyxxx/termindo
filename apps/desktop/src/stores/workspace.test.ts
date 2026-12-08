import { beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => new Map<string, string>());

vi.mock("../lib/api", () => ({
  api: {
    settingSet: vi.fn(async (key: string, value: string) => void settings.set(key, value)),
    settingGet: vi.fn(async (key: string) => settings.get(key) ?? null),
  },
}));

import { HOME_TAB, activePaneId, layoutPaneIds, persistSession, restoreSession, useWorkspace, type LayoutNode } from "./workspace";

const A = { hostId: "host-a" };
const B = { hostId: "host-b" };

/** Pane ids of a tab, left to right / top to bottom. */
function ids(tabId: string): string[] {
  const tab = useWorkspace.getState().tabs.find((t) => t.id === tabId);
  return tab && tab.kind === "terminal" ? layoutPaneIds(tab.layout) : [];
}

function layoutOf(tabId: string): LayoutNode {
  const tab = useWorkspace.getState().tabs.find((t) => t.id === tabId);
  if (!tab || tab.kind !== "terminal") throw new Error("not a terminal tab");
  return tab.layout;
}

beforeEach(() => {
  settings.clear();
  useWorkspace.setState({ tabs: [], panes: {}, activeTabId: HOME_TAB });
});

describe("splitPane", () => {
  it("duplicates the source pane when no target is given", () => {
    const ws = useWorkspace.getState();
    const tabId = ws.openTerminal(A, "web-01", "#ff0000");
    const [first] = ids(tabId);
    const newId = ws.splitPane(first, "horizontal");
    expect(newId).toBeTruthy();

    const pane = useWorkspace.getState().panes[newId!];
    expect(pane.target).toEqual(A);
    expect(pane.title).toBe("web-01");
    expect(pane.color).toBe("#ff0000");
    expect(pane.tabId).toBe(tabId);
    expect(pane.status).toBe("connecting");
    expect(ids(tabId)).toEqual([first, newId]);
  });

  it("uses the given host, title and color, in the same tab", () => {
    const ws = useWorkspace.getState();
    const tabId = ws.openTerminal(A, "web-01", "#ff0000");
    const [first] = ids(tabId);
    const newId = ws.splitPane(first, "vertical", { target: B, title: "db-01", color: "#00ff00" })!;

    const panes = useWorkspace.getState().panes;
    expect(panes[newId].target).toEqual(B);
    expect(panes[newId].title).toBe("db-01");
    expect(panes[newId].color).toBe("#00ff00");
    expect(panes[newId].tabId).toBe(tabId);
    // The source pane is untouched.
    expect(panes[first].target).toEqual(A);
    expect(panes[first].title).toBe("web-01");
    // The new pane takes focus.
    expect(activePaneId()).toBe(newId);
  });

  it("clears a stale error when duplicating a failed pane", () => {
    const ws = useWorkspace.getState();
    const tabId = ws.openTerminal(A, "web-01");
    const [first] = ids(tabId);
    ws.setPaneStatus(first, "error", "connection refused");
    const newId = ws.splitPane(first, "horizontal")!;
    expect(useWorkspace.getState().panes[newId].error).toBeUndefined();
  });

  it("returns null for a pane that no longer exists", () => {
    expect(useWorkspace.getState().splitPane("gone", "horizontal")).toBeNull();
    expect(useWorkspace.getState().splitPane("gone", "horizontal", { target: B, title: "db-01" })).toBeNull();
  });

  it("adds a sibling instead of nesting when the orientation repeats, across hosts", () => {
    const ws = useWorkspace.getState();
    const tabId = ws.openTerminal(A, "web-01");
    const [first] = ids(tabId);
    const second = ws.splitPane(first, "horizontal", { target: B, title: "db-01" })!;
    const third = ws.splitPane(second, "horizontal", { target: { quick: { username: "root", hostname: "10.0.0.9", port: 22 } }, title: "root@10.0.0.9" })!;

    const layout = layoutOf(tabId);
    expect(layout.type).toBe("split");
    if (layout.type !== "split") return;
    expect(layout.orientation).toBe("horizontal");
    expect(layout.children.map((c) => (c.type === "pane" ? c.paneId : "split"))).toEqual([first, second, third]);
  });

  it("nests when the orientation changes", () => {
    const ws = useWorkspace.getState();
    const tabId = ws.openTerminal(A, "web-01");
    const [first] = ids(tabId);
    const second = ws.splitPane(first, "horizontal", { target: B, title: "db-01" })!;
    ws.splitPane(second, "vertical", { target: A, title: "web-01" });

    const layout = layoutOf(tabId);
    if (layout.type !== "split") throw new Error("expected a split");
    expect(layout.orientation).toBe("horizontal");
    expect(layout.children[1].type).toBe("split");
  });
});

describe("closePane on a mixed tab", () => {
  it("keeps the other host's pane and collapses the layout", () => {
    const ws = useWorkspace.getState();
    const tabId = ws.openTerminal(A, "web-01");
    const [first] = ids(tabId);
    const second = ws.splitPane(first, "horizontal", { target: B, title: "db-01" })!;

    ws.closePane(first);
    const state = useWorkspace.getState();
    expect(state.panes[first]).toBeUndefined();
    expect(state.panes[second].target).toEqual(B);
    expect(ids(tabId)).toEqual([second]);
    expect(layoutOf(tabId)).toEqual({ type: "pane", paneId: second });
    expect(activePaneId()).toBe(second);
  });

  it("closes the tab with the last pane", () => {
    const ws = useWorkspace.getState();
    const tabId = ws.openTerminal(A, "web-01");
    ws.closePane(ids(tabId)[0]);
    expect(useWorkspace.getState().tabs).toHaveLength(0);
  });
});

describe("session round-trip", () => {
  it("keeps each pane's host, title and color", async () => {
    vi.useFakeTimers();
    try {
      const ws = useWorkspace.getState();
      const tabId = ws.openTerminal(A, "web-01", "#ff0000");
      const [first] = ids(tabId);
      useWorkspace.getState().splitPane(first, "horizontal", { target: B, title: "db-01", color: "#00ff00" });
      persistSession();
      await vi.advanceTimersByTimeAsync(1000);
    } finally {
      vi.useRealTimers();
    }
    expect(settings.get("session")).toBeTruthy();

    useWorkspace.setState({ tabs: [], panes: {}, activeTabId: HOME_TAB });
    expect(await restoreSession()).toBe(1);

    const state = useWorkspace.getState();
    const restored = ids(state.tabs[0].id).map((id) => state.panes[id]);
    expect(restored.map((p) => p.title)).toEqual(["web-01", "db-01"]);
    expect(restored.map((p) => p.target)).toEqual([{ hostId: "host-a", quick: null }, { hostId: "host-b", quick: null }]);
    expect(restored.map((p) => p.color)).toEqual(["#ff0000", "#00ff00"]);
  });

  it("falls back to the tab color for sessions saved before per-pane colors", async () => {
    settings.set(
      "session",
      JSON.stringify([
        {
          kind: "terminal",
          title: "web-01",
          color: "#ff0000",
          layout: {
            type: "split",
            orientation: "horizontal",
            children: [
              { type: "pane", target: { hostId: "host-a", quick: null }, title: "web-01" },
              { type: "pane", target: { hostId: "host-b", quick: null }, title: "db-01" },
            ],
          },
        },
      ]),
    );
    expect(await restoreSession()).toBe(1);
    const state = useWorkspace.getState();
    const restored = ids(state.tabs[0].id).map((id) => state.panes[id]);
    expect(restored.map((p) => p.color)).toEqual(["#ff0000", "#ff0000"]);
  });
});
