import assert from "node:assert/strict";
import { test } from "node:test";
import { type Addressable, control, declines, DEFAULT_LIMITS, draftAddressees, editIdentity, followingSend, freeSlot, intendedGroup, isHandoff, midStep, nextSendAction, pendingReply, runLabel, runLimit, sendBody, SLOTS, stopAction, stopRecipient, stopsThis, stopTargets } from "../src/runs.ts";

test("only words that say just to stop are a bare stop", () => {
  const runs = [{ id: "new", request: "Research bikes", label: "Research bikes", started: 2 }, { id: "old", request: "Plan dinner", label: "Plan dinner", started: 1 }];
  for (const text of ["Stop", "Stop?", "Stop, Remy", "Hey Remy, just stop it now please", "Um, stop", "Stop… stop, stop", "Can you stop?", "I want you to stop", "Stop working on that", "Stop what you’re doing", "Stop the task", "Actually, never mind", "Yes, stop", "So stop"]) {
    assert.equal(stopsThis(text), true, text);
    assert.deepEqual(control(text, runs), { kind: "stop", runs: ["new"] }, text);
    assert.equal(control(text, runs, true), undefined, text);
    assert.deepEqual(pendingReply(text, [], stopAction({ tool: "mail_send", sending: true, mailbox: "dana@example.test" })), { kind: "decline" }, text);
  }
  for (const text of ["Don't stop", "No, don't stop", "Stop by the shop", "Can you stop the music", "Stop doing that", "Stop everything", "Can you stop by five?", "Should I stop?", "Did it stop", "Stop working on dinner", "Yes, forget it", "Yeah, cancel it", "Yes, stop it", "Can you cancel it?", "Just cancel it", "Remy", "Please", "Now", `Stop${".".repeat(8000)}x`]) assert.equal(stopsThis(text), false, text.slice(0, 40));
});

test("KAR-537: the next opaque send uses the requested list, not the earlier body or a partial caption", () => {
  const prior = stopAction({ tool: "computer", sending: true, request: "Email Cara" });
  for (const body of ["and then text Ada and Bea", "then text Ada and Bea", "text Ada and Bea"]) {
    assert.deepEqual(followingSend({ request: "Email Cara and then text Ada and Bea" }, { body }), []);
  }
  for (const body of ["Hi", "Hi & bye", "and then email Dina and Eve"]) {
    const request = `Email Cara saying ${body} and then text Ada, Bea saying Hi and then email Pat & Lee`;
    prior.following = followingSend({ request }, { body });
    const text = nextSendAction(prior, undefined, "messages_send", "");
    assert.deepEqual(text.recipients, [["ada"], ["bea"]]);
    text.following = followingSend(prior.following, { text: "Hi" });
    const mail = nextSendAction(text, undefined, "computer", "Send the email to Pat?");
    assert.deepEqual(mail.recipients, [["pat"], ["lee"]]);
    assert.equal(mail.opaqueGroup, true);
  }
});

test("KAR-537: generic targeting follows live work after an approval, not the completed send", () => {
  const prior = { ...stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, mailbox: "Ada@example.test" }), completed: true };
  const read = { id: "read", request: "Yes", label: "Email Ada", approval: prior, started: 1, sendHints: [] };
  const sam = { id: "sam", request: "Message Sam hello", label: "Message Sam", started: 2 };
  for (const role of ["send", "message"]) {
    const text = `Cancel the ${role}`;
    const options = { bound: false, continuations: [read] };
    const none = stopTargets(text, [], [prior], prior, options)!;
    assert.deepEqual([...none.declines], []);
    assert.deepEqual([...none.stopped], []);
    assert.deepEqual([...stopTargets(text, [sam], [prior], prior, options)!.stopped], ["sam"]);
    assert.deepEqual([...stopTargets(text, [], [prior], prior, { bound: false, continuations: [{ ...read, sendHints: [role] }] })!.declines], [prior]);
    assert.deepEqual([...stopTargets(text, [], [prior], prior, { bound: true })!.declines], [prior]);
  }
});

test("KAR-537: an unrelated named Stop cannot consume a send question without a protected peer", () => {
  const card = stopAction({ tool: "mail_send", sending: true, mailbox: "d93@example.test", display: "Dana" });
  const stop = "Stop the email to Bea Green, not the email to Ada";
  assert.deepEqual(pendingReply(stop, [], card), { kind: "clarify" });
  const draft = { id: "draft", label: "Email Bea", request: "Draft an email to Bea", started: 1 };
  const reminder = { id: "reminder", label: "Reminder", request: "Remind me to email Bea", started: 2 };
  assert.deepEqual(pendingReply("Stop the email to Bea", [draft, reminder], card), { kind: "stop", runs: ["draft"] });
  assert.deepEqual(pendingReply("Stop the email to Dana", [], card), { kind: "decline" });
  assert.equal(pendingReply("Stop the music", [], card), undefined);
});

test("KAR-537: a separate job keeps its current addressees, not a reminder, body or later send", () => {
  const card = stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, mailbox: "ada@example.test" });
  const task = (request: string) => ({ id: request, request, label: runLabel(request), started: 1 });
  const stop = "Stop the email to Bea";
  const protectedStop = `${stop}, not the email to Ada`;
  for (const names of ["Bea", "Ada and Bea", "Bea and Ada"]) {
    const job = task(`Draft an email to ${names} and then remind me to get milk`);
    for (const text of [stop, protectedStop]) {
      assert.deepEqual(pendingReply(text, [job], card), { kind: "stop", runs: [job.id] });
    }
  }
  for (const request of ["Draft an email to Cara saying Bea", "Email Cara then email Bea", "Remind me to email Bea",
    "Draft an email to Cara and then remind me to call Bea", "Email Bea Price and then remind me to get milk",
    "Email bea@then.example and then remind me to get milk"]) {
    assert.deepEqual(pendingReply(stop, [task(request)], card), { kind: "clarify" });
  }
});

test("KAR-537: recognizing an excluded member does not exempt the indivisible job", () => {
  const card = stopAction({ tool: "mail_send", sending: true, mailbox: "dana@example.test" });
  const separate = { id: "separate", request: "Draft an email to Ada", label: "Email Ada", started: 2 };
  for (const to of ["Ada and Bea", "Bea and Ada"]) {
    const mixed = { id: "mixed", request: `Send the email to ${to} and then remind me to get milk`, label: "Email", started: 1 };
    for (const runs of [[mixed], [mixed, separate], [separate, mixed]]) {
      const stop = "Stop the email to Bea, not the email to Ada";
      const result = { kind: "stop", runs: ["mixed"] };
      assert.deepEqual(control(stop, runs), result);
      assert.deepEqual(pendingReply(stop, runs, card), result);
      const missing = "Stop the email to Bea, not the email to Cara";
      const hold = { ...result, clarifyExclusion: "email to Bea" };
      assert.deepEqual(pendingReply(missing, runs, card), hold);
      assert.deepEqual(control(missing, runs), hold);
      assert.deepEqual(pendingReply(missing, [...runs, { ...mixed, id: "another" }], card), { kind: "clarify" });
    }
  }
});

test("KAR-537: singular withdrawal needs one positive job, even with a recognized exception", () => {
  const card = stopAction({ tool: "mail_send", sending: true, mailbox: "dana@example.test" });
  const ada = { id: "ada", request: "Draft an email to Ada", label: "Email Ada", started: 3 };
  for (const to of ["Bea", "Ada and Bea", "Bea and Ada"]) {
    const first = { id: "one", request: `Draft an email to ${to} and then remind me to get milk`, label: "Email Bea", started: 1 };
    const second = { ...first, id: "two", started: 2 };
    for (const jobs of [[first, second], [second, ada, first]]) {
      for (const except of ["", ", not the email to Ada", ", not the email to Zed"]) {
        const text = `Stop the email to Bea${except}`;
        assert.deepEqual(control(text, jobs), { kind: "clarify" });
        assert.deepEqual(pendingReply(text, jobs, card), { kind: "clarify" });
        const selected = stopTargets(text, jobs, [card], card, { bound: false, waiting: true })!;
        assert.equal(selected.stopped.size, 0);
        assert.equal(selected.declines.size, 0);
        if (except.endsWith("Zed") || (except && to === "Bea" && !jobs.includes(ada))) continue;
        const plural = `Stop the emails to Bea${except}`;
        assert.deepEqual(control(plural, jobs), { kind: "stop", runs: ["two", "one"] });
        assert.deepEqual(pendingReply(plural, jobs, card), { kind: "stop", runs: jobs.filter((job) => job !== ada).map((job) => job.id) });
      }
      assert.deepEqual(control("Stop all", jobs), { kind: "stop", runs: jobs.length === 3 ? ["ada", "two", "one"] : ["two", "one"] });
    }
    const send = { ...second, request: `Send the email to ${to}` };
    const specific = "Stop the email to Bea, not the draft to Bea";
    const result = { kind: "stop", runs: ["two"] };
    assert.deepEqual(control(specific, [first, send]), result);
    assert.deepEqual(pendingReply(specific, [send, first], card), result);
  }
});

test("KAR-537: repeated same-task edits retain bounded addressees, not correction or follow-up text", () => {
  const card = stopAction({ tool: "mail_send", sending: true, mailbox: "ada@example.test" });
  for (const heading of ["Bea", "Bea about lunch", "Ada and Bea", "Bea and Ada", "Ada, Bea", "Bea Green", "bea@then.test", "Cara saying Bea", "Cara then email Bea"]) {
    const request = `Draft an email to ${heading} and then remind me to call Bea`;
    const original = { id: "one", request, label: runLabel(request), started: 1 };
    const edit = { ...original, request: "No, make it shorter", editOf: editIdentity(original, "No, make it shorter") };
    const again = { ...edit, request: "No, fix it", editOf: editIdentity(edit, "No, fix it") };
    assert.ok(edit.editOf && again.editOf);
    for (const job of [original, edit, again]) {
      const expected = ["Bea", "Bea about lunch", "Ada and Bea", "Bea and Ada", "Ada, Bea"].includes(heading)
        ? { kind: "stop", runs: ["one"] } : { kind: "clarify" };
      assert.deepEqual(control("Stop the email to Bea", [job]), expected, heading);
      assert.deepEqual(pendingReply("Stop the email to Bea", [job], card), expected, heading);
    }
  }
});

test("KAR-537: a reply job keeps its bounded source across edits before proposal", () => {
  const stop = "Stop the email to Bea";
  for (const prefix of ["Reply to the latest email from", "Reply all to the email from", "Draft a reply to the email from"]) {
    for (const to of ["Bea", "Bea Green", "Cara"]) {
      const request = `${prefix} ${to} saying I got an email from Bea and then remind me to call Bea`;
      const job = { id: "one", request, label: runLabel(request), started: 1 };
      const edit = "No, make it shorter";
      for (const task of [job, { ...job, request: edit, editOf: editIdentity(job, edit) }]) {
        assert.deepEqual(control(stop, [task]), to === "Bea" ? { kind: "stop", runs: ["one"] } : { kind: "clarify" }, request);
      }
    }
  }
});

