// Every check this repository runs, in one place: `scripts/check` runs the ones a change needs on your machine, and
// .github/workflows/ci.yml runs the same ones on GitHub. scripts/ci/README.md explains the fields.
//
// `inputs` decides when a check runs, so list everything it reads: a folder ends in "/", and "!" leaves a path out.

const NODE = 24
const pnpm = { run: "corepack pnpm install --frozen-lockfile" }
const npm = { run: "npm ci --no-audit --no-fund" }
// Home's tests load the Brain's real core, and these are the files outside brain/src/core/ that it loads. check.test.mjs says when one is missing.
const loadedByCore = [
  "app-results", "approval-keys", "apps", "bots", "bulk", "calendar", "calendar-behind", "calendar-marks", "calendar-prep", "calendar-store",
  "connection-removals", "contacts", "device-keys", "devices", "feed", "feed-core", "feed-sources", "gmail-metadata",
  "homes", "itinerary", "mail-contract", "mail-facts", "mail-judge", "mail-kind", "mail-read", "mail-scan", "mail-source",
  "outlook-grants", "outlook-mail", "phone/audio", "plans", "promises", "recent-mail", "remote-approval", "run-language", "runs", "saved-replies", "triage", "untrusted"
].map((name) => `brain/src/${name}.ts`)
const coreInputs = ["brain/src/bot-templates.ts", "brain/src/bot-contract.ts", "brain/src/core-contract.ts", "brain/src/event-contract.ts",
  "brain/src/repeats.ts", "brain/package.json", "brain/tsconfig.json", "brain/src/core/", ...loadedByCore]
const adapterInputs = [...coreInputs, "brain/pnpm-lock.yaml", "runner/src/", "runner/test/core-brain.ts", "runner/test/harness.ts",
  "runner/test/brain.ts", "runner/test/scripted.ts", "runner/package.json", "runner/package-lock.json"]
const runnerTests = ["test/core.test.ts", "test/files.test.ts"]
const serverTests = ["test/core.e2e.test.mjs", "test/core-left.test.mjs"]
const home = {
  inputs: ["nodes/mac/Home/", "nodes/mac/release-notes/", "nodes/mac/Resources/TVGuide/", "nodes/mac/Sources/Remy/HomeLink.swift",
    ...coreInputs, "nodes/mac/CodeServer/src/waits.ts"],
  cwd: "nodes/mac/Home", node: NODE, install: npm,
}

