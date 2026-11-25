# Remy Home design rules

Rules the owner set. Each one quotes him. Read this before you change any visible copy or layout in `nodes/mac/Home`.

## Copy

- **Never add helper, reassurance or restating copy. The UI explains itself.** That covers safety notes ("Nothing is sent until you press Send."), restated reasons ("Needs your signature by Monday" under a message that says so), hints ("Or say Hey Remy…", "like 'Pay rent Friday 5pm'"), captions that explain what a control does, and any label that duplicates something already visible. Empty and offline states are a few words ("Offline", "Nothing due today"), with no explanation.
- **A why survives only when it adds something the content doesn't already say, and then only behind the info affordance** (the ⓘ button in a detail header), never as an inline line.
- Why (owner, 2026-11-25, on the rev 5 Gmail detail sheet): "more bullshit is still seen here".

## Interaction

- **Anything a row or card opens appears as one centred card over the dimmed window, growing out of the row that opened it. Never a side sheet, a drawer or a new page.** The card is `components/detail-card.tsx` (Radix Dialog, opened with `openDetail` from `lib/detail.ts`). Esc or a click outside closes it, and Reduce Motion turns the grow into a fade.
- Why (owner, 2026-11-25, on the rev 5 side sheet): "i dont like how when i click on something it opens on the right it should like a card that pops up in the center".

## Content

- **Show the evidence, not an explanation of it.** A detail shows the quoted message with its sender and time, the file with its preview, the draft, the related threads, the attendees and the conflicts. It never shows a sentence about why Remy thinks something matters. A row or card carries at most one short piece of evidence (`FeedItem.chip`: "no reply 3 d", "$3,150 · due Mon"), never a reason.
- Why (owner, 2026-11-25, on rev 5's "why am I suggesting this"): "the why am i suggesting this is bad also does not give enough information … information given but not bullshit information". He confirmed rev 6 and rev 7 built this way ("ok its good now", 2026-11-25).
