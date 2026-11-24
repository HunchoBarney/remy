# Remy brain

A Cloudflare Worker with one Durable Object per home (`Home`). The home keeps the conversation and runs the agent (OpenAI Agents SDK, GPT-6.2 Sol with the computer tool) against the devices connected to it. Every model call goes through the jarvis-keys Worker (service binding `KEYS`), which holds the OpenAI key; the brain holds only a jarvis-keys install token.

Live at `https://remy-brain.gokayakusa.workers.dev`.

## Devices

A device node dials out to `GET /v1/node` (WebSocket, `Authorization: Bearer <jarvis-keys install token>`). There's no pairing: the Worker checks the token with jarvis-keys (`/v1/usage`, through the service binding) and sends the connection to that install's home, which bills every model call to the same token, so jarvis-keys' caps, tiers and revocation apply per install. The `Directory` Durable Object maps each install (by its token's SHA-256) to its home, made empty on first connect. The owner's Mac, paired before homes, also sends its old node token in `X-Remy-Node`; the first time, that binds its install to the original `owner` home. A node that still sends only the old node token reaches `owner` and bills the brain's own `KEYS_TOKEN`.

The conversation history is deleted an hour after the last request (a Durable Object alarm). "Forget everything" drops every fact and the history.

JSON messages:

| Direction | Message |
|---|---|
| node → brain | `hello { device, tools: [{ name, description, input_schema }], time_zone }`, then `request { id, text }` per spoken request, `result { id, ok, text?, image?, consent?, error? }` per tool call, `stop` |
| brain → node | `ready`, `call { id, tool, args }`, `status { state: thinking \| acting, device, step }`, `reply { id, text, state: done \| confirm \| error, ms }` |

The agent's tools: the computer tool (each action is a `computer` call on the node), `open_app`, `open_url`, `spotify_play`, `media`, `now_playing`, `dark_mode`, `new_note`, `new_event`, `confirm_pending`, OpenAI's hosted `web_search` (quick facts, weather, scores and news answered out loud, no browser), `remember`, `forget` and `recall`, and the cua-driver tools a node lists at hello.

Memory lives in the home's SQLite (`facts` table) behind the small `Memory` interface in src/memory.ts. With the `SUPERMEMORY_API_KEY` secret, src/supermemory.ts puts [Supermemory](https://supermemory.ai/docs) on top. Each home is the namespace `remy:<home>`.
- **Facts.** Every fact is also a Supermemory document, `fact-<id>`. A home's existing facts are sent on its first request, and a failed write is retried the same way. The facts table stays the exact record and is the fallback.
- **Learning.** Each finished exchange becomes its own conversation document, `chat-<local day>-<ms>`, dated in the home's time zone. Supermemory's profile learns from these documents, and the home keeps a copy of each one. Exchanges that forget something, or that mention a secret, aren't sent.
- **Each request** carries the facts that match it, the profile (static and recent, cached 10 minutes), and up to 8 related memories from search (memories only, so raw conversation text never comes back through search). Supermemory has 400 ms to answer; after that the request goes ahead with the facts alone.
- **Forget.** Forgetting a fact deletes its document, forgets by meaning what Supermemory learned of it, and deletes every stored exchange that mentions it, together with what was learned from those exchanges. "Forget everything about X" does the same for X, and waits at most 1.5 s before queueing the rest. "Forget everything" deletes the namespace. A delete that fails, or that Supermemory reports as still processing, is retried on the next request.

Without the key, each request carries the 15 facts most related to what was said.

## Cloud apps

Every app in [Composio](https://docs.composio.dev)'s catalog (Gmail, Google Calendar, Slack, Notion, Linear, GitHub and about a thousand more) comes through src/apps.ts, when the `COMPOSIO_API_KEY` secret is set. `connect` takes the app's name as the person said it, finds the toolkit, makes the project's Composio-managed auth config for it if there isn't one yet, and returns the sign-in page. An app Composio can't sign in to without our own OAuth app, or that needs no sign-in, says so in plain words instead. Each home is one Composio user, named after the home, and holds one Composio session, whose id it keeps in storage. Composio stores the OAuth tokens. The agent gets one `apps` tool. `find` searches Composio for the tools that fit a task and returns their argument schemas. `run` runs one of them. `connect` opens Composio's hosted sign-in page for an app in the Mac's browser. `connected` lists the connected apps. So the fixed tool list grows by one, whatever Composio offers. Any tool that isn't plainly a read (send, post, reply, create, change, delete, …) stops for consent. The brain keeps the exact action, and `confirm_pending` runs that action after a yes, without the model re-creating it.

A node answers a consequential step (send, pay, delete, …) with `consent`; the run stops, Remy asks, and a yes comes back as `approved` on the next step. A new request stops the run in progress.

New device kinds (iPhone, PC, TV) join the same way: their own `hello` and tools.

## Deploy

```sh
corepack pnpm install
corepack pnpm exec tsc --noEmit
npx wrangler deploy
npx wrangler secret put KEYS_TOKEN   # the brain's own jarvis-keys install token, piped from a file
# Optional, for Supermemory (profile, search, learning from conversations):
npx wrangler secret put SUPERMEMORY_API_KEY
# Optional, for Gmail, Google Calendar, Slack and Notion (a Composio project API key):
npx wrangler secret put COMPOSIO_API_KEY
# Optional, for exact-track Spotify search:
npx wrangler secret put SPOTIFY_CLIENT_ID
npx wrangler secret put SPOTIFY_CLIENT_SECRET
```

Without the Spotify keys, `spotify_play` opens Spotify's search and the agent picks the song on screen.
