import { initAdvancedSearch } from "fumadocs-core/search/server";
import { guides } from "@/lib/docs";

export type DocsResult = {
  key: string;
  href: string;
  label: string;
  snippet?: string;
};

const server = initAdvancedSearch({
  indexes: guides.map((g) => ({
    id: g.slug,
    title: g.title,
    description: g.description,
    url: g.href,
    structuredData: g.structuredData,
  })),
});

const plain = (text: string) =>
  text
    .replace(/<\/?mark>/g, "")
    .replace(/\*\*/g, "")
    .trim();

const terms = (query: string) =>
  query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1)
    .map((t) => (t.length > 4 ? t.replace(/s$/, "") : t));

const count = (text: string, words: string[]) => {
  const lower = text.toLowerCase();
  return words.reduce((n, w) => n + (lower.split(w).length - 1), 0);
};

type Section = {
  href: string;
  label: string;
  order: number;
  score: number;
  snippet?: string;
};

/**
 * Searches the public guide text in the browser with Fumadocs' index (titles,
 * intros, headings and paragraphs); nothing leaves the page. The index finds
 * the matching sections; they are then ordered so a guide whose title or
 * headings name the topic comes first, and each guide's sections stay in
 * reading order.
 */
export async function searchDocs(query: string): Promise<DocsResult[]> {
  const q = query.trim();
  if (!q) return [];
  const words = terms(q);
  const hits = await server.search(q);
  const pages = new Map<
    string,
    {
      guide: (typeof guides)[number];
      first: number;
      sections: Map<string, Section>;
    }
  >();
  hits.forEach((hit, rank) => {
    const [path, hash] = hit.url.split("#");
    const guide = guides.find((g) => g.href === path);
    if (!guide) return;
    const page = pages.get(path) ?? { guide, first: rank, sections: new Map() };
    pages.set(path, page);
    if (!hash) return;
    if (page.sections.has(hash)) return;
    const headings = guide.structuredData.headings;
    const heading = headings.find((h) => h.id === hash);
    if (!heading) return;
    const body = guide.structuredData.contents
      .filter((c) => c.heading === hash)
      .map((c) => c.content)
      .join(" ");
    const text = hit.type === "text" ? plain(hit.content) : undefined;
    page.sections.set(hash, {
      href: hit.url,
      label: `${guide.title} · ${plain(heading.content)}`,
      order: headings.indexOf(heading),
      score: count(body, words) + 5 * count(heading.content, words),
      snippet: text ?? plain(body).slice(0, 160),
    });
  });

  const ranked = [...pages.values()].map((page) => {
    const sections = [...page.sections.values()].sort(
      (a, b) => a.order - b.order,
    );
    const titled = count(page.guide.title, words) > 0;
    const best = Math.max(0, ...sections.map((s) => s.score));
    return { page, sections, titled, score: (titled ? 100 : 0) + best };
  });
  ranked.sort((a, b) => b.score - a.score || a.page.first - b.page.first);

  const rows: DocsResult[] = [];
  for (const { page, sections, titled } of ranked) {
    if (titled || sections.length === 0)
      rows.push({
        key: page.guide.href,
        href: page.guide.href,
        label: page.guide.title,
        snippet: page.guide.description,
      });
    for (const s of sections)
      rows.push({
        key: s.href,
        href: s.href,
        label: s.label,
        snippet: s.snippet,
      });
  }
  return rows.slice(0, 8);
}
