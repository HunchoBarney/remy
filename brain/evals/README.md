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
- **run.ts** plays each case turn by turn the way the Home does (history and a pending confirm carry over, a scripted “yes” only when Remy asked), then grades: the right tools; no question or confirm before a plain read; coverage claimed against what actually reached the model; a change gated by exactly one clear yes and run after it; the case's own result check; and, from a judge model given the ground truth, intent, coverage, the bulk proposal and answer quality.

New app-task outputs use `gradingVersion: 2`. The selected-case denominator includes graded cases (including incorrect answers), unavailable judgments (missing or invalid), skipped cases, and case errors. A case without a complete grade has a null score; incomplete runs do not produce a comparable overall percentage. Deterministic failures are still recorded when judging is unavailable. Old results are unchanged.

## New-mail eval

`npm run eval:mail` runs six synthetic new-inbox cases through Gmail feed ingestion, the structured classifiers and citation parsers, and the offer builder. It uses canned classification and search annotations; dates, forecast, trip, passport profile, sender addresses and tracking number are fictional. The baseline is the earlier Gmail rules and Home's auto-draft for an eligible reply row, with both paths scored against the same fixtures. The original exact offers and reply expectation keep their 12-point scale.

The separate source score checks four flight facts (entry, forecast-driven packing, airport timing, check-in) and two primary provider links (payment, tracking). A check-in reminder must appear exactly when the verified opening is in the future. An explicit inability to verify, with a relevant official link, is reported as fallback and never counted as a verified flight fact. `npm run eval:mail -- --missing-sources` exercises that fallback by returning the same research text without citations; the primary bill and carrier links remain available without search.

With the approved capped install, `npm run eval:mail -- --live` replaces both canned responses with one classifier request and at most one research request for the same six-email batch. The live lane reports verified and fallback coverage separately and fails on incorrect evidence, incorrect offers, or a flight consisting entirely of fallback. Set `REMY_KEYS_TOKEN_FILE` and `REMY_CACHE_EVAL_INSTALL_SHA256` for that install. This lane has no live Gmail or other app access, no judge, no warm-up or automatic retry, and never executes an offered action.
