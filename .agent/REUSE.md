# Website motion · KAR-444

The site keeps the selected v2 components. No new runtime package or paid asset.

| Source | Version / terms | Use |
|---|---|---|
| [React Bits Dither](https://reactbits.dev/backgrounds/dither) | Vendored TS-TW at `fee6c534`, MIT + Commons Clause; see `site/THIRD_PARTY_NOTICES.md` | One configuration for both interactive bands, with delayed mounting and a still for reduced motion. |
| [Motion](https://motion.dev) | 14.14.0, MIT | Remy mascot poses and reactions. |
| [Cua](https://github.com/trycua/cua) | Vendored cursor-overlay art at `fee6c534`, MIT | The same four task pointers move between existing page elements. The site's own spring loop tracks these elements while the browser scrolls. |
| Pin UI CareMetric Footer and knot-ui Navbar | Existing shadcn registry snapshots at `fee6c534`; no published license, as recorded in `site/THIRD_PARTY_NOTICES.md` | Retain the selected lockup, layout, navigation and controls. No new registry imports. |

The libraries.dev effects catalogue has no substitute for the selected Dither or for Remy's four running tasks. The gesture here is native document scrolling, not a synthetic scroll controller.
