import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  analyzePreDispatchRefusals,
  applyUpdate,
  checkForUpdate,
  compareSemver,
  filterAndSortReleases,
  isSafeTarMember,
  normalizeVersion,
  parseChecksumsTxt,
  parseSemver,
  selectDarwinArm64Asset,
  selectTarMember,
  updateCuaDependencySwift,
  versionFromReleaseTag,
} from "./update-pin.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const UPDATE_PIN_SCRIPT = join(HERE, "update-pin.mjs");
const FETCH_SCRIPT = join(HERE, "fetch.sh");

const VALID_BACKGROUND_INPUT_RS = `
pub mod refusal_codes {
    pub const WINDOW_NOT_FOUND: &str = "window_not_found";
}

pub fn decide_background_input(target: ExactWindowTarget, facts: &BackgroundTargetFacts) -> BackgroundInputDecision {
    match &facts.window_server {
        WindowServerOwnership::NotFound => {
            return refuse(refusal_codes::WINDOW_NOT_FOUND, "missing", None);
        }
        WindowServerOwnership::SamePid => {}
    }
    BackgroundInputDecision::Execute
}
`;

const VALID_TYPE_TEXT_RS = `
impl Native {
    pub(super) async fn deliver_type_text(&self, input: Input) -> ToolResult {
        let (_lease, policy, _under_lock) = match background_keyboard_policy(pid, wid, None, false).await {
            Ok(ok) => ok,
            Err(refusal_result) => return refusal_result,
        };
        ToolResult::ok()
    }
}

async fn background_keyboard_policy(pid: i32, window_id: u32) -> Result<(), ToolResult> {
    let decision = decide_background_input(target, facts, action);
    match decision {
        BackgroundInputDecision::Execute => Ok(()),
        BackgroundInputDecision::Refuse(refusal) => Err(background_refusal_result(pid, window_id, &refusal)),
    }
}
`;

const VALID_SNAPSHOT_STORE_RS = `
fn stale_token_refusal(pid: i32) -> ToolResult {
    ToolResult::error("stale").with_structured(serde_json::json!({
        "status": "refused",
        "refusal": { "code": "stale_element_token", "message": "stale" }
    }))
}

impl SnapshotStore {
    pub fn resolve(&self, pid: i32, args: &Value) -> Result<ResolvedElement, ToolResult> {
        return Err(stale_token_refusal(pid));
    }
}
`;

const VALID_OS_BACKEND_INPUT_RS = `
impl Input {
    fn resolve(os: &B, args: Value, pid: u32) -> Result<Self, ToolResult> {
        let element = os.snapshots().resolve(pid as i32, &args)?;
        Ok(Self { element })
    }

    pub(super) fn text(os: &B, args: Value) -> Result<Self, ToolResult> {
        Self::keyboard(os, args, "type_text", |args, _desktop| Ok(args.to_string()))
    }
}
`;

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function runCommandAsync(command, args, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", rejectRun);
    child.on("close", (status) => resolveRun({ status, stdout, stderr }));
  });
}

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "remy-cua-update-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createTarGz(dir, name, files) {
  const stage = join(dir, `stage-${name}`);
  mkdirSync(stage, { recursive: true });
  const topEntries = new Set();
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(stage, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    topEntries.add(relPath.split("/")[0]);
  }
  const archivePath = join(dir, name);
  execFileSync("tar", ["-czf", archivePath, "-C", stage, ...topEntries]);
  const bytes = readFileSync(archivePath);
  return { archivePath, bytes, sha256: sha256(bytes) };
}

async function startMockServer(t, routes) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const key = `${url.pathname}${url.search}`;
    const handler = routes[key] ?? routes[url.pathname];
    if (!handler) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end(`Not found: ${key}`);
      return;
    }
    const result = typeof handler === "function" ? handler(req, url) : handler;
    const status = result.status ?? 200;
    const headers = result.headers ?? (result.json !== undefined ? { "Content-Type": "application/json" } : { "Content-Type": "application/octet-stream" });
    res.writeHead(status, headers);
    if (result.json !== undefined) {
      res.end(JSON.stringify(result.json));
    } else {
      res.end(result.body ?? "");
    }
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(() => resolveClose())));
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function makePinJson(overrides = {}) {
  return {
    version: "0.38.0",
    url: "https://example.test/cua-driver-rs-0.38.0-darwin-arm64.tar.gz",
    tarball_sha256: "a".repeat(64),
    member: "cua-driver-rs-0.38.0-darwin-arm64/CuaDriver.app/Contents/MacOS/cua-driver",
    installed: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
    sha256: "b".repeat(64),
    peer_check: {
      upstream_commit: "1".repeat(40),
      patch_sha256: "c".repeat(64),
      sha256: null,
    },
    ...overrides,
  };
}

