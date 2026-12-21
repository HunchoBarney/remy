# Mac Home — KAR-521

The Day strip reuses Home’s existing DayTimeline, CalendarCN (MIT), react-day-picker 10.0.2 (MIT), NextUp, FeedRow, PressRow, RunCard, composer and WeatherChip. Radix UI 1.8.1 (MIT) handles the keyboard-accessible disclosures; Motion 14.14.0 (MIT) supplies the app’s motion preference. The weather symbols use the existing Meteocons 0.1.0 assets (MIT) and the controls use Lucide React 1.79.0 (ISC).

The only added UI source is the free [React Bits Counter](https://github.com/DavidHDev/react-bits/tree/c58b18c20c0ef0e22a22b01fec3ae2ff59f5d5e3/src/ts-default/Components/Counter), pinned to `c58b18c20c0ef0e22a22b01fec3ae2ff59f5d5e3`. The original TSX and CSS in `nodes/mac/Home/src/vendor/react-bits/` render the changing minutes until an event or departure. No introductory animation, blur, bounce or stagger; reduced motion renders plain digits. The owner specifically requested React Bits. Its [MIT + Commons Clause terms](../nodes/mac/Home/public/third-party/react-bits-LICENSE.md) travel with the application. It is not a standalone component distribution. No Pro assets or new package dependencies.

The calendar and weather fields come from the existing client snapshot. No provider, account setup, health import, health bridge message or polling is needed. The separate `day-strip` Vite mode is a synthetic gallery fixture, not the production build.

# Home · Notes & Memory (KAR-557)

- CodeMirror 6: `@codemirror/view` 6.44.3, `state` 6.7.6, `commands` 6.11.2, `language` 6.13.1, `lang-markdown` 6.5.3 and `@lezer/markdown` 1.8.3 (MIT). Markdown parsing, editable text, keymaps, undo, inline task and image widgets. No HTML renderer or remote embeds.
- `d3-force` 3.0.1 (ISC) for local graph layout. Existing `radix-ui` tabs and dialogs, cmdk search, Lucide and Home's shared dither. No new overlay, network service or animation package.
- Runtime notices and transitive licenses ship in `nodes/mac/Home/public/notes-notices.txt`.

The synthetic gallery is Home's preview at `/?gallery=notes`. Use `&emptyNotes`, `&state=offline` and `&reduce` for alternate states; switch appearance under Settings. The preview store lasts only until reload. Native documents never enter preview storage or the saved Home snapshot.

# Bots and Contacts

- Home keeps its React Bits Dither (`src/vendor/reactbits`), Motion 14.14.0 (MIT), shadcn/ui (MIT), Radix UI 1.8.1 (MIT) and Lucide React 1.79.0 (ISC) for the shared background, motion, accessible controls and icons.
- Six fixed, offline SVGs generated with DiceBear Core and Bottts 9.4.3 (MIT code, Pablo Stanley’s Bottts artwork free for personal and commercial use; notice in `nodes/mac/Home/src/assets/bots/LICENSE`). No avatar service, user identifiers or runtime dependency.

# Remy Home · Code

- `@codemirror/merge` 6.13.0, `@codemirror/state` 6.7.6 and `@codemirror/view` 6.44.3 (MIT) render a read-only unified review of each supplied hunk. Loaded only on opening a populated Changes pane. No editor actions, source-file reads, or language downloads.
- `diff` 9.0.0 (BSD-3-Clause) parses the supplied unified Git patch, including file metadata and hunk boundaries. Raw text stays available for verification and for unsupported or large patches.
- [Bundled notices](../nodes/mac/Home/public/code-notices.txt) include these packages and the CodeMirror runtime dependencies.
- Reused Home's existing Radix Popover and AlertDialog controls, Lucide icons, BoardUI `StatusDot` and the shell's React Bits dither. The development gallery uses the same dither with synthetic data; it is not a production entry point.

# Remy Home · private WHOOP setup and detail preview

| Component | Version and licence | Reuse |
| --- | --- | --- |
| [React Bits Dither](https://reactbits.dev/r/Dither-TS-TW.json) | Free registry component (unversioned), [MIT + Commons Clause v1.0](https://github.com/DavidHDev/react-bits/blob/d965399df489c7b8da3874e07d716c0d98ab39fd/LICENSE.md) | Reuse Home’s existing `HomeDither` behind Settings. One capped background, still under Reduce Motion. App use only; do not distribute the effect separately. |
| [Tremor CategoryBar](https://github.com/tremorlabs/tremor/blob/ca4d588f47820ff3d514d37fa4ee08a4222dec11/src/components/CategoryBar/CategoryBar.tsx) | 0.0.3, Apache-2.0 | Adapt the proportional strip in `whoop.tsx`. Use measured stage durations and a text legend. Omit the marker, tooltip and animation. A progress indicator would imply a goal rather than parts of one sleep. |
| React / Radix UI | 19.3.1 / 1.8.1, MIT | Keep Home’s Settings disclosure, buttons, dialog, alert dialog, keyboard focus and gallery switches. Reuse the dialog’s still dither. The copy action falls back to selectable text in a restricted viewer. No new packages. |

[Component notices](../nodes/mac/Home/public/notices/home-components.txt) ship with the Home web resources.
