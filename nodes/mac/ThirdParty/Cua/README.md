# Embedded Cua Driver

`pin.json` records the verified upstream `cua-driver-rs` release (currently
`0.86.0`, commit `c0d4b49c851fc27859d9ecf39e6e3782900fb264`) and the opt-in
peer-check build metadata for the same revision. The peer-check build applies
the JARA-122 patch so the daemon checks each socket peer's audit token for
Remy's designated requirement, or the driver's designated requirement with a
Remy parent.

## Keeping the pin up to date

Use `update-pin.mjs` (Node 24+, zero external dependencies) to check for or
apply new non-nightly `cua-driver-rs-v<semver>` releases:

```bash
# Exit 0 if up to date, exit 2 if a newer release is available
node nodes/mac/ThirdParty/Cua/update-pin.mjs --check --json

# Download, verify checksums.txt + extracted binary SHA-256 + refusal markers,
# and atomically update pin.json (and CuaDependency.swift / THIRD_PARTY_NOTICES.md)
node nodes/mac/ThirdParty/Cua/update-pin.mjs --apply

# Pin a specific semver release
node nodes/mac/ThirdParty/Cua/update-pin.mjs --apply --version 0.86.0
```

- **Local dev opt-in:** set `REMY_CUA_AUTO_UPDATE=1` when running `fetch.sh`
  to run `update-pin.mjs --apply` before staging. Default builds
  (`REMY_CUA_AUTO_UPDATE=0`) stay 100% deterministic and pinned.
- **Automated PRs:** `.github/workflows/cua-auto-update.yml` checks daily (and
  on `workflow_dispatch`), runs `update-pin.mjs --apply`, verifies
  `update-pin.test.mjs` and `test-vendor-trust.py`, and opens or updates a PR
  whenever a new `cua-driver-rs` release is published.

## `CUA_PRE_DISPATCH_REFUSALS` verification

A pin bump requires re-verifying `CUA_PRE_DISPATCH_REFUSALS` in
`brain/src/index.ts` against the new driver source (`update-pin.mjs --apply`
enforces these markers automatically before writing `pin.json`).

Verified against `cua-driver-rs-v0.86.0` (`c0d4b49c851fc27859d9ecf39e6e3782900fb264`):

- `type_text:window_not_found`:
  - `libs/cua-driver/rust/crates/platform-macos/src/tools/type_text.rs:159-168,868-938`
    (`deliver_type_text` runs `background_keyboard_policy` before any focus click
    or input delivery and returns early on refusal)
  - `libs/cua-driver/rust/crates/cua-driver-core/src/background_input.rs:144,235-264`
    (`decide_background_input` checks `WindowServerOwnership::NotFound` first
    for both `InsertText` and `AxSemantic`, returning `WINDOW_NOT_FOUND` with
    no actuator run)
- `type_text:stale_element_token`:
  - `libs/cua-driver/rust/crates/cua-driver-core/src/os_backend/mod.rs:167-170`
    (`DesktopTool::dispatch` parses `Input::text` before calling `os.type_text`)
  - `libs/cua-driver/rust/crates/cua-driver-core/src/os_backend/input.rs:81-92,132-141`
    (`Input::text` -> `Input::resolve` invokes `os.snapshots().resolve(...)?`
    before `deliver_type_text`)
  - `libs/cua-driver/rust/crates/cua-driver-core/src/snapshot_store.rs:175-192,997-1034`
    (`SnapshotStore::resolve` returns `stale_token_refusal` with refusal code
    `"stale_element_token"` before input dispatch)

## Peer-check source build (macOS)

To independently test the peer-check source on ARM64 macOS, run from
`nodes/mac` with Xcode 26.3 (17C529), git, Python 3 and rustup. Note that
`peer-requirement.patch` must be rebased and re-verified on macOS after an
upstream pin bump before approving `peer_check.sha256`. This checks the source
and patch pins, builds, runs the admission tests and prints the digest without
staging a binary:

```bash
bash ThirdParty/Cua/build-driver.sh --check-source
```

The fixed `/tmp/remy-cua-driver` build path is part of reproducibility;
the script refuses to reuse it and cleans it up. The same-signer test
is explicitly ignored on shared Macs; run it only in a disposable
environment with a throwaway signing identity.

The peer-check binary's release pin is unset (`null`) until two independent
inputs produce identical bytes or a controlled release job produces a signed,
pinned artifact. While it is unset, `REMY_CUA_PEER_CHECK=1` refuses to
build a package. The default package still uses the upstream archive pin.

Once the release pin is approved, use `HARDENED_RUNTIME=1 REMY_CUA_PEER_CHECK=1`
for the isolated signed device retest. The signer rechecks the raw binary, seals
the signed binary's digest and mode into the app, and fails instead of
switching to the upstream build. The running app checks the seal against
its own loaded code identity before trusting that digest.
