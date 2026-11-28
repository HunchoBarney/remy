import { Eye } from "@phosphor-icons/react";
import { clsx } from "clsx";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { Feedback, GazeDiagnostics, Inbox } from "../../shared/types.ts";
import { Button, Card, Empty, Loading, Pill } from "../components/ui.tsx";
import { describe, post, useResource } from "../lib/api.ts";
import { useRoute } from "../lib/route.ts";
import { RequestCard } from "./requests.tsx";
import { shortDay } from "../lib/format.ts";

const GAZE_LABELS: Record<string, string> = {
  camera_sessions: "sessions", frames: "frames", face_frames: "face frames", requests: "requests", unsure: "unsure", windows: "windows",
  regions: "regions", targets: "targets", badges: "badges", picks: "picks", nexts: "nexts", calibrations: "calibrations", calibration_failures: "failed calibrations",
};

function Gaze({ gaze }: { gaze: GazeDiagnostics }) {
  const flags = (["on", "buttons", "calibrated"] as const).filter((flag) => gaze[flag]);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px]">
      <Eye size={14} className="text-muted" aria-label="Gaze" />
      {gaze.camera && <Pill tone={gaze.camera === "allowed" ? "green" : "red"}>camera {gaze.camera}</Pill>}
      {flags.map((flag) => <Pill key={flag} tone="blue">{flag}</Pill>)}
      {gaze.sigma && <Pill>σ {gaze.sigma.map((n) => n.toFixed(1)).join(" / ")}°</Pill>}
      {Object.entries(gaze.counts ?? {}).map(([key, n]) => <Pill key={key}>{n.toLocaleString()} {GAZE_LABELS[key] ?? key}</Pill>)}
    </div>
  );
}

function Note({ note, focused, onRead, onRequest }: { note: Feedback; focused: boolean; onRead: () => void; onRequest: (id: string) => void }) {
  return (
    <li id={`feedback-${note.id}`} className={clsx("relative border-b border-line px-5 py-4 transition-colors duration-500 last:border-0", focused && "bg-ok/6")}>
      {!note.read && <span className="absolute top-[22px] left-2 size-1.5 rounded-full bg-ok" aria-label="Unread" />}
      {/* React escapes text: tester feedback never becomes markup. */}
      <p className={clsx("whitespace-pre-wrap break-words text-[14px] leading-[21px]", note.read && "text-muted")}>{note.text}</p>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted">
        <span>{[note.person, shortDay(note.day), note.version && `v${note.version}${note.build ? ` (${note.build})` : ""}`, note.os].filter(Boolean).join(" · ")}</span>
        {note.requestIds?.map((id) => (
          <button key={id} type="button" className="font-medium text-ok hover:opacity-80" onClick={() => onRequest(id)}>Attached request</button>
        ))}
        {!note.read && <button type="button" className="ml-auto font-medium text-muted hover:text-fg" onClick={onRead}>Mark read</button>}
      </div>
      {note.gaze && <Gaze gaze={note.gaze} />}
    </li>
  );
}

export function InboxView() {
  const { data, error, reload } = useResource<Inbox>("/api/inbox");
  const { params } = useRoute();
  const focus = params.get("id");
  const [request, setRequest] = useState<{ id: string; home?: string }>();
  const [fresh, setFresh] = useState<Set<string>>();
  useEffect(() => {
    if (!data?.newCrashes || fresh) return;
    setFresh(new Set(data.newCrashes));
    if (data.newCrashes.length) post("/api/crashes/seen", { ids: data.newCrashes }).catch(() => undefined);
  }, [data, fresh]);
  useEffect(() => {
    if (data && focus) document.getElementById(`feedback-${focus}`)?.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [data, focus]);
  if (!data) return <Loading error={error} retry={reload} />;
  const withGaze = data.feedback.filter((note) => note.gaze).length;
  const unread = data.feedback.filter((note) => !note.read).map((note) => note.id);
  const read = (ids: string[]) => post("/api/feedback/read", { ids }).then(reload, (failure) => toast.error(describe(failure)));
  return (
    <div className="grid items-start gap-3 lg:grid-cols-3">
      <Card
        title={<>Feedback · {data.feedback.length}{unread.length ? <span className="font-normal text-muted"> · {unread.length} unread</span> : null}</>}
        aside={<span className="flex items-center gap-3">{withGaze ? `${withGaze} with gaze diagnostics` : null}{unread.length > 0 && <Button onClick={() => read(unread)}>Mark all read</Button>}</span>}
        className="lg:col-span-2"
      >
        <ul className="mt-3 border-t border-line">
          {data.feedback.map((note) => <Note key={note.id} note={note} focused={note.id === focus} onRead={() => read([note.id])} onRequest={(id) => setRequest({ id, home: note.home })} />)}
        </ul>
        {!data.feedback.length && <Empty>No feedback yet</Empty>}
      </Card>
      <Card title={`Crash reports · ${data.crashes.length}`} aside="30 days">
        <ul className="mt-3 border-t border-line">
          {data.crashes.map((crash) => (
            <li key={crash.id} className="flex items-center justify-between gap-3 border-b border-line px-5 py-3 text-[13px] last:border-0">
              <span className="flex items-center gap-2">{shortDay(crash.day)}{fresh?.has(crash.id) && <Pill tone="red">New</Pill>}</span>
              <span className="text-muted">{crash.version ? `v${crash.version}` : "—"} · {Math.round(crash.bytes / 1024)} KB</span>
            </li>
          ))}
        </ul>
        {!data.crashes.length && <Empty>No crashes</Empty>}
      </Card>
      {request && <RequestCard key={`${request.home} ${request.id}`} id={request.id} home={request.home} onClose={() => setRequest(undefined)} />}
    </div>
  );
}
