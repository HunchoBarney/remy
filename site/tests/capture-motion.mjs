import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const [origin, out, library = "playwright"] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)(library);
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--enable-unsafe-swiftshader"],
});
mkdirSync(out, { recursive: true });
try {
  for (const width of [1440, 390]) {
    const phone = width === 390;
    const page = await browser.newPage({
      viewport: { width, height: phone ? 844 : 900 },
      isMobile: phone,
      hasTouch: phone,
      reducedMotion: "no-preference",
    });
    await page.route("**/*", (route) =>
      route.request().method() === "GET" &&
      new URL(route.request().url()).origin === origin
        ? route.continue()
        : route.abort(),
    );
    await page.addInitScript(() => {
      let seed = 43;
      Math.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    });
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.waitForSelector(".ac", { state: "attached" });
    const session = await page.context().newCDPSession(page);
    await session.send("Performance.enable");
    const perf = async () => {
      const { metrics } = await session.send("Performance.getMetrics");
      return Object.fromEntries(metrics.map((m) => [m.name, m.value]));
    };
    const perfRows = {};
    const measure = async (area) => {
      const a = await perf();
      await page.waitForTimeout(1000);
      const b = await perf();
      perfRows[area] = Object.fromEntries(
        [
          "TaskDuration",
          "ScriptDuration",
          "LayoutDuration",
          "RecalcStyleDuration",
        ].map((k) => [
          k,
          Math.round((1000 * (b[k] - a[k])) / (b.Timestamp - a.Timestamp)),
        ]),
      );
    };
    const record = async (name, act) => {
      const dir = join(out, name);
      mkdirSync(dir, { recursive: true });
      const frames = [];
      const onFrame = ({ data, metadata, sessionId }) => {
        session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
        frames.push([metadata.timestamp, data]);
      };
      session.on("Page.screencastFrame", onFrame);
      await session.send("Page.startScreencast", {
        format: "jpeg",
        quality: 89,
        maxWidth: width,
        maxHeight: phone ? 844 : 900,
      });
      await page.waitForTimeout(220);
      await act();
      await page.waitForTimeout(320);
      await session.send("Page.stopScreencast");
      session.off("Page.screencastFrame", onFrame);
      if (frames.length < 3) throw new Error("No frames: " + name);
      const script = frames
        .map(([t, b], i) => {
          writeFileSync(join(dir, `${i}.jpg`), Buffer.from(b, "base64"));
          return `file '${i}.jpg'\nduration ${Math.min(2, (frames[i + 1]?.[0] ?? t + 0.4) - t)}\n`;
        })
        .join("");
      writeFileSync(
        join(dir, "frames.txt"),
        script + `file '${frames.length - 1}.jpg'\n`,
      );
      const encoded = spawnSync("ffmpeg", [
        "-loglevel",
        "error",
        "-y",
        "-f",
        "concat",
        "-i",
        join(dir, "frames.txt"),
        "-vf",
        "fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-vcodec",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "19",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        join(out, name + ".mp4"),
      ]);
      if (encoded.status !== 0) throw new Error(String(encoded.stderr));
      console.log(
        name,
        frames.length,
        (frames.at(-1)[0] - frames[0][0]).toFixed(2),
      );
    };
    await page.waitForSelector(".h-hero canvas[data-drawn]");
    await measure("hero");
    if (phone) {
      await page.evaluate(() =>
        scrollBy(
          0,
          document.querySelector(".h-logos").getBoundingClientRect().top - 110,
        ),
      );
      await page.waitForTimeout(1300);
      await measure("apps");
      await record("phone", async () => {
        await page.evaluate(async () => {
          async function move(dest, duration) {
            const from = scrollY;
            const start = performance.now();
            for (;;) {
              const p = Math.min(
                1,
                ((await new Promise(requestAnimationFrame)) - start) / duration,
              );
              scrollTo(
                0,
                from + (dest - from) * (0.5 - 0.5 * Math.cos(Math.PI * p)),
              );
              if (p === 1) return;
            }
          }
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const gridEnd =
            document.querySelector(".h-logos").getBoundingClientRect().bottom +
            scrollY -
            innerHeight +
            105;
          const buttonEnd =
            document
              .querySelector("#waitlist button[type=submit]")
              .getBoundingClientRect().bottom +
            scrollY -
            innerHeight +
            96;
          await move(gridEnd, 1250);
          await wait(850);
          await move(gridEnd - 470, 720);
          await wait(1150);
          await move(gridEnd, 1150);
          await wait(950);
          await move(buttonEnd, 1240);
          await wait(2350);
        });
      });
    }
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    await page.waitForSelector("footer canvas[data-drawn]");
    await page.waitForTimeout(750);
    await measure("footer");
    if (!phone) {
      await record("footer", async () => {
        for (const [x, y] of [
          [1220, 420],
          [1120, 590],
          [830, 610],
          [450, 530],
          [160, 510],
          [700, 615],
          [1230, 530],
        ]) {
          await page.mouse.move(x, y, { steps: 25 });
          if (x === 1120 || x === 160) await page.mouse.click(x, y);
        }
        await page.waitForTimeout(850);
      });
    }
    await page.screenshot({ path: join(out, `${width}-footer.png`) });
    await page.getByRole("button", { name: "Pause motion" }).last().click();
    await page.waitForTimeout(550);
    await measure("paused");
    writeFileSync(join(out, `${width}-perf.json`), JSON.stringify(perfRows));
    console.log(width, perfRows);
    await page.close();
  }
} finally {
  await browser.close();
}