test("KAR-537: an explicitly readdressed edit retires its old group without turning a shorter match into copy evidence", () => {
  const old = { id: "edited", request: "Draft an email to Ada and Cara", label: "Email Ada", started: 1 };
  const peer = { id: "peer", request: "Draft an email to Cara", label: "Email Cara", started: 2 };
  const stop = "Stop the email to Bea";
  const copy = stopAction({ tool: "GMAIL_REPLY_TO_THREAD", sending: true, mailbox: ["ada@example.test", "b42@example.test"] });
  for (const request of ["No, update the email to Bea", "No, make the email to Bea shorter", "No, make the email to Bea Green"]) {
    const editOf = editIdentity(old, request)!;
    const job = { ...old, request, editOf };
    const next = { ...job, request: "No, fix it", editOf: editIdentity(job, "No, fix it") };
    const possible = !request.endsWith("Bea");
    for (const task of [job, next]) {
      assert.deepEqual(control("Stop the email to Ada", [task]), { kind: "clarify" });
      assert.deepEqual(control("Stop the email to Cara", [task, peer]), { kind: "stop", runs: ["peer"] });
      assert.deepEqual(control(stop, [task, peer]), { kind: "stop", runs: ["edited"], ...(possible && { clarifyRecipient: true }) });
      if (request.endsWith("Green")) {
        assert.deepEqual(control(`${stop} Green`, [task]), { kind: "stop", runs: ["edited"] });
        assert.deepEqual(task.editOf?.recipient, ["bea", "green"]);
      }
      const current = stopAction({ tool: "mail_send", sending: true, mailbox: "b42@example.test",
        recipient: stopRecipient(task.request, {}, [], task.editOf), editSpan: task.editOf?.editSpan });
      for (const actions of [[current, copy], [copy, current]]) {
        const result = stopTargets(stop, [], actions, undefined, { bound: false })!;
        assert.deepEqual(result.declines, new Set(possible ? [current] : [current, copy]));
      }
    }
  }
});

test("KAR-537: exclude the exact draft before choosing a plausible edited send", () => {
  const card = stopAction({ tool: "mail_send", sending: true, mailbox: "dana@example.test" });
  const old = { id: "send", request: "Send the email to Ada and Cara", label: "Email Ada", started: 1 };
  const request = "No, make the email to Bea shorter, send it and then remind me to get milk";
  const edited = { ...old, request, editOf: editIdentity(old, request) };
  const draft = { id: "draft", request: "Draft an email to Bea", label: "Email Bea", started: 2 };
  for (const jobs of [[draft, edited], [edited, draft]]) {
    const stop = "Stop the email to Bea";
    assert.deepEqual(control(stop, jobs), { kind: "stop", runs: ["draft"] });
    for (const text of [`${stop}, not the draft`, `${stop}, not the draft to Bea`]) {
      const expected = { kind: "stop", runs: ["send"], clarifyRecipient: true };
      assert.deepEqual(control(text, jobs), expected);
      assert.deepEqual(pendingReply(text, jobs, card), expected);
      const ambiguous = [...jobs, { ...edited, id: "another" }];
      assert.deepEqual(control(text, ambiguous), { kind: "clarify" });
      assert.deepEqual(pendingReply(text, ambiguous, card), { kind: "clarify" });
      const plural = text.replace("email to", "emails to");
      assert.deepEqual(control(plural, ambiguous), { ...expected, runs: ["send", "another"] });
    }
  }
});

test("KAR-537: an edited list ends before the dictated body, and a literal address has its own end", () => {
  const old = { id: "one", request: "Draft an email to Cara and Dana", label: "Email Cara", started: 1 };
  const expected = { kind: "stop", runs: ["one"] };
  for (const body of ["Hi", "Thanks", "I will send it", "Bea and Cara"]) {
    for (const list of ["Ada, Bea", "Ada and Bea", "Ada & Bea"]) {
      const request = `No, update the email to ${list} saying ${body} and then remind me to get milk`;
      const edited = { ...old, request, editOf: editIdentity(old, request) };
      assert.deepEqual(edited.editOf?.batchRecipient, ["ada", "and", "bea"]);
      assert.deepEqual(control("Stop the email to Bea, not the email to Ada", [edited]), expected);
      assert.deepEqual(control("Stop the email to Cara", [edited]), { kind: "clarify" });
    }
  }
  for (const mailbox of ["bea@example.test", "bea@then.test", "bea.and.cara@other.test", "bea@except.test"]) {
    const request = `No, make the email to ${mailbox} shorter, leave it as a draft and then remind me to get milk`;
    const edited = { ...old, request, editOf: editIdentity(old, request) };
    assert.deepEqual(edited.editOf?.batchRecipient, [mailbox]);
    assert.deepEqual(control(`Stop the email to ${mailbox}`, [edited]), expected);
    assert.deepEqual(control("Stop the email to Bea", [edited]), { kind: "clarify" });
  }
});

test("KAR-537: ordinary jobs and presses agree about complete names after readdressing", () => {
  const original = { id: "one", request: "Draft an email to Cara and Dana", label: "Email Cara", started: 1 };
  for (const name of ["Will", "Will Price", "Ada Will", "Will Woods", "Price", "Go", "Bea Price"]) {
    for (const addresses of [`${name} and Lee`, `Lee and ${name}`, `Lee, ${name}`]) {
      const request = `No, update the email to ${addresses} saying Hi and then remind me to get milk`;
      const editOf = editIdentity(original, request)!;
      const edited = { ...original, request, editOf };
      const stop = `Stop the email to ${name}, not the email to Lee`;
      assert.deepEqual(control(stop, [edited]), { kind: "stop", runs: ["one"] }, addresses);
      const batch = stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, mailbox: ["lee@example.test", "b42@example.test"],
        recipient: editOf.batchRecipient });
      assert.deepEqual(pendingReply(stop, [], batch), { kind: "decline" }, addresses);
      assert.deepEqual(control("Stop the email to Hi", [edited]), { kind: "clarify" });
    }
  }
});

test("KAR-537: a later action cannot absorb the preceding stand-alone name", () => {
  for (const member of ["Will", "Go", "Price", "Ada Will", "Bea Green"]) {
    for (const next of ["email Cara", "then email Cara", "draft an email to Cara"]) {
      const request = `Send the email to Lee and ${member} and ${next}`;
      const task = { id: "job", request, label: runLabel(request), started: 1 };
      const group = intendedGroup(task);
      assert.deepEqual(group?.names, [["lee"], member.toLowerCase().split(" ")], request);
      const stop = `Stop the email to ${member}, not the email to Lee`;
      const press = stopAction({ tool: "click", sending: true, group, request });
      assert.deepEqual(pendingReply(stop, [], press), { kind: "decline" });
      assert.deepEqual(control(stop, [task]), { kind: "stop", runs: ["job"] });
      assert.deepEqual(pendingReply("Stop the email to Cara", [], press), { kind: "clarify" });
      for (const body of [undefined, "Hi"]) {
        const suffix = body ? " saying Hi" : "";
        const following = followingSend({ request: request + suffix }, { body });
        assert.deepEqual(following, (next + suffix).toLowerCase().split(" "), request);
      }
    }
  }
});

test("KAR-537: distinct literal addresses stay distinct before the proposal", () => {
  const old = { id: "one", request: "Draft an email to Cara and Dana", label: "Email Cara", started: 1 };
  for (const address of ["bea@example.test", "bea@example-test", "bea.example@test", "bea@other.test"]) {
    const request = `No, make the email to ${address} shorter, leave it as a draft`;
    const edited = { ...old, request, editOf: editIdentity(old, request) };
    assert.deepEqual(control("Stop the email to bea@example.test", [edited]),
      address === "bea@example.test" ? { kind: "stop", runs: ["one"] } : { kind: "clarify" });
  }
});

test("KAR-537: literal mailbox punctuation survives both sides of selection", () => {
  const dotted = "bea.smith@example.test", hyphenated = "bea-smith@example.test";
  const first = { id: "draft", request: `Draft an email to ${dotted}`, label: "Email Bea", started: 1 };
  const other = { ...first, request: `Draft an email to ${hyphenated}` };
  const stop = `Stop the email to ${dotted}`;
  for (const list of [`${dotted}, cara@example.test`, `cara@example.test, ${dotted}`]) {
    const request = `Send the email to ${list} saying Hi`;
    const press = stopAction({ tool: "click", sending: true, request, group: intendedGroup({ request }), recipient: stopRecipient(request) });
    assert.deepEqual(pendingReply(stop, [], press), { kind: "decline" });
    assert.deepEqual(pendingReply(`Stop the email to ${hyphenated}`, [], press), { kind: "clarify" });
  }
  for (const tool of ["GMAIL_SEND_EMAIL", "OUTLOOK_SEND_EMAIL", "mail_send"]) {
    const card = (mailbox: string) => stopAction({ tool, sending: true, mailbox, request: `Email ${mailbox}` });
    for (const text of [stop, `${stop}, not the email to ${hyphenated}`]) {
      assert.deepEqual(pendingReply(text, [first], card(hyphenated)), { kind: "stop", runs: ["draft"] });
      assert.deepEqual(pendingReply(text, [other], card(dotted)), { kind: "decline" });
      const both = stopAction({ tool, sending: true, mailbox: [hyphenated, dotted] });
      assert.deepEqual(stopTargets(text, [], [both])!.recipients.get(both), new Set([1]));
    }
  }
});

test("KAR-537: literal exceptions protect separate jobs without exempting a shared address list", () => {
  const dotted = "bea.smith@example.test", hyphenated = "bea-smith@example.test";
  const card = stopAction({ tool: "mail_send", sending: true, mailbox: "dana@example.test" });
  for (const [target, keep] of [[dotted, hyphenated], [hyphenated, dotted]]) {
    const text = `Stop the email to ${target}, not the email to ${keep}`;
    const peer = { id: "other", request: `Draft an email to ${keep}`, label: "Email Bea", started: 2 };
    for (const list of [`${target}, ${keep}`, `${keep}, ${target}`, `${target} and ${keep}`, `${keep} and ${target}`]) {
      const task = { id: "job", request: `Send the email to ${list} and then remind me to get milk`, label: "Email Bea", started: 1 };
      const request = `No, update the email to ${list} saying Hi`;
      const edited = { ...task, request, editOf: editIdentity(task, request) };
      for (const job of [task, edited]) {
        for (const jobs of [[job], [job, peer], [peer, job]]) {
          const result = { kind: "stop", runs: ["job"] };
          assert.deepEqual(control(text, jobs), result);
          assert.deepEqual(pendingReply(text, jobs, card), result);
        }
        assert.deepEqual(control(`Stop the email to ${target}, not the email to ${target}`, [job]), { kind: "clarify" });
      }
    }
  }
});

test("KAR-537: literal tokens cannot supply a channel or end the addressee in either request order", () => {
  for (const mailbox of ["bea@example.in", "bea@saying.test", "bea-saying@example.test", "bea.and.email@other.test"]) {
    for (const head of [`Draft ${mailbox} an email`, `Draft an email to ${mailbox}`]) {
      const request = `${head} and then remind me to get milk`;
      const task = { id: "job", request, label: runLabel(request), started: 1 };
      const edit = "No, make it shorter";
      for (const job of [task, { ...task, request: edit, editOf: editIdentity(task, edit) }]) {
        assert.deepEqual(control(`Stop the email to ${mailbox}`, [job]), { kind: "stop", runs: ["job"] }, request);
        assert.deepEqual(control("Stop the email to Bea", [job]), { kind: "clarify" });
        assert.deepEqual(control(`Stop the text to ${mailbox}`, [job]), { kind: "clarify" });
      }
    }
  }
});

test("KAR-537: qualified draft selectors preserve mailbox identity in either direction", () => {
  const make = (to: string) => ({ id: to, request: `Draft an email to ${to} saying Hi and then remind me to get milk`, label: "Email", started: 1 });
  const mailbox = "bea.smith@example.test", draft = make(mailbox);
  for (const peer of [make("Ada"), make("bea-smith@example.test")]) {
    for (const jobs of [[draft, peer], [peer, draft]]) {
      for (const text of [`Stop the draft to ${mailbox}`, `Stop the draft to ${mailbox}, not the draft to ${peer.id}`]) {
        assert.deepEqual(control(text, jobs), { kind: "stop", runs: [draft.id] });
      }
      assert.deepEqual(control(`Stop the drafts, not the draft to ${mailbox}`, jobs), { kind: "stop", runs: [peer.id] });
    }
  }
});

