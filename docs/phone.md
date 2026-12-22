# Remy's phone number

He calls Remy's own number and talks to the same Remy: his memory, conversation, accounts and tools. Remy can call him, and can call a store, restaurant or person for him and report back in the thread. It is off until `brain/scripts/phone-setup.mjs` switches it on.

## Switching it on

Only he can do steps 1 to 4, and 5 to 7 are for whoever deploys Remy. Prices are from Twilio's own pages, read on 21 December 2026.

1. **Make a paid Twilio account** at console.twilio.com. A trial account blocks live audio. Upgrading asks for a card, a photo ID and a selfie. Twilio's terms limit its services to business or trade use, while its docs also offer an Individual profile, so ask Twilio support whether a personal assistant is fine before relying on it.
2. **Add a small balance and leave auto-recharge off.** Twilio has no spending limit, so the balance is the hard stop. $20 is plenty to start.
3. **Buy one US local number that takes voice calls**: $1.15 a month. Under Voice → Settings → Geo permissions, allow the United States only, with the high-risk groups off.
4. **Copy the Account SID and Auth Token** from the console's front page.
5. **Run `node scripts/phone-setup.mjs`** in `brain/` and say yes. It adds the phone's storage to both `wrangler.toml` files. Until then neither Worker has any, so an ordinary deploy can still be rolled back.
6. **Commit both files, then deploy jarvis-keys and then the Brain.** In the same commit, delete the two tests that say the phone's storage is left out (`brain/test/phone-setup.test.ts` and `jarvis-keys/test/phone.test.ts`). From here Cloudflare can't roll either Worker back to a version from before this. To back out, switch the phone off or deploy forward.
7. **Run the script again** and paste the two values. It checks them, saves them in Cloudflare, points the number at Remy and says whether a call would work.
8. **In Remy, open Settings → Phone.** Add his phone number and a PIN, then press **Call me now**.
9. **For calls to businesses**, also add his name and a callback number there and turn on "Let Remy call businesses for me".

`node scripts/phone-setup.mjs off` stops it at once and keeps every setting. Run the script without `off` to switch it back on. `check` asks again whether a call would work. While the script changes a phone that is on, the phone is off, and it stays off if a step or the last check fails. Switching it on again drops any call that was waiting to be dialed or set for later.

| | Each minute |
|---|---|
| He calls Remy | about 6.3¢: Twilio 0.85¢ and 0.44¢ for live audio, GPT-Live 5¢ |
| Remy calls out | about 6.8¢: Twilio 1.4¢ and 0.44¢, GPT-Live 5¢ |

Looking up what kind of line a number is costs 0.8¢ a call. Twilio's own voice, which says the fixed words at the start and end, adds about 1¢ a call. What Remy's own models cost while working is on top. The daily minutes in Settings (60 at first) cap all of it.

## How a call runs

```mermaid
flowchart LR
  P[His phone or a store] <--> T[Twilio]
  T <-->|signed webhooks and live audio| L[Brain: PhoneLine]
  L <-->|sound| K[jarvis-keys: PhoneLive] <--> G[GPT-Live]
  L <-->|what he asks for| H[Brain: his Home]
```

- `PhoneLine` (brain/src/phone/) is a Durable Object apart from his Home, so sound never waits on other work. The Brain never holds the OpenAI key and jarvis-keys never holds Twilio's.
- GPT-Live only listens and talks. What he asks for goes to his Home as a normal voice request, and the answer is spoken.
- If the voice or the sound drops, Remy reconnects on the same call with what was said so far.
- Sound is never stored. The transcript stays with the call until he deletes it.

## Who gets in

- Caller ID can be faked, and anyone can pick up his phone. So the PIN (6 to 10 digits, typed) is asked on every call, also when Remy calls him. Until then nothing of his is loaded and no sound leaves for the voice.
- Three wrong PINs end a call. Five within an hour, from any numbers, lock incoming calls for an hour. When a call shows his own number, Remy then calls that number back, which a faked caller can't answer, and his PIN there unlocks the line.
- Every request must carry Twilio's signature for the address in `BRAIN_URL`. A copied request can't open a call again, and each audio connection needs a ticket that works once.
- On a call he can approve a message with a clear yes, which counts only for what was asked on that call. Anything riskier waits in the app and still works after he hangs up.

## Calls for him

