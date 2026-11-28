import { tool, type Tool } from "@openai/agents";
import type { Turn } from "../agent.ts";
import { type AppAction, ComposioError } from "../apps.ts";
import { askBulk } from "../bulk.ts";
import { cleanupPlan, DEFAULT_KINDS, type Kind, KINDS, type Scan, type unsubscribeTargets, unsubscribePlan } from "../cleanup.ts";
import { untrusted } from "../untrusted.ts";

export const INBOX_GUIDE = `Gmail cleanup: when the person asks to manage, clean up, declutter or sort out their Gmail or inbox, or to get rid of spam, junk, promotions or all those unread emails, call inbox_cleanup at once, without asking first: reading the inbox needs no yes. "Spam" there means clutter (promotions, newsletters, notifications); Gmail already keeps real spam in its Spam folder. It reads the whole inbox (senders, categories and dates only) in the background, and its plan is your whole reply. When they name only some kinds ("just the promotions", "the old ones too"), pass include. Their yes runs it through confirm_pending: it archives and marks read, and never deletes. "Undo" or "put them back" after a cleanup is inbox_cleanup with action undo. "Unsubscribe me from newsletters" is inbox_cleanup with action unsubscribe: it reads the inbox, checks how the biggest senders take an unsubscribe, and its plan is your whole reply.`;

/** A kept undo put to the person: his yes runs `action`, which names the receipt it takes back. */
export type UndoOffer = string | { question: string; action: AppAction; app: string };

/** What the tool needs from the home: a scan of the inbox (undefined when Gmail isn't connected), and the last cleanup undone. */
export interface Cleanup {
  scan(progress: (step: string) => void, signal: AbortSignal): Promise<Scan | undefined>;
  /** The newest bulk change to take back, in `app` (a toolkit slug) when given, else the last inbox cleanup: the question his yes answers, or why there's nothing. */
  undo(app?: string): Promise<UndoOffer>;
  /** The biggest newsletter senders and how each takes an unsubscribe; absent where the home can't send one. */
  targets?(scan: Scan): ReturnType<typeof unsubscribeTargets>;
}

/** inbox_cleanup: plan a cleanup of the whole Gmail inbox, which the person's yes runs, or undo the last one. */
export function inboxTool(cleanup: Cleanup, turn: Turn): Tool {
  const step = (text: string) => turn.node.status({ state: "acting", device: "cloud", app: "Gmail", step: text });
  return tool({
    name: "inbox_cleanup",
    description: "Clean up the person's Gmail inbox. unsubscribe: read the inbox and ask once to unsubscribe from the biggest newsletter senders that offer it. plan: read the whole inbox by sender, category and date, and ask to archive and mark read the clutter (promotions, social, updates older than a month, forums), leaving mail from people, starred, important and Primary alone. undo: put the last cleanup's emails back.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["plan", "undo", "unsubscribe"] },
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
      step("Reading your inbox");
      let scan: Scan | undefined;
      try {
        scan = await cleanup.scan(step, turn.abort.signal);
      } catch (error) {
        if (turn.abort.signal.aborted) throw error;
        console.error(JSON.stringify({ event: "inbox_scan_failed", error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error" }));
        return `Failed: ${untrusted("Gmail", error instanceof Error ? error.message : String(error))}`;
      }
      if (!scan) return "Gmail isn't connected. Connect it with the apps tool first.";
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
      const plan = cleanupPlan(scan, kinds);
      turn.actions.push(`Gmail inbox: read ${scan.scanned} emails${scan.stopped ? ` (stopped early: ${scan.stopped})` : ""}`);
      if (!plan.bulk) {
        turn.finalText = plan.text;
        return plan.text;
      }
      return askBulk(turn, "Gmail", plan.text, plan.bulk);
    },
  });
}
