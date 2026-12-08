import { Fragment, useEffect, useRef, useState } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import * as CM from "@radix-ui/react-context-menu";
import * as DM from "@radix-ui/react-dropdown-menu";
import { ChevronDown, ChevronUp, Columns2, Copy, Radio, RefreshCw, Rows2, Search, Server, X, Code2, FolderOpen } from "lucide-react";
import { layoutPaneIds, useWorkspace, type LayoutNode, type Orientation, type Pane, type TerminalTab } from "../stores/workspace";
import { useData } from "../stores/data";
import { useSettings } from "../stores/settings";
import { useUi } from "../stores/ui";
import { cn, isMac } from "../lib/utils";
import { MENU, MENU_ITEM, MENU_SEPARATOR, StatusDot, StatusPill } from "../components/ui";
import { findSession, getSession } from "./registry";
import { terminalTheme } from "./themes";

function SearchBar({ paneId, onClose }: { paneId: string; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [caseSensitive, setCase] = useState(false);
  const [regex, setRegex] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  const s = getSession(paneId);
  useEffect(() => ref.current?.focus(), []);
  const opts = { caseSensitive, regex, decorations: { matchOverviewRuler: "#facc15", activeMatchColorOverviewRuler: "#22d3ee", matchBackground: "#facc1555", activeMatchBackground: "#22d3ee88" } };
  const next = () => q && s.search.findNext(q, opts);
  const prev = () => q && s.search.findPrevious(q, opts);
  const close = () => {
    s.search.clearDecorations();
    onClose();
    s.focus();
  };
  return (
    <div className="absolute right-3 top-2 z-10 flex items-center gap-1 rounded-lg border border-line bg-panel-2 px-2 py-1 shadow-lg">
      <Search size={13} className="text-muted" />
      <input
        ref={ref}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          if (e.target.value) s.search.findNext(e.target.value, { ...opts, incremental: true });
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.shiftKey ? prev : next)();
          if (e.key === "Escape") close();
        }}
        placeholder="Search"
        className="w-44 bg-transparent px-1 text-[12px] outline-none"
      />
      <button className={cn("rounded px-1 text-[11px]", caseSensitive ? "bg-accent/20 text-accent" : "text-muted")} onClick={() => setCase(!caseSensitive)} title="Match case">
        Aa
      </button>
      <button className={cn("rounded px-1 font-mono text-[11px]", regex ? "bg-accent/20 text-accent" : "text-muted")} onClick={() => setRegex(!regex)} title="Regex">
        .*
      </button>
      <button className="rounded p-0.5 text-muted hover:text-fg" onClick={prev}>
        <ChevronUp size={14} />
      </button>
      <button className="rounded p-0.5 text-muted hover:text-fg" onClick={next}>
        <ChevronDown size={14} />
      </button>
      <button className="rounded p-0.5 text-muted hover:text-fg" onClick={close}>
        <X size={14} />
      </button>
    </div>
  );
}

/** Identity of the host a pane is connected to, for counting distinct hosts in a tab. */
function hostKey(pane: Pane): string {
  const t = pane.target;
  if (t.hostId) return `h:${t.hostId}`;
  if (t.quick) return `q:${t.quick.username}@${t.quick.hostname}:${t.quick.port ?? 22}`;
  return `p:${pane.id}`;
}

/**
 * Opens the command palette in "split" mode. Deferred so the dropdown / context menu finishes
 * closing first, otherwise it restores focus to its trigger and steals it from the palette input.
 */
function chooseHostForSplit(paneId: string, orientation: Orientation) {
  setTimeout(() => useUi.getState().openPaletteForSplit(paneId, orientation), 50);
}

