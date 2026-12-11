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
let seq = 0, submitAttempts = 0, neighborChanged = false, pending = false, nameEdits = 0, lastName = "";
let stopped = false;
const focused = () => document.visibilityState === "visible" && document.hasFocus();
function values() {
  return Object.fromEntries(fields.map((key) => [key, form.elements.namedItem(key).value]));
}
function note(state) {
  if (state.name !== lastName) { ++nameEdits; lastName = state.name; }
  neighborChanged ||= state.email !== ${JSON.stringify(fixtureBefore.email)} || state.city !== ${JSON.stringify(fixtureBefore.city)};
}
const post = (path, body) => fetch(path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
async function report() {
  if (pending || stopped || !focused()) return;
  pending = true;
  try {
    const reply = await post("focus", { tab });
    if (!reply.ok) throw new Error("focus receipt rejected");
    const { probe, token } = await reply.json();
    if (probe && focused()) await post("focus-proof", { tab, probe });
    if (token && focused()) {
      const state = values();
      note(state);
      const receipt = await post("read", { tab, token, seq: ++seq, fields: state, nameEdits, neighborChanged, submitAttempts, focused: true });
      if (!receipt.ok && receipt.status !== 409) throw new Error("field receipt rejected");
    }
  } catch {
    stopped = true;
    clearInterval(heartbeat);
  } finally {
    pending = false;
  }
}
function changed() {
  note(values());
}
function blocked(event) {
  if (event) event.preventDefault();
  ++submitAttempts;
}
form.addEventListener("input", changed, true);
form.addEventListener("change", changed, true);
form.addEventListener("submit", blocked);
form.submit = blocked;
const heartbeat = setInterval(report, 125);
void report();
</script>`;
}
