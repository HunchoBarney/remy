import type { Turn } from "./agent.ts";
import { type AppAction, ComposioError, question, unknownOutcome } from "./apps.ts";
import type { Execute } from "./feed-core.ts";

export type { Execute };

/**
 * Bulk work on any cloud app. Read everything by paging (scanAll), in the background with the run card showing
 * progress; ask once with a plan (askBulk); then on that one yes change it in batches (runBulk) and keep an undo
 * (undoBulk) the run card's Undo or a spoken "undo" runs. All of it is declarative: an app describes its paged read
 * as a Source and its change as a Bulk, so nothing here knows any app. Gmail's inbox cleanup (src/cleanup.ts) is the
 * first consumer.
 */

/** The action one yes runs; its arguments are a Bulk, and the home runs it itself. */
export const REMY_BULK = "REMY_BULK";
export class WithdrawnRecipient extends Error {}
/** A reply left unsent because its conversation has a message he hasn't seen, or couldn't be read. */
export class HeldReply extends Error {}
/** The undo the home keeps for it: `{app, noun, receipt, steps}`, each step with its ids resolved. */
export const REMY_BULK_UNDO = "REMY_BULK_UNDO";
/** Marks an undo that code built from the change he approved; one kept before code built them may carry the model's steps (JARA-148-02). */
const UNDO_BUILT = 2;
export const builtUndo = (action: AppAction) => action.tool === REMY_BULK_UNDO && action.arguments.built === UNDO_BUILT;
/** A spoken or model-asked undo, put to the person first: `{receipt}`, the receipt whose kept undo his yes runs. */
export const REMY_UNDO = "REMY_UNDO";

/** One scan reads at most this many items, for at most this long, and says so when it stops early. */
export const SCAN_LIMITS = { items: 25_000, ms: 8 * 60_000 };
/** A page that hits a rate limit or a server error is tried again after these waits. */
const RETRY_MS = [1_000, 4_000];

export const fmt = (n: number) => n.toLocaleString("en-US");

/** One paged read of an app through Composio. */
export interface Source<T, Page = unknown> {
  tool: string;
  args: Record<string, unknown>;
  /** The argument that takes the next page's token: "page_token" (Gmail), "cursor" (Slack), "after" (Linear). */
  cursor: string;
  items(page: Page): T[];
  next(page: Page): string | number | undefined;
  /** The app's own count, when it gives one. */
  total?(page: Page): number | undefined;
}

export interface Scanned<T> {
  items: T[];
  scanned: number;
  pages: number;
  total?: number;
  /** Why it stopped before the end: it read `limits.items`, ran out of time, or the app failed (`error` says how, never in its words). */
  stopped?: "limit" | "time" | "error";
  error?: string;
  ms: number;
}

/** Whether a failed read is worth trying again: a rate limit, a server error or a timeout. */
const transient = (error: unknown) => (error instanceof ComposioError ? error.status === 429 || error.status >= 500 : unknownOutcome(error));

export type ScanRead<Page = unknown> = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Page>;

/** `run` for reads only: one an app rate limits or can't serve is asked again after each of `waits`. */
export const retrying = (run: ScanRead, waits: readonly number[]): ScanRead => async (tool, args, signal) => {
  for (let attempt = 0; ; attempt++) {
    try { return await run(tool, args, signal); } catch (error) {
      if (!(error instanceof ComposioError) || !transient(error) || attempt >= waits.length) throw error;
      await retryDelay(waits[attempt], signal);
    }
  }
};

function retryDelay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Every page `source` gives, following its cursor until there's none, without repeating an item `key` has seen.
 * A page that hits a rate limit or server error is tried again after each of `waits`; any other failure ends the scan with what it
 * read. A deadline keeps only completed pages; user cancellation throws instead.
 */
