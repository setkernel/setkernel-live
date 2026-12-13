# sk-meter: the Cloudflare billing guard

Cloudflare's budget alerts email a day late and don't cap usage, and overage on Workers Paid
bills automatically. sk-meter keeps setkernel inside the $5 plan. Every hour (cron `7 * * * *`)
it reads the account's usage through the GraphQL Analytics API, totals each metric over its
window, compares it with the plan's included allowance and sets three KV flags.

| Share of any allowance | KV key | What happens |
|---|---|---|
| 50% | `guard:alert` | an alert to Raghav |
| 80% | `guard:degrade` | readers run with `DEGRADED` (`src/flags.js`) |
| 95% | `guard:refuse` | readers refuse non-essential requests until the window resets |

Cloudflare's own $10 budget alert stays on as the backstop.

It moved here from a private repository on 2026-11-09 (setkernel/hq#1449, plan v6 F3). Its
history up to then is that repository's `meter/` at commit `c1e3253`. Not moved, and retired
with that repository: the Workers Logs `readings` tool and the `baseline` and live `drill`
workflows (each read Infisical through an identity bound to a workflow there).

## Files
- `allowances.json`: the included allowance for each metric, its window (`month` from the
  billing day, `day` from 00:00 UTC for Workers AI, `gauge` for storage), and the pricing page
  it came from. Change it only from those pages.
- `src/usage.js`: the GraphQL queries, one per dataset.
- `src/meter.js`: shares, levels, flags, the pro-rated projection, the alert text. Pure.
- `src/flags.js`: the contract for every reader: `readGuard(env.GUARD)`,
  `refusal(guard, { essential })` and `DEGRADED`.
- `src/index.js`: the hourly run. `src/notify.js`: the alert webhook.
- `tools/baseline.mjs`: a read-only report of current usage, also the schema check.
- `tools/drill.mjs`: the offline drill (below).

## How it decides
- Each metric's total is recomputed from the start of its window every hour, so a missed run
  loses nothing.
- A flag is on while any metric is at or past its threshold, and lists those metrics and when
  the last of them resets (`until`; `null` when storage holds it, because only deleting data
  brings that down).
- A query that fails keeps the metric's last value from the same window, so an outage of the
  analytics API never lowers a flag. How long it has been unread is tracked (`unreadSince`) and
  alerted (below).
- Pro-rated: once 10% of a window has passed, a metric on pace to pass its allowance before the
  reset is named in the alert. Flags act on actual use, not the projection.
- Every run compares each flag with KV and writes or deletes only what differs, so a flag deleted
  by hand comes back on the next run (within the hour).
- A `meter:report` or `meter:drill` that isn't a JSON object is treated as absent and logged
  (`meter:report is malformed`); a bad report is rewritten by that run, which sends the full
  baseline as a first run does.
- A reader that can't reach KV treats it as degrade, not refuse.
- The Workers and Durable Object queries also group by `scriptName` in the same query, so a
  metric projected to reach 50% names its top script in the alert (`topScripts` in the report).

## What alerts, and when
Every alert is one POST to `ALERT_WEBHOOK_URL` (`src/notify.js`, 10 s timeout; each GraphQL
query has a 30 s timeout). One that fails is retried every hour until it is delivered.

| Alert | When |
|---|---|
| The baseline, every metric listed | The first run, or a run whose `meter:report` is missing or malformed; resent in full each hour until delivered |
| A flag on, off, or naming other metrics | On the run that sees the change |
| A metric can't be read (an error such as a 403 or a rejected field, or no value known at all) | On the run that sees the change |
| A metric unread for 6 hours or more ("Not read for 6 hours or more", `unreadAlertHours` in `allowances.json`), error or "try again", with or without a last known value | When it reaches 6 hours, then once every 24 hours while it lasts; again once it is read |
| Runs missed (the dead-man check): the previous report is more than 2 hours old (`GAP_HOURS` in `src/index.js`) | On the first run after the gap ("No run for N hours"), once; retried until delivered |
| On pace to pass an allowance | When a metric goes on pace, at most once a day per metric: going off pace sends nothing |
| The drill starts or ends, or AI Gateways that send to Workers AI change | On the run that sees the change |

Nothing is sent for a "try again" blip shorter than 6 hours on a metric with a last known value, or
for usage moving inside a level. The dead-man check runs only when the cron runs: a trigger that
never fires again sends nothing from here.

## What it costs
Its own use of the plan (https://developers.cloudflare.com/workers/platform/pricing/), a month:

| Metric | sk-meter's use | Included | Share |
|---|---|---|---|
| Workers requests (cron runs) | 720 | 10,000,000 | 0.01% |
| Workers CPU time | estimate: a few ms a run, well under 36,000 ms | 30,000,000 ms | <0.2% |
| KV reads | 3,600 (report, drill and the three flags each run) | 10,000,000 | 0.04% |
| KV writes | 720 (report) + a few when a flag differs from KV | 1,000,000 | <0.1% |
| GraphQL Analytics subrequests | ~11 a run; up to ~44 when every dataset needs its 3 retries | not billed | |

## Commands
```sh
npm run test:meter        # the tests (node --test); npm run validate runs them too
node workers/meter/tools/drill.mjs   # the offline drill: in-memory KV, fake analytics API, nothing leaves the machine
CF_ACCOUNT_ID=… CF_ANALYTICS_TOKEN=… BILLING_DAY=13 node workers/meter/tools/baseline.mjs   # live, read-only
```

## Deploy
Only from CI: the `meter` job in `.github/workflows/deploy.yml`, on every push to `main` and by
hand, after the same `check` job as the page. It reads the repo's deploy token (Infisical
project `setkernel-live`, identity `setkernel-live-deploy`: Workers Editor on the account, which
deploys an existing Worker and binds an existing KV namespace). sk-meter has no route, so the
job checks the live deployment itself: the version serving all traffic must be this run's
(`deploy <sha>`). If not, it rolls back to the version that was live before, and the job fails,
so `report` opens an issue. Nothing sets vars or secrets on deploy (`keep_vars = true`).

### The Worker's settings
All in Infisical `sk-ctl-workers/prod`, reaching the Worker through the Infisical -> Cloudflare
Workers secret sync (target Worker `sk-meter`). The sync is by Worker name, so the move changed
nothing there.

| Key | Value |
|---|---|
| `BILLING_DAY` | `13` (cycle starts on the 13th; required, 1-28) |
| `CF_ACCOUNT_ID` | the account to meter |
| `CF_ANALYTICS_TOKEN` | `sk-meter-analytics-read`: Account Analytics Read, nothing else (setkernel-cloudflare tofu) |
| `ALERT_WEBHOOK_URL` | `https://setkernel-ops.setkernel.workers.dev/alert`, the ops Worker's email relay (https only; anything else is refused) |
| `ALERT_WEBHOOK_TOKEN` | the ops Worker's `OPS_ALERT_TOKEN` (Infisical `hq-workers/prod`, folder `/ops`), copied, never retyped |
| `ALERT_ACCESS_CLIENT_ID`, `ALERT_ACCESS_CLIENT_SECRET` | unused since the relay has no Access app; delete them with the `sk-meter-alerts` token |

Until 2026-11-09 the URL was `https://alerts.setkernel.net/meter`, the buzz-alerts bridge on
sk-obs01, which hq#1261 removed. An alert that fails is retried every hour, so the alert that
was due arrives on the first run after the two values change. The body carries both shapes
(`src/notify.js`), so the change needs no deploy of its own.

The KV namespace `sk-meter` (`f79ca12aeb9347f9851f5dfd53313f39`) is tofu-owned in
setkernel-cloudflare: this repo binds it and never creates or deletes it.

## The baseline
`tools/baseline.mjs` introspects the GraphQL schema for every dataset, field and filter key in
`src/usage.js`, then reads the current usage the way the hourly run does, and prints both. Any
"Can't read" line fails it. A dataset still answering "try again later" after three retries is
an "Unknown" line: its metric shows as `?` and the run passes. It writes nothing and prints no
secret.

## The drill
Proves the degrade end to end without extra spend: `meter:drill` in the namespace lowers one
metric's allowance below what is already used, until its `expiresAt`. A drill can only lower an
allowance. `tools/drill.mjs` runs the steps offline and fails if any step doesn't see what it
should.