test("semver parsing, normalization, and numeric comparison", () => {
  assert.deepEqual(parseSemver("0.86.0"), [0, 86, 0]);
  assert.equal(parseSemver("0.86.0-nightly.1"), null);
  assert.equal(parseSemver("v0.86.0"), null);

  assert.equal(normalizeVersion("0.86.0"), "0.86.0");
  assert.equal(normalizeVersion("v0.86.0"), "0.86.0");
  assert.equal(normalizeVersion("cua-driver-rs-v0.86.0"), "0.86.0");
  assert.throws(() => normalizeVersion("0.86.0-rc.1"));
  assert.throws(() => normalizeVersion("nightly-20261225"));

  assert.ok(compareSemver("0.86.0", "0.38.0") > 0);
  assert.ok(compareSemver("0.10.0", "0.9.9") > 0);
  assert.equal(compareSemver("0.86.0", "0.86.0"), 0);
  assert.ok(compareSemver("0.85.9", "0.86.0") < 0);
});

test("tag filtering strictly accepts non-nightly cua-driver-rs-v<semver> releases", () => {
  assert.equal(versionFromReleaseTag("cua-driver-rs-v0.86.0"), "0.86.0");
  assert.equal(versionFromReleaseTag("cua-driver-rs-v0.86.0-nightly.1"), null);
  assert.equal(versionFromReleaseTag("nightly-2026-12-25"), null);
  assert.equal(versionFromReleaseTag("cua-driver-v0.99.0"), null);
  assert.equal(versionFromReleaseTag("cua-spacesd-v0.24.0"), null);

  const releases = [
    {
      tag_name: "nightly-2026-12-25",
      draft: false,
      prerelease: true,
      assets: [{ name: "cua-driver-rs-0.99.0-darwin-arm64.tar.gz", browser_download_url: "http://example.test/n" }],
    },
    {
      tag_name: "cua-driver-v0.99.0",
      draft: false,
      prerelease: false,
      assets: [{ name: "cua-driver-rs-0.99.0-darwin-arm64.tar.gz", browser_download_url: "http://example.test/old" }],
    },
    {
      tag_name: "cua-driver-rs-v0.88.0",
      draft: true,
      prerelease: true,
      assets: [{ name: "cua-driver-rs-0.88.0-darwin-arm64.tar.gz", browser_download_url: "http://example.test/draft" }],
    },
    {
      tag_name: "cua-driver-rs-v0.87.0",
      draft: false,
      prerelease: true,
      assets: [{ name: "cua-driver-rs-0.87.0-linux-x86_64.tar.gz", browser_download_url: "http://example.test/linux" }],
    },
    {
      tag_name: "cua-driver-rs-v0.85.0",
      draft: false,
      prerelease: true,
      assets: [{ name: "cua-driver-rs-0.85.0-darwin-arm64-binary.tar.gz", browser_download_url: "http://example.test/85" }],
    },
    {
      tag_name: "cua-driver-rs-v0.86.0",
      draft: false,
      prerelease: true,
      assets: [
        { name: "cua-driver-rs-0.86.0-darwin-arm64-binary.tar.gz", browser_download_url: "http://example.test/86-bin" },
        { name: "cua-driver-rs-0.86.0-darwin-arm64.tar.gz", browser_download_url: "http://example.test/86-app" },
      ],
    },
  ];

  const filtered = filterAndSortReleases(releases);
  assert.deepEqual(
    filtered.map((r) => ({ version: r.version, layout: r.layout, asset: r.asset.name })),
    [
      { version: "0.86.0", layout: "app-bundle", asset: "cua-driver-rs-0.86.0-darwin-arm64.tar.gz" },
      { version: "0.85.0", layout: "binary", asset: "cua-driver-rs-0.85.0-darwin-arm64-binary.tar.gz" },
    ]
  );

  // Explicit check that -cli.tar.gz and .sigstore.json are never selected.
  assert.equal(
    selectDarwinArm64Asset(
      {
        assets: [
          { name: "cua-driver-rs-0.86.0-darwin-arm64-cli.tar.gz", browser_download_url: "http://example.test/cli" },
          { name: "cua-driver-rs-0.86.0-darwin-arm64.tar.gz.sigstore.json", browser_download_url: "http://example.test/sig" },
        ],
      },
      "0.86.0"
    ),
    null
  );
});

