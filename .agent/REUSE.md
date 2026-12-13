# Remy Home · private WHOOP setup and detail preview

| Component | Version and licence | Reuse |
| --- | --- | --- |
| [React Bits Dither](https://reactbits.dev/r/Dither-TS-TW.json) | Free registry component (unversioned), [MIT + Commons Clause v1.0](https://github.com/DavidHDev/react-bits/blob/d965399df489c7b8da3874e07d716c0d98ab39fd/LICENSE.md) | Reuse Home’s existing `HomeDither` behind Settings. One capped background, still under Reduce Motion. App use only; do not distribute the effect separately. |
| [Tremor CategoryBar](https://github.com/tremorlabs/tremor/blob/ca4d588f47820ff3d514d37fa4ee08a4222dec11/src/components/CategoryBar/CategoryBar.tsx) | 0.0.3, Apache-2.0 | Adapt the proportional strip in `whoop.tsx`. Use measured stage durations and a text legend. Omit the marker, tooltip and animation. A progress indicator would imply a goal rather than parts of one sleep. |
| React / Radix UI | 19.3.1 / 1.8.1, MIT | Keep Home’s Settings disclosure, buttons, dialog, alert dialog, keyboard focus and gallery switches. Reuse the dialog’s still dither. The copy action falls back to selectable text in a restricted viewer. No new packages. |

[Component notices](../nodes/mac/Home/public/notices/home-components.txt) ship with the Home web resources.
