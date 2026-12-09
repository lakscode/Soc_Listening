// A collection run: every enabled collector x every enabled keyword, then filter, dedupe and store.
// Storage is behind the Store interface so the logic is testable without Supabase.
import {
  BY_KEY, COLLECTORS, downloadFeed, type Collector, type Ctx, type Feed, type Item, matchFeed, missingConfig,
} from "./collectors.ts";
import { containsTerm, isExcluded, parseExcludes, sentiment } from "./text.ts";

export interface Keyword {
  id: number;
  term: string;
  exclude: string;
}

export interface Settings {
  retention_days: number;
  webhook_url: string;
}

export interface MentionRow {
  keyword_id: number;
  source: string;
  source_name: string;
  title: string;
  url: string;
  snippet: string;
  author: string;
  published_at: string | null;
  sentiment: number;
  sentiment_label: string;
  dedupe_key: string;
}

export interface Store {
  keywords(keywordId?: number | null): Promise<Keyword[]>;
  enabledSources(): Promise<Set<string>>;
  feeds(): Promise<Feed[]>;
  /** Insert, ignoring (keyword_id, dedupe_key) duplicates. Returns only the rows that were new. */
  insertMentions(rows: MentionRow[]): Promise<MentionRow[]>;
  settings(): Promise<Settings>;
  purgeOlderThan(days: number): Promise<void>;
  finishRun(runId: number, status: string, newMentions: number, summary: Summary): Promise<void>;
}

export type Summary = Record<string, { new: number; errors: string[] }>;

export function toRows(kw: Keyword, source: string, items: Item[], filterLocally: boolean): MentionRow[] {
  const excludes = parseExcludes(kw.exclude);
  const seen = new Set<string>();
  const out: MentionRow[] = [];
  for (const it of items) {
    if (!it.url || !/^https?:\/\//.test(it.url)) continue;
    const text = `${it.title ?? ""} ${it.snippet ?? ""}`;
    if (filterLocally && !containsTerm(text, kw.term)) continue;
    if (isExcluded(text, excludes)) continue;
    const key = it.dedupeKey ?? it.url;
    if (seen.has(key)) continue;
    seen.add(key);
    const s = sentiment(text);
    out.push({
      keyword_id: kw.id, source, source_name: it.sourceName ?? "", title: it.title || it.url, url: it.url,
      snippet: it.snippet ?? "", author: it.author ?? "", published_at: it.publishedAt ?? null,
      sentiment: s.score, sentiment_label: s.label, dedupe_key: key,
    });
  }
  return out;
}

function errMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return "Timed out";
    // fetch() network failures hide the reason (DNS, TLS, reset) in err.cause.
    const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
    if (err.message === "fetch failed" && cause) return `Network error: ${cause.code ?? cause.message ?? "unknown"}`;
    return err.message || err.name;
  }
  return String(err);
}

/** Small promise pool: at most `limit` tasks at once; tasks not started before the deadline are skipped. */
async function pool(tasks: Array<() => Promise<void>>, limit: number, deadline: number, onSkip: (i: number) => void) {
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      if (Date.now() > deadline) {
        onSkip(i);
        continue;
      }
      await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}

export interface RunOptions {
  runId: number;
  keywordId?: number | null;
  budgetMs?: number;
  concurrency?: number;
}

export async function runCollection(store: Store, ctx: Ctx, opts: RunOptions) {
  const summary: Summary = {};
  const newRows: MentionRow[] = [];
  const keywordTerms = new Map<number, string>();
  const record = (source: string, added = 0, error?: string) => {
    const s = (summary[source] ??= { new: 0, errors: [] });
    s.new += added;
    if (error && !s.errors.includes(error) && s.errors.length < 10) s.errors.push(error);
  };
  let status = "ok";

  try {
    const [keywords, enabled] = await Promise.all([store.keywords(opts.keywordId), store.enabledSources()]);
    keywords.forEach((k) => keywordTerms.set(k.id, k.term));
    const active = COLLECTORS.filter((c) => enabled.has(c.key) && missingConfig(c, ctx.env).length === 0);

    const store_ = async (kw: Keyword, col: Collector, items: Item[]) => {
      const added = await store.insertMentions(toRows(kw, col.key, items, col.filterLocally ?? false));
      newRows.push(...added);
      record(col.key, added.length);
    };

    const tasks: Array<() => Promise<void>> = [];
    const labels: string[] = [];
    for (const col of active) {
      if (col.key === "web") {
        if (!keywords.length) continue;
        for (const feed of await store.feeds()) {
          labels.push("web");
          tasks.push(async () => {
            let body: string;
            try {
              body = await downloadFeed(ctx, feed);
            } catch (err) {
              record("web", 0, `${feed.name}: ${errMessage(err)}`);
              return;
            }
            for (const kw of keywords) await store_(kw, col, await matchFeed(feed, body, kw.term));
          });
        }
      } else {
        for (const kw of keywords) {
          labels.push(col.key);
          tasks.push(async () => {
            let items: Item[];
            try {
              items = await col.search(ctx, kw.term);
            } catch (err) {
              record(col.key, 0, errMessage(err)); // one failing source must not stop the run
              return;
            }
            await store_(kw, col, items);
          });
        }
      }
    }

    const deadline = Date.now() + (opts.budgetMs ?? 120_000);
    await pool(tasks, opts.concurrency ?? 6, deadline, (i) => record(labels[i], 0, "Skipped: run time budget reached"));

    const settings = await store.settings();
    await store.purgeOlderThan(settings.retention_days);
    if (newRows.length && settings.webhook_url) await notify(ctx, settings.webhook_url, newRows, keywordTerms);

    const sources = Object.values(summary);
    const failed = sources.filter((s) => s.errors.length && !s.new).length;
    status = !failed ? "ok" : failed < sources.length ? "partial" : "failed";
  } catch (err) {
    status = "failed";
    summary._run = { new: 0, errors: [errMessage(err)] };
  }
  await store.finishRun(opts.runId, status, newRows.length, summary);
  return { status, newMentions: newRows.length, summary };
}

/** Slack / Teams compatible {"text": …} message summarising new mentions. */
async function notify(ctx: Ctx, url: string, rows: MentionRow[], terms: Map<number, string>) {
  const lines = [`*${rows.length} new mention(s)* from REstack Social Listening`];
  for (const r of rows.slice(0, 10)) {
    lines.push(`• [${terms.get(r.keyword_id) ?? ""}] ${BY_KEY.get(r.source)?.label ?? r.source}: ${r.title.slice(0, 140)} <${r.url}>`);
  }
  if (rows.length > 10) lines.push(`…and ${rows.length - 10} more`);
  try {
    await ctx.fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: lines.join("\n") }), signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    console.warn("Webhook failed:", errMessage(err));
  }
}
