// Remy's footer, adapted from Pin UI · Blocx · CareMetric Footer · https://www.pinui.xyz/blocx/caremetric-footer
// Installed with the shadcn CLI from https://www.pinui.xyz/r/blocx/caremetric-footer.json.
// Changed for Remy: Remy's links, lockup and mark (the logo pops in, the
// wordmark rises, as the original blobs and wordmark did), the Gradient Lab
// export as the panel texture, Open Runde in place of Geist, and no <main>.
"use client";

import { motion, type Variants } from "motion/react";
import { useEffect, useState } from "react";
import {
  type CharacterState,
  RemyCharacter,
} from "@/components/remy/remy-character";
import "./remy-footer.css";

/**
 * Remy's footer: a soft tinted panel with a giant Remy mark.
 *
 * A rounded panel rises into place, tinted by a gradient texture under a hue
 * wash; the logo and four columns of links fade in on a stagger, and the
 * Remy mark (the logo and the wordmark, set huge) pops in and bleeds
 * off the bottom edge. Figma's coordinates hold on desktop; below 1200px it
 * becomes a flowing layout, and on a phone the links fold to two columns.
 */

const LOGO = "/lockup.svg";
const TEXTURE = "/media/gradient-lab.webp";

const EASE_OUT = [0.16, 1, 0.3, 1] as const;

const COLUMNS: { title: string; links: [string, string][] }[] = [
  {
    title: "Product",
    links: [
      ["Demos", "#demos"],
      ["Features", "/features"],
      ["Devices", "/devices"],
      ["Join the waitlist", "/#waitlist"],
      ["Request a beta invite", "/#join"],
      ["Download", "/download"],
    ],
  },
  {
    title: "Help",
    links: [
      ["FAQ", "/faq"],
      ["Support", "/support"],
      ["Download", "/download"],
    ],
  },
  {
    title: "Legal",
    links: [
      ["Privacy", "/privacy"],
      ["Terms", "/terms"],
      ["Acceptable use", "/acceptable-use"],
    ],
  },
];

const fade: Variants = {
  hidden: { opacity: 0, y: 14, filter: "blur(6px)" },
  show: (delay: number) => ({
    opacity: 1,
    y: 0,
    filter: "blur(0px)",
    transition: { duration: 0.8, ease: EASE_OUT, delay },
  }),
};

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
        {/* the rounded panel rises into place */}
        <motion.div
          className="rf__panel"
          initial={{ y: 80, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ duration: 1.2, ease: EASE_OUT }}
        >
          {/* Figma's background: #f1f2ef, the gradient texture at 59%, then a hue wash that turns it green */}
          <img className="rf__texture" src={TEXTURE} alt="" draggable={false} />
          <span className="rf__hue" aria-hidden />
        </motion.div>

        <div className="rf__stage">
          <motion.a
            href="/"
            className="rf__brand"
            aria-label="Remy home"
            variants={fade}
            initial="hidden"
            animate="show"
            custom={0.35}
          >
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
          </motion.a>

          <nav className="rf__cols" aria-label="Footer">
            {COLUMNS.map((col, ci) => (
              <div key={col.title} className="rf__col">
                <motion.h2
                  className="rf__heading"
                  variants={fade}
                  initial="hidden"
                  animate="show"
                  custom={0.45 + ci * 0.08}
                >
                  {col.title}
                </motion.h2>
                <ul className="rf__list">
                  {col.links.map(([l, href], li) => (
                    <motion.li
                      key={l}
                      variants={fade}
                      initial="hidden"
                      animate="show"
                      custom={0.52 + ci * 0.08 + li * 0.045}
                    >
                      <a className="rf__link" href={href}>
                        {l}
                      </a>
                    </motion.li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>

          <motion.p
            className="rf__copy"
            variants={fade}
            initial="hidden"
            animate="show"
            custom={0.95}
          >
            © 2026 Remy. App names are trademarks of their owners; Remy isn’t
            affiliated with them.
          </motion.p>

          {/* giant mark bleeding off the bottom edge: blobs pop in, the wordmark rises */}
          <svg className="rf__mark" viewBox="0 0 1440 354" aria-hidden>
            {!live && (
              <motion.image
                href="/logo.svg"
                x={60}
                y={20}
                width={330}
                height={330}
                style={{ transformBox: "fill-box", transformOrigin: "50% 50%" }}
                initial={{ scale: 0.4, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{
                  type: "spring",
                  stiffness: 140,
                  damping: 16,
                  delay: 0.7,
                }}
              />
            )}
            <motion.text
              x={420}
              y={330}
              className="rf__mark-shape rf__mark-word"
              initial={{ y: 120, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              transition={{ duration: 1.6, ease: EASE_OUT, delay: 0.9 }}
            >
              Remy
            </motion.text>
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
