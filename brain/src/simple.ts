import type OpenAI from "openai";

/**
 * The simple-ask lane: questions a small model answers in one short call from data the home already has,
 * without memory recall, tools or the full agent. Each lane is a strict classifier over the words of the
 * request plus the one context it needs; any doubt, in the classifier or in the model, hands off to the full agent.
 */
export type Lane = "weather";

/** The model answers with exactly this when the context doesn't settle the question. */
const HANDOFF = "HANDOFF";

/** Openings of a question about the weather, never a command or a statement. */
const QUESTION = /^(what|what's|whats|what is|how|how's|hows|how is|will|is|are|does|do|should|can|could|any|weather|forecast|temperature|chance)\b/;
/** Words a weather question can carry. */
const WEATHER = /\b(weather|forecast|temperature|degrees|rain(s|ing|y)?|umbrella|snow(s|ing|y)?|sunny|sunrise|sunset|cloudy|wind(y)?|hot|cold|warm|chilly|freezing|humid(ity)?|storm(s|y)?|jacket|coat|sweater|shorts)\b/;
/** Every word of a weather question must be one of these, so a name, a thing or a second request never takes the lane. */
const WORDS = new Set((
  "what what's whats is how how's hows will are does do should can could any it it's its it'll going gonna to be get gets getting "
  + "the a an i need bring wear take like look looking feel feels supposed outside out time chance very too much really still yet "
  + "right now currently today today's tonight tomorrow tomorrow's this next later morning afternoon evening night weekend week day rest of few hour hours "
  + "in at for on monday tuesday wednesday thursday friday saturday sunday "
  + "weather forecast temperature temp degrees rain rains raining rainy umbrella snow snows snowing snowy sunny sunrise sunset cloudy wind windy "
  + "hot hotter cold colder warm warmer cool chilly freezing humid humidity storm storms stormy high low jacket coat sweater shorts"
).split(" "));
/** Anything that needs the full agent: another intent, another place or thing, the past, or a link to the person's plans. */
const ELSEWHERE = [
  / and |\balso\b|\bthen\b|;|\?.+\?/,
  /\b(remind|remember|forget|text|message|tell|send|email|call|add|schedule|book|play|open|set|turn|note|search|google|look up|show)\b/,
  /\b(calendar|meeting|event|flight|trip|traffic|drive|commute|leave|run|game|match|news|score)\b/,
  /\b(mac|computer|cpu|battery|oven|water|pool|thermostat|room|house|fridge)\b/,
  /\b(was|were|yesterday|last)\b/,
  /\b(where|there|during|before|after|when|while|until)\b/,
  /\bin here\b/,
];
/** After in, at, for, near, of or on, only these keep a question about here and now. */
const NEARBY = /\b(in|at|for|near|of|on)\s+(?!(here|now|today|tonight|tomorrow|the (morning|afternoon|evening|weekend|week|day|rest of (the )?(day|week))|this (morning|afternoon|evening|week|weekend)|next (week|hour|few (hours|days))|(mon|tues|wednes|thurs|fri|satur|sun)day|morning|afternoon|evening|later|outside)\b)\w/;

/** The lane a request belongs to, or undefined for the full agent. */
export function simpleLane(text: string): Lane | undefined {
  const said = text.toLowerCase().replace(/\u2019/g, "'").replace(/\s+/g, " ").trim();
  if (!said || said.split(" ").length > 14) return undefined;
  if (!said.split(/[^a-z0-9']+/).filter(Boolean).every((word) => WORDS.has(word))) return undefined;
  if (!QUESTION.test(said) || !WEATHER.test(said) || NEARBY.test(said) || ELSEWHERE.some((rule) => rule.test(said))) return undefined;
  return "weather";
}

const INSTRUCTIONS: Record<Lane, string> = {
  weather: "You are Remy, a voice assistant. Answer the person's weather question from the forecast below in one short, natural spoken sentence, "
    + "the answer first, with no lists, markdown or links, in the forecast's units. "
    + "If the forecast doesn't answer exactly what they asked (another place, a time it doesn't cover, or something that isn't about this weather), reply with exactly " + HANDOFF + ".",
};

/** The lane's answer to the person's words, or undefined to hand off to the full agent. */
export async function simpleAnswer(client: OpenAI, model: string, effort: string, lane: Lane, context: string, text: string, signal?: AbortSignal, tier?: string): Promise<string | undefined> {
  const reply = await client.responses.create({
    model, reasoning: { effort: effort as "low" }, max_output_tokens: 200, store: false, ...(tier ? { service_tier: tier as "priority" } : {}),
    instructions: INSTRUCTIONS[lane], input: context + "\n\nThe person asked: " + text,
  }, { signal });
  const answer = String(reply.output_text ?? "").trim();
  return !answer || answer.includes(HANDOFF) ? undefined : answer;
}
