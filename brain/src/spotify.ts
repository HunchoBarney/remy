/** Exact-track search through Spotify's Web API (client credentials), when the home has keys. */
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

/** The best match for the track (and artist), skipping `skip` matches; undefined without keys or a match. */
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
