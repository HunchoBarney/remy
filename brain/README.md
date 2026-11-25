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
| brain → node | `ready`, `call { id, tool, args }`, `status { id, started_at, state: thinking \| acting, device, app?, step, stuck? }`, `reply { id, text, state: done \| confirm \| error, ms }`, `activity { item }` |

The agent's tools: the computer tool (each action is a `computer` call on the node), `open_app`, `open_url`, `spotify_play`, `media`, `now_playing`, `dark_mode`, `new_note`, `new_event`, `confirm_pending`, OpenAI's hosted `web_search` (quick facts, weather, scores and news answered out loud, no browser), `remember`, `forget` and `recall`, `add_event` and `add_task`, and the cua-driver tools a node lists at hello.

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

## Home window

The Mac's Home window shares the node's socket. Besides `request` (which now takes `via: "voice" | "typed"`), it sends these, and every answer carries the request's `id`:

- **Chat transcript** (src/transcript.ts). Every turn, said or answered, is kept in the home's SQLite until the person deletes it, and pushed as `{type:"turn", turn}`. A `Turn` is `{id, conversation, at, who: "you"|"remy", via?, text, actions?: {summary}[]}`. A gap of more than an hour starts a new conversation. `history.get {before?, limit?, conversation?}` pages backward with no age limit and answers `history {turns, more}`. `history.delete {turns?, conversation?}` answers `history.deleted {turns}`. It also deletes the Supermemory exchange each turn was learned into, and the model's own one-hour chat if the turns were in it. A forget deletes the turns that mention what was forgotten, and "forget everything" deletes all of them. Both are pushed as `history.deleted`.
- **Apps.** `apps.list` answers `apps {apps: {slug, name, logo?, status: "connected"|"needs_auth"|"error", error?}[]}`. `apps.connect {slug}` answers `apps.connect {url}`, or `{error: "no_managed_auth"|"no_auth"|"unknown"|"ambiguous", name?}`. The sign-in ends on `/v1/apps/connected`, which pushes a fresh `apps`; the link carries a per-home key, so nobody else can trigger that push. `apps.disconnect {slug}` deletes the home's Composio accounts for the app and answers `apps`. `apps.catalog {query?, category?, cursor?, limit?, ready?}` is the app browser over Composio's whole catalog (src/catalog.ts). It answers `apps.catalog {apps, total, next?, categories?}`, 60 apps a page by default and 200 at most; pass `next` back as `cursor` with the same query and category. A `CatalogApp` is `{slug, name, logo?, description?, categories, auth: "managed"|"none"|"unavailable", status?}`. `auth` says whether `apps.connect` can open a sign-in, and `status` appears only for apps the home has an account for. The home's apps come first, then Composio's usage ranking; a query ranks name and slug matches before description matches. `ready: true` keeps only the apps Remy can use now (`managed` or `none`); the filter applies before paging, so `total` and the category counts count under it too. A first page also lists each category with how many apps match. The catalog is fetched once a day into the Directory's SQLite, one copy for every home, and a failed refresh keeps the old copy.
- **Feed** (src/feed.ts). `feed.get {kinds?}` answers `feed {items, at, partial?}`, built by rules from one read per connected app and no model call:
  - Gmail: unread primary inbox mail from others in the last 3 days (`reply`).
  - Slack: mentions in the last 3 days (`mention`).
  - GitHub: open pull requests that request his review (`review`).
  - Linear: open issues assigned to him that are due within 2 days (`due`) or were created in the last 2 days (`assigned`).
  - Google Calendar: invites in the next 14 days he hasn't answered (`invite`).
  - Notion has no rule: its API can't find comments that mention him.

  Each app's read is reused for an hour (`FEED_CACHE_MS`). Composio bills each read as a tool call, so an hour keeps a typical user near $0.36 a month. Apps that haven't answered within 2 s are listed in `partial` and are ready by the next `feed.get`. `feed.act {item, action}`:
  - `done` hides the item, and for Gmail also marks the message read, which can be undone. It never archives, closes or deletes anything.
  - `snooze {until}` hides it until then.
  - `reply` and `rsvp {answer}` start a run that drafts the reply or the answer. Sending it goes through `confirm` like any other write.
  - `mute` stops that sender reaching the feed in that app. It keys on `from.id` (an email address, a Slack user id or a GitHub login), so Linear items can't be muted. `feed.mutes` answers `feed.mutes {senders: {app, id, name}[]}`, and `feed.unmute {app, sender}` answers `feed.mutes`, then `feed`.

  Each item carries `from.id` and a factual `why` from its rule ("Unread for 3 hours", "Mentioned you in #eng", "Due tomorrow"). `feed.draft {items}` asks for Remy's suggested replies to up to 10 Gmail or Slack items in one model call and answers `feed` with `draft` on each; a draft is kept for 7 days while the item is unchanged. `feed.send {replies: {item, text}[]}` sends exactly each text, with no model in between, as a reply in the item's own thread to whoever wrote it (`GMAIL_REPLY_TO_THREAD`, `SLACK_SEND_MESSAGE`); the Send tap is the approval. Each sent item is hidden and pushes an `activity` receipt. It answers `feed`, with `failed: {item, error}[]` when some weren't sent, or `error` when none were.
