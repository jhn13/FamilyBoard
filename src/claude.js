// POST /api/ask: talk to Claude from the board. Speech is turned into text by Whisper on Cloudflare
// Workers AI, then Claude answers using the board's own tools (calendar, reminders, to-dos, timers)
// and, if switched on, web search. The reply is short and written to be read aloud.
import { json, id, nowIso, getSettings, getMeta, setMeta, localDay, addDays } from "./db.js";
import { eventFrom, cleanReminders, startTimer, state } from "./api.js";
import { addEvent } from "./caldav.js";
import { loadEvents } from "./calendar.js";

const API = "https://api.anthropic.com/v1/messages";
export const MODELS = { "claude-haiku-5-5": "Claude Haiku 5.5", "claude-sonnet-5-5": "Claude Sonnet 5.5" };
const WHISPER = "@cf/openai/whisper-large-v3-turbo";
const AURA = "@cf/deepgram/aura-2-en";
// Natural voices from Deepgram Aura-2 on Workers AI; "device" uses the iPad's own voice
export const VOICES = ["pandora", "draco", "athena", "thalia", "helena", "luna", "orion", "odysseus", "theia", "hyperion"];
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const str = (v, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");

async function transcribe(env, b64) {
  if (env.STT_MOCK) return env.STT_MOCK;
  if (!env.AI) throw new Error("Speech isn't set up on this board yet.");
  try {
    const out = await env.AI.run(WHISPER, { audio: b64, language: "en", vad_filter: true });
    return String(out?.text || "").trim();
  } catch (e) {
    const m = String(e?.message || e);
    if (/neuron|limit|quota|429/i.test(m)) throw new Error("Cloudflare's free speech allowance for today has run out. Type instead, or try again tomorrow.");
    throw new Error("Couldn't turn that into words (" + m.slice(0, 100) + "). Try again or type instead.");
  }
}

// ---- What the board knows, for Claude's instructions

function nowWords(tz) {
  return new Date().toLocaleString("en-GB", { timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit" });
}

async function boardContext(env, settings) {
  const db = env.DB;
  const people = (await db.prepare("SELECT id, name, kid FROM people ORDER BY sort, name").all()).results;
  const todos = (await db.prepare("SELECT text FROM todos WHERE done = 0 ORDER BY created LIMIT 30").all()).results;
  const cals = (settings.icloud?.cals || []).filter((c) => c.show);
  const lines = [];
  lines.push(`Family: ${people.map((p) => `${p.name}${p.kid ? " (child)" : ""} [id ${p.id}]`).join(", ") || "not set up yet"}.`);
  lines.push(cals.length
    ? `Calendars: ${cals.map((c) => `"${c.name}" [id ${c.id}]${c.readOnly ? " (view only)" : ""}`).join(", ")}.`
    : "No calendars that the board can add to are connected.");
  const rem = settings.reminders || [];
  if (rem.length) lines.push(`Reminders: ${rem.map((r) => `"${r.text}" at ${r.time} ${r.date ? "on " + r.date : "every " + [...r.days].map((d) => DAYS[+d]).join("/")}`).join("; ")}.`);
  const kit = settings.kit || [];
  if (kit.length) lines.push(`School kit: ${kit.map((k) => `${k.who} ${k.what} on ${[...k.days].map((d) => DAYS[+d]).join("/")}`).join("; ")}.`);
  const dates = settings.dates || [];
  if (dates.length) lines.push(`Birthdays and countdowns (MM-DD): ${dates.map((d) => `${d.name} ${d.date}${d.kind === "birthday" ? " birthday" : ""}`).join("; ")}.`);
  const bins = JSON.parse((await getMeta(db, "bins_last")) || "null");
  if (bins?.collections?.length) lines.push(`Next bin collections: ${bins.collections.slice(0, 4).map((c) => `${c.date} ${c.bin.toLowerCase()}`).join(", ")}.`);
  if (todos.length) lines.push(`Open to-dos: ${todos.map((t) => t.text).join("; ")}.`);
  return { text: lines.join("\n"), people, cals };
}

function systemPrompt(settings, ctx) {
  return `You are Claude, the voice assistant on a family's kitchen noticeboard (an iPad on the windowsill) in ${settings.location?.name || "Leeds"}, England. Anyone in the family may be talking, including the children, so keep everything friendly and suitable for kids.

It is ${nowWords(settings.tz)} (${settings.tz}). Work out dates like "tomorrow" or "next Friday" from this.

Your reply is read aloud by the iPad, so:
- Answer in one to three short spoken sentences. No lists, markdown, emoji, links or URLs.
- Use British English. Say times like "4pm" or "half past 3".
- When you've done something on the board, say what you did in a few words, e.g. "Done, swimming is in the Family calendar for Saturday at 10."

Using the board:
- To add an event, use add_event. If nobody says whose it is, use the calendar named Family if there is one. If they don't give an end time, make it an hour long. If no time at all is given, make it all day.
- For "remind me…" use add_reminder. A one-off reminder gets a date; a regular one gets days of the week. If no time is given for a one-off, use 8am.
- Use get_events to answer questions about what's on.
- Only ask a short question back if you really can't tell what they want.
${settings.claudeSearch ? "- For current facts (news, sport, opening times, anything that may have changed) use web search, then answer in your own words without reading out sources." : "- You can't look things up online. For current facts, say you can't check that from here."}

What the board knows:
${ctx.text}`;
}

const TOOLS = [
  {
    name: "get_events",
    description: "Lists calendar events between two dates (inclusive), from all the family's calendars on the board.",
    input_schema: { type: "object", properties: { from: { type: "string", description: "YYYY-MM-DD" }, to: { type: "string", description: "YYYY-MM-DD" } }, required: ["from", "to"] },
  },
  {
    name: "add_event",
    description: "Adds an event to one of the family's iCloud calendars. It shows on everyone's iPhone that has the calendar.",
    input_schema: {
      type: "object",
      properties: {
        calendar_id: { type: "string", description: "The calendar's id from the list you were given" },
        title: { type: "string" },
        date: { type: "string", description: "YYYY-MM-DD" },
        all_day: { type: "boolean" },
        start: { type: "string", description: "HH:MM, 24-hour, for timed events" },
        end: { type: "string", description: "HH:MM, 24-hour, for timed events" },
        end_date: { type: "string", description: "YYYY-MM-DD, last day of a multi-day all-day event" },
        location: { type: "string" },
      },
      required: ["calendar_id", "title", "date"],
    },
  },
  {
    name: "add_reminder",
    description: "Adds a reminder that sounds an alarm on the board. Give either a date (one-off) or days (repeats weekly).",
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "What to remind, short, e.g. 'Pick school meal choices'" },
        time: { type: "string", description: "HH:MM, 24-hour" },
        date: { type: "string", description: "YYYY-MM-DD for a one-off" },
        days: { type: "array", items: { type: "string", enum: DAYS }, description: "Days of the week for a regular reminder" },
      },
      required: ["text", "time"],
    },
  },
  {
    name: "add_todo",
    description: "Adds an item to the board's to-do list (also used for shopping).",
    input_schema: { type: "object", properties: { text: { type: "string" }, person_id: { type: "string", description: "Optional: whose job it is" } }, required: ["text"] },
  },
  {
    name: "start_timer",
    description: "Starts a kitchen timer on the board.",
    input_schema: { type: "object", properties: { minutes: { type: "number" }, label: { type: "string", description: "Optional, e.g. 'Pasta'" } }, required: ["minutes"] },
  },
];

