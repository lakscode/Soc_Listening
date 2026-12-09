import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

// ------------------------------------------------------------------ setup
const cfg = window.SOCLISTEN_CONFIG ?? {};
// supabaseAnonKey is the pre-2027 name; legacy anon JWTs stop working when Supabase retires them.
const publicKey = cfg.supabasePublishableKey ?? cfg.supabaseAnonKey ?? "";

function configError(msg) {
  document.body.innerHTML = `<div class="auth-wrap"><div class="auth-card"><h3>Configuration needed</h3>
    <p class="muted">${msg}</p></div></div>`;
  throw new Error(msg.replace(/<[^>]+>/g, ""));
}
if (!cfg.supabaseUrl || cfg.supabaseUrl.includes("<") || !publicKey || publicKey.includes("<")) {
  configError("Copy <code>web/config.example.js</code> to <code>web/config.js</code> and fill in your Supabase project URL and publishable key.");
}
// A secret key in the browser would bypass row-level security for anyone who opens the page.
function jwtRole(key) {
  try {
    const payload = key.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "="))).role;
  } catch {
    return null;
  }
}
if (publicKey.startsWith("sb_secret_") || jwtRole(publicKey) === "service_role") {
  configError("<code>web/config.js</code> contains a <b>secret</b> key. Replace it with the <b>publishable</b> key (<code>sb_publishable_…</code>) and rotate the exposed secret key in the Supabase dashboard.");
}
if (!publicKey.startsWith("sb_publishable_")) {
  console.warn("Using a legacy anon key. Switch web/config.js to a publishable key (sb_publishable_…) before legacy keys are retired.");
}
// The signed-in user's access token, kept current from auth events (see onAuthStateChange at the bottom).
let currentToken = null;

/**
 * Safety net for supabase-js: right after sign-in, many parallel requests can race the auth lock and a few
 * go out with only the publishable key, so Postgres sees them as the anonymous role and refuses them
 * ("permission denied … GRANT … TO anon"). If we hold a user token and a database/function request lacks
 * one, attach it. Auth endpoints are left alone.
 */
async function authFetch(input, init = {}) {
  const url = typeof input === "string" ? input : input.url;
  if (currentToken && url.startsWith(cfg.supabaseUrl) && !url.includes("/auth/v1/")) {
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    const sent = (headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (jwtRole(sent) !== "authenticated") {
      console.warn("[SocListening] Request was missing the sign-in token; attaching it:", url.split("?")[0]);
      headers.set("Authorization", `Bearer ${currentToken}`);
      init = { ...init, headers };
    }
  }
  return fetch(input, init);
}

const sb = createClient(cfg.supabaseUrl, publicKey, { global: { fetch: authFetch } });

// Shown until the collect function answers with the live catalogue (which also says what's configured).
const FALLBACK_SOURCES = [
  ["google_news", "Google News", "news", "news.google.com", "https://news.google.com/rss/search"],
  ["bing_news", "Bing News", "news", "bing.com/news", "https://www.bing.com/news/search?format=rss"],
  ["gdelt", "GDELT (global news)", "news", "gdeltproject.org (worldwide online news)", "https://api.gdeltproject.org/api/v2/doc/doc"],
  ["newsapi", "NewsAPI", "news", "newsapi.org (80,000+ news sources)", "https://newsapi.org/v2/everything"],
  ["reddit", "Reddit", "social", "reddit.com", "https://oauth.reddit.com/search"],
  ["hackernews", "Hacker News", "social", "news.ycombinator.com", "https://hn.algolia.com/api/v1/search_by_date"],
  ["mastodon", "Mastodon", "social", "mastodon.social", "https://mastodon.social/api/v1/timelines/tag/{tag}"],
  ["bluesky", "Bluesky", "social", "bsky.app", "https://bsky.social/xrpc/app.bsky.feed.searchPosts"],
  ["youtube", "YouTube", "social", "youtube.com", "https://www.googleapis.com/youtube/v3/search"],
  ["x", "X (Twitter)", "social", "x.com", "https://api.twitter.com/2/tweets/search/recent"],
  ["web", "Websites & RSS feeds", "web", "Your own list (Sources tab)", "Each feed or page URL you add"],
].map(([key, label, category, site, endpoint]) => ({ key, label, category, site, endpoint, description: "", configured: true, missing: [] }));

// ------------------------------------------------------------------ helpers
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = new Intl.NumberFormat();

class AppError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.details = details;
  }
}

const FRIENDLY = {
  "23505": "That already exists.",
  "42501": "You don't have permission to do that.",
  "23514": "That value isn't allowed.",
  PGRST301: "Your session has expired. Sign in again.",
};

function must({ data, error, count, status }) {
  if (error) {
    // 401 + 42501 means the request reached Postgres as the anonymous role: a sign-in problem, not a permissions one.
    const msg = status === 401 && error.code === "42501"
      ? "The request reached the database without your sign-in. Reload the page; if it keeps happening, sign out and sign in again."
      : FRIENDLY[error.code] ?? error.message ?? "Database request failed";
    throw new AppError(msg, { code: error.code, message: error.message, details: error.details, hint: error.hint, status });
  }
  return count !== undefined && count !== null ? { data, count } : data;
}

