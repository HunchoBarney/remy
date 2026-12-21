/**
 * Voice in the app window without Mac control (docs/node-protocol.md, "Talking in the app"). An app-only Mac offers the
 * capability, and only then may its requests be spoken. A spoken request gets what typed Chat gets and no device tools,
 * and it can never approve anything: a yes to a card is a tap.
 */
export const APP_VOICE_CAPABILITY = "app-only.voice.v1";

/** Said instead of approving, when he says yes to a card. The card stays. */
export const TAP_TO_APPROVE = "That one needs a tap. Approve it on the card in Remy.";

/** Said instead of forgetting: a forget has no card, so its yes is typed. */
export const typeToForget = (all: boolean) => `I won't forget anything from a spoken yes. Type “yes, forget ${all ? "everything" : "it"}” in Chat to go ahead.`;

export const VOICE_NOTE = "He said this out loud and your reply is read to him, so answer in one to three short spoken sentences, the answer first. "
  + "No lists, markdown, links or ids. If there's more, say the part that matters and offer the rest. "
  + "Words can be misheard: if a name, number or time looks wrong for what he means, check it before changing anything. "
  + "He approves a waiting action by tapping its card, never by voice, so don't ask him to say yes to one.";

const TRUST_FIELDS = ["voice_confirmation", "clarification", "quiet", "aside", "apps", "looking_at", "place", "time_zone"] as const;

/** A spoken request on an app-only socket, without the fields that carry a hands-free Mac's trust or context. */
export function appVoiceRequest<T extends object>(message: T): T {
  const plain = { ...message } as Record<string, unknown>;
  for (const field of TRUST_FIELDS) delete plain[field];
  return plain as T;
}

export interface SpokenLine { who: "you" | "remy"; text: string }
const LINES = 12;
const CHARS = 2000;

/** What he and Remy's voice said to each other without a request, checked before it joins the chat. It must start with him. */
export function spokenLines(value: unknown): SpokenLine[] | undefined {
  if (!Array.isArray(value) || value.length < 2 || value.length > LINES) return;
  const lines: SpokenLine[] = [];
  for (const entry of value) {
    const { who, text } = (entry ?? {}) as { who?: unknown; text?: unknown };
    if ((who !== "you" && who !== "remy") || typeof text !== "string") return;
    const said = text.replace(/\s+/g, " ").trim();
    if (!said || said.length > CHARS) return;
    lines.push({ who, text: said });
  }
  return lines[0].who === "you" ? lines : undefined;
}
