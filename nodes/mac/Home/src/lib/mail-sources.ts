export function mailSourceLinks(sources: { url: string }[]): URL[] {
  const links = new Map<string, URL>()
  for (const { url } of sources) {
    if (!/^https:\/\/[^/]/i.test(url) || /[\s\\\u0000-\u001f\u007f]/u.test(url)) continue
    try {
      const parsed = new URL(url)
      if (!parsed.username && !parsed.password && parsed.hostname) links.set(parsed.href, parsed)
    } catch {
      continue
    }
  }
  return [...links.values()]
}
