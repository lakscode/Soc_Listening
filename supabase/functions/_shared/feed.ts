// Minimal, dependency-free RSS 2.0 / Atom reader: enough for news, Reddit and blog feeds.
import { decodeEntities, stripHtml, unwrapCdata } from "./text.ts";

export interface FeedEntry {
  title: string;
  link: string;
  summary: string;
  author: string;
  published: string;
  sourceName: string;
}

const ITEM_RE = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;

function tag(block: string, names: string[]): string {
  for (const name of names) {
    const n = name.replace(":", "\\:");
    const m = new RegExp(`<${n}\\b[^>]*>([\\s\\S]*?)<\\/${n}\\s*>`, "i").exec(block);
    if (m && m[1].trim()) return unwrapCdata(m[1]).trim();
  }
  return "";
}

function link(block: string): string {
  const text = tag(block, ["link"]);
  if (text && !text.startsWith("<")) return decodeEntities(text).trim();
  // Atom: <link rel="alternate" href="…"/>; prefer rel=alternate, then a link without rel.
  const links = [...block.matchAll(/<link\b([^>]*?)\/?>/gi)].map((m) => m[1]);
  const attr = (attrs: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(attrs)?.[1];
  const pick = links.find((a) => attr(a, "rel") === "alternate") ?? links.find((a) => !attr(a, "rel")) ?? links[0];
  return pick ? decodeEntities(attr(pick, "href") ?? "") : tag(block, ["guid"]);
}

export function parseFeed(xml: string): FeedEntry[] {
  const out: FeedEntry[] = [];
  for (const m of xml.matchAll(ITEM_RE)) {
    const block = m[2];
    out.push({
      title: stripHtml(tag(block, ["title"])),
      link: link(block),
      summary: tag(block, ["description", "summary", "content:encoded", "content"]),
      author: stripHtml(tag(block, ["dc:creator", "author", "name"])),
      published: stripHtml(tag(block, ["pubDate", "published", "updated", "dc:date"])),
      sourceName: stripHtml(tag(block, ["source", "News:Source", "news:source"])),
    });
  }
  return out;
}

export function pageTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? stripHtml(m[1]) : "";
}
