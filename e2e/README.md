# The whole of Remy, running on Linux

One command runs the pieces that ship, talking to each other, with nothing real behind them:

| Real | Stand-in |
| --- | --- |
| The Brain and jarvis-keys Workers, bundled from this checkout, in workerd | The Mac app around the page (`lib/mac.mjs` follows `HomeLink.swift` and `BrainLink.swift`, app-only as shipped) |
| The Home page, built from this checkout, in Chrome | Composio and the apps behind it: Gmail, Calendar, Linear, GitHub, Slack (`lib/services.mjs`, `lib/life.mjs`) |
| The Mac's Code: RemyCode, the helper and the T3 server (only when asked for) | Codex, ChatGPT sign-in, and the folder and confirmation panels (`code/`) |
| Sign-in with an invite, the device key, the WebSocket, history, memory, approvals, bots | The language model (`lib/model.mjs`), and the forecast |

It proves the app around the model, not the model's intelligence, and not the signed Mac app: no Keychain, EventKit, notifications or Swift window code runs here.

```sh
node e2e/rig.mjs                                   # new person, nothing connected; prints a URL to open
node e2e/rig.mjs --connected gmail,googlecalendar,linear,github,slack
node e2e/rig.mjs --dir ~/somewhere                 # keep the state and come back to it
node e2e/rig.mjs --core                            # with the Brain's CORE switched on
node e2e/rig.mjs --next                            # with everything finished but still off: CORE, MAIL_VIEW, MAIL_JUDGE
node e2e/rig.mjs --code                            # with the real Code engine; --code-signed-in, --code-editing, --folder ~/project
cd e2e && npm run flows                            # fast warm-pool UI flow & visual/layout suite (all NextApp areas)
cd e2e && npm run flows -- --no-build              # warm run reusing cached Home, Brain & jarvis-keys builds
cd e2e && npm test                                 # every journey outside Code
cd e2e && npm run test:code                        # the journeys through Code; the first run builds its engine
node --test e2e/journeys/chat.test.mjs             # one of them
```

A journey that fails prints the text that was on screen and saves a picture in `e2e/shots/`.