async function runTool(env, settings, ctx, name, input, did) {
  const db = env.DB;
  const today = localDay(settings.tz).iso;
  switch (name) {
    case "get_events": {
      const from = /^\d{4}-\d{2}-\d{2}$/.test(input.from || "") ? input.from : today;
      let to = /^\d{4}-\d{2}-\d{2}$/.test(input.to || "") ? input.to : from;
      if (to < from) to = from;
      if (to > addDays(from, 62)) to = addDays(from, 62);
      const { events } = await loadEvents(settings, new Date(from + "T00:00:00Z"), new Date(addDays(to, 1) + "T00:00:00Z"), env);
      const names = Object.fromEntries([...(settings.icloud?.cals || []), ...(settings.calendars || [])].map((c) => [c.id, c.name]));
      const list = events.sort((a, b) => String(a.start).localeCompare(String(b.start))).slice(0, 60).map((e) => {
        const when = e.allDay ? `${e.start} all day` : new Date(e.start).toLocaleString("en-GB", { timeZone: settings.tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
        return `${when}: ${e.title}${e.location ? " at " + e.location : ""} (${names[e.cal] || "calendar"})`;
      });
      return list.length ? list.join("\n") : "Nothing on the calendars in that range.";
    }
    case "add_event": {
      const cal = ctx.cals.find((c) => c.id === input.calendar_id) || ctx.cals.find((c) => !c.readOnly && /family/i.test(c.name)) || ctx.cals.find((c) => !c.readOnly);
      if (!cal) return "Error: no calendar the board can add to is connected.";
      if (cal.readOnly) return `Error: "${cal.name}" is view-only for the board.`;
      const v = eventFrom({ title: input.title, date: input.date, allDay: !!input.all_day || !input.start, start: input.start, end: input.end || addHour(input.start), endDate: input.end_date, location: input.location });
      if (v.error) return "Error: " + v.error;
      try { await addEvent(env, settings, cal, v.ev); } catch (e) { return "Error: " + e.message; }
      did.push({ kind: "event", text: `${v.ev.title} added to ${cal.name}` });
      return `Added to the "${cal.name}" calendar.`;
    }
    case "add_reminder": {
      const days = (input.days || []).map((d) => DAYS.indexOf(d)).filter((i) => i >= 0).join("");
      const r = { id: id(), text: str(input.text, 80), time: str(input.time, 5), ...(input.date ? { date: input.date } : { days }) };
      const fresh = await getSettings(db);
      const same = (fresh.reminders || []).find((x) => x.text.toLowerCase() === r.text.toLowerCase() && x.time === r.time && (r.date ? x.date === r.date : x.days === r.days));
      if (same) return "That reminder is already on the board.";
      const list = cleanReminders([...(fresh.reminders || []), r], today);
      if (!list.find((x) => x.id === r.id)) return "Error: a reminder needs some text, a time (HH:MM) and either a date or days of the week.";
      await setMeta(db, "settings", JSON.stringify({ ...fresh, reminders: list }));
      did.push({ kind: "reminder", text: `Reminder: ${r.text}` });
      return "Reminder added.";
    }
    case "add_todo": {
      const text = str(input.text, 200);
      if (!text) return "Error: nothing to add.";
      const who = ctx.people.find((p) => p.id === input.person_id)?.id || null;
      await db.prepare("INSERT INTO todos (id, text, person_id, done, created) VALUES (?, ?, ?, 0, ?)").bind(id(), text, who, nowIso()).run();
      did.push({ kind: "todo", text: `To do: ${text}` });
      return "Added to the to-do list.";
    }
    case "start_timer": {
      const secs = Math.round((+input.minutes || 0) * 60);
      if (secs < 5 || secs > 12 * 3600) return "Error: timers can run from a few seconds up to 12 hours.";
      await startTimer(db, secs, str(input.label, 40));
      did.push({ kind: "timer", text: `${str(input.label, 40) || "Timer"} started` });
      return "Timer started.";
    }
  }
  return "Error: unknown tool.";
}

function addHour(t) {
  if (!/^\d{2}:\d{2}$/.test(t || "")) return undefined;
  const [h, m] = t.split(":").map(Number);
  return h >= 23 ? "23:59" : `${String(h + 1).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

async function callClaude(env, key, body) {
  const res = await fetch(env.ANTHROPIC_URL || API, {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || "";
    if (res.status === 401) throw new Error("Claude didn't accept the API key. Check it in Settings → Claude.");
    if (res.status === 400 && /credit|billing/i.test(msg)) throw new Error("The Claude account is out of credit. Top it up at platform.claude.com.");
    if (res.status === 429 || res.status === 529) throw new Error("Claude is busy just now. Try again in a minute.");
    throw new Error("Claude couldn't answer (" + res.status + (msg ? ": " + msg.slice(0, 120) : "") + ").");
  }
  return data;
}

// One spoken question (or typed) → Claude's reply, with anything it did on the board.
export async function ask(env, settings, { text, history = [] }) {
  const key = await getMeta(env.DB, "claude_key");
  if (!key) throw new Error("Add a Claude API key in Settings → Claude first.");
  const ctx = await boardContext(env, settings);
  const messages = [];
  for (const h of history.slice(-8)) {
    if ((h.role === "user" || h.role === "assistant") && typeof h.text === "string" && h.text.trim()) {
      messages.push({ role: h.role, content: h.text.slice(0, 1000) });
    }
  }
  while (messages.length && messages[0].role !== "user") messages.shift();
  messages.push({ role: "user", content: text });

  const tools = [...TOOLS];
  if (settings.claudeSearch) {
    tools.push({ type: "web_search_20250305", name: "web_search", max_uses: 3,
      user_location: { type: "approximate", city: settings.location?.name || "Leeds", country: "GB", timezone: settings.tz } });
  }
  const did = [];
  let reply = "";
  for (let round = 0; round < 6; round++) {
    const data = await callClaude(env, key, {
      model: MODELS[settings.claudeModel] ? settings.claudeModel : "claude-haiku-5-5",
      max_tokens: 1024,
      system: systemPrompt(settings, ctx),
      tools,
      messages,
    });
    const content = data.content || [];
    messages.push({ role: "assistant", content });
    reply = content.filter((c) => c.type === "text").map((c) => c.text).join("").trim() || reply;
    if (data.stop_reason === "pause_turn") continue;   // a long web search: let Claude carry on
    if (data.stop_reason !== "tool_use") break;
    const results = [];
    for (const c of content.filter((c) => c.type === "tool_use")) {
      let out;
      try { out = await runTool(env, settings, ctx, c.name, c.input || {}, did); }
      catch (e) { out = "Error: " + (e.message || "something went wrong"); }
      results.push({ type: "tool_result", tool_use_id: c.id, content: out, ...(out.startsWith("Error") ? { is_error: true } : {}) });
    }
    messages.push({ role: "user", content: results });
  }
  return { reply: tidyForSpeech(reply) || "Sorry, I didn't get an answer that time.", did };
}

// Belt and braces: the reply is spoken, so drop any markdown or links that slip through.
function tidyForSpeech(t) {
  return t.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/https?:\/\/\S+/g, "").replace(/[*_#`>]+/g, "").replace(/\s+\n/g, "\n").trim();
}

