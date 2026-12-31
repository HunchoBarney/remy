# Checks

One command runs what your change needs, on Linux or a Mac, and CI runs the same thing:

```sh
scripts/check              # what your change affects, compared with origin/main, committed or not
scripts/check brain home   # only these
scripts/check --plan       # say what would run, and why something wouldn't
scripts/check --all        # everything this machine can run
scripts/check --force      # ignore results kept from earlier runs
scripts/check --base main  # compare with something else
```

It needs Node 24, plus Python 3.12 for `release-version` and `test-isolation`. A check that needs something you don't have
(the Mac app's `swift` needs a Mac) is named as left for CI, never counted as passed. Failures print here; every
check's full output is in `.git/remy-checks/logs/`.

One brain test file: `corepack pnpm test test/calendar.test.ts` in `brain/`.

## How it decides

`checks.mjs` lists each check, what it reads (`inputs`) and its steps. That entry and the inputs are hashed together. If that
hash is the same as on the base, the check isn't affected. If a run already passed with that hash, the check isn't
repeated: on your machine for as long as the checkout exists, and on GitHub for 30 days, on any branch. So a pull request that
passed isn't tested again on main, and a second push repeats only what it touched.

On GitHub the proof is a `ci.yml` run of main, or of a branch in this repository that a person pushed, whose job for that check
succeeded and recorded that hash. Forks and Dependabot can't provide it. A failed rerun takes it back.

This is only safe while `inputs` lists everything a check reads. `check.test.mjs` fails when code imports a file
outside its check's inputs. It can't see a file opened by a path built at run time, so list those by hand. A check also reads every
file directly in its folder or one above it, except Markdown, because tools look there for settings. Symbolic links aren't
allowed, because Git records where one points and not what is there. Every check
also runs on main once a day whatever changed, and a change to these scripts or to `ci.yml` runs them all. A change
to `checks.mjs` repeats only the checks whose entries it changed.

Macs are the scarce runners, so a Mac check waits while a pull request is a draft, and a check marked `afterMerge` runs on
main and in batches rather than on each pull request.

On GitHub, `plan` picks the checks, each runs as its own job, and `checks` passes only if they all did. Require `checks`
and nothing else.

On main, a newer commit takes the place of one still waiting, whose run then shows as cancelled: it was never tested on its own.

### Coding adapters

A change to the Brain inputs shared with Home's real Core, its lockfile or the shared runner fixture selects
`runner-core` and `code-server-core`. The plan compares the PR merge tree with its first parent. Normal input-hash
reuse applies: check the plan for prior passes, or check both job logs and their checkout SHAs when they ran.
Brain tests and unrelated Worker code don't select the adapters. Top-level settings, the whole Core directory and
the adapter's vendored T3 workspace are conservative inputs.

- `scripts/check runner-core --force` (Node 24): Core and file-transfer tests, without the optional Codex binary.
  Two binary-only cases skip. The scripted tests run the real Core.
- `scripts/check code-server-core --force` (Node 26.14.0 and Corepack): build T3 and the adapter, then run
  `core.e2e.test.mjs` and `core-left.test.mjs` with the bundled Core and a stand-in for Codex.

CI runs these on Linux. They don't build release helpers or replace the full runner and code-server workflows.
The browser journeys through Code are separate from these and `journeys`: use `cd e2e && npm run test:code`
on the [Code rig](../../e2e/code/README.md).

## Linters and the size limit

`scripts/lint` reads the code of the Brain, Home, the Mac app, the coding helper and the runner, and fails a change that
makes it worse. CI runs it while planning, in a few seconds. It never formats anything and has no opinion on style: every
rule in `lint/oxlint.json` (TypeScript) and `lint/swiftlint.yml` (Swift) is there because breaking it loses an error, ends
the app, shows something stale or is plainly a mistake.

A file may have 1,000 lines and a function 150. Comments and blank lines are free, and a line over 120 characters counts
as more than one. What was already longer, and how often each rule was already broken in each part, is in
`lint/baseline.json`. Those numbers only go down.

| It says | Do this |
| --- | --- |
| A file or function grew too far | Put the new code in a file or function of its own, or move something else out. |
| A part has one more problem than it may | Fix it at the line it names, or fix an old one of the same kind. |
| This makes the code better | `scripts/lint --update`, and commit `baseline.json`. |
| `baseline.json` conflicts | Take main's version, finish the merge, then `scripts/lint --update` and commit that. |

Text in Home has four sizes: 22, 15, 13 and 12 px, called `text-display`, `text-lead`, `text-body` and `text-small`.
`text-size` in the baseline counts every other size, in classes, styles and CSS. Letters that belong to a picture, like
initials, are sized with it in `cqw` or `em`, which the check leaves alone.

A change is only blamed for what it makes worse itself. Moving or splitting something long is fine while the parts
together are no further over the limit than before. A comment that turns the linter off counts as a problem too. A batch
from `scripts/land` isn't asked to write down improvements. A branch called `revert-…`, as GitHub names them, brings its
own numbers, so look at them in the review, and land it by itself rather than in a batch. For now a file may still go 5%
over its number, and a function 10% or 40 lines, all changes together, so that work already under way when the limits
came can land. `ROOM` in `lint/lint.mjs` holds that. Set it to 0 once that work is in.

To change a rule, a limit or a version, do it in a pull request without other code: change it, delete `baseline.json` and run
`scripts/lint`, which writes a new one. The review sees every number that moved.

## Adding or speeding up a check

| Field | Meaning |
| --- | --- |
| `inputs` | Files and folders (ending in `/`) it reads. `!` leaves one out. |
| `cwd`, `node`, `python` | Where it runs and what CI installs first |
| `install` | Runs only when the package files, their settings or Node changed |
| `uses` | Other checks whose packages it needs installed too |
| `testFiles` | For a partial suite, the test entry points used by both the command and the import audit. Helpers and transitive imports are still checked. |
| `steps` | A list of steps. Commands inside one step run side by side. |
| `cores` | How much of the machine it uses, so checks don't starve each other |
| `inPlan` | Quick enough that CI runs it while planning, without a runner of its own |
| `os`, `needs` | Where it can run. `os: "macos"` uses a Mac runner, which is the scarce kind: put work on Linux if it can run there. |
| `afterMerge` | Why this can wait for main instead of running on each pull request |
| `base` | It compares with the base commit, so results are never reused |
| `buildCache` | A Swift build that CI continues from the last one on main |

`{ nodeTests, split }` runs `node:test` files through `node-tests.mjs`. A file in `split` is shared between that many
processes, and the check fails unless together they ran every test once. Write top-level `test()` calls, not `describe`. It also fails a file that finishes but
doesn't exit, naming the timer that holds it, and a test that never ends.

## Flaky tests

A failing file is run a second time only to tell you whether it is flaky. The check still fails. If the flake isn't
yours, add the test to `quarantine.json`:

```json
{ "check": "brain", "file": "test/calendar.test.ts", "test": "the test's exact name", "issue": "KAR-123", "since": "2026-12-21", "until": "2026-12-28" }
```

A quarantined test still runs and is reported, but can't fail the check. The entry stops working after `until`, at
most 14 days on, so the test has to be fixed, and a check with a quarantined test is never reused. For Swift, leave out
`file`; `test` is a pattern `swift test --filter` accepts.

## Landing several pull requests at once

```sh
scripts/land --dry-run 512 515 518   # what would go in, and why something wouldn't
scripts/land 512 515 518             # build the batch and open its pull request
```

This merges each one's exact head, in the order given, into a new `land/…` branch from main and opens a pull request for
it. CI checks the combination once, including the Mac checks, so ten changes to the Mac app need one Mac run instead of
ten. One that conflicts, fails CI, is a draft or doesn't go into main is left out and named.

Land the batch with **Create a merge commit**. GitHub then marks each one merged, and main reuses the batch's results.
Squashing it would leave them all open. If the batch fails though each one passed alone, two of them don't work
together: make two smaller batches to find which.

This is what a merge queue does, by hand. GitHub's own queue needs the repository to belong to an organization,
and `ci.yml` would then also have to run on `merge_group`.
