// Edge Function "collect".
//   POST {action: "run", keyword_id?, watchlist_id?}  start a collection run (signed-in member, or pg_cron with x-cron-secret)
//   POST {action: "sources"}           channel catalogue with "configured" flags (signed-in member)
// Deployed with --no-verify-jwt because pg_cron authenticates with a shared secret instead of a JWT;
// user requests are verified below.
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { readBearer, safeEqual } from "../_shared/auth.ts";
import { catalogue, type Ctx } from "../_shared/collectors.ts";
import { isDue as scheduleDue, type Schedule } from "../_shared/schedule.ts";
import { errorDetails, type LogEntry, Logger } from "../_shared/log.ts";
import { type MentionRow, runCollection, type Store } from "../_shared/runner.ts";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;

/**
 * Server-side key for the function's database writes. Uses the new secret API key, which Supabase injects as
 * SUPABASE_SECRET_KEYS = {"default": "sb_secret_…", …}. Falls back to the legacy service_role JWT
 * (retired in 2027) so the function keeps working on projects that have not created secret keys yet.
 */
function secretKey(): string {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const keys = JSON.parse(raw) as Record<string, string>;
      const key = keys.default ?? Object.values(keys)[0];
      if (key) return key;
    } catch {
      console.error("SUPABASE_SECRET_KEYS is not valid JSON");
    }
  }
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) {
    console.warn("Using the legacy service_role key. Create a secret API key in the dashboard before legacy keys are retired.");
    return legacy;
  }
  throw new Error("No secret API key available: create one under Project Settings > API Keys");
}

const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";
const BUDGET_MS = Number(Deno.env.get("RUN_BUDGET_SECONDS") ?? "120") * 1000;