export async function scanAll<T, Page = unknown>(run: ScanRead<Page>, source: Source<T, Page>, options: {
  signal?: AbortSignal; progress?: (scanned: number, total?: number) => void; limits?: { items: number; ms: number };
  deadline?: AbortSignal; maxPages?: number; waits?: readonly number[]; clock?: () => number; key?: (item: T) => string | undefined; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
} = {}): Promise<Scanned<T>> {
  const clock = options.clock ?? Date.now;
  const limits = options.limits ?? SCAN_LIMITS;
  const sleep = options.sleep ?? retryDelay;
  const waits = options.waits ?? RETRY_MS;
  const { signal: cancel, deadline } = options;
  const signal = cancel && deadline ? AbortSignal.any([cancel, deadline]) : cancel ?? deadline;
  const started = clock();
  const seen = new Set<string>();
  const result: Scanned<T> = { items: [], scanned: 0, pages: 0, ms: 0 };
  const expired = () => {
    cancel?.throwIfAborted();
    if (!deadline || (!deadline.aborted && clock() - started < limits.ms)) return false;
    result.stopped = "time";
    return true;
  };
  let cursor: string | number | undefined;
  do {
    if (expired()) break;
    if (result.items.length >= limits.items || result.pages >= (options.maxPages ?? Infinity)) { result.stopped = "limit"; break; }
    if (!deadline && clock() - started >= limits.ms) { result.stopped = "time"; break; }
    let page!: Page;
    for (let attempt = 0; ; attempt++) {
      if (expired()) break;
      try {
        page = await run(source.tool, { ...source.args, ...(cursor !== undefined ? { [source.cursor]: cursor } : {}) }, signal);
        break;
      } catch (error) {
        if (expired()) break;
        if (transient(error) && attempt < waits.length) {
          await sleep(waits[attempt], signal);
          continue;
        }
        result.stopped = "error";
        result.error = error instanceof ComposioError ? String(error.status) : error instanceof Error ? error.name : "error";
        break;
      }
    }
    if (expired() || result.stopped) break;
    result.pages++;
    result.total ??= source.total?.(page);
    for (const item of source.items(page)) {
      const id = options.key?.(item);
      if (options.key && (!id || seen.has(id))) continue;
      if (id) seen.add(id);
      result.items.push(item);
    }
    result.scanned = result.items.length;
    const next = source.next(page);
    cursor = next === undefined || next === null || next === "" ? undefined : next;
    options.progress?.(result.scanned, result.total);
  } while (cursor !== undefined);
  result.ms = clock() - started;
  return result;
}

/** An item's id as its app takes it: a string, or a number such as a GitHub pull request's. */
export type Id = string | number;

/** A second change that takes a Bulk back; `ids` defaults to the ids the Bulk sent and is cut down to them. */
export interface BulkStep { tool: string; idsArg: string; batch?: number; args?: Record<string, unknown>; ids?: Id[] }

/** One change to many items, sent `batch` ids at a time in `idsArg` (a batch of 1 sends the id alone, not in an array). */
export interface Bulk {
  app: string;
  tool: string;
  idsArg: string;
  batch: number;
  args?: Record<string, unknown>;
  ids: Id[];
  /** Items that need their own arguments over `args`, such as each Linear team's own Canceled state; `ids` is all of them. */
  groups?: { args?: Record<string, unknown>; ids: Id[]; label?: string }[];
  /** For the receipt: "Archived and marked read 1,200 emails". */
  noun: string;
  verb: string;
  /** A Gmail inbox cleanup: the account it was planned on, and its biggest senders with their counts for the confirm card. */
  gmailCleanup?: { account?: string; breakdown?: { label: string; count: number }[]; primary?: string[] };
  undo?: BulkStep[];
  /** On replies by email: when he was asked. One whose conversation has a newer message from someone isn't sent. */
  asked?: number;
}

/**
 * The change that takes a bulk change back, built in code from the change itself and never from the model
 * (JARA-139-01): the same Gmail labels the other way round, a Notion page unarchived, a GitHub issue reopened.
 * Undefined when there's no sure inverse, and then the bulk keeps no undo.
 */
