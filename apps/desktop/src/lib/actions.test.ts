import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ api: { settingSet: vi.fn(), settingGet: vi.fn(async () => null) } }));

import { connectHost, parseQuick, quickConnect } from "./actions";
import { emptyHost } from "../stores/data";
import { useUi } from "../stores/ui";
import { HOME_TAB, layoutPaneIds, useWorkspace } from "../stores/workspace";
import type { Host } from "./types";

const hostA: Host = { ...emptyHost(), id: "host-a", label: "web-01", hostname: "10.0.0.1", options: { color: "#ff0000" } };
const hostB: Host = { ...emptyHost(), id: "host-b", label: "db-01", hostname: "10.0.0.2", options: { color: "#00ff00" } };

function panesOf(tabId: string) {
  const state = useWorkspace.getState();
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab || tab.kind !== "terminal") throw new Error("not a terminal tab");
  return layoutPaneIds(tab.layout).map((id) => state.panes[id]);
}

beforeEach(() => {
  useWorkspace.setState({ tabs: [], panes: {}, activeTabId: HOME_TAB });
  useUi.setState({ toasts: [] });
});

describe("parseQuick", () => {
  it("parses user@host:port", () => {
    expect(parseQuick("root@10.0.0.1:2222")).toEqual({ username: "root", hostname: "10.0.0.1", port: 2222 });
    expect(parseQuick("example.com")).toEqual({ username: "", hostname: "example.com", port: 22 });
    expect(parseQuick("ssh deploy@web-1.internal")).toEqual({ username: "deploy", hostname: "web-1.internal", port: 22 });
    expect(parseQuick("not a host")).toBeNull();
  });
});

describe("connectHost", () => {
  it("opens a new tab without a split target", () => {
    connectHost(hostA);
    connectHost(hostB);
    expect(useWorkspace.getState().tabs).toHaveLength(2);
  });

  it("splits the given pane instead of opening a tab", () => {
    connectHost(hostA);
    const tabId = useWorkspace.getState().activeTabId;
    const [first] = panesOf(tabId);

    connectHost(hostB, { paneId: first.id, orientation: "horizontal" });

    expect(useWorkspace.getState().tabs).toHaveLength(1);
    const panes = panesOf(tabId);
    expect(panes).toHaveLength(2);
    expect(panes[1].target).toEqual({ hostId: "host-b" });
    expect(panes[1].title).toBe("db-01");
    expect(panes[1].color).toBe("#00ff00");
  });

  it("brings the split's tab to the front", () => {
    connectHost(hostA);
    const firstTab = useWorkspace.getState().activeTabId;
    const [pane] = panesOf(firstTab);
    connectHost(hostB); // a second tab is now active
    expect(useWorkspace.getState().activeTabId).not.toBe(firstTab);

    connectHost(hostB, { paneId: pane.id, orientation: "horizontal" });
    expect(useWorkspace.getState().activeTabId).toBe(firstTab);
    expect(panesOf(firstTab)).toHaveLength(2);
  });

  it("falls back to a new tab, with a toast, when the source pane is gone", () => {
    connectHost(hostA);
    const tabId = useWorkspace.getState().activeTabId;
    const [first] = panesOf(tabId);
    useWorkspace.getState().closePane(first.id);

    connectHost(hostB, { paneId: first.id, orientation: "horizontal" });

    const state = useWorkspace.getState();
    expect(state.tabs).toHaveLength(1);
    expect(panesOf(state.tabs[0].id)[0].target).toEqual({ hostId: "host-b" });
    expect(useUi.getState().toasts).toHaveLength(1);
  });
});

describe("quickConnect", () => {
  it("splits the given pane for an address", () => {
    connectHost(hostA);
    const tabId = useWorkspace.getState().activeTabId;
    const [first] = panesOf(tabId);

    expect(quickConnect("root@10.0.0.9:2222", { paneId: first.id, orientation: "vertical" })).toBe(true);

    const panes = panesOf(tabId);
    expect(panes).toHaveLength(2);
    expect(panes[1].target).toEqual({ quick: { username: "root", hostname: "10.0.0.9", port: 2222 } });
    expect(panes[1].title).toBe("root@10.0.0.9:2222");
  });

  it("does nothing for an unparseable address", () => {
    expect(quickConnect("not a host")).toBe(false);
    expect(useWorkspace.getState().tabs).toHaveLength(0);
  });
});
