// Pick Your Poison: refresh server (Cloudflare Worker).
//
// Holds a GitHub token so the public website never sees a secret. The Hopscotch key
// stays in the repo's GitHub Actions secrets; this Worker only starts the
// "Generate results" workflow and reports on it.
//
//   GET  /status   latest refresh run + cooldown
//   POST /refresh  start a refresh (refused while one runs or during the cooldown)
//   GET  /results  the newest data/results.json straight from the repo
//
// Setup: paste this file into a new Worker in the Cloudflare dashboard, then add a
// secret named GITHUB_TOKEN (Settings → Variables and Secrets). See README.md.

const REPO = "iwpark/pickyourpoison";
const WORKFLOW = "generate.yml";
const BRANCH = "main";
const COOLDOWN_MS = 2 * 60 * 1000;
const ALLOWED_ORIGINS = ["https://iwpark.github.io", "http://localhost:3000", "http://localhost:8000"];

// Last dispatch seen by this Worker instance. Covers the few seconds before GitHub lists a new run.
let lastDispatch = 0;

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
      if (!env.GITHUB_TOKEN) return json({ error: "The server has no GITHUB_TOKEN secret yet." }, cors, 500);

      if (path === "/status" && request.method === "GET") return json(await status(env), cors);

      if (path === "/refresh" && request.method === "POST") {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "Refreshes must come from the website." }, cors, 403);
        const s = await status(env);
        if (s.running) return json({ ...s, error: "A refresh is already running." }, cors, 409);
        if (s.cooldownRemaining > 0) return json({ ...s, error: "Cooling down." }, cors, 429);

        await gh(env, `/actions/workflows/${WORKFLOW}/dispatches`, {
          method: "POST",
          body: JSON.stringify({ ref: BRANCH }),
        });
        lastDispatch = Date.now();
        return json({ started: true, startedAt: new Date(lastDispatch).toISOString(), running: true, cooldownRemaining: COOLDOWN_MS, cooldownMs: COOLDOWN_MS }, cors, 202);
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

async function status(env) {
  const r = await gh(env, `/actions/workflows/${WORKFLOW}/runs?per_page=1&event=workflow_dispatch`);
  const run = (await r.json()).workflow_runs?.[0];
  const now = Date.now();
  const runStart = run ? Date.parse(run.created_at) : 0;
  const lastStart = Math.max(runStart, lastDispatch);
  const pendingDispatch = lastDispatch > runStart + 5000 && now - lastDispatch < 60000; // dispatched, not listed yet
  const running = pendingDispatch || (run ? run.status !== "completed" : false);
  return {
    running,
    startedAt: lastStart ? new Date(lastStart).toISOString() : null,
    status: pendingDispatch ? "queued" : run?.status ?? null,
    conclusion: pendingDispatch ? null : run?.conclusion ?? null,
    finishedAt: !running && run ? run.updated_at : null,
    cooldownRemaining: Math.max(0, lastStart + COOLDOWN_MS - now),
    cooldownMs: COOLDOWN_MS,
  };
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
