// sk-meter must never go quiet (setkernel-live#112): a metric it can't read for hours, a gap in its
// runs, a corrupt KV value, a deleted flag, a failed first alert and a flapping projection each
// either alert or heal.

import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/index.js";
import { KEYS, REPORT_KEY, DRILL_KEY } from "../src/flags.js";
import allowances from "../allowances.json" with { type: "json" };
import { memoryKV, fakeGraphQL, noSleep, rowsFor, ENV } from "./fakes.js";

const H = 3600000;
const WEBHOOK = { ALERT_WEBHOOK_URL: "https://alerts.example.test/meter", ALERT_WEBHOOK_TOKEN: "hook-token" };
const TRY_AGAIN = new Error("unable to execute query, please try again later");
const START = new Date("2026-10-01T01:07:00Z");
const at = (h) => new Date(START.getTime() + h * H);

// Runs every hour from `from` to `to` (inclusive) and returns the hours at which an alert was sent.
async function hourly(env, hook, from, to, rows) {
  const { retry } = noSleep();
  const sent = [];
  for (let h = from; h <= to; h++) {
    const before = hook.length;
    await run(env, at(h), { fetchImpl: fakeGraphQL(rows, { webhook: hook }), retry });
    if (hook.length > before) sent.push(h);
  }
  return sent;
}

test("the unread limit is a number of hours in allowances.json", () => {
  assert.equal(allowances.unreadAlertHours, 6);
});

test("a month-long 'try again' with a last known value alerts after 6 hours, then once a day", async () => {
  const kv = memoryKV();
  const hook = [];
  const env = { ...ENV, ...WEBHOOK, GUARD: kv };
  assert.deepEqual(await hourly(env, hook, 0, 0, rowsFor("queues_ops", 1000)), [0], "the baseline");
  const sent = await hourly(env, hook, 1, 720, { queueMessageOperationsAdaptiveGroups: TRY_AGAIN });
  // unread since hour 1: the first alert at hour 7, then every 24 hours
  assert.deepEqual(sent, Array.from({ length: 30 }, (_, k) => 7 + 24 * k));
  for (const a of hook.slice(1)) {
    assert.match(a.body.text, /Not read for 6 hours or more: Queues operations \(since 2026-10-01 02:07 UTC\)/);
  }
  const report = JSON.parse(kv.data.get(REPORT_KEY));
  assert.equal(report.metrics.queues_ops.used, 1000, "the last known value is still held");
  assert.deepEqual(report.unread, ["queues_ops"]);
});