His request for one call to one business is the yes for that call. The number, the purpose and what Remy may ask and tell show in the app for 8 seconds, with Cancel, before it dials. The 8 seconds start when a window says it shows the call. If none does, or his words don't clearly ask for a call now, it waits for his tap. So does a call he asks for out loud in the app, where only a tap approves anything. On a phone call with Remy, Remy tells him instead, and the 8 seconds start once Remy has said who it calls and why. If it doesn't, or the call drops before he has heard it, it waits for his tap. Anything more he writes in the thread before it dials, "wait" included, has it wait for his tap too. One request makes at most one call for him, and one to him if he also asks for that.

- The line itself says first: "Hi, I'm Remy, an AI assistant calling for (name). This call is being transcribed. I'm calling to (purpose). Is it okay to continue?" It ends with his callback number.
- The voice on such a call has no connection to his Home, so nothing said to it can reach his accounts. It can press menu keys, ask him a question in the app, or finish.
- If they say no, what they said is deleted and Remy never calls that number again. Until Remy has worked out how a call ended, it doesn't call that number again either, even if he deletes the call.
- Cell phones, toll-free numbers, numbers with no source page, a name that isn't the one he said, and anything about him that he didn't say in the request wait for his tap. So does a request in a thread that is more than a day old when Remy gets to it. A person also needs his word that they agreed to calls from his AI assistant.
- Never: emergency and other three-digit lines, premium numbers, numbers outside the 50 states and DC, or voicemail messages. Remy is also told to refuse lists of places, selling, raising money, politics, surveys, chasing money, and hospital or hotel rooms; no check in the code backs that up, so his look at the card does.
- Limits: 9 to 8 where the number is, one at a time, 10 minutes each, 10 a day, and 2 a day or 3 a month to the same number (1 a day to a cell phone or a person). They are checked again right before dialing.
- To stop one: Cancel or Hang up on the card, Stop on the request, or "stop", "hang up" or "stop everything" in Chat. Stop on a thread ends every call its work asked for, those to him included. Later in the thread, he can tell Remy not to call. Words count only when they are the whole message, and a name only for the call that has it. "The store" is the one he asked for in those words, or the business Remy is calling when he asked for none. When nothing matches, Remy says which call is still on, and it says a call is hung up only once Twilio has confirmed it. While Remy has a phone, such words never stop other work. "Cancel all calls" and "don't call me" also drop the calls to him that were set for later. After either, how a call goes that he had already asked for only shows in the app. After "don't call me", that includes what he asks for in the next hour, unless he then says just "call me with the result" before Remy dials.

These follow an engineer's reading of the US rules, not legal advice. Two points are unsettled in California. A transcript may count as a recording, so the opening says there is one and asks. An automatic-dialer law wants a live person to announce such calls, and whether it reaches a live AI voice hasn't been decided; the opening doesn't solve that one.

**Texting is left out.** US carriers require registration, and Twilio says texts to yourself can't be registered (error 30532).

## Messages

Once his home uses the shared threads, each call for him is also one of them (docs/core-protocol.md, "Phone calls"). He can ask for one in any thread with Remy itself, where the result comes back; one that a bot, a schedule or a helper would start isn't possible, and one Remy wrote down for itself waits for his yes. Deleting the call deletes its thread; deleting only the thread leaves the call in Settings, under Phone.

`features.types` includes `phone.v1` in the owner's home while the phone is on. Types are in `brain/src/phone/store.ts`.

| The window sends | The Brain answers |
|---|---|
| `phone.get {id}` | `phone {id, phone}`: number, settings, minutes used, the last 30 calls, waiting requests |
| `phone.set {id, changes}` | `phone`, or `bad_number`, `weak_pin`, `bad_hours`, `bad_minutes`, `bad_name`, `need_name`, `need_callback` |
| `phone.ring {id}` | `phone.call`: Remy calls him now |
| `phone.call.shown {id, call}` | `phone.call`. Sent when a call that is `starting` appears without `starts_at`; the 8 seconds start then |
| `phone.call.get {id, call}` | `phone.call` with its `transcript` |
| `phone.call.answer {id, call, yes, action, consent?}` | `phone.call`, or `changed`, `need_consent`, `gone`, `busy`. `action` is the one shown, so a yes covers only what he saw |
| `phone.call.stop {id, call}` | `phone.call` |
| `phone.call.reply {id, call, question, text}` | `phone.call` |
| `phone.call.delete {id, call}`, `phone.request.answer {id, request, yes}` | `phone` |

Errors come as `error {id, error}`. `phone {phone}` and `phone.call {call}` arrive without an `id` when something changes.