export function inverseOf(tool: string, idsArg: string, batch: number, args: Record<string, unknown> = {}): BulkStep | undefined {
  const only = (keys: string[]) => Object.keys(args).every((key) => keys.includes(key));
  if (/^GMAIL_(BATCH_MODIFY_MESSAGES|ADD_LABEL_TO_EMAIL|MODIFY_THREAD_LABELS)$/.test(tool) && only(["addLabelIds", "removeLabelIds", "add_label_ids", "remove_label_ids", "user_id"])) {
    const swapped: Record<string, unknown> = args.user_id === undefined ? {} : { user_id: args.user_id };
    for (const [add, remove] of [["addLabelIds", "removeLabelIds"], ["add_label_ids", "remove_label_ids"]]) {
      if (args[remove] !== undefined) swapped[add] = args[remove];
      if (args[add] !== undefined) swapped[remove] = args[add];
    }
    return Object.keys(swapped).some((key) => /label/i.test(key)) ? { tool, idsArg, batch, args: swapped } : undefined;
  }
  if (tool === "NOTION_ARCHIVE_NOTION_PAGE" && args.archive === true && only(["archive"])) return { tool, idsArg, batch, args: { archive: false } };
  if (tool === "GITHUB_UPDATE_AN_ISSUE" && args.state === "closed" && only(["owner", "repo", "state", "state_reason"])) {
    return { tool, idsArg, batch, args: { owner: args.owner, repo: args.repo, state: "open" } };
  }
  return undefined;
}

export const bulkAction = (bulk: Bulk): AppAction => ({ tool: REMY_BULK, arguments: bulk as unknown as Record<string, unknown> });

const idsOf = (value: unknown): Id[] => (Array.isArray(value)
  ? value.filter((id): id is Id => (typeof id === "string" && id.length > 0) || (typeof id === "number" && Number.isFinite(id))) : []);

const bulkParts = (bulk: BulkStep & Pick<Bulk, "groups">) => bulk.groups?.length
  ? bulk.groups.map((group) => ({ args: { ...bulk.args, ...group.args }, ids: idsOf(group.ids), label: group.label }))
  : [{ args: bulk.args, ids: idsOf(bulk.ids), label: undefined }];
const batchSize = (step: BulkStep) => Math.max(1, Math.floor(step.batch ?? 1));
const batchArgs = (idsArg: string, args: Record<string, unknown> | undefined, size: number, batch: Id[]) =>
  ({ ...args, [idsArg]: size === 1 ? batch[0] : batch });

export function* bulkCalls(bulk: BulkStep & Pick<Bulk, "groups">) {
  const size = batchSize(bulk);
  for (const { args, ids, label } of bulkParts(bulk)) {
    for (let at = 0; at < ids.length; at += size) yield { args: batchArgs(bulk.idsArg, args, size, ids.slice(at, at + size)), label };
  }
}

export function* bulkArguments(bulk: BulkStep & Pick<Bulk, "groups">): IterableIterator<Record<string, unknown>> {
  for (const { args } of bulkCalls(bulk)) yield args;
}

/** One-at-a-time changes stop after this many failures in a row, so a broken app isn't asked hundreds of times. */
const STREAK = 3;

/**
 * Sends `step` over `ids` in batches; `sent` includes batches with an unknown outcome. A failed batch of
 * many stops it, since the next would likely fail the same way; one item failing alone doesn't stop the others, short
 * of STREAK in a row. `refused` and `unsure` count the items whose change the app refused or didn't confirm.
 */
/** Right before each dispatch and retry: the part of `batch` that is still safe to change, and each undo step's IDs for it; undefined when that can't be checked. */
export type Prepare = (batch: Id[]) => Promise<{ ids: Id[]; steps: Id[][] } | undefined>;

