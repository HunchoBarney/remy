import type { ReactNode } from "react";

/* Stand-in scenes for the demo windows until the real recordings land
   (JARA-83). Each is a still picture of the app the demo happens in, drawn
   at one design size and scaled with the window (every length is in em off
   a container-relative font size). A scene's script lists, step by step,
   what Remy's agent touches and what changes when it does; the agent cursor
   carries it out, and without one the scene plays on its own. */

/** One thing the agent does: point at `hit` (a data-hit inside the scene),
 * click it or just read it, and the scene gains `fx`. With no hit, the
 * change happens on its own. */
export type Act = {
  fx: string;
  hit?: string;
  click?: boolean;
  /** Where on the target the tip lands, as fractions of its box. */
  at?: [number, number];
};
export type Scene = {
  script: Act[][];
  View: (p: { fx: Set<string> }) => ReactNode;
};

function Av({ c, children }: { c: string; children: string }) {
  return (
    <i className="sc-av" style={{ background: c }}>
      {children}
    </i>
  );
}

function Mark() {
  return <img className="sc-mark" src="/logo.svg" alt="" />;
}

function File({ name, note }: { name: string; note?: string }) {
  return (
    <span className="sc-file sc-new">
      <i>{name.split(".").pop()}</i>
      <b>{name}</b>
      {note && <small>{note}</small>}
    </span>
  );
}

function Mail({
  children,
  box = "Inbox",
}: {
  children: ReactNode;
  box?: string;
}) {
  return (
    <div className="sc sc-mail">
      <nav className="sc-side">
        {["Inbox", "Starred", "Sent", "Drafts"].map((b) => (
          <span key={b} className={b === box ? "on" : undefined}>
            {b}
            {b === "Inbox" && <em>3</em>}
          </span>
        ))}
      </nav>
      <div className="sc-main">{children}</div>
    </div>
  );
}

function Msg({
  who,
  c,
  when,
  children,
}: {
  who: string;
  c: string;
  when: string;
  children: ReactNode;
}) {
  return (
    <div className="sc-msg">
      <Av c={c}>{who[0]}</Av>
      <div>
        <p className="sc-who">
          <b>{who}</b>
          <span>{when}</span>
        </p>
        <p>{children}</p>
      </div>
    </div>
  );
}

const on = (fx: Set<string>, k: string, cls: string) =>
  fx.has(k) ? `${cls} on` : cls;

const nudge: Scene = {
  script: [
    [{ hit: "due", fx: "seen", at: [0.3, 0.6] }],
    [{ hit: "reply", fx: "draft", click: true }],
    [{ hit: "send", fx: "sent", click: true }],
  ],
  View: ({ fx }) => (
    <Mail>
      <div className="sc-subj">
        <b>Lease renewal for 2026</b>
        <span className={on(fx, "seen", "sc-flag")} data-hit="due">
          Waiting 4 days · due Mon
        </span>
      </div>
      <Msg who="Dana Whitfield" c="#d9822b" when="Fri, Nov 21">
        Attached is the renewal. Please sign by Monday so I can file it.
      </Msg>
      <File name="Lease-renewal-2026.pdf" />
      {fx.has("sent") ? (
        <p className="sc-sent sc-new">Sent to Dana · just now</p>
      ) : fx.has("draft") ? (
        <div className="sc-compose sc-new">
          <p>
            Hi Dana, it’s signed and attached. Thanks for the nudge, and sorry
            for the wait.
          </p>
          <button
            type="button"
            tabIndex={-1}
            className="sc-btn dark"
            data-hit="send"
          >
            Send
          </button>
        </div>
      ) : (
        <button type="button" tabIndex={-1} className="sc-btn" data-hit="reply">
          Reply
        </button>
      )}
    </Mail>
  ),
};

