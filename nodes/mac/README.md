# Remy for Mac

A menu-bar app and Remy's Mac node. "Hey Remy" is heard on the Mac by Vosk; GPT-Live (minted by jarvis-keys) hears the rest and talks back; every request goes to Remy's brain over one outbound WebSocket (authenticated with the Mac's jarvis-keys install token, registered on first launch, so there's no pairing step), and the brain's tool calls run here through the embedded cua-driver, AppleScript and EventKit. The deny list and the consequential-press check (`CuaPolicy`, `Consequence`, `TypedPayloadDeny`) run on the Mac whatever the brain asks. Its bundle id is `com.karanvirkang.remy`, signed with the self-signed "Jev Voice Local Dev" identity until the Developer ID build; the first install on a Mac that ran the old `com.karanvirkang.jarvis` Remy asks for its permissions once more (RELEASE.md). cua-driver runs as its child, so its access is Remy's.

```sh
make install                                   # build, sign with the local identity, replace ~/remy-local/Remy.app
open ~/remy-local/Remy.app
```

Remy asks for nothing upfront that a request doesn't need. If the microphone, Accessibility or Screen Recording is missing, one Set up Remy window lists them, opens each in turn, ticks them off as they're allowed and relaunches after Screen Recording. Calendar and Automation (Spotify, Notes, System Events) are asked the first time a request uses them. Pause Remy in the menu stops the microphone and the brain link on the Mac.

RemyBuddy (`Sources/RemyBuddy`) is the floating Remy on screen; its `BuddyState` (listening, thinking, acting(device, app, step), confirm, done, error) is the app's state API, and its Stop, Approve and Decline go to the brain.

Shipping it (hardened runtime, DMG, notarization, Sparkle updates, crash reports, Open at Login, Export Logs, Remove Remy) is in [RELEASE.md](RELEASE.md).

Copied whole from the old app: `CuaDaemonHost`, `CuaConnection`, `CuaDependency`, `JSONValue`, the Vosk wake word, the Live session files, `Consequence`, `CuaPolicy`, `TypedPayloadDeny`, `ScamSignals`, `ScopedGrants`, `AppIntegrations` (the player script) and `scripts/sign-app.sh`. `Support.swift` holds the few small pieces they reach for.
