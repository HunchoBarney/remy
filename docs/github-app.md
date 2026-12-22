# The Remy GitHub App

One GitHub sign-in for Remy, his bots and coding. The owner makes a private GitHub App from Remy, signs in once and
chooses repositories. The brain keeps the sign-in. His Mac gets a short-lived token for one repository at a time. Agents
get results and never a token.

It is off until `GITHUB_APP = "on"`. While it's off, `/v1/github/*` answers 404, the Mac isn't told about it, and GitHub
stays with Composio. It works in the owner's home only: a private GitHub App can be used only by the account that made it.

Code: `brain/src/github.ts` (the connection and tokens), `github-api.ts` (permissions, requests, sealing),
`github-pages.ts` (the browser pages and the webhook address), `github-tools.ts` (agents' actions and the move from
Composio). Tests run against `brain/test/github-server.ts`, a stand-in for GitHub. Nothing has run against the real
GitHub yet.

## What only the owner can do

Once, before the switch goes on:

1. Make the key that seals GitHub's secrets, from `brain/`: `openssl rand -base64 32 | npx wrangler secret put GITHUB_APP_KEY`.
   Nobody needs to see or keep it. If it's ever lost or changed, he connects GitHub again.
2. Set `GITHUB_APP = "on"` in `brain/wrangler.toml` and deploy.

Then, from Remy, choose Connect GitHub:

3. **Continue on GitHub**, then **Create GitHub App**. He can keep the suggested name.
4. **Authorize**.
5. **Choose repositories**, then **Install**. Repositories in an organization need its owner's approval.

He never copies a key. GitHub hands the app's secrets straight to the brain.

## Permissions

Checked against GitHub's "Permissions required for GitHub Apps" (REST API version 2026-03-10).

| Repository permission | App | Coding token | Why |
|---|---|---|---|
| Metadata | read | read | GitHub requires it: names, branches, who can write |
| Contents | write | write | fetch, commit, push, and merge a pull request (merging needs Contents, not Pull requests) |
| Pull requests | write | write | open, update, comment on and review pull requests |
| Issues | write | write | read and update issues; pull request conversation comments are issue comments |
| Checks | read | read | check results on a pull request |
| Commit statuses | read | read | results from services that use the older status API |
| Actions | write | read | read runs and logs; `write` only to run failed jobs again |
| Workflows | write | none | only to push changes to `.github/workflows` |

The last column is what the Mac gets by default. It gets `actions: write` or `workflows: write` only for a request that
says it needs them. The page he sees before creating the app says this in plain words.
No administration, secrets, webhooks, members or organization permission is asked for.

Events: `pull_request`, `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread`,
`issue_comment`, `check_run`, `status`. GitHub always sends `installation`, `installation_repositories` and
`github_app_authorization` too.

## How it works

**Create.** Remy opens `/v1/github/start` with a one-time link that lasts 10 minutes and belongs to the first browser that
opens it. The page posts the app's manifest to GitHub. GitHub returns a code good for an hour, and the brain trades it for
the app's client secret and webhook secret. The app's private key is dropped: everything runs as him, and nothing here
needs it.

**Sign in.** The web application flow with `state`, PKCE (`S256`) and `offline_access`. Each `state` works once, for 10
minutes, in the browser that started. An account other than the app's owner is refused and its sign-in is revoked.
Disconnecting stops a sign-in that is still on its way in. If GitHub hasn't confirmed an earlier disconnect, a new sign-in
waits for it, because revoking the old one would end the new one too.

**Stay signed in.** Access lasts 8 hours and the refresh token 6 months, and using a refresh token ends the pair before it.
The brain renews with 30 minutes left, one request at a time, and saves the new pair in one write. If GitHub can't renew
now, what's left of the access is used. If GitHub renewed but its answer was lost, Remy says so and asks him to sign in
again.

**Tokens.** `POST /applications/{client_id}/token/scoped` makes a token for one repository with the permissions above. It
acts as him, so commits and pull requests are his. Installation tokens aren't used. A Mac may ask 120 times an hour, 30 of
them for a new token. Each ask is noted with the install's first 12 characters, the repository and the outcome, never the
token. When a Mac signs out or is removed, on a device or from the dashboard and connected or not, its tokens are revoked. If
the brain can't read them just then, they are kept for that, never handed out again, and tried every 5 minutes until they
expire.

A computer that only runs work (docs/core-protocol.md, "Adding a computer that only runs work") gets a token for Git
alone: `contents`, to read or to write as its run may, and nothing on issues or pull requests. Being given the same one
again isn't counted, because it asks before every push. Its tokens are revoked when he removes it, also with the switch off.

**Webhooks.** The signature is checked before anything is read. A delivery counts once, by its id and by its signature,
because the signature doesn't cover the id. An event only says that something changed: the Mac reads the pull request
again, the feed reads reviews again, and access is checked with GitHub again.

**Disconnect.** Remy stops at once, then revokes the whole authorization at GitHub.

**When GitHub doesn't confirm.** Signing out is finished when GitHub answers 204, or when neither the access token nor the
refresh token works any more. Any other answer, or none, proves nothing: GitHub also refuses with 422 when it's asked too
often and with 401 when the app's secret was changed. Until then the home keeps trying, at least every 6 hours, and
`detail` says GitHub hasn't confirmed it. A new sign-in waits meanwhile. He can end it himself in GitHub's settings under
Applications, Authorized GitHub Apps.

