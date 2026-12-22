import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { totalmem } from "node:os";

export type Why = "memory" | "limit";

export interface Runner {
  readonly running: boolean;
  /** Approvals the person hasn't answered. Meanwhile the turn uses nothing. */
  readonly pendingApprovals: number;
  /** Its place in the line, from 1. 0 once it may start. */
  wait(position: number, why?: Why): void;
}

const LOOK_AGAIN_MS = 2_000;

/** One turn for each 2 GB: 4 at once on an 8 GB Mac. */
export const defaultLimit = () => Math.min(12, Math.max(2, Math.round(totalmem() / 2 ** 31)));

/** Whether the computer is short of memory, as the system itself judges it. */
export const memoryPressed = async (): Promise<boolean> => {
  try {
    if (process.platform === "darwin") {
      const level = await new Promise<string>((done, fail) =>
        execFile("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { timeout: 2_000 }, (error, out) => (error ? fail(error) : done(out))),
      );
      return Number(level) > 1;
    }
    const info = await readFile("/proc/meminfo", "utf8");
    const of = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(info)?.[1]);
    return of("MemAvailable") < of("MemTotal") / 10;
  } catch {
    return false;
  }
};

interface Entry {
  readonly runner: Runner;
  readonly start: () => void;
  shown?: string;
}

/** Lets only as many turns run as the computer can hold. One may always run, so work never stops. */
export class Slots {
  private readonly limit: number;
  private readonly pressed: () => Promise<boolean>;
  private readonly holding = new Set<Runner>();
  private line: Entry[] = [];
  private looking = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(input: { limit: number; pressed?: () => Promise<boolean> }) {
    this.limit = input.limit;
    this.pressed = input.pressed ?? memoryPressed;
  }

  /** Resolves when the turn may start, and rejects if it is stopped first. */
  enter(runner: Runner, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error("Stopped."));
      const stop = () => {
        this.line = this.line.filter((other) => other !== entry);
        reject(new Error("Stopped."));
        void this.look();
      };
      const entry: Entry = {
        runner,
        start: () => {
          signal.removeEventListener("abort", stop);
          this.holding.add(runner);
          if (entry.shown !== undefined) runner.wait(0);
          resolve();
        },
      };
      signal.addEventListener("abort", stop, { once: true });
      this.line.push(entry);
      void this.look();
    });
  }

  /** Counts a turn that began by itself. */
  hold(runner: Runner) {
    this.holding.add(runner);
  }

  leave(runner: Runner) {
    if (this.holding.delete(runner)) void this.look();
  }

  private async look() {
    if (this.looking) return;
    this.looking = true;
    clearTimeout(this.timer);
    try {
      let why: Why | undefined;
      while (this.line.length > 0) {
        const working = [...this.holding].filter((runner) => runner.running && runner.pendingApprovals === 0).length;
        why = working === 0 ? undefined : working >= this.limit ? "limit" : (await this.pressed()) ? "memory" : undefined;
        if (why !== undefined) break;
        this.line.shift()?.start();
      }
      this.line.forEach((entry, index) => {
        const shown = `${index + 1} ${why}`;
        if (entry.shown === shown) return;
        entry.shown = shown;
        entry.runner.wait(index + 1, why);
      });
    } finally {
      this.looking = false;
      // Memory and approvals change without telling this.
      if (this.line.length > 0) this.timer = setTimeout(() => void this.look(), LOOK_AGAIN_MS);
    }
  }
}
