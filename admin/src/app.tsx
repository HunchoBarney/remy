import { motion, MotionConfig } from "motion/react";
import { Tabs } from "radix-ui";
import { useEffect, useState } from "react";
import { Toaster } from "sonner";
import type { Session } from "../shared/types.ts";
import { StepUpSheet } from "./components/step-up.tsx";
import { getSession } from "./lib/api.ts";
import { go, useRoute } from "./lib/route.ts";
import { RequestsView } from "./views/requests.tsx";
import { AuditView } from "./views/audit.tsx";
import { InboxView } from "./views/inbox.tsx";
import { InvitesView } from "./views/invites.tsx";
import { OverviewView } from "./views/overview.tsx";
import { PeopleView } from "./views/people.tsx";
import { ReservationsCard } from "./views/reservations.tsx";

const TABS = [
  ["overview", "Overview", OverviewView],
  ["requests", "Requests", RequestsView],
  ["people", "People", PeopleView],
  ["invites", "Invites", InvitesView],
  ["inbox", "Inbox", InboxView],
  ["audit", "Audit", AuditView],
] as const;
type Tab = (typeof TABS)[number][0];

export function App() {
  const route = useRoute();
  const tab: Tab = TABS.find(([id]) => id === route.tab)?.[0] ?? "overview";
  const [session, setSession] = useState<Session>();
  const [denied, setDenied] = useState(false);
  useEffect(() => {
    getSession().then(setSession, () => setDenied(true));
  }, []);
  if (denied) return <div className="grid min-h-dvh place-items-center text-[14px] text-muted">Not signed in</div>;

  return (
    <MotionConfig reducedMotion="user">
      <Tabs.Root value={tab} onValueChange={(value) => go(value)} className="mx-auto max-w-[1240px] px-4 pb-16 sm:px-6">
        <header className="sticky top-0 z-30 -mx-4 flex flex-wrap items-center gap-x-6 gap-y-3 bg-bg/80 px-4 py-4 backdrop-blur-xl sm:-mx-6 sm:px-6">
          <div className="flex items-center gap-2.5">
            <img src="/logo.svg" width={26} height={26} alt="" />
            <span className="text-[15px] font-semibold tracking-[-0.01em]">Remy</span>
            <span className="text-[15px] text-faint">Admin</span>
          </div>
          <Tabs.List className="order-3 -mx-1 flex w-full gap-0.5 overflow-x-auto sm:order-none sm:w-auto" aria-label="Sections">
            {TABS.map(([id, label]) => (
              <Tabs.Trigger key={id} value={id} className="relative h-8 rounded-full px-3.5 text-[13px] font-medium text-muted transition-colors duration-150 hover:text-fg data-[state=active]:text-fg">
                {tab === id && <motion.span layoutId="tab" className="absolute inset-0 rounded-full bg-sunk ring-1 ring-line" transition={{ type: "spring", duration: 0.35, bounce: 0 }} />}
                <span className="relative">{label}</span>
              </Tabs.Trigger>
            ))}
          </Tabs.List>
          <div className="ml-auto text-[12px] text-muted">
            {session?.demo ? <span className="rounded-full bg-spend/12 px-2.5 py-1 font-medium text-spend">Preview · sample data</span> : session?.email}
          </div>
        </header>
        {TABS.map(([id, , View]) => (
          <Tabs.Content key={id} value={id} className="pt-2 outline-none">
            {id === "overview" && session?.reservationsAvailable && <ReservationsCard className="mb-3" />}
            <View />
          </Tabs.Content>
        ))}
      </Tabs.Root>
      <StepUpSheet />
      <Toaster position="bottom-center" toastOptions={{ className: "!rounded-[14px] !border-line !bg-raised !text-fg !font-sans" }} />
    </MotionConfig>
  );
}
