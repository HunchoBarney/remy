import { night, recovery, StandInWhoop } from "../../brain/test/whoop-server.ts"

/** A stand-in for WHOOP, and what the Brain needs to use it. Its night and recovery are invented. */
export function makeWhoop(brain) {
  const server = new StandInWhoop()
  server.app.redirects = [brain + "/v1/whoop/callback"]
  /** His last night, as `night` takes it, and how its recovery was scored; null is none. */
  server.sleep = (options = {}, scored = "SCORED") => {
    const last = night(Date.now(), { ago: 4, ...options })
    server.sleeps = [last]
    server.recoveries = new Map(scored ? [[last.cycle_id, recovery(last, scored)]] : [])
  }
  server.sleep()
  return {
    server,
    brainVars: { WHOOP: "on", WHOOP_CLIENT_ID: server.app.id, WHOOP_CLIENT_SECRET: server.app.secret },
    async answer(request, body) {
      server.now = Date.now()
      const reply = await server.fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body })
      return { status: reply.status, headers: Object.fromEntries(reply.headers), body: reply.status === 204 ? null : await reply.text() }
    },
  }
}
