// Remy's footer, adapted from Pin UI · Blocx · CareMetric Footer · https://www.pinui.xyz/blocx/caremetric-footer
// Installed with the shadcn CLI from https://www.pinui.xyz/r/blocx/caremetric-footer.json.
// Changed for Remy: Remy's links (from site.config), lockup and mark, the
// hero's Dither as the panel texture, Open Runde in place of Geist, no
// <main>, and it renders in its final state so it reads the same with or
// without script.
"use client";

import { useEffect, useState } from "react";
import { DitherBand } from "@/components/dither-band";
import { CursorToggle } from "@/components/cursor-toggle";
import { PauseButton } from "@/components/remy/motion-pause";
import {
  type CharacterState,
  RemyCharacter,
} from "@/components/remy/remy-character";
import { siteConfig } from "@/site.config";
import "./remy-footer.css";

const LOGO = "/lockup.svg";

/** live: the real animated Remy (the app's buddy) in place of the still logo. */
export default function RemyFooter({ live = false }: { live?: boolean }) {
  const [mood, setMood] = useState<CharacterState>("done");
  useEffect(() => {
    if (!live) return;
    const t = setTimeout(() => setMood("idle"), 1100);
    return () => clearTimeout(t);
  }, [live]);
  return (
    <div className="rf-page">
      <footer className="rf" aria-label="Remy">
        <div className="rf__panel">
          <DitherBand live={live} defer />
        </div>

        <div className="rf__stage">
          <a href="/" className="rf__brand" aria-label="Remy home">
            {live ? (
              <span className="rf__lockup">
                <RemyCharacter
                  size={67}
                  state={mood}
                  className="rf__lockup-mark"
                />
                <span className="rf__lockup-word">Remy</span>
              </span>
            ) : (
              <img
                src={LOGO}
                alt="Remy"
                width={204}
                height={67}
                draggable={false}
              />
            )}
          </a>

          <nav className="rf__cols" aria-label="Footer">
            {siteConfig.footer.map((col) => (
              <div key={col.title} className="rf__col">
                <h2 className="rf__heading">{col.title}</h2>
                <ul className="rf__list">
                  {col.links.map(({ label, href }) => (
                    <li key={label}>
                      <a className="rf__link" href={href}>
                        {label}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>

          <div className="rf__copy">
            <p>
              © 2026 Remy. App names are trademarks of their owners; Remy isn’t
              affiliated with them.
            </p>
            <CursorToggle className="rf__cursor" />
            <PauseButton className="rf__cursor" />
          </div>

          {/* giant mark bleeding off the bottom edge */}
          <svg className="rf__mark" viewBox="0 0 1440 354" aria-hidden>
            {!live && (
              <image href="/logo.svg" x={60} y={20} width={330} height={330} />
            )}
            <text
              x={420}
              y={330}
              className="rf__mark-shape rf__mark-word"
              onPointerDown={(event) => {
                if (event.pointerType === "touch")
                  event.currentTarget.setAttribute("data-touch-press", "");
              }}
              onPointerUp={(event) =>
                event.currentTarget.removeAttribute("data-touch-press")
              }
              onPointerCancel={(event) =>
                event.currentTarget.removeAttribute("data-touch-press")
              }
              onLostPointerCapture={(event) =>
                event.currentTarget.removeAttribute("data-touch-press")
              }
            >
              Remy
            </text>
          </svg>
          {live && (
            <svg
              className="rf__mark rf__mark--live"
              viewBox="0 0 1440 354"
              aria-hidden
            >
              <RemyCharacter x={60} y={20} size={330} state={mood} />
            </svg>
          )}
        </div>
      </footer>
    </div>
  );
}
