/**
 * Watch time per Kick viewer, per partner channel.
 *
 * Kick has no API for how long someone watched, so we count it ourselves, one minute at a time,
 * only while the channel is LIVE:
 *   - chat time: anyone who chatted in that channel in the last CHAT_ACTIVE_MIN minutes is "watching";
 *   - site time: a signed-in viewer with that stream open on na5ty.com (the page sends a heartbeat
 *     every minute while the player is open and the tab is visible) is watching, even if they never type.
 * A viewer who does both still gets one minute per minute (minutes), with the split kept
 * (chatMinutes / siteMinutes) so the city can pay a bonus for watching on the site.
 *
 * The FiveM city (op_rewards) reads the running totals with GET /api/city/watch-totals and pays
 * Kick Points on the difference since it last looked, so a lost poll never double-pays.
 */
const fs = require("fs");
const path = require("path");
const { getDataDir, ensureDataDir } = require("./data-dir");
const { createDeferredJsonStore } = require("./deferred-json-store");

const FILE = path.join(getDataDir(), "watch-time.json");
const CHAT_ACTIVE_MIN = Math.max(1, Number(process.env.WATCH_CHAT_ACTIVE_MIN || 10) || 10);
const SITE_BEAT_MS = 100 * 1000; // a heartbeat counts for the next ~1.5 ticks
const KEEP_DAYS = 40;
const IGNORE = new Set(
  String(process.env.WATCH_IGNORE_USERS || "botrix,kickbot,streamelements,nightbot,fossabot,sery_bot")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

function load() {
  try {
    if (fs.existsSync(FILE)) {
      const data = JSON.parse(fs.readFileSync(FILE, "utf8"));
      if (data && typeof data.channels === "object") return data;
    }
  } catch { /* start fresh */ }
  return { channels: {}, startedAt: new Date().toISOString(), lastTickAt: null };
}

const store = createDeferredJsonStore({ path: FILE, load, flushMs: 5000, ensureDir: ensureDataDir });

const clean = (v) => String(v || "").trim().replace(/^@/, "").toLowerCase();
const okName = (v) => /^[a-z0-9_]{2,40}$/.test(v);
const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);

// in memory only: who is active right now
const lastChat = new Map(); // `${channel}|${user}` -> ms
const lastBeat = new Map(); // user -> { channel, at }

function noteChat(channel, username) {
  const c = clean(channel);
  const u = clean(username);
  if (!okName(c) || !okName(u) || IGNORE.has(u) || u === c) return;
  lastChat.set(`${c}|${u}`, Date.now());
}

/** A signed-in viewer has `channel` open on na5ty.com. One channel per viewer at a time. */
function noteSiteBeat(channel, username) {
  const c = clean(channel);
  const u = clean(username);
  if (!okName(c) || !okName(u) || IGNORE.has(u) || u === c) return false;
  lastBeat.set(u, { channel: c, at: Date.now() });
  return true;
}

function row(data, c, u) {
  const ch = data.channels[c] || (data.channels[c] = {});
  return ch[u] || (ch[u] = { minutes: 0, chatMinutes: 0, siteMinutes: 0, days: {}, firstAt: new Date().toISOString(), lastAt: null });
}

/**
 * Called once a minute with the slugs that are live right now.
 * Returns how many viewer-minutes were added.
 */
