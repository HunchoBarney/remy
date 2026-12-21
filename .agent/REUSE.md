# Mac Home — KAR-521

The Day strip reuses Home’s existing DayTimeline, CalendarCN (MIT), react-day-picker 10.0.2 (MIT), NextUp, FeedRow, PressRow, RunCard, composer and WeatherChip. Radix UI 1.8.1 (MIT) handles the keyboard-accessible disclosures; Motion 14.14.0 (MIT) supplies the app’s motion preference. The weather symbols use the existing Meteocons 0.1.0 assets (MIT) and the controls use Lucide React 1.79.0 (ISC).

The only added UI source is the free [React Bits Counter](https://github.com/DavidHDev/react-bits/tree/c58b18c20c0ef0e22a22b01fec3ae2ff59f5d5e3/src/ts-default/Components/Counter), pinned to `c58b18c20c0ef0e22a22b01fec3ae2ff59f5d5e3`. The original TSX and CSS in `nodes/mac/Home/src/vendor/react-bits/` render the changing minutes until an event or departure. No introductory animation, blur, bounce or stagger; reduced motion renders plain digits. The owner specifically requested React Bits. Its [MIT + Commons Clause terms](../nodes/mac/Home/public/third-party/react-bits-LICENSE.md) travel with the application. It is not a standalone component distribution. No Pro assets or new package dependencies.

The calendar and weather fields come from the existing client snapshot. No provider, account setup, health import, health bridge message or polling is needed. The separate `day-strip` Vite mode is a synthetic gallery fixture, not the production build.

# Bots and Contacts

- Home keeps its React Bits Dither (`src/vendor/reactbits`), Motion 14.14.0 (MIT), shadcn/ui (MIT), Radix UI 1.8.1 (MIT) and Lucide React 1.79.0 (ISC) for the shared background, motion, accessible controls and icons.
- Six fixed, offline SVGs generated with DiceBear Core and Bottts 9.4.3 (MIT code, Pablo Stanley’s Bottts artwork free for personal and commercial use; notice in `nodes/mac/Home/src/assets/bots/LICENSE`). No avatar service, user identifiers or runtime dependency.
