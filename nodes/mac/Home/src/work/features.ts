import type { CoreCommand } from "../../../../../brain/src/core-contract"

export const CORE = "core.v1"
export const RUNNERS = "runners"
export const TELL = "run.tell"
export const STOP_PICKED = "run.stop.picked"
export const REMINDERS = "core.reminders.v1"
export const CONTACTS = "core.contacts"
export const DELETE = "core.delete"
export const PLAN = "plan.start"
export const FILES = "core.files.v1"

/** What a brain has to say it has before it can take `command`, for those not every brain with the core takes. */
export function neededBy(command: CoreCommand): string | undefined {
  const { op } = command
  if (op === "issue.comment.update" || op === "plan.manual") return op
  if (op === "run.tell") return TELL
  if (op === "plan.rename" || op === "thread.delete" || op === "project.delete" || (op === "plan.delete" && command.everything)) return DELETE
  if (op.startsWith("plan.")) return PLAN
  if (op.startsWith("file.")) return FILES
  return op.startsWith("contact.") ? CONTACTS : undefined
}
