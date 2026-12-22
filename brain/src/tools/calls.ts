import { tool, type Tool } from "@openai/agents";
import type { Turn } from "../agent.ts";
import { KIND, namesCall, onlyKind, shown, wordsOf } from "../phone/numbers.ts";
import type { Errand } from "../phone/line.ts";
import type { Call, CallStop, Left, Stopped } from "../phone/store.ts";

/** What the home's phone line does for a run. Each answers with what happened or why not, in a sentence. */
export interface Calls {
  propose(errand: Errand): Promise<{ call: Call } | { refused: string }>;
  callHim(brief: string, at?: number): Promise<{ refused?: string }>;
  /** Stops the call this request placed. */
  stop(): Promise<void>;
  /** Stops the calls the last thing he wrote tells Remy to stop. Only there when that is all it says. */
  stopAsked?(): Promise<{ stopped: Stopped[] } & Left>;
}

export const CALLS_GUIDE = "Phone calls: call_for_him has Remy phone a business or a person for him. Find the number yourself with web_search (the business's own site or listing, for the branch near him) and check it's open now, and ask him only when you can't tell which place he means. "
  + "He sees the number and the purpose before it dials. One call per request: never a list of places, selling, raising money, politics, surveys, chasing money, a patient's or hotel guest's room, or anything medical, legal, financial, housing or job-related that he should decide himself. Remy can't pay, book or agree to anything he didn't ask for. "
  + "Tell him who you're calling, the number and what you'll ask, and that you'll report back; never say what they said until it has. For a person, he must first say they agreed to calls from his AI assistant. Never offer to call 911 or any emergency line: tell him to dial it.";

const VERB = "(?:call|phone|ring(?: up)?|dial)";
/** "Call the store", "can you call them", "find the number and call it", at the start of what he asks, not in passing. */
const COMMAND = new RegExp(`(?:^|[.!?;,:]\\s*|\\b(?:please|remy|and|then|just|ahead and|(?:can|could|will|would) you|(?:want|need|like) you to)\\s+)(?:${VERB}\\s+(?!me\\b|back\\b|it a\\b)(.+)|give\\s+(.+?)\\s+a\\s+(?:call|ring)\\b)`, "i");
const REFUSED = new RegExp(`\\b(?:(?:do|does|did|ca|wo|should|could|would|is|are|must|need)n['’]?t|do not|never|not|without|instead of|before|unless|if)\\b[^.!?;]{0,40}\\b(?:${VERB}|calling|phoning)\\b`, "i");
/** Something to write down rather than do, when it comes before the call. */
const NOTED = /\b(?:remind|reminder|to-?do|tasks?|calendar|schedule|draft|write|note|summari[sz]e)\b/i;
/** "Call them tomorrow", but not "call them and ask for a table tomorrow". */
const LATER = /^(?:(?!(?:and|to|about|for|ask|see)\b)\S+\s+){1,5}?(?:tomorrow|tonight|later|next\s|on\s+(?:mon|tues|wednes|thurs|fri|satur|sun)day|in\s+(?:an?|\d+)\s|at\s+\d|when\b|after\b|once\b)/i;
/** Where the name of who to call ends: "the bakery on Main | and ask for a table". */
const TARGET_END = /[.!?;:,]|\band\s+(?:ask|see|find|check|tell|book|get|order|make|reserve|say|have|let|request|confirm|cancel|change|move|report)\b|\b(?:to|about|for|ask|see|if|whether|then|so|because|please|now)\b/i;
/** Words that point at a place without saying which. */
const PLAIN = new Set("this that these those the them him her it a an any my our your one near nearest closest here there by around me up on in at of from place places store shop restaurant business company office number again back street st avenue ave road rd inc llc and".split(" "));

/** What he wrote himself, without links and quotes. */
const own = (request: string) => request.replace(/https?:\/\/\S+/g, " ").replace(/"[^"]*"|“[^”]*”/g, " ");

const names = (value: string) => wordsOf(value).filter((word) => !PLAIN.has(word));
/** Words that alone don't say who, but tell two names apart: "Mom" and "Mom's office". */
const APART = new Set(["street", "avenue", "road", "office"]);
/** What he calls who he asks Remy to call now; undefined when he doesn't. */
function target(request: string): string | undefined {
  const said = own(request);
  const found = REFUSED.test(said) ? null : COMMAND.exec(said);
  if (!found || NOTED.test(said.slice(0, found.index)) || LATER.test((found[1] ?? found[2]).trim())) return;
  return (found[1] ?? found[2]).trim().split(TARGET_END)[0];
}
/** The words of it that say who, none when they only point. */
const callee = (request: string): string[] | undefined => { const said = target(request); return said === undefined ? undefined : names(said); };

