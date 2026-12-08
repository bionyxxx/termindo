import { hostTitle } from "../stores/data";
import { toast } from "../stores/ui";
import { useWorkspace, type Orientation } from "../stores/workspace";
import type { ConnectTarget, Host, QuickConnect } from "./types";

/** Where to open a connection: the new pane of a split instead of a new tab. */
export interface SplitInto {
  paneId: string;
  orientation: Orientation;
}

/**
 * Opens a target as a new tab, or as the new pane of a split when `into` is given.
 * Falls back to a new tab when the source pane is gone (closed meanwhile).
 */
function openTarget(target: ConnectTarget, title: string, color?: string, into?: SplitInto) {
  const ws = useWorkspace.getState();
  if (into) {
    const source = ws.panes[into.paneId];
    if (source) {
      ws.splitPane(into.paneId, into.orientation, { target, title, color });
      // Splitting from the hosts list can target a tab that is not on screen.
      ws.setActiveTab(source.tabId);
      return;
    }
    toast("That pane was closed — opened in a new tab instead.");
  }
  ws.openTerminal(target, title, color);
}

export function connectHost(host: Host, into?: SplitInto) {
  openTarget({ hostId: host.id }, hostTitle(host), host.options.color, into);
}

export function sftpHost(host: Host) {
  useWorkspace.getState().openSftp({ hostId: host.id }, hostTitle(host), host.options.color);
}

/** Parse `user@host:port` (user optional). */
export function parseQuick(input: string): QuickConnect | null {
  const m = input.trim().match(/^(?:ssh\s+)?(?:([^@\s]+)@)?([A-Za-z0-9._\-[\]:]+?)(?::(\d{1,5}))?$/);
  if (!m || !m[2]) return null;
  return { username: m[1] ?? "", hostname: m[2], port: m[3] ? Number(m[3]) : 22 };
}

export function quickConnect(input: string, into?: SplitInto): boolean {
  const q = parseQuick(input);
  if (!q) return false;
  const title = `${q.username ? q.username + "@" : ""}${q.hostname}${q.port && q.port !== 22 ? ":" + q.port : ""}`;
  openTarget({ quick: q }, title, undefined, into);
  return true;
}
