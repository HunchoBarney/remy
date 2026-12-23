/** Connector tools arrive as their own ids, such as "GOOGLECALENDAR_EVENTS_LIST". These say the same in plain words. */
const apps: Record<string, string> = {
  gmail: "Gmail", googlecalendar: "Google Calendar", googledrive: "Google Drive", googledocs: "Google Docs", googlesheets: "Google Sheets", googletasks: "Google Tasks", googlemeet: "Google Meet",
  outlook: "Outlook", slack: "Slack", notion: "Notion", linear: "Linear", github: "GitHub", todoist: "Todoist", asana: "Asana", figma: "Figma", discord: "Discord", spotify: "Spotify", trello: "Trello", jira: "Jira", hubspot: "HubSpot", airtable: "Airtable", dropbox: "Dropbox", linkedin: "LinkedIn", youtube: "YouTube", microsoft_todo: "Microsoft To Do", ticktick: "TickTick", clickup: "ClickUp",
}
/** What an app is called, from its id. Apple's own to-dos come as "mac". */
export const appTitle = (slug: string) => slug === "mac" ? "Reminders" : apps[slug] ?? slug[0].toUpperCase() + slug.slice(1)
type Words = { doing: string; done: string; failed: string }
const reads: Words = { doing: "Checking", done: "Checked", failed: "Couldn’t check" }
const verbs: [RegExp, Words][] = [
  [/^(fetch|list|get|search|find|read|query|retrieve|lookup|count)(e?s)?$/, reads],
  [/^(send|reply|forward|post)(e?s)?$/, { doing: "Sending from", done: "Sent from", failed: "Couldn’t send from" }],
  [/^(create|add|insert|append|upload)s?$/, { doing: "Adding to", done: "Added to", failed: "Couldn’t add to" }],
  [/^(delete|remove|trash|archive|clear)s?$/, { doing: "Removing from", done: "Removed from", failed: "Couldn’t remove from" }],
  [/^(update|patch|edit|modify|move|rename|replace|set|complete|close|mark)s?$/, { doing: "Updating", done: "Updated", failed: "Couldn’t update" }],
]
const draft: Words = { doing: "Saving a draft in", done: "Saved a draft in", failed: "Couldn’t save a draft in" }
const other: Words = { doing: "Using", done: "Used", failed: "Couldn’t use" }

/** The first verb in the name says what the tool does. One without a verb we know is only "used", so a change never reads as a look. */
function words(tool: string, name?: string): { app: string; say: Words } {
  const [slug, ...rest] = tool.toLowerCase().split(/[_ ]+/)
  const say = rest.map((word) => verbs.find(([verb]) => verb.test(word))?.[1]).find(Boolean) ?? other
  const drafts = say.done === "Added to" && rest.includes("draft")
  return { app: name || appTitle(slug), say: drafts ? draft : say }
}

/** Remy's own tools that arrive as their id, such as "add_task: done". */
const own: Record<string, string> = { add_task: "Added a to-do", add_event: "Added to your calendar" }

const TOOL = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/

/** What Remy did, for the chip under an answer. Only a plain "done" reads as done: a step that stopped or got part of the way keeps the words that say so. */
export function actionWords(summary: string): { app?: string; text: string } {
  const tool = TOOL.exec(summary)
  if (!tool) {
    const text = summary.replace(/: done$/, "")
    return { text: own[text] ?? text.replace(/^[a-z]+(?:_[a-z]+)+(?=:|$)/, (id) => id[0].toUpperCase() + id.slice(1).replaceAll("_", " ")) }
  }
  const before = summary.slice(0, tool.index).trim()
  const after = summary.slice(tool.index + tool[0].length)
  const { app, say } = words(tool[0], before.replace(/: asked to$/, "") || undefined)
  const read = /^: read (\d+)/.exec(after)
  if (before.endsWith(": asked to")) return { app, text: `${say.doing} ${app}: asked you first` }
  if (read) return { app, text: `Read ${read[1]} in ${app}` }
  if (/^: failed/.test(after)) return { app, text: `${say.failed} ${app}` }
  if (/^: unconfirmed/.test(after)) return { app, text: `${say.doing} ${app}: not confirmed` }
  if (/^: done$/.test(after)) return { app, text: `${say.done} ${app}` }
  const how = after.replace(/^[:\s]+|[.\s]+$/g, "")
  return { app, text: `${say.doing} ${app}${how && `: ${how}`}` }
}

/** The step a run is on. The Brain names a connector's step by its tool, in lower case with spaces: "googlecalendar events list". */
export function stepWords(step: string): string {
  const tool = /^(?:Reading )?([a-z][a-z0-9]*)((?: [a-z0-9]+)+)$/.exec(step)
  if (!tool || !Object.hasOwn(apps, tool[1])) return TOOL.test(step) ? step.replace(TOOL, (id) => { const { app, say } = words(id); return `${say.doing} ${app}` }) : step
  const { app, say } = words(tool[1] + tool[2])
  return `${say.doing} ${app}`
}

/** A step in a shared conversation, whose title is the app and then its tool: "Google Calendar: events list". */
export function stepTitle(title: string, state: "started" | "done" | "failed"): string {
  const [, name, tool] = /^(?:Read all of )?([A-Z][\w ]*): ([a-z0-9 ]+)$/.exec(title) ?? []
  const slug = Object.keys(apps).find((one) => apps[one] === name)
  if (!slug) return title
  const { app, say } = words(slug + " " + tool)
  return `${say[({ started: "doing", done: "done", failed: "failed" } as const)[state]]} ${app}`
}

const SIGNED_OUT = /not connected|no (?:active )?connected account|\b401\b|unauthori[sz]ed|invalid_grant|(?:token|connection) (?:has |is )?(?:expired|inactive|been revoked)/i
const UNREACHED = /(?:n[’']t|not|no longer) (?:yet )?connected|\b(?:re)?connect (?:it|your|the)\b|signed (?:Remy |me )?out|sign in there/i

/** The app an answer needed and couldn't reach: the one whose tool said so, or the one its words name. */
export function missingApp({ text, actions = [] }: { text: string; actions?: { summary: string }[] }): { slug: string; name: string } | undefined {
  for (const { summary } of actions) {
    const [tool] = TOOL.exec(summary) ?? []
    if (!tool || !SIGNED_OUT.test(summary.split(": failed")[1] ?? "")) continue
    const slug = tool.split("_")[0].toLowerCase()
    return { slug, name: apps[slug] ?? words(tool, summary.slice(0, summary.indexOf(tool)).trim()).app }
  }
  if (!UNREACHED.test(text)) return undefined
  const found = Object.entries(apps).filter(([, name]) => new RegExp(`\\b${name}\\b`).test(text))
  return found.length === 1 ? { slug: found[0][0], name: found[0][1] } : undefined
}