function PaneView({ paneId, tab, multi }: { paneId: string; tab: TerminalTab; multi: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const pane = useWorkspace((s) => s.panes[paneId]);
  const { focusPane, closePane, splitPane } = useWorkspace();
  const themeId = useSettings((s) => s.settings.terminalTheme);
  const [searching, setSearching] = useState(false);
  const active = tab.activePaneId === paneId;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const session = getSession(paneId);
    session.attach(host);
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => session.fit());
    });
    ro.observe(host);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [paneId]);

  useEffect(() => {
    const onSearch = (e: Event) => {
      if ((e as CustomEvent<string>).detail === paneId) setSearching(true);
    };
    window.addEventListener("termindo:search", onSearch);
    return () => window.removeEventListener("termindo:search", onSearch);
  }, [paneId]);

  if (!pane) return null;
  const bg = terminalTheme(themeId).colors.background;

  const failed = pane.status === "closed" || pane.status === "error";
  const highlight = multi && active;

  return (
    <div
      data-pane-id={paneId}
      className={cn(
        "relative flex h-full w-full flex-col overflow-hidden rounded-[10px] border-[1.5px]",
        highlight ? "border-accent" : "border-transparent",
      )}
      style={{ background: bg }}
      onMouseDown={() => focusPane(paneId)}
    >
      <CM.Root>
        <CM.Trigger asChild>
          <div
            className={cn(
              "group/header flex h-[30px] shrink-0 items-center gap-2 px-3 font-mono text-[13px]",
              highlight ? "bg-accent/10 text-fg" : "bg-panel/70 text-fg-2",
            )}
          >
            <StatusDot status={pane.status} />
            <span className="truncate font-medium">{pane.title}</span>
            {pane.status === "error" && pane.error && <span className="truncate font-sans text-xs text-danger">— {pane.error}</span>}
            <div className="ml-auto flex items-center gap-0.5 text-muted">
              {failed && (
                <button className="rounded p-1 hover:bg-panel-3 hover:text-fg" title="Reconnect" onClick={() => void getSession(paneId).reconnect(true)}>
                  <RefreshCw size={14} />
                </button>
              )}
              <button
                className="rounded p-1 opacity-0 transition-opacity hover:bg-panel-3 hover:text-fg group-hover/header:opacity-100"
                title="Search (Ctrl+Shift+F)"
                onClick={() => setSearching(true)}
              >
                <Search size={14} />
              </button>
              <button className="rounded p-1 hover:bg-panel-3 hover:text-fg" title="Close pane (Ctrl+Shift+W)" onClick={() => closePane(paneId)}>
                <X size={14} />
              </button>
            </div>
          </div>
        </CM.Trigger>
        <CM.Portal>
          <CM.Content className={MENU}>
            <CM.Item className={MENU_ITEM} onSelect={() => splitPane(paneId, "horizontal")}>
              <Columns2 size={14} /> Split right
            </CM.Item>
            <CM.Item className={MENU_ITEM} onSelect={() => splitPane(paneId, "vertical")}>
              <Rows2 size={14} /> Split down
            </CM.Item>
            <CM.Item className={MENU_ITEM} onSelect={() => chooseHostForSplit(paneId, "horizontal")}>
              <Server size={14} /> Split right with host…
            </CM.Item>
            <CM.Item className={MENU_ITEM} onSelect={() => chooseHostForSplit(paneId, "vertical")}>
              <Server size={14} /> Split down with host…
            </CM.Item>
            <CM.Separator className={MENU_SEPARATOR} />
            <CM.Item className={MENU_ITEM} onSelect={() => void getSession(paneId).reconnect(true)}>
              <RefreshCw size={14} /> Reconnect
            </CM.Item>
            <CM.Item className={MENU_ITEM} onSelect={() => closePane(paneId)}>
              <X size={14} /> Close pane
            </CM.Item>
          </CM.Content>
        </CM.Portal>
      </CM.Root>
      <div className="relative min-h-0 flex-1">
        <div ref={hostRef} className="absolute inset-0" />
        {searching && <SearchBar paneId={paneId} onClose={() => setSearching(false)} />}
      </div>
    </div>
  );
}

