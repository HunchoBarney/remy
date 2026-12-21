# Checks

One command runs what your change needs, on Linux or a Mac, and CI runs the same thing:

```sh
scripts/check              # what your change affects, compared with origin/main, committed or not
scripts/check brain home   # only these
scripts/check --plan       # say what would run, and why something wouldn't
scripts/check --all        # everything this machine can run
scripts/check --force      # ignore results kept from earlier runs
scripts/check --base main  # compare with something else
scripts/check --inputs swift   # the hash of the files a check reads
```

It needs Node 24, plus Python 3.12 for the two repository-wide checks. A check that needs something you don't have
(the Mac app's `swift` needs a Mac) is named as left for CI, never counted as passed. Failures print here; every
check's full output is in `.git/remy-checks/logs/`.

One brain test file: `corepack pnpm test test/calendar.test.ts` in `brain/`.

## How it decides

`checks.mjs` lists each check, what it reads (`inputs`) and its steps. A check's inputs are hashed together. If that
hash is the same as on the base, the check isn't affected. If a run already passed with that hash, the check isn't
repeated: on your machine for as long as the checkout exists, and on GitHub for 30 days, on any branch. So a pull request that
passed isn't tested again on main, and a second push repeats only what it touched.

This is only safe while `inputs` lists everything a check reads. `check.test.mjs` fails when code imports a file
outside its check's inputs. It can't see a file opened by a path built at run time, so list those by hand. Every check
also runs on main once a day whatever changed, and a change to these scripts or to `ci.yml` runs them all.

Macs are the scarce runners, so a Mac check waits while a pull request is a draft, and a check marked `afterMerge` runs on
main and in batches rather than on each pull request.

On GitHub, `plan` picks the checks, each runs as its own job, and `checks` passes only if they all did. Require `checks`
and nothing else.

## A Mac outside GitHub

When GitHub has no Macs to give, someone who can push here can run a Mac check on their own Mac and record the pass. In a
checkout of the pull request merged with main (`refs/pull/N/merge`), after the check passed:

```sh
gh api repos/HunchoBarney/remy/statuses/<the pull request's head commit> -f state=success -f context=mac/swift \
  -f description="$(scripts/check --inputs swift | cut -d' ' -f2-), Swift <version>"
```

Then rerun the pull request's CI run. `plan` finds the record and doesn't ask for a Mac. It counts only for exactly the
files that were tested, so a new push, or main changing something the check reads, needs a new pass. Record a failure
with `state=failure`: the newest result wins. main never relies on these, so GitHub's Mac still checks what lands.

This Mac pulls the work itself. Never register a personal computer as a GitHub Actions runner here: the repository is
public, so a stranger's pull request could run code on it.

## Adding or speeding up a check

| Field | Meaning |
| --- | --- |
| `inputs` | Files and folders (ending in `/`) it reads. `!` leaves one out. |
| `cwd`, `node`, `python` | Where it runs and what CI installs first |
| `install` | Runs only when one of its `lock` files, or Node, changed |
| `steps` | A list of steps. Commands inside one step run side by side. |
| `cores` | How much of the machine it uses, so checks don't starve each other |
| `inPlan` | Quick enough that CI runs it while planning, without a runner of its own |
| `os`, `needs` | Where it can run. `os: "macos"` uses a Mac runner, which is the scarce kind: put work on Linux if it can run there. |
| `afterMerge` | Why this can wait for main instead of running on each pull request |
| `base` | It compares with the base commit, so results are never reused |
| `buildCache` | A Swift build that CI continues from the last one on main |

`{ nodeTests, split }` runs `node:test` files through `node-tests.mjs`. A file in `split` is shared between that many
processes, and the check fails unless together they ran every test once. It also fails a file that finishes but
doesn't exit, naming the timer that holds it, and a test that never ends.

## Flaky tests

A failing file is run a second time only to tell you whether it is flaky. The check still fails. If the flake isn't
yours, add the test to `quarantine.json`:

```json
{ "check": "brain", "test": "the test's exact name", "issue": "KAR-123", "since": "2026-12-21", "until": "2026-12-28" }
```

A quarantined test still runs and is reported, but can't fail the check. The entry stops working after `until`, at
most 14 days on, so the test has to be fixed. For Swift, `test` is a pattern `swift test --filter` accepts.
