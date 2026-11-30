/**
 * The typed-path eval's access to the Mac, with no Apple Events: ax.js (Accessibility, synthesized input, window lists,
 * OCR, Spaces) through osascript's ObjC bridge, open(1), the clipboard tools and the filesystem. Everything runs with
 * the grants the process running the eval already holds, so nothing here can raise an Automation prompt.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const HERE = dirname(new URL(import.meta.url).pathname);

export const APPS = {
  Notes: "com.apple.Notes", TextEdit: "com.apple.TextEdit", Mail: "com.apple.mail", Messages: "com.apple.MobileSMS", Safari: "com.apple.Safari",
  "Google Chrome": "com.google.Chrome", Arc: "company.thebrowser.Browser", Firefox: "org.mozilla.firefox", Finder: "com.apple.finder",
  Terminal: "com.apple.Terminal", Spotify: "com.spotify.client", Spotlight: "com.apple.Spotlight", Capy: "ai.capy.desktop", Remy: "com.karanvirkang.remy",
} as const;
export type App = keyof typeof APPS;

/** Key codes for the keys the eval presses. */
export const KEY = { a: 0, n: 45, v: 9, w: 13, u: 32, one: 18, return: 36, tab: 48, space: 49, delete: 51, escape: 53, leftBracket: 33, rightArrow: 124, leftArrow: 123 } as const;
export type Mod = "cmd" | "shift" | "ctrl" | "alt";

export interface Win { id: number; pid: number; owner: string; title: string; x: number; y: number; w: number; h: number }
/** Matches Accessibility elements: role, subrole, an exact title or description, text the title, description or value contains, or a window index. */
export interface Query { role?: string; subrole?: string; label?: string; contains?: string; window?: number }

export class Host {
  readonly home = homedir();
  readonly dir = join(homedir(), "RemyEval");

  ax<T>(command: string, args: object = {}): T {
    const out = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", join(HERE, "ax.js"), command, JSON.stringify(args)], { encoding: "utf8", timeout: 60_000 }).trim();
    return (out ? JSON.parse(out) : undefined) as T;
  }
  installed(app: string): boolean {
    return ["/Applications", "/System/Applications", "/System/Applications/Utilities", "/System/Library/CoreServices", join(this.home, "Applications")].some((d) => existsSync(join(d, app + ".app")));
  }
  front() { return this.ax<{ name: string; bundle: string | null; pid: number }>("front"); }
  frontIs(app: App) { return this.front().bundle === APPS[app]; }
  running(app: App) { return this.ax<boolean>("running", { bundle: APPS[app] }); }
  activate(app: App) { return this.ax<boolean>("activate", { bundle: APPS[app] }); }
  /** open(1): an app, a file or folder in an app, or a URL; LaunchServices, not Apple Events. */
  async open(args: string[], wait = 1500) { execFileSync("/usr/bin/open", args); await pause(wait); }
  windows(app?: App): Win[] { return this.ax("windows", app ? { bundle: APPS[app] } : {}); }
  /** The app's frontmost on-screen window, from the window list. */
  window(app: App): Win | undefined { return this.windows(app)[0]; }
  screen() { return this.ax<{ x: number; y: number; w: number; h: number }>("screen"); }
  /** Whether the app's focused element holds every one of the words; "unreadable" when it exposes no value. */
  focused(app: App, words: string[]) { return this.ax<{ role: string | null; subrole: string | null; has: string; empty: boolean }>("focused", { bundle: APPS[app], words }); }
  /** The lines of the focused element's value that contain the word, and nothing else from it. */
  lines(app: App, word: string) { return this.ax<string[]>("lines", { bundle: APPS[app], word }); }
  count(app: App, query: Query) { return this.ax<number>("count", { bundle: APPS[app], query }); }
  press(app: App, query: Query) { return this.ax<boolean>("press", { bundle: APPS[app], query }); }
  focus(app: App, query: Query) { return this.ax<boolean>("focus", { bundle: APPS[app], query }); }
  set(app: App, query: Query, value: string) { return this.ax<boolean>("set", { bundle: APPS[app], query, value }); }
  async key(code: number, mods: Mod[] = [], wait = 400) { this.ax("key", { code, mods }); await pause(wait); }
  async click(x: number, y: number, wait = 400) { this.ax("click", { x, y }); await pause(wait); }
  space() { return this.ax<number>("space"); }
  roles(app: App, depth = 8) { return execFileSync("/usr/bin/osascript", ["-l", "JavaScript", join(HERE, "ax.js"), "roles", JSON.stringify({ bundle: APPS[app], depth })], { encoding: "utf8" }); }
  /** Which of the words show in the app's front window, by on-device OCR of that window alone; the image is deleted at once. */
  seen(app: App, words: string[]): boolean[] {
    const w = this.window(app);
    if (!w) return words.map(() => false);
    const file = join(tmpdir(), "remy-eval-" + process.pid + ".png");
    try {
      execFileSync("/usr/sbin/screencapture", ["-x", "-o", "-l" + w.id, file]);
      return this.ax<boolean[]>("ocr", { path: file, words });
    } finally { rmSync(file, { force: true }); }
  }
  clipboard(): Buffer { return execFileSync("/usr/bin/pbpaste"); }
  setClipboard(data: Buffer | string) { execFileSync("/usr/bin/pbcopy", { input: data }); }
  /** Puts text into the focused field by pasting it, then gives the person's clipboard back. */
  async paste(text: string) {
    const kept = this.clipboard();
    this.setClipboard(text);
    await this.key(KEY.v, ["cmd"], 500);
    this.setClipboard(kept);
  }
  /** Empties the focused field, only while that app is in front. */
  async clear(app: App) { if (!this.frontIs(app)) return; await this.key(KEY.a, ["cmd"], 200); await this.key(KEY.delete, [], 300); }
  path(name: string) { return join(this.dir, name); }
  read(name: string) { try { return readFileSync(this.path(name), "utf8"); } catch { return undefined; } }
  write(name: string, text: string) { mkdirSync(this.dir, { recursive: true }); writeFileSync(this.path(name), text); return this.path(name); }
  exists(name: string) { return existsSync(this.path(name)); }
  remove(name: string) { rmSync(this.path(name), { force: true, recursive: true }); }
  volume(level?: number): number {
    if (level !== undefined) execFileSync("/usr/bin/osascript", ["-e", "set volume output volume " + Math.round(level)]);
    return Number(execFileSync("/usr/bin/osascript", ["-e", "output volume of (get volume settings)"], { encoding: "utf8" }).trim());
  }
}
