# Pick Your Poison

CS193T project. Pick an AI model, and every other model tells you about its controversies. The model you picked answers the same question about itself.

All models are called through [Hopscotch](https://hopscotchlabs.ai), an OpenAI-compatible gateway, so one API key covers every company.

## Files

| File | What it does |
| --- | --- |
| `index.html` | The whole website (no build step) |
| `config.js` | Models, Hopscotch base URL, judges, categories, thresholds |
| `pipeline.js` | Prompts, API calls, clustering, severity, harshness scores |
| `scripts/check-models.mjs` | Confirms every model ID in `config.js` exists on Hopscotch |
| `scripts/generate.mjs` | Regenerates the cached `data/results.json` from the command line |
| `worker/worker.js` | Cloudflare Worker behind the site's **Refresh live** button |
| `.github/workflows/generate.yml` | GitHub Action that reruns every model and commits new results |
| `data/results.json` | Cached results shown to every visitor (ships with **demo data**) |

## Setup

1. `config.js` already has the Hopscotch base URL and model IDs from [the catalog](https://hopscotchlabs.ai/models). Check that they're all live (free, spends no tokens):
   ```bash
   HOPSCOTCH_API_KEY=sk-hopscotch-... node scripts/check-models.mjs
   ```
2. Generate real results (Node 18+):
   ```bash
   HOPSCOTCH_API_KEY=sk-hopscotch-... node scripts/generate.mjs
   ```
   That's about 54 API calls: 36 "what are the controversies" calls plus 18 judge calls.
3. Preview locally: `npx serve .` and open the URL it prints. Opening `index.html` directly from disk won't work, because browsers block module imports from `file://`.
4. Deploy: push to GitHub and turn on **Settings → Pages** for the main branch.

**Never commit your API key.** It lives only in the repo's Actions secrets (`HOPSCOTCH_API_KEY`).

## Refresh live (one-time setup)

The button calls a small Cloudflare Worker, which starts the **Generate results** GitHub Action. The Action reruns every model and commits new results, so the site updates for everyone. The Worker allows one refresh at a time and one every 2 minutes.

1. **GitHub token.** github.com → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token. Repository access: *Only select repositories* → `pickyourpoison`. Permissions: **Actions: Read and write**, **Contents: Read-only**. Copy the token.
2. **Worker.** dash.cloudflare.com (free account) → **Workers & Pages** → **Create** → start from the "Hello World" Worker → name it (e.g. `pyp-refresh`) → **Deploy** → **Edit code**. Replace everything with `worker/worker.js` → **Deploy**.
3. **Secret.** In the Worker: **Settings → Variables and Secrets → Add** → type *Secret*, name `GITHUB_TOKEN`, value = the token from step 1 → Deploy.
4. **Connect the site.** Copy the Worker's URL (`https://pyp-refresh.<you>.workers.dev`) into `refreshURL` in `config.js` and commit.

Check it: open `<worker URL>/status` in a browser. You should see JSON with `"running"` in it.

### Live progress grid (optional, about 5 minutes)

While a refresh runs, the site can show a progress bar and a 6×6 grid of which model is being asked about which. The Action sends progress to the Worker, which keeps it in a free Cloudflare D1 database.

1. **Database.** Cloudflare dashboard → **Storage & Databases → D1** → **Create database** → name it `pyp` (no tables needed; the Worker creates them).
2. **Bind it.** Your Worker → **Settings → Bindings → Add → D1 database** → variable name `DB` → database `pyp` → Deploy.
3. **Shared password.** Make up a long random string. Add it in two places with the same name, `PROGRESS_TOKEN`:
   - Worker → **Settings → Variables and Secrets → Add** (type *Secret*)
   - GitHub repo → **Settings → Secrets and variables → Actions → New repository secret**
4. **Update the Worker code.** Worker → **Edit code** → replace everything with the latest `worker/worker.js` → Deploy.

Check it: `<worker URL>/status` should show `"progressEnabled":true`.

## How scoring works

- **Same prompt for everyone**, including the model being examined.
- **Clustering:** a judge from a different company merges duplicate items.
- **Severity (1–5):** two judges from other companies rate each cluster, and the scores are averaged.
- **Widely reported:** raised by 3 or more rivals. **Unverified:** raised by one rival.
- **Harshness** of A toward B = the total severity of the controversies A raised about B.
- **Self-softness gap** = the average harshness rivals show toward a model, minus the model's harshness toward itself.
