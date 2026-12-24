/**
 * A stand-in WHOOP that follows developer.whoop.com for what Remy uses: sign-in, rotating tokens, one page of sleeps, a
 * cycle's recovery, and ending the sign-in. `fault` makes any request fail, hang, or act and then lose its answer. Every
 * number is invented and nothing here reaches a network. The rig (e2e/) runs it too, so it keeps to erasable types.
 */

export type Fault = "hang" | "lost" | { status: number; headers?: Record<string, string>; body?: unknown } | undefined;

const HOUR = 3_600_000;
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(data === undefined ? null : JSON.stringify(data), { status, headers });

/** A night as WHOOP reports it, `hours` before `now` and `long` hours in bed, and how it was scored. */
export function night(now: number, { id = "00000000-0000-4000-8000-000000000001", cycle = 7001, ago = 2, long = 8, nap = false, zone = "+00:00", state = "SCORED" } = {}) {
  const at = (ms: number) => new Date(ms).toISOString();
  const end = now - ago * HOUR, start = end - long * HOUR;
  const score = { stage_summary: { total_in_bed_time_milli: long * HOUR, total_awake_time_milli: 1_980_000, total_no_data_time_milli: 0, total_light_sleep_time_milli: 13_860_000, total_slow_wave_sleep_time_milli: 5_520_000, total_rem_sleep_time_milli: 7_080_000, sleep_cycle_count: 4, disturbance_count: 9 },
    sleep_needed: { baseline_milli: 28_800_000, need_from_sleep_debt_milli: 0, need_from_recent_strain_milli: 0, need_from_recent_nap_milli: 0 }, respiratory_rate: 14.4321, sleep_performance_percentage: 91.4, sleep_consistency_percentage: 81.5, sleep_efficiency_percentage: 90.5 };
  return { id, cycle_id: cycle, user_id: 4242, created_at: at(end), updated_at: at(end), start: at(start), end: at(end), timezone_offset: zone, nap, score_state: state, ...(state === "SCORED" ? { score } : {}) };
}

export function recovery(sleep: { id: string; cycle_id: number; end: string }, state = "SCORED") {
  return { cycle_id: sleep.cycle_id, sleep_id: sleep.id, user_id: 4242, created_at: sleep.end, updated_at: sleep.end, score_state: state,
    ...(state === "SCORED" ? { score: { user_calibrating: false, recovery_score: 67.3, resting_heart_rate: 53.2, hrv_rmssd_milli: 61.7345, spo2_percentage: 96.1234, skin_temp_celsius: 33.4567 } } : {}) };
}

export class StandInWhoop {
  now = 1_800_000_000_000;
  app = { id: "standin-client", secret: "standin-client-secret-".repeat(3), redirects: [] as string[] };
  sleeps: any[] = [];
  recoveries = new Map<number, any>();
  access = new Map<string, { expires: number; scope: string }>();
  /** The one refresh token that still works; WHOOP ends the old pair when it gives out a new one. */
  refreshes = new Set<string>();
  codes = new Map<string, { redirect: string; scope: string }>();
  /** What he leaves ticked when he allows the app. */
  grants = (asked: string) => asked;
  /** Every request, without its credentials. */
  calls: { method: string; path: string; grant?: string }[] = [];
  fault: (method: string, path: string, nth: number, grant?: string) => Fault = () => undefined;
  /** Holds a request's answer until it resolves. */
  hold: (path: string) => Promise<void> | undefined = () => undefined;
  private count = 0;

  private mint(kind: string) { return `${kind}_standin${String(++this.count).padStart(6, "0")}`; }
  seen(path: string) { return this.calls.filter((call) => call.path.endsWith(path)).length; }
  get signedIn() { return this.refreshes.size > 0 || [...this.access.values()].some(({ expires }) => expires > this.now); }