test("checksums.txt parser supports both plain sha256sum and markdown-fenced formats", () => {
  const hashA = "a".repeat(64);
  const hashB = "B".repeat(64);
  const text = [
    "## SHA256 Checksums",
    "```",
    `${hashA}  cua-driver-rs-0.86.0-darwin-arm64.tar.gz`,
    `${hashB} *dist/cua-driver-rs-0.86.0-darwin-arm64-binary.tar.gz`,
    "```",
  ].join("\n");

  const map = parseChecksumsTxt(text);
  assert.equal(map.get("cua-driver-rs-0.86.0-darwin-arm64.tar.gz"), hashA);
  assert.equal(map.get("cua-driver-rs-0.86.0-darwin-arm64-binary.tar.gz"), hashB.toLowerCase());
});

test("tar member selection supports app-bundle and flat binary layouts and rejects traversal", () => {
  assert.equal(isSafeTarMember("../cua-driver"), false);
  assert.equal(isSafeTarMember("/etc/passwd"), false);
  assert.equal(isSafeTarMember("dir/../../cua-driver"), false);
  assert.equal(isSafeTarMember("cua-driver"), true);
  assert.equal(isSafeTarMember("cua-driver-rs-0.86.0-darwin-arm64/CuaDriver.app/Contents/MacOS/cua-driver"), true);

  assert.equal(
    selectTarMember(
      [
        "cua-driver-rs-0.86.0-darwin-arm64/",
        "cua-driver-rs-0.86.0-darwin-arm64/cua-driver",
        "cua-driver-rs-0.86.0-darwin-arm64/CuaDriver.app/Contents/MacOS/cua-driver",
      ],
      "0.86.0"
    ),
    "cua-driver-rs-0.86.0-darwin-arm64/CuaDriver.app/Contents/MacOS/cua-driver"
  );

  assert.equal(
    selectTarMember(["cua-driver", "cua-cursor-theme", "libcua_driver_sdk.dylib"], "0.86.0"),
    "cua-driver"
  );

  assert.equal(selectTarMember(["../cua-driver", "/usr/bin/cua-driver"], "0.86.0"), null);
});

test("CUA_PRE_DISPATCH_REFUSALS analyzer verifies both v0.86.0 and legacy layouts and catches regressions", () => {
  const modern = analyzePreDispatchRefusals({
    backgroundInputRs: VALID_BACKGROUND_INPUT_RS,
    typeTextRs: VALID_TYPE_TEXT_RS,
    snapshotStoreRs: VALID_SNAPSHOT_STORE_RS,
    osBackendInputRs: VALID_OS_BACKEND_INPUT_RS,
  });
  assert.equal(modern.verified, true);
  assert.equal(modern.checks.length, 2);
  assert.ok(modern.checks.every((c) => c.ok));

  const legacy = analyzePreDispatchRefusals({
    backgroundInputRs: VALID_BACKGROUND_INPUT_RS,
    typeTextRs: `${VALID_TYPE_TEXT_RS}\nfn legacy() { let _ = self.snapshots.resolve(pid, &args)?; }`,
    snapshotStoreRs: VALID_SNAPSHOT_STORE_RS,
    osBackendInputRs: null,
  });
  assert.equal(legacy.verified, true);

  const missingWindow = analyzePreDispatchRefusals({
    backgroundInputRs: "pub fn decide_background_input() {}",
    typeTextRs: VALID_TYPE_TEXT_RS,
    snapshotStoreRs: VALID_SNAPSHOT_STORE_RS,
    osBackendInputRs: VALID_OS_BACKEND_INPUT_RS,
  });
  assert.equal(missingWindow.verified, false);
  assert.equal(missingWindow.checks[0].ok, false);
  assert.equal(missingWindow.checks[1].ok, true);

  const missingStale = analyzePreDispatchRefusals({
    backgroundInputRs: VALID_BACKGROUND_INPUT_RS,
    typeTextRs: VALID_TYPE_TEXT_RS,
    snapshotStoreRs: "pub fn resolve() {}",
    osBackendInputRs: VALID_OS_BACKEND_INPUT_RS,
  });
  assert.equal(missingStale.verified, false);
  assert.equal(missingStale.checks[0].ok, true);
  assert.equal(missingStale.checks[1].ok, false);
});