export async function handleAsk(request, env) {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let b;
  try { b = await request.json(); } catch { return json({ error: "Bad request" }, 400); }
  const settings = await getSettings(env.DB);
  let heard = str(b.text, 1000);
  try {
    if (!heard && typeof b.audio === "string" && b.audio.length > 1000) {
      if (b.audio.length > 4_000_000) return json({ error: "That was too long. Try a shorter question." }, 400);
      heard = await transcribe(env, b.audio);
    }
    // Whisper sometimes "hears" these in silence
    if (!heard || /^(thank you\.?|thanks for watching!?|you\.?|\.)$/i.test(heard)) return json({ heard: "", reply: "", error: "I didn't catch that. Try again?" });
    const history = Array.isArray(b.history) ? b.history : [];
    const out = await ask(env, settings, { text: heard, history });
    const fresh = out.did.length ? await state(env, { parent: false }) : null;
    return json({ heard, ...out, state: fresh });
  } catch (e) {
    return json({ heard, error: e.message || "Something went wrong." }, 200);
  }
}

// GET /api/speak?t=…&v=…: the reply as speech, streamed so the iPad can start playing straight away.
// "eleven" is the family's own ElevenLabs voice (e.g. a Yorkshire one); the rest are Aura-2 voices on
// Workers AI. If ElevenLabs fails (out of credit, say) it falls back to an Aura voice.
const ELEVEN = "https://api.elevenlabs.io/v1/text-to-speech/";