export const checks = {
  brain: {
    inputs: ["brain/", "jarvis-keys/wrangler.toml"],
    cwd: "brain", node: NODE, install: pnpm, cores: 4,
    steps: [
      ["corepack pnpm typecheck", {
        nodeTests: "test/*.test.ts",
        // Files whose tests take over 20 s in one process, and how many processes share them.
        split: { "test/runs-home.test.ts": 6, "test/request-receipts-home.test.ts": 6, "test/cleanup.test.ts": 4, "test/devices.test.ts": 3 },
      }],
    ],
  },
  "runner-core": {
    inputs: [...adapterInputs, "runner/test/"],
    cwd: "runner", node: NODE, install: npm, uses: ["brain"], cores: 2, testFiles: runnerTests,
    steps: [
      [`unset REMY_BRAIN CODEX_DIR; node --experimental-transform-types --input-type=module -e 'import { hasCore } from "./test/core-brain.ts"; if (!hasCore) throw Error("Core unavailable")'`],
      [`unset REMY_BRAIN CODEX_DIR; node --experimental-transform-types --no-warnings --test --test-timeout=120000 ${runnerTests.join(" ")}`],
    ],
  },
  "code-server-core": {
    inputs: [...adapterInputs, "nodes/mac/CodeServer/", "vendor/t3code/"],
    cwd: "nodes/mac/CodeServer", node: "26.14.0", install: npm, uses: ["brain", "runner-core"], cores: 4, testFiles: serverTests,
    steps: [
      [`cd ../../../vendor/t3code && npx --yes pnpm@12.26.0 install --frozen-lockfile --ignore-scripts --filter 't3...' --filter '@t3tools/scripts'`],
      ['cd ../../../vendor/t3code/apps/server && PATH="$PWD/node_modules/.bin:$PATH" vp pack'],
      ["npm run build"],
      [`unset REMY_BRAIN; node --input-type=module -e 'import { hasCore } from "../../../runner/test/core-brain.ts"; if (!hasCore) throw Error("Core unavailable")'`],
      [`unset REMY_BRAIN REMY_ADAPTER_BUNDLE T3_SERVER_ENTRY; node --test --test-concurrency=1 ${serverTests.join(" ")}`],
    ],
  },
  admin: {
    inputs: ["admin/"],
    cwd: "admin", node: NODE, install: npm, cores: 2,
    steps: [["npm run build", { nodeTests: "test/*.test.ts" }]],
  },
  home: { ...home, cores: 4, steps: [["npm run build", "npx vitest run"]] },
  "home-budget": {
    ...home, cores: 2,
    needs: { command: "google-chrome", why: "Google Chrome on Linux (it reads /proc)" },
    steps: [["npm run build"], ['CHROME="$(command -v google-chrome)" npm run bench:load -- --guard --no-build']],
  },
  overlays: {
    // One of each thing that opens over the page, opened and closed in the engines the apps run in, with no Brain behind them.
    inputs: ["browser/", "src/index.css", "src/assets/dither-still.light.png", "src/assets/dither-still.dark.png", "src/components/detail-card.tsx", "src/components/in-place.tsx", "src/hooks/use-field-popover.ts",
      ...["alert-dialog", "button", "dialog", "dropdown-menu", "popover", "sheet"].map((name) => `src/components/ui/${name}.tsx`),
      ...["cursor", "detail", "motion", "utils"].map((name) => `src/lib/${name}.ts`)].map((path) => "nodes/mac/Home/" + path),
    cwd: "nodes/mac/Home/browser", node: NODE, uses: ["home"], cores: 4,
    // GitHub's machines also need the system's packages. A download there can stop for good, so each has a limit; apt runs as root, and only root can stop it.
    steps: [['${CI:+sudo env "PATH=$PATH" timeout -k 5 180 npx playwright install-deps chromium webkit}'], ["${CI:+timeout -k 5 180} npx playwright install chromium webkit"], ["node --test overlays.mjs"]],
  },
  journeys: {
    // The real Brain, jarvis-keys and Home together, used as a person would, with stand-ins for everything outside.
    inputs: ["e2e/", "scripts/ci/journeys.sh", "brain/", "jarvis-keys/", ...home.inputs, "nodes/mac/Sources/Remy/BrainLink.swift", "runner/src/sign-in.ts", "nodes/mac/.gitignore"],
    cwd: "e2e", node: NODE, uses: ["brain", "jarvis-keys", "home"], cores: 4,
    needs: { command: "google-chrome", why: "Google Chrome" },
    steps: [["../scripts/ci/journeys.sh"]],
  },
  "mac-evals": { inputs: ["nodes/mac/evals/"], cwd: "nodes/mac/evals", node: NODE, cores: 1, steps: [["npm test"]] },
  "jarvis-keys": {
    inputs: ["jarvis-keys/"],
    cwd: "jarvis-keys", node: NODE, install: pnpm, cores: 2,
    steps: [["corepack pnpm typecheck", "corepack pnpm test"]],
  },
  "release-version": {
    inputs: ["nodes/mac/Info.plist", "nodes/mac/CHANGELOG.md", "nodes/mac/Makefile", "nodes/windows/pyproject.toml", "nodes/windows/CHANGELOG.md",
      "nodes/windows/packaging/build.ps1", "nodes/windows/tests/test_release_build.py",
      "scripts/ci/check-release-version.py", "scripts/ci/test-release-version.py", "scripts/ci/install-guard-python.ps1"],
    python: true, cores: 1,
    // It compares with the base commit, so the same files can pass on one base and fail on another.
    base: true,
    steps: [["python3 -I -B scripts/ci/test-release-version.py", 'python3 -I -B scripts/ci/check-release-version.py pr "$CHECK_BASE"']],
  },
  "test-isolation": {
    inputs: ["", "!vendor/t3code/", "!vendor/t3code-patches/"],
    inPlan: true, cores: 1,
    steps: [["python3 -I -B scripts/ci/test-test-isolation.py", "python3 -I -B scripts/ci/check-test-isolation.py", "node --test scripts/ci/check.test.mjs scripts/ci/land.test.mjs"]],
  },
  lint: {
    inputs: ["brain/src/", "nodes/mac/Home/src/", "nodes/mac/Sources/", "nodes/mac/RemyCode/Sources/", "nodes/mac/CodeServer/src/", "runner/src/", "scripts/lint", "scripts/ci/lint/"],
    cwd: "scripts/ci/lint", install: npm, cores: 2,
    // A change is judged by whether it makes its base worse. It comes after test-isolation, because a failure in the plan skips the rest.
    base: true, inPlan: true,
    steps: [["node lint.mjs"]],
  },
  "lint-tests": {
    inputs: ["scripts/ci/lint/", "!scripts/ci/lint/baseline.json"],
    cwd: "scripts/ci/lint", node: NODE, install: npm, cores: 2,
    steps: [["node --test lint.test.mjs"]],
  },
  remycode: {
    inputs: ["nodes/mac/RemyCode/"],
    cwd: "nodes/mac/RemyCode", cores: 4,
    needs: { command: "swift", why: "a Swift toolchain" },
    steps: [[{ swiftTests: "-Xswiftc -warnings-as-errors" }]],
  },
  swift: {
    inputs: ["nodes/mac/Sources/", "nodes/mac/Tests/", "nodes/mac/Resources/", "nodes/mac/ThirdParty/", "nodes/mac/Package.swift", "nodes/mac/Package.resolved",
      "nodes/mac/Info.plist", "nodes/mac/Home/index.html", "nodes/mac/Makefile", "nodes/mac/scripts/tree-sha256.sh", "nodes/mac/RemyCode/"],
    cwd: "nodes/mac", os: "macos", cores: 8, exclusive: true, buildCache: true,
    needs: { command: "swift", why: "a Mac with Swift 6.3" },
    steps: [["make vendor"], [{ swiftTests: "--force-resolved-versions" }]],
  },
}
