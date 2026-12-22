import { randomUUID } from "node:crypto"

/** The coding helper's end of `runner.v1` (docs/core-protocol.md). It keeps what it must save: the runs, and each report until the Brain has it. */
export class Runner {
  runs = new Map()
  started = []
  seen = new Set()

  constructor(mac) { this.write = (message) => mac.write(message) }

  hello() {
    this.write({ type: "runner.hello", name: "MacBook Pro", engines: ["codex"], parallel: 2, folders: [{ folder: "f1", name: "notes-api" }],
      runs: [...this.runs].map(([run, { active, begun }]) => ({ run, active, ...(begun ? { begun: begun.thread } : {}) })) })
  }

  hear(message) {
    if (message.type === "runner.ask") return this.hello()
    if (message.type === "runner.command") return this.take(message.command)
    if (message.type === "runner.ack") {
      const held = this.runs.get(message.run)
      if (held) held.begun = undefined
      return this.acked(message.run, message.seq)
    }
    if (message.type !== "runner.ready") return
    for (const [run, seq] of Object.entries(message.acked)) this.acked(run, seq)
    message.commands.forEach((command) => this.take(command))
    for (const [run, held] of this.runs) {
      if (held.begun) this.write(held.begun)
      if (held.reports.length) this.send(run)
    }
  }

  take(command) {
    this.write({ type: "runner.accept", command: command.command })
    if (this.seen.has(command.command) || command.op !== "start") return
    this.seen.add(command.command)
    this.runs.set(command.run, { active: true, next: 1, reports: [] })
    this.started.push(command)
    this.report(command.run, { type: "state", state: "running" })
  }

  acked(run, seq) {
    const held = this.runs.get(run)
    if (held) held.reports = held.reports.filter((one) => one.seq > seq)
  }

  send(run) {
    const { reports } = this.runs.get(run)
    this.write({ type: "runner.report", run, seq: reports[0].seq, reports: reports.map(({ report }) => report) })
  }

  report(run, ...reports) {
    const held = this.runs.get(run)
    for (const report of reports) {
      held.reports.push({ seq: held.next++, report })
      if (report.type === "state" && report.state !== "running") held.active = false
    }
    this.send(run)
  }

  /** He starts a task on the Mac itself. */
  begin(title, text) {
    const run = "run_" + randomUUID(), thread = "thr_" + randomUUID()
    const begun = { type: "runner.begin", run, thread, title, text, by: "me", folder: "f1" }
    this.runs.set(run, { active: true, begun, next: 1, reports: [] })
    this.write(begun)
    return { run, thread }
  }
}