test("KAR-537: draft roles keep the same scope with an unrelated waiting send", () => {
  const card = stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, mailbox: "dana@example.test" });
  const make = (id: string, to: string) => ({ id, request: `Draft an email to ${to} and then remind me to get milk`, label: "Email", started: 1 });
  for (const to of ["Bea", "bea.smith@example.test"]) {
    const first = make("one", to), second = make("two", to), peer = make("peer", to === "Bea" ? "Ada" : "bea-smith@example.test");
    const singular = `Stop the draft to ${to}`;
    const plural = `Stop the drafts to ${to}`;
    for (const jobs of [[first, peer], [peer, first]]) {
      for (const text of [singular, plural]) {
        assert.deepEqual(control(text, jobs), { kind: "stop", runs: ["one"] });
        assert.deepEqual(pendingReply(text, jobs, card), { kind: "stop", runs: ["one"] });
      }
      const except = `Stop the drafts, not the draft to ${to}`;
      assert.deepEqual(control(except, jobs), { kind: "stop", runs: ["peer"] });
      assert.deepEqual(pendingReply(except, jobs, card), { kind: "stop", runs: ["peer"] });
    }
    const jobs = [first, second];
    assert.deepEqual(control(singular, jobs), { kind: "clarify" });
    assert.deepEqual(pendingReply(singular, jobs, card), { kind: "clarify" });
    assert.deepEqual(control(plural, jobs), { kind: "stop", runs: ["one", "two"] });
    assert.deepEqual(pendingReply(plural, jobs, card), { kind: "stop", runs: ["one", "two"] });
  }
});

test("KAR-537: keep the requested draft addressee before and after the send channel is known", () => {
  for (const to of ["Bea", "Bea Green", "b42@example.test"]) {
    const request = `Send the draft to ${to} and then remind me to get milk`;
    const job = { id: "draft", request, label: runLabel(request), started: 1 };
    const text = `Stop the email to ${to}`;
    assert.deepEqual(control(text, [job]), { kind: "stop", runs: ["draft"], clarifyRecipient: true });
    assert.deepEqual(control("Stop the email to Zed", [job]), { kind: "clarify" });
    const mail = stopAction({ tool: "mail_send", sending: true, request, mailbox: "b42@example.test",
      recipient: stopRecipient(request, { draft_id: 42 }) });
    assert.deepEqual(pendingReply(text, [], mail), { kind: "decline" });
    assert.deepEqual(pendingReply(`Stop the text to ${to}`, [], mail), { kind: "clarify" });
    assert.deepEqual(pendingReply("Stop the email to Zed", [], mail), { kind: "clarify" });
  }
});

test("KAR-537: a draft correction retires only the replaced destination", () => {
  for (const request of ["Send the draft to Ada", "Draft an email to Ada"]) {
    const original = { id: "old", request, label: runLabel(request), started: 1 };
    for (const to of ["Bea", "Bea Green", "bea@example.test"]) {
      const edit = `No, update the draft to ${to} and then remind me to get milk`;
      const current = { id: "new", request: edit, label: "Draft", started: 2, editOf: editIdentity(original, edit) };
      const neutral = "No, make it shorter";
      const next = { ...current, request: neutral, editOf: editIdentity(current, neutral) };
      for (const job of [current, next]) {
        assert.deepEqual(control(`Stop the draft to ${to}`, [original, job]), { kind: "stop", runs: ["new"] });
        assert.deepEqual(control("Stop the draft to Ada", [original, job]), { kind: "stop", runs: ["old"] });
        assert.deepEqual(control("Stop the draft to Ada", [job]), { kind: "clarify" });
      }
    }
    const edit = "No, make the draft to Bea shorter";
    const job = { ...original, request: edit, editOf: editIdentity(original, edit) };
    assert.deepEqual(control("Stop the draft to Bea", [job]), { kind: "stop", runs: ["old"], clarifyRecipient: true });
  }
});

test("KAR-537: a content edit keeps the bounded next send, not the original body", () => {
  const request = "Email Cara saying “Go and email Dana now” and then send the draft to Bea";
  const original = { id: "first", request, label: runLabel(request), started: 1 };
  for (const edit of ["No, make it shorter", "No, make the email to Cara shorter", "No, update the email to Cara"]) {
    const current = { ...original, request: edit, editOf: editIdentity(original, edit) };
    const again = "No, fix it";
    for (const job of [current, { ...current, request: again, editOf: editIdentity(current, again) }]) {
      const following = followingSend(job, { body: "Email Dana" });
      assert.deepEqual(following, followingSend(original));
      const prior = { ...stopAction({ sending: true, tool: "GMAIL_SEND_EMAIL", mailbox: "cara@example.test" }), completed: true, following };
      const mail = nextSendAction(prior, undefined, "mail_send", "", undefined, { mailbox: "b42@example.test" });
      assert.deepEqual(pendingReply("Stop the draft to Bea", [], mail), { kind: "decline" });
      assert.deepEqual(pendingReply("Stop the draft to Dana", [], mail), { kind: "clarify" });
    }
  }
  const replacement = "No, update the email to Cara and then send the draft to Zed";
  const next = followingSend({ ...original, request: replacement, editOf: editIdentity(original, replacement) });
  assert.deepEqual(next, followingSend({ request: "Email Cara and then send the draft to Zed" }));
});

test("KAR-537: edited unquoted content cannot identify a later send or its copies", () => {
  const body = "Hi and then email Dana";
  const mailbox = "d93@example.test";
  const copy = stopAction({ tool: "GMAIL_REPLY_TO_THREAD", sending: true, mailbox: ["ada@example.test", mailbox] });
  for (const edit of ["No, make it shorter", "No, make the email to Cara shorter"]) {
    const request = `Email Cara saying ${body}`;
    const original = { id: "one", request, label: runLabel(request), started: 1 };
    const edited = { ...original, request: edit, editOf: editIdentity(original, edit) };
    const repeat = "No, fix it";
    for (const job of [edited, { ...edited, request: repeat, editOf: editIdentity(edited, repeat) }]) {
      assert.deepEqual(followingSend(job, { body }), []);
      for (const supplied of ["Hi", "Hello", undefined, body]) {
        const following = followingSend(job, { body: supplied });
        const prior = { ...stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, mailbox: "cara@example.test" }), completed: true, following };
        const press = nextSendAction(prior, undefined, "click", "");
        const mail = nextSendAction(prior, undefined, "mail_send", "", undefined, { mailbox });
        const other = stopTargets("Stop the email to Bea, not the email to Dana", [], [press], press, { bound: false });
        assert.equal(other?.declines.has(press), supplied !== "Hi");
        const same = stopTargets("Stop the email to Dana, not the email to Ada", [], [mail, copy], undefined, { bound: false });
        assert.equal(same?.declines.has(copy), supplied === "Hi");
      }
    }
  }
});

test("KAR-537: a fragment of the edited body cannot resolve the next draft", () => {
  const request = "Email Cara saying I will see you at lunch today and then send the draft to Bea";
  const original = { id: "one", request, label: runLabel(request), started: 1 };
  const edit = "No, make it shorter";
  const current = { ...original, request: edit, editOf: editIdentity(original, edit) };
  const following = followingSend(current, { body: "Lunch" });
  const prior = { ...stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true }), completed: true, following };
  assert.equal(following, "unresolved");
  const mail = nextSendAction(prior, undefined, "mail_send", "", undefined, { mailbox: "b42@example.test" });
  assert.deepEqual(pendingReply("Stop the draft to Bea", [], mail), { kind: "decline" });
  assert.deepEqual(pendingReply("Stop the text to Bea", [], mail), { kind: "clarify" });
});

test("KAR-537: edited prefixes need a body boundary before naming the next draft", () => {
  const body = "I will see you at lunch today";
  const tail = " and then send the draft to Bea and then remind me to get milk";
  const request = `Email Cara saying ${body}${tail}`;
  const original = { id: "one", request, label: runLabel(request), started: 1 };
  const edit = "No, make it shorter";
  const current = { ...original, request: edit, editOf: editIdentity(original, edit) };
  for (const prefix of ["I", "I will see you", "I will see you at lunch"]) {
    assert.equal(followingSend(current, { body: prefix }), "unresolved");
  }
  const expected = followingSend(original, { body });
  assert.deepEqual(followingSend(current, { body }), expected);
  assert.deepEqual(followingSend(current, { body: body + tail }), []);
  for (const heading of ["it", "the draft", "the draft to Cara"]) {
    const draft = { ...original, request: "Send the draft to Cara" + tail };
    const correction = `No, make ${heading} shorter${tail}`;
    const edited = { ...draft, request: correction, editOf: editIdentity(draft, correction) };
    assert.deepEqual(followingSend(edited, { body: "Lunch today" }), expected);
  }
});

test("KAR-537: a repeated edit instruction is not a matching first-body fragment", () => {
  const tail = " and then send the draft to Bea and then remind me to get milk";
  const request = "Email Cara saying “Could you please send the draft?”" + tail;
  const original = { id: "one", request, label: runLabel(request), started: 1 };
  const expected = followingSend(original);
  for (const heading of ["it", "the email", "the email to Cara"]) {
    const edit = `No, make ${heading} shorter${tail}`;
    const current = { ...original, request: edit, editOf: editIdentity(original, edit) };
    for (const body of ["Send the draft", "the draft", "draft", "Bea", "Please send the draft", undefined]) {
      assert.deepEqual(followingSend(current, { body }), expected);
    }
  }
  const edit = `No, make the email to Cara saying Hi${tail}`;
  const current = { ...original, request: edit, editOf: editIdentity(original, edit) };
  assert.deepEqual(followingSend(current, { body: "Hi" + tail }), []);
  assert.deepEqual(followingSend(current, { body: "Hi" }), expected);
});

test("KAR-537: generated words in the next heading cannot hide the independent recipient", () => {
  const tail = " and then please send the draft to Bea and then remind me to get milk";
  for (const topic of ["", " about the overdue draft", " asking her for the draft"]) {
    const request = `Email Cara${topic}${tail}`;
    const original = { id: "one", request, label: runLabel(request), started: 1 };
    const edit = "No, make it shorter";
    for (const task of [original, { ...original, request: edit, editOf: editIdentity(original, edit) }]) {
      for (const body of ["Please send the draft.", "Send the draft", "draft", "milk", "Please send me the draft."]) {
        assert.deepEqual(followingSend(task, { body }), followingSend(original));
      }
      for (const body of ["Bea", "Please send the draft to Bea.", tail]) {
        const following = followingSend(task, { body });
        const prior = { ...stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true }), completed: true, following };
        assert.deepEqual(following, []);
        const mailbox = "b42@example.test";
        const copy = stopAction({ tool: "GMAIL_REPLY_TO_THREAD", sending: true, mailbox: ["ada@example.test", mailbox] });
        const next = nextSendAction(prior, undefined, "mail_send", "", undefined, { mailbox });
        const named = nextSendAction(prior, undefined, "mail_send", "", undefined, { mailbox, display: "Dana" });
        assert.equal(next.unresolvedContinuation, true);
        assert.equal(next.mailboxRecipient, undefined);
        assert.deepEqual(stopTargets("Stop the draft to Bea", [], [next, copy, named])?.declines, new Set([next]));
        assert.deepEqual(stopTargets("Stop the email to Bea", [], [next, copy, named])?.declines, new Set([next]));
        assert.deepEqual(pendingReply("Stop the email to z@example.test", [], next), { kind: "clarify" });
        assert.deepEqual(pendingReply("Stop the draft to Dana", [], named), { kind: "decline" });
      }
    }
    const repeated = edit + tail;
    const again = { ...original, request: repeated, editOf: editIdentity(original, repeated) };
    assert.deepEqual(followingSend(again, { body: "Please send the draft to Bea." }), []);
  }
});

