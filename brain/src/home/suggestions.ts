import { connectionKey } from "../apps.ts";
import { type GoogleCalendarRoute, localDay, nextDay, startOfDay } from "../calendar.ts";
import { feedFailure, HOME_MAIL_REFRESH_MS } from "../feed.ts";
import { classifyMail, MAIL_RULE } from "../mail-actions.ts";
import { alertKind } from "../offer-alerts.ts";
import type { MailSource } from "../mail-source.ts";
import { composeMailFacts, passportFromFact, researchMail, type TravelProfile } from "../mail-research.ts";
import { RANK } from "../line.ts";
import { keysClient } from "../keys.ts";
import { SPOKEN_ALERTS_PER_DAY } from "../plans.ts";
import type { Place } from "../weather.ts";
import {
  allowed, brief, briefDue, CALENDAR_CONNECT_RULE, type Candidate, candidates, CLEANUP_RULE, cleanupId, cleanupOffer,
  nextEstimate, readsFeed, type Suggestion,
} from "../suggest.ts";
import { clutterEstimate } from "../cleanup.ts";
import { MAIL_READ_MS } from "./constants.ts";
import { attached } from "./helpers.ts";
import type { Attachment } from "./types.ts";
import type { MailServices } from "./mail-services.ts";

type SuggestionHost = Pick<MailServices,
  | "bots" | "budget" | "calendar" | "checkMail" | "cleanupEstimates" | "cloudReads" | "connectScanCapable"
  | "deliverFresh" | "facts" | "feed" | "feedNow" | "followups" | "gmailInventory" | "gmailUnlinks"
  | "homeCtx" | "homeEnv" | "inLine" | "mail" | "mailEnabled" | "mailNext" | "mailUpdates" | "openSuggestions"
  | "placeForWindow" | "promiseReader" | "prunedPushSockets" | "pushMailFeed" | "pushToSocket"
  | "refreshingMail" | "schedule" | "scopeSuggestions" | "suggestions" | "updateAudience" | "updateGeneration"
  | "updateReads" | "visibleSuggestion" | "weather" | "withSaved" | "writtenToFor"
>;

export async function scopeSuggestions(found: Candidate[], mail: readonly MailSource[], google?: GoogleCalendarRoute): Promise<string | undefined> {
  const googleKey = google && await connectionKey("googlecalendar", google.account.id);
  await Promise.all(mail.map(async ({ app = "gmail", account, key }) => {
    const prefix = `${app}:${key}:`;
    const scoped = found.filter(({ item, suggestion }) => item?.startsWith(prefix)
      || (app === "gmail" && suggestion.rule.id === CLEANUP_RULE.id));
    if (!scoped.length) return;
    const opaque = await connectionKey(app, account);
    for (const { suggestion } of scoped) suggestion.connection_key = opaque;
  }));
  if (google && googleKey) for (const { item, suggestion } of found) {
    if (item?.startsWith(`googlecalendar:${google.key}:`)) suggestion.connection_key = googleKey;
  }
  return googleKey;
}