- **Calendar and tasks** (src/calendar.ts, src/tasks.ts). The brain's half only: Remy's own calendar and task list (id `remy`, in the home's SQLite) and the connected Composio apps. The node adds the Mac's own (EventKit, `mac:` ids) and merges both. Other ids are `<app>:<native id>`.
  - `calendar.get {from, to}` (epoch ms, at most 93 days) answers `calendar {from, to, calendars, events}`. A `CalendarSource` is `{id, name, source, account?, color, writable, shown}`, and a `CalEvent` is `{id, calendar, title, start, end, all_day?, place?, link?, notes?}`. An all-day event ends at the next midnight. Events come only from shown calendars, at most 10 per app. Google Calendar and Outlook are read; Remy can write only the calendars that let it.
  - `calendar.create {event}` and `calendar.update {event}` answer `calendar` for the range last asked for, then push `activity {item}`. An `ActivityItem` is `{id, at, app, text, undoable, afterYes?, verified?, proof?}`. A Google write is verified with its `htmlLink`, Outlook isn't, and Remy's own always is. Nothing is undoable yet. New events never invite anyone, never get a Meet link and never send updates. An update sends the place and notes only when they changed, since the notes Remy reads are cut short. Outlook can't be told not to email guests, so Remy won't change an Outlook event that has guests, and its delete confirm says the guests will be told.
  - `calendar.delete {event}` deletes an event Remy added by voice at once. Any other event goes through `confirm` (`kind: "delete"`) first, and the yes pushes the receipt with `afterYes`, followed by `calendar`. `calendar.show {calendar, shown}` is kept per home.
  - `tasks.get` answers `tasks {lists, tasks}`: open tasks, plus anything checked off since midnight in the home's time zone. A `TaskList` is `{id, name, source, account?, writable, default?}`, and a `Task` is `{id, list, title, due?, due_all_day?, done?, url?, notes?, priority?}`. Lists come from Todoist (projects), Google Tasks, Asana (My Tasks) and Linear (`Assigned to me`). Linear's list is read-only, but its issues can still be checked off. Notion isn't supported yet, because it needs the person to pick a database. `default` is the first app's own default list, else Remy's.
  - `tasks.create {task: {list, title, due?, due_all_day?, notes?}}`, `tasks.update {task}` and `tasks.complete {task, done}` answer `tasks` and push `activity`. Google Tasks keeps only a due date, never a time.
  - Each app's read is reused for an hour (`FEED_CACHE_MS`). A write to that app drops it, and so does a connect or a disconnect. A write the window didn't ask for, such as a voice tool, a yes, or an app action from a run, pushes `calendar` and `tasks` without an id.
  - The agent's `add_event` and `add_task` put things on the named calendar or list. Without a name they use the first connected app's default (Google Calendar before Outlook; Todoist, then Google Tasks, then Asana), else Remy's own.
  - Logs carry only counts and app slugs.
- **Activity.** `activity {item}` is a receipt for something Remy did, merged by id: `{id, at, app, text, undoable, undone?, afterYes?, verified?, proof?: {label, url}}`. `verified` says the app showed the change landed (Gmail's SENT label, Slack's message ts, a Calendar or Linear link), and `proof` links to the exact result. A yes to a cloud-app confirm pushes one too.
- **Status.** Each `status` carries the request's `id` and `started_at`. `stuck` appears when no step has finished for 90 s, or the same tool has run with the same arguments three times, and clears on the next new step.
- **Quick actions** (src/quick.ts). After `ready`, and whenever the list changes, the brain pushes `quick {items: {text, count, pinned?}[]}`: the commands asked 3 times in 30 days whose turns never asked for consent, pinned first, 12 at most. `quick.pin {text, pinned}` and `quick.remove {text}` answer `quick`; a removed command returns only after 10 more asks. Deleting chat turns uncounts their requests, and forget everything clears the list.
- **Place.** After `ready`, the brain pushes `place {city, region?, country, lat, lon, tz?, source: "set"|"ip"}`. `place.set {place}` stores the person's own place, which answers `place` and wins from then on; the IP guess from Cloudflare (city-level and wrong behind a VPN) is used only without one, and never replaces it.
- **Memory page.** `memory.list {query?, limit?}` answers `memory {facts, learning}`, at most 200 entries by default. A `Fact` is `{id, kind, text, at, source: "saved"|"learned"}`. A saved fact comes from the remember tool and its id is `fact-<n>`. A learned one is what Supermemory took from conversations, and it carries Supermemory's id and kind `note`. A learned memory that repeats a saved fact isn't listed twice. Without a query the newest come first. A query matches saved facts by their words and learned ones through Supermemory's search; Supermemory has 3 s, after which only the saved facts are shown. `memory.update {fact, text}` rewrites a saved fact in place (same kind), or replaces a learned one with a saved `note`, with the same secrets rule as remember. `memory.forget {ids}` forgets those exact entries, `memory.forget {about}` forgets a topic by meaning, and `memory.forget {ids: "all"}` is "forget everything". Each of them answers `memory` with `forgotten: <count>`, and like a spoken forget, it deletes the chat turns that mention what was forgotten (pushed as `history.deleted`). For a learned memory Supermemory can't confirm forgetting right away, the brain matches by the text the Memory page last showed for it; the home keeps the text of the 1,000 most recently listed learned memories for this, and drops all of it whenever chat turns that taught something are deleted. `memory.learning {on}` switches learning from conversations per home. While it's off, exchanges aren't sent to Supermemory, and the remember tool refuses unless the person's request asks to keep something ("remember", "memorize", "don't forget", "make a note", "note that", "keep that in mind", "save that"). A turn that remembers or forgets something pushes `memory` without an id. Failures answer `error {id, error}`.
- **Confirms.** A run that stops for consent also sends `confirm {id, prompt, app?, kind: "send"|"delete"|"pay"|"other", expires_at}`. `confirm.answer {id, yes}` settles it. A yes to a cloud-app action runs that exact action with no model call; a yes to a Mac step starts the run. Each confirm ends with `confirm.cleared {id, outcome: "yes"|"no"|"expired"}`, whether it was answered by a spoken yes or no, or left for 5 minutes.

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
