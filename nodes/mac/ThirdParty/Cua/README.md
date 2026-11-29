# Embedded Cua Driver

`pin.json` records the upstream 0.38.0 release and the opt-in peer-check
build of the same revision. The latter uses the JARA-122 patch. The daemon
checks each socket peer's audit token for Remy's designated requirement, or
the driver's designated requirement and a Remy parent.

To independently verify the peer-check build on ARM64 macOS, run from
`nodes/mac` with Xcode 26.3 (17C529), git, Python 3 and rustup. The upstream
checkout pins Rust 1.97.1. The script compares the binary to the source pin
before copying it and runs the admission tests against separately signed
fixture processes:

```bash
work="$(mktemp -d)"
bash ThirdParty/Cua/build-driver.sh "$work/cua-driver" --test
shasum -a 256 "$work/cua-driver"
rm -rf "$work"
```

The expected SHA-256 is
`94677cbf21836cc9d576a875e54112d46f0611ff18a9dcf4bac28f552e3729a3`.
The fixed `/tmp/remy-cua-driver` build path is part of reproducibility;
the script refuses to reuse it and cleans it up. No release asset is
needed. The default package still uses the upstream archive pin.

For the signed device retest, use `HARDENED_RUNTIME=1 REMY_CUA_PEER_CHECK=1`
when building the isolated app. The signer rechecks the raw binary, seals
the signed binary's digest and mode into the app, and fails instead of
switching to the upstream build. The running app checks the seal against
its own loaded code identity before trusting that digest.
