import { ComposioError, REMY_REFUSED } from "./apps.ts";
import { Refusal } from "./calendar.ts";
import { limitReply, transient } from "./keys.ts";

/** What Home was doing, by request type or its prefix, in words that finish "Couldn't …". */
const DOING: Record<string, string> = {
  "history.get": "load your conversation", "history.delete": "clear your conversation",
  apps: "check your apps", "apps.connect": "start that sign-in", "apps.disconnect": "disconnect that app", "apps.catalog": "load the app list",
  run: "review that task", tasks: "update your to-dos", "tasks.get": "load your to-dos", task: "look that up",
  suggestions: "load Remy's suggestions", "suggestions.settings": "save your suggestion settings", suggestion: "do that suggestion", "suggestion.feedback": "save that feedback",
  weather: "get the weather", scan: "check your mail scan",
  feed: "load what needs you", "feed.act": "do that", "feed.draft": "draft that reply", "feed.detail": "open that item", "feed.find": "search your mail", "feed.send": "send that reply", "feed.mutes": "load your muted senders", "feed.unmute": "unmute that sender",
  quick: "update your shortcuts", usage: "check your usage", billing: "open billing", place: "save your place",
  confirm: "finish that approval", memory: "update Remy's memory", "memory.list": "load Remy's memory",
  calendar: "change your calendar", "calendar.get": "load your calendar", "calendar.find": "search your calendar", "calendar.show": "show that event", event: "answer that invite", "event.open": "open that event", "event.save": "save that event", "event.delete": "delete that event",
};

/** Requests that may change something in an app, where asking again could do it twice. */
const WRITES = new Set(["feed.send", "feed.act", "confirm.answer", "memory.remember", "calendar.create", "calendar.update", "calendar.delete", "event.rsvp", "event.save", "event.delete", "suggestion.act", "tasks.create", "tasks.update", "tasks.complete"]);

/** Why nothing works when Composio refuses Remy's own key, so nobody is sent to reconnect an account that is fine. */
export const REMY_FAULT = "the service that links Remy to your apps turned Remy away. That's a problem on Remy's side, not with your account, so there's nothing to reconnect.";

/** Why the service behind his apps failed, for the Mac's own connection log: never the app, the account or the error's text. Undefined for any other failure. */
export function failureCode(error: unknown): string | undefined {
  if (error instanceof ComposioError) {
    if (error.refusedRemy) return "app_service_refused_remy";
    if (error.status === 401 || error.status === 403) return "app_signed_out";
    if (error.status === 429) return "app_limited";
    return error.status >= 500 || error.status === 408 ? "app_service_no_answer" : "app_refused";
  }
  return transient(error) ? "no_answer" : undefined;
}

/** The one sentence Home shows when a request failed without a Refusal of its own: what failed, why, and what to do, never the error's own text. */
export function windowFailure(type: string, error: unknown): string {
  if (error instanceof Refusal) return error.message;
  const limit = limitReply(error);
  if (limit) return limit;
  const doing = DOING[type] ?? DOING[type.split(".")[0]] ?? "do that";
  const again = WRITES.has(type) ? "Check whether it went through before trying again." : "Try again in a minute.";
  if (error instanceof ComposioError) {
    if (error.refusedRemy) return `Couldn't ${doing}: ${REMY_FAULT} ${WRITES.has(type) ? again : "Try again later, and send feedback from Settings if it keeps happening."}`;
    if (error.status === 401 || error.status === 403) return `Couldn't ${doing}: an app signed Remy out. Reconnect it at the top of Home.`;
    if (error.status === 429) return `Couldn't ${doing}: your apps are limiting requests right now. ${again}`;
    if (error.status >= 500 || error.status === 408) return `Couldn't ${doing}: Remy's app service didn't answer. ${again}`;
    return `Couldn't ${doing}: the app turned the request down. ${again}`;
  }
  if (transient(error)) return `Couldn't ${doing}: Remy's servers didn't answer in time. ${again}`;
  return `Couldn't ${doing}: Remy hit an error on its side. ${WRITES.has(type) ? again : "Try again, and send feedback from Settings if it keeps happening."}`;
}

/** Remy's own words for an action it never sent, kept as they are. */
const UNSENT: Record<string, string> = {
  [REMY_REFUSED]: `That didn't go through: ${REMY_FAULT} Try again later.`,
  "Remote approval expired before the step was sent.": "That approval expired before it ran, so nothing was sent. Ask again to redo it.",
  "Stopped before the step was sent.": "Stopped before it ran, so nothing was sent.",
  "That invite is already being answered.": "Another answer to that invite was already on its way, so this one wasn't sent.",
  "Cloud apps aren't available.": "Remy couldn't reach your connected apps, so nothing was sent. Try again in a minute.",
};

/** The reply after an approved app action failed: why, from the app's answer, and what to do, never the app's own text. */
export function actionFailed(name: string | undefined, text: string): string {
  if (UNSENT[text]) return UNSENT[text];
  const app = name ?? "The app";
  const it = name ?? "the app";
  if (/\b401\b|unauthori[sz]ed|invalid_grant|invalid credentials|token (has )?(expired|been revoked)|re-?auth|not connected|no (active )?connected account|connection (is )?(expired|inactive)/i.test(text)) {
    return `${app} signed Remy out, so it didn't go through. Reconnect ${it} at the top of Home, then ask again.`;
  }
  if (/\b403\b|insufficient|permission|forbidden|scope/i.test(text)) return `${app} didn't give Remy permission for that, so it didn't go through. Reconnect ${it} and allow access, then ask again.`;
  if (/\b404\b|not found|no longer exists/i.test(text)) return `${app} couldn't find that item, so nothing changed. It may have been moved or deleted.`;
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) return `${app} is limiting requests right now, so it didn't go through. Try again in a few minutes.`;
  if (/\b5\d\d\b|timed? ?out|timeout|unavailable|ECONNRESET|network|fetch failed/i.test(text)) return `${app} didn't answer, so it didn't go through. Try again in a minute.`;
  if (/\b400\b|invalid|malformed|bad request/i.test(text)) return `${app} rejected the details Remy sent, so it didn't go through. Ask again with the details you want.`;
  return `${app} turned it down without saying why, so it didn't go through. Check ${it}, then ask again.`;
}
