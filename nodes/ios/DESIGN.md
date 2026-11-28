# Remy for iPhone: design rules

Read this before building or changing any iPhone screen. The Mac Home's rules in
[nodes/mac/Home/DESIGN.md](../mac/Home/DESIGN.md) still apply.

## Surfaces

- **Never stack equal-weight bordered cards on a busy background. Each screen has one hero, and everything else is plain rows with hairline dividers.**
  Why: this is what "generic" means here. Two iPhone designs built from equal-weight bordered cards over the dither were rejected as looking generic.
  <!-- 2026-11-28, owner: "Nah the app still feels super generic it needs to feel like robhinhood notion more good ui stuff like that". Captain's diagnosis: generic = equal-weight bordered cards on a busy background. -->
- **The dither is an accent, never wallpaper.** Use it only as a header or cover band behind the hero, or in the talking state.
  Why: behind every section, it becomes the busy background above.
  <!-- 2026-11-28, Captain's brief after the owner's rejection. -->

## Navigation and length

- **Navigate with a collapsible left sidebar, the iPhone version of the Mac sidebar. Never use a bottom bar or a floating talk button.** The sidebar holds the Mac's sections plus Devices, with the mark at the top and Remy's status at the bottom. It opens from a top-left button and from an edge swipe that tracks the finger 1:1 and can be caught mid-animation. When it's closed, it's fully out of the way. Talk is the mark in the top bar.
  Why: the owner rejected a bottom segment bar with a talk button and asked for the Mac's left sidebar instead.
  <!-- 2026-11-28, owner: "nah it needs like a side collaspe bar thing on the left get rid of the thing on the bottom". -->
- **Home fits in about 1 to 1.5 screens. Each pile shows its top item plus a count, and the full list lives on its own page.** Measure it at 390×844 with worst-case data before you show it.
  Why: B · Today ran about three screens and was rejected as a long scroll.
  <!-- 2026-11-28, owner: "it should display similar information but it should not be a super long scroll thing some scroll but not a lot do better fr". -->

## References

- **Reference apps are for philosophy, never for surface features or layouts; the style comes from the website and Mac Home.** Take the principles from Robinhood and Notion (one clear hero per screen, confident type, near-zero chrome, generous space, calm hierarchy, physical motion, nothing without a purpose). Take every visual token from the website's CSS and nodes/mac/Home/src/index.css: the palette, Open Runde, the dither, the Remy mark, the corner radii, the buttons and the copy tone. Don't invent a token, and don't copy a reference app's devices: no stock-style chart, no document page, no Notion blue, no black with lime, no serif.
  Why: three directions that copied Robinhood's ticker and Notion's page were rejected. The owner meant their design philosophy applied to Remy's own style.
  <!-- 2026-11-28, owner: "bro why would remy need a tlicker what is you doing when i said make it look like robin hood i mean the design philosophy but to our app and style like our website and home page". Rule worded by the Captain. -->

## Brand

- **The Remy mark is on every screen, and it moves while Remy is working, listening or speaking.** It holds still under Reduce Motion.
  Why: the owner rejected the first iPhone design because it "doesn't even have the Remy logo on it anywhere" and "doesn't feel like the Remy product nor the website".
  <!-- 2026-11-27, owner. -->