async function invoke(body) {
  // Always send the user's token explicitly. getSession() also refreshes it if it is about to expire.
  const { data: auth } = await sb.auth.getSession();
  const token = auth.session?.access_token ?? currentToken;
  if (!token) throw new AppError("You're signed out. Sign in again to continue.", { function: "collect", action: body.action });
  const { data, error } = await sb.functions.invoke("collect", { body, headers: { Authorization: `Bearer ${token}` } });
  if (!error) return data;
  if (error.name === "FunctionsFetchError") {
    throw new AppError("Couldn't reach the collect Edge Function. Check that it is deployed (npm run functions:deploy) and that you are online.",
      { function: "collect", action: body.action, error: error.message, cause: String(error.context?.message ?? error.context ?? "") });
  }
  if (error.name === "FunctionsRelayError") {
    throw new AppError("Supabase couldn't start the collect Edge Function. See Supabase Dashboard > Edge Functions > collect > Logs.",
      { function: "collect", action: body.action, error: error.message });
  }
  // FunctionsHttpError: the function answered with an error status and a JSON {error} body.
  const res = error.context;
  let payload = {};
  try { payload = await res.clone().json(); } catch { try { payload = { body: await res.text() }; } catch {} }
  const hint = res?.status === 404 ? "The collect function isn't deployed yet: run npm run functions:deploy."
    : res?.status === 401 ? "Your session has expired. Sign in again."
    : payload.error ?? error.message;
  throw new AppError(hint, { function: "collect", action: body.action, status: res?.status, response: payload });
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), 4000);
}
function showError(err, context = "") {
  const message = err?.message ?? String(err);
  const details = { ...(context ? { while: context } : {}), ...(err?.details ?? {}), ...(err?.stack ? { stack: err.stack } : {}) };
  console.error(`[SocListening] ${context || "Error"}:`, message, details);
  $("#error-title").textContent = context ? `Couldn't ${context}` : "Something went wrong";
  $("#error-text").textContent = message;
  const hasDetails = Object.keys(details).length > (context ? 1 : 0);
  $("#error-more").hidden = !hasDetails;
  $("#error-details").textContent = JSON.stringify(details, null, 2);
  $("#error-banner").hidden = false;
}
function clearError() { $("#error-banner").hidden = true; }
$("#error-close").addEventListener("click", clearError);

// Wrap UI handlers so every failure is shown, with what the user was trying to do.
const guard = (fn, context = "") => async (...args) => {
  try { await fn(...args); } catch (err) { showError(err, context); }
};

window.addEventListener("error", (e) => showError(e.error ?? new Error(e.message), "run the dashboard"));
window.addEventListener("unhandledrejection", (e) => showError(e.reason, "complete a background task"));

function timeAgo(iso) {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

const tip = $("#tooltip");
function showTip(e, html) {
  tip.innerHTML = html;
  tip.hidden = false;
  tip.style.left = `${Math.min(e.clientX + 12, window.innerWidth - tip.offsetWidth - 8)}px`;
  tip.style.top = `${e.clientY - tip.offsetHeight - 10}px`;
}
const hideTip = () => (tip.hidden = true);

// ------------------------------------------------------------------ state
const state = {
  user: null, role: null, sources: FALLBACK_SOURCES, keywords: [], days: "7", offset: 0, pageSize: 50,
  stats: null, settings: null, runs: [], booted: false,
};
const isAdmin = () => state.role === "admin";
const sourceLabel = (key) => state.sources.find((s) => s.key === key)?.label ?? key;

function filters() {
  const f = {};
  if ($("#f-keyword").value) f.keyword_id = Number($("#f-keyword").value);
  if ($("#f-source").value) f.source = $("#f-source").value;
  if ($("#f-sentiment").value) f.sentiment = $("#f-sentiment").value;
  if ($("#f-q").value.trim()) f.q = $("#f-q").value.trim();
  if (state.days) f.days = Number(state.days);
  if ($("#f-unread").checked) f.unread = true;
  if ($("#f-starred").checked) f.starred = true;
  return f;
}

// ------------------------------------------------------------------ auth
function show(screen) {
  for (const id of ["screen-auth", "screen-pending", "screen-app"]) $(`#${id}`).hidden = id !== screen;
}

let signUpMode = false;
const authMsg = (msg, isErr = false) => { $("#auth-msg").textContent = msg; $("#auth-msg").classList.toggle("err", isErr); };

$("#auth-toggle").addEventListener("click", () => {
  signUpMode = !signUpMode;
  $("#auth-submit").textContent = signUpMode ? "Create account" : "Sign in";
  $("#auth-toggle").textContent = signUpMode ? "I already have an account" : "Create an account";
  authMsg("");
});

$("#auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const creds = { email: f.get("email").trim(), password: f.get("password") };
  authMsg(signUpMode ? "Creating account…" : "Signing in…");
  const { data, error } = signUpMode
    ? await sb.auth.signUp({ ...creds, options: { emailRedirectTo: location.origin + location.pathname } })
    : await sb.auth.signInWithPassword(creds);
  if (error) return authMsg(error.message, true);
  if (signUpMode && !data.session) authMsg("Check your inbox to confirm your email, then sign in.");
});

$("#auth-magic").addEventListener("click", async () => {
  const email = $("#auth-form").elements.email.value.trim();
  if (!email) return authMsg("Enter your email first.", true);
  const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname, shouldCreateUser: false } });
  authMsg(error ? error.message : "Sign-in link sent. Check your inbox.", Boolean(error));
});

$$("[data-signout]").forEach((b) => b.addEventListener("click", () => sb.auth.signOut()));

async function onSession(session) {
  if (!session) {
    state.user = null;
    show("screen-auth");
    return;
  }
  if (state.user?.id === session.user.id && state.booted) return; // token refresh
  state.user = session.user;
  let { data: me } = await sb.from("members").select("role").eq("user_id", session.user.id).maybeSingle();
  if (!me) {
    // No team yet (e.g. accounts created before the database was set up): the first person in becomes admin.
    const { data: claimed, error } = await sb.rpc("claim_first_admin");
    if (error) console.warn("[SocListening] claim_first_admin failed:", error.message);
    if (claimed) {
      toast("You're the first member, so you've been made admin.");
      ({ data: me } = await sb.from("members").select("role").eq("user_id", session.user.id).maybeSingle());
    }
  }
  if (!me) {
    $("#pending-email").textContent = session.user.email;
    show("screen-pending");
    return;
  }
  state.role = me.role;
  $("#user-email").textContent = session.user.email;
  show("screen-app");
  if (!state.booted) await boot();
}

