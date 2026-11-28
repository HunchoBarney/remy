# Remy Screens on Android TV

This app receives one Mac screen at a time. It has no audio, capture, input,
data channel or APK install path. It uses the Remy Screens wire contract in
[`docs/node-protocol.md`](../../docs/node-protocol.md) and
`io.github.webrtc-sdk:android:150.7871.08`.

## Build and test

Use JDK 17 or 21, the official Android SDK (platform 35 and build-tools
35.0.0), and `ANDROID_HOME` pointing at that SDK. The checked-in wrapper pins
Gradle 8.13 and verifies its distribution. On Windows, use `gradlew.bat`.

```sh
./gradlew :app:testDebugUnitTest :app:assembleDebug :app:assembleRelease :app:lintDebug
./gradlew :app:assembleDebugAndroidTest
```

Host tests use generated keys and loopback servers. The optional connected
test (`:app:connectedDebugAndroidTest`) uses an isolated Android Keystore
profile and a fake token, not the network. Run it only on a disposable test
target. Debug APKs and signing material are local only; do not use a debuggable
build for an enrolled household receiver. `assembleRelease` produces an
unsigned APK. The Mac can open an already-installed receiver; it does not
bundle or install an APK. Signing and owner-approved installation are
separate work. Leave the brain's `SCREENS` flag off in production.

## Enrollment and sender pin

1. Open Remy Screens on the TV. On a verified Mac in your Remy home, mint a
   device link code. Enter it on the TV with the remote.
2. Compare the TV fingerprint with the one in the Mac's Allow prompt, then
   choose Allow on the Mac. The TV stays off the node socket while the request
   is pending. It connects only after the redeem response confirms registration.
3. Choose the Mac from the TV's list of keyed devices. Compare the displayed
   Mac fingerprint with the Mac's own fingerprint. Focus **Confirm with the
   remote**, then press the physical D-pad center button. If the Mac's key or
   install changes, repeat this step through **Find a Mac**. A launch, socket
   offer or accessibility click can't create or rotate the pin. The Mac also
   needs to pair the TV on its side using the TV fingerprint.

The app mints its own install token through the existing jarvis-keys
`POST /v1/installs` when a link is submitted. No operator token is entered or
passed over ADB. The token is sealed with an Android Keystore AES-GCM key, and
Android Keystore retains the P-256 private key; the app requires hardware-backed
custody. The brain origin is the staging
Worker where Screens is enabled. Registration uses the existing shared keys
origin; the build and fixtures make no calls to either service.

Discovery briefly connects the TV. Finish confirming a Mac or leave the
discovery screen before asking to share. An idle, pinned TV is deliberately
offline: phase 0 only asks the Mac to launch a TV when it is offline.

If the brain has revoked the install or reset its key, choose **Reset local
link** and repeat enrollment with a new link code. This clears only local
credentials and the Mac pin. Any stale device entry in the home needs to be
removed on the Mac.

## Mac launch and lifecycle contract

```sh
adb shell am start -n com.karanvirkang.remy.tv/.ScreenIntentActivity \
  -a com.karanvirkang.remy.tv.SCREEN --es remy_session "<session>"

adb shell am broadcast -a com.karanvirkang.remy.tv.SCREEN_HINT \
  -p com.karanvirkang.remy.tv --es remy_session "<session>" --es remy_action "<small|full|close>"
```

`remy_session` is only the opaque ID supplied by the brain. Never pass a
credential, path, URI or endpoint. Launch does not start media by itself:
the receiver waits for keyed readiness, sends `screen.join`, accepts only a
matching view from the pinned Mac, then verifies the offer proof before
handing SDP to WebRTC.

The broadcast never starts an activity on a cold receiver. On an active
receiver, it only prompts another check of an already-authorized layout for
that exact session. `screen.layout` sets the desired size and authorizes
fullscreen restoration; the Android mode callback confirms the actual size.
Launch hints don't foreground an active or PiP receiver.
The brain's `screen.ended` is authoritative for close; a late or forged
close hint does not end a session. Local Back, loss of the node connection,
or expiry also release the peer and renderer.

Android API 30 is the minimum because pin confirmation requires Android's
verified key-event API and a non-virtual D-pad device. Fire OS 7/API 28 is not
supported. PiP requires both OS API and feature support; there is no overlay
fallback and no reported small state if Android doesn't enter PiP. The
physical remote, Fire TV launcher, video interoperability and PiP need a
device check before release.