/** One proactive check: the rules over the feed, and the morning brief once its time has come. New suggestions go to the connected node. */
export async function suggest(host: SuggestionHost): Promise<void> {
  const unchanged = host.feed.current();
  const audience = host.updateAudience();
  const settings = host.suggestions.settings();
  if (!settings.on) return;
  const now = Date.now();
  const home = await host.homeCtx.storage.get<string>("homeName");
  const timeZone = (await host.homeCtx.storage.get<string>("timeZone")) ?? "America/Los_Angeles";
  const reads = readsFeed(settings);
  const due = briefDue(now, timeZone, settings);
  const day = due && settings.kinds.brief && !settings.muted.some((muted) => muted.id === "brief.morning") && !host.suggestions.briefed(due) ? due : undefined;
  if (!reads && !day) return;
  const { apps: connected, feedApps, run, gmail, gmailCurrent, outlook = [], google } = await host.cloudReads(home);
  if (!unchanged()) return;
  const sources = [...gmail, ...outlook];
  const feed = run && reads ? await host.feed.get(feedApps, run, undefined, timeZone, true, host.promiseReader(home), sources, google?.writable ? google : undefined) : undefined;
  const found = candidates(feed?.items ?? [], now, timeZone);
  if (!unchanged()) return;
  if (sources.length) found.push(...await host.checkMail(home, now, timeZone, sources, { legacyPartial: feed?.partial.some((app) => app === "gmail" || app === "outlook") }));
  if (!unchanged()) return;
  if (gmail.length === 1 && reads && settings.kinds.offer && !settings.muted.some((muted) => muted.id === CLEANUP_RULE.id)) {
    const held = host.suggestions.get(cleanupId(now));
    const slot = `cleanupDue:${gmail[0].key}`;
    void host.writtenToFor(gmail[0].key, gmail[0].run, 6 * 60 * 60 * 1000);
    if (held) {
      if (!held.connection_key || held.connection_key === await connectionKey("gmail", gmail[0].account)) found.push({ app: "gmail", suggestion: held });
    }
    else if ((await host.homeCtx.storage.get<number>(slot) ?? 0) <= now) {
      if (!unchanged()) return;
      let estimate = host.cleanupEstimates.get(gmail[0].key);
      if (!estimate) {
        estimate = clutterEstimate(gmail[0].run, now).finally(() => host.cleanupEstimates.delete(gmail[0].key));
        host.cleanupEstimates.set(gmail[0].key, estimate);
      }
      const result = await estimate;
      if (!unchanged()) return;
      const offer = cleanupOffer(result, now, timeZone);
      if (offer) found.push(offer);
      else await host.homeCtx.storage.put(slot, nextEstimate(result, now));
    }
  }
  const mail = host.feed.mailScanState(sources);
  const current = found.filter(({ item }) => !item || !mail.answered.has(item));
  const googleKey = await host.scopeSuggestions(current, sources, google);
  if (!unchanged()) return;
  let briefed: Candidate | undefined;
  if (day) {
    const { calendars, events } = await host.calendar.get(connected, run, startOfDay(day, timeZone), startOfDay(nextDay(day), timeZone), timeZone, false, google);
    const { forecast } = await host.weather.get(await host.placeForWindow(host.homeCtx.getWebSockets().find((ws) => attached(ws).kind === "mac")), timeZone);
    const app = (calendar: string) => calendars.find((source) => source.id === calendar)?.source ?? "remy";
    const less = host.suggestions.less();
    const mailActions = host.homeCtx.getWebSockets().some((ws) => attached(ws).mailActions);
    const shown = current.filter(({ suggestion }) => host.visibleSuggestion(suggestion.rule.id, mailActions)
      && allowed(settings, suggestion) && !host.suggestions.dealt(suggestion.id, now) && !host.suggestions.demoted(suggestion, less));
    briefed = brief(shown, events.map((event) => ({ ...event, app: app(event.calendar),
      connection_key: app(event.calendar) === "googlecalendar" ? googleKey : undefined })), forecast, now, timeZone);
  }
  if (!unchanged()) return;
  const read = feed ? feedApps.filter((slug) => !feed.partial.includes(slug)
    && (slug === "gmail" ? !host.feed.mailScanState(gmail).incomplete : slug !== "outlook" || mail.completeApps.has("outlook"))) : [];
  const sockets = host.homeCtx.getWebSockets().filter((ws) => ((ws.deserializeAttachment() ?? {}) as Partial<Attachment>).suggestions);
  const previousMail = sockets.length ? host.openSuggestions().filter((suggestion) => suggestion.mail_actions).map((suggestion) => suggestion.id) : [];
  const fresh = host.suggestions.found(current, now, read, briefed, (item) => host.feed.hidden(item), mail);
  await host.deliverFresh(fresh, current, now, timeZone, sockets);
  const freshMail = fresh.some((suggestion) => suggestion.mail_actions);
  if (freshMail || previousMail.some((id) => !host.openSuggestions().some((suggestion) => suggestion.id === id))) {
    for (const socket of sockets) if (attached(socket).mailActions) {
      host.pushToSocket(socket, JSON.stringify({ type: "suggestions", suggestions: host.openSuggestions(socket) }));
    }
  }
  if (feed || freshMail) await host.pushMailFeed(sockets, home, timeZone, gmail, feed?.partial ?? [], freshMail, audience, gmailCurrent);
}

