/**
 * Exact tracks. Spotify's Developer Policy keeps voice assistants off its Web
 * API, so the model finds the song's open.spotify.com page with the hosted
 * web search and the Mac plays that track id in the Spotify app. The Web API
 * search below is a development path for the owner's home only, the one
 * deployment whose Worker holds Spotify keys; no other home gets them.
 */
export interface SpotifyEnv {
  SPOTIFY_CLIENT_ID?: string;
  SPOTIFY_CLIENT_SECRET?: string;
}

let cached: { token: string; until: number } | undefined;

async function token(env: SpotifyEnv): Promise<string | undefined> {
  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) return undefined;
  if (cached && cached.until > Date.now()) return cached.token;
  const reply = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!reply.ok) return undefined;
  const body = (await reply.json()) as { access_token: string; expires_in: number };
  cached = { token: body.access_token, until: Date.now() + (body.expires_in - 60) * 1000 };
  return cached.token;
}

const plain = (text: string) => text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

const TRACK_URL = /^(?:https?:\/\/)?open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/([A-Za-z0-9]{22})(?:[/?#]|$)/;

/** The Spotify URI of an open.spotify.com track page, or undefined for any other address. */
export const trackURI = (url: string | undefined) => {
  const id = typeof url === "string" ? TRACK_URL.exec(url.trim())?.[1] : undefined;
  return id ? `spotify:track:${id}` : undefined;
};

export function confirmedPlayback(report: string | undefined, track: string, artist?: string): string | undefined {
  if (typeof track !== "string" || !track.trim() || !report || (artist !== undefined && typeof artist !== "string")) return;
  const verdict = `, which matches “${track}”.`;
  const end = report.lastIndexOf(verdict);
  if (end === -1 || report.includes(`, which does NOT match “${track}”.`)) return;
  const rest = report.slice(end + verdict.length);
  if (rest && !rest.startsWith(" Other results: ")) return;
  const playing = report.slice(0, end);
  const match = /^Spotify is playing “(.+)”(?: by (.+))?$/.exec(playing);
  const words = (text: string) => text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const title = (text: string) => words(text.replace(/\s*[([](?:feat\.?|ft\.?|with)\s[^)\]]*[)\]]/giu, "").replace(/\s+-\s+(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?(?:\s+version)?$/iu, ""));
  if (match && title(match[1]) === words(track) && (!artist || (match[2] && words(match[2]) === words(artist)))) return playing + ".";
}

/** The best Web API match for the track (and artist), skipping `skip` matches; undefined without keys or a match. */
export async function findTrack(env: SpotifyEnv, track: string, artist: string | undefined, skip: number) {
  const bearer = await token(env);
  if (!bearer) return undefined;
  const q = artist ? `track:${track} artist:${artist}` : track;
  const reply = await fetch(`https://api.spotify.com/v1/search?type=track&limit=10&q=${encodeURIComponent(q)}`, {
    headers: { authorization: `Bearer ${bearer}` },
  });
  if (!reply.ok) return undefined;
  const items = ((await reply.json()) as { tracks: { items: { uri: string; name: string; artists: { name: string }[] }[] } }).tracks.items;
  const wanted = plain(track);
  const exact = items.filter((item) => plain(item.name) === wanted || plain(item.name).startsWith(wanted + " "));
  return (exact.length ? exact : items)[skip];
}
