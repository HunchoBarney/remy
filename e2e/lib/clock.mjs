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
  offset = START - Date.now()
  shiftDate(offset)
}

/** The same clock for a Worker, whose alarms the runtime keeps by the real one. */
export const workerClock = () => `(${shiftDate})(${offset});
export const clocked = (Class: any) => class extends Class {
  constructor(ctx: any, env: any) {
    const { storage } = ctx, set = storage.setAlarm.bind(storage), get = storage.getAlarm.bind(storage);
    storage.setAlarm = (at: number | Date, options?: unknown) => set(Number(at) - ${offset}, options);
    storage.getAlarm = async (options?: unknown) => { const at = await get(options); return at === null ? null : at + ${offset}; };
    super(ctx, env);
  }
};
`
