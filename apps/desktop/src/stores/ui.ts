import { create } from "zustand";
import { uid } from "../lib/utils";
import type { PromptEvent } from "../lib/types";

export type View = "hosts" | "snippets" | "keychain" | "tunnels" | "knownHosts" | "history" | "settings";

/**
 * What the command palette does when a host is picked: open a new tab (the default) or fill the
 * new pane of a split. Declared locally instead of importing `Orientation` from the workspace
 * store, to keep this store free of workspace imports.
 */
export type PaletteMode = { kind: "tab" } | { kind: "split"; paneId: string; orientation: "horizontal" | "vertical" };

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  action?: ToastAction;
  /** Stay until dismissed instead of disappearing after a few seconds. */
  sticky?: boolean;
}

export interface Toast {
  id: string;
  kind: "info" | "success" | "error";
  message: string;
  action?: ToastAction;
}

/** A prompt asked by the UI itself (password / passphrase / text input). */
export interface InputPrompt {
  id: string;
  title: string;
  message?: string;
  label: string;
  secret?: boolean;
  defaultValue?: string;
  confirmLabel?: string;
  resolve: (value: string | null) => void;
}

export interface ConfirmPrompt {
  id: string;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}

interface UiStore {
  view: View;
  setView: (v: View) => void;
  /** Group filter of the hosts view (`null` = all hosts). Shared by the sidebar and the hosts header. */
  hostGroup: string | null;
  setHostGroup: (id: string | null) => void;
  paletteOpen: boolean;
  paletteMode: PaletteMode;
  /** Always resets the mode, so the palette can never get stuck in split mode. */
  setPaletteOpen: (open: boolean) => void;
  openPaletteForSplit: (paneId: string, orientation: "horizontal" | "vertical") => void;
  snippetPaletteOpen: boolean;
  setSnippetPaletteOpen: (open: boolean) => void;
  toasts: Toast[];
  /** Shows a toast and returns its id. */
  toast: (message: string, kind?: Toast["kind"], opts?: ToastOptions) => string;
  /** Changes a toast that is still on screen (e.g. progress text). */
  updateToast: (id: string, patch: Partial<Omit<Toast, "id">>) => void;
  dismissToast: (id: string) => void;
  backendPrompts: PromptEvent[];
  pushBackendPrompt: (p: PromptEvent) => void;
  popBackendPrompt: (id: string) => void;
  inputPrompts: InputPrompt[];
  confirmPrompts: ConfirmPrompt[];
  closeInput: (id: string) => void;
  closeConfirm: (id: string) => void;
}

export const useUi = create<UiStore>((set) => ({
  view: "hosts",
  setView: (view) => set({ view }),
  hostGroup: null,
  setHostGroup: (hostGroup) => set({ hostGroup }),
  paletteOpen: false,
  paletteMode: { kind: "tab" },
  setPaletteOpen: (paletteOpen) => set({ paletteOpen, paletteMode: { kind: "tab" } }),
  openPaletteForSplit: (paneId, orientation) => set({ paletteOpen: true, paletteMode: { kind: "split", paneId, orientation } }),
  snippetPaletteOpen: false,
  setSnippetPaletteOpen: (snippetPaletteOpen) => set({ snippetPaletteOpen }),
  toasts: [],
  toast: (message, kind = "info", opts) => {
    const id = uid();
    set((s) => ({ toasts: [...s.toasts, { id, kind, message, action: opts?.action }] }));
    if (!opts?.sticky) setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), kind === "error" ? 7000 : 3500);
    return id;
  },
  updateToast: (id, patch) => set((s) => ({ toasts: s.toasts.map((t) => (t.id === id ? { ...t, ...patch } : t)) })),
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  backendPrompts: [],
  pushBackendPrompt: (p) => set((s) => ({ backendPrompts: [...s.backendPrompts, p] })),
  popBackendPrompt: (id) => set((s) => ({ backendPrompts: s.backendPrompts.filter((p) => p.id !== id) })),
  inputPrompts: [],
  confirmPrompts: [],
  closeInput: (id) => set((s) => ({ inputPrompts: s.inputPrompts.filter((p) => p.id !== id) })),
  closeConfirm: (id) => set((s) => ({ confirmPrompts: s.confirmPrompts.filter((p) => p.id !== id) })),
}));

export const toast = (message: string, kind?: Toast["kind"], opts?: ToastOptions) => useUi.getState().toast(message, kind, opts);

/** Ask the user for a value. Resolves to `null` when cancelled. */
export function promptInput(opts: Omit<InputPrompt, "id" | "resolve">): Promise<string | null> {
  return new Promise((resolve) => {
    const id = uid();
    useUi.setState((s) => ({ inputPrompts: [...s.inputPrompts, { ...opts, id, resolve }] }));
  });
}

export function confirmDialog(opts: Omit<ConfirmPrompt, "id" | "resolve">): Promise<boolean> {
  return new Promise((resolve) => {
    const id = uid();
    useUi.setState((s) => ({ confirmPrompts: [...s.confirmPrompts, { ...opts, id, resolve }] }));
  });
}
