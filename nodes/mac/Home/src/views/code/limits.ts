import type { CodeCommand } from "@/bridge/code"

/** What he typed in a command, with the most the Mac reads of it in bytes (HarnessCommand.swift). */
function typed(command: CodeCommand): [what: string, text: string | undefined, limit: number][] {
  switch (command.type) {
    case "send": case "message": return [["This message", command.text, 32_768]]
    case "answerQuestion": return Object.values(command.answers).flat().map(answer => ["This answer", answer, 8_192])
    case "commit": return [["The commit message", command.message, 16_384]]
    case "openPullRequest": return [["The title", command.title, 1_024], ["The description", command.body, 65_536]]
    case "saveSetup": return [["The install command", command.install, 4_096], ["The test command", command.test, 4_096]]
    case "branches": return [["This search", command.query, 256]]
    default: return []
  }
}

/**
 * Why a command is too long to send. The Mac can't read one that is, and answers as if it were gone, so it is
 * stopped here, where he can still shorten it.
 */
export function tooLong(command: CodeCommand): string | undefined {
  for (const [what, text = "", limit] of typed(command)) {
    const bytes = new TextEncoder().encode(text)
    if (bytes.length <= limit) continue
    const over = Math.max(1, text.length - new TextDecoder().decode(bytes.slice(0, limit)).length)
    return `${what} is about ${over.toLocaleString()} ${over === 1 ? "character" : "characters"} too long. Shorten it and try again.`
  }
}
