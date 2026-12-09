"use strict";

// ------------------------------------------------------------------ helpers
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = new Intl.NumberFormat();

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: opts.body ? { "Content-Type": "application/json" } : {},
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = await res.json();
      msg = typeof j.detail === "string" ? j.detail : (j.detail?.[0]?.msg ?? msg);
    } catch {}
    throw new Error(msg);
  }
  return res.status === 204 ? null : res.json();
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), 3500);
}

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
  const x = Math.min(e.clientX + 12, window.innerWidth - tip.offsetWidth - 8);
  tip.style.left = `${x}px`;
  tip.style.top = `${e.clientY - tip.offsetHeight - 10}px`;
}
const hideTip = () => (tip.hidden = true);

// ------------------------------------------------------------------ state
const state = {
  sources: [], keywords: [], days: "7", offset: 0, pageSize: 50, stats: null,
};
const sourceLabel = (key) => state.sources.find((s) => s.key === key)?.label ?? key;

function filterParams() {
  const p = new URLSearchParams();
  const add = (k, v) => v && p.set(k, v);
  add("keyword_id", $("#f-keyword").value);
  add("source", $("#f-source").value);
  add("sentiment", $("#f-sentiment").value);
  add("q", $("#f-q").value.trim());
  add("days", state.days);
  if ($("#f-unread").checked) p.set("unread", "true");
  if ($("#f-starred").checked) p.set("starred", "true");
  return p;
}

