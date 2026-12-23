// Repositories shaped like the ones people really have, each made from scratch in a folder of its own.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "remy-person-"));
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

const PERSON = {
  PATH: process.env.PATH,
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

/** Git as the person runs it, with an empty home. */
export const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env: PERSON, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();

export const write = (root, files) => {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), content);
  }
};

export const plainRepo = (parent, name = "repo", init = []) => {
  const root = join(parent, name);
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", "main", ...init);
  write(root, { "README.md": "hello\n", "src/a.txt": "one\ntwo\nthree\n", ".gitignore": "node_modules/\n.env\n" });
  git(root, "add", ".");
  git(root, "commit", "-qm", "first");
  return root;
};

const configured = (...entries) => (parent) => {
  const root = plainRepo(parent);
  for (const [key, value] of entries) git(root, "config", key, value);
  return root;
};

const remoteOf = (parent) => {
  const seed = plainRepo(parent, "seed");
  git(seed, "commit", "-q", "--allow-empty", "-m", "second");
  const bare = join(parent, "remote.git");
  git(parent, "clone", "-q", "--bare", seed, bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  return bare;
};

const withSubmodule = (parent) => {
  const library = plainRepo(parent, "library");
  const root = plainRepo(parent);
  git(root, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library, "vendor/library");
  git(root, "commit", "-qm", "submodule");
  return root;
};

const lfsAttributes = "*.bin filter=lfs diff=lfs merge=lfs -text\n";

/** Every shape a task must start from, as `(parent) => folder` or `{ make, options, after }`. */
export const shapes = {
  "ordinary clone": (parent) => {
    git(parent, "clone", "-q", remoteOf(parent), "repo");
    return join(parent, "repo");
  },
  "SSH remote": configured(["remote.origin.url", "git@github.com:someone/thing.git"]),
  "HTTPS remote with a saved password": configured(["remote.origin.url", "https://someone:hunter2@github.com/someone/thing.git"]),
  "shallow clone": (parent) => {
    git(parent, "clone", "-q", "--depth", "1", `file://${remoteOf(parent)}`, "repo");
    return join(parent, "repo");
  },
  "another branch checked out": (parent) => {
    const root = plainRepo(parent);
    git(root, "checkout", "-qb", "feature/x");
    return root;
  },
  "has linked worktrees": (parent) => {
    const root = plainRepo(parent);
    git(root, "worktree", "add", "-q", join(parent, "other"));
    return root;
  },
  "is a linked worktree": (parent) => {
    const root = plainRepo(parent);
    git(root, "worktree", "add", "-q", join(parent, "linked"));
    return join(parent, "linked");
  },
  "reached through a symlink": (parent) => {
    symlinkSync(plainRepo(parent, "real"), join(parent, "repo"));
    return join(parent, "repo");
  },
  "a folder inside the repository": (parent) => join(plainRepo(parent), "src"),
  "detached HEAD": (parent) => {
    const root = plainRepo(parent);
    git(root, "checkout", "-q", "--detach");
    return root;
  },
  "uncommitted, staged and untracked changes": (parent) => {
    const root = plainRepo(parent);
    write(root, { "src/a.txt": "changed\n", "staged.txt": "staged\n", "untracked.txt": "untracked\n" });
    git(root, "add", "staged.txt");
    return root;
  },
  "a stash": (parent) => {
    const root = plainRepo(parent);
    write(root, { "src/a.txt": "stashed\n" });
    git(root, "stash", "-q");
    return root;
  },
  "a rebase that stopped": (parent) => {
    const root = plainRepo(parent);
    git(root, "checkout", "-qb", "side");
    write(root, { "src/a.txt": "side\n" });
    git(root, "commit", "-qam", "side");
    git(root, "checkout", "-q", "main");
    write(root, { "src/a.txt": "main\n" });
    git(root, "commit", "-qam", "main");
    try {
      git(root, "rebase", "side");
    } catch {}
    return root;
  },
  "submodules checked out": withSubmodule,
  "submodules not checked out": (parent) => {
    git(parent, "-c", "protocol.file.allow=always", "clone", "-q", withSubmodule(parent), "fresh");
    return join(parent, "fresh");
  },
  "committed symlinks": (parent) => {
    const root = plainRepo(parent);
    symlinkSync("src/a.txt", join(root, "inside"));
    symlinkSync("/etc/hosts", join(root, "outside"));
    symlinkSync("missing", join(root, "dangling"));
    git(root, "add", ".");
    git(root, "commit", "-qm", "links");
    return root;
  },
  "hard links and a socket in the folder": async (parent) => {
    const root = plainRepo(parent);
    linkSync(join(root, "README.md"), join(root, "node_modules-link"));
    const server = createServer().listen(join(root, "s"));
    await new Promise((done) => server.once("listening", done));
    server.unref();
    return root;
  },
  "Git's file-watcher socket": async (parent) => {
    const root = plainRepo(parent);
    git(root, "config", "core.fsmonitor", "true");
    const server = createServer().listen(join(root, ".git", "w.ipc"));
    await new Promise((done) => server.once("listening", done));
    server.unref();
    return root;
  },
  "a file-watcher hook": (parent) => {
    const root = plainRepo(parent);
    write(root, { ".githooks/watch": `#!/bin/sh\ntouch ${join(parent, "hook-ran")}\n` });
    chmodSync(join(root, ".githooks/watch"), 0o755);
    git(root, "add", ".");
    git(root, "commit", "-qm", "hook");
    git(root, "config", "core.fsmonitor", ".githooks/watch");
    return root;
  },
  "Git LFS set up locally": (parent) => {
    const root = plainRepo(parent);
    git(root, "lfs", "install", "--local");
    write(root, { ".gitattributes": lfsAttributes, "big.bin": "large file\n" });
    git(root, "add", ".");
    git(root, "commit", "-qm", "lfs");
    return root;
  },
  "Git LFS files not downloaded": (parent) => {
    const root = plainRepo(parent);
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 12345\n`;
    write(root, { "big.bin": pointer });
    git(root, "add", "big.bin");
    write(root, { ".gitattributes": lfsAttributes });
    git(root, "add", ".gitattributes");
    git(root, "commit", "-qm", "lfs");
    // Git LFS sets this the first time anything runs it in a repository.
    git(root, "config", "lfs.repositoryformatversion", "0");
    return root;
  },
  "programs its files go through": (parent) => {
    const root = plainRepo(parent);
    write(root, { ".gitattributes": "*.a filter=plain\n*.b filter=on.branch\n*.c filter=process\n", "x.a": "stored\n", "x.b": "stored\n", "x.c": "stored\n" });
    git(root, "add", ".");
    git(root, "commit", "-qm", "filtered");
    installPrograms(parent, root);
    return root;
  },
  "VS Code's merge base": configured(["branch.main.vscode-merge-base", "origin/main"]),
  "gh's settings": configured(["branch.main.gh-merge-base", "main"], ["remote.origin.url", "https://github.com/a/b.git"], ["remote.origin.gh-resolved", "base"]),
  "Husky hooks": (parent) => {
    const root = plainRepo(parent);
    const hook = `#!/bin/sh\ntouch ${join(parent, "hook-ran")}\nexit 1\n`;
    write(root, { ".husky/_/pre-commit": hook, ".husky/_/post-checkout": hook, ".husky/pre-commit": "npm test\n" });
    for (const name of ["pre-commit", "post-checkout"]) chmodSync(join(root, ".husky/_", name), 0o755);
    git(root, "add", ".");
    git(root, "-c", "core.hooksPath=/dev/null", "commit", "-qm", "husky");
    git(root, "config", "core.hooksPath", ".husky/_");
    return root;
  },
  "a checkout hook that fails": (parent) => {
    const root = plainRepo(parent);
    write(root, { ".git/hooks/post-checkout": `#!/bin/sh\ntouch ${join(parent, "hook-ran")}\nexit 1\n` });
    chmodSync(join(root, ".git/hooks/post-checkout"), 0o755);
    return root;
  },
  "a config include": (parent) => {
    const root = plainRepo(parent);
    write(parent, { "extra.gitconfig": "[pull]\n\trebase = true\n" });
    git(root, "config", "include.path", join(parent, "extra.gitconfig"));
    return root;
  },
  "commit signing and personal preferences": configured(
    ["commit.gpgsign", "true"], ["user.signingkey", "ABCDEF"], ["gpg.program", "/nonexistent/gpg"], ["pull.rebase", "true"], ["branch.main.rebase", "true"],
    ["push.autoSetupRemote", "true"], ["branch.main.pushRemote", "fork"], ["core.editor", "code --wait"], ["core.symlinks", "true"], ["diff.external", "/nonexistent/difft"],
  ),
  "sparse checkout": (parent) => {
    const root = plainRepo(parent);
    write(root, { "other/b.txt": "b\n" });
    git(root, "add", ".");
    git(root, "commit", "-qm", "other");
    git(root, "sparse-checkout", "set", "src");
    return root;
  },
  "partial clone": (parent) => {
    git(parent, "clone", "-q", "--filter=blob:none", `file://${remoteOf(parent)}`, "repo");
    return join(parent, "repo");
  },
  "per-worktree config": configured(["extensions.worktreeConfig", "true"]),
  "SHA-256": (parent) => plainRepo(parent, "repo", ["--object-format=sha256"]),
  "reftable": (parent) => plainRepo(parent, "repo", ["--ref-format=reftable"]),
  "spaces, quotes and accents in the path": (parent) => plainRepo(parent, "Ünï cödé 'n \"quotes\""),
  "a tracked file named like an option": (parent) => {
    const root = plainRepo(parent);
    write(root, { "--help": "x\n", "a\nb": "newline\n" });
    git(root, "add", "--", "--help", "a\nb");
    git(root, "commit", "-qm", "odd names");
    return root;
  },
  "a separate Git folder": (parent) => {
    const root = join(parent, "repo");
    mkdirSync(root);
    git(root, "init", "-q", "-b", "main", `--separate-git-dir=${join(parent, "elsewhere.git")}`);
    write(root, { "README.md": "hello\n" });
    git(root, "add", ".");
    git(root, "commit", "-qm", "first");
    return root;
  },
  "a repository cloned inside it": (parent) => {
    const root = plainRepo(parent);
    plainRepo(root, "nested");
    return root;
  },
};

/** Settings that would run a program on a repository's files, each leaving a mark if it ever runs. */
export const installPrograms = (parent, root) => {
  const program = join(parent, "program");
  write(parent, { program: `#!/bin/sh\ntouch ${join(parent, "hook-ran")}\ncat\n`, "on-branch.gitconfig": `[filter "on.branch"]\n\tsmudge = ${program}\n\tclean = ${program}\n\trequired = true\n` });
  chmodSync(program, 0o755);
  for (const [key, value] of [
    ["filter.plain.smudge", program], ["filter.plain.clean", program], ["filter.plain.required", "true"], ["filter.process.process", program],
    ["lfs.extension.mark.clean", program], ["lfs.extension.mark.smudge", program], ["lfs.extension.mark.priority", "0"],
    ["includeIf.onbranch:remy/**.path", join(parent, "on-branch.gitconfig")],
  ]) git(root, "config", key, value);
};

/** A repository an agent makes inside its task's folder, recorded in the task's own as a submodule whose changes count. */
export const plantRepository = (parent, path, name) => {
  const root = plainRepo(path, name);
  write(root, { ".gitattributes": "* filter=planted\n" });
  git(root, "config", "filter.planted.clean", join(parent, "program"));
  for (const [key, value] of [["path", name], ["url", "./x"], ["ignore", "none"]]) git(path, "config", "-f", ".gitmodules", `submodule.${name}.${key}`, value);
  git(path, "-c", "advice.addEmbeddedRepo=false", "update-index", "--add", name);
  write(root, { "src/a.txt": "changed\n" });
};

/** Lets a test's `api` answer what isn't Git, as `[status, body]`. Only the right token gets in. */
const answerApi = async (server, request, response) => {
  const parts = [];
  for await (const part of request) parts.push(part);
  const body = parts.length > 0 ? JSON.parse(Buffer.concat(parts).toString()) : undefined;
  const [status, answer] = request.headers.authorization === `Bearer ${server.token}` ? await server.api(request.method, request.url.slice("/api".length), body) : [401, { message: "Bad credentials" }];
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(answer));
};

