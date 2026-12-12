import assert from "node:assert/strict";
import { createRequire } from "node:module";

const [origin, library = "playwright"] = process.argv.slice(2);
const { chromium, webkit } = createRequire(import.meta.url)(library);
const failures = [];
const check = (pass, detail) => {
  console.log(pass ? "PASS" : "FAIL", detail);
  if (!pass) failures.push(detail);
};

async function pageFor(
  browser,
  width,
  height,
  reducedMotion = "no-preference",
) {
  const page = await browser.newPage({
    viewport: { width, height },
    isMobile: width < 761,
    hasTouch: width < 761,
    reducedMotion,
  });
  await page.route("**/*", (route) => {
    const req = route.request();
    return req.method() === "GET" && new URL(req.url()).origin === origin
      ? route.continue()
      : route.abort();
  });
  await page.addInitScript(() => {
    let seed = 43;
    Math.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    window.draws = { hero: 0, footer: 0 };
    window.ripples = { hero: 0, footer: 0 };
    window.trails = { hero: 0, footer: 0 };
    for (const Context of [
      window.WebGLRenderingContext,
      window.WebGL2RenderingContext,
    ]) {
      if (!Context) continue;
      const proto = Context.prototype;
      const draw = proto.drawArrays;
      const location = proto.getUniformLocation;
      const integer = proto.uniform1i;
      const names = new WeakMap();
      const band = (gl) => (gl.canvas.closest("footer") ? "footer" : "hero");
      proto.drawArrays = function (...args) {
        window.draws[band(this)]++;
        return draw.apply(this, args);
      };
      proto.getUniformLocation = function (program, name) {
        const result = location.call(this, program, name);
        if (result) names.set(result, name);
        return result;
      };
      proto.uniform1i = function (key, value) {
        if (names.get(key) === "uRippleCount" && value > 0)
          window.ripples[band(this)]++;
        if (names.get(key) === "uTrailCount" && value > 0)
          window.trails[band(this)]++;
        return integer.call(this, key, value);
      };
    }
  });
  page.on("pageerror", (error) => failures.push(error.message));
  await page.goto(origin, { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);
  return page;
}

async function mobile(browser) {
  const page = await pageFor(browser, 390, 844);
  await page.waitForSelector(".ac", { state: "attached" });
  await page.evaluate(() => {
    window.crew = [...document.querySelectorAll(".ac")];
    const grid = document.querySelector(".h-logos");
    scrollBy(0, grid.getBoundingClientRect().top - 110);
  });
  await page.waitForTimeout(1000);
  await page.evaluate(() => {
    const grid = document.querySelector(".h-logos");
    scrollBy(0, grid.getBoundingClientRect().bottom - innerHeight + 110);
  });
  await page.waitForTimeout(1200);
  const tileDrift = () =>
    page.evaluate(() => {
      const tiles = [...document.querySelectorAll(".h-logos li")].slice(-4);
      return window.crew.map((agent, i) => {
        const a = agent.getBoundingClientRect();
        const t = tiles[i].getBoundingClientRect();
        return Math.round(
          Math.hypot(a.x - t.x - t.width * 0.17, a.y - t.y - t.height * 0.55),
        );
      });
    });
  const before = await tileDrift();
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(450);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForTimeout(1400);
  const heroCount = () =>
    page.evaluate(
      () =>
        [...document.querySelectorAll(".ac:not([data-away])")].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.x >= 0 && r.x < innerWidth && r.y >= 0 && r.y < innerHeight;
        }).length,
    );
  const portrait = await heroCount();
  await page.setViewportSize({ width: 900, height: 900 });
  await page.waitForTimeout(1700);
  const wide = await heroCount();
  check(portrait <= 2 && wide > 2, { portrait, wide, before });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    const grid = document.querySelector(".h-logos");
    scrollBy(0, grid.getBoundingClientRect().top - 110);
  });
  await page.waitForTimeout(900);
  await page.evaluate(async () => {
    const grid = document.querySelector(".h-logos");
    for (
      let i = 0;
      i < 80 && grid.getBoundingClientRect().bottom > innerHeight - 90;
      i++
    ) {
      scrollBy(0, 24);
      await new Promise(requestAnimationFrame);
    }
  });
  await page.waitForTimeout(1100);
  const atBottom = await tileDrift();
  check(
    atBottom.every((distance) => distance < 6),
    { atBottom },
  );
  await page.evaluate(() => scrollBy(0, -480));
  await page.waitForTimeout(1500);
  const returned = await heroCount();
  check(returned >= 2, { returned, atBottom });
  await page.evaluate(() => {
    const grid = document.querySelector(".h-logos");
    scrollBy(0, grid.getBoundingClientRect().top - 110);
  });
  await page.waitForTimeout(1000);
  const traces = await page.evaluate(async () => {
    const points = [];
    const cta = document.querySelector("#waitlist button[type=submit]");
    const layer = document.querySelector(".ac-layer");
    const input = document.querySelector('#waitlist input[type="email"]');
    const start = performance.now();
    let last = start;
    while (performance.now() - start < 10000) {
      const now = await new Promise(requestAnimationFrame);
      if (cta.getBoundingClientRect().bottom > innerHeight - 95)
        scrollBy(0, Math.max(1, Math.round(Math.min(50, now - last) * 0.38)));
      last = now;
      const field = input.getBoundingClientRect();
      points.push({
        phase: layer.dataset.invitePhase,
        y: scrollY,
        now,
        same: window.crew.every((el, i) => el === layer.children[i]),
        covers: window.crew.some((el) => {
          const r = el.getBoundingClientRect();
          return (
            el.hasAttribute("data-invite-actor") &&
            !el.hasAttribute("data-away") &&
            r.x > field.left &&
            r.x < field.right &&
            r.y > field.top &&
            r.y < field.bottom
          );
        }),
      });
      if (layer.hasAttribute("data-invite-quiet")) break;
    }
    return {
      phases: [...new Set(points.map((p) => p.phase).filter(Boolean))],
      same: points.every((p) => p.same),
      covers: points.filter((p) => p.covers).length,
    };
  });
  check(
    traces.same &&
      traces.phases.join() === "approach,settled,cleared" &&
      !traces.covers,
    traces,
  );
  await page.locator("#invite-email").focus();
  await page.setViewportSize({ width: 390, height: 510 });
  await page.waitForTimeout(400);
  check(
    await page
      .locator(".ac-layer")
      .evaluate((el) => getComputedStyle(el).visibility === "hidden"),
    "Focus with a shortened viewport",
  );
  await page.close();
}

