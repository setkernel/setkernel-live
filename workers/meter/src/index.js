// sk-meter: Cloudflare's budget alerts arrive a day late and stop nothing, and overage on Workers
// Paid bills automatically. Every hour this reads the account's usage, compares it with the
// plan's included allowances (allowances.json) and sets the guard flags (flags.js) that the
// Workers reading them obey.
//
// Its own cost: 720 cron runs a month, ~11 GraphQL subrequests each (up to ~44 when every dataset
// needs all its retries), five KV reads (the report, the drill and the three flags), one KV write
// for the report and a write only when a flag in KV differs from the report's.

import allowances from "../allowances.json" with { type: "json" };
import { evaluate, message, signature, newPace, FLAGS, DAY } from "./meter.js";
import { KEYS, REPORT_KEY, DRILL_KEY } from "./flags.js";
import { notify } from "./notify.js";
import { readUsage } from "./usage.js";
import { billingDay } from "./windows.js";

const HOUR = 3600000;
// The cron runs hourly; a previous report older than this means runs were missed (the dead-man case).
export const GAP_HOURS = 2;

// A KV value that isn't a JSON object (a hand-edited drill, a corrupt report) is treated as absent
// and logged, so one bad value can't stop every run.
async function readObject(kv, key) {
  const raw = await kv.get(key);
  if (raw == null) return null;
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
    throw new Error("not a JSON object");
  } catch (e) {
    console.error(`sk-meter: ${key} is malformed, treated as absent: ${e.message}`);
    return null;
  }
}

// The previous report's time, when it is more than GAP_HOURS old.
function gapSince(prev, now) {
  const t = Date.parse(prev?.at);
  if (!(t < now.getTime() - GAP_HOURS * HOUR)) return null;
  return { since: new Date(t).toISOString(), hours: Math.round((now.getTime() - t) / HOUR) };
}

export async function run(env, now, { fetchImpl = fetch, table = allowances, retry } = {}) {
  const kv = env.GUARD;
  const day = billingDay(env.BILLING_DAY);
  const [prev, drill] = await Promise.all([readObject(kv, REPORT_KEY), readObject(kv, DRILL_KEY)]);
  const usage = await readUsage(env, now, day, fetchImpl, retry);
  const report = evaluate({ allowances: table, usage, now, day, prev, drill });

  // Flags first: they are what stops spend. Each run checks every flag against KV and writes or
  // deletes only what differs, so a flag deleted by hand (or one left over from before) is put
  // right within the hour.
  const current = await Promise.all(FLAGS.map((name) => kv.get(KEYS[name])));
  for (const [i, name] of FLAGS.entries()) {
    const is = report.flags[name];
    if (is && JSON.stringify(is) !== current[i]) await kv.put(KEYS[name], JSON.stringify(is));
    else if (!is && current[i] != null) await kv.delete(KEYS[name]);
  }

  // Alert when the state changes, when a metric goes on pace (at most once a day each), or when
  // runs were missed; retry each hour until one is delivered. The first run has nothing to compare
  // with, so it always reports: that is the baseline, and it stays the full baseline until delivered.
  const sig = signature(report);
  report.notified = prev?.notified ?? null;
  report.gap = gapSince(prev, now) ?? prev?.gapUnsent ?? null;
  const full = !prev || Boolean(prev.baselineUnsent);
  const paceAlerted = Object.fromEntries(
    Object.entries(prev?.paceAlerted ?? {}).filter(([, t]) => now - Date.parse(t) < DAY),
  );
  let delivered = false;
  if (sig !== report.notified || report.gap || full || newPace(report, paceAlerted, now).length) {
    try {
      delivered = await notify(env, message(report, { full }), fetchImpl);
    } catch (e) {
      report.notifyError = e.message;
      console.error(`sk-meter: alert failed: ${e.message}`);
    }
    if (delivered) {
      report.notified = sig;
      for (const id of report.overPace) paceAlerted[id] = report.at;
    }
  }
  report.paceAlerted = paceAlerted;
  if (!delivered && full) report.baselineUnsent = true;
  if (!delivered && report.gap) report.gapUnsent = report.gap;

  await kv.put(REPORT_KEY, JSON.stringify(report));
  const on = FLAGS.filter((f) => report.flags[f]);
  const gap = report.gap ? `; no run between ${report.gap.since} and now` : "";
  console.log(`sk-meter: flags ${on.join(",") || "none"}; errors ${report.errors.join(",") || "none"}; unknown ${report.unknown.join(",") || "none"}; unread ${report.unread.join(",") || "none"}${gap}`);
  return report;
}

export default {
  // Awaited, so a run that throws shows as a failed cron event (sk-watch watches for those).
  async scheduled(controller, env) {
    await run(env, new Date(controller.scheduledTime));
  },
};
