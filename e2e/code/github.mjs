// GitHub on this machine: its Git address, played by Git's own web server, and the part of its API that pull requests
// need. Only its one invented token gets in.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

export async function startGitHub() {
  const token = "rig-" + randomUUID();
  const repositories = new Map();
  /** What GitHub has, for a test to read or change: pull requests by GraphQL's names, and what was asked of it. */
  const hub = { pulls: [], comments: [], calls: [] };

  const all = (nodes) => ({ nodes, pageInfo: { hasNextPage: false, hasPreviousPage: false } });
  const shown = (pull) => ({
    url: "https://github.test/rig-person/" + pull.name + "/pull/" + pull.number, isCrossRepository: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
    reviewDecision: null, reviewRequests: { totalCount: 0 }, reviewThreads: all([]), ...pull,
    headRefOid: pull.state === "OPEN" ? git(repositories.get("rig-person/" + pull.name), "rev-parse", pull.headRefName) : pull.headRefOid,
    commits: { nodes: [{ commit: { statusCheckRollup: pull.checks ?? null } }] },
  });
  const query = ({ query: asked, variables: { name, branch, number } }) => {
    const mine = hub.pulls.filter((pull) => pull.name === name);
    const repository = { defaultBranchRef: { name: "main" }, squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: false };
    const one = mine.find((pull) => pull.number === number);
    if (asked.includes("comments(last")) repository.pullRequest = one ? { comments: all(hub.comments), reviews: all([]), reviewThreads: all([]) } : null;
    else if (number !== undefined) repository.pullRequest = one ? shown(one) : null;
    else repository.pullRequests = { nodes: mine.filter(({ headRefName }) => headRefName === branch).reverse().map(shown) };
    return [200, { data: { repository } }];
  };
  const answer = (method, path, body) => {
    if (path === "/graphql") return query(body);
    hub.calls.push([method, path, body]);
    const [, name, number, merge] = /^\/repos\/rig-person\/([^/]+)\/pulls(?:\/(\d+)(\/merge))?$/.exec(path) ?? [];
    const bare = repositories.get("rig-person/" + name);
    if (!bare) return [404, { message: "Not Found" }];
    if (method === "POST" && !number) {
      if (git(bare, "rev-list", "--count", body.base + ".." + body.head) === "0") return [422, { message: "No commits between " + body.base + " and " + body.head }];
      hub.pulls.push({ name, number: hub.pulls.length + 1, title: body.title, body: body.body, isDraft: body.draft, state: "OPEN", headRefName: body.head, baseRefName: body.base, updatedAt: new Date().toISOString() });
      return [201, {}];
    }
    const pull = hub.pulls.find((other) => other.name === name && other.number === Number(number));
    if (method !== "PUT" || !merge || !pull) return [404, { message: "Not Found" }];
    const head = git(bare, "rev-parse", pull.headRefName);
    if (body.sha !== head) return [409, { message: "Head branch was modified." }];
    const base = git(bare, "rev-parse", pull.baseRefName);
    const tree = git(bare, "merge-tree", "--write-tree", base, head);
    const sha = git(bare, "-c", "user.name=rig-person", "-c", "user.email=person@example.invalid", "commit-tree", tree, "-p", base, "-m", pull.title + " (#" + pull.number + ")");
    git(bare, "update-ref", "refs/heads/" + pull.baseRefName, sha, base);
    Object.assign(pull, { state: "MERGED", headRefOid: head, updatedAt: new Date().toISOString() });
    return [200, { sha, merged: true }];
  };
  const server = createServer(async (request, response) => {
    const { authorization = "" } = request.headers;
    const url = new URL(request.url, "http://github");
    if (url.pathname.startsWith("/api/")) {
      let body = "";
      for await (const chunk of request) body += chunk;
      let status = 401, reply = { message: "Bad credentials" };
      if (authorization === "Bearer " + token) try { [status, reply] = answer(request.method, url.pathname.slice("/api".length), JSON.parse(body)) } catch (error) { [status, reply] = [500, { message: String(error) }]; }
      return response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(reply));
    }
    const [, owner, name, path] = /^\/([^/]+)\/([^/]+?)(?:\.git)?(\/.*)$/.exec(url.pathname) ?? [];
    const bare = repositories.get(owner + "/" + name);
    if (!bare || Buffer.from(authorization.replace(/^Basic /, ""), "base64").toString().split(":")[1] !== token) {
      request.resume();
      return response.writeHead(authorization ? 403 : 401, { "www-authenticate": 'Basic realm="rig"' }).end();
    }
    const child = spawn(join(git(dirname(bare), "--exec-path"), "git-http-backend"), {
      env: {
        PATH: process.env.PATH, HOME: dirname(bare), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: dirname(bare), GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: "/" + basename(bare) + path, QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers["content-type"] ?? "", REMOTE_USER: owner, REMOTE_ADDR: "127.0.0.1",
        ...(request.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: request.headers["content-encoding"] } : {}),
      },
    });
    child.stdin.on("error", () => {});
    request.pipe(child.stdin);
    const out = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.once("close", () => {
      const all = Buffer.concat(out);
      const end = all.indexOf("\r\n\r\n");
      if (end < 0) return response.writeHead(500).end();
      const { Status = "200", ...headers } = Object.fromEntries(all.subarray(0, end).toString().split("\r\n").map((line) => line.split(": ")));
      response.writeHead(Number(Status.split(" ")[0]), headers).end(all.subarray(end + 4));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    token, hub,
    /** Puts a makeRepo project's origin here, as rig-person's repository of the same name. */
    publish({ path, origin }) {
      const name = basename(origin).replace(/(\.origin)?\.git$/, "");
      git(origin, "config", "http.receivepack", "true");
      repositories.set("rig-person/" + name, origin);
      git(path, "remote", "set-url", "origin", "http://127.0.0.1:" + server.address().port + "/rig-person/" + name + ".git");
    },
    close() { server.closeAllConnections(); server.close(); },
  };
}
