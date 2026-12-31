// Realistic Git repositories to point Code at, each with a local bare repository as origin.
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=Rig Person", "-c", "user.email=person@example.invalid", "-c", "protocol.file.allow=always", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: cwd, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  }).trim();

const write = (root, files) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
};
const commit = (root, message) => {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
};
const json = (value) => JSON.stringify(value, null, 2) + "\n";

const start = {
  "package.json": json({
    name: "notes-api", version: "0.3.1", description: "is a small HTTP service that stores short notes.", type: "module", private: true,
    scripts: { build: "tsc -p tsconfig.json", start: "node dist/index.js", test: "vitest run", lint: "eslint src test" },
    dependencies: { zod: "^4.1.0" }, devDependencies: { typescript: "^6.0.3", vitest: "^4.0.0", eslint: "^10.0.0" },
  }),
  "tsconfig.json": json({ compilerOptions: { target: "es2024", module: "nodenext", strict: true, outDir: "dist", rootDir: "src" }, include: ["src"] }),
  ".gitignore": "node_modules/\ndist/\n.env\n*.log\n",
  ".editorconfig": "root = true\n\n[*]\nindent_style = space\nindent_size = 2\n",
  "README.md": "# notes-api\n\nA small HTTP service that stores short notes.\n\n## Run it\n\n    npm install\n    npm run build\n    npm start\n\nThe server listens on port 4000. Set PORT to change it.\n",
  LICENSE: "MIT License\n\nCopyright (c) 2026 Rig Person\n",
  "src/index.ts": 'import { createServer } from "node:http";\nimport { loadConfig } from "./config.js";\nimport { route } from "./router.js";\n\nconst config = loadConfig(process.env);\ncreateServer(route).listen(config.port, () => {\n  console.log("notes-api on " + config.port);\n});\n',
  "src/config.ts": 'export interface Config {\n  port: number;\n  dataFile: string;\n}\n\nexport const loadConfig = (env: Record<string, string | undefined>): Config => ({\n  port: Number(env.PORT ?? 4000),\n  dataFile: env.DATA_FILE ?? "notes.json",\n});\n',
  "src/router.ts": 'import type { IncomingMessage, ServerResponse } from "node:http";\nimport { listNotes, addNote } from "./routes/notes.js";\nimport { health } from "./routes/health.js";\nimport { notFound } from "./http/errors.js";\n\nexport const route = async (request: IncomingMessage, response: ServerResponse) => {\n  if (request.url === "/health") return health(response);\n  if (request.url === "/notes" && request.method === "GET") return listNotes(response);\n  if (request.url === "/notes" && request.method === "POST") return addNote(request, response);\n  return notFound(response);\n};\n',
};
const storage = {
  "src/routes/notes.ts": 'import type { IncomingMessage, ServerResponse } from "node:http";\nimport { readBody } from "../http/body.js";\nimport { sendJson } from "../http/json.js";\nimport { store } from "../store/index.js";\nimport { parseNote } from "../model/note.js";\n\nexport const listNotes = async (response: ServerResponse) => sendJson(response, 200, await store.all());\n\nexport const addNote = async (request: IncomingMessage, response: ServerResponse) => {\n  const note = parseNote(await readBody(request));\n  await store.add(note);\n  sendJson(response, 201, note);\n};\n',
  "src/routes/health.ts": 'import type { ServerResponse } from "node:http";\nimport { sendJson } from "../http/json.js";\n\nexport const health = (response: ServerResponse) => sendJson(response, 200, { ok: true });\n',
  "src/http/body.ts": 'import type { IncomingMessage } from "node:http";\n\nexport const readBody = async (request: IncomingMessage) => {\n  const chunks: Buffer[] = [];\n  for await (const chunk of request) chunks.push(chunk as Buffer);\n  return JSON.parse(Buffer.concat(chunks).toString("utf8"));\n};\n',
  "src/http/json.ts": 'import type { ServerResponse } from "node:http";\n\nexport const sendJson = (response: ServerResponse, status: number, body: unknown) => {\n  response.writeHead(status, { "content-type": "application/json" });\n  response.end(JSON.stringify(body));\n};\n',
  "src/http/errors.ts": 'import type { ServerResponse } from "node:http";\nimport { sendJson } from "./json.js";\n\nexport const notFound = (response: ServerResponse) => sendJson(response, 404, { error: "Not found" });\n',
  "src/model/note.ts": 'import { randomUUID } from "node:crypto";\n\nexport interface Note {\n  id: string;\n  text: string;\n  createdAt: string;\n}\n\nexport const parseNote = (input: unknown): Note => {\n  const text = (input as { text?: unknown })?.text;\n  if (typeof text !== "string" || !text.trim()) throw new Error("A note needs text.");\n  return { id: randomUUID(), text: text.trim(), createdAt: new Date().toISOString() };\n};\n',
  "src/store/index.ts": 'import { FileStore } from "./file.js";\n\nexport const store = new FileStore(process.env.DATA_FILE ?? "notes.json");\n',
  "src/store/file.ts": 'import { readFile, writeFile } from "node:fs/promises";\nimport type { Note } from "../model/note.js";\n\nexport class FileStore {\n  constructor(private readonly path: string) {}\n\n  async all(): Promise<Note[]> {\n    try {\n      return JSON.parse(await readFile(this.path, "utf8"));\n    } catch {\n      return [];\n    }\n  }\n\n  // TODO: two writes at once can lose a note.\n  async add(note: Note) {\n    await writeFile(this.path, JSON.stringify([...(await this.all()), note], null, 2));\n  }\n}\n',
  "src/store/memory.ts": 'import type { Note } from "../model/note.js";\n\nexport class MemoryStore {\n  private readonly notes: Note[] = [];\n\n  async all() {\n    return this.notes;\n  }\n\n  async add(note: Note) {\n    this.notes.push(note);\n  }\n}\n',
  "src/util/log.ts": 'export const log = (message: string) => process.stderr.write(new Date().toISOString() + " " + message + "\\n");\n',
  "src/util/time.ts": "export const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);\n",
};
const checks = {
  "test/note.test.ts": 'import assert from "node:assert/strict";\nimport { test } from "vitest";\nimport { parseNote } from "../src/model/note.ts";\n\ntest("a note keeps its text", () => {\n  assert.equal(parseNote({ text: " milk " }).text, "milk");\n});\n\ntest("an empty note is refused", () => {\n  assert.throws(() => parseNote({ text: "" }));\n});\n',
  "test/store.test.ts": 'import { expect, test } from "vitest";\nimport { MemoryStore } from "../src/store/memory.js";\n\ntest("a store starts empty", async () => {\n  expect(await new MemoryStore().all()).toEqual([]);\n});\n',
  "test/config.test.ts": 'import { expect, test } from "vitest";\nimport { loadConfig } from "../src/config.js";\n\ntest("the port has a default", () => {\n  expect(loadConfig({}).port).toBe(4000);\n});\n',
  "test/helpers/server.ts": 'import { createServer } from "node:http";\nimport { route } from "../../src/router.js";\n\nexport const testServer = () => createServer(route).listen(0);\n',
  "vitest.config.ts": 'import { defineConfig } from "vitest/config";\n\nexport default defineConfig({ test: { include: ["test/**/*.test.ts"] } });\n',
  ".github/workflows/ci.yml": "name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v7\n      - run: npm ci\n      - run: npm test\n",
};
const docs = {
  "docs/api.md": "# API\n\n- GET /notes lists every note.\n- POST /notes adds one.\n- GET /health answers when the server is up.\n",
  "docs/deploy.md": "# Deploy\n\nBuild, copy dist and run it with Node 24 or later.\n",
  "docs/decisions/001-file-store.md": "# 1. Keep notes in one file\n\nOne file is enough until there are thousands of notes.\n",
  "scripts/seed.mjs": 'const texts = ["milk", "call home", "book flights"];\nfor (const text of texts) {\n  await fetch("http://127.0.0.1:4000/notes", { method: "POST", body: JSON.stringify({ text }) });\n}\n',
  "CHANGELOG.md": "# Changelog\n\n## 0.3.1\n\n- Notes keep the time they were made.\n",
  "AGENTS.md": "# Working here\n\nRun npm test before you finish. Keep functions small.\n",
};
const feature = {
  "src/routes/search.ts": 'import type { ServerResponse } from "node:http";\nimport { sendJson } from "../http/json.js";\nimport { store } from "../store/index.js";\n\nexport const search = async (response: ServerResponse, query: string) =>\n  sendJson(response, 200, (await store.all()).filter((note) => note.text.includes(query)));\n',
};

