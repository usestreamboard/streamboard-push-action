#!/usr/bin/env node
// collect.mjs — fetch GitHub repo health metrics and emit a streamboard state
// envelope to stdout. Designed to feed `streamboard-push-action` directly:
//
//   - id: collect
//     run: node examples/repo-health/collect.mjs facebook/react > state.json
//   - uses: usestreamboard/streamboard-push-action@v0.1.0
//     with:
//       id: <streamboard-id>
//       state: ${{ steps.collect.outputs.state }}
//
// Requires GITHUB_TOKEN in env (GitHub Actions sets it automatically). No
// dependencies beyond Node 20 (uses built-in fetch).
//
// Metrics emitted:
//   kpis           — StatGrid stats: SAM, open issues, open PRs, stars,
//                    forks, last push.
//   sam.value      — Current SAM score (lower is better).
//   sam.change     — Human delta vs. 8 weeks ago.
//   sam.history    — number[] of monthly SAM, oldest-first, 12 months.
//   prFlow         — [{week, opened, merged}] per ISO week, last 8.
//   issueFlow      — [{week, opened, closed}] per ISO week, last 8.
//   contributors   — [{name, commits}] top human authors, last 30 days.
//   releases       — [{date, title, detail}] most recent 6 GitHub releases.

const REPO = process.argv[2]
if (!REPO || !REPO.includes("/")) {
  console.error("usage: collect.mjs <owner>/<repo>")
  process.exit(1)
}
const [OWNER, NAME] = REPO.split("/")
const TOKEN = process.env.GITHUB_TOKEN
if (!TOKEN) {
  console.error("GITHUB_TOKEN env var is required")
  process.exit(1)
}

const HEADERS = {
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${TOKEN}`,
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "streamboard-push-action-example",
}

/** Cheap typed wrapper around the REST API. Throws on non-2xx. */
async function gh(path, params = {}) {
  const url = new URL(`https://api.github.com${path}`)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  const res = await fetch(url, { headers: HEADERS })
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    throw new Error(`GitHub API ${res.status} ${path}: ${body.slice(0, 200)}`)
  }
  return res.json()
}

/** ISO-8601 date (YYYY-MM-DD) `daysAgo` days before `from`. */
function isoDate(daysAgo, from = new Date()) {
  const d = new Date(from)
  d.setUTCDate(d.getUTCDate() - daysAgo)
  return d.toISOString().slice(0, 10)
}

// Search-API throttle. GitHub caps authenticated search at 30 req/min.
// One run does ~50 search calls; serialise with a 2.1s gap to stay safe
// (~28 req/min effective, well under the cap and well clear of bursts).
const SEARCH_GAP_MS = 2100
let lastSearchAt = 0
async function throttleSearch() {
  const wait = SEARCH_GAP_MS - (Date.now() - lastSearchAt)
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  lastSearchAt = Date.now()
}

/** Count issues matching a search query — total_count only, no pagination. */
async function searchCount(q) {
  await throttleSearch()
  const r = await gh("/search/issues", { q, per_page: "1" })
  return r.total_count
}

/**
 * Reconstruct SAM for an arbitrary historical date by counting issues that
 * were *open at that date*: created on/before T AND (still open OR closed
 * strictly after T). Divide by total created on/before T to get the open
 * fraction, then apply SAM = openFrac * ln(e + total).
 *
 * Two search queries per snapshot. Caller orchestrates the date sequence.
 */
async function samAt(dateISO) {
  const base = `repo:${OWNER}/${NAME} is:issue`
  const total = await searchCount(`${base} created:<=${dateISO}`)
  if (total === 0) return 0
  const openNow = await searchCount(
    `${base} created:<=${dateISO} is:open`,
  )
  const closedAfter = await searchCount(
    `${base} created:<=${dateISO} closed:>${dateISO}`,
  )
  const open = openNow + closedAfter
  const sam = (open / total) * Math.log(Math.E + total)
  return Number(sam.toFixed(2))
}

/** Count {opened, merged} PRs in a date range (inclusive). */
async function prBucket(fromISO, toISO) {
  const base = `repo:${OWNER}/${NAME} is:pr`
  const opened = await searchCount(`${base} created:${fromISO}..${toISO}`)
  const merged = await searchCount(`${base} merged:${fromISO}..${toISO}`)
  return { opened, merged }
}

/** Count {opened, closed} issues in a date range (inclusive). */
async function issueBucket(fromISO, toISO) {
  const base = `repo:${OWNER}/${NAME} is:issue`
  const opened = await searchCount(`${base} created:${fromISO}..${toISO}`)
  const closed = await searchCount(`${base} closed:${fromISO}..${toISO}`)
  return { opened, closed }
}

