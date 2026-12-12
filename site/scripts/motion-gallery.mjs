import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [recordings, views, destination] = process.argv.slice(2);
const media = join(destination, "review");
mkdirSync(media, { recursive: true });
for (const state of ["before", "after"]) {
  for (const part of ["footer", "phone"]) {
    copyFileSync(
      join(recordings, state, `${part}.mp4`),
      join(media, `${state}-${part}.mp4`),
    );
  }
}
const scenes = [
  ["1440-home-motion", "Home · Desktop"],
  ["390-home-motion", "Home · Phone"],
  ["1440-home-reduce", "Home · Desktop, Reduce Motion"],
  ["390-home-reduce", "Home · Phone, Reduce Motion"],
  ["1440-docs-motion", "Docs · Desktop"],
  ["390-docs-devices-motion", "Devices guide · Phone"],
];
for (const [image] of scenes)
  copyFileSync(join(views, `${image}.jpg`), join(media, `${image}.jpg`));

const section = (title, part, caption) => `
<section>
<h2>${title}</h2><p>${caption}</p>
<div class="pair ${part}">${["before", "after"]
  .map(
    (state) => `
<figure><figcaption>${state === "before" ? "Before · v2" : "After · v3"}</figcaption>
<video controls playsinline muted preload="metadata" aria-label="${title}, ${state}" src="/review/${state}-${part}.mp4"></video>
</figure>`,
  )
  .join("")}</div>
</section>`;

writeFileSync(
  join(destination, "review.html"),
  `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Remy · Motion review</title>
<style>
@font-face{font-family:Runde;src:url(/fonts/open-runde/open-runde-regular.woff2)}
@font-face{font-family:Runde;src:url(/fonts/open-runde/open-runde-semibold.woff2);font-weight:600}
body{font:17px/1.55 Runde,system-ui,sans-serif;color:#1d1d1f;max-width:1200px;margin:auto;padding:32px clamp(20px,5vw,72px) 80px}
nav{display:flex;gap:20px;align-items:center}nav img{width:40px}a{color:inherit;text-underline-offset:4px}h1,h2{line-height:1.1;letter-spacing:-.035em;font-weight:600}h1{font-size:clamp(40px,6vw,76px);margin:1em 0 .25em}h2{font-size:clamp(26px,4vw,40px);margin:0}
p{max-width:68ch;color:#53535a;text-wrap:pretty}section{border-top:1px solid #dedee4;margin-top:48px;padding-top:40px}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:24px}figure{margin:0;min-width:0}figcaption{font-weight:600;margin:12px 0}video{display:block;width:100%;height:auto;border-radius:18px;background:#f3f4f7}.phone{max-width:804px;margin:auto}
ul{list-style:none;padding:0;display:grid;gap:4px 20px;grid-template-columns:1fr 1fr}li a{display:block;padding:12px 0}
@media(max-width:680px){.pair,ul{grid-template-columns:1fr}body{font-size:16px}section{margin-top:32px}}
</style></head><body>
<nav><img alt="Remy" src="/logo.svg"><a href="/">Open site</a><a href="/docs">Docs</a><a href="/#apps">Apps</a></nav>
<h1>Remy in motion</h1><p>Compare the same scroll and pointer movements on the previous preview and this one. These are silent Chrome recordings at 1440 and 390 CSS pixels, not a physical iPhone.</p>
${section("Footer", "footer", "Follow the pointer across the colour field. The footer now uses the same trail and press ripple as the top of Home.")}
${section("Apps to invite", "phone", "The four cursors follow the last apps, come back when the scroll reverses, then gather at the invite without clicking it.")}
<section><h2>Full pages</h2><p>Open an uncropped capture. Remy’s site uses the same light palette in both system themes. The reduced-motion samples were captured with the dark system preference.</p>
<ul>${scenes.map(([image, label]) => `<li><a href="/review/${image}.jpg">${label}</a></li>`).join("")}</ul></section>
</body></html>`,
);