Sometimes Remy has nothing left to send: GitHub renewed the sign-in, or made it, and its answer was lost, or GitHub refuses
the app's secret because he changed it or deleted the app. GitHub may still count Remy as signed in, so `detail` names the
app and asks him to remove it there. That lasts until one of these:

- He says he removed it: `github.disconnect` with `removed: true` and the warning's `unconfirmed_id`.
- He signs in to the same app with the same account again and signs out, which GitHub confirms for both. If GitHub never
  said which account it was for, this doesn't count.
- 185 days pass, when GitHub's own limits have ended every token from it.

Each sign-in keeps one id for as long as it's owed, and only something about that one ends it. GitHub's
`github_app_authorization` webhook doesn't say when he removed Remy, so it ends nothing by itself: Remy checks at once what
it still can. Every change in what's owed sends `github` again.

GitHub may still be making a sign-in it hasn't answered for, as long as its code lasts: 10 minutes. `detail` says so, and
none of the above ends it before then.

A new sign-in doesn't wait for any of this, since Remy won't send anything that could end it. The home can't be wiped while
anything is owed.

**Storage.** What GitHub hands over is sealed with AES-256-GCM under `GITHUB_APP_KEY` in the owner's home. State names,
the login and expiry times are readable. Links, states and browser cookies are kept only as hashes.

## Messages on the Mac's socket

The Mac adds `"github.v1"` to `hello.capabilities`. The brain lists `"github.app"` in `features` when the switch is on and
the socket is one of the owner's Macs that proved its device key. Without `github.app`, the Mac sends none of these.

| Mac sends | Brain replies with the same `id` |
|---|---|
| `github.status {id}` | `github {id, state, login?, detail?, app?: {name, url}, repositories?: "all"\|"selected", manage_url?, unconfirmed?, unconfirmed_id?}` |
| `github.connect {id}` | `github.connect {id, url}`, or `{id, error, detail}` |
| `github.disconnect {id, removed?, unconfirmed_id?}` | `github`, as for `github.status` |
| `github.token {id, repository, host?, needs?, refused?}` | `github.token {id, host, repository, token, expires_at, login}`, or `{id, host, repository, error, detail, retry_after?}` |

The brain also sends, without an `id`:

- `github {state, ...}` when the connection changes.
- `github.changed {repository, pull_request?, head?, kind: "pullRequest"|"checks"|"review"|"comment", at}` when GitHub says
  a pull request changed. It is a hint to read it again. Without `pull_request`, match on `head`. Hints sent while a Mac is
  offline aren't kept, so it reads its watched pull requests once after reconnecting.

`url` is always the next step he needs: create the app, sign in, or choose repositories. It isn't a result; wait for `github`.

**Getting a token.** `repository` is `owner/name` and `host` is `github.com`. `needs` holds `"workflows"` to push files under
`.github/workflows` and `"rerun"` to run failed jobs again. Asking again returns the same token while it has more than 30
minutes left. Send `refused: true` when GitHub refused the last one, to get a new one. `expires_at` is ISO 8601, at most 8
hours away, and GitHub can end a token sooner: renewing his sign-in may end the ones made before it. `retry_after` is in
seconds. Keep the token in memory only.

**States:** `connected`, `needs_app`, `signed_out`, `needs_install`, `expired`, `revoked`, `suspended`, `unavailable`.

**Token errors:** any state but `connected`, and `no_access` (he didn't choose that repository, or can't write to it),
`needs_permission` (he hasn't accepted a new permission), `rate_limited`, `invalid`.

`detail` is plain words that are safe to show. `unconfirmed: true` and `unconfirmed_id` are there only while `detail` asks him
to remove the app on GitHub himself. Show him a way to say he did, which sends `github.disconnect {id, removed: true,
unconfirmed_id}` with the id from the frame he was looking at. That ends the one the warning was about and nothing else: an
id that's missing, old or already used changes nothing, and a working connection stays signed in. The reply may already hold
the next warning, with an id of its own. A socket without a proven device key gets
`error {id, error: "device_key_required"}`.

## Agents

Remy keeps the action names it already uses (`GITHUB_LIST_PULL_REQUESTS` and so on), and every change still asks first as it
does today. A change that was stopped, or whose yes was withdrawn or already used, is checked for right before the request
leaves, and isn't sent. `GitHubTools` takes a grant that names the agent, its repositories, and `read` or `write`. Bots on the
shared record (`core.v1`) reach GitHub through the grant in their own settings: this account or not, and read or write. A
bot that was given the old GitHub account by name has to be given this one. Their settings can't choose repositories yet.

An action the App doesn't cover, or an argument it can't pass on, is refused in words instead of being dropped.

## Moving from Composio, and back

- Until the App has worked once, GitHub stays with Composio: reviews, actions and the row in Settings. Only Connect
  changes: it starts the App's sign-in.
- After that, everything uses the App. The old connection is hidden and unused, so nothing shows twice. Reviews keep their
  ids, so ones he marked done stay done.
- **To go back,** unset `GITHUB_APP` and deploy. The old connection is used again as it was. Disconnect first to end the
  App's access; otherwise it stays signed in, unused, until the switch returns or he revokes it in GitHub's settings.
- Disconnecting GitHub in Remy removes both connections.
- The App sees private repositories only where he installed it, so review requests elsewhere stop showing.
