import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { cpus, tmpdir } from "node:os"
import { join } from "node:path"
import { offset, setClock, shiftDate } from "./clock.mjs"
import { cache, from, holdAddress, install, repo, startCloud } from "./cloud.mjs"
import { ME, macPlanner } from "./life.mjs"
import { Mac } from "./mac.mjs"
import { makeModel } from "./model.mjs"
import { makeServices } from "./services.mjs"
import { makeWhoop } from "./whoop.mjs"
import { buildHome } from "../rig.mjs"

const CHROMES = [
  process.env.REMY_RIG_CHROME,
  "/usr/bin/google-chrome",
  "/usr/local/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
]

const NEXT_VARS = { CORE: "on", MAIL_VIEW: "on", MAIL_JUDGE: "on", BOT_SCHEDULES: "on", RUNNERS: "on" }
const DEFAULT_KEYS_VARS = { RESPONSES_IN_FLIGHT_PER_INSTALL: "128", RESPONSES_PER_MINUTE: "2000" }
const sha256Hex = (text) => createHash("sha256").update(text).digest("hex")
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** Extracts the numeric pool session id from prefixed IDs like `trs_s3_1` or `ca_s3_gmail_2`. */
const sessionIdFrom = (value) => {
  if (typeof value !== "string") return undefined
  const match = /^(?:trs|ca)_s(\d+)_/.exec(value)
  return match ? Number(match[1]) : undefined
}

const MOVED = {
  Chat: ["Home", "New chat"],
  Tasks: ["Home", "To-dos"],
  Activity: ["Home", "What Remy did"],
  Inbox: ["Mail"],
  Contacts: ["People"],
}

const AREA_ATTR = {
  Home: "home",
  Mail: "mail",
  Create: "code",
  Bots: "bots",
  Calendar: "calendar",
  People: "contacts",
  Notes: "notes",
  Devices: "devices",
  Settings: "settings",
}

/**
 * Starts ONE warm local SQLite-backed workerd cloud (real remy-brain + real jarvis-keys)
 * and ONE warm pooled Chromium browser. Every `createSession()` mints an isolated account,
 * isolated Mac link, isolated stand-in services/model, and fresh Playwright BrowserContext
 * in milliseconds without restarting workerd or Chrome.
 */
