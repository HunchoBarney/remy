#!/usr/bin/env node
/**
 * Check for and apply verified updates to nodes/mac/ThirdParty/Cua/pin.json.
 *
 * Zero external runtime dependencies (Node 24+).
 *
 * Usage:
 *   node update-pin.mjs --check [--version <semver>] [--json] [--pin <path>]
 *   node update-pin.mjs --apply [--version <semver>] [--json] [--pin <path>]
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const DEFAULT_REPO = "trycua/cua";
export const DEFAULT_API_BASE = "https://api.github.com";
export const DEFAULT_RAW_BASE = "https://raw.githubusercontent.com";
export const DEFAULT_INSTALLED_PATH = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PIN_PATH = join(SCRIPT_DIR, "pin.json");
export const DEFAULT_SWIFT_PATH = resolve(SCRIPT_DIR, "../../Sources/Remy/CuaDependency.swift");
export const DEFAULT_NOTICES_PATH = join(SCRIPT_DIR, "THIRD_PARTY_NOTICES.md");

const TAG_RE = /^cua-driver-rs-v(\d+)\.(\d+)\.(\d+)$/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

export function parseSemver(version) {
  if (typeof version !== "string") return null;
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function normalizeVersion(input) {
  if (typeof input !== "string") {
    throw new Error(`Invalid semver version: ${String(input)}`);
  }
  const stripped = input
    .trim()
    .replace(/^cua-driver-rs-v/, "")
    .replace(/^v/, "");
  if (!parseSemver(stripped)) {
    throw new Error(`Invalid semver version "${input}" (expected X.Y.Z without prerelease suffix)`);
  }
  return stripped;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`Cannot compare invalid semver versions: "${a}" vs "${b}"`);
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function versionFromReleaseTag(tagName) {
  if (typeof tagName !== "string") return null;
  const match = TAG_RE.exec(tagName.trim());
  if (!match) return null;
  return `${match[1]}.${match[2]}.${match[3]}`;
}

export function selectDarwinArm64Asset(release, version) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const preferredName = `cua-driver-rs-${version}-darwin-arm64.tar.gz`;
  const binaryName = `cua-driver-rs-${version}-darwin-arm64-binary.tar.gz`;

  const preferred = assets.find((asset) => asset?.name === preferredName && asset?.browser_download_url);
  if (preferred) {
    return { asset: preferred, layout: "app-bundle" };
  }
  const binary = assets.find((asset) => asset?.name === binaryName && asset?.browser_download_url);
  if (binary) {
    return { asset: binary, layout: "binary" };
  }
  return null;
}

export function filterAndSortReleases(releases) {
  if (!Array.isArray(releases)) return [];
  const candidates = [];
  for (const release of releases) {
    if (!release || typeof release !== "object") continue;
    if (release.draft === true) continue;
    const version = versionFromReleaseTag(release.tag_name);
    if (!version) continue;
    // trycua/cua marks all 0.x cua-driver-rs-vX.Y.Z releases with prerelease:true on GitHub.
    // Nightlies and pre-releases are excluded by TAG_RE (requiring strict X.Y.Z).
    const selected = selectDarwinArm64Asset(release, version);
    if (!selected) continue;
    candidates.push({ release, version, ...selected });
  }
  candidates.sort((a, b) => compareSemver(b.version, a.version));
  return candidates;
}

export function parseChecksumsTxt(text) {
  const map = new Map();
  if (typeof text !== "string") return map;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("```")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const rawName = match[2].trim();
    map.set(rawName, digest);
    map.set(posix.basename(rawName), digest);
  }
  return map;
}

export function isSafeTarMember(entry) {
  if (typeof entry !== "string" || !entry || entry.includes("\0") || entry.includes("\\")) {
    return false;
  }
  const cleaned = entry.replace(/^\.\/+/, "");
  if (!cleaned || cleaned.startsWith("/") || cleaned.endsWith("/")) {
    return false;
  }
  const parts = cleaned.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

export function selectTarMember(entries, version) {
  const valid = entries
    .map((raw) => raw.trim())
    .filter((raw) => raw && !raw.endsWith("/"))
    .map((raw) => ({ raw, normalized: raw.replace(/^\.\/+/, "") }))
    .filter(({ raw }) => isSafeTarMember(raw));

  const exactApp = `cua-driver-rs-${version}-darwin-arm64/CuaDriver.app/Contents/MacOS/cua-driver`;
  const exactPrefixBin = `cua-driver-rs-${version}-darwin-arm64/cua-driver`;

  const strategies = [
    (item) => item.normalized === exactApp,
    (item) =>
      item.normalized === "CuaDriver.app/Contents/MacOS/cua-driver" ||
      item.normalized.endsWith("/CuaDriver.app/Contents/MacOS/cua-driver"),
    (item) => item.normalized === "cua-driver",
    (item) => item.normalized === exactPrefixBin,
    (item) => posix.basename(item.normalized) === "cua-driver",
  ];

  for (const predicate of strategies) {
    const found = valid.find(predicate);
    if (found) return found.raw;
  }
  return null;
}

export function selectNoticesMember(entries, version) {
  const valid = entries
    .map((raw) => raw.trim())
    .filter((raw) => raw && !raw.endsWith("/"))
    .map((raw) => ({ raw, normalized: raw.replace(/^\.\/+/, "") }))
    .filter(({ raw }) => isSafeTarMember(raw));

  const exact = `cua-driver-rs-${version}-darwin-arm64/THIRD_PARTY_NOTICES.md`;
  return (
    valid.find((item) => item.normalized === exact)?.raw ??
    valid.find((item) => item.normalized === "THIRD_PARTY_NOTICES.md")?.raw ??
    valid.find((item) => posix.basename(item.normalized) === "THIRD_PARTY_NOTICES.md")?.raw ??
    null
  );
}

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

export function findLineNumber(source, pattern) {
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (typeof pattern === "string" ? lines[i].includes(pattern) : pattern.test(lines[i])) {
      return i + 1;
    }
  }
  return null;
}

export function analyzePreDispatchRefusals({
  backgroundInputRs,
  typeTextRs,
  snapshotStoreRs,
  osBackendInputRs = null,
}) {
  const checks = [];

  // 1. type_text:window_not_found
  const windowConstLine = findLineNumber(
    backgroundInputRs ?? "",
    /pub\s+const\s+WINDOW_NOT_FOUND\s*:\s*&str\s*=\s*"window_not_found"/
  );
  const decideFnLine = findLineNumber(backgroundInputRs ?? "", /pub\s+fn\s+decide_background_input\b/);
  const notFoundArmLine = findLineNumber(backgroundInputRs ?? "", /WindowServerOwnership::NotFound\s*=>/);
  const windowNotFoundInCore = Boolean(windowConstLine && decideFnLine && notFoundArmLine && notFoundArmLine > decideFnLine);

  const policyCallLine = findLineNumber(typeTextRs ?? "", /background_keyboard_policy\s*\(/);
  const policyFnLine = findLineNumber(typeTextRs ?? "", /async\s+fn\s+background_keyboard_policy\b/);
  const policyUsesDecide = findLineNumber(typeTextRs ?? "", /decide_background_input\s*\(/);
  const windowNotFoundInMacos = Boolean(
    policyCallLine && policyFnLine && policyUsesDecide && policyUsesDecide > policyFnLine
  );

  checks.push({
    refusal: "type_text:window_not_found",
    ok: windowNotFoundInCore && windowNotFoundInMacos,
    evidence: [
      {
        file: "libs/cua-driver/rust/crates/cua-driver-core/src/background_input.rs",
        lines: { windowConstLine, decideFnLine, notFoundArmLine },
      },
      {
        file: "libs/cua-driver/rust/crates/platform-macos/src/tools/type_text.rs",
        lines: { policyCallLine, policyFnLine, policyUsesDecide },
      },
    ],
  });

  // 2. type_text:stale_element_token
  const staleCodeLine = findLineNumber(snapshotStoreRs ?? "", /"stale_element_token"/);
  const resolveFnLine = findLineNumber(snapshotStoreRs ?? "", /pub\s+fn\s+resolve\s*\(/);
  const staleReturnLine = findLineNumber(snapshotStoreRs ?? "", /Err\(\s*stale_token_refusal\s*\(/);
  const staleInCore = Boolean(
    staleCodeLine && resolveFnLine && staleReturnLine && staleReturnLine > resolveFnLine
  );

  let dispatchResolveFile = null;
  let dispatchResolveLine = null;
  let typeTextWiringLine = null;
  if (typeof osBackendInputRs === "string" && osBackendInputRs.length > 0) {
    const rLine = findLineNumber(osBackendInputRs, /\.snapshots\(\)\.resolve\s*\(/);
    const tLine = findLineNumber(osBackendInputRs, /"type_text"/);
    if (rLine && tLine) {
      dispatchResolveFile = "libs/cua-driver/rust/crates/cua-driver-core/src/os_backend/input.rs";
      dispatchResolveLine = rLine;
      typeTextWiringLine = tLine;
    }
  }
  if (!dispatchResolveFile) {
    const legacyLine = findLineNumber(typeTextRs ?? "", /snapshots\.resolve\s*\(/);
    if (legacyLine) {
      dispatchResolveFile = "libs/cua-driver/rust/crates/platform-macos/src/tools/type_text.rs";
      dispatchResolveLine = legacyLine;
    }
  }

  checks.push({
    refusal: "type_text:stale_element_token",
    ok: staleInCore && Boolean(dispatchResolveFile),
    evidence: [
      {
        file: "libs/cua-driver/rust/crates/cua-driver-core/src/snapshot_store.rs",
        lines: { staleCodeLine, resolveFnLine, staleReturnLine },
      },
      {
        file: dispatchResolveFile ?? "libs/cua-driver/rust/crates/cua-driver-core/src/os_backend/input.rs",
        lines: { dispatchResolveLine, typeTextWiringLine },
      },
    ],
  });

  return {
    verified: checks.every((c) => c.ok),
    checks,
  };
}

function makeHeaders({ accept = "*/*", token, url, apiOrigin }) {
  const headers = {
    "User-Agent": "remy-cua-update-pin",
    Accept: accept,
  };
  if (token && apiOrigin) {
    try {
      if (new URL(url).origin === apiOrigin) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // ignore invalid URL
    }
  }
  return headers;
}