test("KAR-537: a renewed opaque envelope needs current evidence for every member", () => {
  const request = "Email Cara about the draft and then send the draft to Bea";
  const following = followingSend({ request }, { body: "Send the draft to Bea" });
  const prior = { ...stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true }), completed: true, following };
  const mailbox = ["b42@example.test", "c08@example.test"];
  for (const tool of ["mail_send", "GMAIL_SEND_EMAIL", "OUTLOOK_SEND_EMAIL"]) {
    const open = nextSendAction(prior, undefined, tool, "", undefined, { mailbox, labels: ["Dana", undefined] });
    assert.deepEqual(pendingReply("Stop the email to Bea, not the email to Dana", [], open), { kind: "decline" });
    assert.deepEqual(pendingReply("Stop the text to Bea", [], open), { kind: "clarify" });
    assert.deepEqual(pendingReply("Stop the email to c08@other.test", [], open), { kind: "clarify" });
    assert.deepEqual(pendingReply("Stop the email to c08@example.test", [], open), { kind: "decline" });
  }
  const first = nextSendAction(prior, undefined, "mail_send", "", undefined, { mailbox: mailbox[0], display: "Dana" });
  assert.deepEqual(pendingReply("Stop the draft to Bea", [], first), { kind: "clarify" });
  const second = stopAction({ tool: "mail_send", sending: true, ...first.mailRequest, mailbox: mailbox[0] });
  assert.equal(second.unresolvedContinuation, true);
  assert.deepEqual(pendingReply("Stop the draft to Bea", [], second), { kind: "decline" });
  const third = stopAction({ tool: "mail_send", sending: true, ...second.mailRequest, mailbox: mailbox[0], display: "Dana" });
  assert.deepEqual(pendingReply("Stop the draft to Bea", [], third), { kind: "clarify" });
});

test("KAR-537: a reminder after an address cannot become its last member or hide its copy", () => {
  const old = { id: "job", request: "Draft an email to Cara and Dana", label: "Email Cara", started: 1 };
  const copy = stopAction({ tool: "GMAIL_REPLY_TO_THREAD", sending: true, mailbox: ["ada@example.test", "b42@example.test"] });
  for (const tail of ["remind me", "add a reminder", "set a reminder", "then remind me"]) {
    const suffix = ` and ${tail} to get milk`;
    const edit = `No, make the email to Bea shorter${suffix}`;
    const job = { ...old, request: edit, editOf: editIdentity(old, edit) };
    assert.deepEqual(control("Stop the email to Bea", [job]), { kind: "stop", runs: ["job"], clarifyRecipient: true });
    const request = `Send the email to Bea Green${suffix}`;
    const card = stopAction({ tool: "mail_send", sending: true, mailbox: "b42@example.test", recipient: stopRecipient(request) });
    assert.deepEqual(stopTargets("Stop the email to Bea Green, not the email to Ada", [], [card, copy])!.declines, new Set([card, copy]));
  }
});

test("KAR-537: a topic ends an ordinary email addressee and a reminder cannot supply one", () => {
  const card = stopAction({ tool: "mail_send", sending: true, mailbox: "ada@example.test" });
  const job = (id: string, request: string) => ({ id, request, label: runLabel(request), started: 1 });
  const other = job("cara", "Draft an email to Cara and remind me to call Dana and Bea");
  const stop = "Stop the email to Bea";
  for (const topic of ["about lunch", "with the subject Work"]) {
    const direct = job("bea", `Draft an email to Bea ${topic} and then remind me to get milk`);
    for (const jobs of [[direct, other], [other, direct]]) {
      const result = { kind: "stop", runs: ["bea"] };
      assert.deepEqual(control(stop, jobs), result);
      assert.deepEqual(pendingReply(stop, jobs, card), result);
    }
  }
  assert.deepEqual(pendingReply(`${stop}, not the email to Ada`, [job("ada", "Draft an email to Ada and remind me to call Cara and Bea")], card),
    { kind: "clarify" });
});

test("KAR-537: a subsequent unnamed Send cannot borrow the previous recipient as an exclusion", () => {
  const request = "On my PC send the email to Ada";
  const first = stopAction({ request, tool: "computer", sending: true });
  const next = nextSendAction(first, request, "computer", "Pressing “Send” sends this to other people. Send it?");
  assert.deepEqual(pendingReply("Stop the email to Bea, not the email to Ada", [], next), { kind: "decline" });
  assert.deepEqual(pendingReply("Stop the message to Bea, not the email", [], next), { kind: "clarify" });
});

test("KAR-537: an unnamed remote continuation cannot inherit a completed request", () => {
  const request = "On my PC send the email to Ada";
  const first = { ...stopAction({ request, tool: "computer", sending: true }), completed: true };
  const text = "Stop the message to Bea, not the email";
  for (const following of [undefined, []]) {
    const next = nextSendAction({ ...first, following }, request, "computer", "Pressing “Send” sends this to other people. Send it?");
    assert.equal(next.unresolvedContinuation, true);
    assert.equal(next.subjects.has("email"), false);
    assert.deepEqual(pendingReply(text, [], next), { kind: "decline" });
    const named = nextSendAction({ ...first, following }, request, "computer", "Send the email to Bea?");
    assert.deepEqual(pendingReply(text, [], named), { kind: "clarify" });
  }
});

test("KAR-537: a second press uses the current prompt or bounded next address, not the previous mailbox or body", () => {
  const first = stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, mailbox: "Ada@example.test" });
  const prior = stopRecipient("Email Ada and then email Bea", { body: "Hi" });
  const next = nextSendAction(first, undefined, "click", "Pressing “Send” sends this to other people.", prior);
  assert.deepEqual(next.recipients, [["bea"]]);
  assert.deepEqual(pendingReply("Stop the email to Bea, not the email to Ada", [], next), { kind: "decline" });
  assert.deepEqual(pendingReply("Stop the email to Ada, not the email to Bea", [], next), { kind: "clarify" });
  const explicit = nextSendAction(first, undefined, "click", "Send the email to Cara?", prior);
  assert.deepEqual(explicit.recipients, [["cara"]]);
  const body = stopRecipient("Email Ada and then email Bea", { body: "and then email Bea" });
  const unresolved = nextSendAction(first, undefined, "press_key", "Press Return?", body);
  assert.deepEqual(unresolved.recipients, [[]]);
  assert.deepEqual(pendingReply("Stop the email to Bea, not the email to Ada", [], unresolved), { kind: "decline" });
});

const runs = [
  { id: "desk", request: "look for a standing desk on Amazon", label: "Standing desk", started: 1 },
  { id: "table", request: "book a table at Nopa for 8 tonight", label: "Table", started: 2 },
  { id: "inbox", request: "have an agent clean up my inbox", label: "Inbox", started: 3 },
];

test("each tier's limit comes from RUN_LIMITS over the defaults, between 1 and the palette", () => {
  assert.deepEqual(DEFAULT_LIMITS, { trial: 4, standard: 4, pro: 6, max: 8, owner: 8 });
  assert.equal(runLimit("standard"), 4);
  assert.equal(runLimit("pro", '{"pro":5}'), 5);
  assert.equal(runLimit("max", '{"pro":5}'), 8);
  assert.equal(runLimit("owner", '{"owner":20}'), SLOTS);
  assert.equal(runLimit("standard", '{"standard":0}'), 1);
  assert.equal(runLimit("standard", "not json"), 4);
});

test("a new run takes the lowest colour slot nobody holds, and none past the limit", () => {
  assert.equal(freeSlot([], 4), 0);
  assert.equal(freeSlot([0, 2], 4), 1);
  assert.equal(freeSlot([1, 0, 2], 4), 3);
  assert.equal(freeSlot([0, 1, 2, 3], 4), undefined);
  assert.equal(freeSlot([0, 1, 2, 3], 6), 4);
});

test("explicit agent work is a handoff; an inquiry about background activity is not", () => {
  assert.equal(isHandoff("Run an agent to research hotels."), true);
  assert.equal(isHandoff("Could you check whether agents run in the background?"), false);
  assert.equal(isHandoff("Check whether the store is open in the background."), true);
});

test("a run is labelled by what it's about", () => {
  assert.equal(runLabel("book a table at Nopa for 8 tonight"), "Table");
  assert.equal(runLabel("Hey Remy, look for a standing desk on Amazon"), "Standing desk");
  assert.equal(runLabel("have an agent clean up my inbox"), "Inbox");
  assert.equal(runLabel("find me flights to Tokyo"), "Flights");
  assert.equal(runLabel("research electric bikes under 2000 dollars"), "Electric bikes");
  assert.equal(runLabel("do it"), "Do");
});

test("a run is named for its task, not the app or window it works in, and a message for whom it's to", () => {
  const apps = ["TextEdit", "Google Chrome", "Messages", "Music", "Finder"];
  assert.equal(runLabel("reply to the email from Dana", apps), "Reply to Dana");
  assert.equal(runLabel("text mom that I'm running late", apps), "Text Mom");
  assert.equal(runLabel("write an email to Dana about lunch", apps), "Email Dana");
  assert.equal(runLabel("draft a reply to Sam's invite", apps), "Reply to Sam");
  assert.equal(runLabel("send back the signed form to Dana", apps), "Signed form");
  assert.equal(runLabel("draft a reply to the latest email from Sam", apps), "Reply to Sam");
  assert.equal(runLabel("reply to the latest email", apps), "Latest email");
  assert.equal(runLabel("order my groceries", apps), "Groceries");
  assert.equal(runLabel("In TextEdit, in the window titled live-a, write a grocery list", apps), "Grocery list");
  assert.equal(runLabel('In TextEdit, in the window titled "Untitled 2", write a grocery list', apps), "Grocery list");
  assert.equal(runLabel("in the window titled untitled 2 write a grocery list", apps), "Grocery list");
  assert.equal(runLabel("search Google Chrome for flights to Tokyo", apps), "Flights");
  assert.equal(runLabel("play some music", apps), "Music");
  assert.equal(runLabel("text José that I'm late", apps), "Text José");
  assert.equal(runLabel("reply to Zoë", apps), "Reply to Zoë");
  assert.ok(runLabel("research the best noise-cancelling headphones for long-haul flights", apps).length <= 24);
});

test("\"stop the research\" stops the one run asked to research something, and asks when there are two", () => {
  const run = (id: string, request: string): Addressable => ({ id, request, label: runLabel(request), started: 0 });
  const going = [run("mail", "summarize my unread email"), run("desks", "Can you research standing desks?")];
  assert.deepEqual(control("Stop the research", going), { kind: "stop", runs: ["desks"] });
  assert.deepEqual(control("cancel my search", [run("flights", "search for flights to Tokyo")]), { kind: "stop", runs: ["flights"] });
  assert.deepEqual(control("stop the research", [...going, run("hotels", "research hotels in Lisbon")]), { kind: "clarify" });
  assert.equal(control("stop the research", [going[0]]), undefined);
  assert.equal(control("cancel the reservation", going), undefined);
});

test("voice stops one run by what it's about, the newest by default, or all of them", () => {
  assert.deepEqual(control("stop the desk one", runs), { kind: "stop", runs: ["desk"] });
  assert.deepEqual(control("Cancel the booking.", runs), { kind: "stop", runs: ["table"] });
  assert.deepEqual(control("stop", runs), { kind: "stop", runs: ["inbox"] });
  assert.deepEqual(control("okay stop that", runs), { kind: "stop", runs: ["inbox"] });
  assert.deepEqual(control("stop everything", runs), { kind: "stop", runs: ["inbox", "table", "desk"] });
  assert.deepEqual(control("never mind", runs), { kind: "stop", runs: ["inbox"] });
});

