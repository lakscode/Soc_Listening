// Watchlist email digests: a 2-3 line summary, then each new story's headline linked to the article.
// Sent through Microsoft 365 (Microsoft Graph sendMail, app-only client credentials).
import type { Ctx } from "./collectors.ts";
import { BY_KEY } from "./collectors.ts";
import type { MentionRow } from "./runner.ts";

export interface Digest {
  subject: string;
  html: string;
  text: string;
}

const MAX_STORIES = 60;

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const sourceLabel = (row: MentionRow) => row.source_name || BY_KEY.get(row.source)?.label || row.source;

function tally<T>(items: T[], key: (t: T) => string[]): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const it of items) for (const k of key(it)) if (k) m.set(k, (m.get(k) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
const top = (pairs: Array<[string, number]>, n: number) => pairs.slice(0, n).map(([k, v]) => `${k} (${v})`).join(", ");

/** Built-in summary: what was found, who was covered most, which keywords, and the tone. */
export function summaryLines(listName: string, rows: MentionRow[], companies: Map<number, string>): string[] {
  if (!rows.length) return [`No stories for ${listName} matched your companies and keywords in this period.`];
  const byCompany = tally(rows, (r) => [companies.get(r.keyword_id) ?? ""]);
  const byKeyword = tally(rows, (r) => r.matched ?? []);
  const outlets = new Set(rows.map(sourceLabel)).size;
  const pos = rows.filter((r) => r.sentiment_label === "positive").length;
  const neg = rows.filter((r) => r.sentiment_label === "negative").length;
  const lines = [
    `${plural(rows.length, "new story", "new stories")} for ${listName} from ${plural(outlets, "source", "sources")}, ` +
      `covering ${plural(byCompany.length, "company", "companies")}.`,
    `Most covered: ${top(byCompany, 3)}.${byKeyword.length ? ` Top keywords: ${top(byKeyword, 3)}.` : ""}`,
  ];
  if (pos || neg) lines.push(`Tone: ${pos} positive, ${neg} negative, ${rows.length - pos - neg} neutral.`);
  return lines;
}

export function buildDigest(opts: {
  listName: string;
  rows: MentionRow[];
  companies: Map<number, string>;
  appUrl?: string;
  when?: Date;
}): Digest {
  const { listName, rows, companies, appUrl } = opts;
  const lines = summaryLines(listName, rows, companies);
  const byCompany = tally(rows, (r) => [companies.get(r.keyword_id) ?? ""]).map(([c]) => c);
  const subject = !rows.length ? `${listName}: no new stories` : `${listName}: ${plural(rows.length, "new story", "new stories")}` +
    (byCompany.length ? ` (${byCompany.slice(0, 3).join(", ")}${byCompany.length > 3 ? ", …" : ""})` : "");

  // Newest first within each company; companies in order of coverage.
  const sorted = [...rows].sort((a, b) => (b.published_at ?? "").localeCompare(a.published_at ?? ""));
  const shown = sorted.slice(0, MAX_STORIES);
  const groups = byCompany.map((c) => [c, shown.filter((r) => companies.get(r.keyword_id) === c)] as const)
    .filter(([, rs]) => rs.length);
  const date = (r: MentionRow) => (r.published_at ? new Date(r.published_at).toUTCString().slice(5, 16) : "");
  const more = rows.length - shown.length;

  const text = [
    ...lines, "",
    ...groups.flatMap(([c, rs]) => [
      c.toUpperCase(),
      ...rs.map((r) => `- ${r.title}\n  ${r.url}\n  ${[sourceLabel(r), date(r), (r.matched ?? []).join(", ")].filter(Boolean).join(" · ")}`),
      "",
    ]),
    ...(more > 0 ? [`…and ${more} more in the dashboard.`] : []),
    ...(appUrl ? [`Open REstack Forecaster: ${appUrl}`] : []),
  ].join("\n");

  const font = "font-family:'Roboto Slab',Georgia,serif";
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f5f6f8">
<div style="max-width:680px;margin:0 auto;padding:24px;${font};color:#191919">
  <div style="border-bottom:3px solid #00674f;padding-bottom:10px;margin-bottom:16px">
    <span style="color:#00674f;font-weight:700;font-size:18px">REstack</span>
    <span style="color:#666;font-size:16px"> Forecaster</span>
    <div style="font-size:20px;font-weight:600;margin-top:6px">${esc(listName)}</div>
  </div>
  <div style="background:#fff;border:1px solid #e3e5e9;border-radius:8px;padding:14px 16px;margin-bottom:18px;font-size:14px;line-height:1.5">
    ${lines.map((l) => `<div>${esc(l)}</div>`).join("")}
  </div>
  ${groups.map(([c, rs]) => `
  <h3 style="font-size:15px;margin:18px 0 6px;color:#00674f">${esc(c)}</h3>
  ${rs.map((r) => `
  <div style="background:#fff;border:1px solid #e3e5e9;border-radius:8px;padding:10px 14px;margin-bottom:8px">
    <a href="${esc(r.url)}" style="color:#1757ac;font-weight:600;font-size:14px;text-decoration:none">${esc(r.title)}</a>
    <div style="color:#666;font-size:12px;margin-top:4px">${esc([sourceLabel(r), date(r)].filter(Boolean).join(" · "))}${
      (r.matched ?? []).length ? ` · <b>${esc((r.matched ?? []).join(", "))}</b>` : ""}</div>
  </div>`).join("")}`).join("")}
  ${more > 0 ? `<p style="font-size:13px;color:#666">…and ${more} more in the dashboard.</p>` : ""}
  <p style="font-size:12px;color:#666;margin-top:22px">${appUrl
    ? `<a href="${esc(appUrl)}" style="color:#1757ac">Open REstack Forecaster</a> · `
    : ""}You receive this because you are a recipient of the "${esc(listName)}" watchlist.</p>
</div></body></html>`;

  return { subject, html, text };
}

// ---------------------------------------------------------------- Microsoft 365 (Graph)
export const M365_SECRETS = ["M365_TENANT_ID", "M365_CLIENT_ID", "M365_CLIENT_SECRET", "M365_SENDER"] as const;

export function emailConfig(env: Record<string, string | undefined>) {
  const missing = M365_SECRETS.filter((k) => !env[k]);
  return { configured: missing.length === 0, missing: [...missing], sender: env.M365_SENDER ?? "" };
}

let token: { value: string; expires: number; key: string } | null = null;

async function graphToken(ctx: Ctx): Promise<string> {
  const env = ctx.env;
  const key = `${env.M365_TENANT_ID}|${env.M365_CLIENT_ID}|${env.M365_CLIENT_SECRET}`; // new settings: new token
  if (token && token.key === key && token.expires > Date.now() + 60_000) return token.value;
  const res = await ctx.fetch(`https://login.microsoftonline.com/${encodeURIComponent(env.M365_TENANT_ID!)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.M365_CLIENT_ID!, client_secret: env.M365_CLIENT_SECRET!,
      scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials",
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Microsoft sign-in failed (HTTP ${res.status}): ${data.error_description ?? data.error ?? "no token"}`.slice(0, 300));
  }
  token = { value: data.access_token, expires: Date.now() + (Number(data.expires_in) || 3600) * 1000, key };
  return token.value;
}

/** Send one email from M365_SENDER to the recipients (one message, all on To). */
export async function sendMail(ctx: Ctx, to: string[], digest: Digest): Promise<void> {
  const cfg = emailConfig(ctx.env);
  if (!cfg.configured) throw new Error(`Email is not set up: missing ${cfg.missing.join(", ")}`);
  const res = await ctx.fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(cfg.sender)}/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await graphToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        subject: digest.subject,
        body: { contentType: "HTML", content: digest.html },
        toRecipients: to.map((address) => ({ emailAddress: { address } })),
      },
      saveToSentItems: false,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status !== 202 && !res.ok) {
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) token = null;
    throw new Error(`Microsoft Graph sendMail failed (HTTP ${res.status}): ${body?.error?.message ?? res.statusText}`.slice(0, 300));
  }
}
