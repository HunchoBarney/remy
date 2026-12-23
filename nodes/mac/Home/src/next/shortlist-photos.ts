import type { Shortlist, ShortlistPhoto } from "@/work/model"

function webp(data: string) {
  if (typeof data !== "string" || data.length > 128 * 1024 || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false
  const header = atob(data.slice(0, 16))
  return header.startsWith("RIFF") && header.endsWith("WEBP")
}

export function photoFor(option: Shortlist["options"][number], photos?: ShortlistPhoto[]) {
  if (!Array.isArray(photos) || photos.length > 3) return
  const { name, from, page, price, facts, link } = option
  if (!page.url.startsWith("https://") || (link?.kind === "product" && link.url !== page.url)) return
  if ((price && price.url !== page.url) || facts.some(({ url }) => url && url !== page.url)) return
  const matches = photos.filter((photo) => photo?.name === name && photo.from === from && photo.page === page.url)
  if (matches.length !== 1) return
  const { credit, webp: data } = matches[0]
  if (typeof credit !== "string" || credit.length > 160 || !credit.trim() || !webp(data)) return
  return { src: "data:image/webp;base64," + data, credit }
}