  /** He allows the app on WHOOP's page (or doesn't); where WHOOP sends the browser. */
  allow(authorize: string, answer: "yes" | "no" = "yes"): string {
    const { origin, pathname, searchParams: query } = new URL(authorize);
    const redirect = query.get("redirect_uri") ?? "", state = query.get("state") ?? "";
    if (origin + pathname !== "https://api.prod.whoop.com/oauth/oauth2/auth" || query.get("response_type") !== "code" || query.get("client_id") !== this.app.id
      || !this.app.redirects.includes(redirect) || state.length < 8) throw new Error("bad authorize link");
    const back = new URL(redirect);
    back.searchParams.set("state", state);
    if (answer === "no") back.searchParams.set("error", "access_denied");
    else {
      const code = this.mint("code");
      this.codes.set(code, { redirect, scope: this.grants(query.get("scope") ?? "") });
      back.searchParams.set("code", code);
    }
    return String(back);
  }

  revokeAll() { this.access.clear(); this.refreshes.clear(); }

  private pair(scope: string) {
    this.revokeAll();
    const access = this.mint("access"), refresh = this.mint("refresh");
    this.access.set(access, { expires: this.now + HOUR, scope });
    if (scope.split(" ").includes("offline")) this.refreshes.add(refresh);
    return { access_token: access, expires_in: 3600, scope, token_type: "bearer", ...(this.refreshes.size ? { refresh_token: refresh } : {}) };
  }

  fetch = async (to: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(to);
    const method = init.method ?? "GET";
    const form = new URLSearchParams(String(init.body ?? ""));
    const grant = form.get("grant_type") ?? undefined;
    const path = url.pathname;
    this.calls.push({ method, path, ...(grant ? { grant } : {}) });
    const fault = this.fault(method, path, this.seen(path), grant);
    if (fault === "hang") return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    if (fault && fault !== "lost") return json(fault.body ?? { message: "stand-in fault" }, fault.status, fault.headers);
    const reply = url.host !== "api.prod.whoop.com" ? json({}, 404) : path === "/oauth/oauth2/token" ? this.token(method, form) : this.data(method, path, url.searchParams, new Headers(init.headers));
    await this.hold(path);
    if (fault === "lost") throw new TypeError("connection lost");
    return reply;
  };

  private token(method: string, form: URLSearchParams): Response {
    if (method !== "POST") return json({}, 405);
    if (form.get("client_id") !== this.app.id || form.get("client_secret") !== this.app.secret) return json({ error: "invalid_client" }, 401);
    if (form.get("grant_type") === "refresh_token") {
      if (!this.refreshes.has(form.get("refresh_token") ?? "")) return json({ error: "invalid_grant" }, 400);
      return json(this.pair("read:sleep read:recovery offline"));
    }
    const code = this.codes.get(form.get("code") ?? "");
    this.codes.delete(form.get("code") ?? "");
    if (!code || code.redirect !== form.get("redirect_uri")) return json({ error: "invalid_grant" }, 400);
    return json(this.pair(code.scope));
  }

  private data(method: string, path: string, query: URLSearchParams, headers: Headers): Response {
    const held = this.access.get(headers.get("authorization")?.replace("Bearer ", "") ?? "");
    if (!held || held.expires <= this.now) return json(undefined, 401);
    if (path === "/developer/v2/user/access" && method === "DELETE") {
      this.revokeAll();
      return json(undefined, 204);
    }
    if (method !== "GET") return json(undefined, 404);
    const may = (scope: string) => held.scope.split(" ").includes(scope);
    if (path === "/developer/v2/activity/sleep") {
      if (!may("read:sleep")) return json(undefined, 403);
      const from = Date.parse(query.get("start") ?? "1970-01-01"), limit = Number(query.get("limit") ?? 10);
      if (!(limit >= 1 && limit <= 25) || Number.isNaN(from)) return json({ message: "bad request" }, 400);
      const records = this.sleeps.filter((row) => Date.parse(row.end) >= from).sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
      return json({ records: records.slice(0, limit), ...(records.length > limit ? { next_token: "more" } : {}) });
    }
    const cycle = /^\/developer\/v2\/cycle\/(\d+)\/recovery$/.exec(path);
    if (!cycle) return json(undefined, 404);
    if (!may("read:recovery")) return json(undefined, 403);
    const found = this.recoveries.get(Number(cycle[1]));
    return found ? json(found) : json(undefined, 404);
  }
}