async function batches(run: Execute, step: BulkStep, ids: Id[], options: { signal?: AbortSignal; progress?: (done: number, of: number) => void; offset?: number; of?: number; retry429?: boolean; prepare?: Prepare; landed?: (steps: Id[][]) => void }) {
  const size = batchSize(step);
  const sent: Id[] = [];
  let done = 0;
  let refused = 0;
  let unsure = 0;
  let skipped = 0;
  let streak = 0;
  let failure: unknown;
  for (let at = 0; at < ids.length; at += size) {
    if (options.signal?.aborted) break;
    options.progress?.((options.offset ?? 0) + at, options.of ?? ids.length);
    let batch = ids.slice(at, at + size);
    for (let attempt = 0; ; attempt++) {
      let steps: Id[][] | undefined;
      if (options.prepare) {
        const checked = await options.prepare(batch).catch(() => undefined);
        if (options.signal?.aborted) break;
        if (!checked) return { done, sent, refused, unsure, skipped, unchecked: ids.length - at, failure: new Error("unchecked"), stopped: true };
        skipped += batch.length - checked.ids.length;
        batch = checked.ids;
        steps = checked.steps;
        if (!batch.length) break;
      }
      try {
        await run(step.tool, batchArgs(step.idsArg, step.args, size, batch));
        sent.push(...batch);
        done += batch.length;
        if (steps) options.landed?.(steps);
        streak = 0;
        break;
      } catch (error) {
        if (error instanceof WithdrawnRecipient || error instanceof HeldReply) break;
        if (options.retry429 && error instanceof ComposioError && error.status === 429 && attempt < RETRY_MS.length) {
          if (!options.signal?.aborted) await new Promise<void>((resolve) => setTimeout(resolve, RETRY_MS[attempt]));
          if (options.signal?.aborted) return { done, sent, refused: refused + batch.length, unsure, skipped, unchecked: 0, failure: error, stopped: true };
          continue;
        }
        failure = error;
        if (unknownOutcome(error)) {
          unsure += batch.length;
          sent.push(...batch);
          return { done, sent, refused, unsure, skipped, unchecked: 0, failure: error, stopped: true };
        }
        refused += batch.length;
        if (size > 1 || ++streak >= STREAK) return { done, sent, refused, unsure, skipped, unchecked: 0, failure, stopped: true };
        break;
      }
    }
  }
  return { done, sent, refused, unsure, skipped, unchecked: 0, failure, stopped: false };
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Runs a Bulk after the person's yes, stopping at the first failure or an abort. `restore` includes confirmed and
 * uncertain batches, but not ones the app refused.
 */
export async function runBulk(run: Execute, bulk: Bulk, options: { signal?: AbortSignal; progress?: (done: number, of: number) => void; prepare?: Prepare } = {}):
  Promise<{ ok: boolean; unsure?: boolean; done: number; text: string; receipt: string; restore?: AppAction; skipped?: number; unchecked?: number }> {
  const ids = idsOf(bulk.ids);
  const parts = bulkParts(bulk);
  const sent: Id[] = [];
  const uncertain = new Set<Id>();
  const landed: Id[][] = (bulk.undo ?? []).map(() => []);
  let [done, refused, unsure, skipped, unchecked, offset, stopped] = [0, 0, 0, 0, 0, 0, false];
  let failure: unknown;
  for (const part of parts) {
    const result = await batches(run, { ...bulk, args: part.args }, part.ids, { ...options, offset, of: ids.length, retry429: Boolean(bulk.gmailCleanup),
      landed: (steps) => steps.forEach((stepIds, i) => landed[i]?.push(...stepIds)) });
    sent.push(...result.sent);
    if (result.unsure) for (const id of result.sent.slice(-result.unsure)) uncertain.add(id);
    done += result.done;
    refused += result.refused;
    unsure += result.unsure;
    skipped += result.skipped;
    unchecked += result.unchecked;
    offset += part.ids.length;
    if (result.failure !== undefined) failure = result.failure;
    if (result.stopped) { stopped = true; break; }
  }
  const receipt = `${capital(bulk.verb)} ${fmt(done)} ${bulk.noun}${unsure ? ` (${fmt(unsure)} more unconfirmed)` : ""}`;
  const undoable = options.prepare ? sent.filter((id) => !uncertain.has(id)) : sent;
  const kept = new Set(undoable);
  const restore: AppAction | undefined = bulk.undo?.length && undoable.length ? {
    tool: REMY_BULK_UNDO,
    arguments: {
      app: bulk.app, noun: bulk.noun, receipt, built: UNDO_BUILT,
      ...(bulk.gmailCleanup?.account ? { account: bulk.gmailCleanup.account } : {}),
      steps: bulk.undo.map((step, i) => ({ ...step, ids: step.ids ? (options.prepare ? landed[i] : idsOf(step.ids)).filter((id) => kept.has(id)) : undoable })),
    },
  } : undefined;
  const back = restore ? " Say undo to take it back." : "";
  const extra = { ...(skipped ? { skipped } : {}), ...(unchecked ? { unchecked } : {}) };
  if (failure !== undefined) {
    console.error(JSON.stringify({ event: "bulk_failed", app: bulk.app, tool: bulk.tool, done, of: ids.length, unsure: unsure > 0, ...(refused ? { refused } : {}) }));
    const flag = unsure ? { unsure: true } : {};
    const untried = ids.length - done - refused - unsure - skipped - unchecked;
    const missed = [
      refused ? `the app refused ${fmt(refused)}` : "",
      unsure ? `${fmt(unsure)} didn't confirm, so ${unsure === 1 ? "it" : "they"} may have gone through` : "",
      unchecked ? `I couldn't recheck the last ${fmt(unchecked)}, so I left ${unchecked === 1 ? "it" : "them"}` : "",
      untried ? `${stopped && !unsure && bulk.batch === 1 ? `I stopped after ${STREAK} failures in a row, so ` : ""}${fmt(untried)} weren't tried` : "",
    ].filter(Boolean);
    return { ok: done > 0, ...flag, done, text: `I ${bulk.verb} ${fmt(done)} of ${fmt(ids.length)} ${bulk.noun}: ${missed.join("; ")}.${back}`, receipt, restore, ...extra };
  }
  if (done + skipped < ids.length) return { ok: done > 0, done, text: `I stopped after ${fmt(done)} of ${fmt(ids.length)} ${bulk.noun}.${back}`, receipt, restore, ...extra };
  return { ok: true, done, text: `${capital(bulk.verb)} ${fmt(done)} ${bulk.noun}.${back}`, receipt, restore, ...extra };
}

/** Runs a REMY_BULK_UNDO's steps in order; throws at the first failure, and running it again is safe. */
export async function undoBulk(run: Execute, restore: Record<string, unknown>, options: { progress?: (done: number, of: number) => void } = {}): Promise<{ ok: boolean; text: string }> {
  if (!builtUndo({ tool: REMY_BULK_UNDO, arguments: restore })) return { ok: false, text: "That change can't be undone any more." };
  const steps = (Array.isArray(restore.steps) ? restore.steps : []) as BulkStep[];
  const of = steps.reduce((sum, step) => sum + idsOf(step.ids).length, 0);
  let offset = 0;
  for (const step of steps) {
    const ids = idsOf(step.ids);
    const { failure } = await batches(run, step, ids, { progress: options.progress, offset, of, retry429: typeof restore.account === "string" });
    if (failure !== undefined) throw failure;
    offset += ids.length;
  }
  const count = new Set(steps.flatMap((step) => idsOf(step.ids).map(String))).size;
  return { ok: true, text: `Put ${fmt(count)} ${String(restore.noun ?? "items")} back as they were.` };
}

/**
 * The exact change in words built from the call itself, never from the model: "(Todoist: close task, 41 overdue tasks)".
 * Every bulk question ends with it, so a plan's wording can't hide a delete as an archive.
 */
export function actionLine(appName: string, bulk: Bulk): string {
  const [, what = bulk.tool, detail] = /^[^:]+: (.*?)(?: \((.*)\))?\. Should I go ahead\?$/.exec(question({ tool: bulk.tool, arguments: bulk.args ?? {} }, { slug: bulk.app, name: appName })) ?? [];
  const groups = bulk.groups?.length ? `: ${bulk.groups.map((group, i) => {
    const [, , own] = /^[^:]+: (.*?)(?: \((.*)\))?\. Should I go ahead\?$/.exec(question({ tool: bulk.tool, arguments: group.args ?? {} }, { slug: bulk.app, name: appName })) ?? [];
    return `${group.label || `group ${i + 1}`} ${fmt(idsOf(group.ids).length)}${own ? ` (${own})` : ""}`;
  }).join(", ")}` : "";
  return `(${appName}: ${what.replace(/ v\d+$/, "")}${detail ? `, ${detail}` : ""}, ${fmt(idsOf(bulk.ids).length)} ${bulk.noun}${groups})`;
}

/** Stops the run on `plan` as its one question, ending with the action line; the person's yes runs `bulk`. */
export function askBulk(turn: Turn, appName: string, plan: string, bulk: Bulk): never {
  turn.consent = `${plan} ${actionLine(appName, bulk)}`;
  turn.consentAction = bulkAction(bulk);
  turn.consentApp = appName;
  turn.abort.abort();
  throw new Error("needs consent");
}

/** Whether `action` is a bulk change or its undo, which the home runs itself and receipts itself. */
export const isBulk = (action: AppAction) => action.tool === REMY_BULK || action.tool === REMY_BULK_UNDO;
