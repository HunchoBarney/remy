# Voice latency: last word to reply (KAR-506)

## How it's measured

Each spoken turn writes one content-free timeline, with every mark in ms after his last word on the Mac's one uptime clock (`TurnTiming.timeline`):

- **The files.** One JSON line per turn goes to `~/Library/Logs/Remy/voice-timing.jsonl`. `~/Library/Logs/Remy/voice-timing.txt` is rewritten after every turn: it shows how many of the last 40 turns he heard within the target, each mark's p50 and p90, and the turns newest first.
- **The unified log.** The same line goes there as `voice_timing`: `log stream --predicate 'subsystem == "com.karanvirkang.remy" AND eventMessage BEGINSWITH "voice_timing"'`.
- **No content.** Nothing he said is in either file. A timeline holds only marks, a path, and the request's random id.
- **The brain's side in production.** Each answered request also logs one `brain_turn` line to Workers Logs: its stage marks, memory time, model calls by kind with each call's time and cached tokens, and each tool step's kind, time and result. Every string in it comes from a fixed vocabulary the brain owns: no request id, nothing he said, no app, device, home or install (`brain/src/turn-timing.ts`). The Directory logs it, because console output from the Home's hibernatable WebSocket handlers never reaches Workers Logs (cloudflare/workerd#2089). Query it with `event = "brain_turn"` in the remy-brain Worker's observability.

| mark | when | source |
|---|---|---|
| (0) | his last word: the end of voiced audio, by the relay's speech detector | Mac |
| `end_of_speech` | the Mac's pause decision (`Voice.settle`), or Live's delegation | Mac |
| `delegated` | Live delegated, on a request the Mac handed to Live | Mac |
| `transcript_tail` | the last input fragment that belonged to the delegation arrived, before dispatch | Mac |
| `transcript_final` | the request's text was final: dispatched to the app, or the Mac's own transcript finished | Mac |
| `request_sent` | the request frame left for the brain (after `reserved` under a receipt) | Mac |
| `brain_received` | estimate: `request_sent` plus half the round trip not spent in the brain | Mac + `reply.ms` |
| `context_ready`, `planner_first`, `tool_dispatch` | the brain's context gathered, its first model call answered, its first `call` sent (`reply.marks`), placed after `brain_received`. A weather question on the simple lane makes its model call before `context_ready` | Brain |
| `tool_start`, `tool_end` | the Mac's first tool call for the request started, and its last one ended | Mac |
| `quick_ack` | the quick acknowledgement sounded | Mac |
| `first_audio` | Live's first words ("On it.") reached the Mac as transcript. This includes the relay's lag on a handoff and can trail the sound slightly. Not marked when Live began talking before his words ended (`speech_overlap`) | Mac |
| `reply_received` | the brain's reply arrived | Mac |
| `result_spoken` | Live began saying the result | Mac |
| `done` | a command run on the Mac with no session finished | Mac |

- **`heard_ms`** is the first of `quick_ack`, `first_audio` and `done`: the first thing he hears or sees. `within_budget` compares it with the **1500 ms target**.
- **Talking over Remy.** When he starts speaking while Live talks, one line with `path` `interrupt` gives `interrupt_ms`: from the start of his speech to the end of Live's sound as it arrives on the Mac. The readout shows its p50 and p90 apart from the turns. It leaves out playout (a few tens of ms), counts a sentence Live finished by itself just after he spoke, and leaves out Live talking on for more than 3 s, which means it didn't take his words as an interruption, and one less than 0.7 s before the talk closes (`InterruptionMeter`).
- **What's covered.** A timeline covers the turns that act: Live delegated, or the Mac ran a command. A turn Live answers itself, with no delegation, keeps only its Live-clock `speech_audio_ms` in the `turn` row of requests.jsonl.
- **`path`** says which route the turn took. `mac` is an exact command run on the Mac. `live` means Live heard it. `mac_then_live` means the Mac heard the pause and then handed the request to Live.

## Budget for a simple command

These numbers come from source constants. They are not measurements yet: the readout above gives the real ones.

| path | last word → heard | how |
|---|---|---|
| "Hey Remy, open Safari" (Mac command) | ≈ 600 + 50–750 + run time; quick ack by 1350 at the latest | settle 600 ms (+≤50 ms poll), Apple transcript finish ≤ 750 ms (`decide`), then the command. If it isn't done by 1.2 s, the quick ack sounds (with at least 150 ms of grace). |
| "Hey Remy, what's the weather" (Live from the first word) | Live's own end-of-turn + "On it." | Live connects while he speaks. If his sentence is shorter than the connect, the rest of the connect adds to it. |
| "Hey Remy, open my latest email" (Mac → Live) | before this PR ≈ 600 + ≤750 + Live connect 1000–1500 + Live end-of-turn ≈ 2.5–3.5 s; now quick ack ≈ 0.7–1.4 s | The quick ack sounds the moment the Mac hands a settled request to Live. |
| result spoken, through the brain | ≈ 3–5 s | the dispatch wait (`trailing` 600 ms, or #370's quiet rule) + reserve round trip + brain context + ≥ 1 model call + tool + reply + Live's own reply latency |

## What stands in the way (from source), in order of cost

1. **Mac → Live handoff connects only after the pause.** When his first words could begin a command, Live isn't started (KAR-267: an exact command shouldn't bill Live). If it then isn't a command, a fresh Live connect (about 1–1.5 s) plus Live's own end-of-turn comes after the Mac's settle and transcript finish. *Option, default off:* with `voice.earlyLive` set, a Mac that hears commands itself (`voice.onMac`) starts the billed session at his pause whenever the words so far aren't a command it runs. The session is held: the relay sends it nothing until the Mac hands the request over, so Live can't act on a command the Mac runs. It closes at once if the Mac takes the request, or after 2 s unused. It shares the wake-hit early start's cap of 20 an hour (`Voice.EarlyLive`, `Voice.PauseHold`). That cuts up to `decide` (750 ms) plus the Mac's try from the connect. The quick ack covers the silence either way.
2. **The end-of-speech waits.** `Voice.settle` 600 ms, the transcript finish up to `decide` 750 ms, and the 50 ms poll. Under #370, dispatch after Live's delegation (`trailing` 600 ms) follows a quiet rule: 600 ms for a short command, about 2 s for dictation. JARA-228 owns these, and none is changed here. `transcript_tail` shows how long transcripts actually trail a delegation, which sets the floor for that wait.
3. **The receipt reserve round trip** before the request text goes out (`request.reserve` → `reserved` → `request`). It is a deliberate property of the receipt contract. KAR-512 (JARA-83) decides it on measured production round trips.
4. **The planner isn't streamed.** `Runner.run` waits for the whole first response before any tool call or reply, so `planner_first` is the full first call. A Mac action usually takes a second model call to word the reply, unless its tool is `final`. *KAR-523: not changed.* jarvis-keys refuses `stream`, and with `parallelToolCalls: false` a response that calls a tool ends right after that one call, so streaming would gain only the response's closing events.
5. **Brain context before the first model call** (`context_ready`). The Supermemory search (`memory.context`, which awaits `READ_MS`) and three serial Durable Object reads run before the planner. For an invited home there are also the Directory `plan` call and a `spendCheck` before every model call. The owner's home skips both. *KAR-523:* the memory search now starts as soon as the request's kind is known and runs alongside the other context reads, and an open-item request lists the Mac's windows while it runs instead of after it. The search keeps its 400 ms cap.
6. **Open-item verification** asks a judge model before replying `Opened …` (`checkedRun`/`windowCheck`). *KAR-523:* the judge now looks at a click's own full end observation as soon as the click returns; when it shows the item open, the run ends there with `Opened …` instead of making one more planner call whose words were discarded. The same evidence is never judged twice, and anything the judge can't confirm takes the old path.
7. **Live speaks the result itself** after the reply is appended (`reply_received` → `result_spoken`).
8. **Run hand-over.** A run's first tool call waits for the previous run's cua-driver session to end (`BrainLink.dispatchCall`, `await ending?.value`). *KAR-523: not changed.* The wait is only as long as the previous run's `end_session`, which has usually finished before the next request arrives; it matters only when a request replaces a running one.
9. **The tool catalog.** The Mac sends its tools once per connection in `hello`, not per request. The brain sends every tool's schema on every planner call, so prompt caching decides that cost (`brain_calls[].cache_miss` in the `turn` row). *KAR-523:* the tools and guide are a byte-stable prefix across a home's calls and requests in `brain/scripts/latency-replay.ts`; a request with a device place changes `web_search`'s location and so misses once.
10. **Reconnect backoff.** Before this PR it doubled to 30 s, longer than the 20 s a request is held. *Fixed here.*
11. **The reply waits on history and schedule writes** in the brain. Durable Object output gates hold the frame until those writes are durable anyway, so sending it earlier would gain nothing.

## Replaying the brain

In `brain/`, `node --experimental-transform-types --no-warnings scripts/latency-replay.ts` runs fixture requests through the real Home with a fake model, Mac and Supermemory that answer after fixed delays, and prints each stage's p50/p90 with the model calls and Mac round trips. `--json` saves a run; `--compare before.json after.json` prints the change. Its milliseconds are fixture estimates; its counts are exact for the tree.

## Changed in KAR-506

- **Timing.** The timeline and readout above, plus the brain's `reply.marks` (docs/node-protocol.md).
- **Quick acknowledgement.** A soft system sound (`QuickAck`, "Tink" at 40%) plays once per turn in two cases. The first is a Mac command still running 1.2 s after his last word. The second is a settled request the Mac hands to Live before Live is ready. A request Live hears from the start gets Live's own "On it." instead. Turn it off with `defaults write com.karanvirkang.remy voice.quickAck -bool false`.
- **Reconnect.** A request held while the brain link waits between reconnect attempts cuts the wait short, so the request goes out on an attempt made now.