async function main() {
  const repo = await gh(`/repos/${OWNER}/${NAME}`)

  // Open PRs + open issues separately. repo.open_issues_count conflates them.
  const openIssues = await searchCount(
    `repo:${OWNER}/${NAME} is:issue is:open`,
  )
  const openPrs = await searchCount(`repo:${OWNER}/${NAME} is:pr is:open`)

  // SAM history: 12 monthly snapshots, oldest-first. SAM is a ratio over a
  // long-lived issue corpus and moves slowly — weekly snapshots on a mature
  // repo look totally flat. Monthly cadence over a year shows real movement.
  const samHistory = []
  for (let monthsAgo = 11; monthsAgo >= 0; monthsAgo--) {
    samHistory.push(await samAt(isoDate(monthsAgo * 30)))
  }
  const samNow = samHistory[samHistory.length - 1]
  const samThen = samHistory[0]
  const samDelta = Number((samNow - samThen).toFixed(2))
  const samChange = `${samDelta >= 0 ? "+" : ""}${samDelta} vs 12mo ago`

  // PR and issue weekly buckets, ISO week label.
  const prFlow = []
  const issueFlow = []
  for (let weeksAgo = 7; weeksAgo >= 0; weeksAgo--) {
    const to = isoDate(weeksAgo * 7)
    const from = isoDate(weeksAgo * 7 + 6)
    const label = `W-${weeksAgo}`
    const pr = await prBucket(from, to)
    const issue = await issueBucket(from, to)
    prFlow.push({ week: label, ...pr })
    issueFlow.push({ week: label, ...issue })
  }

  // Top contributors over the last 30 days. List commits on default branch,
  // group by author login, strip GitHub-flagged bots.
  const since = `${isoDate(30)}T00:00:00Z`
  const commits = []
  for (let page = 1; page <= 5; page++) {
    // 5 pages * 100 = 500 commits max; plenty for "last 30 days" on most repos.
    const batch = await gh(`/repos/${OWNER}/${NAME}/commits`, {
      since,
      per_page: "100",
      page: String(page),
    })
    commits.push(...batch)
    if (batch.length < 100) break
  }
  const counts = new Map()
  for (const c of commits) {
    const author = c.author
    if (!author || author.type === "Bot") continue
    if (author.login.endsWith("[bot]")) continue
    counts.set(author.login, (counts.get(author.login) ?? 0) + 1)
  }
  const contributors = [...counts.entries()]
    .map(([name, commits]) => ({ name, commits }))
    .sort((a, b) => b.commits - a.commits)
    .slice(0, 8)

  // Recent releases.
  const releases = (await gh(`/repos/${OWNER}/${NAME}/releases`, { per_page: "6" }))
    .map((r) => ({
      date: r.published_at?.slice(0, 10) ?? r.created_at.slice(0, 10),
      title: r.name || r.tag_name,
    }))

  const lastPushAge = Math.floor(
    (Date.now() - new Date(repo.pushed_at).getTime()) / 86_400_000,
  )

  const state = {
    kpis: [
      {
        label: "SAM",
        value: samNow.toFixed(2),
        delta: samChange,
        trend: samDelta < 0 ? "up" : samDelta > 0 ? "down" : "flat",
      },
      {
        label: "Open issues",
        value: openIssues.toLocaleString("en-US"),
        delta: `${issueFlow.at(-1).opened} opened / 7d`,
        trend: "flat",
      },
      {
        label: "Open PRs",
        value: openPrs.toLocaleString("en-US"),
        delta: `${prFlow.at(-1).merged} merged / 7d`,
        trend: "flat",
      },
      {
        label: "Stars",
        value: repo.stargazers_count.toLocaleString("en-US"),
        delta: repo.language ?? "",
        trend: "flat",
      },
      {
        label: "Forks",
        value: repo.forks_count.toLocaleString("en-US"),
        delta: `default branch ${repo.default_branch}`,
        trend: "flat",
      },
      {
        label: "Last push",
        value: lastPushAge === 0 ? "today" : `${lastPushAge}d ago`,
        delta: repo.pushed_at.slice(0, 10),
        trend: "flat",
      },
    ],
    sam: {
      value: samNow.toFixed(2),
      change: samChange,
      history: samHistory,
    },
    prFlow,
    issueFlow,
    contributors:
      contributors.length > 0
        ? contributors
        : [{ name: "no human commits in 30d", commits: 0 }],
    releases:
      releases.length > 0
        ? releases
        : [{ date: "—", title: "no releases published" }],
  }

  process.stdout.write(JSON.stringify(state))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
