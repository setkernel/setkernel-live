// Takes the built page's screenshots on ?demo, beside the prototype's in docs/design/v3/day, with
// Playwright's chromium in Halifax time at the prototype's clock (Wednesday 14 October 2026,
// 16:40 ADT). It serves public/ itself, with the headers from public/_headers, so a CSP violation
// fails the run, and answers a path with no file with public/404.html, as the Worker does.
// Chromium finds fonts only through docs/design/fonts/fonts.conf (FONTCONFIG_FILE): the page's own
// faces as TTFs, so a character the page's woff2 subsets lack is drawn the same on every machine.
// macOS's Chromium doesn't read fontconfig, so public/og.png is taken on Linux only.
// Playwright isn't a dependency of this repo: install it anywhere outside it.
//   npm i --prefix "$TMPDIR/pw" playwright && npx --prefix "$TMPDIR/pw" playwright install chromium
//   PLAYWRIGHT_DIR="$TMPDIR/pw" node docs/design/v3/day/built/shoot.mjs [name filter]
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { rootHeaders } from "../../../../../scripts/visual-diff.mjs";
import { view } from "../../../../../public/lib/state.js";
import { busyDay, runDay } from "../../../../../public/lib/demo.js";

const dir = process.env.PLAYWRIGHT_DIR;
if (!dir) throw new Error("set PLAYWRIGHT_DIR to a folder with playwright installed");
const { chromium } = createRequire(`${dir}/`)("playwright");
// set before the browser starts, which inherits it; whatever the host had is replaced
process.env.FONTCONFIG_FILE = fileURLToPath(new URL("../../../fonts/fonts.conf", import.meta.url));
const pub = new URL("../../../../../public/", import.meta.url);
const out = (name) => fileURLToPath(new URL(name, import.meta.url));

// public/_headers' rules for /*, as the Worker's assets serve them
const headers = rootHeaders(await readFile(new URL("_headers", pub), "utf8"));
const TYPES = { html: "text/html", js: "text/javascript", css: "text/css", svg: "image/svg+xml", woff2: "font/woff2", png: "image/png" };
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/$/, "/index.html");
  try {
    const body = await readFile(new URL(`.${path}`, pub));
    res.writeHead(200, { ...headers, "Content-Type": TYPES[path.split(".").pop()] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    // the Worker's notFound: 404.html with status 404
    res.writeHead(404, { ...headers, "Content-Type": "text/html" }).end(await readFile(new URL("404.html", pub)));
  }
}).listen(0);
const origin = `http://localhost:${server.address().port}`;

const NOW = Date.UTC(2026, 9, 14, 19, 40, 0); // 16:40 ADT

