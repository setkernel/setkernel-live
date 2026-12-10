// The Worker while Access's certs can't be fetched (setkernel-live#113): with no keys to check a token
// against, the private routes answer 503 (try again), not 403, ask for the certs at most once a minute,
// and log the failure once, without the token. Its own file, so the Worker's key cache starts empty.
// Run: npm run test:worker
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker.js";
import { CERTS, ISSUER } from "../../src/access.js";

const BASE = "https://live.setkernel.com";
let certCalls = 0;
const logged = [];
let privateKey;
const b64url = (s) => btoa(typeof s === "string" ? s : String.fromCharCode(...s)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function sign(aud) {
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }))}.${b64url(JSON.stringify({ iss: ISSUER, aud: [aud], exp: now + 600, iat: now }))}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(head));
  return `${head}.${b64url(new Uint8Array(sig))}`;
}

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  privateKey = pair.privateKey;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if ((input instanceof Request ? input.url : String(input)) !== CERTS) return realFetch(input, init);
    certCalls++;
    return Promise.resolve(new Response("upstream down", { status: 502 }));
  });
  vi.spyOn(console, "error").mockImplementation((...args) => logged.push(args.join(" ")));
});
afterAll(() => vi.restoreAllMocks());

describe("Access's certs unreachable", () => {
  it("answers 503 with Retry-After on the ingest, queue and usage routes, fetching the certs once", async () => {
    const routes = [
      ["/ingest", "POST", env.INGEST_AUD],
      ["/ingest/usage", "POST", env.INGEST_AUD],
      ["/ingest/limits", "POST", env.INGEST_AUD],
      ["/github/queue", "GET", env.QUEUE_AUD],
      ["/usage/data?month=2026-10", "GET", env.USAGE_AUD],
    ];
    const tokens = [];
    for (const [path, method, aud] of routes) {
      const token = await sign(aud);
      tokens.push(token);
      const init = { method, headers: { "Cf-Access-Jwt-Assertion": token } };
      if (method === "POST") init.body = "{}";
      const res = await worker.fetch(new Request(`${BASE}${path}`, init), env);
      const text = await res.text();
      expect(res.status, path).toBe(503);
      expect(res.headers.get("Retry-After"), path).toBe("60");
      expect(text, path).not.toBe("Forbidden");
    }
    expect(certCalls).toBe(1);
    const certLines = logged.filter((l) => l.includes("certs"));
    expect(certLines).toHaveLength(1);
    for (const t of tokens) expect(certLines[0]).not.toContain(t.split(".")[1]);
  });

  it("still answers 403 to a request with no token: nothing to check, so no fetch", async () => {
    const res = await worker.fetch(new Request(`${BASE}/ingest`, { method: "POST", body: "{}" }), env);
    await res.text();
    expect(res.status).toBe(403);
    expect(certCalls).toBe(1);
  });
});