test("--apply updates pin.json atomically for app-bundle tarball, syncs CuaDependency.swift and THIRD_PARTY_NOTICES.md", async (t) => {
  const dir = makeTempDir(t);
  const commit = "f".repeat(40);
  const binaryBytes = Buffer.from("#!/bin/sh\necho cua-driver-0.86.0\n");
  const noticesText = "# Third-Party Notices v0.86.0\n";
  const tar = createTarGz(dir, "cua-driver-rs-0.86.0-darwin-arm64.tar.gz", {
    "cua-driver-rs-0.86.0-darwin-arm64/CuaDriver.app/Contents/MacOS/cua-driver": binaryBytes,
    "cua-driver-rs-0.86.0-darwin-arm64/cua-driver": Buffer.from("different-loose-copy"),
    "cua-driver-rs-0.86.0-darwin-arm64/THIRD_PARTY_NOTICES.md": noticesText,
  });

  const pinPath = join(dir, "pin.json");
  const patchPath = join(dir, "peer-requirement.patch");
  const swiftPath = join(dir, "CuaDependency.swift");
  const noticesPath = join(dir, "THIRD_PARTY_NOTICES.md");

  writeFileSync(pinPath, JSON.stringify(makePinJson({ peer_check: { upstream_commit: "1".repeat(40), patch_sha256: "0".repeat(64), sha256: "e".repeat(64) } }), null, 2));
  writeFileSync(patchPath, "diff --git a/x b/x\n");
  writeFileSync(noticesPath, "# Old Notices\n");
  writeFileSync(
    swiftPath,
    [
      "enum CuaDependency {",
      `    static let sourceRevision = "${"1".repeat(40)}" // cua-driver-rs-v0.38.0`,
      `    static let executableSHA256 = "${"b".repeat(64)}"`,
      "}",
      "",
    ].join("\n")
  );

  let baseUrl = "";
  baseUrl = await startMockServer(t, {
    "/repos/trycua/cua/releases?per_page=100&page=1": () => ({
      json: [
        {
          tag_name: "cua-driver-rs-v0.86.0",
          target_commitish: commit,
          draft: false,
          prerelease: true,
          assets: [
            { name: "checksums.txt", browser_download_url: `${baseUrl}/downloads/checksums.txt` },
            {
              name: "cua-driver-rs-0.86.0-darwin-arm64.tar.gz",
              digest: `sha256:${tar.sha256}`,
              browser_download_url: `${baseUrl}/downloads/cua-driver-rs-0.86.0-darwin-arm64.tar.gz`,
            },
          ],
        },
      ],
    }),
    "/downloads/checksums.txt": () => ({
      body: `## SHA256 Checksums\n\`\`\`\n${tar.sha256}  cua-driver-rs-0.86.0-darwin-arm64.tar.gz\n\`\`\`\n`,
    }),
    "/downloads/cua-driver-rs-0.86.0-darwin-arm64.tar.gz": () => ({ body: tar.bytes }),
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/cua-driver-core/src/background_input.rs`]: {
      body: VALID_BACKGROUND_INPUT_RS,
    },
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/platform-macos/src/tools/type_text.rs`]: {
      body: VALID_TYPE_TEXT_RS,
    },
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/cua-driver-core/src/snapshot_store.rs`]: {
      body: VALID_SNAPSHOT_STORE_RS,
    },
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/cua-driver-core/src/os_backend/input.rs`]: {
      body: VALID_OS_BACKEND_INPUT_RS,
    },
  });

  // CLI --check exits 2 before apply
  const checkBefore = await runCommandAsync(
    process.execPath,
    [UPDATE_PIN_SCRIPT, "--check", "--json", "--pin", pinPath, "--api-base", baseUrl]
  );
  assert.equal(checkBefore.status, 2, checkBefore.stderr);
  assert.equal(JSON.parse(checkBefore.stdout).targetVersion, "0.86.0");

  // CLI --apply updates pin.json, CuaDependency.swift, and THIRD_PARTY_NOTICES.md
  const applyRun = await runCommandAsync(
    process.execPath,
    [
      UPDATE_PIN_SCRIPT,
      "--apply",
      "--json",
      "--pin",
      pinPath,
      "--swift",
      swiftPath,
      "--notices",
      noticesPath,
      "--api-base",
      baseUrl,
      "--raw-base",
      baseUrl,
    ]
  );
  assert.equal(applyRun.status, 0, applyRun.stderr);
  const applied = JSON.parse(applyRun.stdout);
  assert.equal(applied.version, "0.86.0");
  assert.equal(applied.checksumsVerified, true);
  assert.equal(applied.refusals.verified, true);
  assert.equal(applied.swiftUpdated, true);
  assert.equal(applied.noticesUpdated, true);

  const updatedPin = JSON.parse(readFileSync(pinPath, "utf8"));
  assert.equal(updatedPin.version, "0.86.0");
  assert.equal(updatedPin.tarball_sha256, tar.sha256);
  assert.equal(updatedPin.member, "cua-driver-rs-0.86.0-darwin-arm64/CuaDriver.app/Contents/MacOS/cua-driver");
  assert.equal(updatedPin.sha256, sha256(binaryBytes));
  assert.equal(updatedPin.peer_check.upstream_commit, commit);
  assert.equal(updatedPin.peer_check.patch_sha256, sha256(readFileSync(patchPath)));
  assert.equal(updatedPin.peer_check.sha256, null);

  const updatedSwift = readFileSync(swiftPath, "utf8");
  assert.match(updatedSwift, new RegExp(`sourceRevision = "${commit}" // cua-driver-rs-v0\\.86\\.0`));
  assert.match(updatedSwift, new RegExp(`executableSHA256 = "${sha256(binaryBytes)}"`));
  assert.equal(readFileSync(noticesPath, "utf8"), noticesText);

  // CLI --check exits 0 after apply
  const checkAfter = await runCommandAsync(
    process.execPath,
    [UPDATE_PIN_SCRIPT, "--check", "--json", "--pin", pinPath, "--api-base", baseUrl]
  );
  assert.equal(checkAfter.status, 0, checkAfter.stderr);
  assert.equal(JSON.parse(checkAfter.stdout).status, "up_to_date");
});