// The live page without ?demo: /api/state, /api/replay and /ws answered with the busy day, built
// by the same reducers as the Durable Object, the office's last word 6 s before the clock.
const live = runDay(busyDay(NOW / 1000).batches);
const liveState = { ...view(live.state, live.replay, NOW), lastIngest: NOW - 6000, version: "dev" };
async function mockLive(p) {
  await p.route("**/api/state", (r) => r.fulfill({ json: liveState }));
  await p.route("**/api/replay?h=24", (r) => r.fulfill({ json: { ...live.replay, now: NOW } }));
  await p.routeWebSocket("**/ws", (ws) => ws.send(JSON.stringify({ t: "hello", ...liveState })));
}
export const SHOTS = [
  ["day-live-1440x900.png", 1440, 900, "?demo"],
  ["day-live-api-1440x900.png", 1440, 900, "", "api"],
  ["day-quiet-1440x900.png", 1440, 900, "?demo=quiet"],
  ["day-offline-1440x900.png", 1440, 900, "?demo=offline"],
  ["day-waiting-1440x900.png", 1440, 900, "?demo=waiting"],
  ["day-scrub-1440x900.png", 1440, 900, "?demo", "scrub"],
  ["day-live-375x812.png", 375, 812, "?demo"],
  ["day-quiet-375x812.png", 375, 812, "?demo=quiet"],
  ["day-live-375-full.png", 375, 812, "?demo", "full"],
  ["day-live-1024x768.png", 1024, 768, "?demo"],
  ["day-wall-live-2560x1440.png", 2560, 1440, "?demo&wall"],
  ["day-wall-live-1920x1080.png", 1920, 1080, "?demo&wall"],
  ["day-wall-live-1440x810.png", 1440, 810, "?demo&wall"],
  ["day-wall-quiet-1920x1080.png", 1920, 1080, "?demo=quiet&wall"],
  ["day-wall-live-1280x1024.png", 1280, 1024, "?demo&wall"],
  // ?demo=down (setkernel-live#54): Orion's VM stopped at 14:05, option C; scrubbed to 15:20
  ["day-down-1440x900.png", 1440, 900, "?demo=down"],
  ["day-down-scrub-1440x900.png", 1440, 900, "?demo=down", "scrub-down"],
  ["day-down-375x812.png", 375, 812, "?demo=down"],
  ["day-down-375-full.png", 375, 812, "?demo=down", "full"],
  ["day-wall-down-1920x1080.png", 1920, 1080, "?demo=down&wall"],
  // the share preview (public/og.png): the wide page at 1440 x 756, scaled to 1200 x 630
  ["og.png", 1440, 756, "?demo", "og"],
  // a path with no file (setkernel-live#102)
  ["404-1440x900.png", 1440, 900, "no-such-page", "404"],
  ["404-375x812.png", 375, 812, "no-such-page", "404"],
];
const only = process.argv.slice(2);
const wanted = (name) => !only.length || only.some((o) => name.includes(o));
if (wanted("og.png") && process.platform !== "linux") throw new Error("take og.png on Linux, where Chromium reads FONTCONFIG_FILE (or pass a name filter)");
const browser = await chromium.launch();
for (const [name, width, height, query, extra] of SHOTS) {
  if (!wanted(name)) continue;
  const ctx = await browser.newContext({ viewport: { width, height }, timezoneId: "America/Halifax", locale: "en-CA", deviceScaleFactor: extra === "og" ? 1200 / 1440 : 1 });
  const p = await ctx.newPage();
  await p.clock.setFixedTime(NOW);
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => {
    // the 404 shots' own page answers 404 on purpose; a file it loads must not
    if (extra === "404" && m.location().url === `${origin}/${query}` && /status of 404/.test(m.text())) return;
    if (m.type() === "error" || /Content Security Policy/.test(m.text())) errors.push(`${m.text()} ${m.location().url}`);
  });
  p.on("request", (r) => { if (!r.url().startsWith(origin)) errors.push(`network: ${r.url()}`); });
  if (extra === "api") await mockLive(p);
  const res = await p.goto(`${origin}/${query}`);
  if (res.status() !== (extra === "404" ? 404 : 200)) errors.push(`status ${res.status()}`);
  if (extra === "404") await p.evaluate(() => document.fonts.ready);
  else await p.waitForFunction(() => document.querySelector("#plot svg") && document.fonts.status === "loaded");
  await p.waitForTimeout(300);
  if (extra?.startsWith("scrub")) {
    // keyboard: focus the chart, back from the 16:30 column in steps of ten minutes: 37 to 10:20,
    // or 7 to 15:20, after Orion's stop in ?demo=down
    await p.focus("#plot svg");
    for (let i = 0; i < (extra === "scrub" ? 37 : 7); i++) await p.keyboard.press("ArrowLeft");
  }
  const fit = await p.evaluate(() => {
    const d = document.getElementById("day"), r = d.getBoundingClientRect();
    return { sh: d.scrollHeight, sw: d.scrollWidth, r: [r.left, r.top, r.right, r.bottom], w: innerWidth, h: innerHeight, page: [document.documentElement.scrollWidth, document.documentElement.scrollHeight] };
  });
  if (fit.page[0] > fit.w) errors.push(`horizontal scroll: ${fit.page[0]} > ${fit.w}`);
  if (query.includes("wall")) {
    // the canvas must hold everything, and its scaled box must sit inside the window
    const ok = fit.sh <= 810 && fit.sw <= 1440 && fit.r[0] >= -0.5 && fit.r[1] >= -0.5 && fit.r[2] <= fit.w + 0.5 && fit.r[3] <= fit.h + 0.5 && fit.page[1] <= fit.h;
    if (!ok) errors.push(`wall does not fit: ${JSON.stringify(fit)}`);
  }
  await p.screenshot({ path: extra === "og" ? fileURLToPath(new URL("og.png", pub)) : out(name), fullPage: extra === "full" });
  if (errors.length) { console.error(name, errors); process.exitCode = 1; }
  console.log(name);
  await ctx.close();
}
// the home-screen icon (public/apple-touch-icon.png, setkernel-live#100): favicon.svg's mark at
// 180 x 180 on a full-bleed square, without its rounded corners, since iOS rounds them itself
if (wanted("apple-touch-icon.png")) {
  const svg = (await readFile(new URL("favicon.svg", pub), "utf8")).replace(/ rx="[^"]*"/, "");
  const ctx = await browser.newContext({ viewport: { width: 180, height: 180 } });
  const p = await ctx.newPage();
  await p.setContent(`<style>html, body { margin: 0; } svg { display: block; width: 180px; height: 180px; }</style>${svg}`);
  await p.screenshot({ path: fileURLToPath(new URL("apple-touch-icon.png", pub)) });
  console.log("apple-touch-icon.png");
  await ctx.close();
}
await browser.close();
server.close();
