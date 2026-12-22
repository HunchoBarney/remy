// GitHub for HarnessRealHelperTests: one repository, `someone/thing`, over Git's own web server and the few API answers
// a task's pull request needs. Prints where it is, and goes on until its parent closes its input.
//   node github-stand-in.mjs <nodes/mac/CodeServer> <folder to work in>
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const [server, root] = process.argv.slice(2);
const { gitServer } = await import(join(server, "test/repos.mjs"));
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Replay", "-c", "user.email=replay@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
const repo = join(root, "github-project");
const bare = join(root, "github.git");
mkdirSync(repo);
git(repo, "init", "-q", "-b", "main");
git(repo, "commit", "-q", "--allow-empty", "-m", "first");
git(root, "clone", "-q", "--bare", repo, bare);
git(bare, "config", "http.receivepack", "true");

const github = await gitServer(root, bare, "not-a-real-token");
git(repo, "remote", "add", "origin", `http://${github.host}/someone/thing.git`);

const comments = [];
const merges = [];
let pull;
const list = (nodes) => ({ nodes, pageInfo: { hasNextPage: false, hasPreviousPage: false } });
const answer = (query, { number, branch }) => {
  if (query.includes("$threads")) return { pullRequest: { comments: list(comments), reviews: list([]), reviewThreads: list([]) } };
  const repository = { defaultBranchRef: { name: "main" }, squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: true };
  if (number !== undefined) return { ...repository, pullRequest: pull?.number === number ? pull : null };
  return { ...repository, pullRequests: { nodes: pull?.headRefName === branch ? [pull] : [] } };
};
github.api = async (method, path, body) => {
  if (path === "/graphql") return [200, { data: { repository: answer(body.query, body.variables) } }];
  if (path === "/repos/someone/thing/pulls") {
    pull = {
      number: 1, url: "https://github.test/someone/thing/pull/1", title: body.title, isDraft: false, isCrossRepository: false, state: "OPEN",
      headRefName: body.head, headRefOid: git(bare, "rev-parse", body.head), baseRefName: body.base, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
      reviewDecision: null, reviewRequests: { totalCount: 0 }, reviewThreads: list([]), commits: { nodes: [{ commit: { statusCheckRollup: null } }] }, updatedAt: "2026-01-01T00:00:00Z",
    };
    return [201, {}];
  }
  if (path === "/repos/someone/thing/pulls/1/merge") return merges.push(body.sha), (pull.state = "MERGED"), [200, { sha: "merged", merged: true }];
  // What the test changes on GitHub, and asks about it.
  if (path === "/test/change") return Object.assign(pull, body), [200, {}];
  if (path === "/test/comment") return comments.push(body), [200, {}];
  if (path === "/test/merges") return [200, merges];
  return [404, { message: "Not Found" }];
};
console.log(JSON.stringify({ host: github.host, repo }));
process.stdin.resume().on("end", () => process.exit());
