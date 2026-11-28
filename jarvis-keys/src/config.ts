import type { Limits, Plans, Tier } from "./ledger.ts";

export interface Config {
  openAIKey: string;
  typeSafeKey: string;
  adminToken: string;
  openAIBaseURL: string;
  typeSafeURL: string;
  paused: boolean;
  liveModel: string;
  maxLiveBytes: number;
  responsesModels: string[];
  jevModels: string[];
  maxOutputTokens: number;
  maxResponsesBytes: number;
  maxJevBytes: number;
  limits: Limits;
  prices: {
    liveSessionCents: number;
    responsesReserveCents: number;
    /** Every allowed Responses model's price in cents per million tokens. */
    responses: Record<string, ResponsesPrice>;
    /** OpenAI's fee per web search a Responses call runs, beside the tokens it reads. */
    webSearchCallCents: number;
    jevCallCents: number;
  };
  /** Sign in with Google; null until GOOGLE_CLIENT_ID and the GOOGLE_CLIENT_SECRET secret are both set. */
  google: { clientID: string; clientSecret: string } | null;
  /** Opt-in crash reports (KAR-110): the app bundle ids accepted and the reports per install per UTC day. */
  crashReports: { bundles: string[]; perDay: number };
  /**
   * Stripe subscriptions through Checkout with Managed Payments; null until
   * STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET and both price ids are set. The
   * key's mode must match STRIPE_MODE (`test` unless set to `live`), so a
   * live key never runs against test prices or the other way round.
   */
  stripe: {
    secretKey: string; webhookSecret: string; prices: { jarvis: string; pro: string };
    /** The Customer Portal configuration scripts/stripe-setup.sh made; null uses the account's default. */
    portalConfiguration: string | null;
  } | null;
  metering: Plans & {
    enabled: boolean;
    warnFraction: number;
    activeCentsPerMinute: number;
    graceSeconds: number;
    /** Live sessions that start talking (`speaks_first`) per Mac per UTC day. */
    speaksFirstPerDay: number;
    /** How long such a session may run before the meter closes it, since it never returns to Standby. */
    speaksFirstMaxSeconds: number;
    /**
     * The longest expected wait for a session's first usage report. Each
     * metered session holds this plus `graceSeconds` at the active rate
     * against the global spend until that report arrives.
     */
    reportGapSeconds: number;
    /** Metered Live sessions one install may have open at once. */
    sessionsPerInstall: number;
    /** Metered Live sessions open at once across all installs. */
    sessionsGlobal: number;
  };
}

/** Cents per million tokens: input, input served from OpenAI's prompt cache, and output (reasoning included). */
export interface ResponsesPrice { input: number; cachedInput: number; output: number }

export const DEFAULT_RESPONSES_PRICES: Record<string, ResponsesPrice> = {
  "gpt-6.1-terra": { input: 100, cachedInput: 5, output: 500 },
  "gpt-6.2-sol": { input: 200, cachedInput: 10, output: 1000 },
  "gpt-6-luna": { input: 10, cachedInput: 1, output: 50 },
};

/**
 * The `service_tier` values Responses calls may ask for, each with what it
 * costs as a multiple of the Standard price, from
 * https://developers.openai.com/api/docs/pricing (read 2026-11-24).
 * `priority` is Fast's former name. Ultrafast on GPT-6.2 Sol and Astra costs
 * 3 times Standard through February 28, 2027 and ULTRAFAST_RISE's 6 times from
 * March 1, 2027, Pacific time.
 */
export const SERVICE_TIER_MULTIPLIERS: Record<string, number> = {
  default: 1, auto: 1, fast: 2, priority: 2, ultrafast: 3,
};
export const ULTRAFAST_RISE = { at: Date.parse("2027-03-01T08:00:00Z"), multiplier: 6 };

/**
 * What a prompt-cache write costs as a multiple of the model's input price,
 * by the lifetime the request chose with `prompt_cache_options.ttl` or a
 * `prompt_cache_breakpoint.ttl` (30 minutes by default), from
 * https://developers.openai.com/api/docs/guides/prompt-caching (read
 * 2026-11-28). These are the whole write price, not a surcharge on input.
 */
export const CACHE_WRITE_MULTIPLIERS = { "30m": 1.25, "12h": 2.5 };

/**
 * What bounds a Responses call's cost before OpenAI answers, from OpenAI's
 * model and vision docs (read 2026-11-27). Both allowed models take at most
 * 922,000 input tokens. An image is billed by 32-pixel patches, at most
 * 30,000 an image, at 1.2 tokens a patch from GPT-5.2 on. Web search runs at
 * most `webSearchCalls` searches (the Worker sets `max_tool_calls`), each
 * adding search content billed as input and another pass over the context.
 * `overheadTokens` covers what OpenAI adds around the request, such as tool
 * prompts and message framing.
 */
