import { isPicture, MAX_FILES, sized, type FileInfo } from "./files"
import type { Coder, Work } from "./model"

const MAX_READ_TEXT = 200 * 1024
/** Whether Remy and the bots that need no computer can open it. */
const reads = ({ type, size, text }: FileInfo) => isPicture(type) || (Boolean(text) && size <= MAX_READ_TEXT)
const cantYet = (coder: Coder) => `${coder.name} can’t take files yet. Update Remy there first.`
/** Why whoever gets these can't take them. `coder` is the computer it works on, if it needs one. */
export function unfit(files: readonly FileInfo[], coder?: Coder): string | undefined {
  if (!files.length) return undefined
  if (files.length > MAX_FILES) return `One message takes up to ${MAX_FILES} files.`
  if (coder) return coder.files ? undefined : cantYet(coder)
  const no = files.find((file) => !reads(file))
  return no && `Remy can’t open ${no.name} by itself. It reads pictures and text up to ${sized(MAX_READ_TEXT)}. An agent on a computer can take any file.`
}
/** The same for a goal, whose tasks can go to any of his computers. */
export function unfitGoal(files: readonly FileInfo[], work: Work): string | undefined {
  if (files.length > MAX_FILES) return unfit(files)
  return files.length && work.coders.length && !work.coders.some((c) => c.files) ? work.coders.length === 1 ? cantYet(work.coders[0]) : "None of your computers can take files yet. Update Remy on them first." : undefined
}