const app = (path) => {
  if (existsSync(path)) throw new Error("There is already something at " + path);
  mkdirSync(path, { recursive: true });
  const origin = path + ".origin.git";
  git(dirname(path), "init", "-q", "--bare", "--initial-branch", "main", origin);
  git(path, "init", "-q", "--initial-branch", "main");
  for (const [message, files] of [["Start notes-api", start], ["Store notes in a file", storage], ["Test the store, notes and config", checks], ["Write the docs", docs]]) {
    write(path, files);
    commit(path, message);
  }
  write(path, { "src/config.ts": start["src/config.ts"].replace("  port: Number", "  // The README names this port.\n  port: Number") });
  commit(path, "Note where the port comes from");
  git(path, "remote", "add", "origin", origin);
  git(path, "switch", "-qc", "feature/search");
  write(path, feature);
  commit(path, "Search notes");
  git(path, "push", "-qu", "origin", "feature/search");
  git(path, "switch", "-q", "main");
  git(path, "push", "-qu", "origin", "main");
  return { path, origin, branch: "main" };
};

const variants = {
  app: () => ({}),
  worktree(path) {
    const main = path + ".main";
    const made = app(main);
    git(main, "worktree", "add", "-q", "-b", "task/notes", path);
    return { ...made, path, branch: "task/notes", main };
  },
  detached(path) {
    git(path, "switch", "-q", "--detach", "origin/feature/search");
    return { branch: undefined };
  },
  husky(path) {
    write(path, { ".husky/pre-commit": "npm test\n" });
    commit(path, "Run the tests before each commit");
    write(path, { ".husky/_/.gitignore": "*", ".husky/_/h": '#!/usr/bin/env sh\nexit 0\n', ".husky/_/pre-commit": '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n' });
    for (const hook of ["h", "pre-commit"]) chmodSync(join(path, ".husky/_", hook), 0o755);
    git(path, "config", "core.hooksPath", ".husky/_");
  },
  lfs(path) {
    write(path, {
      ".gitattributes": "*.png filter=lfs diff=lfs merge=lfs -text\n",
      "docs/diagram.png": "version https://git-lfs.github.com/spec/v1\noid sha256:4665a5ea423c2713d436b5ee50593a9640e0018c1550b5a0002f74190d6caea8\nsize 12\n",
    });
    commit(path, "Keep images in Git LFS");
    for (const [key, value] of [["lfs.repositoryformatversion", "0"], ["filter.lfs.clean", "git-lfs clean -- %f"], ["filter.lfs.smudge", "git-lfs smudge -- %f"],
      ["filter.lfs.process", "git-lfs filter-process"], ["filter.lfs.required", "true"]]) git(path, "config", key, value);
  },
  filter(path) {
    write(path, { ".gitattributes": "*.csv filter=tidy\n", "data/people.csv": "name,notes\nSam,3\n" });
    commit(path, "Tidy tables before they are committed");
    git(path, "config", "filter.tidy.clean", "sort");
    git(path, "config", "filter.tidy.required", "true");
  },
  "vscode-merge-base"(path) {
    git(path, "switch", "-q", "feature/search");
    git(path, "config", "branch.feature/search.vscode-merge-base", "origin/main");
    return { branch: "feature/search" };
  },
  submodule(path) {
    const library = app(path + ".library");
    git(path, "submodule", "--quiet", "add", library.origin, "vendor/library");
    commit(path, "Add the shared library");
  },
  symlink(path) {
    symlinkSync("AGENTS.md", join(path, "CLAUDE.md"));
    commit(path, "Point CLAUDE.md at AGENTS.md");
  },
  gh(path) {
    git(path, "config", "remote.origin.gh-resolved", "base");
  },
  dirty(path) {
    appendFileSync(join(path, "README.md"), "\nHalf-written note about backups.\n");
    write(path, { "src/util/id.ts": 'export const shortId = () => Math.random().toString(36).slice(2, 8);\n' });
    git(path, "add", "src/util/id.ts");
    write(path, { "scratch.txt": "things to try\n" });
  },
};

export const repoKinds = Object.keys(variants);

/** Makes a repository of one kind at path (which must not exist) and says where things are. */
export const makeRepo = (path, kind = "app") => {
  if (!Object.hasOwn(variants, kind)) throw new Error("Unknown repository kind " + kind + ". One of: " + repoKinds.join(", "));
  const made = kind === "worktree" ? {} : app(path);
  return { ...made, ...variants[kind](path), kind };
};