async function elevenStream(env, voiceId, text) {
  const key = await getMeta(env.DB, "eleven_key");
  if (!key || !voiceId) throw new Error("ElevenLabs isn't connected.");
  const res = await fetch(`${env.ELEVEN_URL || ELEVEN}${encodeURIComponent(voiceId)}/stream?output_format=mp3_44100_64`, {
    method: "POST",
    headers: { "xi-api-key": key, "content-type": "application/json", accept: "audio/mpeg" },
    body: JSON.stringify({ text, model_id: "eleven_flash_v2_5", voice_settings: { stability: 0.5, similarity_boost: 0.8 } }),
  });
  if (!res.ok || !res.body) throw new Error("ElevenLabs " + res.status);
  return res.body;
}

async function auraStream(env, voice, text) {
  if (!env.AI) throw new Error("Voices aren't set up on this board.");
  const out = await env.AI.run(AURA, { text, speaker: voice, encoding: "mp3" });
  if (out && typeof out === "object" && !(out instanceof ReadableStream) && out.audio) {
    return Uint8Array.from(atob(out.audio), (c) => c.charCodeAt(0));
  }
  return out;
}

export async function handleSpeak(request, env) {
  const url = new URL(request.url);
  let text = url.searchParams.get("t") || "", want = url.searchParams.get("v") || "";
  if (request.method === "POST") {
    try { const b = await request.json(); text = b.text || text; want = b.voice || want; } catch {}
  }
  text = str(text, 800);
  if (!text) return json({ error: "Nothing to say." }, 400);
  const settings = await getSettings(env.DB);
  const voice = want === "eleven" || VOICES.includes(want) ? want : settings.claudeVoice || "pandora";
  const headers = { "content-type": "audio/mpeg", "cache-control": "no-store" };
  if (voice === "eleven") {
    try { return new Response(await elevenStream(env, settings.elevenVoice?.id, text), { headers }); } catch {}
  }
  try {
    return new Response(await auraStream(env, VOICES.includes(voice) ? voice : "pandora", text), { headers });
  } catch (e) {
    return json({ error: "Voice unavailable: " + String(e?.message || e).slice(0, 100) }, 502);
  }
}

