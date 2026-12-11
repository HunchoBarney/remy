export const REMY_VIEWS_CAPABILITY = "remy.views.v1";
export const REMY_SHOW_VIEW = "remy_show_view";
export const REMY_VIEW_FALLBACK = "Press ⌃⌥Space on your Mac to open Remy, then choose the view there.";

export type RemyView = "home" | "settings" | "chat" | "activity";

export const remyViewTitle = (view: RemyView) => view[0].toUpperCase() + view.slice(1);

function normalized(text: string): string {
  return text.toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ").trim();
}

export function remyViewRequest(text: string): { view: RemyView; explicitRemy: boolean } | undefined {
  const said = normalized(text).replace(/[.!?]+$/, "").replace(/^(?:hey remy\b[, ]*|remy, *)/, "");
  const command = /^(?:(?:please|(?:can|could|would|will) you)[, ]+)*(open(?: up)?|show(?: me)?|bring up|go to|take me to|switch to) (.+?)(?: on (?:this|my|the) (?:mac(?:book)?(?: (?:air|pro))?|imac|laptop))?(?:,? please)?$/.exec(said);
  if (!command) return;
  const [, verb, target] = command;
  const prefixed = /^(?:the )?(?:(?:my |your )?remy(?:'s)?(?: (home|settings|chat|activity))?|(?:my|your) (home|settings|chat|activity))(?: (?:view|tab|window|page))?$/.exec(target);
  if (prefixed) return { view: (prefixed[1] ?? prefixed[2] ?? "home") as RemyView, explicitRemy: prefixed[2] === undefined };
  const suffixed = /^(?:the )?(home|settings|chat|activity)(?: (?:view|tab|window|page))? (?:in|of|for) remy$/.exec(target);
  if (suffixed) return { view: suffixed[1] as RemyView, explicitRemy: true };
  const shown = /^(?:the )?(home|settings|chat|activity)(?: (?:view|tab|window|page))?$/.exec(target);
  if (shown && /^show(?: me)?$/.test(verb)) return { view: shown[1] as RemyView, explicitRemy: false };
  const bare = /^(settings|chat|activity)$/.exec(target);
  if (bare && /^open(?: up)?$/.test(verb)) return { view: bare[1] as RemyView, explicitRemy: false };
}

export function isRemyViewAlias(app: unknown): boolean {
  return typeof app === "string" && /^(?:remy(?:\.app)?|remy(?:'s)? (?:home|settings|chat|activity)|(?:home|settings|chat|activity) (?:in|of|for) remy)$/.test(normalized(app));
}