test("a stop names the run that shares the most words with it, not every run sharing one", () => {
  const lists = [
    { id: "grocery", request: "open TextEdit and write a grocery list: eggs, milk, bread and coffee", label: "Grocery list", started: 1 },
    { id: "packing", request: "also make a packing list for Disney World in Notes", label: "Packing list", started: 2 },
  ];
  assert.deepEqual(control("stop the packing list", lists), { kind: "stop", runs: ["packing"] });
  assert.deepEqual(control("stop the grocery list", lists), { kind: "stop", runs: ["grocery"] });
  assert.deepEqual(control("stop the lists", lists), { kind: "stop", runs: ["packing", "grocery"] });
  assert.deepEqual(control("how's the packing list going?", lists), { kind: "status", runs: ["packing"] });
});

test("a stop that names two runs stops both, even when one shares more words with it", () => {
  const going = [
    { id: "grocery", request: "open TextEdit and write a grocery list: eggs, milk, bread and coffee", label: "Grocery list", started: 1 },
    { id: "calendar", request: "find a free slot on my calendar next week", label: "Calendar", started: 2 },
    { id: "packing", request: "also make a packing list for Disney World in Notes", label: "Packing list", started: 3 },
  ];
  assert.deepEqual(control("stop the grocery list and the calendar", going), { kind: "stop", runs: ["calendar", "grocery"] });
  assert.deepEqual(control("cancel the grocery list, the calendar", going), { kind: "stop", runs: ["calendar", "grocery"] });
  assert.deepEqual(control("stop the grocery and packing lists", going), { kind: "stop", runs: ["packing", "grocery"] });
  assert.deepEqual(control("stop the packing list", going), { kind: "stop", runs: ["packing"] });
  assert.deepEqual(control("how are the grocery list and the calendar going?", going), { kind: "status", runs: ["calendar", "grocery"] });
});

test("a stop matches only affirmative names, even when an excluded name shares more words", () => {
  assert.deepEqual(control("stop the table not the standing desk", runs), { kind: "stop", runs: ["table"] });
  assert.deepEqual(control("stop the table, not the desk, please", runs), { kind: "stop", runs: ["table"] });
  assert.deepEqual(control("Cancel the desk and the inbox, but NOT the table.", runs, true), { kind: "stop", runs: ["inbox", "desk"] });
  assert.deepEqual(control("stop the table, don’t stop the desk", runs), { kind: "stop", runs: ["table"] });
  assert.deepEqual(control("stop the music, not the desk", runs), { kind: "clarify" });
  assert.deepEqual(control("stop not the inbox", runs), { kind: "clarify" });
  assert.deepEqual(control("stop the table, not", runs), { kind: "clarify" });
  assert.equal(control("don't stop the desk one", runs), undefined);
});

test("an exclusion breaks a naming tie without promoting a weaker match", () => {
  const lamp = { id: "lamp", request: "find a desk lamp", label: "Desk lamp", started: 4 };
  assert.deepEqual(control("stop the desk ones, not the lamp", [...runs, lamp]), { kind: "stop", runs: ["desk"] });
  assert.deepEqual(control("stop the desk ones except the lamp", [...runs, lamp]), { kind: "stop", runs: ["desk"] });
  assert.deepEqual(control("stop the desk lamp, not the lamp", [...runs, lamp]), { kind: "clarify" });
  assert.deepEqual(control("stop the desk lamp, not the desk", [...runs, lamp]), { kind: "clarify" });
});

test("an incidental channel label cannot displace the actual draft", () => {
  const tasks = ["Search my messages for the tracking number", "Draft messages to Dana"].map((request, i) =>
    ({ id: `job${i}`, request, label: runLabel(request), started: i }));
  assert.equal(tasks[0].label, "Messages");
  assert.deepEqual(control("Cancel the messages, not the email", tasks), { kind: "clarify" });
  assert.deepEqual(control("Cancel the messages, not the search", tasks), { kind: "stop", runs: ["job1"] });
});

test("a modifier of the item being written is not a second action", () => {
  for (const role of ["draft", "send", "message"]) {
    const tasks = [`Write the ${role} count in my spreadsheet`, "Search for hotels"].map((request, i) =>
      ({ id: `job${i}`, request, label: runLabel(request), started: i }));
    assert.deepEqual(control(`Cancel the ${role}, not the search`, tasks), { kind: "clarify" });
  }
});

test("a body after an app-qualified or recipient-first draft cannot extend its addressee", () => {
  for (const lead of ["Draft a Slack message to Ann", "Draft Ann a message", "Draft a message to Ann"]) {
    for (const boundary of [": ", " — ", ". "]) {
      const tasks = [`${lead}${boundary}Lee called.`, "Draft messages to Ann Lee", "Search for hotels"].map((request, i) =>
        ({ id: `job${i}`, request, label: runLabel(request), started: i }));
      assert.deepEqual(control("Cancel Ann Lee’s drafts, not the search", tasks), { kind: "stop", runs: ["job1"] });
    }
  }
});

test("only the addressed recipient distinguishes two drafts, not a name in the body", () => {
  for (const channel of ["message", "text", "email"]) {
    const tasks = [`Draft ${channel}s to Dana`, `Draft a ${channel} to Bea saying Dana called`, "Search for a flight"].map((request, i) =>
      ({ id: `job${i}`, request, label: runLabel(request), started: i }));
    for (const target of [`Dana’s ${channel}s`, `the ${channel} to Dana`, "Dana’s drafts"]) {
      assert.deepEqual(control(`Cancel ${target}, not the search`, tasks), { kind: "stop", runs: ["job0"] });
      assert.deepEqual(control(`Cancel the ${channel}s, not ${target}`, tasks), { kind: "stop", runs: ["job1"] });
    }
  }
});

test("an addressed message ends its recipient before the body without shortening longer names or groups", () => {
  const tasks = [
    "Send messages to Dana saying I am not available today",
    "Send messages to Dana Lee saying “Dana called”",
    "Send messages to the Team group with Dana saying I am not available today",
    "Draft an email to Ada: not available today",
  ].map((request, i) => ({ id: `job${i}`, request, label: runLabel(request), started: i }));
  for (const comma of [",", ""]) {
    const stop = `Cancel Dana’s messages${comma} not the email`;
    assert.deepEqual(control(stop, tasks), { kind: "stop", runs: ["job0"] });
    assert.deepEqual(control(stop, tasks.slice(1)), { kind: "clarify" });
    assert.deepEqual(control(`Cancel Dana Lee’s messages${comma} not the email`, tasks), { kind: "stop", runs: ["job1"] });
  }
});

test("a person's name in a Stop is not normalized as a task word", () => {
  for (const who of ["Will", "Will Price", "Ada Will", "Will Woods", "Price", "Go"]) {
    const tasks = [`Draft messages to ${who}`, "Draft a message to Bea", "Draft an email to Ada"].map((request, i) =>
      ({ id: `job${i}`, request, label: runLabel(request), started: i }));
    for (const target of [`${who}’s messages`, `the messages to ${who}`]) {
      assert.deepEqual(control(`Cancel ${target}, not the email`, tasks), { kind: "stop", runs: ["job0"] });
      assert.deepEqual(control(`Cancel the messages, not ${target}`, tasks), { kind: "stop", runs: ["job1"] });
      assert.deepEqual(control(`Cancel ${target}, not the email`, tasks.slice(1)), { kind: "clarify" });
    }
  }
});

test("a negative verb in a reminder's name is not a second Stop instruction", () => {
  for (const name of ["reminder don't forget the groceries", "reminder do not forget the groceries"]) {
    const reminders = [
      { id: "groceries", request: `set a ${name}`, label: "Reminder", started: 1 },
      { id: "milk", request: "set a reminder to buy milk", label: "Reminder", started: 2 },
    ];
    assert.deepEqual(control(`stop the ${name}`, reminders), { kind: "stop", runs: ["groceries"] });
  }
});

test("a stop about something no run is doing is a new request", () => {
  assert.equal(control("stop the music", runs), undefined);
  assert.equal(control("cancel all my meetings tomorrow", runs), undefined);
  assert.equal(control("stop the music in all rooms", runs), undefined);
  assert.deepEqual(control("stop all of them", runs), { kind: "stop", runs: ["inbox", "table", "desk"] });
  assert.deepEqual(control("stop everything you're doing", runs), { kind: "stop", runs: ["inbox", "table", "desk"] });
  assert.deepEqual(control("cancel both", runs.slice(0, 2)), { kind: "stop", runs: ["table", "desk"] });
  assert.equal(control("stop", []), undefined);
});

test("voice asks how one run or all of them are going", () => {
  assert.deepEqual(control("how's the booking going?", runs), { kind: "status", runs: ["table"] });
  assert.deepEqual(control("is the desk search done", runs), { kind: "status", runs: ["desk"] });
  assert.deepEqual(control("what are my agents doing", runs), { kind: "status", runs: ["inbox", "table", "desk"] });
  assert.deepEqual(control("how's it going", runs), { kind: "status", runs: ["inbox", "table", "desk"] });
});

test("other questions and requests start a run of their own", () => {
  assert.equal(control("what's the weather today", runs), undefined);
  assert.equal(control("what time is it", runs), undefined);
  assert.equal(control("play some jazz on Spotify", runs), undefined);
  assert.equal(control("open the desk lamp app", runs), undefined);
});

test("while Remy waits on a yes or no, a bare stop or a correction answers it instead of steering", () => {
  assert.equal(control("cancel", runs, true), undefined);
  assert.equal(control("no, don't send it", runs, true), undefined);
  assert.equal(control("actually yes, send it", runs, true), undefined);
  assert.deepEqual(control("stop the desk one", runs, true), { kind: "stop", runs: ["desk"] });
  assert.deepEqual(control("stop everything", runs, true), { kind: "stop", runs: ["inbox", "table", "desk"] });
});

test("a generic message badge cannot select a replacement or break a tie between live messages", () => {
  const calendar = { id: "calendar", request: "No, read my calendar instead", label: "Message", started: 1, sendHints: [] };
  const send = { id: "send", request: "Message Bea", label: "Message Bea", started: 2, sendHints: ["message", "send"] };
  const draft = { id: "draft", request: "Draft a message", label: "Message", started: 3, sendHints: ["message"] };
  assert.deepEqual(control("Cancel the message", [calendar]), { kind: "clarify" });
  assert.deepEqual(control("Cancel the message", [calendar, send]), { kind: "stop", runs: ["send"] });
  assert.deepEqual(control("Cancel the message", [draft]), { kind: "stop", runs: ["draft"] });
  assert.deepEqual(control("Cancel the message", [send, draft]), { kind: "clarify" });
  assert.equal(control("Cancel the message", [calendar, send], true), undefined);
});

test("no, don't stop is not a correction and leaves an actual decline to its question", () => {
  for (const text of ["no, don’t stop the table", "no don't stop the table", "no dont stop the table", "no do not stop the table"]) {
    assert.deepEqual(control(text, runs), { kind: "keep" });
    assert.equal(control(text, runs, true), undefined);
  }
  assert.deepEqual(control("no, make it 9 instead", runs), { kind: "redirect", run: "inbox" });
});

test("an ordinary decline does not take a named Stop or a new request for an answer", () => {
  for (const answer of ["No", "Cancel", "Stop", "Cancel, not now", "No, cancel the message, not now", "No, don't send it"]) {
    assert.equal(declines(answer, runs, true), true, answer);
  }
  for (const answer of ["Don't send it", "No, don't send it", "Do not send that"]) {
    assert.equal(declines(answer, runs, true), true, answer);
    assert.equal(declines(answer, runs, false), false, answer);
  }
  for (const request of ["Stop the desk one", "Stop everything", "Stop the table, not the desk", "Stop the call", "Cancel my meetings", "No, cancel my meetings", "No, make it 9 instead", "Yes"]) {
    assert.equal(declines(request, runs, true), false, request);
  }
});

