import { randomUUID } from "node:crypto";
import { ranSome, type TestPlan } from "./affected.ts";
import type { Ran } from "./commands.ts";

type Emit = (event: string, params: Record<string, unknown>) => void;

/** How a test run ended, as `checks.finished` says it. */
export interface Tested {
  readonly outcome: "passed" | "failed" | "stopped" | "noCommand";
  readonly ms: number;
  readonly command?: string;
  readonly exitCode?: number;
  readonly why?: string;
}

/** Test runs under way, at most one in each task. */
export class Checks {
  private readonly runs = new Map<string, { readonly threadId: string; readonly abort: AbortController; readonly ended: Promise<Tested> }>();
  private readonly emit: Emit;
  private readonly idle: () => void;

  constructor(emit: Emit, idle: () => void) {
    this.emit = emit;
    this.idle = idle;
  }

  get busy() {
    return this.runs.size > 0;
  }

  has(runId: string): boolean {
    return this.runs.has(runId);
  }

  on(threadId: string): boolean {
    return [...this.runs.values()].some((run) => run.threadId === threadId);
  }

  /** How the tests that run in this task end, if any do. */
  over(threadId: string): Promise<Tested> | undefined {
    return [...this.runs.values()].find((run) => run.threadId === threadId)?.ended;
  }

  /** Without a plan there is no command to run, which is said the same way as a result. */
  start(threadId: string, plan: Promise<TestPlan | undefined>, run: (line: string, signal: AbortSignal, output: (text: string) => void) => Promise<Ran>): string {
    const runId = randomUUID();
    const abort = new AbortController();
    const begun = Date.now();
    const ended = (async () => {
      const finish = (outcome: Tested["outcome"], more: Omit<Tested, "outcome" | "ms"> = {}): Tested => {
        const result = { outcome, ms: Date.now() - begun, ...more };
        this.emit("checks.finished", { runId, threadId, ...result });
        return result;
      };
      const output = (text: string) => this.emit("checks.output", { runId, text });
      let command: { command?: string; scopeUsed?: string; why?: string } = {};
      try {
        const planned = await plan;
        if (!planned) return finish("noCommand", { why: "This project has no test command yet." });
        const { line, scopeUsed, why, instead } = planned;
        command = { command: line, scopeUsed, why };
        let ran = await run(line, abort.signal, output);
        if (instead && !ran.stopped && !ran.tookTooLong && !ranSome(ran)) {
          command = { command: instead.line, scopeUsed: instead.scopeUsed, why: instead.why };
          ran = await run(instead.line, abort.signal, output);
        }
        const { exitCode, stopped, tookTooLong } = ran;
        if (stopped) return finish("stopped", command);
        if (tookTooLong) return finish("failed", { ...command, why: "The tests took too long, so Remy ended them." });
        return finish(exitCode === 0 ? "passed" : "failed", { ...command, ...(exitCode === undefined ? {} : { exitCode }) });
      } catch {
        return finish(abort.signal.aborted ? "stopped" : "failed", { ...command, why: "The tests couldn't be started." });
      }
    })().finally(() => {
      this.runs.delete(runId);
      this.idle();
    });
    this.runs.set(runId, { threadId, abort, ended });
    return runId;
  }

  async stop(runId: string): Promise<boolean> {
    const run = this.runs.get(runId);
    run?.abort.abort();
    await run?.ended;
    return run !== undefined;
  }

  async stopOn(threadId: string) {
    await Promise.all([...this.runs].filter(([, run]) => run.threadId === threadId).map(([runId]) => this.stop(runId)));
  }

  async close() {
    await Promise.all([...this.runs.keys()].map((runId) => this.stop(runId)));
  }
}
