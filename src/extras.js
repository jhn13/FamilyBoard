// GET /api/extras: bin days (from the Leeds Bins app's public lookup, the same one Home Assistant uses)
// and the AuroraWatch UK alert level (Lancaster University).
import { json, getSettings, getMeta, setMeta } from "./db.js";

const BINS_API = "https://bins.azurewebsites.net/api/";
const AURORA = [
  "https://aurorawatch-api.lancs.ac.uk/0.2/status/current-status.xml",
  "https://aurorawatch-api.lancs.ac.uk/0.2/current-status.xml",
];

const cache = () => caches.default;
const cacheKey = (name) => new Request("https://familyboard.cache/" + name);

async function cached(name, seconds, make) {
  const key = cacheKey(name);
  const hit = await cache().match(key);
  if (hit) return hit.json();
  const value = await make();
  if (value && !value.error) {
    await cache().put(key, new Response(JSON.stringify(value), { headers: { "content-type": "application/json", "cache-control": `max-age=${seconds}` } }));
  }
  return value;
}

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json", "user-agent": "FamilyBoard/1.0 (home kitchen display)" } });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

const compactPostcode = (p) => String(p || "").toUpperCase().replace(/\s+/g, "");

// Every address on the postcode shares a bin day, so the first Leeds address will do.
async function findPremise(env, postcode) {
  const api = env.BINS_API || BINS_API;
  const saved = JSON.parse((await getMeta(env.DB, "bins_premise")) || "null");
  if (saved && saved.postcode === postcode) return saved;
  const loc = await getJson(`${api}getlocation?postcode=${encodeURIComponent(postcode)}`);
  const real = loc?.[0]?.Postcode;
  if (!real) throw new Error("not-found");
  const addresses = await getJson(`${api}getaddress?postcode=${encodeURIComponent(real)}`);
  const pick = (addresses || []).find((a) => /leeds/i.test(a.LocalAuthority || "")) || addresses?.[0];
  if (!pick?.PremiseID) throw new Error("not-found");
  const premise = { postcode, id: pick.PremiseID, la: pick.LocalAuthority, street: [pick.Street, pick.Town].filter(Boolean).map((t) => String(t).toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())).join(", ") };
  await setMeta(env.DB, "bins_premise", JSON.stringify(premise));
  return premise;
}

async function loadBins(env, settings) {
  const postcode = compactPostcode(settings.binsPostcode);
  if (!postcode) return null;
  return cached("bins-" + postcode, 6 * 3600, async () => {
    try {
      const p = await findPremise(env, postcode);
      const api = env.BINS_API || BINS_API;
      const list = await getJson(`${api}getcollections?premisesid=${encodeURIComponent(p.id)}&localauthority=${encodeURIComponent(p.la || "Leeds")}`);
      const today = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
      const collections = (list || [])
        .filter((c) => c.BinType && /^\d{4}-\d{2}-\d{2}/.test(c.CollectionDate || ""))
        .map((c) => ({ date: c.CollectionDate.slice(0, 10), bin: String(c.BinType).toUpperCase() }))
        .filter((c) => c.date >= today)
        .sort((a, b) => a.date.localeCompare(b.date))
        .slice(0, 16);
      if (!collections.length) throw new Error("empty");
      const out = { collections, street: p.street, fetched: new Date().toISOString() };
      await setMeta(env.DB, "bins_last", JSON.stringify(out));
      return out;
    } catch (e) {
      // keep showing the last dates we had, if they're still useful
      const last = JSON.parse((await getMeta(env.DB, "bins_last")) || "null");
      const msg = e.message === "not-found" ? "The Leeds bins lookup doesn't know that postcode." : "Couldn't reach the Leeds bins lookup just now.";
      if (last?.collections?.length) return { ...last, stale: true, error: msg };
      return { collections: [], error: msg };
    }
  });
}

async function loadAurora(env) {
  return cached("aurora", 300, async () => {
    for (const url of env.AURORA_URL ? [env.AURORA_URL] : AURORA) {
      try {
        const res = await fetch(url, { headers: { "user-agent": "FamilyBoard/1.0 (home kitchen display)", referer: "https://familyboard.joshnaylor.workers.dev/" } });
        if (!res.ok) continue;
        const xml = await res.text();
        const m = /<site_status\b[^>]*\bstatus_id="(green|yellow|amber|red)"/i.exec(xml) || /status_id="(green|yellow|amber|red)"/i.exec(xml);
        if (m) return { status: m[1].toLowerCase(), checked: new Date().toISOString() };
      } catch {}
    }
    return { status: null, error: "unavailable" };
  });
}

export async function handleExtras(request, env) {
  const settings = await getSettings(env.DB);
  const url = new URL(request.url);
  if (url.searchParams.has("fresh")) {
    await cache().delete(cacheKey("bins-" + compactPostcode(settings.binsPostcode)));
    await env.DB.prepare("DELETE FROM meta WHERE key = 'bins_premise'").run();
  }
  const [bins, aurora] = await Promise.all([loadBins(env, settings), loadAurora(env)]);
  return json({ bins, aurora });
}
