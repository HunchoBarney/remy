# Remy for iPhone

The companion and remote: sign in to a home, talk to Remy, see what needs you,
send Remy's drafts and answer its questions. iOS doesn't let one app drive
another, so the phone asks and approves; the Mac and PC act.

- **Sign in.** The phone registers its own jarvis-keys install and redeems a
  code at `POST /v1/account/redeem`: the device link a signed-in Mac shows as a
  QR (`remy://link?code=…`, which the Camera opens), an invite code, or an
  owner code. The owner's iPhone can also be bound with `bind-owner` and the
  iPhone ID shown on the sign-in screen and in Settings.
- **Brain link.** One WebSocket to `/v1/node` as device kind `ios` with no
  tools (docs/node-protocol.md). iOS closes it soon after the app leaves the
  screen; the brain pushes what arrives while it's closed.
- **Voice.** Push-to-talk on the Mac's GPT-Live path: a session from
  jarvis-keys over WebRTC (the iOS slice of the same LiveKit build), client
  delegations to the brain, replies said by Live.
- **Yes.** The brain's questions show as a card in the app, and the yes is a
  tap on the card (with Face ID for a payment). A notification says only
  "Remy needs your OK" and opens the app; it has no Allow. Push needs the Apple
  Developer account (KAR-255); until then the app posts the notification itself
  while it runs.
- **Siri and controls.** "Ask Remy" (Siri and Shortcuts), "Talk to Remy" (the
  Action button, Shortcuts and a Control Center control).

Shared code lives in `nodes/apple/RemyKit`.

## Build

```sh
make project          # fetch WebRTC's iOS slice, generate Remy.xcodeproj (XcodeGen)
make build            # compile for a device, unsigned
make device REMY_TEAM=<team id> DEVICE=<device id>   # sign with a personal team and install
```

Settings that change a build: `REMY_BRAIN_URL` (another brain, such as
staging), `REMY_PUSH=YES` with `REMY_ENTITLEMENTS=Remy/Push.entitlements` and
`REMY_PUSH_ENV`/`REMY_APS` (APNs, paid team only).
