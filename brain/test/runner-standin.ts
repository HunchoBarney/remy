import type { RunnerCommand, RunnerOutbound, RunnerReport } from "../src/core-contract.ts";

type Start = Extract<RunnerCommand, { op: "start" }>;
interface Held { active: boolean; begun?: { thread: string }; next: number; unacked: { seq: number; report: RunnerReport }[] }

/**
 * A device at the far end of the runner protocol, keeping what a real one must keep on disk: the commands it accepted,
 * its runs and the reports nobody acknowledged. `link` carries its messages; while it is undefined nothing arrives.
 */
export class RunnerStandIn {
  link?: (message: object) => void;
  readonly runs = new Map<string, Held>();
  readonly started: Start[] = [];
  readonly told: RunnerCommand[] = [];
  private readonly seen = new Map<string, string | undefined>();
  /** What it does with a command it takes for the first time; the default starts, answers and stops at once. */
  act: (command: RunnerCommand) => void = (command) => {
    if (command.op === "start") this.report(command.run, { type: "state", state: "running" });
    if (command.op === "stop") this.report(command.run, { type: "state", state: "stopped" });
  };

  /** What it says it took doesn't arrive. */
  mute = false;
  /** He may merge from there. */
  merges = false;
  pins = false;
  /** Its agents can be given files. */
  files = false;
  /** What it was answered when it read a file. */
  readonly read: Extract<RunnerOutbound, { type: "runner.file" }>[] = [];

  constructor(readonly name = "Studio Mac", readonly parallel = 2) {}

  hello() {
    this.link?.({ type: "runner.hello", name: this.name, engines: ["codex"], parallel: this.parallel, folders: [{ folder: "f1", name: "remy", repo: "HunchoBarney/remy" }],
      ...(this.pins && { pins: true }),
      ...(this.merges ? { merges: true } : {}), ...(this.files ? { files: true } : {}), runs: [...this.runs].filter(([, held]) => held.active || held.unacked.length).map(([run, { active, begun }]) => ({ run, active, ...(begun ? { begun: begun.thread } : {}) })) });
  }

  hear(message: RunnerOutbound) {
    switch (message.type) {
      case "runner.ready": {
        for (const [run, seq] of Object.entries(message.acked)) this.acked(run, seq);
        message.commands.forEach((command) => this.take(command));
        this.runs.forEach(({ begun }) => begun && this.link?.(begun));
        return this.runs.forEach((held, run) => this.push(run, held));
      }
      case "runner.command": return this.take(message.command);
      case "runner.ack": {
        const held = this.runs.get(message.run);
        if (held) held.begun = undefined;
        return this.acked(message.run, message.seq);
      }
      case "runner.ask": return this.hello();
      case "runner.file": return void this.read.push(message);
    }
  }

  private take(command: RunnerCommand) {
    if (!this.seen.has(command.command)) {
      const refused = command.op === "message" && !this.runs.get(command.run)?.active ? "That work already ended." : undefined;
      this.seen.set(command.command, refused);
      if (command.op === "start" && !this.runs.has(command.run)) {
        this.runs.set(command.run, { active: true, next: 1, unacked: [] });
        this.started.push(command);
      }
      if (command.op === "merge" && !this.runs.has(command.run)) this.runs.set(command.run, { active: true, next: 1, unacked: [] });
      if (command.op === "stop" && !this.runs.has(command.run)) this.runs.set(command.run, { active: true, next: 1, unacked: [] });
      this.told.push(command);
      if (!this.mute) this.link?.({ type: "runner.accept", command: command.command, ...(refused ? { error: refused } : {}) });
      if (!refused) this.act(command);
    } else this.link?.({ type: "runner.accept", command: command.command, ...(this.seen.get(command.command) ? { error: this.seen.get(command.command) } : {}) });
  }

  /** Loses what it kept of the commands it took. */
  forget() { this.seen.clear(); }

  private acked(run: string, seq: number) {
    const held = this.runs.get(run);
    if (held) held.unacked = held.unacked.filter((kept) => kept.seq > seq);
  }

  private push(run: string, { unacked }: Held) {
    if (unacked.length) this.link?.({ type: "runner.report", run, seq: unacked[0].seq, reports: unacked.map(({ report }) => report) });
  }

  report(run: string, ...reports: RunnerReport[]) {
    const held = this.runs.get(run)!;
    if (!held.active && reports.some((report) => report.type === "state")) return;
    for (const report of reports) {
      held.unacked.push({ seq: held.next++, report });
      if (report.type === "state" && report.state !== "running") held.active = false;
    }
    this.push(run, held);
  }

  begin(run: string, thread: string, extra: object = {}) {
    const begun = { type: "runner.begin", run, thread, title: "Started here", ...extra };
    if (!this.runs.has(run)) this.runs.set(run, { active: true, begun, next: 1, unacked: [] });
    this.link?.(begun);
  }
}
