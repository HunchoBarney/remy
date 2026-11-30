# Releasing Remy for Mac

Everything here works today on the self-signed local identity. The Developer
ID switch-over is one line in `scripts/release/config.sh` (`REMY_TEAM_ID`)
once the owner has a Team ID, a Developer ID certificate and a notary profile.

```mermaid
flowchart LR
    bump["bump-version.sh<br/>version, build, notes"] --> dmg["make dmg<br/>hardened app + create-dmg"]
    dmg --> notarize["notarize.sh<br/>no-op without a Team ID"]
    notarize --> publish["make publish-update<br/>upload the DMG"]
    publish --> sign["Publish update workflow<br/>EdDSA-sign DMG and appcast"]
    sign --> r2[("R2 remy-updates<br/>appcast.xml + Remy-&lt;version&gt;-&lt;build&gt;.dmg")]
    r2 --> pages["Pages remy-updates<br/>remy-updates.pages.dev"]
    pages --> app["Remy: Sparkle checks daily<br/>and on Check for Updates…"]
```

## Each release

1. `scripts/release/bump-version.sh patch --message "- …"` raises
   `CFBundleShortVersionString`, adds one to `CFBundleVersion` (the number
   Sparkle compares) and writes `release-notes/<version>.md`. Add a dated
   `## X.Y.Z — YYYY-MM-DD` entry to [CHANGELOG.md](CHANGELOG.md) with what's
   new, fixed and still broken, and the PRs. Commit those changes. Use a new
   patch version and build number for every build that reaches a tester.
2. `make release` (an alias for `make dmg`) checks the clean checkout, changelog
   and local and origin tags, then builds `build/Remy.app` with the hardened runtime, packs
   `build/Remy-<version>.dmg` (create-dmg's drag-to-Applications window,
   pinned in `scripts/release/dmg`), signs, mounts and verifies it, then runs
   `scripts/release/notarize.sh`. The dSYM stays at
   `build/Remy-<version>-<build>.dSYM` to symbolicate crash reports; keep it.
3. Tag the exact commit you built as `mac-vX.Y.Z` and push the tag before
   sharing it. `make install` runs the same preflight for a new owner build.
   Use `make app` for development builds you won't share or install for the owner.
4. After the signing-only migration below, `make publish-update` checks the DMG against Info.plist, uploads it to
   R2 as `Remy-<version>-<build>.dmg`, checks the public URL serves every
   byte, and prints its SHA-256. Nothing lists the archive yet. The upload
   uses the R2 API token when it's in the Keychain, otherwise the wrangler
   pinned in `scripts/release/wrangler/pnpm-lock.yaml` (installed fresh
   each run, install scripts off) with this Mac's Cloudflare login (up to
   300 MiB).
5. In GitHub → HunchoBarney/remy-release
   → Actions → **Publish update** → Run workflow on `main` with that
   SHA-256. The workflow (`release-repo/publish-update.yml`, copied into
   that signing-only repository, and `scripts/release/sign-update.sh`) is
   the only place the EdDSA private key is used, and checks out this
   repository at main. First it opens an issue
   that mentions the owner with the version, build, SHA-256 and run link,
   and waits 30 minutes (`DELAY_MINUTES`): cancel the run there if you
   didn't start it. The sign job then checks every repo file it runs
   against SHA-256s kept in the workflow, downloads the archive, checks its
   SHA-256 and the app inside, checks the key matches `SUPublicEDKey`,
   signs the DMG, and adds it to the live appcast only if that feed's
   signature verifies with the key and its newest build is this build minus
   one (the `previous_build` input overrides that; a missing feed is
   refused). The key reaches `sign_update`, run from a fresh copy checked
   against its pinned SHA-256, on stdin only, and no other process inherits
   it. A separate publish job, on another runner with only the Cloudflare
   token, uploads the signed appcast, deletes archives it no longer lists
   (it keeps 5) and checks the live feed is the one signed. Changing a
   pinned script means updating its SHA-256 in the workflow too.
   `scripts/release/test-release-scripts.sh` checks these guards with
   throwaway keys and a throwaway DMG.

Before installing a hardened build, run its self-check. It never asks for a
permission and prints counts only:

```sh
open -n -W --stdout /tmp/remy-check.txt --stderr /tmp/remy-check.txt build/Remy.app --args --release-check
cat /tmp/remy-check.txt
```