test("--apply supports darwin-arm64-binary.tar.gz layout and resolves annotated tag commits", async (t) => {
  const dir = makeTempDir(t);
  const tagSha = "2".repeat(40);
  const commit = "9".repeat(40);
  const binaryBytes = Buffer.from("arm64-binary-payload-0.87.0");
  const tar = createTarGz(dir, "cua-driver-rs-0.87.0-darwin-arm64-binary.tar.gz", {
    "cua-driver": binaryBytes,
    "cua-cursor-theme": Buffer.from("theme"),
  });

  const pinPath = join(dir, "pin.json");
  writeFileSync(pinPath, JSON.stringify(makePinJson(), null, 2));

  let baseUrl = "";
  baseUrl = await startMockServer(t, {
    "/repos/trycua/cua/releases/tags/cua-driver-rs-v0.87.0": () => ({
      json: {
        tag_name: "cua-driver-rs-v0.87.0",
        target_commitish: "main",
        draft: false,
        prerelease: true,
        assets: [
          {
            name: "cua-driver-rs-0.87.0-darwin-arm64-binary.tar.gz",
            browser_download_url: `${baseUrl}/downloads/bin.tar.gz`,
          },
        ],
      },
    }),
    "/repos/trycua/cua/git/ref/tags/cua-driver-rs-v0.87.0": {
      json: { object: { type: "tag", sha: tagSha } },
    },
    [`/repos/trycua/cua/git/tags/${tagSha}`]: {
      json: { object: { type: "commit", sha: commit } },
    },
    "/downloads/bin.tar.gz": { body: tar.bytes },
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/cua-driver-core/src/background_input.rs`]: {
      body: VALID_BACKGROUND_INPUT_RS,
    },
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/platform-macos/src/tools/type_text.rs`]: {
      body: VALID_TYPE_TEXT_RS,
    },
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/cua-driver-core/src/snapshot_store.rs`]: {
      body: VALID_SNAPSHOT_STORE_RS,
    },
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/cua-driver-core/src/os_backend/input.rs`]: {
      body: VALID_OS_BACKEND_INPUT_RS,
    },
  });

  const result = await applyUpdate({
    pinPath,
    version: "0.87.0",
    apiBase: baseUrl,
    rawBase: baseUrl,
  });

  assert.equal(result.version, "0.87.0");
  assert.equal(result.assetLayout, "binary");
  assert.equal(result.member, "cua-driver");
  assert.equal(result.upstreamCommit, commit);
  assert.equal(result.tarballSha256, tar.sha256);
  assert.equal(result.binarySha256, sha256(binaryBytes));
  assert.equal(result.checksumsVerified, false);
});

