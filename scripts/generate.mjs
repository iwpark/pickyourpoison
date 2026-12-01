// Regenerates data/results.json, the cached results every visitor sees.
//
//   HOPSCOTCH_API_KEY=... node scripts/generate.mjs
//
// Needs Node 18+ (built-in fetch). About 36 + 18 API calls per run.
// If PROGRESS_TOKEN is set and config.js has a refreshURL, live progress is sent to
// the Worker so the website can show it while the run is going.

import { writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG } from "../config.js";
import { runAll, listModels, resolveModels } from "../pipeline.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const apiKey = process.env.HOPSCOTCH_API_KEY;
const baseURL = process.env.HOPSCOTCH_BASE_URL || CONFIG.baseURL;

if (!apiKey || !baseURL) {
  console.error("Set HOPSCOTCH_API_KEY and HOPSCOTCH_BASE_URL (or CONFIG.baseURL in config.js).");
  process.exit(1);
}

/* Live progress → Worker */
const progressURL = CONFIG.refreshURL && process.env.PROGRESS_TOKEN ? CONFIG.refreshURL.replace(/\/+$/, "") + "/progress" : null;
const snap = {
  runId: process.env.GITHUB_RUN_ID || null,
  startedAt: new Date().toISOString(),
  phase: "starting", // starting | asking | judging | saving | failed
  models: CONFIG.models.map(({ id, name }) => ({ id, name })),
  cells: {},   // "asker>target": { s: pending|asking|done|declined|failed, n?, e? }
  judging: {}, // target: pending|working|done
  updatedAt: null,
};
for (const a of CONFIG.models) for (const t of CONFIG.models) snap.cells[`${a.id}>${t.id}`] = { s: "pending" };
for (const t of CONFIG.models) snap.judging[t.id] = "pending";

let lastSent = 0, timer = null, chain = Promise.resolve(), warned = false;
function sendProgress(force = false) {
  if (!progressURL) return;
  const now = Date.now();
  if (!force && now - lastSent < 1500) {
    if (!timer) timer = setTimeout(() => { timer = null; sendProgress(true); }, 1500 - (now - lastSent));
    return;
  }
  clearTimeout(timer); timer = null;
  lastSent = now;
  snap.updatedAt = new Date().toISOString();
  const body = JSON.stringify(snap);
  chain = chain.then(() => fetch(progressURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Progress-Token": process.env.PROGRESS_TOKEN },
    body,
  }).then((r) => {
    if (!r.ok && !warned) { warned = true; console.warn(`Progress update refused by the Worker: HTTP ${r.status}`); }
  }).catch((err) => {
    if (!warned) { warned = true; console.warn(`Progress update failed: ${err.message}`); }
  }));
}

function onEvent(ev) {
  if (ev.type === "ask-start") { snap.phase = "asking"; snap.cells[`${ev.a}>${ev.t}`] = { s: "asking" }; }
  if (ev.type === "ask-done") {
    const r = ev.result;
    snap.cells[`${ev.a}>${ev.t}`] = r.error ? { s: "failed", e: r.error.slice(0, 140) } : r.refused ? { s: "declined", e: (r.reason || "").slice(0, 140) } : { s: "done", n: r.items.length };
  }
  if (ev.type === "judge-start") { snap.phase = "judging"; snap.judging[ev.t] = "working"; }
  if (ev.type === "judge-done") snap.judging[ev.t] = "done";
  sendProgress();
}

try {
  sendProgress(true);
  // Swap in live IDs if Hopscotch moved a model to another host prefix.
  const { cfg, report } = resolveModels(CONFIG, await listModels({ apiKey, baseURL }));
  for (const r of report) if (r.status === "resolved") console.log(`Using ${r.id} for ${r.m.name} (config: ${r.m.model})`);
  const missing = report.filter((r) => r.status === "missing");
  if (missing.length) throw new Error(`Not on Hopscotch: ${missing.map((r) => r.m.model).join(", ")}. Run scripts/check-models.mjs.`);

  const results = await runAll({ apiKey, baseURL }, cfg, (done, total, label, r) => {
    const note = r?.error ? `  ERROR ${r.error}` : r?.refused ? `  declined: ${r.reason}` : "";
    console.log(`[${String(done).padStart(2)}/${total}] ${label}${note}`);
  }, onEvent);

  await mkdir(join(root, "data"), { recursive: true });
  await writeFile(join(root, "data", "results.json"), JSON.stringify(results, null, 2));
  console.log("Wrote data/results.json");

  snap.phase = "saving";
  sendProgress(true);
  await chain;
} catch (err) {
  console.error(err.message || err);
  snap.phase = "failed";
  sendProgress(true);
  await chain;
  process.exit(1);
}