test("a No with a cancellation steers a named task only when a target survives", () => {
  const search = { id: "search", request: "Search my messages for the tracking number", label: "Tracking number", started: 1 };
  const message = { id: "draft", request: "Draft a message to Dana", label: "Message Dana", started: 2 };
  assert.equal(declines("No, cancel the message", [search], true), true);
  assert.equal(declines("Cancel the message", [search], false), false);
  assert.equal(declines("Stop the call", [search], true), false);
  for (const text of ["No, cancel the message, not the search.", "Cancel the message not the search"]) {
    assert.equal(declines(text, [search], true), true);
    assert.equal(declines(text, [search], false), false);
    assert.equal(declines(text, [search, message], true), false);
    const card = stopAction({ tool: "messages_send", request: "Text Sam hello" });
    assert.deepEqual(pendingReply(text, [search, message], card), { kind: "stop", runs: ["draft"] });
    assert.deepEqual(control(text, [search, message], true), { kind: "stop", runs: ["draft"] });
  }
  const both = [{ ...search, label: runLabel(search.request) }, message];
  assert.deepEqual(control("Stop the messages, not the search", both, true), { kind: "stop", runs: ["draft"] });
  assert.deepEqual(control("Stop messages, not my notes", both, true), { kind: "clarify" });
});

test("the first word of a held message is not part of the recipient name", () => {
  for (const [channel, tool, args] of [
    ["text", "messages_send", { chat: "Sam", text: "Woods is late" }],
    ["email", "GMAIL_SEND_EMAIL", { recipient_email: "Sam@example.test", body: "Woods is late" }],
    ["email", "GMAIL_REPLY_TO_THREAD", { recipient_email: "Sam@example.test", message_body: "Woods is late" }],
  ] as const) {
    const request = `${channel} Sam Woods is late`;
    const card = stopAction({ tool, request, recipient: stopRecipient(request, args) });
    const draft = { id: "draft", request: `Draft the ${channel} to Sam Woods`, label: runLabel(request), started: 1 };
    assert.deepEqual(pendingReply(`Cancel the ${channel} to Sam Woods, not the ${channel} to Sam`, [draft], card), { kind: "stop", runs: ["draft"] });
    assert.deepEqual(pendingReply(`Cancel the ${channel} to Sam, not the ${channel} to Sam Woods`, [draft], card), { kind: "decline" });
  }
});

test("a Messages withdrawal can name the requested chat or its resolved contact", () => {
  const request = "text her that I'm outside";
  const card = stopAction({ tool: "messages_send", request, contact: "Sam", recipient: stopRecipient(request, { chat: "Samuel" }) });
  const draft = { id: "draft", request: "Draft a text to Dana", label: "Text Dana", started: 1 };
  for (const name of ["Sam", "Samuel"]) {
    assert.deepEqual(pendingReply(`Cancel the text to ${name}, not the other text`, [draft], card), { kind: "decline" });
    assert.deepEqual(pendingReply(`Cancel the texts, not the text to ${name}`, [draft], card), { kind: "stop", runs: ["draft"] });
  }
});

test("a forward, reply or draft keeps its mail channel even when the action name says message", () => {
  const request = "Draft a message to Dana";
  const draft = { id: "draft", request, label: runLabel(request), started: 1 };
  for (const tool of ["GMAIL_FORWARD_MESSAGE", "GMAIL_REPLY_TO_THREAD", "GMAIL_SEND_DRAFT", "OUTLOOK_FORWARD_MESSAGE", "OUTLOOK_REPLY_ALL", "OUTLOOK_SEND_DRAFT"]) {
    const card = stopAction({ tool, sending: true, recipient: ["ada", "smith"] });
    assert.deepEqual(pendingReply("Cancel the email, not the message", [draft], card), { kind: "decline" }, tool);
    assert.deepEqual(pendingReply("Cancel the message, not the email", [draft], card), { kind: "stop", runs: ["draft"] }, tool);
  }
});

test("an excluded email does not make a spreadsheet write into a message", () => {
  const card = stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, recipient: ["ada"] });
  const tasks = ["Write the message count in my spreadsheet", "Draft messages to Dana"].map((request, i) =>
    ({ id: `job${i}`, request, label: runLabel(request), started: i }));
  const text = "Cancel the messages, not the email";
  assert.deepEqual(pendingReply(text, tasks, card), { kind: "stop", runs: ["job1"] });
  assert.deepEqual(pendingReply(text, tasks.slice(0, 1), card), { kind: "clarify" });
});

test("a pending send does not make every time-qualified or named Stop its refusal", () => {
  for (const text of ["Stop the table, not now", "Cancel the emails, not the email to Ada", "Stop the text to Dana", "Cancel the task, not the email",
    "Cancel the message, not the email to Ada", "Cancel the message not the other message", "Cancel the message, not Ada"]) {
    assert.equal(declines(text, runs, true), false, text);
  }
});

test("KAR-537: an ambiguous send refusal cannot fall back to a one-word role badge", () => {
  const email = stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, recipient: ["ada"] });
  const edit = { id: "draft", request: "No, make it 9 instead", label: "Message", started: 1, sendHints: ["message", "send"] };
  assert.equal(pendingReply("Cancel the message", [edit], email), undefined);
  assert.equal(control("Cancel the message", [edit], true), undefined);
  assert.deepEqual(control("Cancel the message", [edit]), { kind: "stop", runs: ["draft"] });
});

test("KAR-537: a second send competes with a waiting card but cannot let an approving send through", () => {
  const email = stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, recipient: ["ada"] });
  const other = { id: "mail", request: "Email Priya", label: "Email Priya", started: 1, sendHints: ["message", "send"] };
  assert.equal(pendingReply("Cancel the send", [other], email), undefined);
  assert.deepEqual(pendingReply("Cancel the send", [{ ...other, sendHints: ["message"] }], email), { kind: "decline" });
  assert.equal(stopTargets("Cancel the send", [other], [email], email)?.declines.has(email), true);
});

test("a qualified message Stop cannot decline an unresolved or explicitly excluded send", () => {
  const lookup = { id: "lookup", request: "Research a search of my messages for the tracking number", label: "Messages", started: 1 };
  assert.equal(declines("Cancel the message, not the search", [lookup], true), true);
  for (const role of ["reply", "draft", "search"]) {
    const reminder = { id: "reminder", request: `Set a reminder to review the ${role} at five`, label: "Reminder", started: 1 };
    const message = { id: "message", request: "Draft a message to Bea", label: "Message Bea", started: 2 };
    const text = `Cancel the message, not the ${role}`;
    assert.equal(declines(text, [reminder], true), false);
    assert.equal(declines(text, [reminder, message], true), false);
  }
});

test("a message Stop isn't a definite card refusal if another task could own it", () => {
  const search = { id: "search", request: "Search my messages for a tracking number", label: "Messages", started: 1 };
  for (const [request, label] of [
    ["No, make it 9 instead", "Message Bea"],
    ["Actually, make it tomorrow", "Slack message"],
    ["Draft a Slack message to Bea", "Slack message"],
    ["Send Bea a message", "Bea"],
    ["Draft a text to Bea", "Text Bea"],
    ["Reply to Bea’s message", "Reply to Bea"],
  ]) {
    const draft = { id: "draft", request, label, started: 2 };
    for (const text of ["Cancel the message", "Cancel the message, not the search"]) {
      assert.equal(declines(text, [search, draft], true), false);
      assert.equal(declines(text, [search], true), true);
    }
  }
});

test("app placement cannot turn a task into a message or hide its actual role", () => {
  const openApps = ["Messages", "Slack", "Team Chat"];
  const task = (id: string, request: string) => ({ id, request, started: 1, label: runLabel(request, openApps), turn: { openApps } });
  const settings = task("settings", "In Messages open Settings");
  const search = task("search", "Search my messages for the tracking number");
  for (const app of openApps) for (const request of [`In ${app}, draft a message to Bea`, `Draft a message to Bea in ${app}`]) {
    const draft = task("draft", request);
    const text = "Cancel the message, not the search";
    assert.deepEqual(control(text, [settings, search, draft]), { kind: "stop", runs: ["draft"] });
    assert.equal(declines(text, [search, draft], true), false);
    assert.equal(declines(text, [search, settings], true), true);
  }
});

test("a leading app is a location even when it is not running yet", () => {
  for (const app of ["Slack", "Team Chat", "Messages"]) for (const pause of ["", ","]) {
    const task = (request: string) => ({ id: "work", request, label: runLabel(request), started: 1, turn: { openApps: [] } });
    const draft = task(`In ${app}${pause} draft a message to Bea`);
    const read = task(`In ${app}${pause} read the message from Bea`);
    assert.equal(declines("Cancel the message", [draft], true), false, draft.request);
    assert.equal(declines("Cancel the message", [read], true), true, read.request);
    assert.deepEqual(control("Cancel the message", [draft]), { kind: "stop", runs: ["work"] });
  }
});

test("a noun after a leading location and a question cannot hide the sole active message", () => {
  const sam = { id: "sam", request: "Message Sam that I'm running late", label: "Message Sam", started: 2 };
  for (const app of ["Slack", "Team Chat"]) for (const openApps of [[], [app]]) for (const pause of [",", ""]) {
    for (const question of ["which message mentions lunch?", "what text mentions lunch?", "what did Sam send?",
      "who did Sam send a message to", "which file did Sam send to Bea", "did Sam send an email", "why did Sam send that"]) {
      const request = `In ${app}${pause} ${question}`;
      const read = { id: "read", request, label: runLabel(request, openApps), started: 1, turn: { openApps } };
      assert.equal(declines("Cancel the message", [read], true), true, request);
      assert.deepEqual(control("Cancel the message", [read, sam]), { kind: "stop", runs: ["sam"] }, request);
    }
    const request = `In ${app}${pause} send that`;
    const send = { id: "send", request, label: runLabel(request, openApps), started: 1, turn: { openApps } };
    assert.equal(declines("Cancel the send", [send], true), false, request);
  }
});

test("a correction replaces the newest run", () => {
  assert.deepEqual(control("no, not that one, the walnut one", runs), { kind: "redirect", run: "inbox" });
  assert.deepEqual(control("actually make it 9 instead", runs), { kind: "redirect", run: "inbox" });
  assert.equal(control("no", runs), undefined);
});

test("a stop says which stopped runs were partway through a step, since a started step can't be called back", () => {
  assert.equal(midStep([], true), "");
  assert.equal(midStep([{ name: "the grocery list one", place: "in TextEdit" }], true), "It was partway through a step in TextEdit, so that step may still finish.");
  assert.equal(midStep([{ name: "the grocery list one", place: "in TextEdit" }], false), "The grocery list one was partway through a step in TextEdit, so that step may still finish.");
  assert.equal(midStep([{ name: "the grocery list one", place: "in TextEdit" }, { name: "the dana one", place: "in Messages" }], false),
    "The grocery list one and the dana one were partway through steps in TextEdit and in Messages, so those may still finish.");
});

test("KAR-537: an exact withdrawn mailbox is evidence for one Stop, not an alias chain", () => {
  const single = (recipient: string, mailbox: string) => stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, recipient: [recipient], mailbox });
  const copy = (mailbox: string) => stopAction({ tool: "mail_send", sending: true, mailbox: ["ada@example.test", mailbox] });
  const bea = single("bea", "b42@example.test"), other = single("bea", "elsewhere@example.test");
  const group = copy("b42@example.test"), separate = copy("b42@other.test"), next = copy("ada@example.test");
  const text = "Stop the email to Bea, not the email to Ada";
  const blocked = (...actions: ReturnType<typeof single>[]) => stopTargets(text, [], actions, undefined, { bound: false })!.declines;
  assert.deepEqual(blocked(group, bea, separate, next), new Set([bea, group]));
  assert.deepEqual(blocked(group, bea, other), new Set([bea, other]));
  assert.deepEqual(blocked(group, separate, next), new Set());
  const display = stopAction({ tool: "mail_send", sending: true, display: "Bea", mailbox: "b42@example.test" });
  assert.deepEqual(blocked(display, group), new Set([display]));
});

