const SIGN_IN_PREFIX = "https://auth.openai.com/";
const SIGN_IN_HINTS = ["id_token_hint", "login_hint"];

/**
 * The sign-in URL Swift may open: `https://auth.openai.com/...` with no userinfo, no port and no
 * identity or token hint. `undefined` while T3 has none yet; `null` for one that must not be relayed.
 */
export const signInLink = (state: { authorizationUrl: string | null; interaction?: unknown }): string | null | undefined => {
  const interaction = state.interaction as { type?: string; url?: string } | null | undefined;
  const candidate = state.authorizationUrl ?? (interaction?.type === "browser" ? interaction.url : undefined);
  if (!candidate) return undefined;
  if (!candidate.startsWith(SIGN_IN_PREFIX)) return null;
  try {
    const url = new URL(candidate);
    if (url.origin !== "https://auth.openai.com" || url.username || url.password || url.port) return null;
    const keys = [...url.searchParams.keys()].map((key) => key.toLowerCase());
    return SIGN_IN_HINTS.some((hint) => keys.includes(hint)) ? null : candidate;
  } catch {
    return null;
  }
};
