# Remy brain

A Cloudflare Worker with one Durable Object per home (`Home`). The home keeps the conversation and runs the agent (OpenAI Agents SDK, GPT-6.2 Sol with the computer tool) against the devices connected to it. Every model call goes through the jarvis-keys Worker (service binding `KEYS`), which holds the OpenAI key; the brain holds only a jarvis-keys install token.

Live at `https://remy-brain.gokayakusa.workers.dev`.

## Devices

A device node dials out to `GET /v1/node` (WebSocket, `Authorization: Bearer <node token>`). A node gets its token once by trading the one-time `PAIR_CODE` at `POST /v1/pair`. JSON messages:

| Direction | Message |
|---|---|
| node → brain | `hello { device, tools: [{ name, description, input_schema }], time_zone }`, then `request { id, text }` per spoken request, `result { id, ok, text?, image?, consent?, error? }` per tool call, `stop` |
| brain → node | `ready`, `call { id, tool, args }`, `status { state: thinking \| acting, device, step }`, `reply { id, text, state: done \| confirm \| error, ms }` |

The agent's tools: the computer tool (each action is a `computer` call on the node), `open_app`, `open_url`, `spotify_play`, `media`, `now_playing`, `dark_mode`, `new_note`, `new_event`, `confirm_pending`, OpenAI's hosted `web_search` (quick facts, weather, scores and news answered out loud, no browser), `remember`, `forget` and `recall`, and the cua-driver tools a node lists at hello.

Memory lives in the home's SQLite (`facts` table) behind the small `Memory` interface in src/memory.ts, so another store can replace it. Each request carries the 15 facts most related to what was said.

A node answers a consequential step (send, pay, delete, …) with `consent`; the run stops, Remy asks, and a yes comes back as `approved` on the next step. A new request stops the run in progress.

New device kinds (iPhone, PC, TV) join the same way: their own `hello` and tools.

## Deploy

```sh
corepack pnpm install
corepack pnpm exec tsc --noEmit
npx wrangler deploy
npx wrangler secret put KEYS_TOKEN   # a jarvis-keys install token, piped from a file
npx wrangler secret put PAIR_CODE    # a fresh one-time code before pairing a node
# Optional, for exact-track Spotify search:
npx wrangler secret put SPOTIFY_CLIENT_ID
npx wrangler secret put SPOTIFY_CLIENT_SECRET
```

Without the Spotify keys, `spotify_play` opens Spotify's search and the agent picks the song on screen.
