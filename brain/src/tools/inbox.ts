import { tool, type Tool } from "@openai/agents";
import type { Turn } from "../agent.ts";
import { type AppAction, ComposioError } from "../apps.ts";
import { askBulk } from "../bulk.ts";
import { cleanupPlan, DEFAULT_KINDS, type InboxScope, type Kind, KINDS, type Scan, type unsubscribeTargets, unsubscribePlan } from "../cleanup.ts";
import { untrusted } from "../untrusted.ts";

export const INBOX_GUIDE = `Gmail cleanup: when the person asks to manage, clean up, declutter or sort out their Gmail or inbox, or to get rid of spam, junk, promotions or all those unread emails, call inbox_cleanup at once, without asking first: reading the inbox needs no yes. "Spam" there means clutter (promotions, newsletters, notifications); Gmail already keeps real spam in its Spam folder. Start with the first page of inbox metadata. Pass scope "full" only if they explicitly ask for a full inbox scan or to scan older pages; it shows progress and can take a few minutes. When they name only some kinds ("just the promotions", "the old ones too"), pass include. The tool's plan, with its exact scope, is your whole reply. Their yes runs that plan through confirm_pending: it archives and marks read, and never deletes. "Undo" or "put them back" after a cleanup is inbox_cleanup with action undo. "Unsubscribe me from newsletters" is inbox_cleanup with action unsubscribe: it scans the inbox, checks how the biggest senders take an unsubscribe, and its plan is your whole reply.`;

const PREVIEW_TIMEOUT_MS = 20_000;

/** A kept undo put to the person: his yes runs `action`, which names the receipt it takes back. */
export type UndoOffer = string | { question: string; action: AppAction; app: string };

/** What the tool needs from the home: a scan of the inbox (undefined when Gmail isn't connected), and the last cleanup undone. */
export interface Cleanup {
  scan(progress: (step: string) => void, signal: AbortSignal, scope: InboxScope): Promise<Scan | undefined>;
  compactPreviewConsent?: boolean;
  /** The newest bulk change to take back, in `app` (a toolkit slug) when given, else the last inbox cleanup: the question his yes answers, or why there's nothing. */
  undo(app?: string): Promise<UndoOffer>;
  /** The biggest newsletter senders and how each takes an unsubscribe; absent where the home can't send one. */
  targets?(scan: Scan): ReturnType<typeof unsubscribeTargets>;
}

/** inbox_cleanup: plan a scoped Gmail inbox cleanup, which the person's yes runs, or undo the last one. */
export function inboxTool(cleanup: Cleanup, turn: Turn): Tool {
  const step = (text: string) => turn.node.status({ state: "acting", device: "cloud", app: "Gmail", step: text });
  return tool({
    name: "inbox_cleanup",
    description: "Clean up the person's Gmail inbox. unsubscribe: scan the inbox and ask once to unsubscribe from the biggest newsletter senders that offer it. plan: check the first page of inbox metadata (or scan the full inbox if requested) and ask to archive and mark read the clutter, leaving mail from people, starred, important and Primary alone by default. undo: put the last cleanup's emails back.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["plan", "undo", "unsubscribe"] },
        scope: { type: "string", enum: ["full"], description: "For plan only. Set to full if the person explicitly asks for a full inbox scan or to scan older pages. Omit for a quick first-page plan." },
        include: { type: "array", items: { type: "string", enum: KINDS }, description: "Only when the person names kinds: promotions, social, updates, forums, or old (automated Primary mail over a year old). Leave it off for the usual cleanup." },
      },
      required: ["action"],
      additionalProperties: false,
    } as any,
    strict: false,
    execute: async (args: any) => {
      if (args.action === "undo") {
        const offer = await cleanup.undo();
        if (typeof offer !== "string") return turn.ask(offer.question, offer.action, offer.app);
        turn.finalText = offer;
        return offer;
      }
      if (args.action === "unsubscribe" && !cleanup.targets) return "Unsubscribing isn't available here.";
      const named = Array.isArray(args.include) ? KINDS.filter((kind) => args.include.includes(kind)) : [];
      const kinds: Kind[] = named.length ? named : DEFAULT_KINDS;
      const scope: InboxScope = args.action === "unsubscribe" || args.scope === "full" || kinds.includes("old") ? "full" : "preview";
      step(scope === "preview" ? "Checking the first page of your Gmail inbox" : "Scanning your full Gmail inbox; this may take a few minutes");
      const deadline = scope === "preview" ? new AbortController() : undefined;
      const signal = deadline ? AbortSignal.any([turn.abort.signal, deadline.signal]) : turn.abort.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let scan: Scan | undefined;
      try {
        const reading = cleanup.scan((text) => { if (!signal.aborted) step(text); }, signal, scope);
        scan = deadline ? await Promise.race([reading, new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            deadline.abort(new Error("Gmail preview timed out"));
            reject(deadline.signal.reason);
          }, PREVIEW_TIMEOUT_MS);
        })]) : await reading;
        signal.throwIfAborted();
      } catch (error) {
        if (turn.abort.signal.aborted) throw error;
        if (deadline?.signal.aborted) {
          return turn.finalText = "Gmail took too long to prepare a quick plan. No emails were changed. You can ask for a full inbox scan.";
        }
        console.error(JSON.stringify({ event: "inbox_scan_failed", error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error" }));
        return `Failed: ${untrusted("Gmail", error instanceof Error ? error.message : String(error))}`;
      } finally {
        clearTimeout(timer);
      }
      if (!scan) return "Gmail isn't connected. Connect it with the apps tool first.";
      if (scan.sentIncomplete) {
        return turn.finalText = "Gmail couldn't finish checking your sent mail for people and conversations to leave alone. No emails were changed.";
      }
      if (args.action === "unsubscribe") {
        step("Checking how your biggest senders take an unsubscribe");
        const offer = unsubscribePlan(await cleanup.targets!(scan));
        turn.actions.push(`Gmail unsubscribe: ${offer.action ? (offer.action.arguments.targets as unknown[]).length : 0} senders offer one`);
        if (!offer.action) {
          turn.finalText = offer.text;
          return offer.text;
        }
        turn.consent = offer.text;
        turn.consentAction = offer.action;
        turn.consentApp = "Gmail";
        turn.abort.abort();
        throw new Error("needs consent");
      }
      const plan = cleanupPlan(scan, kinds, scope === "preview" && cleanup.compactPreviewConsent);
      turn.actions.push(`Gmail inbox: read ${scan.scanned} emails${scan.stopped ? ` (stopped early: ${scan.stopped})` : ""}`);
      if (!plan.bulk) {
        turn.finalText = plan.text;
        return plan.text;
      }
      return askBulk(turn, "Gmail", plan.text, plan.bulk);
    },
  });
}