const promise: Scene = {
  script: [
    [{ hit: "promise", fx: "seen", at: [0.3, 0.6] }],
    [{ fx: "remind" }, { hit: "open", fx: "compose", click: true }],
    [
      { hit: "attach", fx: "file", click: true },
      { hit: "send", fx: "ask", click: true },
    ],
  ],
  View: ({ fx }) => (
    <Mail>
      {fx.has("remind") && (
        <div className="sc-remy sc-new">
          <Mark />
          <span>
            <b>It’s Friday.</b> You told Priya you’d send the deck.
          </span>
          <button
            type="button"
            tabIndex={-1}
            className="sc-btn dark"
            data-hit="open"
          >
            Reply
          </button>
        </div>
      )}
      <div className="sc-subj">
        <b>Q4 review deck</b>
      </div>
      <Msg who="Priya Raman" c="#8a63d2" when="Tue">
        Could you send me the deck before Monday’s review?
      </Msg>
      <Msg who="You" c="#507eec" when="Tue">
        <span className={on(fx, "seen", "sc-hl")} data-hit="promise">
          Yes! I’ll send it on Friday.
        </span>
      </Msg>
      {fx.has("compose") && (
        <div className="sc-compose sc-new">
          <p>Hi Priya, here’s the deck for Monday.</p>
          <div className="sc-row">
            {fx.has("file") ? (
              <File name="Q4-review.key" note="from Downloads" />
            ) : (
              <button
                type="button"
                tabIndex={-1}
                className="sc-btn"
                data-hit="attach"
              >
                Attach
              </button>
            )}
            {fx.has("ask") ? (
              <span className="sc-ask sc-new">
                <Mark />
                Send it to Priya?
              </span>
            ) : (
              <button
                type="button"
                tabIndex={-1}
                className="sc-btn dark"
                data-hit="send"
              >
                Send
              </button>
            )}
          </div>
        </div>
      )}
    </Mail>
  ),
};

const PARAS = [
  "Thank you for applying to the spring term.",
  "Your file is complete apart from one form.",
  "Orientation dates will follow in January.",
  "Housing opens to new students in March.",
  "Questions about fees go to the bursar.",
];
const WEEK: [string, number, [string, number, number][]][] = [
  ["Mon", 8, [["Standup", 0.12, 0.1]]],
  ["Tue", 9, [["Design sync", 0.4, 0.16]]],
  [
    "Wed",
    10,
    [
      ["Standup", 0.12, 0.1],
      ["Gym", 0.62, 0.14],
    ],
  ],
  ["Thu", 11, [["1:1 Sam", 0.3, 0.12]]],
  ["Fri", 12, [["Standup", 0.12, 0.1]]],
];

const deadline: Scene = {
  script: [
    [{ hit: "due", fx: "seen", at: [0.35, 0.6] }],
    [{ hit: "due", fx: "added", click: true, at: [0.5, 0.6] }],
    [{ hit: "event", fx: "open", click: true, at: [0.35, 0.5] }],
  ],
  View: ({ fx }) => (
    <div className="sc sc-split">
      <div className="sc-pane">
        <div className="sc-subj">
          <b>Your application: next steps</b>
        </div>
        <p className="sc-from">Office of Admissions</p>
        {PARAS.map((p) => (
          <p key={p} className="sc-para">
            {p}
          </p>
        ))}
        <p className="sc-para">
          The aid form is{" "}
          <span className={on(fx, "seen", "sc-hl")} data-hit="due">
            due December 12 at 5 pm
          </span>
          .
        </p>
      </div>
      <div className="sc-pane sc-cal">
        <p className="sc-cal-head">
          <b>December</b>
          <span>Week 50</span>
        </p>
        <div className="sc-week">
          {WEEK.map(([d, n, evs]) => (
            <div key={d} className="sc-day">
              <em>
                {d} <b>{n}</b>
              </em>
              {evs.map(([t, y, h]) => (
                <span
                  key={t + y}
                  className="sc-ev"
                  style={{ top: `${y * 100}%`, height: `${h * 100}%` }}
                >
                  {t}
                </span>
              ))}
              {n === 12 && fx.has("added") && (
                <span
                  className={on(fx, "open", "sc-ev sc-ev-new sc-new")}
                  style={{ top: "62%", height: "16%" }}
                  data-hit="event"
                >
                  Aid form due
                </span>
              )}
            </div>
          ))}
        </div>
        {fx.has("open") && (
          <div className="sc-pop sc-new">
            <b>Aid form due</b>
            <span>Fri, Dec 12 · 5 pm</span>
            <u>admissions.example.edu/aid-form</u>
          </div>
        )}
      </div>
    </div>
  ),
};