test("KAR-537: a literal mailbox with a domain boundary cannot compete with a requested name", () => {
  const text = "Stop the email to Bea, not the email to Ada";
  const copy = stopAction({ tool: "GMAIL_REPLY_TO_THREAD", sending: true, mailbox: ["ada@example.test", "b42@example.test"] });
  for (const tool of ["GMAIL_SEND_EMAIL", "OUTLOOK_SEND_EMAIL", "mail_send"]) {
    const person = stopAction({ tool, sending: true, mailbox: "b42@example.test", recipient: ["bea", "green"] });
    for (const mailbox of ["bea@from.test", "bea@today.test", "bea@read.test", "bea@other.test"]) {
      const request = `Email ${mailbox} saying Hi`;
      const prior = { ...stopAction({ tool, sending: true, request: "Email Cara" }), completed: true,
        following: followingSend({ request: `Email Cara saying OK and then ${request}` }, { body: "OK" }) };
      const edit = editIdentity({ id: "one", label: "Email", request, started: 1 }, "Make it shorter");
      const initial = stopAction({ tool, sending: true, mailbox, recipient: stopRecipient(request, { body: "Hi" }) });
      const edited = stopAction({ tool, sending: true, mailbox, recipient: stopRecipient("Make it shorter", { body: "Hi" }, [], edit) });
      const next = nextSendAction(prior, undefined, tool, "", undefined, { mailbox }, "Hi");
      for (const literal of [initial, edited, next]) {
        assert.equal(literal.mailboxRecipient, undefined);
        for (const actions of [[literal, person, copy], [copy, person, literal]]) {
          assert.deepEqual(stopTargets(text, [], actions, undefined, { bound: false })?.declines, new Set([literal, person, copy]));
        }
      }
    }
  }
});

test("KAR-537: a literal local part stays intact before body, name and continuation boundaries", () => {
  const text = "Stop the email to Bea, not the email to Ada";
  const copy = (mailbox: string) => stopAction({ tool: "GMAIL_REPLY_TO_THREAD", sending: true, mailbox: ["ada@example.test", mailbox] });
  const same = copy("b42@example.test"), changed = copy("b42@other.test");
  for (const tool of ["GMAIL_SEND_EMAIL", "OUTLOOK_SEND_EMAIL", "mail_send"]) {
    const operations = (request: string, mailbox: string, body: string) => {
      const edit = editIdentity({ id: "one", label: "Email", request, started: 1 }, "Make it shorter");
      const following = followingSend({ request: `Email Cara saying OK and then ${request}` }, { body: "OK" });
      const prior = { ...stopAction({ tool, sending: true, request: "Email Cara" }), completed: true, following };
      return [
        stopAction({ tool, sending: true, mailbox, recipient: stopRecipient(request, { body }) }),
        stopAction({ tool, sending: true, mailbox, recipient: stopRecipient("Make it shorter", { body }, [], edit) }),
        nextSendAction(prior, undefined, tool, "", undefined, { mailbox }, body),
      ];
    };
    for (const literal of ["bea.from.test@other.test", "bea-saying@other.test", "bea.hi.from@other.test", "bea+read.foo@other.test", "bea.and.email@other.test"]) {
      const singles = operations(`Email ${literal} saying Hi`, literal, "Hi");
      const named = operations(`Email Bea Green saying ${literal}`, "b42@example.test", literal);
      const conflict = operations(`Email Bea Smith saying ${literal}`, "elsewhere@example.test", literal);
      for (const [i, direct] of singles.entries()) {
        assert.equal(direct.mailboxRecipient, undefined, literal);
        assert.deepEqual(named[i].mailboxRecipient, ["bea", "green"]);
        assert.deepEqual(conflict[i].mailboxRecipient, ["bea", "smith"]);
        for (const reverse of [false, true]) {
          const blocked = (...actions: typeof direct[]) => stopTargets(text, [], reverse ? actions.reverse() : actions, undefined, { bound: false })?.declines;
          assert.deepEqual(blocked(direct, named[i], same, changed), new Set([direct, named[i], same]));
          assert.deepEqual(blocked(direct, named[i], conflict[i], same, changed), new Set([direct, named[i], conflict[i]]));
        }
      }
      const following = followingSend({ request: `Email ${literal} saying Hi and then email Cara` }, { body: "Hi" });
      assert.deepEqual(following, ["then", "email", "cara"]);
    }
  }
});

test("KAR-537: a literal local part cannot hide another requested recipient or add one from the body", () => {
  const text = "Stop the email to Cara, not the email to Bea";
  for (const literal of ["bea.from.test@other.test", "bea-saying@other.test", "bea+read.foo@other.test", "bea.and.email@other.test",
    "bea@today.test", "bea@from.test", "bea@read.test", "bea@example.in"]) {
    for (const reverse of [false, true]) for (const member of [true, false]) {
      const names = [literal, member ? "Cara" : "Dana"];
      const mailbox = [literal, member ? "c33@example.test" : "d44@example.test"];
      if (reverse) { names.reverse(); mailbox.reverse(); }
      const body = "Cara", request = `Email ${names.join(" and ")} saying ${body}`;
      const args = { recipient_email: mailbox[0], cc: mailbox.slice(1), body };
      const group = stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, mailbox, recipient: stopRecipient(request, args) });
      assert.equal(!!stopTargets(text, [], [group], undefined, { bound: false })?.declines.has(group), member, request);
    }
  }
});

test("KAR-537: a literal mailbox cannot obscure the next quoted send or its exact copy", () => {
  const mailbox = "b42@example.test";
  const copy = stopAction({ tool: "GMAIL_REPLY_TO_THREAD", sending: true, mailbox: ["ada@example.test", mailbox] });
  const peer = stopAction({ tool: "GMAIL_REPLY_TO_THREAD", sending: true, mailbox: ["ada@example.test", "b42@other.test"] });
  for (const address of ["cara@from.test", "cara@today.test", "cara@example.in", "cara.from@other.test"]) {
    for (const heading of ["Email", "Reply to the email from"]) for (const body of ["Hi", "Hi Sent from my Mac", undefined, "H…"]) {
      const request = `${heading} ${address} saying “Hi” and then email Bea saying Hi and then remind me to get milk`;
      const following = followingSend({ request }, { body }, body === "H…");
      const first = { ...stopAction({ tool: "mail_send", sending: true, mailbox: address }), completed: true, following };
      for (const tool of ["mail_send", "GMAIL_SEND_EMAIL", "OUTLOOK_SEND_EMAIL"]) {
        const next = nextSendAction(first, undefined, tool, "", undefined, { mailbox, display: "Smith, Bea" }, "Hi");
        for (const actions of [[next, copy, peer], [peer, copy, next]]) {
          const blocked = (text: string) => stopTargets(text, [], actions, undefined, { bound: false })?.declines;
          assert.deepEqual(blocked("Stop the email to Bea, not the email to Ada"), new Set([next, copy]));
          assert.deepEqual(blocked("Stop the email to Cara, not the email to Bea"), new Set());
        }
      }
    }
  }
});

test("KAR-537: one requested addressee identifies the same copies before and after a preceding send", () => {
  const tool = "mail_send", mailbox = "b42@example.test";
  const text = "Stop the email to Bea, not the email to Ada";
  const copy = (address: string) => stopAction({ tool: "GMAIL_REPLY_TO_THREAD", sending: true, mailbox: ["ada@example.test", address] });
  const same = copy(mailbox), changed = copy("b42@other.test"), chain = copy("ada@example.test");
  const other = stopAction({ tool, sending: true, mailbox: "elsewhere@example.test", recipient: ["bea", "smith"] });
  const otherCopy = copy("elsewhere@example.test");
  for (const suffix of [" Green", ", I am outside", " I am outside", " saying I am outside"]) {
    const request = `Email Bea${suffix}`;
    const prior = { ...stopAction({ tool, request: "Email Cara", sending: true }), completed: true,
      following: followingSend({ request: `Email Cara saying OK and then ${request}` }, { body: "OK" }) };
    for (const body of [undefined, "I am outside", "I am outside Sent from my Mac", "I am outs…"]) {
      const initial = stopAction({ tool, sending: true, request, mailbox, recipient: stopRecipient(request, { body }) });
      const next = nextSendAction(prior, undefined, tool, "", undefined, { mailbox }, body);
      assert.deepEqual(next.mailboxRecipient, initial.mailboxRecipient);
      for (const single of [initial, next]) {
        for (const reverse of [false, true]) {
          const blocked = (...actions: typeof single[]) => stopTargets(text, [], reverse ? actions.reverse() : actions, undefined, { bound: false })?.declines;
          assert.deepEqual(blocked(single, same, changed, chain), new Set([single, same]));
          assert.deepEqual(blocked(single, same, other, otherCopy), new Set([single, other]));
        }
      }
    }
  }
  const local = "bea@other.test", localCopy = copy(local);
  for (const source of [{ contact: local }, { recipient: ["bea", "other", "test"] }, { display: "Bea" }]) {
    const single = stopAction({ tool, sending: true, mailbox: local, ...source });
    assert.deepEqual(stopTargets(text, [], [single, localCopy])?.declines, new Set([single, localCopy]));
    const peer = stopAction({ tool, sending: true, mailbox, recipient: ["bea", "green"] });
    assert.deepEqual(stopTargets(text, [], [single, peer, same])?.declines, new Set([single, peer, same]));
  }
});

test("KAR-537: only a unique whole conversation label can exclude an open group from a broad Stop", () => {
  const group = (title: string) => ({ ...stopAction({ tool: "messages_send", sending: true }), unresolvedChat: title });
  const direct = stopAction({ tool: "messages_send", sending: true, contact: "Sam Woods" });
  for (const title of ["Sam Woods", "Ada & Bea", "Bea & Ada", "Ada, Bea", "Bea, Ada"]) {
    const chat = group(title), duplicate = group(title);
    const excluded = `Cancel the texts, not the text to ${title}`;
    const selected = (text: string, ...others: typeof direct[]) => stopTargets(text, [], [chat, ...others], chat, { bound: false })!.declines;
    assert.equal(selected(excluded).has(chat), false);
    assert.equal(selected(excluded, duplicate).has(chat), true);
    assert.equal(selected(`Cancel the texts, not the text to ${title.split(/[ ,]/)[0]}`).has(chat), true);
    assert.equal(selected(`Stop the text to Bea, not the text to ${title}`).has(chat), true);
    if (title === "Sam Woods") assert.equal(selected(excluded, direct).has(chat), true);
    if (title === "Ada & Bea") assert.equal(selected("Cancel the texts, not the text to Bea & Ada").has(chat), true);
  }
});

test("KAR-537: a later clause is neither the single recipient nor an unassigned copy", () => {
  const text = "Stop the email to Bea, not the email to Ada";
  const tool = "GMAIL_SEND_EMAIL";
  const reply = stopAction({ tool, sending: true, mailbox: ["ada@example.test", "b42@example.test"] });
  for (const suffix of [" saying Hi", " and then remind me to get milk", " saying Hi and then remind me to get milk"]) {
    const request = `Email Bea${suffix}`;
    const single = stopAction({ request, tool, sending: true, recipient: stopRecipient(request, { body: "Hi" }), mailbox: "b42@example.test" });
    assert.deepEqual(stopTargets(text, [], [single, reply])?.declines, new Set([single, reply]));
  }
  const mailbox = ["ada@example.test", "c42@example.test"];
  for (const suffix of [" saying Hi Bea", " and then remind me to call Bea"]) {
    const request = `Send the email to Ada and Cara${suffix}`;
    const other = stopAction({ request, tool, sending: true, recipient: stopRecipient(request, { recipient_email: mailbox }), mailbox });
    assert.deepEqual(stopTargets(text, [], [other])?.declines, new Set());
  }
});

