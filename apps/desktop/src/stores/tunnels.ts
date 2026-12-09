import { create } from "zustand";
import { api } from "../lib/api";
import type { TunnelStatus } from "../lib/types";

interface TunnelsStore {
  /** By forward id. */
  items: Record<string, TunnelStatus>;
  upsert: (t: TunnelStatus) => void;
  load: () => Promise<void>;
}

export const useTunnels = create<TunnelsStore>((set) => ({
  items: {},
  upsert: (t) => set((s) => ({ items: { ...s.items, [t.forwardId]: t } })),
  load: async () => {
    const list = await api.tunnelList();
    set({ items: Object.fromEntries(list.map((t) => [t.forwardId, t])) });
  },
}));
