// Checks the Cloudflare Access token on /ingest and /github/queue. Access already admits only the
// live-ingest (or live-queue) service token at the edge (setkernel-cloudflare, access stack); this
// is the second check, so a mistake in Access config still can't let anyone push to the page or
// read the queue.

export const ISSUER = "https://setkernel.cloudflareaccess.com";
export const CERTS = `${ISSUER}/cdn-cgi/access/certs`;

function b64urlBytes(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

// No keys to check a token against: the certs can't be fetched and none are cached (or the last good
// ones are over staleMs past their hour). The routes answer 503 for it, not 403: try again, it isn't
// your login.
export class KeysUnavailable extends Error {}

// Access's signing keys, cached for an hour (they rotate rarely) (setkernel-live#113). One fetch at a
// time: concurrent callers share it. A fetch is tried at most once every minRefetchMs, whatever it
// gave, so junk kids and an outage can't turn every request into a fetch. An unknown kid refetches
// within that floor. A failed refetch keeps the last good keys, up to staleMs past their hour, and is
// logged once per outage (the URL and status only). Shared by workers/status/src/access.js.
export function jwksFetcher(url = CERTS, ttlMs = 3600_000, fetchFn = (u) => fetch(u), { minRefetchMs = 60_000, staleMs = 86_400_000, now = () => Date.now(), log = (m) => console.error(m) } = {}) {
  let keys = null;
  let at = 0; // when `keys` was fetched
  let tried = -Infinity; // when a fetch last started
  let pending = null;
  let failing = false;
  const refresh = async () => {
    tried = now();
    try {
      const r = await fetchFn(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const got = (await r.json()).keys;
      if (!Array.isArray(got)) throw new Error("no keys in the answer");
      keys = got;
      at = now();
      failing = false;
    } catch (e) {
      if (!failing) log(`access: fetching ${url} failed, ${keys ? "keeping the last good keys" : "no keys to check tokens with"}: ${e.message}`);
      failing = true;
    }
  };
  return async (kid) => {
    const due = !keys || now() - at >= ttlMs || (kid && !keys.some((k) => k.kid === kid));
    if (due) {
      if (now() - tried >= minRefetchMs) pending ??= refresh().finally(() => (pending = null));
      if (pending) await pending;
    }
    if (!keys || now() - at >= ttlMs + staleMs) throw new KeysUnavailable("Access's signing keys are unavailable");
    return keys;
  };
}

// true only for an unexpired RS256 token from setkernel's Access, for this app (aud), signed by
// one of Access's current keys. Throws KeysUnavailable when there are no keys to check it with.
export async function verifyAccessJwt(token, { aud, getKeys, issuer = ISSUER, now = Date.now() }) {
  try {
    const parts = (token || "").split(".");
    if (parts.length !== 3 || !aud) return false;
    const header = b64urlJson(parts[0]);
    const claims = b64urlJson(parts[1]);
    if (header.alg !== "RS256" || claims.iss !== issuer) return false;
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!auds.includes(aud)) return false;
    if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= now) return false;
    if (Number.isFinite(claims.nbf) && claims.nbf * 1000 > now + 60_000) return false;
    const jwk = (await getKeys(header.kid)).find((k) => k.kid === header.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  } catch (e) {
    if (e instanceof KeysUnavailable) throw e;
    return false;
  }
}
