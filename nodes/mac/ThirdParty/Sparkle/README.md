# Sparkle

Remy's auto-update ("Check for Updates…" and daily background checks) is
Sparkle 2. `Sources/Remy/Updates.swift` is the adapter.

- Library: [Sparkle](https://github.com/sparkle-project/Sparkle) 2.10.1, MIT
  (`LICENSE`), pinned in `Package.swift` with `exact: "2.10.1"` and in
  `Package.resolved`. SwiftPM fetches Sparkle's prebuilt XCFramework
  (checksum in Sparkle's manifest).
- `make app` copies `Sparkle.framework` to `Contents/Frameworks`, drops its
  XPC services (only sandboxed apps need them) and copies this licence to
  `Contents/Resources/ThirdParty/Sparkle/`. `scripts/sign-app.sh` re-signs
  Autoupdate, Updater.app and the framework innermost first, as Sparkle's
  docs ask.
- The release tools (`generate_keys`, `sign_update`) come from the same
  version's `Sparkle-2.10.1.tar.xz`, fetched and SHA-256 checked by
  `scripts/release/fetch-sparkle-tools.sh`.

To upgrade, change the version in `Package.swift` and
`scripts/release/fetch-sparkle-tools.sh` (with the new archive's SHA-256),
then `make dmg` and update to it from the previous build.
