// The Access token check on /ingest, against tokens signed with a throwaway key. Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { ISSUER, KeysUnavailable, jwksFetcher, verifyAccessJwt } from "../src/access.js";

const AUD = "a".repeat(64);
const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "k1", alg: "RS256", use: "sig" };
const getKeys = async () => [jwk];
const b64url = (b) => Buffer.from(b).toString("base64url");
async function sign(claims, header = { alg: "RS256", kid: "k1", typ: "JWT" }) {
  const head = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(head));
  return `${head}.${b64url(new Uint8Array(sig))}`;
}
const now = Date.now();
const good = { iss: ISSUER, aud: [AUD], exp: Math.floor(now / 1000) + 600, iat: Math.floor(now / 1000), common_name: "x.access" };

test("a valid token for this app passes", async () => {
  assert.equal(await verifyAccessJwt(await sign(good), { aud: AUD, getKeys }), true);
});

test("wrong audience, issuer, expiry, algorithm, key or signature fail", async () => {
  const v = async (token, aud = AUD) => verifyAccessJwt(token, { aud, getKeys });
  assert.equal(await v(await sign({ ...good, aud: ["b".repeat(64)] })), false);
  assert.equal(await v(await sign({ ...good, iss: "https://evil.cloudflareaccess.com" })), false);
  assert.equal(await v(await sign({ ...good, exp: Math.floor(now / 1000) - 5 })), false);
  assert.equal(await v(await sign(good, { alg: "none", kid: "k1" })), false);
  assert.equal(await v(await sign(good, { alg: "RS256", kid: "other" })), false);
  const t = await sign(good);
  assert.equal(await v(t.slice(0, -4) + "AAAA"), false);
  assert.equal(await v(t, ""), false); // ingest not configured
  for (const junk of ["", "a.b", "a.b.c", null, undefined]) assert.equal(await v(junk), false);
});

test("keys are cached and refetched for an unknown kid", async () => {
  let calls = 0;
  const fetchFn = async () => { calls++; return { ok: true, json: async () => ({ keys: [jwk] }) }; };
  let t = 0;
  const keys = jwksFetcher("https://example.test/certs", 3600_000, fetchFn, { now: () => t });
  await keys("k1"); await keys("k1");
  assert.equal(calls, 1);
  t += 60_000; // an unknown kid refetches, at most once a minute (setkernel-live#113)
  await keys("rotated");
  assert.equal(calls, 2);
});

// setkernel-live#113: a certs outage must not turn valid pushes into 403s, and junk can't make every request a fetch.
const certs = () => {
  const c = { t: 1_000_000, calls: 0, ok: true, logged: [] };
  c.fetchFn = async () => {
    c.calls++;
    await new Promise((r) => setTimeout(r, 5)); // a fetch takes time, so concurrent callers overlap
    return c.ok ? { ok: true, json: async () => ({ keys: [jwk] }) } : { ok: false, status: 503 };
  };
  c.keys = jwksFetcher("https://example.test/certs", 3600_000, c.fetchFn, { now: () => c.t, log: (m) => c.logged.push(m) });
  return c;
};

test("a refetch that fails after a good fetch keeps verifying with the last good keys, and logs once", async () => {
  const c = certs();
  const token = await sign(good);
  assert.equal(await verifyAccessJwt(token, { aud: AUD, getKeys: c.keys }), true);
  c.ok = false;
  c.t += 3600_000; // the hour is up: refetch, which fails
  assert.equal(await verifyAccessJwt(token, { aud: AUD, getKeys: c.keys }), true);
  c.t += 60_000; // a minute on: tries again, fails again
  assert.equal(await verifyAccessJwt(token, { aud: AUD, getKeys: c.keys }), true);
  assert.equal(c.calls, 3);
  assert.equal(c.logged.length, 1, "one line per outage");
  assert.ok(!c.logged[0].includes(token) && !c.logged[0].includes(token.split(".")[1]), "never the token");
  c.ok = true;
  c.t += 60_000;
  await c.keys("k1");
  c.ok = false;
  c.t += 3600_000;
  await c.keys("k1");
  assert.equal(c.logged.length, 2, "a new outage after a recovery logs again");
});

test("an unknown kid refetches at most once a minute, and concurrent requests share one fetch", async () => {
  const c = certs();
  await Promise.all([c.keys("k1"), c.keys("k1"), c.keys("k1")]);
  assert.equal(c.calls, 1);
  await c.keys("junk");
  await c.keys("junk2");
  assert.equal(c.calls, 1, "within a minute of the last fetch");
  c.t += 60_000;
  await Promise.all([c.keys("junk"), c.keys("junk2")]);
  assert.equal(c.calls, 2);
  c.t += 30_000;
  c.ok = false;
  c.t += 30_000;
  await c.keys("junk3"); // fails, remembered
  await c.keys("junk4");
  assert.equal(c.calls, 3, "a failed fetch counts too");
});

test("with no keys to be had the check throws KeysUnavailable (the routes answer 503), never false", async () => {
  const c = certs();
  c.ok = false;
  const token = await sign(good);
  await assert.rejects(verifyAccessJwt(token, { aud: AUD, getKeys: c.keys }), KeysUnavailable);
  await assert.rejects(verifyAccessJwt(token, { aud: AUD, getKeys: c.keys }), KeysUnavailable);
  assert.equal(c.calls, 1, "the failure is remembered for a minute");
  // last good keys are kept 24 hours past their hour, not for ever
  c.ok = true;
  c.t += 60_000;
  assert.equal(await verifyAccessJwt(token, { aud: AUD, getKeys: c.keys }), true);
  c.ok = false;
  c.t += 3600_000 + 86_400_000 - 1;
  assert.equal(await verifyAccessJwt(token, { aud: AUD, getKeys: c.keys }), true, "a day past their hour, the last good keys still verify");
  c.t += 2;
  await assert.rejects(verifyAccessJwt(token, { aud: AUD, getKeys: c.keys }), KeysUnavailable);
  // a junk token that fails before the keys are needed is still just false
  assert.equal(await verifyAccessJwt("a.b.c", { aud: AUD, getKeys: c.keys }), false);
});