// ------------------------------------------------------------------ tabs
$$(".tab").forEach((b) => b.addEventListener("click", () => {
  $$(".tab").forEach((t) => t.classList.toggle("active", t === b));
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${b.dataset.view}`));
  const loaders = { dashboard: refreshDashboard, keywords: loadKeywords, sources: loadSources, logs: () => loadLogs(false), settings: loadSettings };
  guard(loaders[b.dataset.view], `load the ${b.textContent} tab`)();
}));

// ------------------------------------------------------------------ dashboard
async function refreshDashboard() {
  state.offset = 0;
  const [stats] = await Promise.all([sb.rpc("mention_stats", { f: filters() }).then(must), loadMentions(false)]);
  state.stats = stats;
  renderStats(stats);
}

function renderStats(s) {
  $("#t-total").textContent = fmt.format(s.total);
  $("#t-unread").textContent = fmt.format(s.unread);
  const sent = Object.fromEntries(s.by_sentiment.map((r) => [r.label, r.n]));
  const pos = sent.positive || 0, neg = sent.negative || 0, neu = sent.neutral || 0;
  const tot = pos + neg + neu;
  $("#t-net").textContent = tot ? `${pos - neg >= 0 ? "+" : ""}${Math.round(((pos - neg) / tot) * 100)}` : "–";
  $("#t-net-sub").textContent = tot ? `${pos} positive · ${neg} negative` : "";
  $("#t-top").textContent = s.by_source[0] ? `${sourceLabel(s.by_source[0].source)} (${fmt.format(s.by_source[0].n)})` : "–";
  renderDaily(s.daily);
  renderHBars($("#c-source"), s.by_source.map((r) => ({ label: sourceLabel(r.source), n: r.n })));
  renderHBars($("#c-outlets"), s.top_outlets.map((r) => ({ label: r.name, n: r.n })));
  renderSentiment(pos, neu, neg);
}

function fillDays(daily) {
  if (!daily.length) return [];
  const map = new Map(daily.map((d) => [d.day, d.n]));
  const end = new Date(); end.setUTCHours(0, 0, 0, 0);
  const span = state.days ? Number(state.days) : null;
  let start = new Date(`${daily[0].day}T00:00:00Z`);
  if (span) { const s = new Date(end); s.setUTCDate(s.getUTCDate() - span + 1); start = s; }
  const out = [];
  for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const key = d.toISOString().slice(0, 10);
    out.push({ day: key, n: map.get(key) || 0 });
  }
  return out.length > 180 ? out.slice(-180) : out;
}

function niceMax(v) {
  if (v <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].find((m) => m * pow * 4 >= v) * pow * 4;
}

function renderDaily(daily) {
  const el = $("#c-daily");
  const data = fillDays(daily);
  if (!data.length) { el.innerHTML = `<div class="empty">No mentions in this range yet. Add keywords and press <b>Run now</b>.</div>`; return; }
  const W = el.clientWidth || 800, H = el.clientHeight || 200, L = 36, B = 22, T = 8;
  const max = niceMax(Math.max(...data.map((d) => d.n)));
  const bw = (W - L) / data.length;
  const barW = Math.max(2, Math.min(28, bw - 2));
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const ticks = [0, max / 4, max / 2, (3 * max) / 4, max];
  const labelEvery = Math.ceil(data.length / Math.max(1, Math.floor((W - L) / 60)));
  const fmtDay = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Mentions per day">`;
  svg += ticks.map((t) => `<line class="gridline" x1="${L}" x2="${W}" y1="${y(t)}" y2="${y(t)}"/><g class="axis"><text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${fmt.format(t)}</text></g>`).join("");
  data.forEach((d, i) => {
    const x = L + i * bw + (bw - barW) / 2;
    const top = y(d.n), h = y(0) - top, r = Math.min(4, barW / 2, h);
    if (d.n > 0) svg += `<path class="bar" data-i="${i}" d="M${x},${y(0)} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${y(0)} Z"/>`;
    svg += `<rect class="bar-hit" data-i="${i}" x="${L + i * bw}" y="${T}" width="${bw}" height="${H - T - B}"/>`;
    if (i % labelEvery === 0) svg += `<g class="axis"><text x="${L + i * bw + bw / 2}" y="${H - 5}" text-anchor="middle">${fmtDay(d.day)}</text></g>`;
  });
  el.innerHTML = svg + "</svg>";
  $$(".bar-hit", el).forEach((r) => {
    const d = data[r.dataset.i];
    const bar = $(`.bar[data-i="${r.dataset.i}"]`, el);
    r.addEventListener("mousemove", (e) => { bar?.classList.add("hover"); showTip(e, `<b>${fmtDay(d.day)}</b><br>${fmt.format(d.n)} mentions`); });
    r.addEventListener("mouseleave", () => { bar?.classList.remove("hover"); hideTip(); });
  });
}

function renderHBars(el, rows) {
  if (!rows.length) { el.innerHTML = `<div class="empty">No data</div>`; return; }
  const max = Math.max(...rows.map((r) => r.n));
  el.innerHTML = rows.map((r) => `
    <div class="hrow" title="${esc(r.label)}: ${fmt.format(r.n)}">
      <div class="hlabel">${esc(r.label)}</div>
      <div class="htrack"><div class="hfill" style="width:${(r.n / max) * 100}%"></div></div>
      <div class="hval">${fmt.format(r.n)}</div>
    </div>`).join("");
}

function renderSentiment(pos, neu, neg) {
  const el = $("#c-sentiment");
  const tot = pos + neu + neg;
  if (!tot) { el.innerHTML = `<div class="empty">No data</div>`; return; }
  const parts = [["Positive", pos, "var(--pos)"], ["Neutral", neu, "var(--neu)"], ["Negative", neg, "var(--neg)"]];
  const pct = (n) => Math.round((n / tot) * 100);
  el.innerHTML = `
    <div class="sent-bar">${parts.filter((p) => p[1]).map(([l, n, c]) => `<div style="flex:${n};background:${c}" data-tip="${l}: ${fmt.format(n)} (${pct(n)}%)"></div>`).join("")}</div>
    <div class="legend">${parts.map(([l, n, c]) => `<span><i class="swatch" style="background:${c}"></i>${l} ${pct(n)}% <span class="muted">(${fmt.format(n)})</span></span>`).join("")}</div>`;
  $$("[data-tip]", el).forEach((d) => {
    d.addEventListener("mousemove", (e) => showTip(e, esc(d.dataset.tip)));
    d.addEventListener("mouseleave", hideTip);
  });
}

// Table views of the charts (accessible alternative to the visuals).
$$("[data-table]").forEach((b) => b.addEventListener("click", () => {
  const s = state.stats;
  if (!s) return;
  const daily = b.dataset.table === "daily";
  const rows = daily ? fillDays(s.daily).map((d) => [d.day, d.n]) : s.by_source.map((r) => [sourceLabel(r.source), r.n]);
  $("#table-body").innerHTML = `<table class="tbl"><thead><tr><th>${daily ? "Day" : "Source"}</th><th class="num">Mentions</th></tr></thead><tbody>${rows.map(([a, n]) => `<tr><td>${esc(a)}</td><td class="num">${fmt.format(n)}</td></tr>`).join("")}</tbody></table>`;
  $("#table-dialog").showModal();
}));

const mentionQuery = (from, to) => sb.rpc("filtered_mentions", { f: filters() }, { count: "exact" })
  .select("*, keywords(term)").order("ts", { ascending: false }).order("id", { ascending: false }).range(from, to);

async function loadMentions(append) {
  const { data: items, count } = must(await mentionQuery(state.offset, state.offset + state.pageSize - 1));
  const list = $("#mentions");
  const html = items.map(mentionHtml).join("");
  list.innerHTML = append ? list.innerHTML + html : (html || `<li class="empty">No mentions match these filters.</li>`);
  $("#m-count").textContent = `(${fmt.format(count ?? 0)})`;
  $("#more").hidden = state.offset + items.length >= (count ?? 0);
}

function mentionHtml(m) {
  const sent = m.sentiment_label !== "neutral" ? `<span class="pill ${m.sentiment_label}">${m.sentiment_label}</span>` : "";
  const href = /^https?:\/\//.test(m.url) ? m.url : "#";
  return `<li class="mention ${m.is_read ? "" : "unread"}" data-id="${m.id}">
    <div>
      <a class="m-title" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(m.title)}</a>
      <div class="m-meta">
        <span class="pill kw">${esc(m.keywords?.term)}</span>
        <b>${esc(sourceLabel(m.source))}</b>
        ${m.source_name && m.source_name !== sourceLabel(m.source) ? `<span>${esc(m.source_name)}</span>` : ""}
        ${m.author ? `<span>${esc(m.author)}</span>` : ""}
        <span title="${esc(m.ts)}">${timeAgo(m.ts)}</span>
        ${sent}
      </div>
      ${m.snippet && m.snippet !== m.title ? `<p class="m-snippet">${esc(m.snippet)}</p>` : ""}
    </div>
    <div class="m-actions">
      <button class="icon-btn star ${m.starred ? "on" : ""}" title="Star">${m.starred ? "★ Starred" : "☆ Star"}</button>
      <button class="icon-btn read">${m.is_read ? "Mark unread" : "Mark read"}</button>
    </div>
  </li>`;
}

const setMention = async (id, patch) => must(await sb.from("mentions").update(patch).eq("id", id));

$("#mentions").addEventListener("click", guard(async (e) => {
  const li = e.target.closest(".mention");
  if (!li) return;
  const id = Number(li.dataset.id);
  if (e.target.closest(".m-title") && li.classList.contains("unread")) {
    li.classList.remove("unread");
    $(".read", li).textContent = "Mark unread";
    await setMention(id, { is_read: true });
  } else if (e.target.closest(".star")) {
    const btn = e.target.closest(".star");
    const on = !btn.classList.contains("on");
    await setMention(id, { starred: on });
    btn.classList.toggle("on", on);
    btn.textContent = on ? "★ Starred" : "☆ Star";
  } else if (e.target.closest(".read")) {
    const read = li.classList.contains("unread");
    await setMention(id, { is_read: read });
    li.classList.toggle("unread", !read);
    e.target.textContent = read ? "Mark unread" : "Mark read";
  }
}, "update the mention"));

$("#more").addEventListener("click", guard(() => { state.offset += state.pageSize; return loadMentions(true); }, "load more mentions"));
$("#mark-read").addEventListener("click", guard(async () => {
  const n = must(await sb.rpc("mark_mentions_read", { f: filters() }));
  toast(`${n} marked as read`);
  await refreshDashboard();
}, "mark mentions as read"));

$("#export").addEventListener("click", guard(async () => {
  const btn = $("#export");
  btn.disabled = true;
  btn.textContent = "Exporting…";
  try {
    const rows = [];
    for (let from = 0; from < 20000; from += 1000) {
      const { data } = must(await mentionQuery(from, from + 999));
      rows.push(...data);
      if (data.length < 1000) break;
    }
    const cols = ["ts", "keyword", "source", "source_name", "author", "title", "url", "snippet", "sentiment_label", "sentiment", "starred"];
    const cell = (v) => {
      let s = String(v ?? "");
      if (/^[=+\-@]/.test(s)) s = "'" + s; // keep spreadsheet apps from evaluating formulas
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [cols.join(","), ...rows.map((m) => cols.map((c) =>
      cell(c === "keyword" ? m.keywords?.term : c === "source" ? sourceLabel(m.source) : m[c])).join(","))].join("\r\n");
    const a = Object.assign(document.createElement("a"), {
      href: URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv" })),
      download: `mentions-${new Date().toISOString().slice(0, 10)}.csv`,
    });
    a.click();
    URL.revokeObjectURL(a.href);
    if (rows.length >= 20000) toast("Exported the newest 20,000 mentions");
  } finally {
    btn.disabled = false;
    btn.textContent = "Export CSV";
  }
}, "export mentions"));

["#f-keyword", "#f-source", "#f-sentiment", "#f-unread", "#f-starred"].forEach((s) => $(s).addEventListener("change", guard(refreshDashboard, "filter mentions")));
let qTimer;
$("#f-q").addEventListener("input", () => { clearTimeout(qTimer); qTimer = setTimeout(guard(refreshDashboard, "search mentions"), 300); });
$$("#f-days button").forEach((b) => b.addEventListener("click", () => {
  $$("#f-days button").forEach((x) => x.classList.toggle("on", x === b));
  state.days = b.dataset.days;
  guard(refreshDashboard, "change the time range")();
}));
window.addEventListener("resize", () => state.stats && renderDaily(state.stats.daily));

function fillFilterOptions() {
  const kwSel = $("#f-keyword"), srcSel = $("#f-source");
  const kv = kwSel.value, sv = srcSel.value;
  kwSel.innerHTML = `<option value="">All keywords</option>` + state.keywords.map((k) => `<option value="${k.id}">${esc(k.term)}</option>`).join("");
  srcSel.innerHTML = `<option value="">All sources</option>` + state.sources.map((s) => `<option value="${esc(s.key)}">${esc(s.label)}</option>`).join("");
  kwSel.value = kv; srcSel.value = sv;
}

// ------------------------------------------------------------------ keywords
async function loadKeywords() {
  state.keywords = must(await sb.from("keywords").select("*, mentions(count)").order("term"));
  fillFilterOptions();
  $("#kw-list").innerHTML = state.keywords.map((k) => `
    <tr data-id="${k.id}">
      <td><b>${esc(k.term)}</b></td>
      <td><input class="kw-ex" value="${esc(k.exclude)}" placeholder="none" maxlength="1000" style="width:100%"></td>
      <td class="num">${fmt.format(k.mentions?.[0]?.count ?? 0)}</td>
      <td><label class="switch"><input type="checkbox" class="kw-on" ${k.enabled ? "checked" : ""}><span></span></label></td>
      <td><button class="btn kw-run">Run</button> <button class="btn danger kw-del">Delete</button></td>
    </tr>`).join("") || `<tr><td colspan="5" class="empty">No keywords yet. Add your first one above.</td></tr>`;
}

$("#kw-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const term = f.get("term").trim();
  if (term.length < 2) throw new Error("Keyword must be at least 2 characters");
  must(await sb.from("keywords").insert({ term, exclude: f.get("exclude").trim() }));
  e.target.reset();
  await loadKeywords();
  clearError();
  toast("Keyword added. Press Run to collect now.");
}, "add the keyword"));

$("#kw-list").addEventListener("change", guard(async (e) => {
  const id = e.target.closest("tr")?.dataset.id;
  if (!id) return;
  if (e.target.classList.contains("kw-on")) must(await sb.from("keywords").update({ enabled: e.target.checked }).eq("id", id));
  if (e.target.classList.contains("kw-ex")) {
    must(await sb.from("keywords").update({ exclude: e.target.value.trim() }).eq("id", id));
    toast("Exclusions saved");
  }
}, "update the keyword"));

$("#kw-list").addEventListener("click", guard(async (e) => {
  const tr = e.target.closest("tr");
  if (!tr?.dataset.id) return;
  if (e.target.classList.contains("kw-del")) {
    if (!confirm(`Delete "${$("b", tr).textContent}" and all of its mentions?`)) return;
    must(await sb.from("keywords").delete().eq("id", tr.dataset.id));
    await loadKeywords();
  } else if (e.target.classList.contains("kw-run")) {
    await startRun(Number(tr.dataset.id));
  }
}, "update the keyword"));

// ------------------------------------------------------------------ sources & feeds
async function loadCatalogue() {
  try {
    state.sources = await invoke({ action: "sources" });
    state.catalogueError = null;
  } catch (err) {
    state.catalogueError = err.message;
    console.warn("[SocListening] Could not load channel status from the collect function:", err.message, err.details);
  }
  const box = $("#catalogue-error");
  box.hidden = !state.catalogueError;
  box.textContent = state.catalogueError ? `Channel status unavailable: ${state.catalogueError}` : "";
}

async function loadSources() {
  const [enabled, feeds] = await Promise.all([
    sb.from("sources").select("key, enabled").then(must),
    sb.from("feeds").select("*").order("name").then(must),
    loadCatalogue(),
  ]);
  const on = new Map(enabled.map((r) => [r.key, r.enabled]));
  fillFilterOptions();
  $("#src-list").innerHTML = state.sources.map((s) => `
    <div class="src">
      <div><div class="cat">${esc(s.category)}</div><b>${esc(s.label)}</b>
        ${s.configured ? "" : `<span class="pill warn" title="Set ${esc(s.missing.join(", "))}">needs key</span>`}</div>
      <label class="switch"><input type="checkbox" data-src="${esc(s.key)}" ${on.get(s.key) ? "checked" : ""}><span></span></label>
      <div class="desc">${esc(s.description)}</div>
    </div>`).join("");
  $("#feed-list").innerHTML = feeds.map((f) => `
    <tr data-id="${f.id}">
      <td>${esc(f.name)}</td>
      <td class="url"><a href="${esc(f.url)}" target="_blank" rel="noopener noreferrer">${esc(f.url)}</a></td>
      <td>${f.kind === "rss" ? "RSS feed" : "Web page"}</td>
      <td><label class="switch"><input type="checkbox" class="feed-on" ${f.enabled ? "checked" : ""}><span></span></label></td>
      <td><button class="btn danger feed-del">Delete</button></td>
    </tr>`).join("") || `<tr><td colspan="5" class="empty">No custom websites or feeds yet.</td></tr>`;
}

$("#src-list").addEventListener("change", guard(async (e) => {
  const key = e.target.dataset.src;
  if (key) must(await sb.from("sources").update({ enabled: e.target.checked }).eq("key", key));
}, "switch the channel on or off"));

$("#feed-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  if (!/^https?:\/\//.test(f.url)) throw new Error("URL must start with http:// or https://");
  must(await sb.from("feeds").insert({ name: f.name.trim(), url: f.url.trim(), kind: f.kind }));
  e.target.reset();
  await loadSources();
}, "add the feed"));

