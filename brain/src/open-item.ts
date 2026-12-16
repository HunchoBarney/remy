import type { Write } from "./done.ts";
import type { Sql } from "./memory.ts";
import { knownMacApp } from "./requests.ts";
import { isRemyViewAlias, remyViewRequest } from "./remy-views.ts";
import { untrusted } from "./untrusted.ts";

export const OPEN_FOLLOWUP_MS = 60_000;

export class OpenExchanges {
  constructor(private readonly sql: Sql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS open_exchanges (
      install TEXT PRIMARY KEY NOT NULL, request TEXT NOT NULL, at INTEGER NOT NULL, nonce TEXT NOT NULL, turn TEXT
    )`);
  }

  take(install: string, now: number) {
    const [row] = this.sql.exec("DELETE FROM open_exchanges WHERE install = ? RETURNING request, at, turn", install).toArray();
    if (row && Number(row.at) >= now - OPEN_FOLLOWUP_MS) return { id: String(row.request), turn: typeof row.turn === "string" ? row.turn : undefined };
  }

  begin(install: string, request: string, now: number): (turn: string) => void {
    const nonce = crypto.randomUUID();
    this.sql.exec("DELETE FROM open_exchanges WHERE at < ?", now - OPEN_FOLLOWUP_MS);
    this.sql.exec("INSERT INTO open_exchanges (install, request, at, nonce) VALUES (?, ?, ?, ?)", install, request, now, nonce);
    return (turn) => { this.sql.exec("UPDATE open_exchanges SET at = ?, turn = ? WHERE install = ? AND nonce = ?", Date.now(), turn, install, nonce); };
  }

  stop(install: string, request?: string): void {
    this.sql.exec("DELETE FROM open_exchanges WHERE install = ? AND (? IS NULL OR request = ?)", install, request ?? null, request ?? null);
  }
}

export interface OpenRequest {
  label: string;
  launch: boolean;
  appFallback?: string;
}

export interface OpenItem {
  label: string;
  app?: string;
  appFallback?: string;
  triedLaunch?: boolean;
  inspected?: boolean;
  windows?: string;
  read?: Write;
  write?: Write;
  verified?: boolean;
}

const name = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
export const sameOpenName = (text: unknown, wanted: string) => typeof text === "string" && name(text) === name(wanted);
const heard = (text: string) => /^(?:cappy|cappie)$/.test(name(text)) ? "capy" : name(text);

function reportedApp(text: string, apps: string[]): string | undefined {
  const matches = [...new Set(apps.filter((app) => typeof app === "string" && heard(app) === heard(text)))];
  return matches.length === 1 && !isRemyViewAlias(matches[0]) ? matches[0] : undefined;
}

export function openRequest(text: string, apps: string[]): OpenRequest | undefined {
  if (remyViewRequest(text)) return;
  const said = text.trim().replace(/[.!?]+$/, "").replace(/^(?:hey remy\b[, ]*|remy, *)/i, "");
  const label = /^(?:(?:please|(?:can|could|would|will) you)[, ]+)*open(?: up)?\s+(.+?)(?:,? please)?$/i.exec(said)?.[1].trim();
  if (!label || label.length > 120 || /^(?:this|that|it|(?:a |the )?(?:new )?(?:window|tab))$/i.test(label)
      || /[,;]|\b(?:then|and (?:open|put|play|listen|read|write|type|send|close|delete|move|show|search|look|find|check|switch|go|fill|tile|center|minimi[sz]e|maximi[sz]e|resize|arrange|hide|quit))\b/i.test(label)
      || /(?:[a-z][\w+.-]*:\/\/|\bx-apple\.systempreferences:|\bwww\.)|^[\w-]+(?:\.[\w-]+)*\.(?:com|org|net|edu|gov|dev|[a-z]{2})(?:[/?#].*)?$/i.test(label)) return;
  const app = label.replace(/^(?:the|my) /i, "");
  const navigation = /^(.+?)\s+and\s+(?:please\s+)?(?:double[ -]?click|click|select|pick|choose|tap|press|activate|drag|drop|highlight|toggle|scroll)\s+(\S.*)$/i.exec(app);
  if (navigation && !reportedApp(app, apps) && !/^(?:["“'‘]|(?:file|document|folder|link|item|thread)\s)|\b(?:named|called)\s/i.test(app)) {
    const [, place, target] = navigation;
    const inApp = /\bin (.+)$/i.exec(place)?.[1];
    const surface = /\b(?:panel|workspace|group|window|menu|sheet|toolbar|sidebar|dialog|palette|list|board)\b/i.test(place);
    if (surface || knownMacApp(place) || reportedApp(place, apps) || (inApp && (knownMacApp(inApp) || reportedApp(inApp, apps)))
      || (!/^(?:page|tab)\s/i.test(place) && /^(?:the|that|this|a|an|it)\b/i.test(target))) return;
  }
  const host = /\bin (.+)$/i.exec(app)?.[1];
  if (host && (knownMacApp(host) || reportedApp(host, apps))) return;
  const launch = Boolean(reportedApp(app, apps) || knownMacApp(app) || /^(?:(?:default |web )?browser|email|apple home|mission control|capy|cappy|cappie)$/i.test(app)
    || /\.app$|^(?:the )?app\b|\bapp$/i.test(label));
  const qualified = /[./\\]|^(?:a|the|my|your|file|folder|page|tab|document|thread|link)\s|\b(?:in|from|on)\s/i.test(label);
  return { label, launch, ...(!launch && !qualified ? { appFallback: label } : {}) };
}

export function appCorrection(text: string, apps: string[]): { app?: string } | undefined {
  const said = text.trim().replace(/[.!?]+$/, "").replace(/’/g, "'");
  const app = /^(?:(?:no|nope)[, ]+)?(?:(?:it(?:'s| is)|(?:i )?mean)[, ]+)?(?:in )?(?:the )?(.+?)(?:,? (?:as you can see(?:(?: on (?:the|my) screen)|(?: here))?|on (?:the|my) screen|please))?$/i.exec(said)?.[1];
  if (!app) return;
  const reported = reportedApp(app, apps);
  if (reported || knownMacApp(app) || heard(app) === "capy") return { app: reported };
}

export function openItemNote(item: OpenItem): string {
  return `The outstanding goal is to open this exact on-screen item: ${untrusted("item name", item.label)}. `
    + (item.app ? `The person corrected only the app: ${untrusted("reported open app", item.app)}. Bring it forward if needed, then find the item there. `
      : "Look at the front window and other visible windows first. Don't guess that the item is an app. ")
    + "Use list_windows and get_window_state (or a screenshot if needed). Only open a matching item via the normal screen tools. "
    + (item.appFallback && !item.triedLaunch ? "If a real screen read finds no matching item, you may try launching the original exact name once, in front. " : "")
    + "An app coming forward, a sidebar entry by itself, or a click report is not completion. Read the resulting view and check that the item itself is open. "
    + "Don't repeat an already dispatched action. Ask one question only if the screen can't answer it.";
}