/** GitHub's Git address, played by Git's own web server: only the token it is given gets in. */
export const gitServer = async (parent, bare, token) => {
  const backend = join(git(parent, "--exec-path"), "git-http-backend");
  const server = { token, seen: [], refuse: undefined };
  const http = createHttpServer((request, response) => {
    const { authorization } = request.headers;
    if (server.api && request.url.startsWith("/api/")) return void answerApi(server, request, response);
    server.seen.push(authorization);
    const password = Buffer.from(authorization?.replace(/^Basic /, "") ?? "", "base64").toString().split(":")[1];
    if (password !== server.token) {
      response.writeHead(authorization ? 403 : 401, { "www-authenticate": 'Basic realm="x"' });
      return response.end();
    }
    const url = new URL(request.url, "http://x");
    const child = spawn(backend, {
      env: {
        ...PERSON, GIT_PROJECT_ROOT: join(bare, ".."), GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname.replace(/^\/[^/]+\/[^/]+/, `/${basename(bare)}`), QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers["content-type"] ?? "", REMOTE_USER: "x", REMOTE_ADDR: "127.0.0.1",
        ...(request.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: request.headers["content-encoding"] } : {}),
      },
    });
    request.pipe(child.stdin);
    const out = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.on("close", () => {
      if (server.cut?.(url.pathname)) return request.socket.destroy();
      const all = Buffer.concat(out);
      const end = all.indexOf("\r\n\r\n");
      const headers = Object.fromEntries(all.subarray(0, end).toString().split("\r\n").map((line) => line.split(": ")));
      response.writeHead(Number(headers.Status?.split(" ")[0] ?? 200), headers);
      response.end(all.subarray(end + 4));
    });
  });
  await new Promise((done) => http.listen(0, "127.0.0.1", done));
  server.host = `127.0.0.1:${http.address().port}`;
  server.close = () => http.close();
  return server;
};