$("#feed-list").addEventListener("change", guard(async (e) => {
  const id = e.target.closest("tr")?.dataset.id;
  if (id && e.target.classList.contains("feed-on")) must(await sb.from("feeds").update({ enabled: e.target.checked }).eq("id", id));
}, "switch the feed on or off"));
$("#feed-list").addEventListener("click", guard(async (e) => {
  const tr = e.target.closest("tr");
  if (tr?.dataset.id && e.target.classList.contains("feed-del") && confirm("Remove this feed?")) {
    must(await sb.from("feeds").delete().eq("id", tr.dataset.id));
    await loadSources();
  }
}, "remove the feed"));

// ------------------------------------------------------------------ settings, members & runs
async function loadSettings() {
  const [settings, members] = await Promise.all([
    sb.from("app_settings").select("*").eq("id", 1).single().then(must),
    sb.from("members").select("*").order("created_at").then(must),
    loadRuns(),
  ]);
  renderSites().catch((err) => showError(err, "load the list of sites"));
  state.settings = settings;
  const f = $("#settings-form");
  for (const k of ["interval_minutes", "retention_days", "webhook_url", "allowed_email_domain"]) f.elements[k].value = settings[k];
  $("#settings-fields").disabled = !isAdmin();
  $$(".admin-only").forEach((el) => (el.hidden = !isAdmin()));
  $(".admin-note").hidden = isAdmin();
  $("#member-list").innerHTML = members.map((m) => `
    <tr data-id="${m.user_id}">
      <td>${esc(m.email)}${m.user_id === state.user.id ? ' <span class="muted">(you)</span>' : ""}</td>
      <td>${esc(m.role)}</td><td>${new Date(m.created_at).toLocaleDateString()}</td>
      <td>${isAdmin() && m.user_id !== state.user.id ? '<button class="btn danger member-del">Remove</button>' : ""}</td>
    </tr>`).join("");
  renderRuns();
}

