import { Eye } from "@phosphor-icons/react";
import type { Feedback, GazeDiagnostics, Inbox } from "../../shared/types.ts";
import { Card, Empty, Loading, Pill } from "../components/ui.tsx";
import { useResource } from "../lib/api.ts";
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

function Note({ note }: { note: Feedback }) {
  return (
    <li className="border-b border-line px-5 py-4 last:border-0">
      {/* React escapes text: tester feedback never becomes markup. */}
      <p className="whitespace-pre-wrap break-words text-[14px] leading-[21px]">{note.text}</p>
      <div className="mt-2 text-[12px] text-muted">
        {[shortDay(note.day), note.version && `v${note.version}${note.build ? ` (${note.build})` : ""}`, note.os, note.requests ? `${note.requests} request${note.requests === 1 ? "" : "s"} attached` : undefined].filter(Boolean).join(" · ")}
      </div>
      {note.gaze && <Gaze gaze={note.gaze} />}
    </li>
  );
}

export function InboxView() {
  const { data, error, reload } = useResource<Inbox>("/api/inbox");
  if (!data) return <Loading error={error} retry={reload} />;
  const withGaze = data.feedback.filter((note) => note.gaze).length;
  return (
    <div className="grid items-start gap-3 lg:grid-cols-3">
      <Card title={`Feedback · ${data.feedback.length}`} aside={withGaze ? `${withGaze} with gaze diagnostics` : undefined} className="lg:col-span-2">
        <ul className="mt-3 border-t border-line">{data.feedback.map((note) => <Note key={note.id} note={note} />)}</ul>
        {!data.feedback.length && <Empty>No feedback yet</Empty>}
      </Card>
      <Card title={`Crash reports · ${data.crashes.length}`} aside="30 days">
        <ul className="mt-3 border-t border-line">
          {data.crashes.map((crash) => (
            <li key={crash.id} className="flex items-center justify-between gap-3 border-b border-line px-5 py-3 text-[13px] last:border-0">
              <span>{shortDay(crash.day)}</span>
              <span className="text-muted">{crash.version ? `v${crash.version}` : "—"} · {Math.round(crash.bytes / 1024)} KB</span>
            </li>
          ))}
        </ul>
        {!data.crashes.length && <Empty>No crashes</Empty>}
      </Card>
    </div>
  );
}
