import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { connect, createServer } from "node:net"
import { join, resolve } from "node:path"
import { offset, WORKER_CLOCK } from "./clock.mjs"

export const repo = resolve(import.meta.dirname, "../..")
export const cache = process.env.REMY_RIG_CACHE_LOCAL ?? join(repo, "e2e/.cache")
/** The checkout each part comes from: this one, unless REMY_RIG_BRAIN, REMY_RIG_KEYS or REMY_RIG_HOME names another. */
export const from = { brain: resolve(process.env.REMY_RIG_BRAIN ?? repo), "jarvis-keys": resolve(process.env.REMY_RIG_KEYS ?? repo), home: resolve(process.env.REMY_RIG_HOME ?? repo) }

const run = (command, args, cwd) => {
  const done = spawnSync(command, args, { cwd, encoding: "utf8", env: { ...process.env, CI: "1", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", WRANGLER_SEND_METRICS: "false" } })
  if (done.status !== 0) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}\n${(done.stdout + done.stderr).slice(-3000)}`)
}

/** Installs each part's packages, and again whenever its lockfile has changed since. */
export function install() {
  for (const [part, root, lockfile, command, ...args] of [["brain", from.brain, "pnpm-lock.yaml", "corepack", "pnpm", "install", "--frozen-lockfile"],
    ["jarvis-keys", from["jarvis-keys"], "pnpm-lock.yaml", "corepack", "pnpm", "install", "--frozen-lockfile"], ["nodes/mac/Home", from.home, "package-lock.json", "npm", "ci"]]) for (const checkout of new Set([repo, root])) {
    const lock = readFileSync(join(checkout, part, lockfile), "utf8")
    const installed = join(checkout, part, "node_modules/.rig-lock")
    if (existsSync(installed) && readFileSync(installed, "utf8") === lock) continue
    run(command, args, join(checkout, part))
    writeFileSync(installed, lock)
  }
}

const wrangler = () => realpathSync(join(repo, "brain/node_modules/wrangler"))
/** Loads what wrangler itself runs on: workerd's Miniflare and its WebSocket library. */
export const wranglerRequire = () => createRequire(join(wrangler(), "package.json"))

const varsOf = (text) => {
  const section = text.split(/^\[vars\]\s*$/m)[1]?.split(/^\[/m)[0] ?? ""
  return Object.fromEntries([...section.matchAll(/^([A-Z0-9_]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/gm)].map(([, key, quoted, literal]) => [key, literal ?? JSON.parse(`"${quoted}"`)]))
}

/** What each Worker is built from: its own code, with every object on the rig's clock (`clock.mjs`). */
const PARTS = {
  brain: { source: "src/index.ts", objects: ["Directory", "Home", "RunnerGate", "PhoneLine"], rest: ["default", "BrainAdmin", "BillingSite"] },
  "jarvis-keys": { source: "src/worker.ts", objects: ["LedgerObject", "LiveMeter", "PhoneLive"], rest: ["default", "BillingAccount", "InstallAdmin"] },
}
const entryOf = (root, { source, objects, rest }) => {
  const file = join(root, source), path = JSON.stringify(file), code = readFileSync(file, "utf8")
  return `import { clocked } from "./clock.ts";\nimport * as worker from ${path};\nexport { ${rest.join(", ")} } from ${path};\n`
    + objects.filter((name) => new RegExp(`^export (?:class ${name}|\\{ ${name} \\})`, "m").test(code)).map((name) => `export const ${name} = clocked(worker.${name});\n`).join("")
}
/** Builds the Brain or jarvis-keys the way a deploy would, or takes the last build when REMY_RIG_NO_BUILD is set. */
export function bundle(name) {
  const root = join(from[name], name)
  const out = join(cache, name)
  const script = join(out, "dist/entry.js")
  if (!process.env.REMY_RIG_NO_BUILD || !existsSync(script)) {
    mkdirSync(out, { recursive: true })
    const entry = join(out, "entry.ts")
    writeFileSync(join(out, "clock.ts"), WORKER_CLOCK)
    writeFileSync(entry, entryOf(root, PARTS[name]))
    run(process.execPath, [join(wrangler(), "bin/wrangler.js"), "deploy", entry, "--dry-run", "--outdir", join(out, "dist"), "-c", join(root, "wrangler.toml")], root)
  }
  return { script, vars: varsOf(readFileSync(join(root, "wrangler.toml"), "utf8")) }
}

/** Remy's address, open from before anyone is told it until the rig stops, so nothing else on the machine can take it. Whatever comes in goes on to the port the cloud started on, and is turned away while there is no cloud. */
export async function holdAddress() {
  const callers = new Set()
  let port
  const server = createServer({ allowHalfOpen: true, noDelay: true }, (caller) => {
    if (!port) return caller.destroy()
    const cloud = connect({ port, host: "127.0.0.1", allowHalfOpen: true, noDelay: true })
    callers.add(caller)
    caller.on("error", () => {}).on("close", () => { callers.delete(caller); cloud.destroy() })
    cloud.on("error", () => {}).on("close", () => caller.destroy())
    caller.pipe(cloud).pipe(caller)
  })
  await new Promise((done, failed) => server.once("error", failed).listen(0, "127.0.0.1", done))
  // A rig that fails to start has nothing to stop, and must still let its process end.
  server.unref()
  return {
    url: "http://127.0.0.1:" + server.address().port,
    leadTo: (url) => { port = Number(new URL(url).port) },
    leadNowhere: () => { port = undefined },
    close: () => { server.close(); for (const caller of callers) caller.destroy() },
  }
}

export async function startCloud({ dir, outbound, address, log = () => {}, brainVars = {}, keysVars = {}, phone = false }) {
  if (process.env.REMY_RIG_LIVE && brainVars.RIG_SCRIPTED_WORK) throw new Error("Scripted work requires the stand-in model")
  const brain = bundle("brain"), keys = bundle("jarvis-keys")
  const clock = offset ? { RIG_CLOCK: String(offset) } : {}
  const require = wranglerRequire()
  const { Miniflare, Response, Log, LogLevel, convertV4MiniflareOptions } = require("miniflare")
  const worker = { modules: true, compatibilityDate: "2026-11-01", compatibilityFlags: ["nodejs_compat"], outboundService: async (request) => outbound(request, Response) }
  const options = {
    host: "127.0.0.1", port: 0, log: new Log(LogLevel.ERROR),
    handleStructuredLogs: ({ level, message }) => log(`${level}: ${message}`),
    resourcePersistencePath: dir,
    cf: { country: "US", region: "California", regionCode: "CA", city: "San Francisco", latitude: "37.7749", longitude: "-122.4194", timezone: "America/Los_Angeles", colo: "SFO", asn: 7922 },
    workers: [
      {
        ...worker, name: "brain", scriptPath: brain.script, modulesRoot: join(cache, "brain/dist"),
        bindings: { ...clock, ...brain.vars, COMPOSIO_API_KEY: "rig-composio", KEYS_TOKEN: "jv1_" + "r".repeat(43), CLI_TOKEN: "rig-cli", ADMIN_OWNER_GRANT: "on", ...(process.env.REMY_RIG_LIVE ? { WEB_SEARCH_SOURCES: "on" } : { ACCOUNT_SIGN_OUT: "on" }), ...brainVars },
        durableObjects: { HOME: { className: "Home", useSQLite: true }, DIRECTORY: { className: "Directory", useSQLite: true }, RUNNER_GATE: { className: "RunnerGate", useSQLite: true }, ...(phone ? { PHONE_LINE: { className: "PhoneLine", useSQLite: true } } : {}) },
        serviceBindings: { KEYS: "keys", KEYS_ADMIN: { name: "keys", entrypoint: "InstallAdmin" } },
        ratelimits: { ADMIN_RATE: { namespace_id: "1", simple: { limit: 1000, period: 60 } } },
      },
      {
        ...worker, name: "keys", scriptPath: keys.script, modulesRoot: join(cache, "jarvis-keys/dist"),
        bindings: { ...clock, ...keys.vars, OPENAI_API_KEY: "sk-rig", TYPESAFE_API_KEY: "ts-rig", ADMIN_TOKEN: "rig-admin", GLOBAL_DAILY_CENTS: "1000000", MEMBER_DAILY_CENTS: "100000", MEMBER_MONTHLY_CENTS: "1000000", ...keysVars },
        durableObjects: { LEDGER: { className: "LedgerObject", useSQLite: true }, LIVE_METER: { className: "LiveMeter", useSQLite: true }, ...(phone ? { PHONE_CALLS: { className: "PhoneLive", useSQLite: true } } : {}) },
        ratelimits: { IP_LIMITER: { namespace_id: "2", simple: { limit: 100000, period: 60 } } },
        r2Buckets: ["CRASH_REPORTS"],
      },
      {
        modules: true, compatibilityDate: "2026-11-01", name: "admin",
        script: `export default { fetch(request, env) { return env.BRAIN.fetch(request) } }`,
        serviceBindings: { BRAIN: { name: "brain", entrypoint: "BrainAdmin" } },
      },
    ],
  }
  let mf, workers
  const boot = async () => {
    mf = new Miniflare(convertV4MiniflareOptions(options))
    address.leadTo(await mf.ready)
    const [keys, admin] = await Promise.all([mf.getWorker("keys"), mf.getWorker("admin")])
    workers = { keys, admin }
  }
  await boot()
  if (phone) {
    // The Brain's own install, for work no device asked for: registered and put on a tier as the owner does by hand.
    const file = join(dir, "brain-token")
    if (!existsSync(file)) {
      const made = await (await workers.keys.fetch("http://rig/v1/installs", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()
      await workers.keys.fetch(`http://rig/admin/installs/${made.installID}/tier`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer rig-admin" }, body: JSON.stringify({ tier: "developer" }) })
      writeFileSync(file, made.token)
    }
    options.workers[0].bindings.KEYS_TOKEN = readFileSync(file, "utf8")
    address.leadNowhere()
    await mf.dispose()
    await boot()
  }
  /** Kills the Brain and jarvis-keys where they stand, with nothing closed or finished, and starts them again on what they had stored. */
  const crash = async () => {
    address.leadNowhere()
    for (const pid of spawnSync("pgrep", ["-P", String(process.pid), "workerd"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)) process.kill(Number(pid), "SIGKILL")
    await mf.dispose().catch(() => {})
    await boot()
  }
  /** Leaves a home as a minute without a message would: with its full allowance of them. The limit itself stays. */
  const rested = async (home) => {
    const { HOME } = await mf.getBindings("brain")
    await HOME.get(HOME.idFromName(home)).rested()
  }
  /** What a home saved of his calendars and to-dos becomes this much older, as if he had last looked that long ago. */
  const aged = async (home, ms) => {
    const { HOME } = await mf.getBindings("brain")
    await HOME.get(HOME.idFromName(home)).aged(ms)
  }
  const priorRun = async (home, runner, title) => {
    const { HOME } = await mf.getBindings("brain")
    return HOME.get(HOME.idFromName(home)).priorRun(runner, title)
  }
  const priorPlan = async (home, project, goal, pieces) => {
    const { HOME } = await mf.getBindings("brain")
    return HOME.get(HOME.idFromName(home)).priorPlan(project, goal, pieces)
  }
  const via = (name) => async (path, { method = "GET", headers = {}, body } = {}) => {
    const reply = await workers[name].fetch(`http://rig${path}`, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const text = await reply.text()
    let json
    try { json = JSON.parse(text) } catch {}
    return { status: reply.status, json, text }
  }
  return { url: address.url, keys: via("keys"), admin: via("admin"), crash, rested, aged, priorRun, priorPlan, stop: async () => { address.close(); await mf.dispose() }, require }
}