export const RESPONSES_BOUNDS = {
  maxInputTokens: 922_000,
  overheadTokens: 4_000,
  imagePatchPixels: 32,
  maxImagePatches: 30_000,
  tokensPerPatch: 1.2,
  webSearchCalls: 3,
  webSearchContentTokens: 30_000,
};

/** What `tier` multiplies Standard prices by at `now`: 1 when it's absent, undefined when it isn't allowed. */
export function serviceTierMultiplier(tier: unknown, now: number): number | undefined {
  if (tier === undefined) return 1;
  if (typeof tier !== "string" || !Object.hasOwn(SERVICE_TIER_MULTIPLIERS, tier)) return undefined;
  return tier === "ultrafast" && now >= ULTRAFAST_RISE.at ? ULTRAFAST_RISE.multiplier : SERVICE_TIER_MULTIPLIERS[tier];
}

/**
 * Reads RESPONSES_CENTS_PER_MTOK, whose models replace their defaults. Throws
 * when it's malformed or an allowed model has no price.
 */
function loadResponsesPrices(raw: string, models: string[]): Record<string, ResponsesPrice> {
  const bad = new Error(
    "RESPONSES_CENTS_PER_MTOK must be a JSON object of models, each { input, cachedInput, output } in cents per million tokens.");
  let overrides: unknown = {};
  if (raw) {
    try { overrides = JSON.parse(raw); } catch { throw bad; }
  }
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) throw bad;
  const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  for (const price of Object.values(overrides)) {
    const { input, cachedInput, output } = (price ?? {}) as Record<string, unknown>;
    if (!amount(input) || !amount(cachedInput) || !amount(output)) throw bad;
  }
  const prices = { ...DEFAULT_RESPONSES_PRICES, ...(overrides as Record<string, ResponsesPrice>) };
  const unpriced = models.find((model) => !Object.hasOwn(prices, model));
  if (unpriced) throw new Error(`RESPONSES_MODELS names ${unpriced}, which has no price in RESPONSES_CENTS_PER_MTOK.`);
  return prices;
}

export const DEFAULT_TIERS: Record<string, Tier> = {
  jarvis: { liveMinutes: 200, tasks: 60, priceUSD: 30 },
  pro: { liveMinutes: 700, tasks: 300, priceUSD: 100 },
  trial: { liveMinutes: 60, tasks: 20, priceUSD: 0 },
  member: { liveMinutes: 200, tasks: 60, priceUSD: 0 },
  none: { liveMinutes: 0, tasks: 0, priceUSD: 0 },
  developer: { liveMinutes: null, tasks: null, priceUSD: 0 },
};

/** The plans a `member` install can be on (remy#113), with their default Live minutes a month, and the trial's for the whole trial. */
export const MEMBER_PLANS = ["standard", "pro", "max", "trial"] as const;
export const DEFAULT_MEMBER_LIVE_MINUTES: Record<(typeof MEMBER_PLANS)[number], number> = { standard: 200, pro: 700, max: 1_200, trial: 90 };
/** The trial's caps when MEMBER_PLAN_CAPS doesn't name it: a day, and the whole trial (KAR-295). */
const DEFAULT_TRIAL_CAPS = { dailyCents: 300, monthlyCents: 800 };