/**
 * Whether his own words ask for this one call now, so it can go ahead once he has seen it. Anything else, such as a
 * mention, a "don't", a plan for later, words from a link or a quote, or another name than `who`, waits for his tap.
 */
export function asksForCall(request: string, who: string): boolean {
  const named = callee(request);
  if (!named) return false;
  // Both ways, so half a name doesn't fit another place. What follows a comma in `who` is only the branch.
  return !named.length || (named.every((word) => wordsOf(who).includes(word)) && names(who.split(",")[0]).every((word) => wordsOf(own(request)).includes(word)));
}

/** Whether everything Remy may tell them is in what he said. */
const GLUE = new Set("a an the is of and for to in on at it he him his that name".split(" "));
const hisWords = (share: string, request: string) => wordsOf(share).every((word) => GLUE.has(word) || wordsOf(request).includes(word));
/** Whether what Remy will say and ask holds a number or something private that he didn't mention. */
const PRIVATE = /\b(?:pin|passwords?|passcodes?|codes?|ssn|social security|cards?|accounts?|address|birthday|birth|born|diagnos\w*|medical|insurance|salary)\b|\d+/gi;
const saysMore = (words: string, request: string) => (words.match(PRIVATE) ?? []).some((found) => !(request.match(PRIVATE) ?? []).some((said) => said.toLowerCase() === found.toLowerCase()));

const CALL_ME = String.raw`(?:(?:call|ring|phone)(?:ing)?\s+me|giv(?:e|ing)\s+me\s+a\s+(?:call|ring))\b`;
/** "Call me at five", "when the game ends call me": what may come before it, and what may follow. */
const ASKED = new RegExp(String.raw`^\s*(?:(?:please|remy|hey|ok(?:ay)?|just|also|(?:can|could|will|would) you|i(?:['’]d| would)? (?:want|need|like) you to|(?:make sure|remember|don['’]?t forget) to)\s+)*(?:(?:at|in|on|tomorrow|tonight|when|once|after|before|later|as soon as|if|every)\b(?!.*\b(?:to|will|did|do|does|should|would|tell|ask)\b.*\b(?:call|ring|phone|give)).*?\b)?${CALL_ME}(?=\s*(?:$|(?:at|in|on|when|if|once|after|before|as|by|around|every|tomorrow|tonight|now|right|later|back|again|about|with|to|so|for|please|this|next|asap)\b))`, "i");
const NOT_ME = new RegExp(String.raw`(?:n['’]?t|\b(?:not|never|stop|without|no need))\b(?!\s+forget)[^.!?;]{0,40}\b${CALL_ME}`, "i");
/** Whether he asks Remy to call him. */
export function asksToBeCalled(request: string): boolean {
  const said = own(request);
  return !NOT_ME.test(said) && said.split(/[.!?;,]|\b(?:and|then)\b/i).some((part) => ASKED.test(part));
}

const WITH_RESULT = String.raw`${CALL_ME}(?:\s+back)?\s+with\s+(?:(?:the|their)\s+(?:results?|answers?)|what\s+they\s+(?:say|said))(?:\s+(?:please|instead))?\s*[.!]*\s*$`;
const ONLY_RESULT = new RegExp(String.raw`^\s*(?:(?:ok(?:ay)?|yes|actually|please|sure|fine|remy|(?:you|can you|do)|then)[,\s]+)*${WITH_RESULT}`, "i");
const THEN_RESULT = new RegExp(String.raw`\b(?:and|then)\s+(?:please\s+)?${WITH_RESULT}`, "i");
/** Whether he asks to be called with how a call goes, whenever it ends: not at a time of his, or only if something. */
export function asksForResult(request: string): boolean {
  const said = own(request), rest = said.replace(/\b(?:ask|see|check|find\s+out)\s+(?:them\s+)?(?:if|when)\b/gi, " ").replace(THEN_RESULT, "");
  return !NOT_ME.test(said) && (ONLY_RESULT.test(said) || (THEN_RESULT.test(said) && target(rest) !== undefined && !/\b(?:if|unless|when|once|after|before|until|tomorrow|tonight|later)\b/i.test(rest)));
}