test("KAR-537: a bounded conversation label cannot protect a withdrawn member", () => {
  const group = { ...stopAction({ tool: "messages_send", sending: true, group: { role: "text", names: [["ada"], ["bea"]] } }), groupTitle: "Ada & Bea" };
  const selected = (text: string) => stopTargets(text, [], [group], group, { bound: false })!.declines.has(group);
  assert.equal(selected("Cancel the texts, not the text to Ada & Bea"), false);
  assert.equal(selected("Cancel the texts, not the text to Bea & Ada"), true);
  assert.equal(selected("Stop the text to Bea, not the text to Ada & Bea"), true);
  assert.equal(selected("Stop the text to Ada, not the text to Bea & Ada"), true);
});

test("KAR-537: completed channels cannot exclude the next unresolved press", () => {
  for (const tool of ["mail_send", "messages_send"]) {
    const prior = stopAction({ tool, sending: true });
    prior.following = "unresolved";
    for (const channel of ["text", "email"]) {
      const text = `Stop the ${channel} to Bea, not the ${channel} to Ada`;
      for (const adapter of ["click", "press_key", "computer"]) {
        const press = nextSendAction(prior, undefined, adapter, "Pressing “Send” sends this to other people. Send it?");
        assert.ok(stopTargets(text, [], [press], press, { bound: false })?.declines.has(press));
        assert.ok(stopTargets(`Stop the ${channel}s`, [], [press], press, { bound: false })?.declines.has(press));
        assert.ok(!press.subjects.has("email") && !press.subjects.has("text"));
        const other = nextSendAction(prior, undefined, adapter, `Send the ${channel === "text" ? "email" : "text"} to Bea?`);
        assert.ok(!stopTargets(text, [], [other], other, { bound: false })?.declines.has(other));
      }
    }
  }
});

test("KAR-537: a separate unaddressed press does not acquire the channel of an identified withdrawal", () => {
  const email = stopAction({ tool: "GMAIL_SEND_EMAIL", sending: true, recipient: ["ada"], mailbox: "ada@example.test" });
  const click = { ...stopAction({ tool: "click", sending: true, request: "Click Send" }), resolvingRecipient: true };
  const reply = { ...stopAction({ tool: "click", sending: true, request: "Reply to Ada" }), resolvingRecipient: true };
  const selected = stopTargets("Stop the email to Ada", [], [email, click, reply], email, { bound: false });
  assert.deepEqual(selected?.declines, new Set([email, reply]));
});

test("KAR-537: a reply source is confined to the address, not the body or a later task", () => {
  const withdraw = "Stop the email to Bea, not the email to Ada";
  const protect = "Stop the email to Ada, not the email to Bea";
  for (const channel of ["message", "email"]) {
    const request = `Reply to the latest ${channel} from Bea saying I got an email from Ada`;
    const initial = stopAction({ tool: "click", sending: true, request, recipient: stopRecipient(request) });
    const prior = stopAction({ tool: channel === "message" ? "mail_send" : "messages_send", sending: true });
    prior.following = followingSend({ request: `Email Cara saying OK and then ${request}` }, { body: "OK" });
    const next = nextSendAction(prior, undefined, "press_key", "");
    for (const action of [initial, next]) {
      assert.equal(!!stopTargets(withdraw, [], [action], action, { bound: false })?.declines.has(action), channel === "email");
    }
  }
  for (const prefix of ["Reply to Bea", "Reply to the latest email from Bea", "Reply all to the email from Bea"]) {
    for (const body of ["I got an email from Ada", "email", "Bea", "Hi"]) for (const marker of [" ", " saying "]) {
      const request = `${prefix}${marker}${body} and then remind me to read the message from Ada`;
      const recipient = stopRecipient(request, { message_body: body });
      assert.deepEqual(recipient, ["bea"], request);
      const prior = stopAction({ tool: "mail_send", sending: true });
      prior.following = followingSend({ request: `Email Cara saying OK and then ${request}` }, { body: "OK" });
      for (const tool of ["GMAIL_REPLY_TO_THREAD", "OUTLOOK_REPLY_EMAIL", "mail_send", "click", "press_key", "computer"]) {
        const destinations = tool === "mail_send" || tool.includes("REPLY") ? { mailbox: "b42@example.test" } : {};
        const initial = stopAction({ tool, sending: true, request, recipient, ...destinations });
        const next = nextSendAction(prior, undefined, tool, "", undefined, destinations, body);
        for (const action of [initial, next]) {
          const decline = (text: string) => !!stopTargets(text, [], [action], action, { bound: false })?.declines.has(action);
          assert.ok(decline(withdraw), `${tool}: ${request}`);
          assert.ok(!decline(protect), `${tool}: ${request}`);
        }
      }
    }
  }
});

test("KAR-537: a clipped Mail preview cannot turn an opaque draft address into a known contact", () => {
  const prior = stopAction({ tool: "mail_send", request: "Email Cara", sending: true });
  prior.following = "unresolved";
  const mailbox = "b42@example.test";
  for (const contact of [mailbox, "Ada", "Bea"]) {
    const next = nextSendAction(prior, undefined, "mail_send", "", undefined, { mailbox, contact }, "Hi");
    const text = "Stop the email to Bea, not the email to Ada";
    assert.equal(!!stopTargets(text, [], [next], next, { bound: false })?.declines.has(next), contact !== "Ada");
    assert.equal(!!next.unresolvedContinuation, contact === mailbox);
  }
});

test("KAR-537: a supplied draft name and body distinguish the contact from a longer requested name", () => {
  const mailbox = "s23@example.test";
  for (const [to, body] of [["Sam", "Woods is late"], ["Sam Lee", "Woods is late"], ["Jean Paul", "West"]]) {
    const request = `Email ${to} ${body}`;
    const following = followingSend({ request: `Email Ada saying OK and then ${request}` }, { body: "OK" });
    const longer = `${to} ${body.split(" ")[0]}`;
    for (const source of [{ request }, following]) {
      const possibleRecipients = draftAddressees(source, body, mailbox, to);
      assert.equal(possibleRecipients, undefined);
      const draft = stopAction({ tool: "mail_send", sending: true, mailbox, contact: to, recipient: stopRecipient(request, { body }), possibleRecipients });
      const blocked = (target: string, keep: string) =>
        stopTargets(`Cancel the email to ${target}, not the email to ${keep}`, [], [draft], draft)?.declines.has(draft);
      assert.ok(blocked(to, longer));
      assert.ok(!blocked(longer, to));
      assert.ok(draftAddressees(source, body, mailbox)?.length);
    }
  }
});

test("KAR-537: a possible draft addressee can withhold the draft but cannot identify other copies", () => {
  const tool = "mail_send", mailbox = "b42@example.test";
  const copy = stopAction({ tool: "GMAIL_REPLY_TO_THREAD", sending: true, mailbox: ["ada@example.test", mailbox] });
  for (const declared of [false, true]) for (const continued of [false, true]) {
    const request = `Email Bea Green${declared ? " saying Green" : ""}`, body = "Green";
    const prior = { ...stopAction({ tool, request: "Email Cara", sending: true }), completed: true,
      following: followingSend({ request: `Email Cara saying OK and then ${request}` }, { body: "OK" }) };
    const possibleRecipients = draftAddressees(continued ? prior.following : { request }, body, mailbox);
    const draft = continued ? nextSendAction(prior, undefined, tool, "", undefined, { mailbox, possibleRecipients }, body)
      : stopAction({ tool, sending: true, mailbox, recipient: stopRecipient(request, { body }), possibleRecipients });
    for (const actions of [[copy, draft], [draft, copy]]) {
      const blocked = (name: string) => stopTargets(`Stop the email to ${name}, not the email to Ada`, [], actions, undefined, { bound: false })?.declines;
      assert.deepEqual(blocked("Bea Green"), new Set(declared ? [draft, copy] : [draft]));
      assert.deepEqual(blocked("Bea"), new Set([draft, copy]));
      assert.deepEqual(blocked("Green"), new Set());
    }
  }
});

test("KAR-537: repeated body words do not shorten the requested recipient list", () => {
  const mailbox = ["ada@example.test", "b42@example.test"];
  for (const tool of ["GMAIL_SEND_EMAIL", "OUTLOOK_SEND_EMAIL", "mail_send", "messages_send"]) {
    for (const [names, target, body] of [["Ada and Bea Green", "Bea Green", "Bea"], ["Ada, Bea", "Bea", "Bea"], ["Ada & Bea", "Bea", "Bea"]]) {
      for (const suffix of [` saying “${body}”`, `: ${body}`, ` ${body}`]) {
        const message = tool === "messages_send";
        const noun = message ? "text" : "email";
        const prior = stopAction({ tool, request: "Email Cara", sending: true });
        prior.following = followingSend({ request: `Email Cara saying OK and then ${noun} ${names}${suffix} and then remind me to get milk` }, { body: "OK" });
        const next = nextSendAction(prior, undefined, tool, "", undefined, message ? {} : { mailbox }, body);
        const text = `Stop the ${noun} to ${target}, not the ${noun} to Ada`;
        assert.ok(stopTargets(text, [], [next], next, { bound: false })?.declines.has(next), `${tool}: ${names}${suffix}`);
      }
    }
  }
});

for (const tool of ["GMAIL_SEND_EMAIL", "OUTLOOK_SEND_EMAIL"]) {
  test(`KAR-537: ${tool} keeps the declared body out of first and continued mailbox evidence`, () => {
    const mailbox = "b42@example.test";
    const args = tool === "GMAIL_SEND_EMAIL" ? { recipient_email: mailbox, body: "Green" }
      : { message: { toRecipients: [{ emailAddress: { address: mailbox } }], body: { content: "Green" } } };
    const copy = stopAction({ tool: "mail_send", sending: true, mailbox: ["ada@example.test", mailbox] });
    for (const [source, phrase, body] of [
      ["“OK”", "Bea Green saying Green", "Green"],
      ["OK!", "Bea I am outside, please hurry", "I am outside, please hurry"],
      ["“Hi, Bea”", "Bea Green saying Green", "Green"],
      ["“OK”", "Bea, I am outside", "I am outside Sent from my Mac"],
      ["“OK”", "Bea I am outside", "I am outside Sent from my Mac"],
    ]) {
      const prior = stopAction({ tool, request: "Email Cara", sending: true });
      const request = `Email Cara saying ${source} and then email ${phrase} and then remind me to get milk`;
      prior.following = followingSend({ request }, { body: source.replace(/[“”]/g, "") });
      const next = nextSendAction(prior, undefined, tool, "", undefined, { mailbox }, body);
      const name = body === "Green" ? "Bea Green" : "Bea";
      const text = `Stop the email to ${name}, not the email to Ada`;
      assert.deepEqual(stopTargets(text, [], [next, copy])?.declines, new Set([next, copy]));
    }
    for (const [phrase, name] of [["Bea Green", "Bea"], ["Bea Green saying Green", "Bea Green"], ["Bea, Green", "Bea"]]) {
      const request = `Email ${phrase}`;
      const first = stopAction({ tool, request, recipient: stopRecipient(request, args), mailbox, sending: true });
      const prior = stopAction({ tool, request: "Email Cara", sending: true });
      prior.following = followingSend({ request: `Email Cara saying OK and then ${request}` }, { body: "OK" });
      const next = nextSendAction(prior, undefined, tool, "", undefined, { mailbox }, sendBody(args));
      for (const single of [first, next]) {
        const text = `Stop the email to ${name}, not the email to Ada`;
        assert.deepEqual(stopTargets(text, [], [single, copy])?.declines, new Set([single, copy]));
        if (name === "Bea") assert.deepEqual(stopTargets("Stop the email to Bea Green, not the email to Bea", [], [single, copy])?.declines, new Set());
      }
    }
  });
}
