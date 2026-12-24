# WHOOP

Home's day column shows last night's sleep and today's recovery from the owner's WHOOP. Remy only reads, through a
developer app he makes in his own WHOOP account. It is off until `WHOOP = "on"`. Nothing has run against the real WHOOP yet.

## Setting it up

Once, at WHOOP:

1. Sign in at [developer-dashboard.whoop.com](https://developer-dashboard.whoop.com) with your WHOOP account. The first
   time, it asks you to name a team. Any name works.
2. Open [Create App](https://developer-dashboard.whoop.com/apps/create) and name it, for example "Remy".
3. Under **Scopes**, choose `read:sleep` and `read:recovery`, and nothing else. If `offline` is in the list, choose it too.
4. Under **Redirect URIs**, add exactly this:

   ```text
   https://remy-brain.gokayakusa.workers.dev/v1/whoop/callback
   ```

5. Fill in anything else it requires and choose **Create**. WHOOP shows a **Client ID** and a **Client Secret**. They stay on
   the app's page, so you can come back for them.

A new app works for up to 10 WHOOP members without WHOOP's approval.

Then, on Remy's server, from `brain/`. Each command asks for its value, so nothing lands in a file or in your shell history:

```sh
npx wrangler secret put WHOOP_CLIENT_ID
npx wrangler secret put WHOOP_CLIENT_SECRET
```

Never paste either into Remy, a chat or the repository.

Last, set `WHOOP = "on"` in `brain/wrangler.toml` in the approved deploy tree, and deploy by its runbook, never from this
repository's `main` ([why](../README.md)). In Remy, open **Settings → Apps** and choose **Connect** next
to WHOOP. The Mac app has to be a version that knows WHOOP. If a secret is missing, the row says which one.

**To turn it off,** choose **Disconnect** first, then unset `WHOOP` and deploy. If the secret is still set, Remy goes on asking
WHOOP to end a sign-in it hasn't confirmed.

**If you change the Client Secret in WHOOP,** put the new one here and connect again. The secret also seals the sign-in, so the
old one can't be opened any more.

## What WHOOP's terms ask

[The API terms](https://developer.whoop.com/api-terms-of-use/) (effective October 6, 2026) decide much of this design:

- No permanent copies, and no cached copy kept longer than WHOOP allows. Remy keeps none.
- Section 4 bars using the API or its data to create, develop, test, train or improve an AI model, application or system. No
  model here gets a reading, but Remy is itself an AI application, so read that section before turning this on.
- WHOOP's logo needs written permission. Home shows the name in plain text.

## How it works

Code: `brain/src/whoop.ts` (the sign-in and reading), `whoop-api.ts` (requests and what is read out of the answers),
`whoop-pages.ts` (the browser pages); in Home, `bridge/whoop.ts` and `components/whoop.tsx`. Tests run against
`brain/test/whoop-server.ts`, a stand-in for WHOOP, and `e2e/journeys/whoop.test.mjs` does it all from Connect to Disconnect.

**Who sees it.** The owner's Macs that proved their device key, while the switch is on. For everyone else `whoop` isn't in
`features`, and with the switch off `/v1/whoop/*` answers 404.

**Sign in.** `/v1/whoop/start` takes a one-time link that lasts 10 minutes and belongs to the first browser that opens it. The
`state` WHOOP sends back works once, for 10 minutes, in that browser.

**Stay signed in.** Access lasts about an hour. The Brain renews it with 5 minutes left, one request at a time, because WHOOP
ends the old pair the moment it answers. If WHOOP refuses the renewal, Home says "WHOOP signed out" and offers Reconnect. A
reading refused right after a renewal that worked only counts as unavailable.

**Reading.** Only while Home shows it: `/v2/activity/sleep` for the last 48 hours, then `/v2/cycle/{id}/recovery` for that night.
Last night is the latest sleep that isn't a nap and that he woke from today, by the clock here or where he slept. Home asks
again after 30 minutes, or 5 when WHOOP is still scoring, and waits as long as WHOOP says when it limits requests.

**What is kept.** Only the sign-in, sealed with AES-256-GCM under a key made from the Client Secret. Readings go to the window
that asked and nowhere else: not to storage, a log, a model, a chat, a bot, memory, the activity record or the Home saved on
the Mac. Home drops them when nothing shows them.

**Disconnect.** Remy stops at once and asks WHOOP to end the sign-in (`DELETE /v2/user/access`). Until WHOOP confirms, Settings says it
hasn't, and the Brain asks again after 5 minutes, 30 minutes, 2 hours and then every 6 hours, for a week. Only a 204, or WHOOP
saying the token is spent (`invalid_grant`), counts as confirmed. When Remy has nothing left to end it with, or the answer to a
sign-in was lost, Settings asks him to remove Remy in WHOOP's app. The home can't be wiped while Remy is still asking.

Not known until it runs against the real WHOOP: whether `DELETE /v2/user/access` also ends the refresh token. WHOOP's docs only
say it revokes the access token.

## Messages on the Mac's socket

The Brain lists `whoop` in `features`. Without it, Home sends none of these.

| Home sends | The Brain replies with the same `id` |
|---|---|
| `whoop.status {id}` | `whoop {id, state, missing?, lost?}` |
| `whoop.connect {id}` | `whoop.connect {id, url}`, or `whoop` when a secret is missing |
| `whoop.day {id}` | `whoop.day {id, state: "ok", sleep, recovery}`, or `state` `none`, `signed_out` or `unavailable` (with `retry_after?` in seconds) |
| `whoop.disconnect {id, removed?}` | `whoop`, as for `whoop.status` |

`state` is `needs_setup`, `signed_out`, `connected`, `expired` or `unconfirmed`. The Brain also sends `whoop` without an `id` when it
changes. `removed: true` means he says he removed Remy in WHOOP's app. It only ends a wait marked `lost`.
