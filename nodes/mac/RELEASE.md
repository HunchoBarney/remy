# Releasing Remy for Mac

Everything here works today on the self-signed local identity. The Developer
ID steps switch on through configuration once the owner has a Team ID.

```mermaid
flowchart LR
    bump["bump-version.sh<br/>version, build, notes"] --> dmg["make dmg<br/>hardened app + create-dmg"]
    dmg --> notarize["notarize.sh<br/>no-op without a Team ID"]
    notarize --> publish["make publish-update<br/>EdDSA-sign DMG and appcast"]
    publish --> r2[("R2 remy-updates<br/>appcast.xml + Remy-&lt;version&gt;-&lt;build&gt;.dmg")]
    r2 --> app["Remy: Sparkle checks daily<br/>and on Check for Updates…"]
```

## Each release

1. `scripts/release/bump-version.sh patch --message "- …"` raises
   `CFBundleShortVersionString`, adds one to `CFBundleVersion` (the number
   Sparkle compares) and writes `release-notes/<version>.md`. Commit both.
   Bump the build on every republish, even of the same version.
2. `make dmg` builds `build/Remy.app` with the hardened runtime, packs
   `build/Remy-<version>.dmg` (create-dmg's drag-to-Applications window,
   pinned in `scripts/release/dmg`), signs, mounts and verifies it, then runs
   `scripts/release/notarize.sh`. The dSYM stays at
   `build/Remy-<version>-<build>.dSYM` to symbolicate crash reports; keep it.
3. `make publish-update` (owner only, it reads two Keychain secrets) signs
   the DMG and the appcast with the EdDSA key, uploads the DMG to R2, checks
   the public URL serves every byte, uploads the signed appcast, and deletes
   archives the appcast no longer lists (it keeps 5).

Before installing a hardened build, run its self-check. It never asks for a
permission and prints counts only:

```sh
open -n -W --stdout /tmp/remy-check.txt --stderr /tmp/remy-check.txt build/Remy.app --args --release-check
cat /tmp/remy-check.txt
```

`FAIL` on a line whose permission macOS already allows means a missing
entitlement (`scripts/release/entitlements/` says why each one is there).

## Hosting and the custom domain

The appcast and the DMGs both live in the R2 bucket `remy-updates`, served
from one base URL (`REMY_UPDATES_BASE` in `scripts/release/config.sh`).
Today that's the bucket's public r2.dev URL, which Cloudflare rate-limits:
fine for the owner, not for testers at scale.

Plan, once the domain is bought and on Cloudflare: R2 → `remy-updates` →
Settings → Custom Domains → Connect `updates.<domain>`, then one PR that
sets `REMY_UPDATES_BASE` to `https://updates.<domain>` and `SUFeedURL` in
Info.plist to `https://updates.<domain>/appcast.xml`. Do it before the
first build goes to anyone but the owner: every build keeps asking the
SUFeedURL it shipped with, so a build on r2.dev needs one more update
published to r2.dev to move it. `publish-update.sh` refuses a DMG whose
SUFeedURL doesn't match config.sh.

## Owner steps

**Once, now (no Team ID needed):**

- **The update key.** `scripts/release/sparkle-keys.sh`, and allow the
  Keychain prompt. It makes Remy's EdDSA key (login Keychain, account
  `remy`) and writes the public half to Info.plist's `SUPublicEDKey`;
  commit that. Back up the private key offline right away:
  `build/vendor/Sparkle/bin/generate_keys --account remy -x ~/Desktop/remy-sparkle-key`,
  move the file into a password manager and delete it. Every update and
  appcast must be signed with it (`SURequireSignedFeed`), so losing it
  strands installed copies until people download Remy again.
- **The R2 upload token.** Cloudflare → R2 → Manage API tokens → Create,
  Object Read & Write on `remy-updates` only. Store it with
  `security add-generic-password -s remy-r2-upload -a <access key ID> -w`
  (it prompts for the secret) and add `export REMY_R2_ACCOUNT_ID=<account ID>`
  to your shell profile.

**Once, with the Developer ID (Apple portal):**

