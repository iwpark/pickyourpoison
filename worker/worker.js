// Pick Your Poison: refresh server (Cloudflare Worker).
//
// Holds a GitHub token so the public website never sees a secret. The Hopscotch key
// stays in the repo's GitHub Actions secrets; this Worker only starts the
// "Generate results" workflow, reports on it, and relays live progress.
//
//   GET  /status    latest refresh run, cooldown, and live progress while running
//   POST /refresh   start a refresh (refused while one runs or during the cooldown)
//   GET  /results   the newest data/results.json straight from the repo
//   POST /progress  progress snapshots from the GitHub Action (needs X-Progress-Token)
//
// Setup (Cloudflare dashboard, see README.md):
//   Secret  GITHUB_TOKEN    fine-grained token: Actions read/write, Contents read
//   Secret  PROGRESS_TOKEN  any long random string; the same value as the GitHub secret
//   D1 binding  DB          a D1 database (stores progress, cooldown, cached run status)
// Without DB and PROGRESS_TOKEN everything still works, just without live progress.

const REPO = "iwpark/pickyourpoison";
const WORKFLOW = "generate.yml";
const BRANCH = "main";
const COOLDOWN_MS = 2 * 60 * 1000;
const RUN_CACHE_MS = 4000; // reuse GitHub's run status this long, so many viewers don't hit GitHub's rate limit
const ALLOWED_ORIGINS = ["https://iwpark.github.io", "http://localhost:3000", "http://localhost:8000"];

let lastDispatch = 0; // per-instance fallback when there is no DB
let dbReady = false;

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/progress" && request.method === "POST") {
        if (!env.PROGRESS_TOKEN || request.headers.get("X-Progress-Token") !== env.PROGRESS_TOKEN) return json({ error: "Bad progress token." }, cors, 401);
        if (!env.DB) return json({ error: "No D1 database bound as DB." }, cors, 503);
        const text = await request.text();
        if (text.length > 100000) return json({ error: "Too large." }, cors, 413);
        const snap = JSON.parse(text);
        if (!snap || typeof snap !== "object" || !snap.cells) return json({ error: "Not a progress snapshot." }, cors, 400);
        await kvSet(env, "progress", snap);
        return new Response(null, { status: 204, headers: cors });
      }

      if (!env.GITHUB_TOKEN) return json({ error: "The server has no GITHUB_TOKEN secret yet." }, cors, 500);

      if (path === "/status" && request.method === "GET") return json(await status(env), cors);

      if (path === "/refresh" && request.method === "POST") {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "Refreshes must come from the website." }, cors, 403);
        const s = await status(env, true);
        if (s.running) return json({ ...s, error: "A refresh is already running." }, cors, 409);
        if (s.cooldownRemaining > 0) return json({ ...s, error: "Cooling down." }, cors, 429);

        await gh(env, `/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
        lastDispatch = Date.now();
        await kvSet(env, "lastDispatch", lastDispatch);
        await kvDelete(env, "run"); // next /status re-reads GitHub
        await kvDelete(env, "progress");
        return json({ started: true, startedAt: new Date(lastDispatch).toISOString(), running: true, cooldownRemaining: COOLDOWN_MS, cooldownMs: COOLDOWN_MS, progressEnabled: !!(env.DB && env.PROGRESS_TOKEN) }, cors, 202);
      }

      if (path === "/results" && request.method === "GET") {
        const r = await gh(env, `/contents/data/results.json?ref=${BRANCH}`, { headers: { Accept: "application/vnd.github.raw+json" } });
        return new Response(await r.text(), { headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
      }

      return json({ error: "Not found" }, cors, 404);
    } catch (err) {
      return json({ error: String(err.message || err) }, cors, 502);
    }
  },
};

async function latestRun(env, fresh = false) {
  const cached = await kvGet(env, "run");
  if (!fresh && cached && Date.now() - cached.t < RUN_CACHE_MS) return cached.v;
  const r = await gh(env, `/actions/workflows/${WORKFLOW}/runs?per_page=1&event=workflow_dispatch`);
  const run = (await r.json()).workflow_runs?.[0];
  const v = run ? { id: run.id, created_at: run.created_at, status: run.status, conclusion: run.conclusion, updated_at: run.updated_at } : null;
  await kvSet(env, "run", v);
  return v;
}

async function status(env, fresh = false) {
  const run = await latestRun(env, fresh);
  const now = Date.now();
  const dispatched = Math.max(lastDispatch, Number((await kvGet(env, "lastDispatch"))?.v) || 0);
  const runStart = run ? Date.parse(run.created_at) : 0;
  const lastStart = Math.max(runStart, dispatched);
  const pendingDispatch = dispatched > runStart + 5000 && now - dispatched < 60000; // dispatched, not listed yet
  const running = pendingDispatch || (run ? run.status !== "completed" : false);

  // Live progress while running; the finished run's final grid afterwards (the site shows it collapsed).
  let progress = null;
  const p = (await kvGet(env, "progress"))?.v;
  if (p) {
    const sameRun = run && String(p.runId) === String(run.id);
    if (running && (pendingDispatch || !run || sameRun || !p.runId)) progress = p;
    else if (!running && sameRun) progress = p;
  }
  return {
    running,
    runId: pendingDispatch ? null : run?.id ?? null,
    startedAt: lastStart ? new Date(lastStart).toISOString() : null,
    status: pendingDispatch ? "queued" : run?.status ?? null,
    conclusion: pendingDispatch ? null : run?.conclusion ?? null,
    finishedAt: !running && run ? run.updated_at : null,
    cooldownRemaining: Math.max(0, lastStart + COOLDOWN_MS - now),
    cooldownMs: COOLDOWN_MS,
    progressEnabled: !!(env.DB && env.PROGRESS_TOKEN),
    progress,
  };
}

/* Tiny key-value store on D1 (strongly consistent, unlike KV). */
async function db(env) {
  if (!env.DB) return null;
  if (!dbReady) {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)").run();
    dbReady = true;
  }
  return env.DB;
}
async function kvGet(env, k) {
  const d = await db(env);
  if (!d) return null;
  const row = await d.prepare("SELECT v, t FROM kv WHERE k = ?").bind(k).first();
  return row ? { v: JSON.parse(row.v), t: row.t } : null;
}
async function kvSet(env, k, v) {
  const d = await db(env);
  if (!d) return;
  await d.prepare("INSERT INTO kv (k, v, t) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, t = excluded.t")
    .bind(k, JSON.stringify(v), Date.now()).run();
}
async function kvDelete(env, k) {
  const d = await db(env);
  if (d) await d.prepare("DELETE FROM kv WHERE k = ?").bind(k).run();
}

async function gh(env, path, init = {}) {
  const res = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "User-Agent": "pick-your-poison-worker",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`GitHub ${res.status}: ${text.slice(0, 160)}`);
  }
  return res;
}

function json(body, cors, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
