# Example: repository health

End-to-end example that pushes a live "repository health" dashboard to a
streamboard from GitHub Actions. Tracks SAM (Stale-Adjusted Maintenance,
lower-is-better) with an 8-week sparkline, weekly PR and issue flow, top
human contributors over 30 days, and recent releases.

**Live demo:** https://usestreamboard.com/s/2120be1f-6081-48ed-b4c0-d0739357fe65

## How it works

```
┌──────────────────┐    ┌──────────────────┐    ┌────────────────────┐
│  GitHub REST API │ →  │   collect.mjs    │ →  │ streamboard-push-  │
│  (search + repo) │    │  (computes SAM,  │    │      action        │
│                  │    │   flows, etc.)   │    │  (POSTs to API)    │
└──────────────────┘    └──────────────────┘    └────────────────────┘
```

`collect.mjs` is a zero-dependency Node 20 script (uses built-in `fetch`).
It runs in a workflow step, emits a JSON state envelope on stdout, and that
envelope is handed straight to the action via a step output.

## What gets computed

| Field           | Source                                                                  |
| --------------- | ----------------------------------------------------------------------- |
| `kpis`          | Headline tiles: SAM, open issues, open PRs, stars, forks, last push age |
| `sam.value`     | Current SAM = `(open / total) × ln(e + total)`, issue counts only       |
| `sam.history`   | 12 monthly snapshots — reconstructed via `created:<=T AND closed:>T`    |
| `sam.change`    | Signed delta vs. 12 months ago, surfaced under the sparkline            |
| `prFlow`        | 8 weeks of `{opened, merged}` PR counts by ISO week                     |
| `issueFlow`     | 8 weeks of `{opened, closed}` issue counts by ISO week                  |
| `contributors`  | Top 8 human authors of commits on default branch over last 30 days      |
| `releases`      | Most recent 6 GitHub releases                                           |

### SAM history reconstruction

GitHub's search API supports two date qualifiers that together let us count
"how many issues were open on date T" without storing historical snapshots:

- `created:<=T` — issues that existed by T
- `closed:>T` — issues closed strictly after T (i.e. still open on T)

For each month T, the script issues two search queries and computes SAM.
12 monthly SAM snapshots + 8 weekly PR and issue buckets totals ~58
search calls; the script throttles at 2.1s between calls to stay well
under the authenticated 30 req/min search rate limit (run takes ~2 min).

Why monthly for SAM and weekly for flow? SAM is a slow-moving ratio over
a long-lived issue corpus — weekly snapshots on a mature repo look
totally flat. PR and issue *flow* changes meaningfully week-to-week.

## Setup

1. **Create the streamboard.** Either:
   - Use the live demo above (read-only for non-owners), or
   - Create your own with the same spec shape and replace the `id` below.
2. **Mint a data token** at `/app/s/<id>/tokens` (format: `sb_d_<id>_<secret>`).
3. **In your GitHub repo**, add:
   - Secret `STREAMBOARD_TOKEN` = the data token
   - Variable `STREAMBOARD_ID` = the streamboard id
4. **Drop `workflow.yml`** into `.github/workflows/repo-health.yml`. Change the
   default `repo` input to whichever repo you want to track.
5. Trigger once via the **Actions → Run workflow** button to verify, then let
   the nightly cron take over.

## Customising

- **Different repo:** Change the `repo` input default in the workflow, or pass
  it via the manual-dispatch UI.
- **Different metrics:** Edit `collect.mjs`. The script is one file, ~180
  lines, intentionally readable.
- **Different cadence:** Tweak the cron expression. Each run hits the GitHub
  API ~30 times and finishes in well under a minute.

## Why a script and not the action?

The action is deliberately thin — it knows how to push a state envelope to
the data API, nothing more. Computing repo-specific metrics belongs in the
workflow, not the action, because every team's health metric is different
(test counts, deploy success, perf numbers, RHI variants, etc.). The script
here is one example shape; copy and adapt it.
