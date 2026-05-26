# streamboard-push-action

Push live state to a [streamboard](https://usestreamboard.com) from a GitHub
Actions workflow. Thin wrapper around the [`streamboard`](https://www.npmjs.com/package/streamboard)
CLI — handles retries (jittered backoff on 429 / 5xx), the 64 KB body cap, and
structured error output for you.

**See it working:** [`examples/repo-health`](./examples/repo-health) — a full
GitHub Actions workflow that fetches GitHub data, computes SAM (Stale-Adjusted
Maintenance), PR/issue throughput, and contributor counts for any repo, and
pushes them to a live streamboard. Live demo (tracks `facebook/react`):
[usestreamboard.com/s/2120be1f-6081-48ed-b4c0-d0739357fe65](https://usestreamboard.com/s/2120be1f-6081-48ed-b4c0-d0739357fe65).

## Quick start

```yaml
- uses: usestreamboard/streamboard-push-action@v0.1.1
  with:
    id: brd_abc123
    state: |
      {
        "kpis": {
          "ci_status": { "value": "passing", "trend": "up" }
        }
      }
  env:
    STREAMBOARD_TOKEN: ${{ secrets.STREAMBOARD_TOKEN }}
```

## One-time setup

1. Create a streamboard (via the MCP server in your LLM, or the web app at
   [usestreamboard.com](https://usestreamboard.com)). Note its id.
2. Visit `/app/s/<id>/tokens` and mint a **data token** (`sb_d_<id>_<secret>`).
3. In your GitHub repo: **Settings → Secrets and variables → Actions → New
   repository secret**. Name it `STREAMBOARD_TOKEN`, paste the token.

## Inputs

| Input         | Required | Default                        | Description |
| ------------- | -------- | ------------------------------ | ----------- |
| `id`          | yes      | —                              | Streamboard id (the `<id>` in `/s/<id>`). |
| `state`       | yes      | —                              | State envelope as a JSON string. Object only — top-level arrays are rejected. |
| `token`       | no       | `env.STREAMBOARD_TOKEN`        | Data token (`sb_d_...`). Falls back to the env var on the runner. |
| `base-url`    | no       | `https://usestreamboard.com`   | API base URL. Override for self-hosting. |
| `cli-version` | no       | `0.1`                          | npm version range of the `streamboard` CLI to run. |
| `retries`     | no       | `3`                            | Max automatic retries on 429 / 5xx. Pass `0` to disable. |

## Outputs

| Output       | Description |
| ------------ | ----------- |
| `updated-at` | Server-side wall-clock at write, milliseconds since epoch. Empty string on failure. |

## Patterns

### State from a previous step

The common case — CI computes metrics, then pushes:

```yaml
- id: metrics
  run: |
    state=$(jq -nc \
      --arg passed "$PASSED" \
      --arg failed "$FAILED" \
      '{kpis: {tests: {value: $passed, delta: ("-" + $failed)}}}')
    echo "state=$state" >> "$GITHUB_OUTPUT"

- uses: usestreamboard/streamboard-push-action@v0.1.1
  with:
    id: brd_abc123
    state: ${{ steps.metrics.outputs.state }}
  env:
    STREAMBOARD_TOKEN: ${{ secrets.STREAMBOARD_TOKEN }}
```

### Multiple boards (matrix)

```yaml
strategy:
  matrix:
    board:
      - { id: brd_prod, secret: STREAMBOARD_TOKEN_PROD }
      - { id: brd_staging, secret: STREAMBOARD_TOKEN_STAGING }
steps:
  - uses: usestreamboard/streamboard-push-action@v0.1.1
    with:
      id: ${{ matrix.board.id }}
      state: ${{ steps.collect.outputs.state }}
    env:
      STREAMBOARD_TOKEN: ${{ secrets[matrix.board.secret] }}
```

### Reading state from a file

If your state lives in a checked-in or generated file, read it in a prior step:

```yaml
- id: read
  run: echo "json=$(jq -c . metrics.json)" >> "$GITHUB_OUTPUT"

- uses: usestreamboard/streamboard-push-action@v0.1.1
  with:
    id: brd_abc123
    state: ${{ steps.read.outputs.json }}
  env:
    STREAMBOARD_TOKEN: ${{ secrets.STREAMBOARD_TOKEN }}
```

A dedicated `state-file` input isn't currently exposed — the pattern above
covers it in two lines. [File an issue](https://github.com/usestreamboard/streamboard-push-action/issues)
if you want one.

## How errors surface

The action exits non-zero if the push fails. The CLI emits a structured JSON
error to stderr, which appears in the run log:

```json
{ "ok": false, "kind": "auth", "status": 401, "error": "Token invalid or revoked" }
```

Common `kind` values: `auth`, `not_found`, `payload`, `rate_limit`, `server`,
`network`.

## Examples

| Path                                              | What it shows |
| ------------------------------------------------- | ------------- |
| [`examples/repo-health`](./examples/repo-health)  | Nightly workflow + 180-line Node script that fetches GitHub data, computes SAM with a 12-month sparkline, weekly PR/issue throughput, top human contributors, and recent releases — then pushes them to a streamboard. Live demo: [usestreamboard.com/s/2120be1f…](https://usestreamboard.com/s/2120be1f-6081-48ed-b4c0-d0739357fe65). |

Each example is copy-pasteable: drop the workflow file into your repo's
`.github/workflows/`, adapt the script, set the required secret + variable.

## Versioning

The action is pre-1.0 — the input surface may still change between minors. Pin
exact while it stabilises:

- `@v0.1.1` — pinned exact. **Recommended for pre-1.0.**
- `@v0` — floating, tracks the latest 0.x release. Convenient but minors can
  break inputs while pre-1.0.

Once `v1.0.0` lands, `@v1` becomes the floating-major recommendation.

The action's `cli-version` input pins the upstream `streamboard` CLI version
range used per run; bumping the action minor advances its default.

## License

MIT — see [LICENSE](./LICENSE).
