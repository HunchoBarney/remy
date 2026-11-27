# Remy for Mac

A menu-bar app and Remy's Mac node. "Hey Remy" is heard on the Mac by Vosk; GPT-Live (minted by jarvis-keys) hears the rest and talks back; every request goes to Remy's brain over one outbound WebSocket (authenticated with the Mac's jarvis-keys install token, registered on first launch, so there's no pairing step), and the brain's tool calls run here through the embedded cua-driver, AppleScript and EventKit. The deny list and the consequential-press check (`CuaPolicy`, `Consequence`, `TypedPayloadDeny`) run on the Mac whatever the brain asks. Its bundle id is `com.karanvirkang.remy`, signed with the self-signed "Jev Voice Local Dev" identity until the Developer ID build; the first install on a Mac that ran the old `com.karanvirkang.jarvis` Remy asks for its permissions once more (RELEASE.md). cua-driver runs as its child, so its access is Remy's.

```sh
make install                                   # build, sign with the local identity, replace ~/remy-local/Remy.app
open ~/remy-local/Remy.app
```

Remy asks for nothing upfront that a request doesn't need. If the microphone, Accessibility or Screen Recording is missing, one Set up Remy window lists them, opens each in turn, ticks them off as they're allowed and relaunches after Screen Recording. Calendar and Automation (Spotify, Notes, System Events) are asked the first time a request uses them. Pause Remy in the menu stops the microphone and the brain link on the Mac.

RemyBuddy (`Sources/RemyBuddy`) is the floating Remy on screen; its `BuddyState` (listening, thinking, acting(device, app, step), confirm, done, error) is the app's state API, and its Stop, Approve and Decline go to the brain.

The owner's iPhone, through macOS iPhone Mirroring (`Phone.swift`, `PhoneLive.swift`): the brain's phone tool reads the Mirroring window with Vision and taps, types, swipes, scrolls and drags in it in the background through cua-driver. It's off unless `defaults write com.karanvirkang.remy phone.enabled -bool YES`, and the brain offers it to the owner's home only. Money apps (Wallet, Venmo, Cash App, PayPal, banks) are blocked until he allows one (`phone.allowedApps`); `phone.blockedApps` adds more. A tap whose label or screen sends, pays, buys, deletes, approves or posts asks him first; nothing is typed on password or passcode screens; Face ID, camera and microphone steps go back to him; phone calls stay out of the request log. On macOS 27.3 and later, where background input into Mirroring stops working, it acts only while he's away from the Mac. `scripts/phone-spike/run.sh` is the owner-present check.

Shipping it (hardened runtime, DMG, notarization, Sparkle updates, crash reports, Open at Login, Export Logs, Remove Remy) is in [RELEASE.md](RELEASE.md).

Copied whole from the old app: `CuaDaemonHost`, `CuaConnection`, `CuaDependency`, `JSONValue`, the Vosk wake word, the Live session files, `Consequence`, `CuaPolicy`, `TypedPayloadDeny`, `ScamSignals`, `ScopedGrants`, `AppIntegrations` (the player script) and `scripts/sign-app.sh`. `Support.swift` holds the few small pieces they reach for.
