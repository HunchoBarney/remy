# Your own WHOOP app in Remy

**Offline walkthrough only.** There is no live connection to enable. In the private preview, choose **Your server → Simulate sign-in → Allow sample → View latest**. Switch between Mira and Kai to try separate accounts. Choose **Disconnect** to remove a sample connection. **Guide** reopens setup.

WHOOP documents [OAuth for member data](https://developer.whoop.com/docs/developing/oauth/), not a permanent personal API key. Its [Getting Started guide](https://developer.whoop.com/docs/developing/getting-started/) requires the Client Secret to stay on a server. A Mac Keychain entry, a custom redirect URI or a pasted access token doesn’t meet that requirement.

## What a live setup would require

1. **Permission first.** [WHOOP’s API Terms](https://developer.whoop.com/api-terms-of-use/#4-whoop-data) cover AI applications and systems, not only training. It’s unconfirmed whether this use, including WHOOP-calculated scores, is authorized. Your own credentials and OAuth consent do not settle that. Confirm the use and the developer-app arrangement with [WHOOP Developer Support](https://developer-dashboard.whoop.com/support) before registering or connecting. Don’t share developer credentials, use them for someone else’s app, or split registrations to avoid limits.
2. **Your membership, app and server.** If authorized, use your [WHOOP membership](https://developer.whoop.com/docs/developing/overview/) to sign in to the [Developer Dashboard](https://developer-dashboard.whoop.com/). Create a team if needed, then [create your own app](https://developer-dashboard.whoop.com/apps/create). Identify it accurately and supply working support and privacy information. You would also need a private HTTPS backend you control. Remy does not provide that server here.
3. **Read only.** Select Sleep and Recovery. Do not request profile, cycles, workouts, writes or webhooks.

   ```text
   read:sleep read:recovery
   ```

4. **Register the exact redirect.** The proposed endpoint on your server is:

   ```text
   /oauth/whoop/callback
   ```

   Example only: `https://mira.example/oauth/whoop/callback`. **Do not register this example** or a shared Remy URL. Replace the origin with your own server’s HTTPS origin. Use the same full URI, with no extra slash, in the Dashboard, authorization request and code exchange.
5. **Keep both app credentials server-side.** Put the Client ID and Client Secret directly into the private server’s secret store. Never paste them into Remy, chat or a web client. The server must also protect the rotating tokens. Don’t log credentials, OAuth URLs, codes, tokens or measurements.
6. **Link and approve.** Once a supported connection exists, pair the Mac with your server using a verified account session. Sign in at WHOOP and approve only your app. The authorization request adds `offline` for renewal, not another data type. The server verifies the callback against the initiating session and exchanges the code. It uses `expires_in`, serializes refresh and replaces both tokens when they rotate.
7. **Read or disconnect.** An explicit **View latest** would show one main sleep and its matching Recovery, not a history. **Disconnect** stops reads immediately and requests revocation. If unconfirmed, retry or [remove access in WHOOP](https://developer.whoop.com/docs/developing/support/). Never treat a queued request as confirmation.

## Limits and implementation status

[Sandbox](https://developer.whoop.com/docs/developing/app-approval/) allows up to 10 members per app, not a provider of fake data. The Dashboard documents up to five apps by default. [Rate limits](https://developer.whoop.com/docs/developing/rate-limiting/) default to 100 requests per minute and 10,000 per day per client. A personal app isn’t an exemption from these limits.

`server.ts` is an **offline reference**, not a deployment package. It accepts only reserved `.example` origins, an injected synthetic provider and simulated server-side session verification. It listens on no port, uses an in-memory store and has no live network transport. It is not imported by Remy’s Worker or the Mac. The Settings walkthrough is a separate simulation and contains no provider credentials.

Run the reference tests from `brain`: `node --experimental-transform-types --test test/whoop.test.ts`. The private gallery is the `whoop.html` development entry in `nodes/mac/Home`, not part of the production bundle. A real installation would still need permission, an authenticated pairing design, secure durable server storage, a real backend and separate validation. See WHOOP’s [API reference](https://developer.whoop.com/api/) for the underlying protocol.