function LayoutView({ node, tab, multi }: { node: LayoutNode; tab: TerminalTab; multi: boolean }) {
  if (node.type === "pane") return <PaneView paneId={node.paneId} tab={tab} multi={multi} />;
  const size = `${(100 / node.children.length).toFixed(2)}%`;
  return (
    <Group orientation={node.orientation} id={node.id} className="h-full w-full">
      {node.children.map((child, i) => (
        <Fragment key={child.type === "pane" ? child.paneId : child.id}>
          {i > 0 && <Separator className={node.orientation === "horizontal" ? "w-2" : "h-2"} />}
          <Panel id={child.type === "pane" ? child.paneId : child.id} defaultSize={size} minSize="8%">
            <LayoutView node={child} tab={tab} multi={multi} />
          </Panel>
        </Fragment>
      ))}
    </Group>
  );
}

function useAddress(pane: Pane | undefined): string {
  const hosts = useData((s) => s.hosts);
  if (!pane) return "";
  const t = pane.target;
  const h = t.hostId ? hosts.find((x) => x.id === t.hostId) : null;
  const user = h?.username ?? t.quick?.username ?? "";
  const host = h?.hostname ?? t.quick?.hostname ?? "";
  const port = h?.port ?? t.quick?.port ?? 22;
  return `${user ? `${user}@` : ""}${host}:${port}`;
}

const STATUS_LABEL: Record<Pane["status"], [string, "ok" | "warn" | "danger" | "muted"]> = {
  connected: ["Connected", "ok"],
  connecting: ["Connecting", "warn"],
  error: ["Error", "danger"],
  closed: ["Disconnected", "muted"],
};

function ToolButton({ icon: Icon, label, onClick, active, title }: { icon: typeof Search; label: string; onClick: () => void; active?: boolean; title?: string }) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={cn(
        "flex h-8 items-center gap-2 rounded-lg px-2.5 text-[13px] font-medium transition-colors",
        active ? "bg-warn/15 text-warn" : "bg-panel-2 text-fg-2 hover:bg-panel-3 hover:text-fg",
      )}
    >
      <Icon size={16} />
      {label}
    </button>
  );
}

/**
 * Split action with a chevron: the body keeps the old behaviour (duplicate the pane's host),
 * the chevron offers picking another host for the new pane.
 */
function SplitButton({
  icon: Icon,
  label,
  title,
  paneId,
  orientation,
}: {
  icon: typeof Search;
  label: string;
  title: string;
  paneId: string;
  orientation: Orientation;
}) {
  const splitPane = useWorkspace((s) => s.splitPane);
  return (
    <div className="flex h-8 items-stretch overflow-hidden rounded-lg bg-panel-2 text-fg-2">
      <button
        onClick={() => splitPane(paneId, orientation)}
        title={title}
        className="flex items-center gap-2 pl-2.5 pr-2 text-[13px] font-medium transition-colors hover:bg-panel-3 hover:text-fg"
      >
        <Icon size={16} />
        {label}
      </button>
      <DM.Root>
        <DM.Trigger asChild>
          <button
            title="Split with another host…"
            className="flex w-5 items-center justify-center border-l border-line/70 text-muted outline-none transition-colors hover:bg-panel-3 hover:text-fg"
          >
            <ChevronDown size={13} />
          </button>
        </DM.Trigger>
        <DM.Portal>
          <DM.Content align="end" sideOffset={4} className={MENU}>
            <DM.Item className={MENU_ITEM} onSelect={() => splitPane(paneId, orientation)}>
              <Copy size={14} /> Duplicate this host
            </DM.Item>
            <DM.Item className={MENU_ITEM} onSelect={() => chooseHostForSplit(paneId, orientation)}>
              <Server size={14} /> Choose host…
            </DM.Item>
          </DM.Content>
        </DM.Portal>
      </DM.Root>
    </div>
  );
}