Needs Node 24, corepack and Chrome (`REMY_RIG_CHROME` for another path, `REMY_RIG_ENGINE=webkit` for Playwright's WebKit, which is closest to the Mac app). The first run installs the packages of `brain`, `jarvis-keys` and `nodes/mac/Home`. `REMY_RIG_NO_BUILD=1` reuses the last builds of all three.

## Fast warm-pool flow & visual-diff runner

Instead of spawning a cold `workerd` + Chromium process per test file, `flow-runner.mjs` starts **one** warm local SQLite-backed cloud (`remy-brain` + `jarvis-keys` with `CORE=on`, `MAIL_VIEW=on`, `MAIL_JUDGE=on`) and **one** pooled Chromium browser via `lib/pool.mjs`. Each flow in `flows/*.flow.mjs` mints a fresh isolated account, Mac link, stand-in services/model (routed per session), and Playwright `BrowserContext` in milliseconds and executes concurrently without restarting `workerd` or Chrome.

```sh
cd e2e && npm run flows                            # build once + run all e2e/flows/*.flow.mjs in parallel
cd e2e && npm run flows -- --no-build              # reuse cached builds in e2e/.cache/
cd e2e && npm run flows -- --concurrency 4         # control concurrent flows (default: 4)
cd e2e && npm run flows -- --filter navigation     # run matching flow(s) only
cd e2e && npm run flows -- --update-baselines      # capture PNG baselines into e2e/baselines/flows/
cd e2e && npm run flows -- --visual-check          # compare PNGs against baselines (zero-dep zlib pixel diff)
cd e2e && npm run flows -- --shots                 # save PNG screenshots of every checked state to e2e/shots/flows/
```

Every `checkState(session, name)` call runs `lib/visual.mjs`:
- Zero `pageerror` or `console.error` messages
- Non-empty primary `<main>` content and zero React error-boundary crashes
- Zero horizontal document/shell overflow
- Zero overlapping rail nav buttons, clipped primary controls, or Sonner toasts covering composers/buttons
- Hit-test reachability for visible textboxes/composers and caller-specified selectors
- Per-step timing budgets and optional zero-dependency PNG pixel-diffing (writing failure screenshots and highlighted diff PNGs to `e2e/shots/flows/`)

CI runs `node e2e/flow-runner.mjs --visual-check --concurrency 5` on the same inputs as `journeys`, independently of cached journey results. A missing baseline, a different image size, or more than 1% of pixels differing by over 12 in any channel fails `checks`. Download `flow-failures` to inspect the screenshots. The clock starts on the same Tuesday in Node, workerd and Chromium. Screenshots hide transient toasts after the layout audit and mask the randomly generated pairing code and QR.

For intentional visual changes, regenerate only the affected flows on Ubuntu 24.04 with Chrome, `fonts-dejavu-core` and `fonts-dejavu-mono` installed. The Linux pool runs Chromium with `lib/fontconfig.conf` so host fonts cannot change the screenshots. For example, run `node e2e/flow-runner.mjs --filter calendar-interactions --update-baselines`, review the changed PNGs, then run `node e2e/flow-runner.mjs --no-build --visual-check` before committing them.

## Testing your branch

Put `e2e/` on your branch (merge main once this lands) and run the journeys: they build whatever Home, Brain and jarvis-keys are checked out. A journey marked `todo` describes how Remy should behave and fails today. Remove the mark in the change that makes it pass; a passing journey still marked `todo` shows as ✔ with its old reason.

## Rehearsing an update

An update replaces the Brain first and the Mac app after it, and may have to go back. `release/upgrade.mjs` takes one person's saved data through six steps: today's pair, the new Brain with the old app, both new, the old Brain with the new app, both old, and updated again. At each step it looks for everything made before it, and uses Remy.

```sh
git worktree add ../live <commit of the live Brain>
git worktree add ../app <tag of the installed app>
node e2e/release/upgrade.mjs --live ../live --app ../app   # --keys <checkout> when jarvis-keys came from elsewhere
```

Read each step's ✔ or ✖. `release/devices.mjs` records what an iPhone, a TV and a PC hear from a Brain, and compares two recordings with `--diff`.

`REMY_RIG_BRAIN`, `REMY_RIG_KEYS` and `REMY_RIG_HOME` name another checkout for that part, `REMY_RIG_CACHE_LOCAL` keeps its build apart, and `REMY_RIG_LIVE=1` sets the switches as they are in production, so every journey can run against what an update will meet.

## Writing a journey

```js
const rig = await startRig({ connected: ["gmail"] })
const me = await person(rig)
await me.ask("What's on my calendar tomorrow?")
await me.sees("Lunch with Jordan")
await me.shot("tomorrow")                          // e2e/shots/01-tomorrow.png

await startRig({ owner: true })                    // in the owner's home instead of an invited person's
rig.fault("GMAIL_FETCH_EMAILS", { delay: 8000 })   // slow, by any part of the address or tool name
rig.fault("backend.composio.dev", { status: 503, times: 1 })
await startRig({ mailbox: "huge" })                // more old mail than Remy reads in one go; the usual is about 13 a day
rig.services.deliver({ from: "Priya Shah <priya.shah@acme.co>", subject: "Call at 4?", body: "Can you join?" }) // `thread` adds it to that conversation
await startRig({ talk: true })                     // the talk button; press it, then:
await rig.mac.speak("What's on tomorrow?")         // what he says out loud, and what would be read back
rig.mac.setOnline(false)                           // Wi-Fi off, then true
await rig.restart(); await me.reopen()             // quit and open again, same state
Object.assign(rig.services.signedIn, { mailbox: "quiet", email: "sam@riverastudio.dev" }) // whose Gmail the next sign-in is: "quiet", "newsletters", "busy", or undefined for the usual
await rig.cloud.rested(rig.account)                // the home's full allowance of messages again, as after a quiet minute
await rig.cloud.crash()                            // the Brain and jarvis-keys die where they stand and start again on what they had stored
await me.click("Connect Gmail"); await me.signInPage("allow")
await startRig({ code: { signedIn: true } })       // the real Code engine; true alone starts signed out of ChatGPT
rig.panel.folder = "/path/to/repo"                 // what the folder panel returns; null cancels. A small project by default
rig.panel.allow = false                            // the answer to Code's confirmation panels; rig.panel.asked has their text
await rig.mac.code.signIn()                        // finish the ChatGPT page Code opened; { deny: true } declines
await rig.mac.code.kill("codex")                   // or "t3", "helper", "bridge" (the app itself)
rig.services.outbox                                // every email that would have gone out
rig.mac.frames, rig.mac.pageFrames                 // everything said to the Brain and to the page
rig.model.override = (body) => "Exact words"       // make the model say this
rig.model.override = () => [{ tool, args, id }]    // or call these tools at once; id is optional
```

The Brain runs with the variables in `brain/wrangler.toml`, plus sign-out and the invented keys. Turn on what is off there with `brainVars`: request receipts need `{ REQUEST_RECEIPTS: "on", PC_SIGN_IN: "on" }`.

With `startRig({ core: true })` or `REMY_RIG_CORE=on` the Brain's `CORE` is on. `startRig({ next: true })` or `REMY_RIG_NEXT=on` also turns on the Mail view and mail judging, and passes `mail.*` to the Brain. `rig.mac.ask({ type: "core.get", query: { op: "open" } })` sends a message as the page would and returns the frame that answers it (`docs/core-protocol.md`).

With `core`, `rig.mac.runner = new Runner(rig.mac)` (`lib/runner.mjs`) makes the Mac a device that takes coding runs, before it connects.

With `startRig({ phone: true })` Remy has a phone number: he is signed in as the owner, the phone and its storage are there for that run, and Twilio and the voice are stand-ins (`lib/phone.mjs`). `rig.phone.twilio.dial(number)` calls Remy, `rig.phone.live.next()` is the voice that answers, and `storeModel(rig, steps)` scripts a call to a store. Remy calls stores only from 9 to 8 where they are, so with a phone the rig, both Workers, their alarms and the browser all start at 11 on the same Tuesday morning in San Francisco (`lib/clock.mjs`), whenever it really runs.

Code options (`editing`, `slowSeconds`, `idleExitSeconds`, `folder`...) and the words that steer its fake Codex are in `code/README.md`. The first run with `code` takes a few minutes to build it; without `code` nothing of it is built or started.

A request the model has no script for gets an answer that says so, so a missing script never looks like a Remy bug.