test("a month-long error with no last known value alerts at once, after 6 hours, then once a day", async () => {
  const kv = memoryKV();
  const hook = [];
  const env = { ...ENV, ...WEBHOOK, GUARD: kv };
  const sent = await hourly(env, hook, 0, 720, { queueMessageOperationsAdaptiveGroups: 403 });
  // the baseline names the error; unread since hour 0, so hour 6, then every 24 hours
  assert.deepEqual(sent, [0, ...Array.from({ length: 30 }, (_, k) => 6 + 24 * k)]);
  assert.match(hook[0].body.text, /Can't read Queues operations/);
  assert.match(hook[1].body.text, /Not read for 6 hours or more: Queues operations \(since 2026-10-01 01:07 UTC\)/);
  assert.equal(JSON.parse(kv.data.get(REPORT_KEY)).metrics.queues_ops.used, null);
});

test("a metric read again leaves the unread list and its clock starts over", async () => {
  const kv = memoryKV();
  const hook = [];
  const env = { ...ENV, ...WEBHOOK, GUARD: kv };
  await hourly(env, hook, 0, 0, rowsFor("queues_ops", 1000));
  await hourly(env, hook, 1, 8, { queueMessageOperationsAdaptiveGroups: TRY_AGAIN });
  await hourly(env, hook, 9, 9, rowsFor("queues_ops", 1100));
  const report = JSON.parse(kv.data.get(REPORT_KEY));
  assert.deepEqual(report.unread, []);
  assert.equal(report.metrics.queues_ops.unreadSince, undefined);
  // a short blip after that sends nothing
  assert.deepEqual(await hourly(env, hook, 10, 14, { queueMessageOperationsAdaptiveGroups: TRY_AGAIN }), []);
});

test("dead-man: a previous report older than 2 hours is named in an alert, once", async () => {
  const kv = memoryKV();
  const hook = [];
  const env = { ...ENV, ...WEBHOOK, GUARD: kv };
  const rows = rowsFor("queues_ops", 1000);
  await hourly(env, hook, 0, 2, rows);
  assert.equal(hook.length, 1, "the baseline only: an hour apart is normal");
  // the cron stops for 5 hours
  assert.deepEqual(await hourly(env, hook, 7, 9, rows), [7]);
  assert.match(hook[1].body.text, /No run for 5 hours: the last report was at 2026-10-01 03:07 UTC/);
});

test("dead-man: an undelivered gap alert is retried until it is delivered", async () => {
  const kv = memoryKV();
  const hook = [];
  const env = { ...ENV, ...WEBHOOK, GUARD: kv };
  const rows = rowsFor("queues_ops", 1000);
  await hourly(env, hook, 0, 0, rows);
  hook.status = 502;
  await hourly(env, hook, 3, 3, rows);
  hook.status = 200;
  assert.deepEqual(await hourly(env, hook, 4, 6, rows), [4]);
  assert.match(hook.at(-1).body.text, /No run for 3 hours: the last report was at 2026-10-01 01:07 UTC/);
});

test("a malformed meter:report is treated as absent and logged, and rewritten", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const kv = memoryKV({ [REPORT_KEY]: "{not json" });
  const hook = [];
  const r = await run({ ...ENV, ...WEBHOOK, GUARD: kv }, at(0), { fetchImpl: fakeGraphQL(rowsFor("queues_ops", 1000), { webhook: hook }) });
  assert.equal(r.metrics.queues_ops.used, 1000);
  assert.ok(errors.mock.calls.some((c) => /meter:report.*malformed/.test(c.arguments.join(" "))));
  assert.equal(JSON.parse(kv.data.get(REPORT_KEY)).at, at(0).toISOString());
  assert.match(hook[0].body.text, /Queues operations: 1,000 of 1,000,000/, "the full baseline, as on a first run");
});

test("a malformed meter:drill is treated as absent and logged", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const kv = memoryKV({ [DRILL_KEY]: "{\"metric\": " });
  const r = await run({ ...ENV, GUARD: kv }, at(0), { fetchImpl: fakeGraphQL(rowsFor("queues_ops", 1000)) });
  assert.equal(r.drill, null);
  assert.ok(errors.mock.calls.some((c) => /meter:drill.*malformed/.test(c.arguments.join(" "))));
});

test("a failed first alert is retried as the full baseline", async () => {
  const kv = memoryKV();
  const hook = [];
  const env = { ...ENV, ...WEBHOOK, GUARD: kv };
  const rows = rowsFor("queues_ops", 1000);
  hook.status = 502;
  await hourly(env, hook, 0, 0, rows);
  hook.status = 200;
  assert.deepEqual(await hourly(env, hook, 1, 3, rows), [1]);
  const text = hook[1].body.text;
  assert.match(text, /every metric is under 50%/);
  // every metric, though each is ok
  for (const m of Object.values(allowances.metrics)) assert.match(text, new RegExp(`^- ${m.label}: `, "m"));
});

test("overPace flipping all day sends one alert, not one per flip", async () => {
  const kv = memoryKV();
  const hook = [];
  const env = { ...ENV, ...WEBHOOK, GUARD: kv };
  const base = new Date("2026-10-15T00:07:00Z").getTime();
  const { retry } = noSleep();
  // 14.5 days into a 31-day month 490,000 projects past 1,000,000 and 400,000 does not; both under 50%
  for (let h = 0; h < 24; h++) {
    const used = h > 0 && h % 2 === 1 ? 490000 : 400000;
    await run(env, new Date(base + h * H), { fetchImpl: fakeGraphQL(rowsFor("queues_ops", used), { webhook: hook }), retry });
  }
  assert.equal(hook.length, 2, "the baseline and one on-pace alert");
  assert.match(hook[1].body.text, /On pace to pass the allowance before it resets: Queues operations/);
  // a day after it was named, it may be named again
  await run(env, new Date(base + 25 * H), { fetchImpl: fakeGraphQL(rowsFor("queues_ops", 490000), { webhook: hook }), retry });
  assert.equal(hook.length, 3);
});