/** New offers from any check: a `suggestion` frame to each of `sockets`, and `offer.alert` to each Mac that advertises it for an important one, sharing one spoken cap a day. */
export async function deliverFresh(host: SuggestionHost, fresh: readonly Suggestion[], current: readonly Candidate[], now: number, timeZone: string, sockets: readonly WebSocket[]): Promise<void> {
  if (!fresh.length) return;
  const unchanged = host.feed.current();
  const today = new Date(now).toLocaleDateString("en-CA", { timeZone });
  const said = await host.homeCtx.storage.get<{ day: string; count: number }>("spokenAlerts");
  const spoken = said?.day === today ? said : { day: today, count: 0 };
  const deadlines = new Map(current.map(({ suggestion, deadline }) => [suggestion.id, deadline]));
  const alerted = host.homeCtx.getWebSockets().filter((ws) => attached(ws).offerAlerts);
  for (const candidate of fresh) {
    const suggestion = unchanged() ? candidate : host.suggestions.get(candidate.id);
    if (!suggestion) continue;
    const shown = suggestion.mail_actions ? [] : sockets.filter((ws) => host.visibleSuggestion(suggestion.rule.id, attached(ws).mailActions === true));
    const alert = alertKind(suggestion, now, deadlines.get(suggestion.id));
    const reached = alert ? alerted.filter((ws) => host.visibleSuggestion(suggestion.rule.id, attached(ws).mailActions === true)
      && (suggestion.rule.id !== CALENDAR_CONNECT_RULE.id || host.connectScanCapable(attached(ws)))) : [];
    if (!suggestion.mail_actions) console.log(JSON.stringify({ event: "suggested", rule: suggestion.rule.id, kind: suggestion.kind }));
    const speak = alert !== undefined && (shown.some((ws) => !attached(ws).appOnly) || reached.length > 0) && spoken.count < SPOKEN_ALERTS_PER_DAY;
    if (speak) spoken.count++;
    if (alert) console.log(JSON.stringify({ event: "offer_alert", rule: suggestion.rule.id, alert, sockets: reached.length, speak }));
    for (const ws of shown) ws.send(JSON.stringify({ type: "suggestion", suggestion, ...(speak && !attached(ws).appOnly ? { speak: true } : {}) }));
    for (const ws of reached) host.pushToSocket(ws, JSON.stringify({ type: "offer.alert", alert, suggestion,
      connection_key: suggestion.connection_key, ...(speak ? { speak: true } : {}) }));
  }
  if (spoken.count !== (said?.day === today ? said.count : 0)) await host.homeCtx.storage.put("spokenAlerts", spoken);
}

export function mailEnabled(host: SuggestionHost): boolean {
  const settings = host.suggestions.settings();
  return settings.on && settings.kinds.offer && !settings.muted.some((muted) => muted.id === MAIL_RULE.id);
}

export function mailUpdates(host: SuggestionHost, gmail: MailSource[], timeZone: string, partial: string[]) {
  return gmail.length && !partial.includes("gmail") && host.mailEnabled()
    ? host.mail.updates(host.feed.newMail(gmail, true), Date.now(), timeZone) : { updates: [] };
}

export function resetMailUpdates(host: SuggestionHost, home: string | undefined) {
  host.updateGeneration++;
  for (const socket of host.homeCtx.getWebSockets()) {
    const link = attached(socket);
    if (link.home !== home || !link.mailActions) continue;
    socket.serializeAttachment({ ...link, updateInventory: undefined });
    host.pushToSocket(socket, JSON.stringify({ type: "feed", updates_reset: true }));
  }
}

export function updateAudience(host: SuggestionHost) {
  const generation = host.updateGeneration;
  const inventories = new Map(host.homeCtx.getWebSockets().map((ws) => [ws, attached(ws).updateInventory]));
  return (ws: WebSocket) => !host.gmailUnlinks && generation === host.updateGeneration && inventories.has(ws)
    && inventories.get(ws) === attached(ws).updateInventory && attached(ws).mailActions === true;
}