function tick(liveSlugs) {
  const live = new Set((liveSlugs || []).map(clean).filter(Boolean));
  const now = Date.now();
  const chatCut = now - CHAT_ACTIVE_MIN * 60 * 1000;
  for (const [k, t] of lastChat) if (t < chatCut) lastChat.delete(k);
  for (const [u, b] of lastBeat) if (now - b.at > SITE_BEAT_MS) lastBeat.delete(u);
  if (!live.size) return 0;

  const who = new Map(); // `${c}|${u}` -> { chat, site }
  for (const k of lastChat.keys()) {
    const c = k.slice(0, k.indexOf("|"));
    if (live.has(c)) who.set(k, { chat: true, site: false });
  }
  for (const [u, b] of lastBeat) {
    if (!live.has(b.channel)) continue;
    const k = `${b.channel}|${u}`;
    const w = who.get(k) || { chat: false, site: false };
    w.site = true;
    who.set(k, w);
  }
  if (!who.size) return 0;

  const data = store.get();
  const today = dayKey();
  const iso = new Date(now).toISOString();
  for (const [k, w] of who) {
    const i = k.indexOf("|");
    const r = row(data, k.slice(0, i), k.slice(i + 1));
    r.minutes += 1;
    if (w.chat) r.chatMinutes += 1;
    if (w.site) r.siteMinutes += 1;
    r.days[today] = (r.days[today] || 0) + 1;
    r.lastAt = iso;
  }
  data.lastTickAt = iso;
  // trim old day buckets once a day-ish
  if (!data.trimmedOn || data.trimmedOn !== today) {
    const cut = dayKey(new Date(now - KEEP_DAYS * 86400000));
    for (const ch of Object.values(data.channels)) {
      for (const r of Object.values(ch)) {
        for (const d of Object.keys(r.days || {})) if (d < cut) delete r.days[d];
      }
    }
    data.trimmedOn = today;
  }
  store.set(data);
  return who.size;
}

function sumDays(r, days) {
  if (!days) return r.minutes;
  const cut = dayKey(new Date(Date.now() - (days - 1) * 86400000));
  let n = 0;
  for (const [d, m] of Object.entries(r.days || {})) if (d >= cut) n += m;
  return n;
}

/** A viewer's watch time on every channel. */
function forViewer(username) {
  const u = clean(username);
  const data = store.get();
  const channels = [];
  for (const [c, users] of Object.entries(data.channels)) {
    const r = users[u];
    if (!r) continue;
    channels.push({ channel: c, minutes: r.minutes, chatMinutes: r.chatMinutes, siteMinutes: r.siteMinutes, week: sumDays(r, 7), lastAt: r.lastAt });
  }
  channels.sort((a, b) => b.minutes - a.minutes);
  const beat = lastBeat.get(u);
  return {
    total: channels.reduce((s, x) => s + x.minutes, 0),
    week: channels.reduce((s, x) => s + x.week, 0),
    watchingNow: beat && Date.now() - beat.at < SITE_BEAT_MS ? beat.channel : null,
    channels,
  };
}

/** Top watchers of one channel (or every channel when `channel` is empty). period: week | month | all */
function top(channel, period = "week", limit = 10) {
  const days = period === "all" ? 0 : period === "month" ? 30 : 7;
  const data = store.get();
  const c = clean(channel);
  const totals = new Map();
  for (const [ch, users] of Object.entries(data.channels)) {
    if (c && ch !== c) continue;
    for (const [u, r] of Object.entries(users)) totals.set(u, (totals.get(u) || 0) + sumDays(r, days));
  }
  return [...totals.entries()]
    .filter(([, m]) => m > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(1, Math.min(50, Number(limit) || 10)))
    .map(([viewer, minutes]) => ({ viewer, minutes }));
}

/** Running totals for the city (op_rewards pays on the difference). */
function totals({ channel = "", since = "" } = {}) {
  const data = store.get();
  const c = clean(channel);
  const rows = [];
  for (const [ch, users] of Object.entries(data.channels)) {
    if (c && ch !== c) continue;
    for (const [u, r] of Object.entries(users)) {
      if (since && (!r.lastAt || r.lastAt < since)) continue;
      rows.push({ channel: ch, viewer: u, minutes: r.minutes, chatMinutes: r.chatMinutes, siteMinutes: r.siteMinutes, lastAt: r.lastAt });
    }
  }
  return { rows, lastTickAt: data.lastTickAt, at: new Date().toISOString() };
}

module.exports = { noteChat, noteSiteBeat, tick, forViewer, top, totals, CHAT_ACTIVE_MIN };