`FAIL` on a line whose permission macOS already allows means a missing
entitlement (`scripts/release/entitlements/` says why each one is there).

## Hosting and the custom domain

Everything is on Cloudflare's free tier. The R2 bucket `remy-updates` holds
`appcast.xml` and the `Remy-<version>-<build>.dmg` archives. The Pages
project `remy-updates` serves them at `https://remy-updates.pages.dev`
through `site/functions/[[path]].js`, next to a bare download page
(`site/public`). `/Remy.dmg` redirects to the newest archive the appcast
lists, so download links never change. `scripts/release/deploy-site.sh`
deploys `site/` when it changes; releases only touch the bucket.

`SUFeedURL` is baked into every build, so it stays
`https://remy-updates.pages.dev/appcast.xml` for good. `updates.heyremy.net`
is a custom domain on the same Pages project, so download links use
`https://updates.heyremy.net/Remy.dmg`. Nothing in the app changes, and
builds keep updating from pages.dev. The bucket's
r2.dev URL is no longer used.

## Owner steps

**Once, now (no Team ID needed):**

- **The update key.** Done on 2026-11-25: `scripts/release/sparkle-keys.sh`
  made Remy's EdDSA key (login Keychain, account `remy`) and wrote the
  public half to Info.plist's `SUPublicEDKey`. Its backup was exported to
  `~/Remy-Sparkle-Key-Backup/remy-sparkle-private-key.txt`. Every update and appcast must be signed with this key
  (`SURequireSignedFeed`), so losing it strands installed copies until
  people download Remy again.
- **Move the update key to GitHub (once, KAR-250).** Signing happens
  only in the Publish update workflow, so the key leaves this Mac, where
  agents run and `generate_keys` exports it without a prompt. That only
  helps once nothing agents hold can change the workflow, so **don't add
  `SPARKLE_ED_PRIVATE_KEY` until both of these are done:**
  - KAR-270: drop the `workflow` scope from this Mac's GitHub CLI login
    (`gh auth refresh -h github.com --remove-scopes workflow`) and edit
    workflows only on github.com.
  - The signing workflow lives where no app agents use can write
    workflows. The Capy GitHub App has Workflows: write and acts as you,
    so it runs from its own repository, HunchoBarney/remy-release, that the
    Capy App isn't installed on.

  Then, on github.com in your browser:
  1. Create the private repository HunchoBarney/remy-release, with Issues
     on, and add `release-repo/publish-update.yml` from this repository's
     main as its `.github/workflows/publish-update.yml`.
  2. GitHub → Settings → Applications → Capy → Configure → Only select
     repositories, leaving remy-release out.
  3. Settings → Developer settings → Fine-grained tokens → Generate:
     repository access HunchoBarney/remy only, Contents: Read-only. Add it
     to remy-release as the repository secret `REMY_READ_TOKEN`.
  4. Add `SPARKLE_ED_PRIVATE_KEY` to remy-release (Settings → Secrets and
     variables → Actions), with the contents of the backup file (one base64
     line).
  5. Cloudflare → My Profile → API Tokens → Create Token → Custom, with
     Account → Workers R2 Storage → Edit on this account only. Add it to
     remy-release as `CLOUDFLARE_API_TOKEN`.
  6. GitHub → Settings → Notifications: make sure @mentions reach you by
     email or push, since that is how the alert issue reaches you.
  7. Keep exactly one offline copy of the key (password manager or offline
     drive) and delete `~/Remy-Sparkle-Key-Backup`.
  8. After the first update the workflow signs installs on a beta Mac,
     delete the Keychain item: Keychain Access → login → search
     `sparkle-project.org` (account `remy`) → Delete.

  The workflow pins every file it runs from this repository, so a change
  to one of them means updating its SHA-256 in remy-release's copy too,
  by hand on github.com.

  What's left once that's done: anything that can dispatch the workflow
  and write the R2 bucket can get a DMG signed, which the alert issue and
  the 30-minute wait leave you time to cancel, and an agent driving this
  Mac's signed-in browser could still edit the workflow on github.com. On a
  private repository on GitHub Free, branch protection, environments and
  CODEOWNERS aren't enforced. Before then, adding the secret is worse than
  the Keychain: a stolen GitHub token or Capy App credential could read it
  from anywhere.
