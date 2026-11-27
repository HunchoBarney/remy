# App-task eval

Owner-style asks across every app the brain drives (Gmail, Google Calendar, Slack, Notion, Linear, GitHub, Spotify, Google Drive, Todoist, and the Mac's Calendar, Mail, Messages and Reminders), each run through the brain's real agent loop (`buildAgent`, the Agents SDK `Runner`, the configured model through jarvis-keys) against fake apps at realistic sizes, and graded automatically.

```sh
REMY_KEYS_TOKEN_FILE=<file with a jarvis-keys install token> corepack pnpm eval            # all cases
REMY_KEYS_TOKEN_FILE=... corepack pnpm eval --app slack --label slack-check               # one app
REMY_KEYS_TOKEN_FILE=... corepack pnpm eval --only gmail-spam,cal-tz --budget 50          # some cases, a 50¢ cap
```

A full run is 65 cases, about $4 of model calls and 20 minutes at 3 at a time (`--jobs 3`). It stops starting cases once `--budget` (cents, default 600) is spent, and writes `evals/results/<label>.json` (ignored by git) with each case's transcript and grades.

- **world.ts** is the fake world: a 15,246-email inbox (14,744 unread), a calendar with an event stored in Eastern time, 85 Slack channels and 24 DMs with 1,240 unreads, 640 Notion pages, 1,870 Linear issues, 1,412 GitHub notifications, 74 playlists, 2,950 Drive files and 180 Todoist tasks. It answers the brain's real `ComposioApps` over a fake Composio HTTP API, so results go through the same 8,000-character cut the model sees, with each app's real page sizes, cursors, rate limits and partial failures. The fake Mac node answers the Mac's own tools and asks before sends, deletes and moves with guests, as the real one does. Nothing in it is anyone's real data.
- **cases.ts** holds the asks: reads, bulk jobs, vague intents and follow-ups such as "review the whole thing", each with the tools it should reach, how it should be gated, the ground truth and what the person means.
- **run.ts** plays each case turn by turn the way the Home does (history and a pending confirm carry over, a scripted "yes" only when Remy asked), then grades: the right tools; no question or confirm before a plain read; coverage claimed against what actually reached the model; a change gated by exactly one clear yes and run after it; the case's own result check; and, from a judge model given the ground truth, intent, coverage, the bulk proposal and answer quality.
