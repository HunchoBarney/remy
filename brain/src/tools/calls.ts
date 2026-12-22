import { tool, type Tool } from "@openai/agents";
import type { Turn } from "../agent.ts";
import { shown } from "../phone/numbers.ts";
import type { Errand } from "../phone/line.ts";
import type { Call } from "../phone/store.ts";

/** What the home's phone line does for a run. Each answers with what happened or why not, in a sentence. */
export interface Calls {
  propose(errand: Errand): Promise<{ call: Call } | { refused: string }>;
  callHim(brief: string, at?: number): Promise<{ refused?: string }>;
  /** Stops the call this request placed. */
  stop(): Promise<void>;
}

export const CALLS_GUIDE = "Phone calls: call_for_him has Remy phone a business or a person for him. Find the number yourself with web_search (the business's own site or listing, for the branch near him) and check it's open now, and ask him only when you can't tell which place he means. "
  + "He sees the number and the purpose before it dials. One call per request: never a list of places, selling, surveys, chasing money, or anything medical, legal, financial, housing or job-related that he should decide himself. Remy can't pay, book or agree to anything he didn't ask for. "
  + "Tell him who you're calling, the number and what you'll ask, and that you'll report back; never say what they said until it has. For a person, he must first say they agreed to calls from his AI assistant. Never offer to call 911 or any emergency line: tell him to dial it.";

const VERB = "(?:call|phone|ring(?: up)?|dial)";
/** "Call the store", "can you call them", "find the number and call it", at the start of what he asks, not in passing. */
const COMMAND = new RegExp(`(?:^|[.!?;,:]\\s*|\\b(?:please|remy|and|then|just|ahead and|(?:can|could|will|would) you|(?:want|need|like) you to)\\s+)(?:${VERB}\\s+(?!me\\b|back\\b|it a\\b)(.+)|give\\s+(.+?)\\s+a\\s+(?:call|ring)\\b)`, "i");
const REFUSED = new RegExp(`\\b(?:(?:do|does|did|ca|wo|should|could|would|is|are|must|need)n['’]?t|do not|never|not|without|instead of|before|unless|if)\\b[^.!?;]{0,40}\\b(?:${VERB}|calling|phoning)\\b`, "i");
/** Something to write down rather than do, when it comes before the call. */
const NOTED = /\b(?:remind|reminder|to-?do|tasks?|calendar|schedule|draft|write|note|summari[sz]e)\b/i;
/** "Call them tomorrow", but not "call them and ask for a table tomorrow". */
const LATER = /^(?:(?!(?:and|to|about|for|ask|see)\b)\S+\s+){1,5}?(?:tomorrow|tonight|later|next\s|on\s+(?:mon|tues|wednes|thurs|fri|satur|sun)day|in\s+(?:an?|\d+)\s|at\s+\d|when\b|after\b|once\b)/i;
const POINTS = /^(?:this|that|these|the|them|him|her|it|a|an|any|my|our|one|nearest|closest|whoever|every|around)\b/i;
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];

/**
 * Whether his own words ask for this one call now, so it can go ahead once he has seen it. Anything else, such as a
 * mention, a "don't", a plan for later or words from a link or a quote, waits for his tap.
 */
export function asksForCall(request: string, who: string): boolean {
  const said = request.replace(/https?:\/\/\S+/g, " ").replace(/"[^"]*"|“[^”]*”/g, " ");
  const found = REFUSED.test(said) ? null : COMMAND.exec(said);
  if (!found || NOTED.test(said.slice(0, found.index)) || LATER.test((found[1] ?? found[2]).trim())) return false;
  const target = (found[1] ?? found[2]).trim();
  return POINTS.test(target) || wordsOf(who).some((word) => wordsOf(said).includes(word));
}

/** Whether everything Remy may tell them is in what he said. */
const hisWords = (share: string, request: string) => wordsOf(share).filter((word) => word.length > 3).every((word) => wordsOf(request).includes(word));
const ASKED_HIM = /\b(?:call|ring|phone)\s+me\b/i;
const field = (description: string) => ({ type: "string" as const, description });

export function callTools(calls: Calls, turn: Turn): Tool[] {
  return [
    tool({
      name: "call_for_him",
      description: "Phone one US business or person for him and report back what they said. Remy says at the start that it's an AI calling for him.",
      parameters: {
        type: "object",
        properties: {
          who: field("The business or person, as he'd recognise it, with the branch when there are several."),
          kind: { type: "string", enum: ["business", "person"] },
          number: field("Their phone number."),
          source_url: field("The page the number is on. Empty only when he gave it himself."),
          purpose: field("Finishes \"I'm calling to …\", said first on the call: \"ask if you have a DeWalt 20V charger in stock\"."),
          find_out: field("Everything to find out, in order, with details that help (model, size, date, budget)."),
          may_share: field("What Remy may tell them about him, only from what he said. Empty for just his name."),
        },
        required: ["who", "kind", "number", "source_url", "purpose", "find_out", "may_share"], additionalProperties: false,
      },
      strict: true,
      execute: async (args: any) => {
        const { kind, ...errand } = args as Record<string, string>;
        if (turn.canDispatch?.() === false) return "Stopped before calling.";
        const asked = asksForCall(turn.request, errand.who ?? "") && hisWords(errand.may_share ?? "", turn.request);
        const result = await calls.propose({ ...errand, kind: kind === "person" ? "contact" : "business", asked } as Errand);
        if ("refused" in result) return `Not calling: ${result.refused}`;
        const { call } = result;
        if (turn.canDispatch?.() === false) {
          await calls.stop();
          return "Stopped before calling.";
        }
        const line = `${call.who} at ${shown(call.number)}, to ${call.purpose}`;
        turn.actions.push(`call_for_him: ${call.state === "starting" ? "calling" : "waiting for his yes to call"} ${call.who}`);
        return call.state === "starting" ? `Calling ${line}. It rings in a few seconds, and he can stop it in the app. What they say comes to this thread when the call ends.`
          : `Not dialed yet: it needs his tap in the Remy app, where it shows ${line}.${call.consent === "needed" ? " He also has to confirm they agreed to calls from his AI assistant." : ""}${call.warning ? ` Tell him why: ${call.warning}` : ""}`;
      },
    }),
    ...(ASKED_HIM.test(turn.request) ? [tool({
      name: "call_him",
      description: "Phone him on his own number, now or at a time he named. Only when he asked to be called.",
      parameters: {
        type: "object",
        properties: { about: field("What Remy tells him when he picks up."), at: field("ISO 8601 with offset. Empty for now.") },
        required: ["about", "at"], additionalProperties: false,
      },
      strict: true,
      execute: async (args: any) => {
        const at = args.at ? Date.parse(args.at) : undefined;
        if (at !== undefined && !Number.isFinite(at)) return "Not set: give the time as ISO 8601 with its offset.";
        if (turn.canDispatch?.() === false) return "Stopped before calling.";
        const { refused } = await calls.callHim(String(args.about ?? ""), at);
        if (refused) return `Not calling him: ${refused}`;
        turn.actions.push(`call_him: ${at ? "set" : "done"}`);
        return at ? "Set. Remy will call him then." : "Calling him now.";
      },
    })] : []),
  ];
}
