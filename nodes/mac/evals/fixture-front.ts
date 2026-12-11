import type { FixtureSurface } from "./form-journey.ts";

export type NativeWindow = { pid: number; window: number };
export type NativeFront = (NativeWindow & { kind: "browser" | "note" }) | "not-mine" | null;
export type OwnedDocument = { tab: string; focused: boolean };

export const sameWindow = (a: NativeWindow, b: NativeWindow) => a.pid === b.pid && a.window === b.window;

export function fixtureFront(
  native: NativeFront, browser: NativeWindow | undefined, note: NativeWindow | undefined,
  freshDocuments: () => OwnedDocument[],
): FixtureSurface | null {
  if (native === null) return null;
  if (native === "not-mine") return { kind: "other" };
  if (native.kind === "note") return note && sameWindow(native, note) ? { kind: "notes-fixture" } : { kind: "other" };
  if (browser && !sameWindow(native, browser)) return { kind: "other" };
  const active = freshDocuments().filter((read) => read.focused);
  return active.length === 1 ? { kind: "browser", tab: active[0]!.tab } : { kind: "other" };
}
