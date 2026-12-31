import type { CoreChange, CoreOutbound, CoreQuery, HostedRunUsage } from "../../../../../brain/src/core-contract"
import { hostedReplyRun, personalHostedChat } from "../../../../../brain/src/core/hosted-usage"
import type { Copy } from "./copy"

const PAGE = 200
type Reply = Extract<CoreOutbound, { type: "core" }>
type Recheck = {
  copy: Copy
  starting: number
  current: () => boolean
  get: (query: Extract<CoreQuery, { op: "events" }>) => Promise<Reply>
  changed: () => void
}

export class HostedUsageHistory {
  private held = new Map<string, Map<string, HostedRunUsage>>()
  private checking = new Map<string, { starting: number }>()

  get(log: string) { return this.held.get(log) }
  forget(log: string) {
    this.held.get(log)?.clear()
    this.held.delete(log)
    this.checking.delete(log)
  }

  clear() {
    for (const saved of this.held.values()) saved.clear()
    this.held.clear()
    this.checking.clear()
  }

  evict(copy: Copy, changes: CoreChange[]) {
    const logs = new Set<string>(), runs = new Set<string>()
    for (const change of changes) {
      if (!("gone" in change)) continue
      const { gone, revision } = change
      if (change.kind === "thread" && (copy.get("thread", gone)?.revision ?? -1) < revision) {
        this.forget(gone)
        logs.add(gone)
      }
      if (change.kind === "run") {
        const run = copy.get("run", gone)
        if (run && run.revision >= revision) continue
        if (run) logs.add(run.thread)
        runs.add(gone)
      }
    }
    if (runs.size) for (const [log, saved] of this.held) {
      for (const run of saved.keys()) if (runs.has(run)) {
        saved.delete(run)
        logs.add(log)
      }
      if (!saved.size) this.held.delete(log)
    }
    return logs
  }

  keep(log: string, copy: Copy, reply: Reply, requested?: ReadonlyMap<number, string>) {
    if (!reply.hosted_usage?.length || !personalHostedChat(copy.get("thread", log))) return false
    const runs = new Set(reply.events?.flatMap((event) => {
      const run = event.log === log && hostedReplyRun(event)
      return run && (!requested || requested.get(event.seq) === run) ? [run] : []
    }))
    const saved = this.held.get(log) ?? new Map<string, HostedRunUsage>()
    let found = false
    for (const [run, usage] of reply.hosted_usage) if (runs.has(run) && !copy.has("run", run)) {
      saved.set(run, usage)
      found = true
    }
    if (found) this.held.set(log, saved)
    return found
  }

  async restore(log: string, { copy, starting, current, get, changed }: Recheck) {
    const held = copy.logs.get(log)
    if (!held?.events.length || !current() || !personalHostedChat(copy.get("thread", log)) ||
        this.checking.get(log)?.starting === starting) return

    const lastReply = new Map<string, number>()
    const missing: [seq: number, run: string][] = []
    const saved = this.held.get(log)
    for (const event of held.events) {
      const { run, body, seq } = event
      if (!run || copy.has("run", run) || saved?.has(run)) continue
      if (hostedReplyRun(event)) lastReply.set(run, seq)
      if (body.type !== "run" || body.state !== "done") continue
      const last = lastReply.get(run)
      if (last !== undefined) missing.push([last, run])
      lastReply.delete(run)
    }
    if (!missing.length) return
    missing.sort(([a], [b]) => a - b)

    const task = { starting }
    this.checking.set(log, task)
    const relevant = () => current() && this.checking.get(log) === task && personalHostedChat(copy.get("thread", log))
    try {
      for (let i = 0; i < missing.length && relevant();) {
        const start = missing[i][0], lines = new Map<number, string>()
        let end = start
        do {
          const [seq, run] = missing[i++]
          if (copy.has("run", run) || this.held.get(log)?.has(run)) continue
          lines.set(seq, run)
          end = seq
        } while (i < missing.length && missing[i][0] - start < PAGE)
        if (!lines.size) continue
        const first = lines.keys().next().value!
        const reply = await get({ op: "events", log, after: first - 1, before: end + 1, limit: end - first + 1 })
        if (relevant() && this.keep(log, copy, reply, lines)) changed()
      }
    } finally {
      if (this.checking.get(log) === task) this.checking.delete(log)
    }
  }
}
