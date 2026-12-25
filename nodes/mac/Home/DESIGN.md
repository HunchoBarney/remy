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

## Layout

- **Every page and every sheet sits on Home's dither, drawn once for the whole window.** One band across the top of the window runs behind the sidebar and every pane, so nothing breaks or shifts at a pane's edge. Panes have no fill and no line at their edge; spacing separates them. Sheets and cards that open over the window carry a still of the band. Settings → General → Appearance → Dither background turns it off everywhere, leaving the plain light or dark surface.
- Why (owner, 2026-11-30, on the prototype): "everything should like the home screen, with the dither effect, also make it so you can turn it off in the settings it turns into normal dark/light mode, also this line is super bad it feel seemless".
- **Home keeps its dither, and changes only the way he asked.** New surfaces never restyle, declutter or reorder Home on the owner's behalf. No "one item at a time", no "1 of N".
- **In the new app his day is a column on Home's right: date and weather, hours, to-dos.** The main column is the ask box, what needs him, mail, coming up, working on, waiting on, then what Remy did, in that order at every width. Nothing on Home is shown twice.
- Why (owner, 2026-12-23, on the day column at the left): "i feel like this should be on the right side".
- **Remy's face is on screen once, on Ask Remy.** Everywhere else he is his name, a plain icon or the app he worked in. Bots he made keep their own icon, once per item.
- Why (owner, 2026-12-23): "why is there so many Remy characters everywhere it does not feel professional and polished like apple".
- **A list is one kind of row: a picture, a title, who and when, the words, and one action at the right** (`components/row.tsx`). A heading is 15px and bold, with "All N" at its right. A button is grey; the white one (`variant="primary"`) is only for finishing a dialog or a message he is writing. An answer, Send or Merge sits on a row only when everything it answers is shown there whole; otherwise the row says Answer or Review and opens the card.
- **What needs him has one name, "Needs you", and one number**, the same on the area's icon, in the left column and in the heading.
- **Text has four sizes: 22, 15, 13 and 12** (`text-display`, `text-lead`, `text-body`, `text-small`). `scripts/lint` refuses a new one. Letters inside a picture scale with the picture instead.
- **The dither is gone by 200px from the top of the window**, and grey text is stronger while it is on.
- Why (owner, 2026-12-25, on the redrawn Home and Mail): "Ok looks good".
- **Devices get their own tab.** The sidebar's Devices tab, after Chat, lists the Mac, PC, iPhone and TV, each drawn as its own device shape, with a status line and a detail beside it (Playing, Working on, Recently, then Remove…). Settings links there and keeps no device list of its own. Whatever the detail opens, such as TV setup, still opens as the centred card.
- **Home is never a generic dashboard.** No card grids, no tiles of stats and no per-device widgets on Home. Device state lives in the Devices tab.
- Why (owner, 2026-11-27, after rejecting six redesigns of Home across three rounds): "Nah let's just keep the old ui the one I sent from before, and add like a devices tab or something".
