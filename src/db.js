// Database schema (D1, bound as DB) and small shared helpers.

export const DEFAULT_SETTINGS = {
  title: "Our board",
  theme: "bright",      // "bright" (daylight) or "chalk" (dark chalkboard)
  tz: "Europe/London",
  location: { name: "Leeds", lat: 53.7997, lon: -1.5492 },
  calendars: [],        // [{ id, name, url, colour }]
  album: "",            // iCloud shared album public link
  idleMinutes: 1,
  nightSky: "aurora",
  binsPostcode: "",
  kit: [],
  reminders: [],
  claudeOn: false,
  claudeModel: "claude-haiku-5-5",
  claudeSearch: true,
  claudeVoice: "pandora",
  dates: [],
  nightStart: "22:00",
  nightEnd: "06:30",
  slideSeconds: 20,
};

let ready = false;
export async function ensureSchema(db) {
  if (ready) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS devices (token TEXT PRIMARY KEY, name TEXT, created TEXT, last_seen TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, name TEXT NOT NULL, colour TEXT, emoji TEXT, kid INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS chores (id TEXT PRIMARY KEY, title TEXT NOT NULL, people TEXT NOT NULL DEFAULT '', amount INTEGER NOT NULL DEFAULT 0, " +
      "repeat TEXT NOT NULL DEFAULT 'daily', days TEXT NOT NULL DEFAULT '0123456', active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0, created TEXT)"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS completions (id TEXT PRIMARY KEY, chore_id TEXT NOT NULL, person_id TEXT NOT NULL, period TEXT NOT NULL, day TEXT NOT NULL, " +
      "title TEXT, amount INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', created TEXT, approved TEXT, UNIQUE (chore_id, person_id, period))"
    ),
    db.prepare("CREATE TABLE IF NOT EXISTS payouts (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, amount INTEGER NOT NULL, created TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS timers (id TEXT PRIMARY KEY, label TEXT, ends_at INTEGER NOT NULL, duration INTEGER NOT NULL, created TEXT, dismissed INTEGER NOT NULL DEFAULT 0)"),
    db.prepare("CREATE TABLE IF NOT EXISTS reminder_done (rid TEXT NOT NULL, day TEXT NOT NULL, done_at TEXT, PRIMARY KEY (rid, day))"),
    db.prepare("CREATE TABLE IF NOT EXISTS todos (id TEXT PRIMARY KEY, text TEXT NOT NULL, person_id TEXT, done INTEGER NOT NULL DEFAULT 0, created TEXT, done_at TEXT)"),
  ]);
  ready = true;
}

export const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

export const id = () => crypto.randomUUID().replace(/-/g, "").slice(0, 16);
export const nowIso = () => new Date().toISOString();

export async function getMeta(db, key) {
  const row = await db.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first();
  return row ? row.value : null;
}
export async function setMeta(db, key, value) {
  await db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").bind(key, value).run();
}

export async function getSettings(db) {
  const raw = await getMeta(db, "settings");
  let s = {};
  try { s = raw ? JSON.parse(raw) : {}; } catch { s = {}; }
  // v2 (Nov 2026): the screensaver default went from 3 minutes to 1. Boards still on the old default move across;
  // anyone who picked their own time keeps it. Saved as v2 the next time settings are saved.
  if (!(s.v >= 2)) {
    if (s.idleMinutes === 3 || s.idleMinutes == null) s.idleMinutes = 1;
    s.v = 2;
  }
  // v3 (Nov 2026): bin days, kit days and countdowns, filled in with the family's own details.
  if (!(s.v >= 3)) {
    s.binsPostcode ??= "LS26 8WZ";
    s.kit ??= [
      { who: "Harry", what: "PE kit", days: "02" },
      { who: "Ollie", what: "PE kit", days: "13" },
    ];
    s.dates ??= [
      { name: "Christmas", date: "12-25", kind: "event" },
      { name: "Ollie", date: "09-08", kind: "birthday" },
      { name: "Harry", date: "11-05", kind: "birthday" },
      { name: "Mummy", date: "06-17", kind: "birthday" },
      { name: "Daddy", date: "01-13", kind: "birthday" },
    ];
    s.v = 3;
  }
  // v4 (Nov 2026): regular reminders that sound on the board.
  if (!(s.v >= 4)) {
    s.reminders ??= [{ id: "meals", text: "Pick school meal choices", time: "08:00", days: "0" }];
    s.v = 4;
  }
  return { ...DEFAULT_SETTINGS, ...s };
}

// Local calendar date (YYYY-MM-DD) and weekday (0 = Monday) in the family's time zone.
export function localDay(tz, date = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" })
      .formatToParts(date).map((x) => [x.type, x.value])
  );
  const iso = `${p.year}-${p.month}-${p.day}`;
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday);
  return { iso, weekday };
}

export function addDays(iso, n) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