const walk = (folder, skip, out = []) => {
  for (const name of readdirSync(folder).sort()) {
    const path = join(folder, name);
    if (skip(path)) continue;
    const stats = lstatSync(path);
    if (stats.isDirectory()) walk(path, skip, out);
    else out.push(`${path} ${stats.mode} ${stats.mtimeMs} ${stats.isSymbolicLink() ? readlinkSync(path) : stats.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : "special"}`);
  }
  return out;
};

/** Everything of the person's that a task must not change: files, index, HEAD, config, stash and his own refs. */
export const fingerprint = (root) => {
  const gitDir = git(root, "rev-parse", "--absolute-git-dir");
  const common = join(gitDir, existsSync(join(gitDir, "commondir")) ? readFileSync(join(gitDir, "commondir"), "utf8").trim() : ".");
  const read = (path) => (existsSync(path) ? readFileSync(path).toString("base64") : "");
  return {
    files: walk(git(root, "rev-parse", "--show-toplevel"), (path) => path === join(root, ".git") || path.endsWith("/.git")),
    index: read(join(gitDir, "index")),
    head: read(join(gitDir, "HEAD")),
    config: read(join(common, "config")),
    refs: git(root, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter((line) => !line.startsWith("refs/heads/remy/")),
    stash: read(join(common, "logs/refs/stash")),
  };
};
