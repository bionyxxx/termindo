import { useEffect } from "react";
import { Cable, Copy, Play, Square } from "lucide-react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { api, errorMessage } from "../lib/api";
import { PromptedSecrets } from "../lib/secrets";
import { hostTitle, useData } from "../stores/data";
import { useTunnels } from "../stores/tunnels";
import { promptInput, toast } from "../stores/ui";
import { Button, Caption, Empty, PageHeader, StatusDot } from "../components/ui";
import type { Host, PortForward, TunnelState } from "../lib/types";

// One per host, so a host's forwards share the password typed for its connection.
const secrets = new Map<string, PromptedSecrets>();

/** `port` is where it listens: for remote forwards, the port the server reported. */
function forwardSummary(f: PortForward, port: number | string): string {
  if (f.kind === "dynamic") return `D ${f.bindHost}:${port} (SOCKS5)`;
  if (f.kind === "remote") return `R server ${f.bindHost}:${port} → ${f.destHost}:${f.destPort}`;
  return `L ${f.bindHost}:${port} → ${f.destHost}:${f.destPort}`;
}

async function start(host: Host, f: PortForward): Promise<void> {
  let s = secrets.get(host.id);
  if (!s) secrets.set(host.id, (s = new PromptedSecrets()));
  try {
    await api.tunnelStart(s.addTo({ hostId: host.id }), f.id);
  } catch (e) {
    const request = s.request(e, hostTitle(host));
    if (request) {
      const { hostId, ...prompt } = request;
      const v = await promptInput({ ...prompt, secret: true, confirmLabel: "Connect" });
      if (v !== null) {
        s.set(hostId, v);
        return start(host, f);
      }
    }
    toast(errorMessage(e), "error");
  }
}

const DOT: Record<TunnelState, "connected" | "connecting" | "closed" | "error"> = {
  active: "connected",
  starting: "connecting",
  stopped: "closed",
  failed: "error",
};

function ForwardRow({ host, f }: { host: Host; f: PortForward }) {
  const st = useTunnels((s) => s.items[f.id]);
  const state = st?.state ?? "stopped";
  const running = state === "active" || state === "starting";
  const port = (state === "active" && st?.boundPort) || f.bindPort || "auto";
  // For a remote forward this is the address to use on the server.
  const local = `${f.bindHost === "0.0.0.0" ? "127.0.0.1" : f.bindHost}:${port}`;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_120px_auto] items-center gap-4 border-t border-line px-5 py-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <StatusDot status={DOT[state]} />
          <span className="selectable truncate font-mono text-sm text-fg">{forwardSummary(f, port)}</span>
          {f.label && <span className="truncate text-[13px] text-muted">{f.label}</span>}
        </div>
        {st?.error && <span className="selectable pl-[18px] text-xs text-danger">{st.error}</span>}
      </div>
      <span className="text-[13px] text-fg-2">
        {state === "active" ? `${st?.connections ?? 0} connection${st?.connections === 1 ? "" : "s"}` : state}
      </span>
      <div className="flex gap-2">
        <Button size="icon" variant="ghost" title={`Copy ${local}`} disabled={port === "auto"} onClick={() => void writeText(local)}>
          <Copy size={16} />
        </Button>
        {running ? (
          <Button size="icon" variant="danger" title="Stop" onClick={() => void api.tunnelStop(host.id, f.id).catch((e) => toast(errorMessage(e), "error"))}>
            <Square size={16} />
          </Button>
        ) : (
          <Button size="icon" variant="primary" title="Start" onClick={() => void start(host, f)}>
            <Play size={16} />
          </Button>
        )}
      </div>
    </div>
  );
}

export function TunnelsView() {
  const hosts = useData((s) => s.hosts).filter((h) => h.options.forwards?.length);
  useEffect(() => {
    void useTunnels.getState().load();
  }, []);
  return (
    <div className="px-8 pb-8 pt-4">
      <PageHeader title="Port forwarding" subtitle="Tunnels run over their own SSH connection, one per host, until you stop them or close the app." />
      {hosts.length === 0 ? (
        <Empty icon={<Cable size={22} />} title="No port forwards yet">
          Add them to a host under Edit host → Advanced → Port forwarding.
        </Empty>
      ) : (
        <div className="flex flex-col gap-4">
          {hosts.map((h) => (
            <div key={h.id} className="overflow-hidden rounded-xl bg-panel">
              <div className="bg-panel-2/60 px-5 py-3">
                <Caption>{hostTitle(h)}</Caption>
              </div>
              {h.options.forwards!.map((f) => (
                <ForwardRow key={f.id} host={h} f={f} />
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
