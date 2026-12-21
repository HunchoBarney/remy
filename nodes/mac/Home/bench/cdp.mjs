// A minimal Chrome DevTools Protocol client over Node's built-in WebSocket, so the benchmark needs no browser library.
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const candidates = [process.env.CHROME, "/usr/local/bin/chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]

export async function launch() {
  const bin = candidates.find((c) => c && existsSync(c))
  if (!bin) throw new Error("No Chromium found; set CHROME to its path.")
  const dir = await mkdtemp(join(tmpdir(), "remy-home-bench-"))
  const proc = spawn(bin, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--window-size=1080,720", "--no-sandbox", "about:blank",
  ], { stdio: "ignore" })
  let port
  for (let i = 0; i < 200 && !port; i++) {
    await new Promise((r) => setTimeout(r, 50))
    try { port = (await readFile(join(dir, "DevToolsActivePort"), "utf8")).split("\n")[0] } catch {}
  }
  if (!port) throw new Error("Chromium did not start.")
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
  const conn = await connect(webSocketDebuggerUrl)
  return {
    conn,
    async page() {
      const { targetId } = await conn.send("Target.createTarget", { url: "about:blank" })
      const { sessionId } = await conn.send("Target.attachToTarget", { targetId, flatten: true })
      const s = (method, params) => conn.send(method, params, sessionId)
      return { send: s, on: (event, fn) => conn.on(event, fn, sessionId), close: () => conn.send("Target.closeTarget", { targetId }) }
    },
    async close() {
      proc.kill("SIGKILL")
      await new Promise((r) => setTimeout(r, 200))
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

function connect(url) {
  const ws = new WebSocket(url)
  let seq = 0
  const waiting = new Map()
  const listeners = []
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data)
    if (m.id && waiting.has(m.id)) {
      const { resolve, reject } = waiting.get(m.id)
      waiting.delete(m.id)
      m.error ? reject(new Error(m.error.message)) : resolve(m.result)
    } else if (m.method) for (const l of listeners) if (l.event === m.method && l.session === m.sessionId) l.fn(m.params)
  })
  return new Promise((resolve, reject) => {
    ws.addEventListener("error", reject)
    ws.addEventListener("open", () => resolve({
      send(method, params = {}, sessionId) {
        const id = ++seq
        ws.send(JSON.stringify({ id, method, params, sessionId }))
        return new Promise((res, rej) => waiting.set(id, { resolve: res, reject: rej }))
      },
      on(event, fn, session) { listeners.push({ event, fn, session }) },
    }))
  })
}