1. developer.apple.com → Account → Membership details: note the Team ID.
2. Certificates, IDs & Profiles → Certificates → + → **Developer ID
   Application** (Profile type G2 Sub-CA). Create the CSR in Keychain Access
   (Certificate Assistant → Request a Certificate From a Certificate
   Authority → Saved to disk), upload it, download the .cer and double-click
   it so the private key and certificate sit together in the login Keychain.
   `security find-identity -v -p codesigning` then lists
   `Developer ID Application: <Name> (<TEAM>)`.
3. account.apple.com → Sign-In and Security → App-Specific Passwords →
   generate one named "Remy notarization".
4. `xcrun notarytool store-credentials remy-notary --apple-id <Apple ID> --team-id <TEAM>`
   and paste the app-specific password at its hidden prompt.

No App ID, provisioning profile or Developer ID Installer certificate is
needed: Remy ships as a DMG, not a pkg, and uses no restricted entitlement.

**The switch-over release** (one PR, then the first Developer ID DMG):

```sh
SIGN_IDENTITY="Developer ID Application: <Name> (<TEAM>)" \
REMY_TEAM_ID=<TEAM> REMY_NOTARY_PROFILE=remy-notary make dmg
```

## Bundle id and Keychain migration

A Developer ID signature changes Remy's designated requirement, so macOS
asks for every permission once more whatever else changes. Change the
bundle id in the same release, so people grant them once.

- **Bundle id.** `CFBundleIdentifier` in Info.plist moves from
  `com.karanvirkang.jarvis` to `com.karanvirkang.remy` (owner decision,
  2026-11-24), in the same release as the Team ID. jarvis-keys accepts
  crash reports only from listed bundles, so add the new id to its
  `CRASH_BUNDLES` in the same release.
- **Preferences.** `LegacyDefaults.migrateOnce()` copies the old domain
  into the new one on the first launch under the new id. It does nothing
  while the id is unchanged.
- **Keychain.** `Keychain.swift` switches itself on the Team ID: signed by
  a team, it keeps tokens as SecItem items (service
  `com.karanvirkang.remy.secrets`, default access list, partition
  `teamid:<TEAM>`, so only Remy reads them and updates never prompt). The
  first read of each token copies it from the security-tool item (service
  `com.karanvirkang.remy.node`, readable by any app) and deletes that item.
  Nothing to do by hand.
- **Paths.** `make install`'s `~/remy-local` is for the self-signed build;
  the Developer ID build goes to /Applications from the DMG. Quit and trash
  the old copy so two Remys don't listen at once.
- **Names.** Rename the `JevCuaDriverSHA256` Info.plist key (CuaDependency
  reads it) and the "Jev Voice Local Dev" identity references then too.

## The retest on a hardened build

`make app` stays unhardened until this passes on a Developer ID build
installed from the DMG; then make `HARDENED_RUNTIME=1` the default.

1. `--release-check` passes.
2. The wake word and a Live conversation (microphone: Vosk and WebRTC).
3. A command that clicks or types (Accessibility through cua-driver).
4. A command that scripts an app: Spotify, Notes or System Events (Apple
   Events). The first time, macOS asks whether Remy may control it.
5. A calendar, reminder and contact lookup (EventKit, Contacts).

Then publish build N+1 and update to it with Check for Updates…: Remy
relaunches with every permission still allowed and no Keychain prompt.

## In the app

- **Open at Login** is turned on once, the first time an installed copy
  runs (/Applications, ~/Applications or ~/remy-local), and is the
  person's choice in the menu after that.
- **Send Crash Reports** is on by default and in the menu. That default is
  for the owner's own builds: before any other tester gets a build, it
  becomes an opt-in toggle in onboarding (owner decision, 2026-11-24). MetricKit's
  crash, hang and resource reports go to jarvis-keys'
  `POST /v1/crash-reports` with the install token as bearer, scrubbed of
  exception messages and home folders, and R2 deletes them after 90 days.
  Turning it off drops the queue and the random install id.
- **Export Logs…** writes `~/Desktop/Remy Logs <time>.zip`: this launch's
  logs, the MetricKit reports and the request log. Nothing is sent.
- **Remove Remy…** asks first, then unregisters Open at Login, deletes
  Remy's Keychain items, moves the app to the Trash and quits;
  `scripts/remove-remy.sh`, bundled in the app, then deletes preferences,
  logs and caches. Run by hand it asks first; `--reset-permissions` also
  clears the privacy grants.
