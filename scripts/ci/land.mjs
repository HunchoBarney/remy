// Tests several pull requests together, so they can land as one instead of one CI run at a time. See README.md.
//   scripts/land 512 515 518          build the batch and open its pull request
//   scripts/land --dry-run 512 515    only say what would go in
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const FIELDS = "number,title,state,isDraft,baseRefName,headRefOid,statusCheckRollup,isCrossRepository"

/**
 * Why a pull request can't go in a batch, or undefined. One still waiting for a runner can: the batch runs every check
 * its own files need, so nothing lands untested. One known to fail would only fail the batch.
 */
export function refuses(pr) {
  if (pr.state !== "OPEN") return `is ${pr.state.toLowerCase()}`
  if (pr.isDraft) return "is a draft"
  if (pr.baseRefName !== "main") return `goes into ${pr.baseRefName}, not main`
  if (pr.isCrossRepository) return "comes from a fork"
  // A rerun adds a second result under the same name; the last one started counts.
  // Actions reports a name and a conclusion; other apps can report a context and a state. `checks` only sums up the
  // others: it also fails for a run that was replaced, or a Mac that never came, and the batch tests those again.
  const latest = new Map()
  for (const c of pr.statusCheckRollup.filter((c) => c.name !== "checks").toSorted((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""))) latest.set(`${c.workflowName} ${c.name ?? c.context}`, c)
  const failed = [...latest.values()].filter((c) => ["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"].includes(c.conclusion || c.state)).map((c) => c.name ?? c.context)
  if (failed.length) return `fails ${failed.join(", ")}`
  if (!latest.size) return "has no result from CI yet"
}

const text = (done) => (done.stderr || done.stdout || "").trim()

/**
 * Merges each pull request's exact head, in order, into a new branch from main. One that conflicts is left out, and
 * the rest go on. Real merge commits, so GitHub marks each pull request merged when the batch lands.
 */
export function build({ prs, branch, git }) {
  const taken = [], left = prs.map((pr) => [pr, refuses(pr)]).filter(([, no]) => no)
  for (const pr of prs) {
    if (left.some(([other]) => other === pr)) continue
    // Merging this one would bring in everything it was built on.
    const inside = left.find(([other]) => other.state === "OPEN" && git("merge-base", "--is-ancestor", other.headRefOid, pr.headRefOid).status === 0)
    if (inside) { left.push([pr, `contains #${inside[0].number}, which is left out`]); continue }
    const merged = git("merge", "--no-ff", "-m", `Merge #${pr.number}: ${pr.title}`, pr.headRefOid)
    if (merged.status === 0) { taken.push(pr); continue }
    const files = git("diff", "--name-only", "--diff-filter=U").stdout.trim().split("\n").filter(Boolean)
    git("merge", "--abort")
    left.push([pr, files.length ? `conflicts with main or an earlier one here, in ${files.join(", ")}` : `could not be merged: ${text(merged)}`])
  }
  return { branch, taken, left }
}

export function describe({ taken, left }) {
  return ["These pull requests, merged in this order and checked together:", "", ...taken.map((pr) => `- #${pr.number} at ${pr.headRefOid.slice(0, 7)}: ${pr.title}`),
    ...(left.length ? ["", "Left out:", ...left.map(([pr, why]) => `- #${pr.number} ${why}`)] : []),
    "", "Land it with **Create a merge commit**, not squash. GitHub then marks each one merged, and main reuses this run's results. A pull request pushed to since then stays open with its new commits.",
    "", "If a check fails here but passed on each one alone, two of them don't work together. Build a batch without the likely one, or two smaller batches."].join("\n")
}

function run(command, args, cwd) { return spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 }) }
function must(done, what) { if (done.status !== 0) throw new Error(`${what}: ${text(done)}`); return done.stdout.trim() }

function main(args) {
  const dry = args.includes("--dry-run"), numbers = args.filter((a) => /^#?\d+$/.test(a)).map((a) => a.replace("#", ""))
  if (!numbers.length) throw new Error("Usage: scripts/land [--dry-run] <pull request number> ...")
  const root = must(run("git", ["rev-parse", "--show-toplevel"]), "Not in a repository")
  const prs = numbers.map((n) => JSON.parse(must(run("gh", ["pr", "view", n, "--json", FIELDS], root), `Could not read #${n}`)))
  must(run("git", ["fetch", "-q", "origin", "main", ...prs.map((pr) => `refs/pull/${pr.number}/head`)], root), "Could not fetch")
  const branch = `land/${prs.map((pr) => pr.number).join("-")}-${Date.now().toString(36)}`
  // A worktree of its own, so your checkout and its changes are left alone.
  const folder = mkdtempSync(join(tmpdir(), "remy-land-"))
  must(run("git", ["worktree", "add", "-q", "--detach", folder, "origin/main"], root), "Could not make a worktree")
  try {
    const batch = build({ prs, branch, git: (...a) => run("git", a, folder) })
    console.log(describe(batch))
    if (dry || !batch.taken.length) return
    must(run("git", ["push", "-q", "origin", `HEAD:refs/heads/${branch}`], folder), "Could not push")
    console.log("\n" + must(run("gh", ["pr", "create", "--base", "main", "--head", branch, "--title", `Land ${batch.taken.map((pr) => "#" + pr.number).join(", ")}`, "--body", describe(batch)], root), "Could not open the pull request"))
  } finally {
    run("git", ["worktree", "remove", "--force", folder], root)
    rmSync(folder, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)) } catch (error) { console.error(error.message); process.exitCode = 1 }
}
