import { Suspense } from "react"
import { retryableLazy, ViewBoundary } from "@/components/view-boundary"
import { MAIL_CAPABILITY, type MailHandOff } from "@/lib/mail"
import { useMailContext, useMailWaiting } from "@/lib/mail-context"
import { useRemyState } from "@/state"
import type { MailSlot } from "./shell"

const Folders = retryableLazy<{ kept: true }>(() => import("@/views/mail").then((m) => ({ default: m.MailSide })))
const Main = retryableLazy<{ folders: boolean } & MailHandOff>(() => import("@/views/mail").then((m) => ({ default: m.MailView })))

/** His Gmail as the new app's Mail area, loaded when he first opens it. */
export const mailSlot: MailSlot = {
  Side: () => <ViewBoundary><Suspense><Folders kept /></Suspense></ViewBoundary>,
  Main,
  useOn: () => useRemyState().features.includes(MAIL_CAPABILITY),
  useOpen: () => {
    const open = useMailContext()
    return open && { id: open.id, account: open.account, label: open.subject || "(No subject)", auto: open.auto }
  },
  useWaiting: useMailWaiting,
}