/** Reads TIERS, DEFAULT_TIER, MEMBER_PLAN_LIVE_MINUTES, the TOPUP_ vars and TRIAL_DAYS. Throws when one is malformed. */
export function loadPlans(env: Record<string, unknown>): Plans {
  const raw = typeof env.TIERS === "string" ? env.TIERS.trim() : env.TIERS;
  const bad = new Error(
    "TIERS must be a JSON object of tiers, each { liveMinutes: number or null, tasks: whole number or null, priceUSD: number }.");
  let tiers: unknown = DEFAULT_TIERS;
  if (typeof raw === "string" && raw) {
    try { tiers = JSON.parse(raw); } catch { throw bad; }
  } else if (raw && typeof raw === "object") {
    tiers = raw;
  }
  const amount = (value: unknown, nullable: boolean) =>
    (nullable && value === null) || (typeof value === "number" && Number.isFinite(value) && value >= 0);
  if (!tiers || typeof tiers !== "object" || Array.isArray(tiers) || Object.keys(tiers).length === 0) throw bad;
  for (const tier of Object.values(tiers)) {
    const { liveMinutes, tasks, priceUSD } = (tier ?? {}) as Record<string, unknown>;
    if (!amount(liveMinutes, true) || !amount(tasks, true) || !(tasks === null || Number.isInteger(tasks))
      || !amount(priceUSD, false)) throw bad;
  }
  const defaultTier = typeof env.DEFAULT_TIER === "string" && env.DEFAULT_TIER.trim() ? env.DEFAULT_TIER.trim() : "jarvis";
  if (!Object.hasOwn(tiers, defaultTier)) throw new Error(`DEFAULT_TIER names no tier in TIERS: ${defaultTier}.`);
  const minutesBad = new Error("MEMBER_PLAN_LIVE_MINUTES must be a JSON object of standard, pro, max and trial, each a number of minutes.");
  let minutes: unknown = {};
  const rawMinutes = typeof env.MEMBER_PLAN_LIVE_MINUTES === "string" ? env.MEMBER_PLAN_LIVE_MINUTES.trim() : "";
  if (rawMinutes) {
    try { minutes = JSON.parse(rawMinutes); } catch { throw minutesBad; }
  }
  if (!minutes || typeof minutes !== "object" || Array.isArray(minutes)
    || !Object.entries(minutes).every(([plan, value]) => (MEMBER_PLANS as readonly string[]).includes(plan) && amount(value, false))) {
    throw minutesBad;
  }
  const count = (name: string, fallback: number, whole = false, max = Number.POSITIVE_INFINITY) => {
    const raw = env[name];
    if (raw === undefined || (typeof raw === "string" && !raw.trim())) return fallback;
    const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN;
    if (!Number.isFinite(value) || value < 0 || value > max || (whole && !Number.isInteger(value))) {
      throw new Error(`${name} must be a non-negative ${whole ? "whole " : ""}number${max < Number.POSITIVE_INFINITY ? ` of at most ${max}` : ""}.`);
    }
    return value;
  };
  return {
    tiers: tiers as Record<string, Tier>,
    defaultTier,
    memberLiveMinutes: { ...DEFAULT_MEMBER_LIVE_MINUTES, ...minutes },
    topup: {
      liveMinutes: count("TOPUP_LIVE_MINUTES", 30),
      backstopCents: count("TOPUP_BACKSTOP_CENTS", 700),
      maxPerMonth: count("TOPUP_MAX_PER_MONTH", 10, true),
    },
    trialDays: count("TRIAL_DAYS", 7, false, 31),
  };
}

