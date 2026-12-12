import assert from "node:assert/strict";
import { createRequire } from "node:module";

const [origin, library = "playwright", output] = process.argv.slice(2);
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const { chromium, webkit } = createRequire(import.meta.url)(library);
const beta = "b".repeat(43);
const launch = "r".repeat(43);
const fakeEmail = "invite@example.invalid";

async function verify(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: width <= 390 ? 844 : 900 },
    hasTouch: width <= 390,
    isMobile: width <= 390,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(8000);
  const calls = [];
  const errors = [];
  let reply;
  page.on("pageerror", () => errors.push("page error"));
  await page.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (
      url.origin !== origin ||
      url.href.includes(fakeEmail) ||
      url.href.includes(beta)
    ) {
      errors.push("unexpected destination");
      return route.abort();
    }
    if (request.method() === "GET" && !url.pathname.startsWith("/api/"))
      return route.continue();
    if (request.method() !== "POST" || !reply) {
      errors.push("unexpected request");
      return route.abort();
    }
    calls.push([url.pathname, request.postDataJSON()]);
    return route.fulfill(reply);
  });
  await page.addInitScript(() => {
    window.turnstile = {
      render(_el, options) {
        window.challengeAction = options.action;
        window.approve = () => options.callback("fixture");
        options["error-callback"]();
        return "fixture";
      },
      reset() {},
      remove() {},
    };
  });
  await page.goto(`${origin}/?utm_campaign=ignored#waitlist`);
  await page.waitForFunction(
    () =>
      !document.querySelector("footer")?.textContent.includes("Pause motion"),
  );
  const form = page.getByRole("form", { name: "Request a beta invite" });
  const email = form.getByRole("textbox", { name: "Email address" });
  const send = form.getByRole("button", { name: "Request an invite" });
  assert.equal(await form.getByRole("textbox").count(), 1);
  assert.equal(await form.locator("fieldset").count(), 0);
  const consent = form.locator("#invite-consent");
  assert.match(await consent.innerText(), /only for this beta invite request/);
  assert.equal(await consent.locator('a[href="/privacy"]').count(), 1);
  assert.equal(await email.getAttribute("aria-describedby"), "invite-consent");
  assert.equal(await page.evaluate(() => window.challengeAction), undefined);
  for (const invalid of ["invalid", "invite@example"]) {
    await email.fill(invalid);
    await send.click();
    assert.equal(
      await form.getByRole("alert").innerText(),
      "Enter a valid email address.",
    );
  }
  assert.equal(await page.evaluate(() => window.challengeAction), "waitlist");
  await email.fill(fakeEmail);
  await send.click();
  await form.getByText(/Complete the human check/).waitFor();
  assert.equal(calls.length, 0);
  for (const status of [429, 503, 200]) {
    reply = { status, json: { ok: status === 200 } };
    await page.evaluate(() => window.approve());
    await send.click();
    await form.getByRole("alert").waitFor();
    assert.equal(await email.inputValue(), fakeEmail);
    assert.equal(await send.isEnabled(), true);
  }
  reply = { status: 200, json: { ok: true, leaveToken: beta } };
  await page.evaluate(() => window.approve());
  await send.click();
  await page.getByText("Beta invite requested.").waitFor();
  assert.equal(calls.length, 4);
  for (const [path, payload] of calls) {
    assert.equal(path, "/api/waitlist");
    assert.deepEqual(payload, {
      email: fakeEmail,
      remy_hp: "",
      source: "home",
      turnstileToken: "fixture",
    });
  }
  const link = page.getByLabel("Your private leave link");
  assert.ok((await link.inputValue()) === `${origin}/leave#beta.${beta}`);
  const copy = page.getByRole("button", { name: "Copy", exact: true });
  assert.ok(
    await copy.evaluate((button) => {
      const bounds = button.getBoundingClientRect();
      return bounds.right <= button.parentElement.getBoundingClientRect().right;
    }),
    `Copy must fit inside the private link row at ${width}px`,
  );
  assert.equal(await page.locator("#waitlist input[type=email]").count(), 0);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth),
    width,
  );
  if (output) {
    await page.locator("#waitlist").screenshot({
      path: `${output}/invite-success-${width}.png`,
      mask: [link],
    });
  }
  await page.goto(`${origin}/leave#beta.${beta}`);
  const withdraw = page.getByRole("button", { name: "Withdraw request" });
  await withdraw.waitFor();
  assert.equal(calls.length, 4);
  reply = { status: 503, json: { ok: false } };
  await withdraw.click();
  await page.locator("main [role=alert]").waitFor();
  assert.ok(page.url().endsWith(`#beta.${beta}`));
  reply = { status: 200, json: { ok: true } };
  await withdraw.click();
  await page.getByText(/No beta invite request remains/).waitFor();
  assert.equal(page.url(), `${origin}/leave`);
  for (const [path, payload] of calls.slice(4)) {
    assert.equal(path, "/api/beta-leave");
    assert.ok(payload.leaveToken === beta && Object.keys(payload).length === 1);
  }
  await page.goto(`${origin}/leave#${launch}`);
  reply = { status: 200, json: { ok: true, removed: true } };
  await page.getByRole("button", { name: "Leave the waitlist" }).click();
  await page.getByText(/You’ve left the list/).waitFor();
  assert.equal(calls.length, 7);
  assert.equal(calls.at(-1)[0], "/api/reservations/leave");
  assert.ok(calls.at(-1)[1].reserveToken === launch);
  assert.deepEqual(errors, []);
  await page.close();
  console.log(
    browser.browserType().name(),
    width,
    "PASS: beta submit and isolated leave, legacy leave",
  );
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch(
    engine === chromium ? { channel: "chrome" } : {},
  );
  try {
    for (const width of [320, 390, 1440]) await verify(browser, width);
  } finally {
    await browser.close();
  }
}
