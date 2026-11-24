# Remy for Mac

A menu-bar app and Remy's Mac node. "Hey Remy" is heard on the Mac by Vosk; GPT-Live (minted by jarvis-keys) hears the rest and talks back; every request goes to Remy's brain over one outbound WebSocket, and the brain's tool calls run here through the embedded cua-driver, AppleScript and EventKit. The deny list and the consequential-press check (`CuaPolicy`, `Consequence`, `TypedPayloadDeny`) run on the Mac whatever the brain asks. It ships under the old Remy's bundle id (`com.karanvirkang.jarvis`) and signature ("Jev Voice Local Dev") at `~/remy-local/Remy.app`, so the permissions given to the old app carry over; cua-driver runs as its child, so its access is Remy's.

```sh
make install                                   # build, sign with the local identity, replace ~/remy-local/Remy.app
~/remy-local/Remy.app/Contents/MacOS/Remy --pair < code-file   # once: trade the brain's PAIR_CODE for a node token
open ~/remy-local/Remy.app
```

Remy asks for nothing upfront that a request doesn't need. If the microphone, Accessibility or Screen Recording is missing, one Set up Remy window lists them, opens each in turn, ticks them off as they're allowed and relaunches after Screen Recording. Calendar and Automation (Spotify, Notes, System Events) are asked the first time a request uses them. Pause Remy in the menu stops the microphone and the brain link on the Mac.

RemyBuddy (`Sources/RemyBuddy`) is the floating Remy on screen; its `BuddyState` (listening, thinking, acting(device, app, step), confirm, done, error) is the app's state API, and its Stop, Approve and Decline go to the brain.

Shipping it (hardened runtime, DMG, notarization, Sparkle updates, crash reports, Open at Login, Export Logs, Remove Remy) is in [RELEASE.md](RELEASE.md).

Copied whole from the old app: `CuaDaemonHost`, `CuaConnection`, `CuaDependency`, `JSONValue`, the Vosk wake word, the Live session files, `Consequence`, `CuaPolicy`, `TypedPayloadDeny`, `ScamSignals`, `ScopedGrants`, `AppIntegrations` (the player script) and `scripts/sign-app.sh`. `Support.swift` holds the few small pieces they reach for.