const meeting: Scene = {
  script: [
    [{ hit: "doc", fx: "busy", at: [0.55, 0.5] }],
    [{ hit: "join", fx: "call", click: true }],
    [{ hit: "prep", fx: "prep", click: true }],
  ],
  View: ({ fx }) =>
    fx.has("call") ? (
      <div className={fx.has("prep") ? "sc sc-call with-doc" : "sc sc-call"}>
        <div className="sc-stage">
          <div className="sc-tiles">
            {[
              ["Sam", "#507eec"],
              ["Priya", "#8a63d2"],
              ["Alex", "#2f9e72"],
              ["Jordan", "#d9822b"],
            ].map(([n, c]) => (
              <span key={n} className="sc-tile">
                <Av c={c}>{n[0]}</Av>
                <small>{n}</small>
              </span>
            ))}
          </div>
          <div className="sc-bar">
            <span>Mute</span>
            <span>Video</span>
            <button
              type="button"
              tabIndex={-1}
              className="sc-btn"
              data-hit="prep"
            >
              Prep doc
            </button>
            <span className="sc-leave">Leave</span>
          </div>
        </div>
        {fx.has("prep") && (
          <div className="sc-doc sc-new">
            <b>Design review prep</b>
            <p>Onboarding: permissions screen copy</p>
            <p>Open question: Home window density</p>
            <p>Decide: beta invite wording</p>
          </div>
        )}
      </div>
    ) : (
      <div className="sc sc-docapp">
        <div className={on(fx, "busy", "sc-doc")} data-hit="doc">
          <b>Q1 plan, draft</b>
          <p>Ship the beta to the first hundred Macs.</p>
          <p>Measure how often people say “Hey Remy” each day.</p>
          <p>
            Hire a second designer
            <i className="sc-caret" />
          </p>
        </div>
        <div className="sc-toast">
          <span>
            <b>Remy design review</b>
            <small>Starts in 9 min · Zoom</small>
          </span>
          <button
            type="button"
            tabIndex={-1}
            className="sc-btn dark"
            data-hit="join"
          >
            Join
          </button>
        </div>
      </div>
    ),
};

const text: Scene = {
  script: [
    [{ hit: "eknoor", fx: "pick", click: true }],
    [{ fx: "draft" }, { hit: "draft", fx: "read", at: [0.3, 0.5] }],
    [{ hit: "send", fx: "sent", click: true, at: [0.5, 0.5] }],
  ],
  View: ({ fx }) => (
    <div className="sc sc-msgs">
      <nav className="sc-list">
        <span className="sc-search">{fx.has("pick") ? "Eknoor" : "Eknor"}</span>
        <span className="sc-chat">
          <Av c="#9aa3ad">E</Av>
          <span>
            <b>Ekon Plumbing</b>
            <small>Invoice attached</small>
          </span>
        </span>
        <span className={on(fx, "pick", "sc-chat")} data-hit="eknoor">
          <Av c="#2f9e72">E</Av>
          <span>
            <b>Eknoor Singh</b>
            <small>Ok see you at 7!</small>
          </span>
        </span>
      </nav>
      <div className="sc-thread">
        {fx.has("pick") && (
          <>
            <p className="sc-to">Eknoor Singh</p>
            <p className="sc-in">Ok see you at 7!</p>
            {fx.has("sent") && (
              <p className="sc-out sc-new">
                Running late, there in 15.
                <small>Delivered</small>
              </p>
            )}
            {fx.has("read") && !fx.has("sent") && (
              <span className="sc-ask sc-new">
                <Mark />
                “Running late, there in 15.” Send it?
              </span>
            )}
            <div className="sc-input">
              <span data-hit="draft">
                {fx.has("draft") && !fx.has("sent")
                  ? "Running late, there in 15."
                  : "iMessage"}
              </span>
              <button
                type="button"
                tabIndex={-1}
                className="sc-send"
                data-hit="send"
              >
                ↑
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  ),
};

const across: Scene = {
  script: [
    [{ hit: "pdf", fx: "found", click: true }],
    [{ hit: "taxes", fx: "saved", click: true }],
    [{ fx: "remind" }, { hit: "rem", fx: "seen", at: [0.3, 0.5] }],
  ],
  View: ({ fx }) => (
    <div className="sc sc-split">
      <div className="sc-pane">
        <div className="sc-subj">
          <b>Invoice #2041</b>
        </div>
        <p className="sc-from">Acme Studio</p>
        <p className="sc-para">
          Thanks for your business. Payment is due Friday.
        </p>
        <span className={on(fx, "found", "sc-file")} data-hit="pdf">
          <i>pdf</i>
          <b>Acme-invoice-2041.pdf</b>
        </span>
      </div>
      <div className="sc-pane sc-finder">
        <p className={on(fx, "saved", "sc-path")} data-hit="taxes">
          Documents › <b>Taxes</b>
        </p>
        {["2025 W-2.pdf", "Donations.pdf", "Receipts"].map((f) => (
          <p key={f} className="sc-fil">
            {f}
          </p>
        ))}
        {fx.has("saved") && (
          <p className="sc-fil sc-new">
            <b>Acme-invoice-2041.pdf</b>
          </p>
        )}
      </div>
      {fx.has("remind") && (
        <div className={on(fx, "seen", "sc-toast sc-new")} data-hit="rem">
          <span>
            <b>Reminders</b>
            <small>Pay the Acme invoice · Friday</small>
          </span>
        </div>
      )}
    </div>
  ),
};

export const SCENES: Record<string, Scene> = {
  nudge,
  promise,
  deadline,
  meeting,
  text,
  "across-apps": across,
};
