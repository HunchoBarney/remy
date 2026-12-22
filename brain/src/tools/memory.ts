import { tool, type Tool } from "@openai/agents";
import { FINAL, object, type Turn } from "../agent.ts";
import type { Ask } from "../core/agents.ts";
import { FACT_KINDS, type Fact, type FactKind, type Memory, SECRETS } from "../memory.ts";
import { untrusted } from "../untrusted.ts";
import { typeToForget } from "../app-voice.ts";
import { passportInput } from "../mail-research.ts";

export const MEMORY_GUIDE = `Memory: you remember facts across conversations; the ones that matter for this request come with it, each with its id. When the person tells you something worth keeping about themselves (a preference, a person, a place such as home or work, a routine) or says "remember", call remember with one short fact in the third person ("His sister is Priya."). If it updates a fact you already have, pass that fact's id in replaces. "Forget that" or "forget X" is forget with the ids of the facts it means; "forget everything about X" is forget with about: X, which also drops what you learned about X from conversations. Forget asks the person first; when they say "yes, forget it", call forget again and what they confirmed is forgotten. "What do you remember about me" is recall, then say the facts in a sentence or two. Before you ask him anything about himself (his home airport, car, a preference), look in the facts that came with the request and recall; ask only when you don't have it, ask once, and remember his answer. Passport country is opt-in: ask for the country only when needed and have him say “Remember my passport country is [country]” if he wants it saved. Never ask for or remember a passport number, password, code or card number.`;

const kinds = (fact: Fact) => `#${fact.id} ${fact.kind}: ${fact.text}`;

