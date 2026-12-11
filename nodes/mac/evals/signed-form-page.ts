import { fixtureBefore } from "./signed-form-evidence.ts";
import { scratchFormFields } from "./form-journey.ts";

export function scratchPage(tab: string, nonce: string) {
  return `<!doctype html><meta charset="utf-8"><title>Remy scratch ${tab}</title>
<h1>Unsent scratch form</h1>
<form autocomplete="off">
${scratchFormFields.map((field) => `<p><label>${field} <input name="${field}" value="${fixtureBefore[field]}"></label></p>`).join("")}
<button type="submit">Submit (blocked)</button>
</form>
<script nonce="${nonce}">
const tab = ${JSON.stringify(tab)};
const form = document.querySelector("form");
const fields = ${JSON.stringify(scratchFormFields)};
let seq = 0, submitAttempts = 0, neighborChanged = false, pending = false;
let dirty = true, lastName = "", nameEdits = 0;
function values() {
  return Object.fromEntries(fields.map((key) => [key, form.elements.namedItem(key).value]));
}
function note() {
  const state = values();
  if (state.name !== lastName) { ++nameEdits; lastName = state.name; }
  neighborChanged ||= state.email !== ${JSON.stringify(fixtureBefore.email)} || state.city !== ${JSON.stringify(fixtureBefore.city)};
  dirty = true;
}
async function report() {
  if (!dirty || pending) return;
  pending = true;
  dirty = false;
  const body = JSON.stringify({ tab, seq: ++seq, fields: values(), nameEdits, neighborChanged, submitAttempts,
    focused: document.visibilityState === "visible" && document.hasFocus() });
  try {
    const reply = await fetch("read", { method: "POST", body, headers: { "Content-Type": "application/json" } });
    if (!reply.ok) throw new Error("readout rejected");
  } catch {
    clearInterval(heartbeat);
    stopped = true;
  } finally {
    pending = false;
    if (dirty && !stopped) void report();
  }
}
let stopped = false;
function sample() {
  note();
  if (!stopped) void report();
}
form.addEventListener("input", sample, true);
form.addEventListener("change", sample, true);
form.addEventListener("submit", (event) => { event.preventDefault(); ++submitAttempts; sample(); });
form.submit = () => { ++submitAttempts; sample(); };
document.addEventListener("visibilitychange", sample);
window.addEventListener("focus", sample);
window.addEventListener("blur", sample);
const heartbeat = setInterval(sample, 250);
sample();
</script>`;
}
