/** Late morning on a Tuesday in San Francisco: stores are open, and it isn't his quiet hours. */
const START = Date.parse("2026-12-22T19:00:00Z")
/** How far this process's clock is from the real one, once it has been set. */
export let offset = 0

/** Moves every date the page, Worker or process it runs in reads, by the same amount. Time still passes. It is also sent as text, so it uses nothing outside itself. */
export function shiftDate(by) {
  const Real = Date, now = () => Real.now() + by
  globalThis.Date = new Proxy(Real, {
    construct: (target, args, made) => Reflect.construct(target, args.length ? args : [now()], made === globalThis.Date ? target : made),
    apply: () => new Real(now()).toString(),
    get: (target, key) => key === "now" ? now : Reflect.get(target, key),
  })
}

/** Starts the rig's clock at the same moment whatever the real time is, so a journey never depends on when it runs. A second rig in the process keeps the clock going. */
export function setClock() {
  if (offset) return
  setClockAt(START)
}

/** Starts the rig's clock at a chosen moment, for a journey about a particular time of day. */
export function setClockAt(ms) {
  const realNow = Date.now() - offset
  const next = ms - realNow
  const delta = next - offset
  if (delta) shiftDate(delta)
  offset = next
}

/** The same clock for a Worker started with `RIG_CLOCK`, whose alarms the runtime keeps by the real one; without it, time is left alone. `rested` gives a home its full allowance of messages back, and `aged` makes what it saved of his calendars and to-dos that much older. */
export const WORKER_CLOCK = `import { env } from "cloudflare:workers";
const by = Number((env as any).RIG_CLOCK ?? 0);
if (by) (${shiftDate})(by);
export const clocked = (Class: any) => class extends Class {
  constructor(ctx: any, env: any) {
    const { storage } = ctx, set = storage.setAlarm.bind(storage), get = storage.getAlarm.bind(storage);
    if (by) {
      storage.setAlarm = (at: number | Date, options?: unknown) => set(Number(at) - by, options);
      storage.getAlarm = async (options?: unknown) => { const at = await get(options); return at === null ? null : at + by; };
    }
    super(ctx, env);
  }
  get workBilling() { return (env as any).RIG_SCRIPTED_WORK === "on" ? undefined : super.workBilling; }
  async priorRun(runner: string, title: string) {
    return this.core().change((work: any) => {
      const thread = work.createThread({ title, runner }).id;
      work.say(thread, title, "me");
      const id = "run_" + crypto.randomUUID();
      work.store.add("run", { id, thread, agent: "remy", root: id, runner, title, state: "queued", sent: true, depth: 0, access: "write" });
      work.moveRun(id, "running");
      return thread;
    }).value;
  }
  async priorPlan(project: string, goal: string, pieces: unknown[]) {
    return this.core().change((work: any) => {
      const thread = work.createThread({ title: "Plan: " + goal, project, runner: "brain", read_only: true }).id;
      work.say(thread, "Plan this goal: " + goal, "me");
      return work.store.add("plan", { id: "pln_" + crypto.randomUUID(), title: goal, goal, project, state: "ready", thread, pieces }).id;
    }).value;
  }
  async rested() { await this.ctx.storage.delete("rateBuckets"); }
  async aged(ms: number) {
    this.ctx.storage.sql.exec("UPDATE plan_cache SET at = at - ?1, value = CASE WHEN json_type(value, '$.checked_at') IS NULL THEN value ELSE json_set(value, '$.checked_at', json_extract(value, '$.checked_at') - ?1) END", ms);
    for (const page of this.calendar.cache.calendarPages.pages.values()) {
      page.at -= ms;
      const read = page.value;
      for (const key of ["checked_at", "read_at", "oldest_at", "rows_at", "confirmed_from"]) {
        if (typeof read?.[key] === "number") read[key] -= ms;
      }
      for (const key of ["confirmed_at", "row_origins"]) {
        if (Array.isArray(read?.[key])) read[key] = read[key].map((at: number) => at - ms);
      }
    }
  }
};
`