$("#settings-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  must(await sb.from("app_settings").update({
    interval_minutes: Number(f.interval_minutes.value), retention_days: Number(f.retention_days.value),
    webhook_url: f.webhook_url.value.trim(), allowed_email_domain: f.allowed_email_domain.value.trim().replace(/^@/, ""),
    updated_at: new Date().toISOString(),
  }).eq("id", 1));
  state.settings = { ...state.settings, interval_minutes: Number(f.interval_minutes.value) };
  $("#settings-msg").textContent = "Saved.";
  setTimeout(() => ($("#settings-msg").textContent = ""), 2500);
  renderRunStatus();
}, "save settings"));

// ------------------------------------------------------------------ sites we collect from
async function renderSites() {
  const [enabled, feeds, stats] = await Promise.all([
    sb.from("sources").select("key, enabled").then(must),
    sb.from("feeds").select("*").order("name").then(must),
    sb.rpc("mention_stats", { f: {} }).then(must),
    state.sources === FALLBACK_SOURCES ? loadCatalogue() : null,
  ]);
  const on = new Map(enabled.map((r) => [r.key, r.enabled]));
  const counts = new Map(stats.by_source.map((r) => [r.source, r.n]));
  const lastRun = state.runs.find((r) => r.status !== "running");

  // Mentions per custom feed: web mentions carry the feed's name as source_name.
  const feedCounts = await Promise.all(feeds.map((f) =>
    sb.from("mentions").select("id", { count: "exact", head: true }).eq("source", "web").eq("source_name", f.name)
      .then(({ count, error }) => (error ? null : count))));

  const status = (isOn, configured, missing) =>
    !isOn ? `<span class="pill">Off</span>`
    : !configured ? `<span class="pill warn" title="Set ${esc(missing.join(", "))}">On · needs key</span>`
    : `<span class="pill ok">On</span>`;
  const runCell = (key, feedName) => {
    if (!lastRun) return `<span class="muted">No runs yet</span>`;
    const s = lastRun.summary?.[key];
    if (!s) return `<span class="muted">Not checked</span>`;
    const errs = feedName ? s.errors.filter((e) => e.startsWith(`${feedName}:`)) : s.errors;
    if (errs.length) return `<span class="pill err" title="${esc(errs.join("\n"))}">${esc(errs[0])}</span>`;
    return feedName ? `<span class="muted">OK</span>` : `${fmt.format(s.new)} new`;
  };
  const link = (url) => /^https?:\/\//.test(url) && !url.includes("{")
    ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>` : `<code>${esc(url)}</code>`;

  const rows = state.sources.filter((s) => s.key !== "web").map((s) => `
    <tr>
      <td><b>${esc(s.label)}</b><div class="muted small">${esc(s.category)}</div></td>
      <td>${esc(s.site ?? "")}</td>
      <td class="url">${s.endpoint ? `<code>${esc(s.endpoint)}</code>` : ""}</td>
      <td>${status(on.get(s.key), s.configured, s.missing ?? [])}</td>
      <td class="num">${fmt.format(counts.get(s.key) ?? 0)}</td>
      <td>${runCell(s.key)}</td>
    </tr>`);

  const webOn = on.get("web");
  rows.push(`<tr class="group"><td colspan="6"><b>Your websites &amp; RSS feeds</b>
    ${webOn ? "" : ' <span class="pill">Websites &amp; RSS channel is off</span>'}</td></tr>`);
  rows.push(...(feeds.length ? feeds.map((f, i) => `
    <tr>
      <td><b>${esc(f.name)}</b><div class="muted small">${f.kind === "rss" ? "RSS / Atom feed" : "Web page"}</div></td>
      <td>${esc(new URL(f.url).hostname)}</td>
      <td class="url">${link(f.url)}</td>
      <td>${status(f.enabled && webOn, true, [])}</td>
      <td class="num">${feedCounts[i] == null ? "–" : fmt.format(feedCounts[i])}</td>
      <td>${f.enabled && webOn ? runCell("web", f.name) : '<span class="muted">Not checked</span>'}</td>
    </tr>`) : [`<tr><td colspan="6" class="muted">None yet. Add sites and feeds on the Sources tab.</td></tr>`]));

  $("#site-list").innerHTML = rows.join("");
}

$("#sites-manage").addEventListener("click", () => $$(".tab").find((t) => t.dataset.view === "sources").click());

$("#member-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  must(await sb.rpc("add_member", { p_email: f.get("email"), p_role: f.get("role") }));
  e.target.reset();
  toast("Member saved");
  await loadSettings();
}, "add the member"));
$("#member-list").addEventListener("click", guard(async (e) => {
  const tr = e.target.closest("tr");
  if (tr && e.target.classList.contains("member-del") && confirm("Remove this member's access?")) {
    must(await sb.rpc("remove_member", { p_user_id: tr.dataset.id }));
    await loadSettings();
  }
}, "remove the member"));

async function loadRuns() {
  state.runs = must(await sb.from("runs").select("*").order("id", { ascending: false }).limit(20));
  renderRunStatus();
  if ($("#view-settings").classList.contains("active")) renderRuns();
}

function renderRuns() {
  const cls = { ok: "ok", partial: "warn", failed: "err", interrupted: "err", running: "" };
  $("#run-list").innerHTML = state.runs.map((r) => {
    const details = Object.entries(r.summary || {}).map(([k, v]) =>
      `${esc(k === "_run" ? "Run" : sourceLabel(k))}: ${v.new} new${v.errors.length ? ` <span class="pill err" title="${esc(v.errors.join("\n"))}">${esc(v.errors[0])}${v.errors.length > 1 ? ` +${v.errors.length - 1}` : ""}</span>` : ""}`).join(" · ");
    return `<tr><td title="${esc(r.started_at)}">${new Date(r.started_at).toLocaleString()}</td><td>${esc(r.trigger)}</td>
      <td><span class="pill ${cls[r.status] ?? ""}">${esc(r.status)}</span></td>
      <td class="num">${fmt.format(r.new_mentions)}</td><td class="errs">${details}</td>
      <td><button class="link" data-run-logs="${r.id}">Logs</button></td></tr>`;
  }).join("") || `<tr><td colspan="6" class="empty">No runs yet.</td></tr>`;
}

$("#run-list").addEventListener("click", (e) => {
  const id = e.target.dataset.runLogs;
  if (id) openLogs({ run: id });
});

function renderRunAlert() {
  const last = state.runs.find((r) => r.status !== "running");
  const el = $("#run-alert");
  const bad = last && ["failed", "partial", "interrupted"].includes(last.status);
  el.hidden = !bad || state.dismissedRunAlert === last?.id;
  if (!bad) return;
  const errors = Object.entries(last.summary || {}).filter(([, v]) => v.errors?.length)
    .map(([k, v]) => `${k === "_run" ? "Run" : sourceLabel(k)}: ${v.errors[0]}`);
  el.classList.toggle("err", last.status !== "partial");
  el.innerHTML = `<div><b>Last run ${last.status === "partial" ? "finished with errors" : last.status}</b> (${timeAgo(last.started_at)}).
    ${esc(errors.slice(0, 3).join(" · "))}${errors.length > 3 ? ` · +${errors.length - 3} more` : ""}</div>
    <div><button class="link" data-alert-logs>View logs</button> <button class="link" data-alert-dismiss>Dismiss</button></div>`;
  $("[data-alert-logs]", el).onclick = () => openLogs({ run: last.id });
  $("[data-alert-dismiss]", el).onclick = () => { state.dismissedRunAlert = last.id; el.hidden = true; };
}

// ------------------------------------------------------------------ logs
const LOG_PAGE = 100;
let logOffset = 0;

function openLogs({ run = "", level = "" } = {}) {
  $("#log-run").value = String(run);
  if (run && !$("#log-run").value) { // run not in the dropdown yet
    $("#log-run").insertAdjacentHTML("beforeend", `<option value="${esc(run)}">Run #${esc(run)}</option>`);
    $("#log-run").value = String(run);
  }
  $("#log-level").value = level;
  $$(".tab").find((t) => t.dataset.view === "logs").click();
}

