const WROTE = /^(?:on|le|am|el|il|em|op) .{4,200}(?:wrote|écrit|schrieb|escribió|scritto|escreveu|schreef)[^\n]{0,40}:\s*$/i
const RULE = /^\s*(?:-{2,}\s*original message\s*-{2,}|_{20,})\s*$/i

/** What someone wrote, apart from the earlier messages their app put underneath. Answers written between quoted lines stay whole. */
export function splitQuote(text: string): { words: string; quote: string } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n")
  const whole = { words: text.trimEnd(), quote: "" }
  const cut = (at: number) => {
    const words = lines.slice(0, at).join("\n").trimEnd()
    return words.trim() ? { words, quote: lines.slice(at).join("\n").trim() } : whole
  }
  for (let i = 0; i < lines.length; i++) {
    if (RULE.test(lines[i])) return cut(i)
    const intro = WROTE.test(lines[i]) ? 1 : WROTE.test(lines[i] + " " + (lines[i + 1] ?? "")) ? 2 : 0
    if (!intro && !lines[i].startsWith(">")) continue
    const rest = lines.slice(i + intro)
    if (rest.some((line) => line.startsWith(">")) && rest.every((line) => !line.trim() || line.startsWith(">"))) return cut(i)
  }
  return whole
}
