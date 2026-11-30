# Embedded Cua Driver

`pin.json` records the upstream 0.38.0 release and the opt-in peer-check
build of the same revision. The latter uses the JARA-122 patch. The daemon
checks each socket peer's audit token for Remy's designated requirement, or
the driver's designated requirement and a Remy parent.

A pin bump requires re-verifying `CUA_PRE_DISPATCH_REFUSALS` in `brain/src/index.ts` against the new driver source.

To independently test the peer-check source on ARM64 macOS, run from
`nodes/mac` with Xcode 26.3 (17C529), git, Python 3 and rustup. The upstream
checkout pins Rust 1.97.1. This checks the source and patch pins, builds,
runs the admission tests and prints the digest without staging a binary:

```bash
bash ThirdParty/Cua/build-driver.sh --check-source
```

The fixed `/tmp/remy-cua-driver` build path is part of reproducibility;
the script refuses to reuse it and cleans it up. The same-signer test
is explicitly ignored on shared Macs; run it only in a disposable
environment with a throwaway signing identity.

The peer-check binary's release pin is unset until two independent inputs
produce identical bytes or a controlled release job produces a signed,
pinned artifact. While it is unset, `REMY_CUA_PEER_CHECK=1` refuses to
build a package. The default package still uses the upstream archive pin.

Once the release pin is approved, use `HARDENED_RUNTIME=1 REMY_CUA_PEER_CHECK=1`
for the isolated signed device retest. The signer rechecks the raw binary, seals
the signed binary's digest and mode into the app, and fails instead of
switching to the upstream build. The running app checks the seal against
its own loaded code identity before trusting that digest.