const CORS = {
  "Access-Control-Allow-Origin": Deno.env.get("ALLOWED_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });


function supabaseStore(db: SupabaseClient): Store {
  const must = <T>(r: { data: T; error: { message: string } | null }): T => {
    if (r.error) throw new Error(r.error.message);
    return r.data;
  };
  return {
    async keywords(keywordId, watchlistId) {
      if (watchlistId) {
        const rows = must(await db.from("keywords").select("id, term, exclude, watchlist_companies!inner(watchlist_id)")
          .eq("enabled", true).eq("watchlist_companies.watchlist_id", watchlistId)) as
          Array<{ id: number; term: string; exclude: string }>;
        return rows.map(({ id, term, exclude }) => ({ id, term, exclude }));
      }
      let q = db.from("keywords").select("id, term, exclude").eq("enabled", true);
      if (keywordId) q = q.eq("id", keywordId);
      return must(await q);
    },
    async enabledSources() {
      return new Set(must(await db.from("sources").select("key").eq("enabled", true)).map((r) => r.key));
    },
    async feeds() {
      return must(await db.from("feeds").select("id, name, url, kind").eq("enabled", true));
    },
    async insertMentions(rows) {
      if (!rows.length) return [];
      const r = await db.from("mentions")
        .upsert(rows, { onConflict: "keyword_id,dedupe_key", ignoreDuplicates: true })
        .select("keyword_id, source, source_name, title, url, snippet, author, published_at, sentiment, sentiment_label, dedupe_key");
      return must(r) as MentionRow[];
    },
    async settings() {
      return must(await db.from("app_settings").select("retention_days, webhook_url").eq("id", 1).single());
    },
    async purgeOlderThan(days) {
      const logCutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
      must(await db.from("logs").delete().lt("created_at", logCutoff));
      if (days <= 0) return;
      const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
      must(await db.from("mentions").delete().eq("starred", false).lt("fetched_at", cutoff));
    },
    async finishRun(runId, status, newMentions, summary) {
      must(await db.from("runs").update({
        status, new_mentions: newMentions, summary, finished_at: new Date().toISOString(),
      }).eq("id", runId));
    },
    async lastChecks() {
      // keywords × channels can pass the API's 1000-row page, so read it in pages.
      const out = new Map<string, number>();
      for (let from = 0; ; from += 1000) {
        const rows = must(await db.from("checks").select("keyword_id, source, last_checked_at")
          .order("keyword_id").order("source").range(from, from + 999)) as
          Array<{ keyword_id: number; source: string; last_checked_at: string }>;
        for (const r of rows) out.set(`${r.keyword_id}:${r.source}`, Date.parse(r.last_checked_at));
        if (rows.length < 1000) return out;
      }
    },
    async markChecked(pairs) {
      const now = new Date().toISOString();
      for (let i = 0; i < pairs.length; i += 500) {
        must(await db.from("checks").upsert(
          pairs.slice(i, i + 500).map((p) => ({ ...p, last_checked_at: now })),
          { onConflict: "keyword_id,source" },
        ));
      }
    },
  };
}

/** For cron calls: is a run due under the schedule in app_settings? Also records that the scheduler checked in. */
async function isDue(db: SupabaseClient): Promise<boolean> {
  await db.from("app_settings").update({ last_cron_at: new Date().toISOString() }).eq("id", 1);
  const { data: s } = await db.from("app_settings")
    .select("schedule_mode, interval_minutes, daily_times, timezone").eq("id", 1).single();
  if (!s || s.schedule_mode === "off") return false;
  const { count } = await db.from("keywords").select("id", { count: "exact", head: true }).eq("enabled", true);
  if (!count) return false;
  const { data: last } = await db.from("runs").select("started_at").order("started_at", { ascending: false }).limit(1).maybeSingle();
  return scheduleDue(s as Schedule, last ? new Date(last.started_at) : null);
}

/** Scheduled calls carry x-cron-secret: generated in Vault by the database (or the older CRON_SECRET env). */
async function checkCronSecret(db: SupabaseClient, presented: string): Promise<boolean> {
  if (!presented) return false;
  if (CRON_SECRET && safeEqual(presented, CRON_SECRET)) return true;
  const { data, error } = await db.rpc("check_cron_secret", { p_secret: presented });
  if (error) throw new Error(`Could not verify the scheduler secret: ${error.message}`);
  return data === true;
}

function logSink(db: SupabaseClient) {
  return async (entries: LogEntry[]) => {
    const { error } = await db.from("logs").insert(entries);
    if (error) throw new Error(error.message);
  };
}

async function handle(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  const db = createClient(SUPABASE_URL, secretKey(), { auth: { persistSession: false, autoRefreshToken: false } });
  const log = new Logger(null, logSink(db));
  const presented = req.headers.get("x-cron-secret") ?? "";
  const isCron = await checkCronSecret(db, presented);
  const action = body.action ?? "run";

  // A request that sends x-cron-secret but doesn't match: the Vault secret was changed or replaced.
  if (presented && !isCron) {
    log.error("auth", "Scheduled call rejected: x-cron-secret does not match the soclistening_cron_secret Vault secret.");
    await log.flush();
    return json({ error: "Invalid cron secret" }, 401);
  }

  let userEmail: string | undefined;
  if (!isCron) {
    const bearer = readBearer(req.headers.get("Authorization"));
    if (bearer.kind === "missing") return json({ error: "Sign in required" }, 401);
    if (bearer.kind === "not-a-user-token") {
      // e.g. the publishable key, which supabase-js sends when it has no session: the sign-in never made it in.
      console.warn(JSON.stringify({ level: "warn", source: "auth", message: "Request carried no user token", token_prefix: bearer.prefix }));
      return json({ error: "The request didn't include your sign-in. Reload the page and try again." }, 401);
    }
    const { data: auth, error: authError } = await db.auth.getUser(bearer.token);
    if (!auth.user) {
      console.warn(JSON.stringify({ level: "warn", source: "auth", message: "Rejected request with an invalid or expired token", error: authError?.message }));
      return json({ error: "Your session has expired. Sign in again.", reason: authError?.message }, 401);
    }
    userEmail = auth.user.email;
    const { data: member, error: memberError } = await db.from("members").select("user_id").eq("user_id", auth.user.id).maybeSingle();
    if (memberError) throw new Error(`Could not check membership: ${memberError.message}`);
    if (!member) {
      log.warn("auth", `Request from non-member ${userEmail} refused`, { action });
      await log.flush();
      return json({ error: "Your account has not been given access yet" }, 403);
    }
  }

  const env = Deno.env.toObject();
  if (action === "sources") return json(catalogue(env));
  if (action !== "run") return json({ error: `Unknown action "${action}"` }, 400);

  if (isCron && !(await isDue(db))) {
    log.debug("cron", "Scheduled check: no run due");
    return json({ skipped: "not due" });
  }

  // Runs abandoned by a function instance that hit its time limit.
  const { data: stale } = await db.from("runs").update({ status: "interrupted", finished_at: new Date().toISOString() })
    .eq("status", "running").lt("started_at", new Date(Date.now() - 15 * 60_000).toISOString()).select("id");
  for (const r of stale ?? []) log.warn("run", "Run marked interrupted: it never finished (time limit reached?)", { interrupted_run: r.id });

  const keywordId = Number.isInteger(body.keyword_id) ? body.keyword_id : null;
  const watchlistId = !isCron && Number.isInteger(body.watchlist_id) ? body.watchlist_id : null;
  let watchlistName = "";
  if (watchlistId) {
    const { data: wl } = await db.from("watchlists").select("name").eq("id", watchlistId).maybeSingle();
    if (!wl) return json({ error: "That watchlist no longer exists. Reload the page." }, 404);
    watchlistName = wl.name;
    const companies = await supabaseStore(db).keywords(null, watchlistId);
    if (!companies.length) return json({ error: `"${wl.name}" has no active companies to collect.` }, 400);
  }
  const { data: run, error } = await db.from("runs")
    .insert({ trigger: isCron ? "cron" : "manual", keyword_id: keywordId, watchlist_id: watchlistId })
    .select("id").single();
  if (error) {
    await log.flush();
    // 23505: the partial unique index allows only one run in progress.
    if (error.code === "23505") return json({ error: "A collection run is already in progress" }, 409);
    throw new Error(`Could not start a run: ${error.message}`);
  }

  log.withRun(run.id).info("run", `Run requested (${isCron ? "schedule" : `manual, by ${userEmail}`})${watchlistName ? ` for watchlist "${watchlistName}"` : ""}`, {
    keyword_id: keywordId, watchlist_id: watchlistId,
  });
  const ctx: Ctx = { fetch, env, userAgent: env.SOCLISTEN_USER_AGENT || "REstackForecaster/1.0 (keyword monitor)" };
  EdgeRuntime.waitUntil(runCollection(supabaseStore(db), ctx, { runId: run.id, keywordId, watchlistId, budgetMs: BUDGET_MS, log }));
  return json({ started: true, run_id: run.id }, 202);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    return await handle(req);
  } catch (err) {
    // Unexpected failures: full detail in the function logs, a readable message for the dashboard.
    console.error(JSON.stringify({ level: "error", source: "function", message: "Unhandled error", ...errorDetails(err), stack: (err as Error)?.stack }));
    return json({ error: `Server error: ${(err as Error)?.message ?? String(err)}` }, 500);
  }
});