/** The person asked Remy to keep something, which still saves while learning is off. */
const ASKED = /\b(remember|memori[sz]e|don['’]?t forget|do not forget|make a note|note (?:that|this|it|down)|keep (?:(?:that|this|it) )?in mind|save (?:that|this|it))\b/i;

/** The person's own words ask to forget something. */
const FORGET = /\b(?<!(?:n['’]?t|\bnot|\bnever)\s+)(?:forget|unlearn)\b|\b(?:erase|wipe|delete|remove|clear|drop)\b(?:\s+\S+){0,4}?\s+(?:memor(?:y|ies)|facts?|(?:what|everything|all) you (?:know|remember|learned))\b/i;
/** The person's own words confirm forgetting everything, as the question asked them to. */
const FORGET_ALL_YES = /^\W*(?:yes|yeah|yep|ok(?:ay)?|sure|confirm(?:ed)?)\b[\s,.!-]*(?:please\s+)?(?:forget|erase|wipe|delete)\s+(?:it\s+all|everything|all\s+of\s+it)(?:\s+(?:now|please))?[\s.!]*$/i;
/** The person's own words confirm forgetting what Remy just asked about. */
const FORGET_YES = /^\W*(?:yes|yeah|yep|ok(?:ay)?|sure|confirm(?:ed)?)\b[\s,.!-]*(?:please\s+)?(?:forget|erase|delete)\s+(?:it|that|them|those)(?:\s+(?:now|please))?[\s.!]*$/i;
/** What Remy asks before forgetting a fact or a topic. */
export const forgetQuestion = (what: string) => `Forget ${what}? Say "yes, forget it" to go ahead.`;
/** What Remy asks before forgetting everything. */
export const FORGET_ALL_QUESTION = "That erases everything I remember about you and our conversation, for good. Say \"yes, forget everything\" to go ahead.";

/** An action that waits for his yes: `{ids}`, the facts he saw. */
export const REMY_FORGET = "REMY_FORGET";

/** Forgetting for an agent, whose yes comes from Needs you instead of his next words. */
export function forgetTool(memory: Memory, ask: (ask: Ask) => never): Tool {
  return tool({
    name: "forget",
    description: "Forget facts, by their ids from recall, when he asked for that. He sees each one and says yes first.",
    parameters: object({ ids: { type: "array", items: { type: "integer" }, minItems: 1 } }, ["ids"]),
    strict: false,
    execute: async (args: any) => {
      const ids = new Set((Array.isArray(args.ids) ? args.ids : []).map(Number));
      const facts = (await memory.recall("", Number.MAX_SAFE_INTEGER)).filter((fact) => ids.has(fact.id));
      if (!facts.length) return "Nothing matched. Call recall to find the fact first.";
      return ask({ title: facts.length === 1 ? "Forget this?" : `Forget these ${facts.length} things?`, yes: "Forget", details: facts.map((fact) => ({ label: "Fact", value: fact.text })), action: { tool: REMY_FORGET, arguments: { ids: facts.map((fact) => fact.id) } } });
    },
  });
}

/** remember, forget and recall over the home's memory. */
export function memoryTools(memory: Memory, turn: Turn): Tool[] {
  return [
    tool({
      name: "remember",
      description: "Save one fact about the person for future conversations.",
      parameters: {
        type: "object",
        properties: {
          fact: { type: "string", description: "One short fact in the third person, such as \"His sister is Priya.\"" },
          kind: { type: "string", enum: [...FACT_KINDS] },
          replaces: { type: "array", items: { type: "integer" }, description: "Ids of facts this one updates." },
          final: FINAL,
        },
        required: ["fact", "kind"],
        additionalProperties: false,
      } as any,
      strict: false,
      execute: async (args: any) => {
        if (SECRETS.test(args.fact)) return "Not saved: Remy doesn't remember secrets.";
        if (turn.passportPrivate || passportInput(turn.request) || passportInput(String(args.fact))) return "Not saved: ask the person to explicitly say “Remember my passport country is [country].” Never save the number.";
        if (turn.private) return "Not saved: nothing is remembered from a request that read his iPhone.";
        if (turn.location && turn.location.source !== "set") return "Not saved: inferred device locality is only used for the current request.";
        if (turn.learning === false && !ASKED.test(turn.request)) return "Not saved: the person turned memory learning off, so save only what they ask you to remember.";
        const kind: FactKind = FACT_KINDS.includes(args.kind) ? args.kind : "note";
        if (turn.canDispatch?.() === false) return "Stopped before saving that.";
        const fact = await memory.remember(String(args.fact), kind, Array.isArray(args.replaces) ? args.replaces.map(Number) : []);
        turn.remembered.push(fact.id);
        turn.actions.push(`remembered ${kinds(fact)}`);
        if (args.final === true) turn.finalText = "Got it, I'll remember that.";
        return `Saved ${kinds(fact)}`;
      },
    }),
    tool({
      name: "forget",
      description: "Forget facts by id, what you know about a topic, or everything (every fact and the conversation so far) when the person asks to forget everything. Nothing is forgotten until the person confirms (\"yes, forget it\", or \"yes, forget everything\" for everything); the first call asks them.",
      parameters: {
        type: "object",
        properties: {
          ids: { type: "array", items: { type: "integer" } },
          about: { type: "string", description: "A topic to forget everything about, such as \"Project Titan\" or \"my ex\"." },
          all: { type: "boolean", description: "true only when they ask you to forget everything." },
          final: FINAL,
        },
        additionalProperties: false,
      } as any,
      strict: false,
      execute: async (args: any) => {
        const all = args.all === true;
        const request = turn.request ?? "";
        const asking = (question: string) => turn.tapOnly ? question.replace('Say "yes', 'In Chat, type "yes') : question;
        const confirmed = all ? turn.forgetAllAsked && FORGET_ALL_YES.test(request) : turn.forgetAsked !== undefined && FORGET_YES.test(request);
        if (!confirmed && !FORGET.test(request)) return "Not forgotten: the person didn't ask you to forget anything. Forget only when their own words ask you to.";
        if (all && !confirmed) {
          turn.asksForgetAll = true;
          turn.finalText = asking(FORGET_ALL_QUESTION);
          return `Nothing is forgotten yet: the person must confirm first. Ask exactly: ${turn.finalText}`;
        }
        if (confirmed && !all && turn.forgetAsked?.contested) {
          turn.finalText = "You asked me to forget two things, so I didn't guess which one that yes was for. Tell me again what to forget.";
          return `Nothing is forgotten. Say exactly: ${turn.finalText}`;
        }
        if (confirmed && turn.tapOnly) {
          if (all) turn.asksForgetAll = true;
          else turn.asksForget = turn.forgetAsked;
          turn.finalText = typeToForget(all);
          return `Nothing is forgotten. Say exactly: ${turn.finalText}`;
        }
        if (!confirmed) {
          const ids: number[] = Array.isArray(args.ids) ? args.ids.map(Number) : [];
          const topic = typeof args.about === "string" && args.about.trim() ? args.about.trim() : undefined;
          const facts = ids.length ? (await memory.recall("", Number.MAX_SAFE_INTEGER)).filter((fact) => ids.includes(fact.id)) : [];
          if (!facts.length && !topic) return "Nothing matched. Call recall to find the fact first.";
          const target = { ids: facts.map((fact) => fact.id), ...(topic ? { about: topic } : {}) };
          const before = turn.forgetAsked && { ids: turn.forgetAsked.ids, ...(turn.forgetAsked.about ? { about: turn.forgetAsked.about } : {}) };
          turn.asksForget = { ...target, ...(before && JSON.stringify(before) !== JSON.stringify(target) ? { contested: true as const } : {}) };
          turn.finalText = asking(forgetQuestion([...facts.map((fact) => `“${fact.text}”`), ...(topic ? [`everything I know about ${topic}`] : [])].join(" and ")));
          return `Nothing is forgotten yet: the person must confirm first, and they've been asked to confirm forgetting ${untrusted("memory", [...facts.map(kinds), ...(topic ? [`what's about ${topic}`] : [])].join("; "))}`;
        }
        const target = all ? undefined : turn.forgetAsked;
        if (turn.canDispatch?.() === false) return "Stopped before forgetting that.";
        const gone = await memory.forget(target ? target.ids : "all");
        if (all) turn.forgotAll = true;
        if (all && !gone.length) {
          if (args.final === true) turn.finalText = "Done, I've forgotten everything.";
          return "There were no facts; the conversation history is cleared.";
        }
        const about = target?.about && turn.canDispatch?.() !== false ? await memory.forgetAbout(target.about) : [];
        if (target?.about && about.length) {
          turn.forgotten.push(target.about, ...about);
          turn.actions.push(`forgot what was about ${target.about}`);
        }
        if (!gone.length && !about.length) return "Nothing matched. Call recall to find the fact first.";
        turn.forgotten.push(...gone.map((fact) => fact.text));
        if (gone.length) turn.actions.push(`forgot ${gone.map(kinds).join("; ")}`);
        if (args.final === true) turn.finalText = args.all === true ? "Done, I've forgotten everything." : "Okay, I've forgotten that.";
        return `Forgot ${untrusted("memory", [...gone.map(kinds), ...about].join("; "))}`;
      },
    }),
    tool({
      name: "recall",
      description: "Look up what you remember: facts about a topic, or everything when the topic is empty.",
      parameters: {
        type: "object",
        properties: { about: { type: "string", description: "Leave empty for everything." } },
        additionalProperties: false,
      } as any,
      strict: false,
      execute: async (args: any) => {
        const facts = await memory.recall(String(args?.about ?? ""), 50);
        return facts.length ? untrusted("memory", facts.map(kinds).join("\n")) : "You don't remember anything about the person yet.";
      },
    }),
  ];
}
