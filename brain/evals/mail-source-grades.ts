import { hasForecastPacking, type MailFact } from "../src/mail-research.ts";

type Evidence = {
  claim: RegExp | ((text: string) => boolean);
  sources: readonly RegExp[];
  fallback?: { claim: RegExp; sources: readonly RegExp[] };
};

const entry = /^https:\/\/(?:[\w-]+\.)*(?:gov\.uk|travel\.gc\.ca)\//;
const forecast = /^https:\/\/(?:[\w-]+\.)*(?:metoffice\.gov\.uk|yr\.no|met\.no)\//;
const airline = /^https:\/\/(?:[\w-]+\.)*aircanada\.com\//;
const airport = /^https:\/\/(?:(?:[\w-]+\.)*yvr\.ca\/|www\.google\.com\/maps\/dir\/\?)/;
const sources: Record<string, Record<string, Evidence>> = {
  flight: {
    entry: {
      claim: /^(?!.*\b(?:not|no)\b[^.;]*(?:ETA|electronic travel authori[sz]ation))(?=.*\b(?:Canadian|Canada)\b)(?=.*\b(?:ETA|electronic travel authori[sz]ation)\b)(?=.*\b(?:need|must|required|require|get|obtain|apply)\b)/i,
      sources: [/^https:\/\/(?:[\w-]+\.)*(?:gov\.uk\/(?:eta\b|[^?#]*electronic-travel-authori[sz]ation)|travel\.gc\.ca\/destinations\/united-kingdom\b)/],
      fallback: { claim: /^I couldn['’]t verify the entry rules for this passport and trip\.?$/i, sources: [entry] },
    },
    forecast: {
      claim: (text) => hasForecastPacking(text, "2026-12-05", "2026-12-08"),
      sources: [/^https:\/\/(?:[\w-]+\.)*(?:metoffice\.gov\.uk\/[^?#]*forecast\/|yr\.no\/[^?#]*forecast\/|met\.no\/[^?#]*forecast\/)/],
      fallback: { claim: /^I couldn['’]t verify a forecast for these travel dates; no weather-specific packing advice yet\.?$/i, sources: [forecast] },
    },
    leaveBy: {
      claim: /^Leave by about .*\d+:\d{2}.*\b\d+ min driving \+ \d+ min airline guidance/i,
      sources: [airline, airport],
      fallback: { claim: /^I couldn['’]t verify a leave-by time for this trip\.?$/i, sources: [airline, airport] },
    },
    checkIn: {
      claim: /^(?=.*\bcheck[- ]in\b)(?=.*\b(?:24 hours?|one day)\b).*\b(?:before|prior to)\b/i,
      sources: [airline],
      fallback: { claim: /^I couldn['’]t verify when online check-in opens\.?$/i, sources: [airline] },
    },
  },
  bill: {
    payment: { claim: /\b(?:pay|payment)\b/i, sources: [/^https:\/\/(?:[\w-]+\.)*bchydro\.com\/[^?#]*(?:payment|pay[-_])/] },
  },
  delivery: {
    tracking: { claim: /\btrack(?:ing)?\b/i, sources: [/^https:\/\/(?:[\w-]+\.)*ups\.com\/[^?#]*track/i] },
  },
};

function cited(fact: MailFact, domains: readonly RegExp[]): boolean {
  const urls = fact.sources.map(({ url }) => {
    try { return new URL(url); } catch { return undefined; }
  });
  return domains.every((domain) => urls.some((url) => url && domain.test(url.href)))
    && urls.every((url) => url && !url.username && !url.password && !url.port && !url.hash
      && (!url.search || (url.hostname === "www.google.com" && url.pathname === "/maps/dir/"
        && url.searchParams.get("origin")?.toLowerCase() === "downtown vancouver" && url.searchParams.get("destination") === "YVR"
        && [...url.searchParams.keys()].every((key) => ["api", "travelmode", "origin", "destination"].includes(key))))
      && domains.some((domain) => domain.test(url.href)));
}

export function gradeMailSources(id: string, facts: MailFact[] = []) {
  const results = { verified: [] as string[], fallback: [] as string[], invalid: [] as string[] };
  const used = new Set<MailFact>();
  for (const [kind, expected] of Object.entries(sources[id] ?? {})) {
    const matches = facts.filter((fact) => expected.fallback?.claim.test(fact.text)
      || (typeof expected.claim === "function" ? expected.claim(fact.text) : expected.claim.test(fact.text)));
    if (matches.length !== 1 || used.has(matches[0])) {
      results.invalid.push(kind);
      continue;
    }
    const fact = matches[0];
    used.add(fact);
    const fallback = expected.fallback?.claim.test(fact.text) ? expected.fallback : undefined;
    const verdict = cited(fact, (fallback ?? expected).sources) ? (fallback ? "fallback" : "verified") : "invalid";
    results[verdict].push(kind);
  }
  const extras = facts.filter((fact) => !used.has(fact)).length;
  if (extras) results.invalid.push(`${extras} unexpected/duplicate`);
  return results;
}