function Toolbar({ tab }: { tab: TerminalTab }) {
  const pane = useWorkspace((s) => s.panes[tab.activePaneId]);
  const { toggleBroadcast, openSftp } = useWorkspace();
  const setSnippetPaletteOpen = useUi((s) => s.setSnippetPaletteOpen);
  const address = useAddress(pane);
  if (!pane) return null;
  const [label, tone] = STATUS_LABEL[pane.status];
  return (
    <div className="mx-2 flex h-11 shrink-0 items-center gap-3 rounded-[10px] bg-panel px-3">
      <StatusPill tone={tone}>{label}</StatusPill>
      <span className="truncate font-mono text-[13px] text-fg-2">{address}</span>
      <div className="flex-1" />
      <SplitButton icon={Columns2} label="Split right" title={`Split right (${isMac ? "⌘⇧D" : "Ctrl+Shift+D"})`} paneId={pane.id} orientation="horizontal" />
      <SplitButton icon={Rows2} label="Split down" title={`Split down (${isMac ? "⌘⇧E" : "Ctrl+Shift+E"})`} paneId={pane.id} orientation="vertical" />
      <ToolButton icon={Radio} label="Broadcast" title="Send keystrokes to every pane in this tab" active={tab.broadcast} onClick={() => toggleBroadcast(tab.id)} />
      <ToolButton icon={Code2} label="Snippets" title="Run snippet (Ctrl+Shift+S)" onClick={() => setSnippetPaletteOpen(true)} />
      <ToolButton icon={FolderOpen} label="SFTP" title="Open SFTP" onClick={() => openSftp(pane.target, pane.title, pane.color)} />
    </div>
  );
}

function StatusBar({ tab }: { tab: TerminalTab }) {
  const paneId = tab.activePaneId;
  const hosts = useData((s) => s.hosts);
  const pane = useWorkspace((s) => s.panes[paneId]);
  const [size, setSize] = useState<[number, number] | null>(null);
  useEffect(() => {
    // Only read an existing session; the pane view owns its creation.
    const term = findSession(paneId)?.term;
    if (!term) return setSize(null);
    setSize([term.cols, term.rows]);
    const d = term.onResize(({ cols, rows }) => setSize([cols, rows]));
    return () => d.dispose();
  }, [paneId]);
  const host = pane?.target.hostId ? hosts.find((h) => h.id === pane.target.hostId) : null;
  const termType = host?.options.termType || "xterm-256color";
  return (
    <div className="flex h-8 shrink-0 items-center gap-4 px-3.5 font-mono text-[11px] text-muted">
      <span>SSH</span>
      <span>UTF-8</span>
      <span>{termType}</span>
      {size && (
        <span>
          {size[0]}×{size[1]}
        </span>
      )}
      <span className="ml-auto font-sans">
        {isMac ? "⌥" : "Alt"}+←/→ switch pane · {isMac ? "⌘⇧D" : "Ctrl+Shift+D"} split · {isMac ? "⌘⇧⌥D" : "Ctrl+Shift+Alt+D"} split to host
      </span>
    </div>
  );
}

export function TerminalTabView({ tab }: { tab: TerminalTab }) {
  const panes = useWorkspace((s) => s.panes);
  const multi = tab.layout.type === "split";
  const ids = layoutPaneIds(tab.layout);
  // Panes in one tab can point at different hosts; say so, typing into several hosts is riskier.
  const hosts = new Set(ids.map((id) => panes[id]).filter((p): p is Pane => !!p).map(hostKey)).size;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 bg-bg">
      <Toolbar tab={tab} />
      {tab.broadcast && (
        <div className="mx-2 flex h-7 shrink-0 items-center justify-center gap-2 rounded-lg bg-warn/12 text-xs text-warn">
          <Radio size={13} />
          {hosts > 1
            ? `Broadcasting keystrokes to ${ids.length} panes across ${hosts} hosts`
            : "Broadcasting keystrokes to every pane in this tab"}
        </div>
      )}
      <div className="min-h-0 flex-1 px-2">
        <LayoutView node={tab.layout} tab={tab} multi={multi} />
      </div>
      <StatusBar tab={tab} />
    </div>
  );
}