export async function startPool({
  dir = mkdtempSync(join(tmpdir(), "remy-pool-")),
  headless = true,
  engine = process.env.REMY_RIG_ENGINE ?? "chromium",
  noBuild = Boolean(process.env.REMY_RIG_NO_BUILD),
  brainVars = {},
  keysVars = {},
  log = () => {},
} = {}) {
  const startedAt = performance.now()
  if (noBuild) process.env.REMY_RIG_NO_BUILD = "1"
  mkdirSync(dir, { recursive: true })

  // 1. Ensure dependencies & build Home/Brain/Keys once.
  const buildStart = performance.now()
  install()
  const cachedHome = join(cache, "home")
  const pages = noBuild && existsSync(join(cachedHome, "index.html")) ? cachedHome : buildHome()
  const buildMs = Math.round(performance.now() - buildStart)
  setClock()

  // 2. Per-session isolation maps for multiplexing ONE warm workerd cloud safely across concurrent flows.
  let nextId = 0
  let ownerUsed = false
  const byId = new Map()
  const byAccount = new Map()
  const byInstallHash = new Map()
  const activeSessions = new Set()

  const address = await holdAddress()
  const cloudURL = address.url
  const publicURL = "https://brain.remy.example"
  const whoop = makeWhoop(publicURL)
  const defaultModel = makeModel({ thinks: 20 })
  const defaultServices = await makeServices({ model: defaultModel, whoop, prefix: "s0_", streamMs: 5, cachedWorld: true, log: (line) => log("net[0] " + line) })

  const resolveServices = (url, body) => {
    if (url.hostname === "api.openai.com" && url.pathname === "/v1/responses") {
      const rec = body?.safety_identifier && byInstallHash.get(body.safety_identifier)
      return rec?.services ?? defaultServices
    }
    if (url.hostname === "backend.composio.dev") {
      const path = url.pathname.replace("/api/v3.1", "")
      if (path === "/tool_router/session" && body?.user_id) {
        return byAccount.get(body.user_id)?.services ?? defaultServices
      }
      if (path === "/connected_accounts") {
        const uid = url.searchParams.get("user_ids")
        if (uid && byAccount.has(uid)) return byAccount.get(uid).services
        const sid = sessionIdFrom(url.searchParams.get("connected_account_ids"))
        if (sid && byId.has(sid)) return byId.get(sid).services
      }
      if (path.startsWith("/connected_accounts/")) {
        const sid = sessionIdFrom(path.split("/")[2])
        if (sid && byId.has(sid)) return byId.get(sid).services
      }
      if (path.startsWith("/tool_router/session/")) {
        const sid = sessionIdFrom(path.split("/")[3])
        if (sid && byId.has(sid)) return byId.get(sid).services
      }
    }
    return defaultServices
  }

  const outbound = async (request, Response) => {
    const url = new URL(request.url)
    const text = request.method === "GET" || request.method === "HEAD" ? "" : await request.text()
    let body
    try { body = text ? JSON.parse(text) : undefined } catch {}
    const target = resolveServices(url, body)
    const forwarded = { url: request.url, method: request.method, headers: request.headers, text: async () => text }
    return target.outbound(forwarded, Response)
  }

  // 3. Boot ONE warm workerd cloud and ONE warm Playwright browser concurrently.
  const { chromium, webkit } = createRequire(join(repo, "nodes/mac/Home/package.json"))("playwright")

  const cloudPromise = (async () => {
    const t0 = performance.now()
    const cloud = await startCloud({
      dir: join(dir, "cloud"),
      address,
      outbound,
      log: (line) => log("worker " + line),
      brainVars: { BRAIN_URL: publicURL, ...NEXT_VARS, ...whoop.brainVars, ...brainVars },
      keysVars: { ...DEFAULT_KEYS_VARS, ...keysVars },
    })
    return { cloud, ms: Math.round(performance.now() - t0) }
  })()

  const browserPromise = (async () => {
    const t0 = performance.now()
    const useDejaVu = process.platform === "linux" && existsSync("/usr/share/fonts/truetype/dejavu")
    const browser = engine === "webkit"
      ? await webkit.launch({ headless })
      : await chromium.launch({
          headless,
          executablePath: CHROMES.find((path) => path && existsSync(path)),
          env: useDejaVu ? { ...process.env, FONTCONFIG_FILE: join(import.meta.dirname, "fontconfig.conf") } : undefined,
          args: [
            ...(useDejaVu ? ["--font-render-hinting=none"] : []),
            "--host-resolver-rules=MAP api.prod.whoop.com ~NOTFOUND",
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--use-gl=swiftshader",
            "--enable-unsafe-swiftshader",
          ],
        })
    return { browser, ms: Math.round(performance.now() - t0) }
  })()

  const [{ cloud, ms: cloudMs }, { browser, ms: browserMs }] = await Promise.all([cloudPromise, browserPromise])

  // 4. Shared lightweight HTTP server for Composio OAuth sign-in pages, routed by session prefix.
  const web = createServer((req, res) => {
    const url = new URL(req.url, "http://web")
    const id = url.pathname.split("/").pop()
    const sid = sessionIdFrom(id)
    const target = (sid && byId.get(sid)?.services) ?? defaultServices
    target.browser(req, res)
  })
  await new Promise((done) => web.listen(0, "127.0.0.1", done))
  const webURL = "http://127.0.0.1:" + web.address().port

  const { WebSocket } = cloud.require("ws")
  const namesCard = readFileSync(join(from.home, "nodes/mac/Sources/Remy/BrainLink.swift"), "utf8").includes('frame["card"]')

  const timings = {
    buildMs,
    cloudMs,
    browserMs,
    readyMs: Math.round(performance.now() - startedAt),
  }

  /**
   * Mints a fresh isolated account + Mac link + BrowserContext + Page in milliseconds.
   */
  async function createSession({
    name = ME.name,
    connected = ["gmail", "googlecalendar"],
    width = 1280,
    height = 800,
    dark = false,
    reducedMotion = "reduce",
    thinks = 30,
    streamMs = 8,
    setUpModel,
    mailbox = "usual",
    calendarRole,
    waitForNext = true,
    timeout = 15_000,
    local = macPlanner(),
    talk = false,
    owner = false,
    tv,
  } = {}) {
    if (owner && ownerUsed) throw new Error("Only one owner session is available per pool")
    if (owner) ownerUsed = true
    const t0 = performance.now()
    const id = ++nextId
    const sessionDir = join(dir, "s" + id)
    mkdirSync(sessionDir, { recursive: true })

    const model = makeModel({ thinks })
    setUpModel?.(model)
    const [services, inviteRes] = await Promise.all([
      makeServices({ model, mailbox, prefix: `s${id}_`, streamMs, cachedWorld: true, log: (line) => log(`net[${id}] ${line}`) }),
      owner ? cloud.admin("/admin/owner-code", { method: "POST" }) : cloud.admin("/admin/invites", { method: "POST", body: { name } }),
    ])
    if (inviteRes.status !== 201) throw new Error("Failed to mint invite for session " + id + ": " + inviteRes.text)
    const { code: ticket, account = { id: "owner" } } = inviteRes.json

    const opened = []
    const listeners = new Set()
    const open = (target) => {
      const url = String(target).replace("https://connect.composio.dev", webURL)
      opened.push(url)
      for (const listener of listeners) listener(url)
    }

    const installHashes = []
    const wrappedKeys = async (path, opts) => {
      const res = await cloud.keys(path, opts)
      if (path === "/v1/installs" && res.status === 201 && res.json?.installID) {
        const hash = sha256Hex(res.json.installID)
        installHashes.push(hash)
        byInstallHash.set(hash, rec)
      }
      return res
    }

    const mac = new Mac({
      next: true,
      namesCard,
      dir: join(sessionDir, "mac"),
      home: pages,
      brain: cloudURL,
      keys: wrappedKeys,
      WebSocket,
      open,
      local,
      talk,
      log: (line) => log(`mac[${id}] ${line}`),
    })
    mac.tv = tv

    const rec = { id, account: account.id, mac, services, model }
    byId.set(id, rec)
    byAccount.set(account.id, rec)

    if (calendarRole) services.calendarRole = calendarRole
    for (const app of connected) services.connect(account.id, app)

    // Sign in + start Mac and launch fresh BrowserContext in parallel!
    const [context] = await Promise.all([
      browser.newContext({
        viewport: { width, height },
        timezoneId: mac.timeZone,
        colorScheme: dark ? "dark" : "light",
        reducedMotion,
        deviceScaleFactor: 1,
      }),
      (async () => {
        await mac.signIn(ticket)
        await mac.start()
      })(),
    ])

    const errors = []
    const attach = (p) => {
      p.setDefaultTimeout(timeout)
      p.on("pageerror", (error) => errors.push("pageerror: " + String(error)))
      p.on("console", (line) => {
        if (line.type() === "error") errors.push("console.error: " + line.text())
      })
      return p
    }

    await context.addInitScript(shiftDate, offset)
    let page = attach(await context.newPage())

    // Wait for Mac features & page navigation concurrently.
    await Promise.all([
      page.goto(mac.url),
      (async () => {
        const deadline = Date.now() + 10_000
        while (!mac.features?.includes("core.v1") && Date.now() < deadline) await sleep(15)
        if (!mac.features?.includes("core.v1")) throw new Error("Mac session " + id + " never received core.v1 features")
      })(),
    ])

    if (waitForNext) {
      await page.locator("[data-shell=next]").waitFor({ state: "visible", timeout })
    }

    const areaBtn = (label) => page.getByRole("navigation", { name: "Areas" }).getByRole("button", { name: label, exact: true })

    const ask = async (text, { wait = 20_000 } = {}) => {
      const box = page.getByRole("main").getByRole("textbox").first()
      const fromIndex = mac.pageFrames.length
      const started = Date.now()
      await box.fill(text)
      await page.keyboard.press("Enter")
      let pressed = Date.now()
      while (Date.now() - started < wait) {
        const frames = mac.pageFrames.slice(fromIndex)
        const sent = frames.find(({ to, message }) => to === "mac" && message.type === "core.change" && message.command?.text === text)?.message
        if (!sent && Date.now() - pressed > 800 && (await box.inputValue().catch(() => "")) === text) {
          await box.press("Enter")
          pressed = Date.now()
        }
        const answer = sent && frames.find(({ to, message }) => to === "page" && message.id === sent.id)
        if (answer?.message.type === "error") return { text: answer.message.error, refused: true, ms: answer.at - started }
        const logId = sent?.command?.thread ?? answer?.message?.made
        const said = logId && frames
          .flatMap(({ to, at, message }) => (to === "page" && Array.isArray(message.events) ? message.events.map((event) => ({ at, event })) : []))
          .find(({ event }) => event.log === logId && event.body?.type === "message" && event.body?.from === "agent")
        if (said) return { text: said.event.body.text, thread: logId, ms: said.at - started }
        await sleep(25)
      }
      throw new Error(`Remy didn't answer "${text}" within ${wait / 1000}s`)
    }

    let closed = false
    let pageStart = 0
    const session = {
      id,
      account: account.id,
      mac,
      services,
      model,
      async allowWhoop() {
        const start = await fetch(opened.at(-1).replace(publicURL, cloudURL), { redirect: "manual" })
        const callback = whoop.server.allow(start.headers.get("location"), "yes")
        const reply = await fetch(callback.replace(publicURL, cloudURL), {
          headers: { cookie: start.headers.get("set-cookie").split(";")[0] },
        })
        return reply.text()
      },
      cloud,
      context,
      opened,
      errors,
      bootMs: Math.round(performance.now() - t0),
      get page() { return page },
      onOpen: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      fault: (match, options) => {
        const one = { match, ...options }
        services.faults.push(one)
        return () => { const at = services.faults.indexOf(one); if (at >= 0) services.faults.splice(at, 1) }
      },
      change: (command) => mac.ask({ type: "core.change", key: randomUUID(), command }),
      get: (query) => mac.ask({ type: "core.get", query }),
      text: () => page.locator("body").innerText(),
      async sees(what, waitMs = timeout) {
        const start = Date.now()
        await page.getByText(what).filter({ visible: true }).first().waitFor({ state: "visible", timeout: waitMs })
        return Date.now() - start
      },
      async waitForContactMail(email) {
        const deadline = Date.now() + timeout
        while (Date.now() < deadline) {
          const frames = mac.pageFrames.slice(pageStart)
          const request = frames.find(({ message }) => message.type === "mail.list" && message.view.query?.includes(email))
          if (request && frames.some(({ message }) => message.type === "mail.page" && message.id === request.message.id && !message.left)) {
            const details = page.getByRole("region", { name: "Contact details" })
            await details.locator('[aria-busy="true"]').first().waitFor({ state: "hidden" })
            return
          }
          await sleep(25)
        }
        throw new Error(`Contact mail never loaded for ${email}`)
      },
      async click(label) {
        await page.getByRole("button", { name: label }).or(page.getByRole("link", { name: label })).first().click()
      },
      async area(label) {
        await areaBtn(label).click()
        const expected = AREA_ATTR[label]
        if (expected) await page.locator(`[data-shell=next][data-area="${expected}"]`).waitFor({ state: "visible", timeout })
      },
      async go(place) {
        const [first, inside] = MOVED[place] ?? [place]
        await session.area(first)
        if (inside) await page.getByRole("button", { name: inside }).first().click()
      },
      ask,
      async setTheme(mode) {
        await page.emulateMedia({ colorScheme: mode === "dark" ? "dark" : "light" })
        await page.evaluate((m) => {
          localStorage.setItem("theme", m)
          document.documentElement.classList.toggle("dark", m === "dark")
          document.documentElement.style.colorScheme = m
        }, mode)
        await sleep(60)
      },
      async reopen() {
        await page.close()
        pageStart = mac.pageFrames.length
        page = attach(await context.newPage())
        await page.goto(mac.url)
        await page.locator("[data-shell=next]").waitFor({ state: "visible", timeout })
      },
      async signInPage(answer = "allow") {
        const tab = await context.newPage()
        await tab.goto(opened.at(-1))
        if (answer) await tab.locator("#" + answer).click()
        const body = await tab.locator("body").innerText()
        await tab.close()
        return body
      },
      async close() {
        if (closed) return
        closed = true
        activeSessions.delete(session)
        byId.delete(id)
        byAccount.delete(account.id)
        for (const hash of installHashes) byInstallHash.delete(hash)
        await context.close().catch(() => {})
        await mac.stop().catch(() => {})
        rmSync(sessionDir, { recursive: true, force: true })
      },
    }

    activeSessions.add(session)
    return session
  }

  /**
   * Executes an array of flow descriptors concurrently against this warm pool.
   */
  async function runFlows(items, { concurrency = Math.min(4, Math.max(1, cpus().length)), runner } = {}) {
    const results = new Array(items.length)
    let cursor = 0
    const worker = async () => {
      while (cursor < items.length) {
        const index = cursor++
        results[index] = await runner(items[index], index)
      }
    }
    const count = Math.min(Math.max(1, concurrency), items.length)
    await Promise.all(Array.from({ length: count }, worker))
    return results
  }

  async function stop() {
    await Promise.all([...activeSessions].map((s) => s.close()))
    await browser.close().catch(() => {})
    web.closeAllConnections()
    await new Promise((done) => web.close(done))
    await cloud.stop().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }

  return { cloud, browser, timings, createSession, runFlows, stop }
}