- **The signing certificate.** Until the Developer ID build, every beta
  build must be signed by the same self-signed "Jev Voice Local Dev"
  certificate (valid to 2036), or testers lose their permissions on the next
  update. It exists only in this Mac's login Keychain: export it once from
  Keychain Access (My Certificates → Jev Voice Local Dev → Export, .p12 with
  a password) and keep it with the update key.
- **The R2 upload token (optional).** Only for a DMG over 300 MiB.
  Cloudflare → R2 → Manage API tokens → Create, Object Read & Write on
  `remy-updates` only. Store it with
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

**The switch-over release** (one small PR, then the first Developer ID DMG):

1. Set `REMY_TEAM_ID="${REMY_TEAM_ID:-<TEAM>}"` in
   `scripts/release/config.sh`. sign-app.sh then signs with
   "Developer ID Application: … (<TEAM>)" from the login Keychain (and stops
   if it isn't there), with a secure timestamp, and notarize.sh submits with
   the `remy-notary` profile.
2. `scripts/release/bump-version.sh patch --message "- Signed by Apple"`.
3. `make dmg`: build, sign, notarize, staple, then Gatekeeper's verdict.
4. `make publish-update`. Installed beta builds update to it with their
   permissions asked once more (the signature changed), then keep them.

## Bundle id and Keychain migration

A Developer ID signature changes Remy's designated requirement, so macOS
asks for every permission once more whatever else changes. Change the
bundle id in the same release, so people grant them once.

- **Bundle id.** `CFBundleIdentifier` is `com.karanvirkang.remy` (owner
  decision, 2026-11-24) from 0.1.0 on, ahead of the Team ID, so beta
  testers start on the final id. The old Remy was `com.karanvirkang.jarvis`.
  cua-driver gets the running app's id as its host. jarvis-keys accepts
  crash reports only from listed bundles, so its `CRASH_BUNDLES` must list
  `com.karanvirkang.remy` before testers install.
- **Preferences.** `LegacyDefaults.migrateOnce()` copies the old domain
  into the new one on the first launch under the new id. It does nothing
  while the id is unchanged.
- **Keychain.** `Keychain.swift` switches itself on the Team ID: signed by
  a team, it keeps tokens as SecItem items (service
  `com.karanvirkang.remy.secrets`, default access list, partition
  `teamid:<TEAM>`, so only Remy reads them and updates never prompt). The
  old service (`com.karanvirkang.remy.node`) remains readable for compatibility.
  On a Team-ID release only, the signed Info.plist opt-in
  `RemyMigrateLegacyKeychain` enables a copy, a read-back, and then removal
  of the old item. Before enabling it, KAR-255 must supply a stable
  Team ID, the destination must be verified device-only and nonsyncing,
  and a two-build migration must preserve the install token and TV
  pairing without a Keychain prompt. A self-signed build has a per-build
  partition and does not opt in, even if the flag is present.
- **Paths.** `make install`'s `~/remy-local` is for the self-signed build;
  the Developer ID build goes to /Applications from the DMG. Quit and trash
  the old copy so two Remys don't listen at once.
- **Names.** The cua-driver digest key is `RemyCuaDriverSHA256`. The
  self-signed identity keeps its old name, "Jev Voice Local Dev": a new
  certificate would change the designated requirement.

### The owner's own Mac: the one-time re-grant

macOS keys every privacy grant to the bundle id and signature, so the first
`com.karanvirkang.remy` build starts with none of the old Remy's grants. Do
this once (again after the Developer ID build if it comes later):

1. Quit the old Remy, install the new one, open it.
2. Allow Microphone when it asks.
3. System Settings → Privacy & Security → Accessibility: turn on the new
   Remy (or + → choose it). Then the same under Screen & System Audio
   Recording, and quit and reopen Remy when macOS says so.
4. The first time Remy uses Calendar, Reminders, Contacts, Bluetooth, or
   scripts Spotify, Notes, Mail, Messages, Music or System Events, macOS asks
   once each: Allow (Full Access for Calendar and Reminders).
5. Once it all works, clear the old rows:
   `tccutil reset All com.karanvirkang.jarvis`, and remove a second
   "Remy" in System Settings → General → Login Items if there is one.

Nothing else carries over by hand: preferences migrate on the first launch,
and the install token stays in the Keychain item Remy already reads, so the
brain still knows this Mac and no Keychain prompt appears.

## A beta without a Developer ID

Without a Team ID, `make dmg` and `make publish-update` still ship a real
beta: hardened, signed with the self-signed identity, EdDSA-signed and
auto-updating, but not notarized. What changes for testers:

- **First open.** Gatekeeper blocks a downloaded app Apple hasn't notarized.
  On macOS 26: open Remy, click Done on "Apple could not verify…", then
  System Settings → Privacy & Security → scroll down → Open Anyway next to
  "Remy was blocked", enter the password, Open Anyway again. Or, in
  Terminal: `xattr -dr com.apple.quarantine /Applications/Remy.app`.
- **Updates.** Sparkle checks the archive's EdDSA signature before
  unpacking it (`SUVerifyUpdateBeforeExtraction`) and that the new app's
  code signature is intact, and clears the quarantine flag when it installs,
  so there's no Open Anyway step again.
- **Permissions across updates.** They stay, because the designated
  requirement (bundle id plus the "Jev Voice Local Dev" certificate) is the
  same for every build. Sign every beta build on this Mac, never ad hoc
  (`SIGN_IDENTITY=-` keys TCC to the cdhash and drops every grant).
- **Moving to the Developer ID.** With the archive's EdDSA signature
  checked first, Sparkle doesn't require the new app to match the old
  signature, so testers update in place, but macOS asks for every
  permission once more because the signature changed.

## The retest on a hardened build

`make app` stays unhardened until this passes on a Developer ID build
installed from the DMG; then make `HARDENED_RUNTIME=1` the default.

For the Dec 2/3 device session, test an isolated `HARDENED_RUNTIME=1`
build first, then repeat with `REMY_CUA_PEER_CHECK=1` after its release pin
is approved. Separately try
`REMY_STRICT_LIBRARY_VALIDATION=1` without the self-signed host's
compatibility exception. If signing without a Team ID prevents the host
from loading its own frameworks, keep strict mode off until Developer ID
signing is available.

1. `--release-check` passes.
2. The wake word and a Live conversation (microphone: Vosk and WebRTC).
3. A command that clicks or types and captures its window (Accessibility
   and Screen Recording through cua-driver). Verify proxy startup and
   that the daemon exits on liveness EOF.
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

## Remy for Windows

The Windows installer ships from the same bucket and site as the Mac DMG.
REMA-2 builds `RemySetup-<X.Y.Z>.exe` and hands over its path on the PC
and its SHA-256. On the Mac, the owner runs the signing command in person.
For each Keychain prompt, choose Allow once, never Always Allow. The output
file holds only the two public signatures, not the key.

```sh
scripts/release/publish-windows.sh --sign RemySetup-0.1.0.exe <sha256> > signatures.txt
```

Then the publisher uses Node.js to verify both signatures with the public key
embedded in the Windows app before writing anything to R2. It does not access
the Windows signing key.

```sh
scripts/release/publish-windows.sh RemySetup-0.1.0.exe <sha256> "<minimum Windows version>" "One line of notes" signatures.txt
```

It uploads `windows/RemySetup-<version>.exe`, checks the public URL serves
exactly those bytes, and publishes `windows/latest.json`:

```json
{"version": "0.1.0", "url": "https://updates.heyremy.net/windows/RemySetup-0.1.0.exe",
 "sha256": "…", "size": 123, "minimum_windows": "10.0.19045", "notes": "…",
 "published": "2026-12-03T18:00:00Z", "signature": "<base64 Ed25519 over the installer bytes>",
 "manifest_signature": "<base64 Ed25519 over the manifest below>"}
```

The manifest is the UTF-8 text
`remy-windows-update\n<version>\n<url>\n<sha256>\n<size>`, with no trailing newline.
Remy for Windows checks `manifest_signature` before it shows a notice, and
shows none when it's missing or wrong. `signature` is for a future updater.
A version that isn't newer than the published one is refused.
`/RemySetup.exe` redirects to the installer latest.json names, so the
download link never changes. Testers download only over HTTPS from
`https://updates.heyremy.net/RemySetup.exe`.

- **The Windows key** is its own Ed25519 key, never the Mac's Sparkle key:
  this Mac's login Keychain, service `https://sparkle-project.org`,
  account `remy-windows` until it moves under the KAR-270 isolation plan.
  Do not export it to a file. The public key embedded in Remy for Windows is
  `Q4nVcnwbWovw9SzDaHpy9WaQV2U1AdzIT0YMdStcayc=`.
- **Until the installer is code-signed**, Remy for Windows only says a new
  version is available and opens the download page. It never downloads
  or runs an installer itself.