// ------------------------------------------------------------------ tabs
$$(".tab").forEach((b) => b.addEventListener("click", () => {
  $$(".tab").forEach((t) => t.classList.toggle("active", t === b));
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${b.dataset.view}`));
  ({ dashboard: refreshDashboard, keywords: loadKeywords, sources: loadSources, settings: loadSettings })[b.dataset.view]();
}));

// ------------------------------------------------------------------ dashboard
async function refreshDashboard() {
  state.offset = 0;
  const p = filterParams();
  $("#export").href = `/api/mentions/export.csv?${p}`;
  const [stats] = await Promise.all([api(`/api/stats?${p}`), loadMentions(false)]);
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
  const step = [1, 2, 2.5, 5, 10].find((m) => m * pow * 4 >= v) * pow;
  return step * 4;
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
  const labelEvery = Math.ceil(data.length / Math.floor((W - L) / 60));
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
  const rows = b.dataset.table === "daily"
    ? fillDays(s.daily).map((d) => [d.day, d.n])
    : s.by_source.map((r) => [sourceLabel(r.source), r.n]);
  const head = b.dataset.table === "daily" ? "Day" : "Source";
  $("#table-body").innerHTML = `<table class="tbl"><thead><tr><th>${head}</th><th class="num">Mentions</th></tr></thead><tbody>${rows.map(([a, n]) => `<tr><td>${esc(a)}</td><td class="num">${fmt.format(n)}</td></tr>`).join("")}</tbody></table>`;
  $("#table-dialog").showModal();
}));

async function loadMentions(append) {
  const p = filterParams();
  p.set("limit", state.pageSize);
  p.set("offset", state.offset);
  const { items, total } = await api(`/api/mentions?${p}`);
  const list = $("#mentions");
  const html = items.map(mentionHtml).join("");
  list.innerHTML = append ? list.innerHTML + html : (html || `<li class="empty">No mentions match these filters.</li>`);
  $("#m-count").textContent = `(${fmt.format(total)})`;
  $("#more").hidden = state.offset + items.length >= total;
}

function mentionHtml(m) {
  const sent = m.sentiment_label !== "neutral" ? `<span class="pill ${m.sentiment_label}">${m.sentiment_label}</span>` : "";
  return `<li class="mention ${m.is_read ? "" : "unread"}" data-id="${m.id}">
    <div>
      <a class="m-title" href="${esc(m.url)}" target="_blank" rel="noopener noreferrer">${esc(m.title)}</a>
      <div class="m-meta">
        <span class="pill kw">${esc(m.keyword)}</span>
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

$("#mentions").addEventListener("click", async (e) => {
  const li = e.target.closest(".mention");
  if (!li) return;
  const id = li.dataset.id;
  if (e.target.closest(".m-title") && li.classList.contains("unread")) {
    li.classList.remove("unread");
    $(".read", li).textContent = "Mark unread";
    api(`/api/mentions/${id}`, { method: "PATCH", body: { is_read: true } });
  } else if (e.target.closest(".star")) {
    const btn = e.target.closest(".star");
    const on = !btn.classList.contains("on");
    await api(`/api/mentions/${id}`, { method: "PATCH", body: { starred: on } });
    btn.classList.toggle("on", on);
    btn.textContent = on ? "★ Starred" : "☆ Star";
  } else if (e.target.closest(".read")) {
    const read = li.classList.contains("unread");
    await api(`/api/mentions/${id}`, { method: "PATCH", body: { is_read: read } });
    li.classList.toggle("unread", !read);
    e.target.textContent = read ? "Mark unread" : "Mark read";
  }
});

$("#more").addEventListener("click", () => { state.offset += state.pageSize; loadMentions(true); });
$("#mark-read").addEventListener("click", async () => {
  const { updated } = await api(`/api/mentions/mark-read?${filterParams()}`, { method: "POST" });
  toast(`${updated} marked as read`);
  refreshDashboard();
});

["#f-keyword", "#f-source", "#f-sentiment", "#f-unread", "#f-starred"].forEach((s) => $(s).addEventListener("change", refreshDashboard));
let qTimer;
$("#f-q").addEventListener("input", () => { clearTimeout(qTimer); qTimer = setTimeout(refreshDashboard, 300); });
$$("#f-days button").forEach((b) => b.addEventListener("click", () => {
  $$("#f-days button").forEach((x) => x.classList.toggle("on", x === b));
  state.days = b.dataset.days;
  refreshDashboard();
}));
window.addEventListener("resize", () => state.stats && renderDaily(state.stats.daily));

function fillFilterOptions() {
  const kwSel = $("#f-keyword"), srcSel = $("#f-source");
  const kv = kwSel.value, sv = srcSel.value;
  kwSel.innerHTML = `<option value="">All keywords</option>` + state.keywords.map((k) => `<option value="${k.id}">${esc(k.term)}</option>`).join("");
  srcSel.innerHTML = `<option value="">All sources</option>` + state.sources.map((s) => `<option value="${s.key}">${esc(s.label)}</option>`).join("");
  kwSel.value = kv; srcSel.value = sv;
}

// ------------------------------------------------------------------ keywords
async function loadKeywords() {
  state.keywords = await api("/api/keywords");
  fillFilterOptions();
  $("#kw-list").innerHTML = state.keywords.map((k) => `
    <tr data-id="${k.id}">
      <td><b>${esc(k.term)}</b></td>
      <td><input class="kw-ex" value="${esc(k.exclude)}" placeholder="none" style="width:100%"></td>
      <td class="num">${fmt.format(k.mention_count)}</td>
      <td><label class="switch"><input type="checkbox" class="kw-on" ${k.enabled ? "checked" : ""}><span></span></label></td>
      <td><button class="btn kw-run">Run</button> <button class="btn danger kw-del">Delete</button></td>
    </tr>`).join("") || `<tr><td colspan="5" class="empty">No keywords yet. Add your first one above.</td></tr>`;
}

$("#kw-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api("/api/keywords", { method: "POST", body: { term: f.get("term"), exclude: f.get("exclude") } });
    e.target.reset();
    await loadKeywords();
    toast("Keyword added. Press Run to collect now.");
  } catch (err) { toast(err.message); }
});

$("#kw-list").addEventListener("change", async (e) => {
  const id = e.target.closest("tr")?.dataset.id;
  if (!id) return;
  try {
    if (e.target.classList.contains("kw-on")) await api(`/api/keywords/${id}`, { method: "PATCH", body: { enabled: e.target.checked } });
    if (e.target.classList.contains("kw-ex")) { await api(`/api/keywords/${id}`, { method: "PATCH", body: { exclude: e.target.value } }); toast("Exclusions saved"); }
  } catch (err) { toast(err.message); }
});

$("#kw-list").addEventListener("click", async (e) => {
  const tr = e.target.closest("tr");
  if (!tr?.dataset.id) return;
  if (e.target.classList.contains("kw-del")) {
    const term = $("b", tr).textContent;
    if (!confirm(`Delete "${term}" and all of its mentions?`)) return;
    await api(`/api/keywords/${tr.dataset.id}`, { method: "DELETE" });
    loadKeywords();
  } else if (e.target.classList.contains("kw-run")) {
    startRun(tr.dataset.id);
  }
});

// ------------------------------------------------------------------ sources & feeds
async function loadSources() {
  const [sources, feeds] = await Promise.all([api("/api/sources"), api("/api/feeds")]);
  state.sources = sources;
  fillFilterOptions();
  $("#src-list").innerHTML = sources.map((s) => `
    <div class="src">
      <div><div class="cat">${esc(s.category)}</div><b>${esc(s.label)}</b>
        ${s.configured ? "" : `<span class="pill warn" title="Set ${esc(s.missing.join(", "))}">needs key</span>`}</div>
      <label class="switch"><input type="checkbox" data-src="${s.key}" ${s.enabled ? "checked" : ""}><span></span></label>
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

$("#src-list").addEventListener("change", async (e) => {
  const key = e.target.dataset.src;
  if (key) await api(`/api/sources/${key}`, { method: "PATCH", body: { enabled: e.target.checked } });
});

$("#feed-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  try {
    await api("/api/feeds", { method: "POST", body: f });
    e.target.reset();
    loadSources();
  } catch (err) { toast(err.message); }
});

$("#feed-list").addEventListener("change", async (e) => {
  const id = e.target.closest("tr")?.dataset.id;
  if (id && e.target.classList.contains("feed-on")) await api(`/api/feeds/${id}`, { method: "PATCH", body: { enabled: e.target.checked } });
});
$("#feed-list").addEventListener("click", async (e) => {
  const tr = e.target.closest("tr");
  if (tr?.dataset.id && e.target.classList.contains("feed-del") && confirm("Remove this feed?")) {
    await api(`/api/feeds/${tr.dataset.id}`, { method: "DELETE" });
    loadSources();
  }
});

// ------------------------------------------------------------------ settings & runs
async function loadSettings() {
  const s = await api("/api/settings");
  const f = $("#settings-form");
  for (const [k, v] of Object.entries(s)) f.elements[k].value = v;
  renderRuns((await api("/api/status")).runs);
}

$("#settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    await api("/api/settings", { method: "PUT", body: {
      interval_minutes: Number(f.interval_minutes.value), retention_days: Number(f.retention_days.value), webhook_url: f.webhook_url.value,
    } });
    $("#settings-msg").textContent = "Saved.";
    setTimeout(() => ($("#settings-msg").textContent = ""), 2500);
    pollStatus();
  } catch (err) { toast(err.message); }
});

function renderRuns(runs) {
  const cls = { ok: "ok", partial: "warn", failed: "err", interrupted: "err", running: "" };
  $("#run-list").innerHTML = runs.map((r) => {
    const details = Object.entries(r.summary || {}).map(([k, v]) =>
      `${esc(k === "_run" ? "Run" : sourceLabel(k))}: ${v.new} new${v.errors.length ? ` <span class="pill err" title="${esc(v.errors.join("\n"))}">${esc(v.errors[0])}${v.errors.length > 1 ? ` +${v.errors.length - 1}` : ""}</span>` : ""}`).join(" · ");
    return `<tr><td title="${esc(r.started_at)}">${new Date(r.started_at).toLocaleString()}</td>
      <td><span class="pill ${cls[r.status] ?? ""}">${esc(r.status)}</span></td>
      <td class="num">${fmt.format(r.new_mentions)}</td><td class="errs">${details}</td></tr>`;
  }).join("") || `<tr><td colspan="4" class="empty">No runs yet.</td></tr>`;
}

let wasRunning = false;
async function pollStatus() {
  try {
    const s = await api("/api/status");
    const btn = $("#run-now");
    btn.disabled = s.running;
    btn.textContent = s.running ? "Collecting…" : "Run now";
    const last = s.runs[0];
    $("#run-status").textContent = s.running ? "" :
      [last ? `Last run ${timeAgo(last.started_at)}${last.new_mentions ? ` · ${last.new_mentions} new` : ""}` : "",
       s.next_run_at ? `next ${new Date(s.next_run_at) <= new Date() ? "soon" : new Date(s.next_run_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "auto-run off"]
        .filter(Boolean).join(" · ");
    if (wasRunning && !s.running) {
      toast(last ? `Run finished: ${last.new_mentions} new mention(s)` : "Run finished");
      refreshActiveView();
    }
    wasRunning = s.running;
    if ($("#view-settings").classList.contains("active")) renderRuns(s.runs);
  } catch {}
}

function refreshActiveView() {
  const v = $(".tab.active").dataset.view;
  if (v === "dashboard") refreshDashboard();
  else if (v === "keywords") loadKeywords();
}

async function startRun(keywordId) {
  try {
    await api(`/api/run${keywordId ? `?keyword_id=${keywordId}` : ""}`, { method: "POST" });
    wasRunning = true;
    toast("Collection started…");
    pollStatus();
  } catch (err) { toast(err.message); }
}
$("#run-now").addEventListener("click", () => startRun());

// ------------------------------------------------------------------ boot
(async function boot() {
  [state.sources, state.keywords] = await Promise.all([api("/api/sources"), api("/api/keywords")]);
  fillFilterOptions();
  await refreshDashboard();
  pollStatus();
  setInterval(pollStatus, 4000);
})();
