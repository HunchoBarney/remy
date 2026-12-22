// Loaded before each test file by node-tests.mjs. It stands in front of node:test's `test` to run one part of a file's
// tests, mark quarantined ones, and stop a file whose tests are done but which won't exit.
import { createHash } from "node:crypto"
import { writeFileSync, writeSync } from "node:fs"
import * as real from "node:test"
import { registerHooks } from "node:module"

const { part, parts, flaky, count, idleMs, stuckMs } = JSON.parse(process.env.REMY_TEST_RUN)
/** Every test's name, and an identity that also tells apart two tests of one name by their code. */
const names = [], identities = []
let mine = 0, idle, finished = false
const open = new Set()
const timers = new Map()
const realSetTimeout = setTimeout, realClearTimeout = clearTimeout

/** Remembers where each long timer began, to name the one that keeps a finished file open. */
for (const [start, stop] of [["setTimeout", "clearTimeout"], ["setInterval", "clearInterval"]]) {
  const set = globalThis[start], clear = globalThis[stop]
  globalThis[start] = Object.defineProperties((run, ms, ...args) => {
    const timer = set(run, ms, ...args)
    if (ms >= idleMs) timers.set(timer, new Error(`${start} ${ms} ms`))
    return timer
  }, Object.getOwnPropertyDescriptors(set))
  globalThis[stop] = (timer) => { timers.delete(timer); clear(timer) }
}

/**
 * Node forgets to abort a request that nothing holds any more, so a stand-in that only waits for the abort waits for ever,
 * now and then. Here a request lives as long as the signal that can abort it.
 */
const requests = new WeakMap()
globalThis.Request = new Proxy(Request, {
  construct(target, args, made) {
    const request = Reflect.construct(target, args, made), signal = args[1]?.signal
    if (signal) requests.set(signal, [...requests.get(signal) ?? [], request])
    return request
  },
})

/** Tests replace console.error, so this writes past it. */
const say = (text) => writeSync(2, text + "\n")

/** Starts the wait again each time a test ends. Unreferenced, so it only fires if something else keeps the process open. */
const watch = () => {
  realClearTimeout(idle)
  if (open.size) {
    idle = realSetTimeout(() => {
      say(`\nNo test finished for ${stuckMs / 1000} s. Still running: ${[...open].join(", ")}`)
      process.exit(97)
    }, stuckMs).unref()
  } else idle = realSetTimeout(() => {
    const held = [...timers].filter(([timer]) => timer.hasRef?.() && !timer._destroyed).map(([, from]) => from.stack.replace(/^Error: /, ""))
    say(`\nEvery test finished, but this file did not exit within ${idleMs / 1000} s. Something is still open: ${process.getActiveResourcesInfo().join(", ")}.\n${held.join("\n")}`)
    process.exit(97)
  }, idleMs).unref()
}

const wrap = (register) => (...args) => {
  const at = args.findIndex((a) => typeof a === "function")
  const options = args.slice(0, at < 0 ? args.length : at).find((a) => a && typeof a === "object") ?? {}
  const name = typeof args[0] === "string" ? args[0] : options.name ?? args[at]?.name
  names.push(name)
  identities.push(createHash("sha256").update(`${name}\n${args[at]}`).digest("base64").slice(0, 12))
  if ((names.length - 1) % parts !== part) return Promise.resolve()
  mine++
  const key = `${name} (#${names.length})`
  open.add(key)
  watch()
  const quarantine = flaky.find((q) => q.test === name)
  const done = register(name, quarantine ? { ...options, todo: `quarantined: ${quarantine.issue}` } : options, args[at])
  void done.then(() => { open.delete(key); watch() })
  return done
}

globalThis.__remyTest = Object.assign(wrap(real.test), { skip: wrap(real.test.skip), todo: wrap(real.test.todo), only: wrap(real.test.only) })
const stand = `data:text/javascript,${encodeURIComponent('export * from "node:test"; const test = globalThis.__remyTest; export { test, test as it, test as default };')}`
registerHooks({ resolve: (specifier, context, next) => specifier === "node:test" && !context.parentURL?.startsWith("data:") ? { url: stand, shortCircuit: true } : next(specifier, context) })

// A file that calls process.exit() skips whatever tests it had left, so that isn't a pass.
process.on("beforeExit", () => { finished = true })
process.on("exit", (code) => {
  if (!finished && code === 0) { say("\nThe file called process.exit() before it was done."); process.exitCode = 98 }
  writeFileSync(count, JSON.stringify({ names, identities, mine }))
})