test("--apply fails closed without modifying pin.json on checksum mismatch or missing refusal markers", async (t) => {
  const dir = makeTempDir(t);
  const commit = "7".repeat(40);
  const tar = createTarGz(dir, "cua-driver-rs-0.86.0-darwin-arm64.tar.gz", {
    "cua-driver-rs-0.86.0-darwin-arm64/CuaDriver.app/Contents/MacOS/cua-driver": Buffer.from("payload"),
  });

  const pinPath = join(dir, "pin.json");
  const initialText = JSON.stringify(makePinJson(), null, 2) + "\n";
  writeFileSync(pinPath, initialText);

  let badChecksum = true;
  let badRefusal = false;
  let baseUrl = "";
  baseUrl = await startMockServer(t, {
    "/repos/trycua/cua/releases?per_page=100&page=1": () => ({
      json: [
        {
          tag_name: "cua-driver-rs-v0.86.0",
          target_commitish: commit,
          draft: false,
          prerelease: true,
          assets: [
            { name: "checksums.txt", browser_download_url: `${baseUrl}/checksums.txt` },
            {
              name: "cua-driver-rs-0.86.0-darwin-arm64.tar.gz",
              browser_download_url: `${baseUrl}/asset.tar.gz`,
            },
          ],
        },
      ],
    }),
    "/checksums.txt": () => ({
      body: `${badChecksum ? "0".repeat(64) : tar.sha256}  cua-driver-rs-0.86.0-darwin-arm64.tar.gz\n`,
    }),
    "/asset.tar.gz": () => ({ body: tar.bytes }),
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/cua-driver-core/src/background_input.rs`]: () => ({
      body: badRefusal ? "pub fn decide_background_input() {}" : VALID_BACKGROUND_INPUT_RS,
    }),
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/platform-macos/src/tools/type_text.rs`]: {
      body: VALID_TYPE_TEXT_RS,
    },
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/cua-driver-core/src/snapshot_store.rs`]: {
      body: VALID_SNAPSHOT_STORE_RS,
    },
    [`/trycua/cua/${commit}/libs/cua-driver/rust/crates/cua-driver-core/src/os_backend/input.rs`]: {
      body: VALID_OS_BACKEND_INPUT_RS,
    },
  });

  await assert.rejects(
    () => applyUpdate({ pinPath, apiBase: baseUrl, rawBase: baseUrl }),
    /SHA-256 mismatch/
  );
  assert.equal(readFileSync(pinPath, "utf8"), initialText);

  badChecksum = false;
  badRefusal = true;
  await assert.rejects(
    () => applyUpdate({ pinPath, apiBase: baseUrl, rawBase: baseUrl }),
    /CUA_PRE_DISPATCH_REFUSALS/
  );
  assert.equal(readFileSync(pinPath, "utf8"), initialText);
});

test("checkForUpdate paginates past non-cua-driver releases", async (t) => {
  const dir = makeTempDir(t);
  const pinPath = join(dir, "pin.json");
  writeFileSync(pinPath, JSON.stringify(makePinJson(), null, 2));

  const page1 = Array.from({ length: 100 }, (_, i) => ({
    tag_name: `cua-spacesd-v0.${i}.0`,
    draft: false,
    prerelease: false,
    assets: [],
  }));
  const baseUrl = await startMockServer(t, {
    "/repos/trycua/cua/releases?per_page=100&page=1": { json: page1 },
    "/repos/trycua/cua/releases?per_page=100&page=2": {
      json: [
        {
          tag_name: "cua-driver-rs-v0.90.0",
          target_commitish: "a".repeat(40),
          draft: false,
          prerelease: true,
          assets: [
            {
              name: "cua-driver-rs-0.90.0-darwin-arm64.tar.gz",
              browser_download_url: "http://example.test/90.tar.gz",
            },
          ],
        },
      ],
    },
  });

  const check = await checkForUpdate({ pinPath, apiBase: baseUrl });
  assert.equal(check.targetVersion, "0.90.0");
  assert.equal(check.updateAvailable, true);
});

test("fetch.sh guards REMY_CUA_AUTO_UPDATE and keeps default mode deterministic", (t) => {
  const dir = makeTempDir(t);
  const fetchCopy = join(dir, "fetch.sh");
  const stubUpdater = join(dir, "update-pin.mjs");
  const markerPath = join(dir, "updater-ran");
  const pinPath = join(dir, "pin.json");
  const binaryPath = join(dir, "staged-binary");
  const destDir = join(dir, "dest");

  copyFileSync(FETCH_SCRIPT, fetchCopy);
  chmodSync(fetchCopy, 0o755);

  const binaryBytes = Buffer.from("#!/bin/sh\nexit 0\n");
  const binaryHash = sha256(binaryBytes);
  writeFileSync(binaryPath, binaryBytes);
  chmodSync(binaryPath, 0o755);
  writeFileSync(
    pinPath,
    JSON.stringify(makePinJson({ sha256: binaryHash, installed: binaryPath }), null, 2)
  );
  writeFileSync(
    stubUpdater,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerPath)}, "ran");\n`
  );

  // Default REMY_CUA_AUTO_UPDATE=0 never invokes update-pin.mjs
  const defaultRun = spawnSync("bash", [fetchCopy, destDir], {
    encoding: "utf8",
    env: { ...process.env, REMY_CUA_AUTO_UPDATE: "0", REMY_CUA_PEER_CHECK: "0" },
  });
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  assert.throws(() => readFileSync(markerPath));

  // Invalid REMY_CUA_AUTO_UPDATE value fails
  const invalidRun = spawnSync("bash", [fetchCopy, destDir], {
    encoding: "utf8",
    env: { ...process.env, REMY_CUA_AUTO_UPDATE: "2" },
  });
  assert.notEqual(invalidRun.status, 0);
  assert.match(invalidRun.stderr, /REMY_CUA_AUTO_UPDATE must be 0 or 1/);

  // REMY_CUA_AUTO_UPDATE=1 with REMY_CUA_PEER_CHECK=1 fails
  const conflictRun = spawnSync("bash", [fetchCopy, destDir], {
    encoding: "utf8",
    env: { ...process.env, REMY_CUA_AUTO_UPDATE: "1", REMY_CUA_PEER_CHECK: "1" },
  });
  assert.notEqual(conflictRun.status, 0);
  assert.match(conflictRun.stderr, /incompatible with REMY_CUA_PEER_CHECK=1/);

  // --verify-executable never triggers auto-update even if REMY_CUA_AUTO_UPDATE=1
  const verifyRun = spawnSync("bash", [fetchCopy, "--verify-executable", binaryPath], {
    encoding: "utf8",
    env: { ...process.env, REMY_CUA_AUTO_UPDATE: "1", REMY_CUA_PEER_CHECK: "0" },
  });
  assert.equal(verifyRun.status, 0, verifyRun.stderr);
  assert.throws(() => readFileSync(markerPath));

  // REMY_CUA_AUTO_UPDATE=1 invokes update-pin.mjs before staging
  const autoRun = spawnSync("bash", [fetchCopy, destDir], {
    encoding: "utf8",
    env: { ...process.env, REMY_CUA_AUTO_UPDATE: "1", REMY_CUA_PEER_CHECK: "0" },
  });
  assert.equal(autoRun.status, 0, autoRun.stderr);
  assert.equal(readFileSync(markerPath, "utf8"), "ran");
});

test("updateCuaDependencySwift refuses unexpected file structure", (t) => {
  const dir = makeTempDir(t);
  const badSwift = join(dir, "CuaDependency.swift");
  writeFileSync(badSwift, "enum CuaDependency {}\n");
  assert.throws(
    () =>
      updateCuaDependencySwift(badSwift, {
        version: "0.86.0",
        upstreamCommit: "a".repeat(40),
        binarySha256: "b".repeat(64),
      }),
    /Could not locate/
  );
});
