# Remy Home design rules

Rules the owner set. Each one quotes him. Read this before you change any visible copy or layout in `nodes/mac/Home`.

## Copy

- **Never add helper, reassurance or restating copy. The UI explains itself.** That covers safety notes ("Nothing is sent until you press Send."), restated reasons ("Needs your signature by Monday" under a message that says so), hints ("Or say Hey Remy…", "like 'Pay rent Friday 5pm'"), captions that explain what a control does, and any label that duplicates something already visible. Empty and offline states are a few words ("Offline", "Nothing due today"), with no explanation.
- **A why survives only when it adds something the content doesn't already say, and then only behind the info affordance** (the ⓘ button in a detail header), never as an inline line.
- Why (owner, 2026-11-25, on the rev 5 Gmail detail sheet): "more bullshit is still seen here".

## Interaction

- **Anything a row or card opens appears as one centred card over the dimmed window, growing out of the row that opened it. Never a side sheet, a drawer or a new page.** The card is `components/detail-card.tsx` (Radix Dialog, opened with `openDetail` from `lib/detail.ts`). Esc or a click outside closes it, and Reduce Motion turns the grow into a fade.
- The one exception is a list-and-detail tab such as Devices, where selecting a row shows its detail in the pane beside the list. Anything that detail opens is still the centred card.
- Why (owner, 2026-11-25, on the rev 5 side sheet): "i dont like how when i click on something it opens on the right it should like a card that pops up in the center".

## Content

- **Show the evidence, not an explanation of it.** A detail shows the quoted message with its sender and time, the file with its preview, the draft, the related threads, the attendees and the conflicts. It never shows a sentence about why Remy thinks something matters. A row or card carries at most one short piece of evidence (`FeedItem.chip`: "no reply 3 d", "$3,150 · due Mon"), never a reason.
- Why (owner, 2026-11-25, on rev 5's "why am I suggesting this"): "the why am i suggesting this is bad also does not give enough information … information given but not bullshit information". He confirmed rev 6 and rev 7 built this way ("ok its good now", 2026-11-25).
- **A Needs you row says enough to act without opening it.** Who or what it is, why it needs him in its own words (the brain's `why`: the quoted ask, "Asks “Can you pay by Dec 15?”", or the fact that put it there, "Invite for Thu, Dec 17, 10 AM · overlaps Standup"), by when (the chip, always with a day), and a button that says what a yes does ("Reply to Dana", "Accept invite", "Review in GitHub", "Mark read"), never a bare "Open". The quote is evidence, not Remy's opinion. The detail opens on the lines that matter, with the whole message one click away. The client never writes a reason; a missing field is added in the brain.
- Why (owner, 2026-12-10, on the Home previews): "the actual part where it says needs you to be like more informative … it feels like it shows some stuff oddly", and earlier "the homepage does not give me enough information in general".

## Layout

- **Every page and every sheet sits on Home's dither, drawn once for the whole window.** One band across the top of the window runs behind the sidebar and every pane, so nothing breaks or shifts at a pane's edge. Panes have no fill and no line at their edge; spacing separates them. Sheets and cards that open over the window carry a still of the band. Settings → General → Appearance → Dither background turns it off everywhere, leaving the plain light or dark surface.
- Why (owner, 2026-11-30, on the prototype): "everything should like the home screen, with the dither effect, also make it so you can turn it off in the settings it turns into normal dark/light mode, also this line is super bad it feel seemless".
- **Home keeps the OG layout and its dither.** New surfaces never restyle, declutter or reorder Home on the owner's behalf. No "one item at a time", no "1 of N".
- **Devices get their own tab.** The sidebar's Devices tab, after Chat, lists the Mac, PC, iPhone and TV, each drawn as its own device shape, with a status line and a detail beside it (Playing, Working on, Recently, then Remove…). Settings links there and keeps no device list of its own. Whatever the detail opens, such as TV setup, still opens as the centred card.
- **Home is never a generic dashboard.** No card grids, no tiles of stats and no per-device widgets on Home. Device state lives in the Devices tab.
- Why (owner, 2026-11-27, after rejecting six redesigns of Home across three rounds): "Nah let's just keep the old ui the one I sent from before, and add like a devices tab or something".
