const APP_VERB = /(?<![\p{L}\p{N}])(open\s+up|reopen|open|launch|bring\s+up|pull\s+up|switch\s+to|go\s+back\s+to|go\s+to|minimi[sz]e|hide|close|quit)$/iu;
const NEGATED_ASIDE = /\b(?:no|not|never|without|avoid|\p{L}+n['’]?t)\b[^.!?;]*$/iu;

export function joinAppRequest(text: string, aside: string): { text: string; aside: string } {
  if (typeof text !== "string") return { text, aside };
  if (!/^[\p{L}\p{N}][\p{L}\p{N}.'’-]*(?:\s+[\p{L}\p{N}][\p{L}\p{N}.'’-]*)?$/u.test(text.trim())) return { text, aside };
  const tail = aside.trimEnd().replace(/[^\p{L}\p{N}]+$/u, "");
  const verb = APP_VERB.exec(tail);
  if (!verb) return { text, aside };
  const before = tail.slice(0, verb.index).trimEnd();
  if (NEGATED_ASIDE.test(before)) return { text, aside };
  return { text: `${verb[1].replace(/\s+/g, " ")} ${text.trim()}`, aside: before };
}

export function windowNote(text: string): string | undefined {
  const verb = /^\s*(minimi[sz]e|hide|close)\s+(?:the\s+)?(?!(?:it|this|that|screen|my screen)\b)\S/i.exec(text)?.[1].toLowerCase();
  if (!verb) return;
  const action = verb === "hide" ? "hide_app" : verb === "close" ? "close" : "minimize";
  return `Use window with action "${action}" and the named app. Match its name to the open apps (Cappy or Cappie is Capy). Never open, launch, or switch to the app for this request.`;
}

export function typingText(text: string): string | undefined {
  return /^\s*type(?:\s+this(?:\s*:\s*|\s+)|\s*:\s*|\s+)\s*(\S[\s\S]*)$/i.exec(text)?.[1].trimEnd();
}

export function typingNote(text: string): string | undefined {
  if (typingText(text) === undefined) return;
  return 'Type the person’s literal text, excluding the "type" or "type this:" instruction. Never submit it, send a message, open another app or window, or change fields if the target is unclear. Inspect the front window with list_windows and get_window_state. Use type_text with the exact element_token of its focused writable field, or the unique obvious compose field there (for example in Messages, Slack or Gmail). Do not type line breaks (replace them with spaces), send Return, use coordinate typing or guess a window. Say where it typed, or ask "Which field should I type in?" if there is no clear field. No approval is needed.';
}