async function loadLogs(append) {
  logOffset = append ? logOffset + LOG_PAGE : 0;
  let q = sb.from("logs").select("*").order("id", { ascending: false }).range(logOffset, logOffset + LOG_PAGE - 1);
  const level = $("#log-level").value;
  if (level === "warn") q = q.in("level", ["warn", "error"]);
  if (level === "error") q = q.eq("level", "error");
  if ($("#log-run").value) q = q.eq("run_id", Number($("#log-run").value));
  const text = $("#log-q").value.trim();
  if (text) q = q.ilike("message", `%${text.replace(/[%_\\]/g, (c) => "\\" + c)}%`);
  const rows = must(await q);
  const html = rows.map((l) => `
    <tr class="log-row" data-id="${l.id}">
      <td class="when" title="${esc(l.created_at)}">${new Date(l.created_at).toLocaleString()}</td>
      <td><span class="pill lvl-${esc(l.level)}">${esc(l.level)}</span></td>
      <td>${esc(l.source === "run" || l.source.includes(":") ? l.source : sourceLabel(l.source))}</td>
      <td>${esc(l.message)}</td>
      <td class="num">${l.run_id ? `#${l.run_id}` : ""}</td>
    </tr>
    <tr class="log-details" data-for="${l.id}" hidden><td colspan="5"><pre>${esc(JSON.stringify(l.details, null, 2))}</pre></td></tr>`).join("");
  const list = $("#log-list");
  list.innerHTML = append ? list.innerHTML + html : (html || `<tr><td colspan="5" class="empty">No log entries match. Logs appear after the first collection run.</td></tr>`);
  $("#log-more").hidden = rows.length < LOG_PAGE;
  const runSel = $("#log-run"), current = runSel.value;
  runSel.innerHTML = `<option value="">All runs</option>` + state.runs.map((r) =>
    `<option value="${r.id}">#${r.id} · ${new Date(r.started_at).toLocaleString()} · ${esc(r.status)}</option>`).join("");
  if (current && !runSel.querySelector(`option[value="${current}"]`)) runSel.insertAdjacentHTML("beforeend", `<option value="${esc(current)}">Run #${esc(current)}</option>`);
  runSel.value = current;
}

$("#log-list").addEventListener("click", (e) => {
  const row = e.target.closest(".log-row");
  if (row) { const d = $(`.log-details[data-for="${row.dataset.id}"]`); d.hidden = !d.hidden; }
});
["#log-level", "#log-run"].forEach((sel) => $(sel).addEventListener("change", guard(() => loadLogs(false), "load logs")));
let logTimer;
$("#log-q").addEventListener("input", () => { clearTimeout(logTimer); logTimer = setTimeout(guard(() => loadLogs(false), "search logs"), 300); });
$("#log-refresh").addEventListener("click", guard(() => loadLogs(false), "load logs"));
$("#log-more").addEventListener("click", guard(() => loadLogs(true), "load more logs"));

let wasRunning = false;
function renderRunStatus() {
  const last = state.runs[0];
  const running = last?.status === "running";
  const btn = $("#run-now");
  btn.disabled = running;
  btn.textContent = running ? "Collecting…" : "Run now";
  const interval = state.settings?.interval_minutes ?? 0;
  let next = "auto-run off";
  if (interval > 0) {
    const at = last ? new Date(new Date(last.started_at).getTime() + interval * 60_000) : new Date();
    next = at <= new Date() ? "next run within 5 min" : `next ~${at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  }
  $("#run-status").textContent = running ? "" :
    [last ? `Last run ${timeAgo(last.started_at)}${last.new_mentions ? ` · ${last.new_mentions} new` : ""}` : "", next].filter(Boolean).join(" · ");
  renderRunAlert();
  if (wasRunning && !running && last) {
    if (last.status === "ok") toast(`Run finished: ${last.new_mentions} new mention(s)`);
    else showError(new AppError(`The run finished with status "${last.status}" and ${last.new_mentions} new mention(s). Open the Logs tab for details.`,
      { run_id: last.id, summary: last.summary }), "complete the collection run");
    refreshActiveView();
  }
  wasRunning = running;
}

function refreshActiveView() {
  const v = $(".tab.active").dataset.view;
  if (v === "dashboard") guard(refreshDashboard, "refresh the dashboard")();
  else if (v === "keywords") guard(loadKeywords, "refresh keywords")();
  else if (v === "logs") guard(() => loadLogs(false), "refresh logs")();
}

async function startRun(keywordId) {
  await invoke({ action: "run", ...(keywordId ? { keyword_id: keywordId } : {}) });
  toast("Collection started…");
  await loadRuns();
}
$("#run-now").addEventListener("click", guard(() => startRun(), "start a collection run"));

// ------------------------------------------------------------------ boot
async function boot() {
  state.booted = true;
  const [keywords, settings] = await Promise.all([
    sb.from("keywords").select("id, term").order("term").then(must),
    sb.from("app_settings").select("*").eq("id", 1).single().then(must),
    loadCatalogue(),
  ]);
  state.keywords = keywords;
  state.settings = settings;
  fillFilterOptions();
  await Promise.all([refreshDashboard(), loadRuns()]);
  // Live run updates; the interval is a fallback in case the realtime socket drops.
  sb.channel("runs").on("postgres_changes", { event: "*", schema: "public", table: "runs" }, () => guard(loadRuns, "refresh run status")()).subscribe();
  sb.channel("logs").on("postgres_changes", { event: "INSERT", schema: "public", table: "logs" }, () => {
    if ($("#view-logs").classList.contains("active") && logOffset === 0) guard(() => loadLogs(false), "refresh logs")();
  }).subscribe();
  setInterval(guard(loadRuns, "refresh run status"), 20_000);
}

sb.auth.onAuthStateChange((_event, session) => {
  currentToken = session?.access_token ?? null; // synchronous, so authFetch has it before any reload work starts
  setTimeout(() => guard(onSession, "load your workspace")(session), 0);
});
