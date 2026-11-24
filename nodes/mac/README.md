# Remy for Mac

A menu-bar app and Remy's Mac node. "Hey Remy" is heard on the Mac by Vosk; GPT-Live (minted by jarvis-keys) hears the rest and talks back; every request goes to Remy's brain over one outbound WebSocket, and the brain's tool calls run here through the embedded cua-driver, AppleScript and EventKit. The deny list and the consequential-press check (`CuaPolicy`, `Consequence`, `TypedPayloadDeny`) run on the Mac whatever the brain asks. Bundle id `com.karanvirkang.remy`.

```sh
make install                                   # build, sign with the local identity, copy to ~/Applications/Remy.app
~/Applications/Remy.app/Contents/MacOS/Remy --pair < code-file   # once: trade the brain's PAIR_CODE for a node token
open ~/Applications/Remy.app
```

The first launch asks for the microphone, Calendar, Automation, Accessibility and Screen Recording in one go. Pause Remy in the menu stops the microphone and the brain link on the Mac.

RemyBuddy (`Sources/RemyBuddy`) is the floating Remy on screen; its `BuddyState` (listening, thinking, acting(device, app, step), confirm, done, error) is the app's state API, and its Stop, Approve and Decline go to the brain.

Copied whole from the old app: `CuaDaemonHost`, `CuaConnection`, `CuaDependency`, `JSONValue`, the Vosk wake word, the Live session files, `Consequence`, `CuaPolicy`, `TypedPayloadDeny`, `ScamSignals`, `ScopedGrants`, `AppIntegrations` (the player script) and `scripts/sign-app.sh`. `Support.swift` holds the few small pieces they reach for.
