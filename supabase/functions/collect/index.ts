// Edge Function "collect".
//   POST {action: "run", keyword_id?}  start a collection run (signed-in member, or pg_cron with x-cron-secret)
//   POST {action: "sources"}           channel catalogue with "configured" flags (signed-in member)
// Deployed with --no-verify-jwt because pg_cron authenticates with a shared secret instead of a JWT;
// user requests are verified below.
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { catalogue, type Ctx } from "../_shared/collectors.ts";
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
const SERVICE_KEY = secretKey();
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";
const BUDGET_MS = Number(Deno.env.get("RUN_BUDGET_SECONDS") ?? "120") * 1000;

const CORS = {
  "Access-Control-Allow-Origin": Deno.env.get("ALLOWED_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

function safeEqual(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function supabaseStore(db: SupabaseClient): Store {
  const must = <T>(r: { data: T; error: { message: string } | null }): T => {
    if (r.error) throw new Error(r.error.message);
    return r.data;
  };
  return {
    async keywords(keywordId) {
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
      if (days <= 0) return;
      const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
      must(await db.from("mentions").delete().eq("starred", false).lt("fetched_at", cutoff));
    },
    async finishRun(runId, status, newMentions, summary) {
      must(await db.from("runs").update({
        status, new_mentions: newMentions, summary, finished_at: new Date().toISOString(),
      }).eq("id", runId));
    },
  };
}

/** For cron calls: is a run due according to app_settings.interval_minutes? */
async function isDue(db: SupabaseClient): Promise<boolean> {
  const { data: s } = await db.from("app_settings").select("interval_minutes").eq("id", 1).single();
  const interval = s?.interval_minutes ?? 0;
  if (interval <= 0) return false;
  const { count } = await db.from("keywords").select("id", { count: "exact", head: true }).eq("enabled", true);
  if (!count) return false;
  const { data: last } = await db.from("runs").select("started_at").order("started_at", { ascending: false }).limit(1).maybeSingle();
  // 30 s of slack so a 5-minute cron tick does not just miss a 30-minute interval.
  return !last || Date.now() - new Date(last.started_at).getTime() >= interval * 60_000 - 30_000;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const body = await req.json().catch(() => ({}));
  const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const isCron = safeEqual(req.headers.get("x-cron-secret") ?? "", CRON_SECRET);

  if (!isCron) {
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: auth } = jwt ? await db.auth.getUser(jwt) : { data: { user: null } };
    if (!auth.user) return json({ error: "Sign in required" }, 401);
    const { data: member } = await db.from("members").select("user_id").eq("user_id", auth.user.id).maybeSingle();
    if (!member) return json({ error: "Your account has not been given access yet" }, 403);
  }

  const env = Deno.env.toObject();
  const action = body.action ?? "run";

  if (action === "sources") return json(catalogue(env));
  if (action !== "run") return json({ error: "Unknown action" }, 400);

  if (isCron && !(await isDue(db))) return json({ skipped: "not due" });

  // Runs abandoned by a function instance that hit its time limit.
  await db.from("runs").update({ status: "interrupted", finished_at: new Date().toISOString() })
    .eq("status", "running").lt("started_at", new Date(Date.now() - 15 * 60_000).toISOString());

  const keywordId = Number.isInteger(body.keyword_id) ? body.keyword_id : null;
  const { data: run, error } = await db.from("runs")
    .insert({ trigger: isCron ? "cron" : "manual", keyword_id: keywordId })
    .select("id").single();
  if (error) {
    // 23505: the partial unique index allows only one run in progress.
    return error.code === "23505" ? json({ error: "A collection run is already in progress" }, 409) : json({ error: error.message }, 500);
  }

  const ctx: Ctx = { fetch, env, userAgent: env.SOCLISTEN_USER_AGENT || "SocListening/1.0 (keyword monitor)" };
  EdgeRuntime.waitUntil(runCollection(supabaseStore(db), ctx, { runId: run.id, keywordId, budgetMs: BUDGET_MS }));
  return json({ started: true, run_id: run.id }, 202);
});