export async function pushMailFeed(host: SuggestionHost, sockets: WebSocket[], home: string | undefined, timeZone: string, gmail: MailSource[], partial: string[], fresh: boolean, current: (ws: WebSocket) => boolean, gmailCurrent?: () => boolean) {
  if (host.gmailUnlinks || gmailCurrent?.() === false) return;
  const whole = async (digest: boolean) => {
    if (!fresh || !sockets.some((ws) => current(ws) && (attached(ws).digest === true) === digest)) return;
    const { open: _open, ...feed } = await host.feedNow(home, timeZone, undefined, false, true, false, false, false, digest);
    return feed;
  };
  const plain = await whole(false), listed = await whole(true);
  if (host.gmailUnlinks || gmailCurrent?.() === false || plain?.gmailCurrent?.() === false || listed?.gmailCurrent?.() === false) return;
  for (const socket of sockets) {
    const link = attached(socket);
    if (!link.mailActions || link.home !== home) continue;
    const inventory = link.updateInventory;
    const read = host.updateReads.get(socket);
    const confirmed = read && read.inventory === inventory && read.generation === host.updateGeneration
      && read.keys === host.gmailInventory?.keys && gmail.length === read.keys.size && gmail.every((s) => read.keys.has(s.key));
    const original = current(socket);
    if (!original && !confirmed) continue;
    const snapshot = link.digest ? listed : plain;
    const projection = original && snapshot ? host.withSaved(snapshot) : host.mailUpdates(gmail, timeZone, partial);
    host.pushToSocket(socket, JSON.stringify({ type: "feed", ...projection, updates_for: inventory }));
  }
}

export async function checkMail(host: SuggestionHost, home: string | undefined, now: number, timeZone: string, sources: readonly MailSource[],
  options: { localOnly?: boolean; legacyPartial?: boolean; alreadyScanned?: boolean } = {}): Promise<Candidate[]> {
  const unchanged = host.feed.current();
  if (!host.mailEnabled()) return [];
  const link = host.homeCtx.getWebSockets().filter((ws) => !host.prunedPushSockets.has(ws) && !(ws.readyState >= 2))
    .map(attached).find((node) => node.mailActions && node.install && node.home === home);
  if (link?.install && !options.alreadyScanned) await host.feed.scanMail(sources);
  if (link?.install) host.mailNext = await host.feed.readFacts(sources, timeZone) ?? host.mailNext;
  if (!unchanged()) return [];
  const items = host.feed.newMail(sources);
  host.followups.observe({ enabled: host.bots.snapshot().tracking, sources, mail: items });
  const local = host.mail.candidates(items, now, {}, { timeZone, localOnly: true });
  if (options.localOnly) return local;
  const legacy = host.feed.newMail(sources, true);
  if (!legacy.length) return local;
  const passport = (await host.facts.recall("passport country for travel", 40)).map((fact) => passportFromFact(fact.text)).find(Boolean);
  const place = await host.homeCtx.storage.get<Place>("placeSet");
  if (!unchanged()) return [];
  const fromCity = place?.city;
  const profile: TravelProfile = { ...(passport ? { passport } : {}), ...(fromCity ? { fromCity } : {}) };
  const ranked = (existing: Candidate[]) => [...new Map([...local, ...existing].map((candidate) => [candidate.suggestion.id, candidate])).values()];
  const sortable = options.alreadyScanned ? legacy : host.feed.repliesKnown(sources, legacy);
  if (link?.install && !options.legacyPartial && sortable.length) {
    try {
      const client = (ms: number) => keysClient(host.homeEnv, link.install, undefined, undefined, host.budget(home), undefined, { ...host.inLine(link.install, RANK.later), retry: false, ms });
      const reading = host.mail.check(legacy, now, (fresh) => classifyMail(client(20_000), fresh, localDay(now, timeZone)), {
        profile, timeZone,
        lookup: (targets, consentedProfile) => researchMail(client(30_000), targets, consentedProfile, undefined, host.homeEnv.WEB_SEARCH_SOURCES === "on")
          .catch((error) => {
            console.warn(JSON.stringify({ event: "mail_sources_failed", error: error instanceof Error ? error.name : "error" }));
            return targets.map((target) => composeMailFacts(target, consentedProfile));
          }),
      }, sortable);
      // Reading that waits its turn goes on without the check, and the next check has what it found.
      host.homeCtx.waitUntil(reading.catch(() => {}));
      return ranked(await soon(reading, MAIL_READ_MS) ?? host.mail.candidates(legacy, now, profile, { timeZone }));
    } catch (error) {
      console.warn(JSON.stringify({ event: "mail_intents_failed", error: error instanceof Error ? error.name : "error" }));
    }
  }
  return ranked(host.mail.candidates(legacy, now, profile, { timeZone }));
}