/** What he called who Remy calls, if those words are his. */
export function calledAs(wrote: string[], said: string | undefined): string | undefined {
  const says = wordsOf(said ?? "").some((word) => !PLAIN.has(word) || KIND.has(word));
  return says && wrote.some((text) => ` ${wordsOf(own(text)).join(" ")} `.includes(` ${wordsOf(said!).join(" ")} `)) ? said : undefined;
}
/** Whether `request`, still being worked on, asks for a call that `stop` covers. */
export function leadsToCall(request: string, { who, mine, later }: CallStop): boolean {
  if ((mine || later) && asksToBeCalled(request)) return true;
  const named = mine ? undefined : callee(request);
  if (!named) return false;
  // "Dana's shop" isn't Dana.
  const owner = who && /([\p{L}\p{N}]+)['’]s\s+(?:store|shop|place|business|company|restaurant|office)\b/iu.exec(who)?.[1];
  if (owner && !new RegExp(`\\b${owner}['’]s\\b`, "i").test(target(request)!)) return false;
  if (who !== undefined && onlyKind(who)) return namesCall(target(request)!, who);
  return who === undefined || (named.length > 0 && namesCall(who, named.join(" ")) && wordsOf(who).every((word) => (PLAIN.has(word) && !APART.has(word)) || wordsOf(target(request)!).includes(word)));
}

const field = (description: string) => ({ type: "string" as const, description });

export function callTools(calls: Calls, turn: Turn): Tool[] {
  return [
    tool({
      name: "call_for_him",
      description: "Phone one US business or person for him and report back what they said. Remy says at the start that it's an AI calling for him.",
      parameters: {
        type: "object",
        properties: {
          who: field("The business or person, as he'd recognise it, with a comma and the branch when there are several."),
          he_said: field("The words he used for them, copied from what he wrote: \"mom\", \"the hardware store\". Empty if he didn't name them."),
          kind: { type: "string", enum: ["business", "person"] },
          number: field("Their phone number."),
          source_url: field("The page the number is on. Empty only when he gave it himself."),
          purpose: field("Finishes \"I'm calling to …\", said first on the call: \"ask if you have a DeWalt 20V charger in stock\"."),
          find_out: field("Everything to find out, in order, with details that help (model, size, date, budget)."),
          may_share: field("What Remy may tell them about him, only from what he said. Empty for just his name."),
        },
        required: ["who", "he_said", "kind", "number", "source_url", "purpose", "find_out", "may_share"], additionalProperties: false,
      },
      strict: true,
      execute: async (args: any) => {
        const { kind, he_said, ...errand } = args as Record<string, string>;
        if (turn.canDispatch?.() === false) return "Stopped before calling.";
        const asked = !turn.tapOnly && asksForCall(turn.request, errand.who ?? "") && hisWords(errand.may_share ?? "", turn.request) && !saysMore(`${errand.purpose} ${errand.find_out}`, turn.request);
        const result = await calls.propose({ ...errand, called: he_said, kind: kind === "person" ? "contact" : "business", asked } as Errand);
        if ("refused" in result) return `Not calling: ${result.refused}`;
        const { call } = result;
        if (turn.canDispatch?.() === false) {
          await calls.stop();
          return "Stopped before calling.";
        }
        if (call.state === "cancelled") return "Not calling: he stopped it before it dialed.";
        const line = `${call.who} at ${shown(call.number)}, to ${call.purpose}`;
        turn.actions.push(`${call.state === "starting" ? "Calling" : "Waiting for your yes to call"} ${call.who}`);
        return call.state === "starting" ? `Calling ${line}. It rings in a few seconds, and he can stop it in the app. If he writes before then, it waits for his tap. What they say comes to this thread when the call ends.`
          : `Not dialed yet: it needs his tap in the Remy app, where it shows ${line}.${call.consent === "needed" ? " He also has to confirm they agreed to calls from his AI assistant." : ""}${call.warning ? ` Tell him why: ${call.warning}` : ""}`;
      },
    }),
    ...(asksToBeCalled(turn.request) ? [tool({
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
        turn.actions.push(at ? "Set a time to call you" : "Calling you");
        return at ? "Set. Remy will call him then." : "Calling him now.";
      },
    })] : []),
    ...(calls.stopAsked ? [tool({
      name: "stop_calls",
      description: "Hang up or drop the phone calls he just told Remy to stop.",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      strict: true,
      execute: async () => {
        const { stopped, never, going, yet } = await calls.stopAsked!();
        const list = (unsure: boolean) => stopped.filter((one) => (one.unsure === true) === unsure).map(({ who, at }) => (at ? `the call to him at ${new Date(at).toISOString()}` : `the call to ${who === "you" ? "him" : who}`)).join(", ");
        return [list(false) && `Stopped: ${list(false)}.`, list(true) && `Not confirmed yet: ${list(true)}. It may go on for up to a minute while Remy keeps trying, so tell him he can hang up himself.`].filter(Boolean).join(" ")
          || [never && "Remy won't make that call.", going && `The call to ${going} is still on. Ask if that's the one he means: he can press Cancel or Hang up on it.`, yet && `Remy may still make a call for this: "${yet}". Ask if that's the one he means: he can press Stop on it.`].filter(Boolean).join(" ") || "There was no call to stop.";
      },
    })] : []),
  ];
}
