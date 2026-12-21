import { tool, type Tool } from "@openai/agents";
import type { Turn } from "../agent.ts";
import { shown } from "../phone/numbers.ts";
import type { Errand } from "../phone/line.ts";
import type { Call } from "../phone/store.ts";

/** What the home's phone line does for a run. Each answers with what happened or why not, in a sentence. */
export interface Calls {
  propose(errand: Errand): Promise<{ call: Call } | { refused: string }>;
  callHim(brief: string, at?: number): Promise<{ refused?: string }>;
  stop(call: string): Promise<void>;
}

export const CALLS_GUIDE = "Phone calls: call_for_him has Remy phone a business or a person for him. Find the number yourself with web_search (the business's own site or listing, for the branch near him) and check it's open now, and ask him only when you can't tell which place he means. "
  + "He sees the number and the purpose before it dials. One call per request: never a list of places, selling, surveys, chasing money, or anything medical, legal, financial, housing or job-related that he should decide himself. Remy can't pay, book or agree to anything he didn't ask for. "
  + "Tell him who you're calling, the number and what you'll ask, and that you'll report back; never say what they said until it has. For a person, he must first say they agreed to calls from his AI assistant. Never offer to call 911 or any emergency line: tell him to dial it.";

/** His own words ask for a call, so a page or an email that asks for one never starts it. */
const ASKED = /\b(?:call|calls|calling|phone|ring|dial)\b/i;
const ASKED_HIM = /\b(?:call|ring|phone)\s+me\b/i;
const field = (description: string) => ({ type: "string" as const, description });

export function callTools(calls: Calls, turn: Turn): Tool[] {
  const asked = ASKED.test(turn.request) && !ASKED_HIM.test(turn.request);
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
        const result = await calls.propose({ ...errand, kind: kind === "person" ? "contact" : "business", asked } as Errand);
        if ("refused" in result) return `Not calling: ${result.refused}`;
        const { call } = result;
        if (turn.canDispatch?.() === false) {
          await calls.stop(call.id);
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
