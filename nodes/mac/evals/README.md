# Real-Mac task eval

Everyday asks sent as words into a real Remy node, which works with Remy's real brain and the Mac's real apps. Each
trial is graded by reading the apps' own state (Calendar, Reminders, Notes, files, settings, Mail), never by taking
Remy's word for it. Where brain/evals scores the agent loop against fake apps, this one scores the whole product on a Mac.

```sh
evals/build-node.sh                         # once: builds "Remy Eval.app" (debug, ad-hoc signed) in ~/remy-eval
evals/run.sh --grant                        # once per build, with the owner at the Mac: invite code, then every prompt
evals/run.sh --label first-pass             # 10 tasks x 3 trials
evals/run.sh --only note-edit,file-edit --trials 1          # some tasks
node --test evals/metrics.test.ts           # the unit tests
```

## How it runs

- **The node** is a debug Remy started with `--eval <dir>` (Sources/Remy/EvalHarness.swift). It is its own app
  (`com.karanvirkang.remy.eval`), with its own permissions, jarvis-keys install, device key and request log. Its Keychain
  accounts are `eval-install-token` and `eval-device-key`, distinct from the installed app's. No microphone,
  wake word, Live voice or Home window: each request goes to the brain exactly as Live's words would. The eval talks to it
  through two files: commands in, events out. Its install must be signed in to an account of its own, with an invite code
  from the owner typed at `--grant`. The runner redeems the code directly over HTTPS, without writing it to a file or
  passing it to a subprocess. This sign-in flow and existing unkeyed eval installs require the brain to admit unkeyed
  devices. The runner refuses to send test requests in the owner's home, where they could change his connected apps and
  memory.
- **The tasks** (tasks.ts) are seeded: each trial gets its own made-up person, day, time and values, and everything it
  makes or reads carries that person's name, so checks see only the eval's fixtures and cleanups remove only them. Fixtures
  live in a "Remy Eval" calendar, Reminders list and Notes folder, and in ~/RemyEval.
- **A trial** cleans up leftovers, sets up its fixture, says the request, answers a confirm with yes (or no, where the task
  says so) and a clarifying question with a plain answer, waits for Remy's last reply (5 minutes at most, then stops the
  run), checks the state, and cleans up.
- **Scores** (metrics.ts): pass@1 with a Wilson interval, pass^k (the chance that k fresh trials of a task all pass,
  averaged over tasks), and the false "done" rate: trials where Remy's last word was a plain done and the check failed,
  over all trials where it said done. Per run: retries (a repeated call, or a call after the same tool failed), corrections
  (answers to clarifying questions), stops (timeouts and runs the brain flagged stuck) and confirms. A fixture or check
  that fails is an infra error and is left out of every rate.
- **Cost.** jarvis-keys' usage answer has no money in it (tier, Live seconds, a task limit), so results.json keeps it
  raw and the brain's per-home counter is the record: `node scripts/admin.mjs usage` lists the eval account's cents for
  the UTC day. The eval account's home is a tester home, which the brain refuses past BETA_HOME_DAILY_CENTS (200) a day;
  the run stops when Remy says the limit was reached and scores nothing after it.

The Notes `note-create` check expects exactly one matching record with the exact requested title and a standalone
digit code or explicit gate-code declaration. `Note:`, `Reminder:`, and `Gate update:` are neutral labels; other
labels do not turn their contents into a declaration. Ancillary text can explain how or when to use the code, but
an ambiguous code assertion, competing number, revocation, negation, or conflicting destination fails the check.
This is a conservative fixture check, not general prose grading or installed Notes evidence.

## Coverage on the typed path: typing in every app, and everything a trackpad does

typed.ts runs the hands-free coverage tasks in coverage.ts (KAR-423, KAR-434) against the installed, signed Remy, with
no eval node, no new grants and no Apple Events. Each request is typed into Remy's own Chat window and starts with
`[eval <label>]`; fixtures and checks run from outside Remy through host.ts and ax.js (Accessibility, synthesized
input, the window list, on-device OCR and the active Space), using only the Accessibility, Screen Recording and Input
Monitoring access of the process that runs the eval. Results add table.md, labelled "typed path": one row per app or
action, its trials, the first failing step (skipped, setup, request, check, clipboard, cleanup or stopped) with why,
and each focused-typing call's route and verification from Remy's request log.

```sh
evals/typed.sh --discover                                   # the shape of Remy's windows, to find its Chat field
evals/typed.sh --fixtures-only --label cov-fixtures          # setup, check and cleanup for every row, no requests
REMY_CHAT_FIELD='{"role":"AXTextArea"}' evals/typed.sh --label cov-0.1.7
evals/typed.sh --cleanup cov-0.1.7                           # finish what a stopped run left, once the Mac is idle again
```

- **Scratch only.** The eval's own Notes note, TextEdit documents, files and folders in ~/RemyEval, unsent compose
  windows, blank local web forms and a Capy thread the eval owns (`REMY_EVAL_CAPY_URL`, `REMY_EVAL_CAPY_TITLE`).
  Rows that would send, save to a connected service or need the owner's account (Reminders, Gmail, Docs, Spotify
  search, Discord, Slack, WhatsApp, Notion) are listed and skipped, as are apps that aren't installed.
- **Stops.** The run starts only on Remy 0.1.7 or later, on power, with 5 GB free and 15 minutes of idle, under the
  desktop lock. watch.py stops it at the first keyboard, mouse or trackpad event from a person, before any further
  input; `--cleanup` finishes the rest later. Any Remy tool outside the screen and keyboard set, Return pressed in
  Messages, Mail or Capy, or a reply naming a connected service stops it too.
- **Clipboard.** Each trial keeps the person's clipboard in memory and puts it back; a typing row that changed it fails.
- **Afterwards.** requests.json lists the run's own requests (all tagged), for removing them from Remy's history and
  memory.

## Where it runs

On the host, run.sh holds the desktop lock (the file scripts/with-desktop-lock.py takes in macos_gaze_voice_cua_v1) for
the whole run. It starts only when the Mac has been idle for `--idle` seconds (120), is on power and has 5 GB
free, and it pauses when someone touches the Mac between trials. The apps it opens are the owner's own, but only the
fixtures change. The setting task flips volume or dark mode and puts it back.

lume.sh runs the same thing in a throwaway clone of a golden Lume VM, which is the clean way and the plan for a Mac with
the room (8 GB of free RAM and about 50 GB of disk per guest). The mail task needs a Mail account that is only a test
account, so it runs only with `--with mail`, in a VM.

## Nightly (proposed, not installed)

A LaunchAgent at 2:30 am that runs `evals/run.sh --wait-idle 120 --label nightly-$(date +%F)`: it waits up to two
hours for 120 s of idle, needs AC power, and skips the night otherwise.

## Portable outcome observer (KAR-478 / KAR-434)

Run `npm test` from this directory with Node 24. The observer checks an unsent form, a Notes stand-in and the return to the original tab. It compares the complete name field before leaving and after returning, checks the other fields and the fixture's mutation and submit counters, and requires continuous fixture input evidence. A missing read or a gap fails the check; a matching title or a reply from Remy cannot pass it.

The portable controls supply in-memory observations using the existing local form's fields. They do not launch or drive a browser, Notes or Remy, use an account or a provider, or monitor physical inputs. These checks validate the observer only. The typed Mac runner is unchanged; signed spoken acceptance and installed readback remain separate.

For the signed-session evidence bridge, see [the scratch-form run sheet](SIGNED-FORM.md).