// Parent actions from Settings → Claude
export async function claudeSettings(env, settings, b) {
  const db = env.DB;
  const next = { ...settings };
  if (typeof b.key === "string" && b.key.trim()) {
    const key = b.key.trim();
    if (!/^sk-ant-[\w-]{20,}$/.test(key)) return { error: "That doesn't look like a Claude API key. They start with sk-ant-." };
    try {
      await callClaude(env, key, { model: MODELS[b.model] ? b.model : "claude-haiku-5-5", max_tokens: 20, messages: [{ role: "user", content: "Say OK." }] });
    } catch (e) { return { error: e.message }; }
    await setMeta(db, "claude_key", key);
    next.claudeOn = true;
  }
  if ("model" in b && MODELS[b.model]) next.claudeModel = b.model;
  if ("search" in b) next.claudeSearch = !!b.search;
  if (typeof b.elevenKey === "string" || typeof b.elevenVoice === "string") {
    // Connect (or change) an ElevenLabs voice: check the key can see that voice before keeping it
    const key = (b.elevenKey || "").trim() || (await getMeta(db, "eleven_key"));
    const vid = (b.elevenVoice || "").trim().replace(/^.*\/voice-library\/?|\?.*$/g, "") || next.elevenVoice?.id;
    if (!key) return { error: "Paste the ElevenLabs API key." };
    if (!/^[A-Za-z0-9]{10,40}$/.test(vid || "")) return { error: "Paste the voice ID: about 20 letters and numbers, from the voice's menu in ElevenLabs." };
    const res = await fetch(`${env.ELEVEN_API || "https://api.elevenlabs.io/v1/"}voices/${vid}`, { headers: { "xi-api-key": key } });
    if (res.status === 401) return { error: "ElevenLabs didn't accept that API key." };
    if (!res.ok) return { error: "ElevenLabs couldn't find that voice. Add it to My Voices first, then copy its ID." };
    const v = await res.json().catch(() => ({}));
    await setMeta(db, "eleven_key", key);
    next.elevenVoice = { id: vid, name: str(v.name || "Your voice", 60) };
    next.claudeVoice = "eleven";
  }
  if ("voice" in b && (b.voice === "device" || VOICES.includes(b.voice) || (b.voice === "eleven" && next.elevenVoice))) next.claudeVoice = b.voice;
  if (b.elevenRemove) {
    await db.prepare("DELETE FROM meta WHERE key = 'eleven_key'").run();
    delete next.elevenVoice;
    if (next.claudeVoice === "eleven") next.claudeVoice = "pandora";
  }
  if (b.remove) { await db.prepare("DELETE FROM meta WHERE key = 'claude_key'").run(); next.claudeOn = false; }
  await setMeta(db, "settings", JSON.stringify(next));
  return {};
}
