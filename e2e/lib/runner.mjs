import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { bearer, join } from "../../runner/src/sign-in.ts"

/** The coding helper's end of `runner.v1` (docs/core-protocol.md). It keeps what it must save: the runs, and each report until the Brain has it. */
export class Runner {
  runs = new Map()
  started = []
  /** What came for runs already going, once each. */
  told = []
  /** Runs whose work ends as a message reaches them. */
  over = new Set()
  seen = new Set()
  name = "MacBook Pro"
  codex = "managed"
  folders = [{ folder: "f1", name: "notes-api" }]

  constructor(mac) { this.write = (message) => mac.write(message) }

  hello() {
    this.write({ type: "runner.hello", name: this.name, codex: this.codex, engines: ["codex"], parallel: 2, folders: this.folders,
      ...(this.pins && { pins: true }), ...(this.planPairs && { plan_pairs: true }),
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
    const late = command.op === "message" && this.over.has(command.run)
    this.write({ type: "runner.accept", command: command.command, ...(late && { error: "That work already ended." }) })
    if (this.seen.has(command.command)) return
    this.seen.add(command.command)
    if (command.op === "message" && !late) this.told.push(command)
    if (command.op !== "start") return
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

export async function connectMac(mac) {
  const runner = mac.runner = new Runner(mac)
  const until = async (ready) => {
    for (let n = 0; n < 300; n++) {
      if (ready()) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error("The managed Mac never joined")
  }
  mac.setOnline(false)
  await until(() => !mac.features)
  mac.setOnline(true)
  await until(() => mac.features?.includes("runner.v1"))
  const at = mac.frames.length
  runner.hello()
  await until(() => mac.frames.slice(at).some(({ message }) => message.type === "runner.ready"))
  return runner
}

/** A PC he adds with a code from Remy, connected on its own and not through the Mac. The rig needs `brainVars: { RUNNERS: "on" }`. */
export async function addPc(rig, name) {
  const { code, error } = await rig.mac.ask({ type: "runners.invite" })
  if (!code) throw new Error("no code for a PC: " + error)
  const signIn = (await join(rig.cloud.url, code, name, "pc")).runner
  const { WebSocket } = rig.cloud.require("ws")
  const socket = new WebSocket(rig.cloud.url.replace(/^http/, "ws") + "/v1/runner", { headers: { authorization: bearer(signIn) } })
  const pc = Object.assign(new Runner({ write: (message) => socket.send(JSON.stringify(message)) }), { id: signIn.runner, name, codex: undefined, folders: [], close: () => socket.close() })
  socket.on("message", (data) => pc.hear(JSON.parse(data)))
  await once(socket, "open")
  pc.hello()
  return pc
}