/** Reads the Worker's secrets and vars. Throws when a required secret is missing. */
export function loadConfig(env: Record<string, unknown>): Config {
  const text = (name: string) => (typeof env[name] === "string" ? (env[name] as string).trim() : "");
  const secret = (name: string) => {
    const value = text(name);
    if (!value) throw new Error(`${name} is not set. Add it with: wrangler secret put ${name}`);
    return value;
  };
  const number = (name: string, fallback: number) => {
    const raw = text(name);
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number.`);
    return value;
  };
  const fraction = (name: string, fallback: number) => {
    const value = number(name, fallback);
    if (value > 1) throw new Error(`${name} must be a number from 0 to 1.`);
    return value;
  };
  const list = (name: string, fallback: string[]) => {
    const raw = text(name);
    return raw ? raw.split(",").map((item) => item.trim()).filter(Boolean) : fallback;
  };
  const responsesModels = list("RESPONSES_MODELS", ["gpt-6.1-terra", "gpt-6.2-sol", "gpt-6-luna"]);
  const globalDailyCents = number("GLOBAL_DAILY_CENTS", 500);
  const anonymousDailyCents = number("ANONYMOUS_DAILY_CENTS", globalDailyCents);
  if (anonymousDailyCents > globalDailyCents) throw new Error("ANONYMOUS_DAILY_CENTS must be at most GLOBAL_DAILY_CENTS.");
  const noPlan = { dailyCents: number("MEMBER_DAILY_CENTS", 300), monthlyCents: number("MEMBER_MONTHLY_CENTS", 4_000) };
  const capsBad = new Error("MEMBER_PLAN_CAPS must be a JSON object of standard, pro, max and trial, each { dailyCents, monthlyCents }.");
  let planCaps: unknown = {};
  if (text("MEMBER_PLAN_CAPS")) {
    try { planCaps = JSON.parse(text("MEMBER_PLAN_CAPS")); } catch { throw capsBad; }
  }
  const cents = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (!planCaps || typeof planCaps !== "object" || Array.isArray(planCaps) || !Object.entries(planCaps).every(([plan, cap]) =>
    (MEMBER_PLANS as readonly string[]).includes(plan) && cap && typeof cap === "object" && Object.keys(cap).length === 2
      && cents((cap as Record<string, unknown>).dailyCents) && cents((cap as Record<string, unknown>).monthlyCents))) {
    throw capsBad;
  }
  const memberCaps: Record<string, { dailyCents: number; monthlyCents: number }> = {
    none: noPlan, ...Object.fromEntries(MEMBER_PLANS.map((plan) => [plan, noPlan])), trial: DEFAULT_TRIAL_CAPS, ...planCaps,
  };
  return {
    openAIKey: secret("OPENAI_API_KEY"),
    typeSafeKey: secret("TYPESAFE_API_KEY"),
    adminToken: secret("ADMIN_TOKEN"),
    openAIBaseURL: (text("OPENAI_BASE_URL") || "https://api.openai.com").replace(/\/+$/, ""),
    typeSafeURL: text("TYPESAFE_URL") || "https://api.typesafe.ai/v1/systemone",
    paused: ["1", "true", "yes", "on"].includes(text("PAUSED").toLowerCase()),
    liveModel: text("LIVE_MODEL") || "gpt-live-1.1",
    maxLiveBytes: number("MAX_LIVE_BYTES", 256 * 1024),
    responsesModels,
    jevModels: list("JEV_MODELS", ["jev-latest", "jev-1.14.0"]),
    maxOutputTokens: number("MAX_OUTPUT_TOKENS", 4_000),
    maxResponsesBytes: number("MAX_RESPONSES_BYTES", 20 * 1024 * 1024),
    maxJevBytes: number("MAX_JEV_BYTES", 32 * 1024 * 1024),
    limits: {
      perMinute: {
        live: number("LIVE_PER_MINUTE", 6),
        responses: number("RESPONSES_PER_MINUTE", 20),
        jev: number("JEV_PER_MINUTE", 120),
      },
      inFlight: {
        perInstall: number("RESPONSES_IN_FLIGHT_PER_INSTALL", 4),
        global: number("RESPONSES_IN_FLIGHT_GLOBAL", 64),
      },
      installDailyCents: number("INSTALL_DAILY_CENTS", 100),
      memberCaps,
      globalDailyCents,
      anonymousDailyCents,
      registrationsPerIPPerDay: number("REGISTRATIONS_PER_IP_PER_DAY", 20),
      registrationsPerNetworkMax: number("REGISTRATIONS_PER_NETWORK_MAX", 200),
      registrationsPerDevicePerDay: number("REGISTRATIONS_PER_DEVICE_PER_DAY", 10),
      newDevicesPerAccountPerDay: number("NEW_DEVICES_PER_ACCOUNT_PER_DAY", 5),
      registrationsPerDay: number("REGISTRATIONS_PER_DAY", 500),
    },
    prices: {
      liveSessionCents: number("LIVE_SESSION_CENTS", 8),
      responsesReserveCents: number("RESPONSES_RESERVE_CENTS", 5),
      responses: loadResponsesPrices(text("RESPONSES_CENTS_PER_MTOK"), responsesModels),
      webSearchCallCents: number("WEB_SEARCH_CALL_CENTS", 1),
      jevCallCents: number("JEV_CALL_CENTS", 0.5),
    },
    crashReports: {
      bundles: list("CRASH_BUNDLES", ["com.karanvirkang.jarvis"]),
      perDay: number("CRASH_REPORTS_PER_DAY", 20),
    },
    google: text("GOOGLE_CLIENT_ID") && text("GOOGLE_CLIENT_SECRET")
      ? { clientID: text("GOOGLE_CLIENT_ID"), clientSecret: text("GOOGLE_CLIENT_SECRET") }
      : null,
    stripe: new RegExp(`^(sk|rk)_${text("STRIPE_MODE") === "live" ? "live" : "test"}_`).test(text("STRIPE_SECRET_KEY"))
        && text("STRIPE_WEBHOOK_SECRET")
        && text("STRIPE_PRICE_JARVIS") && text("STRIPE_PRICE_PRO")
      ? {
        secretKey: text("STRIPE_SECRET_KEY"), webhookSecret: text("STRIPE_WEBHOOK_SECRET"),
        prices: { jarvis: text("STRIPE_PRICE_JARVIS"), pro: text("STRIPE_PRICE_PRO") },
        portalConfiguration: text("STRIPE_PORTAL_CONFIGURATION") || null,
      }
      : null,
    metering: {
      enabled: text("LIVE_METERING") === "1",
      ...loadPlans(env),
      warnFraction: fraction("LIVE_WARN_FRACTION", 0.8),
      activeCentsPerMinute: number("LIVE_ACTIVE_CENTS_PER_MINUTE", 5),
      graceSeconds: number("CAP_GRACE_SECONDS", 60),
      speaksFirstPerDay: number("LIVE_SPEAKS_FIRST_PER_DAY", 30),
      speaksFirstMaxSeconds: number("LIVE_SPEAKS_FIRST_MAX_SECONDS", 120),
      reportGapSeconds: number("LIVE_REPORT_GAP_SECONDS", 60),
      sessionsPerInstall: number("LIVE_SESSIONS_PER_INSTALL", 2),
      sessionsGlobal: number("LIVE_SESSIONS_GLOBAL", 50),
    },
  };
}