async function fetchJson(url, { fetchImpl = globalThis.fetch, token, apiOrigin, timeoutMs = 30_000 } = {}) {
  const response = await fetchImpl(url, {
    headers: makeHeaders({ accept: "application/vnd.github+json", token, url, apiOrigin }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const snippet = (await response.text().catch(() => "")).slice(0, 200);
    const error = new Error(`HTTP ${response.status} fetching ${url}${snippet ? `: ${snippet}` : ""}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

async function fetchText(url, { fetchImpl = globalThis.fetch, token, apiOrigin, timeoutMs = 30_000 } = {}) {
  const response = await fetchImpl(url, {
    headers: makeHeaders({ accept: "text/plain, */*", token, url, apiOrigin }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status} fetching ${url}`);
    error.status = response.status;
    throw error;
  }
  return response.text();
}

async function downloadFileWithSha256(url, destPath, { fetchImpl = globalThis.fetch, timeoutMs = 300_000 } = {}) {
  const response = await fetchImpl(url, {
    headers: { "User-Agent": "remy-cua-update-pin" },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} downloading ${url}`);
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    writeFileSync(destPath, buf);
    return sha256Buffer(buf);
  }
  const hash = createHash("sha256");
  const writer = createWriteStream(destPath);
  const readable = Readable.fromWeb(response.body);
  readable.on("data", (chunk) => hash.update(chunk));
  await pipeline(readable, writer);
  return hash.digest("hex");
}

export async function resolveReleaseCommit(
  release,
  { repo = DEFAULT_REPO, apiBase = DEFAULT_API_BASE, token, fetchImpl = globalThis.fetch } = {}
) {
  const candidate = release?.target_commitish;
  if (typeof candidate === "string" && COMMIT_SHA_RE.test(candidate)) {
    return candidate;
  }
  const tagName = release?.tag_name;
  if (typeof tagName !== "string" || !tagName) {
    throw new Error("Release is missing tag_name and valid target_commitish");
  }
  const apiOrigin = new URL(apiBase).origin;
  const refUrl = `${apiBase.replace(/\/+$/, "")}/repos/${repo}/git/ref/tags/${encodeURIComponent(tagName)}`;
  const ref = await fetchJson(refUrl, { fetchImpl, token, apiOrigin });
  const obj = ref?.object;
  if (obj?.type === "commit" && COMMIT_SHA_RE.test(obj.sha ?? "")) {
    return obj.sha;
  }
  if (obj?.type === "tag" && COMMIT_SHA_RE.test(obj.sha ?? "")) {
    const tagUrl = `${apiBase.replace(/\/+$/, "")}/repos/${repo}/git/tags/${obj.sha}`;
    const tagObj = await fetchJson(tagUrl, { fetchImpl, token, apiOrigin });
    if (tagObj?.object?.type === "commit" && COMMIT_SHA_RE.test(tagObj.object.sha ?? "")) {
      return tagObj.object.sha;
    }
  }
  throw new Error(`Could not resolve 40-hex commit SHA for tag ${tagName}`);
}

export async function fetchTargetRelease({
  version = null,
  repo = DEFAULT_REPO,
  apiBase = DEFAULT_API_BASE,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "",
  fetchImpl = globalThis.fetch,
  maxPages = 5,
} = {}) {
  const base = apiBase.replace(/\/+$/, "");
  const apiOrigin = new URL(base).origin;

  if (version) {
    const normalized = normalizeVersion(version);
    const tag = `cua-driver-rs-v${normalized}`;
    const release = await fetchJson(`${base}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, {
      fetchImpl,
      token,
      apiOrigin,
    });
    if (release.draft === true) {
      throw new Error(`Release ${tag} is a draft and cannot be pinned`);
    }
    const selected = selectDarwinArm64Asset(release, normalized);
    if (!selected) {
      throw new Error(`Release ${tag} has no supported darwin-arm64 tarball asset`);
    }
    return { release, version: normalized, ...selected };
  }

  for (let page = 1; page <= maxPages; page += 1) {
    const pageUrl = `${base}/repos/${repo}/releases?per_page=100&page=${page}`;
    const batch = await fetchJson(pageUrl, { fetchImpl, token, apiOrigin });
    if (!Array.isArray(batch) || batch.length === 0) break;
    const candidates = filterAndSortReleases(batch);
    if (candidates.length > 0) {
      return candidates[0];
    }
    if (batch.length < 100) break;
  }

  throw new Error(`No non-nightly cua-driver-rs-v<semver> release with darwin-arm64 assets found in ${repo}`);
}

export async function verifyPreDispatchRefusalsFromRemote(
  commit,
  { repo = DEFAULT_REPO, rawBase = DEFAULT_RAW_BASE, fetchImpl = globalThis.fetch } = {}
) {
  const base = `${rawBase.replace(/\/+$/, "")}/${repo}/${commit}`;
  const [backgroundInputRs, typeTextRs, snapshotStoreRs, osBackendInputRs] = await Promise.all([
    fetchText(`${base}/libs/cua-driver/rust/crates/cua-driver-core/src/background_input.rs`, { fetchImpl }),
    fetchText(`${base}/libs/cua-driver/rust/crates/platform-macos/src/tools/type_text.rs`, { fetchImpl }),
    fetchText(`${base}/libs/cua-driver/rust/crates/cua-driver-core/src/snapshot_store.rs`, { fetchImpl }),
    fetchText(`${base}/libs/cua-driver/rust/crates/cua-driver-core/src/os_backend/input.rs`, { fetchImpl }).catch(
      (err) => {
        if (err?.status === 404) return null;
        throw err;
      }
    ),
  ]);

  const result = analyzePreDispatchRefusals({
    backgroundInputRs,
    typeTextRs,
    snapshotStoreRs,
    osBackendInputRs,
  });
  return { commit, ...result };
}

export function inspectAndExtractTarball(tarballPath, version) {
  const rawList = execFileSync("tar", ["-tzf", tarballPath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const entries = rawList.split(/\r?\n/).filter(Boolean);
  const member = selectTarMember(entries, version);
  if (!member) {
    throw new Error(`Could not locate a safe cua-driver binary member inside ${basename(tarballPath)}`);
  }

  const extractDir = mkdtempSync(join(tmpdir(), "remy-cua-extract-"));
  try {
    const extractBase = resolve(extractDir);
    execFileSync("tar", ["-xzf", tarballPath, "-C", extractDir, member], { stdio: "pipe" });
    const extractedBinary = resolve(extractDir, member);
    if (!extractedBinary.startsWith(extractBase + sep)) {
      throw new Error(`Extracted member escaped temp directory: ${member}`);
    }
    const stat = lstatSync(extractedBinary);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Archive member is not a regular file: ${member}`);
    }
    const binarySha256 = sha256File(extractedBinary);

    let noticesContent = null;
    const noticesMember = selectNoticesMember(entries, version);
    if (noticesMember) {
      execFileSync("tar", ["-xzf", tarballPath, "-C", extractDir, noticesMember], { stdio: "pipe" });
      const extractedNotices = resolve(extractDir, noticesMember);
      if (extractedNotices.startsWith(extractBase + sep)) {
        const noticesStat = lstatSync(extractedNotices);
        if (noticesStat.isFile() && !noticesStat.isSymbolicLink()) {
          noticesContent = readFileSync(extractedNotices, "utf8");
        }
      }
    }

    return { member, binarySha256, noticesContent };
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

export function writeFileAtomic(targetPath, content) {
  const dir = dirname(targetPath);
  const tmpPath = join(dir, `.${basename(targetPath)}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`);
  writeFileSync(tmpPath, content, "utf8");
  try {
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export function updateCuaDependencySwift(swiftPath, { version, upstreamCommit, binarySha256 }) {
  const original = readFileSync(swiftPath, "utf8");
  const revRe = /^([ \t]*static let sourceRevision = ")[0-9a-f]{40}(".*)$/m;
  const shaRe = /^([ \t]*static let executableSHA256 = ")[0-9a-f]{64}(".*)$/m;

  if (!revRe.test(original) || !shaRe.test(original)) {
    throw new Error(`Could not locate sourceRevision / executableSHA256 pins in ${swiftPath}`);
  }

  let updated = original.replace(revRe, `$1${upstreamCommit}" // cua-driver-rs-v${version}`);
  updated = updated.replace(shaRe, `$1${binarySha256}$2`);

  if (updated !== original) {
    writeFileAtomic(swiftPath, updated);
    return true;
  }
  return false;
}

export function buildUpdatedPin(currentPin, { version, url, tarballSha256, member, binarySha256, upstreamCommit, patchSha256 }) {
  const previousCommit = currentPin?.peer_check?.upstream_commit ?? null;
  const commitChanged = previousCommit !== upstreamCommit;
  return {
    version,
    url,
    tarball_sha256: tarballSha256,
    member,
    installed: currentPin?.installed || DEFAULT_INSTALLED_PATH,
    sha256: binarySha256,
    peer_check: {
      upstream_commit: upstreamCommit,
      patch_sha256: patchSha256,
      sha256: commitChanged ? null : (currentPin?.peer_check?.sha256 ?? null),
    },
  };
}

export async function checkForUpdate({
  pinPath = DEFAULT_PIN_PATH,
  version = null,
  repo = DEFAULT_REPO,
  apiBase = DEFAULT_API_BASE,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "",
  fetchImpl = globalThis.fetch,
} = {}) {
  const currentPin = JSON.parse(readFileSync(pinPath, "utf8"));
  const currentVersion = normalizeVersion(currentPin.version);
  const target = await fetchTargetRelease({ version, repo, apiBase, token, fetchImpl });
  const comparison = compareSemver(target.version, currentVersion);
  const updateAvailable = version ? target.version !== currentVersion : comparison > 0;

  return {
    currentVersion,
    targetVersion: target.version,
    tagName: target.release.tag_name,
    assetName: target.asset.name,
    assetLayout: target.layout,
    assetUrl: target.asset.browser_download_url,
    updateAvailable,
    target,
    currentPin,
  };
}

export async function applyUpdate({
  pinPath = DEFAULT_PIN_PATH,
  swiftPath = null,
  noticesPath = null,
  version = null,
  repo = DEFAULT_REPO,
  apiBase = DEFAULT_API_BASE,
  rawBase = DEFAULT_RAW_BASE,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "",
  fetchImpl = globalThis.fetch,
} = {}) {
  const check = await checkForUpdate({ pinPath, version, repo, apiBase, token, fetchImpl });
  const { target, currentPin, currentVersion, targetVersion } = check;
  const upstreamCommit = await resolveReleaseCommit(target.release, { repo, apiBase, token, fetchImpl });

  // Verify CUA_PRE_DISPATCH_REFUSALS markers in upstream source before accepting the bump.
  const refusals = await verifyPreDispatchRefusalsFromRemote(upstreamCommit, {
    repo,
    rawBase,
    fetchImpl,
  });
  if (!refusals.verified) {
    const failed = refusals.checks
      .filter((c) => !c.ok)
      .map((c) => c.refusal)
      .join(", ");
    throw new Error(
      `Upstream ${target.release.tag_name} (${upstreamCommit}) failed CUA_PRE_DISPATCH_REFUSALS verification for: ${failed}. Review brain/src/index.ts before updating pin.json.`
    );
  }

  // Verify against checksums.txt when present on the release.
  const assets = Array.isArray(target.release.assets) ? target.release.assets : [];
  const checksumsAsset = assets.find((a) => a?.name === "checksums.txt" && a?.browser_download_url);
  let expectedTarballSha256 = null;
  let checksumsVerified = false;
  if (checksumsAsset) {
    const checksumsText = await fetchText(checksumsAsset.browser_download_url, { fetchImpl });
    const checksums = parseChecksumsTxt(checksumsText);
    expectedTarballSha256 = checksums.get(target.asset.name) ?? null;
    if (!expectedTarballSha256) {
      throw new Error(`checksums.txt in ${target.release.tag_name} does not list ${target.asset.name}`);
    }
  }

  let githubDigestSha256 = null;
  if (typeof target.asset.digest === "string" && target.asset.digest.startsWith("sha256:")) {
    const candidate = target.asset.digest.slice("sha256:".length).toLowerCase();
    if (SHA256_RE.test(candidate)) {
      githubDigestSha256 = candidate;
    }
  }
  if (expectedTarballSha256 && githubDigestSha256 && expectedTarballSha256 !== githubDigestSha256) {
    throw new Error(
      `Release checksum mismatch between checksums.txt (${expectedTarballSha256}) and GitHub asset digest (${githubDigestSha256}) for ${target.asset.name}`
    );
  }

  const workDir = mkdtempSync(join(tmpdir(), "remy-cua-download-"));
  try {
    const tarballPath = join(workDir, target.asset.name);
    const actualTarballSha256 = await downloadFileWithSha256(target.asset.browser_download_url, tarballPath, {
      fetchImpl,
    });

    if (expectedTarballSha256) {
      if (actualTarballSha256 !== expectedTarballSha256) {
        throw new Error(
          `Downloaded ${target.asset.name} SHA-256 mismatch: expected ${expectedTarballSha256} (checksums.txt), got ${actualTarballSha256}`
        );
      }
      checksumsVerified = true;
    }
    if (githubDigestSha256 && actualTarballSha256 !== githubDigestSha256) {
      throw new Error(
        `Downloaded ${target.asset.name} SHA-256 mismatch: expected ${githubDigestSha256} (GitHub digest), got ${actualTarballSha256}`
      );
    }

    const { member, binarySha256, noticesContent } = inspectAndExtractTarball(tarballPath, targetVersion);

    const patchPath = join(dirname(pinPath), "peer-requirement.patch");
    const patchSha256 = existsSync(patchPath)
      ? sha256File(patchPath)
      : (currentPin?.peer_check?.patch_sha256 ?? null);

    const nextPin = buildUpdatedPin(currentPin, {
      version: targetVersion,
      url: target.asset.browser_download_url,
      tarballSha256: actualTarballSha256,
      member,
      binarySha256,
      upstreamCommit,
      patchSha256,
    });

    const serialized = `${JSON.stringify(nextPin, null, 2)}\n`;
    const previousSerialized = readFileSync(pinPath, "utf8");
    const pinChanged = serialized !== previousSerialized;
    if (pinChanged) {
      writeFileAtomic(pinPath, serialized);
    }

    let swiftUpdated = false;
    if (swiftPath && existsSync(swiftPath)) {
      swiftUpdated = updateCuaDependencySwift(swiftPath, {
        version: targetVersion,
        upstreamCommit,
        binarySha256,
      });
    }

    let noticesUpdated = false;
    if (noticesPath && noticesContent && existsSync(noticesPath)) {
      const previousNotices = readFileSync(noticesPath, "utf8");
      if (previousNotices !== noticesContent) {
        writeFileAtomic(noticesPath, noticesContent);
        noticesUpdated = true;
      }
    }

    return {
      previousVersion: currentVersion,
      version: targetVersion,
      tagName: target.release.tag_name,
      upstreamCommit,
      url: nextPin.url,
      assetLayout: target.layout,
      member: nextPin.member,
      tarballSha256: nextPin.tarball_sha256,
      binarySha256: nextPin.sha256,
      checksumsVerified,
      refusals,
      pinChanged,
      swiftUpdated,
      noticesUpdated,
      pin: nextPin,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export function parseArgs(argv) {
  const args = {
    mode: null,
    json: false,
    version: null,
    pinPath: DEFAULT_PIN_PATH,
    customPin: false,
    swiftPath: null,
    noSwift: false,
    noticesPath: null,
    noNotices: false,
    repo: DEFAULT_REPO,
    apiBase: DEFAULT_API_BASE,
    rawBase: DEFAULT_RAW_BASE,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--check":
        if (args.mode && args.mode !== "check") throw new Error("Specify only one of --check or --apply");
        args.mode = "check";
        break;
      case "--apply":
        if (args.mode && args.mode !== "apply") throw new Error("Specify only one of --check or --apply");
        args.mode = "apply";
        break;
      case "--json":
        args.json = true;
        break;
      case "--version":
        if (i + 1 >= argv.length) throw new Error("--version requires a semver argument");
        args.version = normalizeVersion(argv[++i]);
        break;
      case "--pin":
        if (i + 1 >= argv.length) throw new Error("--pin requires a file path");
        args.pinPath = resolve(argv[++i]);
        args.customPin = true;
        break;
      case "--swift":
        if (i + 1 >= argv.length) throw new Error("--swift requires a file path");
        args.swiftPath = resolve(argv[++i]);
        break;
      case "--no-swift":
        args.noSwift = true;
        break;
      case "--notices":
        if (i + 1 >= argv.length) throw new Error("--notices requires a file path");
        args.noticesPath = resolve(argv[++i]);
        break;
      case "--no-notices":
        args.noNotices = true;
        break;
      case "--repo":
        if (i + 1 >= argv.length) throw new Error("--repo requires owner/name");
        args.repo = argv[++i];
        break;
      case "--api-base":
        if (i + 1 >= argv.length) throw new Error("--api-base requires a URL");
        args.apiBase = argv[++i];
        break;
      case "--raw-base":
        if (i + 1 >= argv.length) throw new Error("--raw-base requires a URL");
        args.rawBase = argv[++i];
        break;
      case "-h":
      case "--help":
        args.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!args.help && !args.mode) {
    args.mode = "check";
  }

  const isDefaultPin = resolve(args.pinPath) === resolve(DEFAULT_PIN_PATH);
  if (!args.noSwift && !args.swiftPath && isDefaultPin) {
    args.swiftPath = DEFAULT_SWIFT_PATH;
  }
  if (!args.noNotices && !args.noticesPath && isDefaultPin) {
    args.noticesPath = DEFAULT_NOTICES_PATH;
  }
  return args;
}

const USAGE = `Usage: node update-pin.mjs [--check | --apply] [options]

Options:
  --check              Exit 0 if pin.json is up to date, exit 2 if a newer release is available
  --apply              Download, verify, and atomically update pin.json (and CuaDependency.swift)
  --version <semver>   Target a specific cua-driver-rs-v<semver> release (e.g. 0.86.0)
  --json               Print machine-readable JSON to stdout
  --pin <path>         Path to pin.json (default: nodes/mac/ThirdParty/Cua/pin.json)
  --swift <path>       Path to CuaDependency.swift to keep in sync
  --no-swift           Do not modify CuaDependency.swift
  --notices <path>     Path to THIRD_PARTY_NOTICES.md to refresh from tarball
  --no-notices         Do not modify THIRD_PARTY_NOTICES.md
  --api-base <url>     Override GitHub API base URL
  --raw-base <url>     Override raw.githubusercontent.com base URL
  -h, --help           Show this help text
`;

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  if (args.mode === "check") {
    const result = await checkForUpdate({
      pinPath: args.pinPath,
      version: args.version,
      repo: args.repo,
      apiBase: args.apiBase,
    });
    const summary = {
      status: result.updateAvailable ? "update_available" : "up_to_date",
      currentVersion: result.currentVersion,
      targetVersion: result.targetVersion,
      tagName: result.tagName,
      assetName: result.assetName,
      assetLayout: result.assetLayout,
      assetUrl: result.assetUrl,
      updateAvailable: result.updateAvailable,
    };
    if (args.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else if (result.updateAvailable) {
      process.stdout.write(
        `cua-driver update available: ${result.currentVersion} -> ${result.targetVersion} (${result.tagName}, ${result.assetName})\n`
      );
    } else {
      process.stdout.write(`cua-driver is up to date at ${result.currentVersion} (${result.tagName})\n`);
    }
    return result.updateAvailable ? 2 : 0;
  }

  const applied = await applyUpdate({
    pinPath: args.pinPath,
    swiftPath: args.noSwift ? null : args.swiftPath,
    noticesPath: args.noNotices ? null : args.noticesPath,
    version: args.version,
    repo: args.repo,
    apiBase: args.apiBase,
    rawBase: args.rawBase,
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(applied, null, 2)}\n`);
  } else {
    process.stdout.write(
      `Updated cua-driver pin: ${applied.previousVersion} -> ${applied.version} (${applied.tagName}, commit ${applied.upstreamCommit})\n` +
        `  tarball_sha256: ${applied.tarballSha256}${applied.checksumsVerified ? " (verified via checksums.txt)" : ""}\n` +
        `  member:         ${applied.member}\n` +
        `  sha256:         ${applied.binarySha256}\n` +
        `  refusals:       ${applied.refusals.verified ? "verified" : "FAILED"}\n`
    );
  }
  return 0;
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`update-pin: ${error?.message || String(error)}\n`);
      process.exitCode = 1;
    }
  );
}