async function shader(browser) {
  const page = await pageFor(browser, 1440, 900);
  const live = page.locator(".h-hero canvas[data-drawn]");
  await live.waitFor({ timeout: 6500 }).catch(() => {});
  if (await live.count()) {
    await page.mouse.move(120, 100);
    await page.mouse.click(120, 100);
    await page.waitForTimeout(350);
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    await page.waitForSelector("footer canvas[data-drawn]");
    await page.waitForTimeout(450);
    await page.mouse.move(1290, 470);
    await page.mouse.click(1290, 470);
    await page.waitForTimeout(430);
    const samples = await page.evaluate(() => ({ draws, ripples, trails }));
    check(
      samples.ripples.hero &&
        samples.ripples.footer &&
        samples.trails.hero &&
        samples.trails.footer,
      samples,
    );
    await page.getByRole("button", { name: "Pause motion" }).last().click();
    await page.waitForTimeout(300);
    const start = await page.evaluate(() => draws.footer);
    await page.mouse.move(1020, 470);
    await page.waitForTimeout(400);
    const end = await page.evaluate(() => draws.footer);
    check(start === end, { pausedDraws: end - start });
  } else {
    check(
      !(await page.evaluate(
        () => !!document.createElement("canvas").getContext("webgl2"),
      )),
      "Static fallback without WebGL2",
    );
  }
  await page.close();
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch(
    engine === chromium
      ? {
          channel: "chrome",
          args: ["--enable-unsafe-swiftshader"],
        }
      : {},
  );
  try {
    console.log(engine.name(), browser.version());
    if (!process.env.SHADER_ONLY) await mobile(browser);
    await shader(browser);
    const page = await pageFor(browser, 390, 844, "reduce");
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(400);
    check(
      (await page.locator(".ac:visible, .dither-band canvas").count()) === 0,
      "Reduce Motion",
    );
    await page.close();
  } finally {
    await browser.close();
  }
}
assert.deepEqual(failures, []);
