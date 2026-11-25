import { createFileRoute } from "@tanstack/react-router";
import { Daylight } from "@/components/directions/daylight";
import daylightCss from "@/components/directions/daylight.css?url";
import { Midnight } from "@/components/directions/midnight";
import midnightCss from "@/components/directions/midnight.css?url";
import { Picker, usePicker } from "@/components/directions/picker";
import pickerCss from "@/components/directions/picker.css?url";

/* JARA-105 redesign pass: two directions for the landing page behind the
   prototype skill's picker. Not linked from the site and not indexed; the
   picked one replaces the home page, and this route goes. */
export const Route = createFileRoute("/directions")({
  head: () => ({
    meta: [
      { title: "Remy: landing page directions" },
      { name: "robots", content: "noindex, nofollow" },
    ],
    links: [daylightCss, midnightCss, pickerCss].map((href) => ({
      rel: "stylesheet",
      href,
    })),
  }),
  component: Directions,
});

const NAMES = ["Daylight", "Midnight"];

function Directions() {
  const { current, run, select, replay } = usePicker(NAMES.length);
  return (
    <>
      {current === 0 ? <Daylight key={run} /> : <Midnight key={run} />}
      <Picker
        names={NAMES}
        current={current}
        onSelect={select}
        onReplay={replay}
      />
    </>
  );
}