/** What `work` finds, or undefined when it takes longer than `ms`. */
function soon<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]).finally(() => clearTimeout(timer));
}

export async function refreshMail(host: SuggestionHost, home: string | undefined, timeZone: string, ws: WebSocket, afterSignIn = false, localOnly = false): Promise<void> {
  if (afterSignIn && host.refreshingMail) await host.refreshingMail;
  if (!attached(ws).install || !attached(ws).mailActions || !host.mailEnabled() || host.refreshingMail) return;
  const unchanged = host.feed.current();
  const audience = host.updateAudience();
  let hasMail: boolean | undefined;
  host.refreshingMail = (async () => {
    if (afterSignIn) await host.feed.invalidateGmailAfterRead();
    const { run, gmail, gmailCurrent, outlook = [] } = await host.cloudReads(home, false);
    if (!unchanged()) return;
    const sources = [...gmail, ...outlook];
    hasMail = !!(run && sources.length);
    if (!run || !sources.length) return;
    const apps = [...new Set(sources.map(({ app }) => app ?? "gmail"))];
    const { items, partial } = localOnly ? { items: [], partial: [] as string[] }
      : await host.feed.get(apps, run, undefined, timeZone, true, host.promiseReader(home), sources);
    const now = Date.now();
    const incompleteFeed = partial.length !== 0;
    if (!unchanged()) return;
    const found = [...candidates(items, now, timeZone).filter(({ suggestion }) => suggestion.rule.id === "gmail.reply"),
      ...await host.checkMail(home, now, timeZone, sources, { localOnly, legacyPartial: incompleteFeed })];
    const mail = host.feed.mailScanState(sources);
    const read = localOnly ? [] : apps.filter((app) => !partial.includes(app)
      && (app === "gmail" ? !host.feed.mailScanState(gmail).incomplete : mail.completeApps.has(app)));
    const current = found.filter(({ item }) => !item || !mail.answered.has(item));
    await host.scopeSuggestions(current, sources);
    if (!unchanged()) return;
    const fresh = host.suggestions.found(current, now, read, undefined, (item) => host.feed.hidden(item), mail);
    const sockets = host.homeCtx.getWebSockets().filter((socket) => attached(socket).home === home && attached(socket).suggestions);
    await host.deliverFresh(fresh, current, now, timeZone, []);
    for (const socket of sockets) host.pushToSocket(socket, JSON.stringify({ type: "suggestions", suggestions: host.openSuggestions(socket) }));
    if (!localOnly) await host.pushMailFeed(sockets, home, timeZone, gmail, partial, fresh.length > 0, audience, gmailCurrent);
  })().catch((error) => {
    console.warn(JSON.stringify({ event: "mail_refresh_failed", ...feedFailure(error) }));
  }).finally(async () => {
    try {
      if (hasMail === false) await host.homeCtx.storage.delete("mailCheckAt");
      else await host.homeCtx.storage.put("mailCheckAt", Math.min(Date.now() + HOME_MAIL_REFRESH_MS, host.mailNext ?? Infinity));
      host.mailNext = undefined;
      await host.schedule();
    } catch (error) {
      console.warn(JSON.stringify({ event: "mail_refresh_schedule_failed", ...feedFailure(error) }));
    } finally {
      host.refreshingMail = undefined;
    }
  });
  await host.refreshingMail;
}
