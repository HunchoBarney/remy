import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { build, describe, refuses } from "./land.mjs"

const pr = (number, over = {}) => ({ number, title: `Change ${number}`, state: "OPEN", isDraft: false, baseRefName: "main", isCrossRepository: false,
  statusCheckRollup: [{ workflowName: "CI", name: "brain", conclusion: "SUCCESS", startedAt: "2026-12-21T10:00:00Z" }], ...over })
const check = (conclusion, startedAt, name = "swift") => ({ workflowName: "CI", name, conclusion, startedAt })

test("only an open pull request into main that isn't failing goes in", () => {
  assert.equal(refuses(pr(1)), undefined)
  assert.equal(refuses(pr(1, { statusCheckRollup: [check("", "2026-12-21T10:00:00Z"), check("SKIPPED", "", "home")] })), undefined)
  assert.equal(refuses(pr(1, { statusCheckRollup: [check("CANCELLED", "2026-12-21T10:00:00Z"), check("FAILURE", "2026-12-21T10:01:00Z", "checks")] })), undefined)
  assert.match(refuses(pr(1, { isDraft: true })), /draft/)
  assert.match(refuses(pr(1, { state: "MERGED" })), /merged/)
  assert.match(refuses(pr(1, { baseRefName: "other" })), /goes into other/)
  assert.match(refuses(pr(1, { isCrossRepository: true })), /fork/)
  assert.match(refuses(pr(1, { statusCheckRollup: [] })), /no result/)
  assert.match(refuses(pr(1, { statusCheckRollup: [check("FAILURE", "2026-12-21T10:00:00Z")] })), /fails swift/)
  assert.match(refuses(pr(1, { statusCheckRollup: [check("SUCCESS", "2026-12-21T10:00:00Z"), { context: "deploy", state: "ERROR", startedAt: "2026-12-21T10:00:00Z" }] })), /fails deploy/)
})

test("a rerun's result replaces the first one", () => {
  assert.equal(refuses(pr(1, { statusCheckRollup: [check("SUCCESS", "2026-12-21T11:00:00Z"), check("FAILURE", "2026-12-21T10:00:00Z")] })), undefined)
  assert.match(refuses(pr(1, { statusCheckRollup: [check("FAILURE", "2026-12-21T11:00:00Z"), check("SUCCESS", "2026-12-21T10:00:00Z")] })), /fails swift/)
})

test("a batch keeps each exact head, and leaves out only what conflicts", () => {
  const folder = mkdtempSync(join(tmpdir(), "remy-land-test-"))
  const git = (...args) => spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: folder, encoding: "utf8" })
  const commit = (file, content) => { writeFileSync(join(folder, file), content); git("add", "."); git("commit", "-qm", `${file} ${content}`); return git("rev-parse", "HEAD").stdout.trim() }
  try {
    git("init", "-qb", "main")
    commit("shared", "start")
    const head = (number, file, content) => { git("checkout", "-qb", `pr${number}`, "main"); return pr(number, { headRefOid: commit(file, content) }) }
    const prs = [head(1, "shared", "one"), head(2, "shared", "two"), head(3, "other", "three")]
    const failing = { ...head(4, "fourth", "four"), statusCheckRollup: [check("FAILURE", "2026-12-21T10:00:00Z")] }
    git("checkout", "-qb", "pr5", "pr4")
    const onTop = pr(5, { headRefOid: commit("fifth", "five") })
    git("checkout", "-q", "--detach", "main")
    const batch = build({ prs, branch: "land/x", git })
    assert.deepEqual(batch.taken.map((p) => p.number), [1, 3])
    assert.deepEqual(batch.left.map(([p]) => p.number), [2])
    assert.match(batch.left[0][1], /conflicts.*shared/)
    for (const taken of batch.taken) assert.equal(git("merge-base", "--is-ancestor", taken.headRefOid, "HEAD").status, 0)
    assert.equal(git("status", "--porcelain").stdout, "")
    const stacked = build({ prs: [onTop, failing, prs[2]], branch: "land/y", git })
    assert.deepEqual(stacked.left.map(([p, why]) => [p.number, why]), [[4, "fails swift"], [5, "contains #4, which is left out"]])
    assert.notEqual(git("merge-base", "--is-ancestor", failing.headRefOid, "HEAD").status, 0)
    assert.match(describe(batch), /#2 conflicts/)
  } finally { rmSync(folder, { recursive: true, force: true }) }
})
