// A stand-in for GitHub's API, which knows one repository with real Git behind it.
import assert from "node:assert/strict";
import { git } from "./repos.mjs";

/** What GitHub has. Its `api` is for a `gitServer` in front of `bare`. */
export const gitHub = (bare) => {
  const hub = { pulls: [], comments: [], reviews: [], threads: [], squash: true, merge: true, rebase: false, name: "thing", calls: [], reads: 0, refuse: undefined, site: "http://github.test" };
  // Lists as GitHub gives them: a hundred forward or some backward from a cursor, which here is a position.
  const threads = (all, after = 0) => ({ nodes: all.slice(after, after + 100), pageInfo: { hasNextPage: all.length > after + 100, endCursor: after + 100 } });
  const last = (all, count, before = all.length) => ({ nodes: all.slice(Math.max(0, before - count), before), pageInfo: { hasPreviousPage: before > count, startCursor: Math.max(0, before - count) } });
  const states = (nodes, kind) => nodes.filter(({ __typename }) => __typename === kind).map(({ status, state }) => ({ state: state ?? status, count: 1 }));
  const rollup = (checks) => checks ? { ...checks, contexts: { checkRunCountsByState: states(checks.contexts.nodes, "CheckRun"), statusContextCountsByState: states(checks.contexts.nodes, "StatusContext"), ...checks.contexts } } : null;
  const node = ({ unresolved, ...pull }) => ({ url: `${hub.site}/${pull.number}`, body: "", isDraft: false, isCrossRepository: false, state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null, reviewRequests: { totalCount: 0 }, updatedAt: "2026-01-01T00:00:00Z", additions: 1, deletions: 0, changedFiles: 1, files: { nodes: [{ path: "x.txt", additions: 1, deletions: 0, changeType: "ADDED" }] }, newest: { totalCount: 1, nodes: [{ commit: { oid: pull.headRefOid, messageHeadline: "x", author: { name: "He" } } }] }, reviewThreads: threads([]), commits: { nodes: [{ commit: { statusCheckRollup: rollup(pull.checks) } }] }, ...pull, ...(unresolved === undefined ? {} : { reviewThreads: threads(unresolved) }) });
  hub.api = async (method, path, body) => {
    if (path === "/graphql") {
      hub.reads++;
      hub.onRead?.(body);
      assert.deepEqual([body.variables.owner, body.variables.name], ["someone", hub.name]);
      const { number, after, ...before } = body.variables;
      const repository = { defaultBranchRef: { name: "main" }, squashMergeAllowed: hub.squash, mergeCommitAllowed: hub.merge, rebaseMergeAllowed: hub.rebase };
      const numbered = hub.pulls.find((pull) => pull.number === number);
      if (after !== undefined && number !== undefined) return [200, { data: { repository: { pullRequest: { reviewThreads: threads(numbered.unresolved, after) } } } }];
      if (body.query.includes("$threads")) return [200, { data: { repository: { pullRequest: { comments: last(hub.comments, 100, before.comments ?? undefined), reviews: last(hub.reviews, 100, before.reviews ?? undefined), reviewThreads: last(hub.threads, 50, before.threads ?? undefined) } } } }];
      if (number !== undefined) return [200, { data: { repository: { ...repository, pullRequest: numbered ? node(numbered) : null } } }];
      const nodes = hub.pulls.filter(({ headRefName }) => headRefName === body.variables.branch).map(node).reverse();
      if (body.query.includes("$base")) {
        const { head, base } = body.variables;
        const [there, onto] = [head, base].map((ref) => git(bare, "for-each-ref", "--format=%(objectname)", ref));
        return [200, { data: { repository: { ...repository, head: there ? { target: { oid: there } } : null, base: onto ? { name: base.replace("refs/heads/", "") } : null, pullRequests: threads(nodes, after ?? 0) } } }];
      }
      return [200, { data: { repository: { ...repository, pullRequests: { nodes } } } }];
    }
    hub.calls.push([method, path, body]);
    if (hub.refuse) return hub.refuse;
    if (method === "PUT") hub.onMerge?.();
    if (method === "POST") {
      const [number, sha] = [hub.pulls.length + 1, git(bare, "rev-parse", body.head)];
      hub.pulls.push({ number, title: body.title, body: body.body, isDraft: body.draft, headRefName: body.head, headRefOid: sha, baseRefName: body.base });
      return [201, { number, html_url: `${hub.site}/${number}`, title: body.title, draft: body.draft, head: { sha }, base: { ref: body.base } }];
    }
    Object.assign(hub.pulls.find((pull) => path.endsWith(`/${pull.number}/merge`)), { state: "MERGED" });
    if (hub.lose) return hub.lose;
    return [200, { sha: "merge-commit", merged: true }];
  };
  return hub;
};
