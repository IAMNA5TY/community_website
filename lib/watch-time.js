/**
 * Watch time per Kick viewer, per partner channel.
 *
 * Kick has no API for how long someone watched (bots like Botrix / Streamer.bot can only go by chat too),
 * so we count it ourselves, only while the channel is LIVE:
 *   - chat time (2026-11-29, Cody): the time BETWEEN two of your messages in that stream counts, if the gap is
 *     CHAT_ACTIVE_MIN (5) minutes or less. A bigger gap counts 0 (you may have left), and one message on its own
 *     counts 0. So you have to keep chatting (about every 5 min) to build watch time; "type once, leave, come
 *     back and tip" gets nothing. Spam doesn't help: 50 messages in a minute = that minute.
 *   - site time: a signed-in viewer with that stream open on na5ty.com (the page sends a heartbeat
 *     every minute while the player is open and the tab is visible) is watching, even if they never type.
 * A viewer who does both still gets one minute per minute (minutes): chat gaps don't count again the minutes
 * the site player already counted. The split is kept (chatMinutes / siteMinutes) so the city can pay a
 * bonus for watching on the site.
 *
 * The FiveM city (op_rewards) reads the running totals with GET /api/city/watch-totals and pays
 * Kick Points on the difference since it last looked, so a lost poll never double-pays.
 *
 * Chat messages are counted too (msgs all-time, today.msgs): every message counts (Cody: spam can count, the
 * watch minutes are what make them stay). WATCH_MSG_GAP_SEC > 0 would count at most one per that many seconds.
 * The city's daily "support goals" use today's minutes + msgs.
 *
 * Stored per viewer per channel: the all-time totals + TODAY only (no day-by-day history, to keep the
 * file small). "Today" resets at the city's daily reset: 5 AM America/New_York (WATCH_RESET_HOUR / WATCH_TZ),
 * the same reset op_rewards uses for daily messages.
 */
const fs = require("fs");
const path = require("path");
const { getDataDir, ensureDataDir } = require("./data-dir");
const { createDeferredJsonStore } = require("./deferred-json-store");

const FILE = path.join(getDataDir(), "watch-time.json");
// longest gap between two messages that still counts as watching (minutes); bigger gaps count 0
const CHAT_ACTIVE_MIN = Math.max(1, Number(process.env.WATCH_CHAT_ACTIVE_MIN || 5) || 5);
const CHAT_GAP_MS = CHAT_ACTIVE_MIN * 60 * 1000;
const SITE_BEAT_MS = 100 * 1000; // a heartbeat counts for the next ~1.5 ticks
const RESET_HOUR = Math.min(23, Math.max(0, Number(process.env.WATCH_RESET_HOUR ?? 5) || 0));
const RESET_TZ = process.env.WATCH_TZ || "America/New_York";
const MSG_GAP_MS = Math.max(0, Number(process.env.WATCH_MSG_GAP_SEC ?? 0) || 0) * 1000;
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
      if (data && typeof data.channels === "object") {
        // 2026-11-29: day-by-day buckets replaced by today only
        const t = dayKey();
        for (const users of Object.values(data.channels)) {
          for (const r of Object.values(users)) {
            if (r.days) {
              if (!r.today) r.today = { day: t, minutes: Number(r.days[t]) || 0, chat: 0, site: 0 };
              delete r.days;
            }
          }
        }
        delete data.trimmedOn;
        return data;
      }
    }
  } catch { /* start fresh */ }
  return { channels: {}, startedAt: new Date().toISOString(), lastTickAt: null };
}

const store = createDeferredJsonStore({ path: FILE, load, flushMs: 5000, ensureDir: ensureDataDir });

const clean = (v) => String(v || "").trim().replace(/^@/, "").toLowerCase();
const okName = (v) => /^[a-z0-9_]{2,40}$/.test(v);
// the city's day: YYYY-MM-DD of (now - RESET_HOUR) in RESET_TZ, so it rolls over at 5 AM Eastern
const dayKey = (d = new Date()) => new Date(d.getTime() - RESET_HOUR * 3600000).toLocaleDateString("en-CA", { timeZone: RESET_TZ });
const todayOf = (r, day = dayKey()) => (r.today && r.today.day === day ? r.today : { day, minutes: 0, chat: 0, site: 0, msgs: 0 });

// in memory only: who is active right now
const lastChat = new Map(); // `${channel}|${user}` -> ms of their last message while the channel was live
const siteTicks = new Map(); // `${channel}|${user}` -> [ms, ...] minutes the site player counted (recent only)
let liveNow = new Set(); // live partner slugs from the last tick (once a minute)
const lastBeat = new Map(); // user -> { channel, at }
const lastMsg = new Map(); // `${channel}|${user}` -> ms of the last message that counted

function noteChat(channel, username) {
  const c = clean(channel);
  const u = clean(username);
  if (!okName(c) || !okName(u) || IGNORE.has(u) || u === c) return;
  const now = Date.now();
  const k = `${c}|${u}`;
  const data = store.get();
  const r = row(data, c, u);
  const t = (r.today = todayOf(r));
  let changed = false;

  // watch time from chat: the gap since your last message in this stream, if it's CHAT_ACTIVE_MIN or less
  if (liveNow.has(c)) {
    const prev = lastChat.get(k);
    lastChat.set(k, now);
    if (prev && now - prev > 0 && now - prev <= CHAT_GAP_MS) {
      // minus the minutes the na5ty.com player already counted in that gap (no double counting)
      const siteInGap = (siteTicks.get(k) || []).filter((x) => x > prev && x <= now).length;
      const add = Math.max(0, now - prev - siteInGap * 60000);
      if (add > 0) {
        r.chatMs = (r.chatMs || 0) + add; // carry the part of a minute
        const whole = Math.floor(r.chatMs / 60000);
        if (whole > 0) {
          r.chatMs -= whole * 60000;
          r.minutes += whole;
          r.chatMinutes += whole;
          t.minutes += whole;
          t.chat = (t.chat || 0) + whole;
        }
        changed = true;
      }
    }
  } else {
    lastChat.delete(k); // offline: the next message while live starts fresh
  }

  // count the message (every one, unless WATCH_MSG_GAP_SEC sets a gap)
  if (MSG_GAP_MS <= 0 || now - (lastMsg.get(k) || 0) >= MSG_GAP_MS) {
    if (MSG_GAP_MS > 0) lastMsg.set(k, now);
    t.msgs = (t.msgs || 0) + 1;
    r.msgs = (r.msgs || 0) + 1;
    changed = true;
  }
  if (!changed) return;
  r.lastAt = new Date(now).toISOString();
  store.set(data);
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
  return ch[u] || (ch[u] = { minutes: 0, chatMinutes: 0, siteMinutes: 0, msgs: 0, today: null, firstAt: new Date().toISOString(), lastAt: null });
}

/**
 * Called once a minute with the slugs that are live right now.
 * Returns how many viewer-minutes were added.
 */
function tick(liveSlugs) {
  const live = new Set((liveSlugs || []).map(clean).filter(Boolean));
  liveNow = live;
  const now = Date.now();
  // a chat gap longer than CHAT_ACTIVE_MIN counts 0, so older "last message" times are no use; channels that went offline start fresh
  for (const [k, t] of lastChat) if (now - t > CHAT_GAP_MS || !live.has(k.slice(0, k.indexOf("|")))) lastChat.delete(k);
  for (const [k, list] of siteTicks) {
    const keep = list.filter((x) => now - x <= CHAT_GAP_MS + 60000);
    if (keep.length) siteTicks.set(k, keep); else siteTicks.delete(k);
  }
  for (const [k, t] of lastMsg) if (now - t > MSG_GAP_MS) lastMsg.delete(k);
  for (const [u, b] of lastBeat) if (now - b.at > SITE_BEAT_MS) lastBeat.delete(u);
  if (!live.size) return 0;

  // chat minutes are added when the next message comes in (noteChat); the tick only counts the site player
  const who = [];
  for (const [u, b] of lastBeat) {
    if (live.has(b.channel)) who.push(`${b.channel}|${u}`);
  }
  if (!who.length) return 0;

  const data = store.get();
  const today = dayKey();
  const iso = new Date(now).toISOString();
  for (const k of who) {
    const i = k.indexOf("|");
    const r = row(data, k.slice(0, i), k.slice(i + 1));
    r.minutes += 1;
    r.siteMinutes += 1;
    const t = (r.today = todayOf(r, today));
    t.minutes += 1;
    t.site += 1;
    r.lastAt = iso;
    const list = siteTicks.get(k) || [];
    list.push(now);
    siteTicks.set(k, list);
  }
  data.lastTickAt = iso;
  data.day = today;
  store.set(data);
  return who.length;
}


/** A viewer's watch time on every channel. */
function forViewer(username) {
  const u = clean(username);
  const data = store.get();
  const channels = [];
  for (const [c, users] of Object.entries(data.channels)) {
    const r = users[u];
    if (!r) continue;
    const t = todayOf(r);
    channels.push({ channel: c, minutes: r.minutes, chatMinutes: r.chatMinutes, siteMinutes: r.siteMinutes, today: t.minutes, todayChat: t.chat, todaySite: t.site, msgs: r.msgs || 0, todayMsgs: t.msgs || 0, lastAt: r.lastAt });
  }
  channels.sort((a, b) => b.minutes - a.minutes);
  const beat = lastBeat.get(u);
  return {
    total: channels.reduce((s, x) => s + x.minutes, 0),
    today: channels.reduce((s, x) => s + x.today, 0),
    day: dayKey(),
    watchingNow: beat && Date.now() - beat.at < SITE_BEAT_MS ? beat.channel : null,
    channels,
  };
}

/** Top watchers of one channel (or every channel when `channel` is empty). period: today | all */
function top(channel, period = "today", limit = 10) {
  const all = period === "all";
  const day = dayKey();
  const data = store.get();
  const c = clean(channel);
  const totals = new Map();
  for (const [ch, users] of Object.entries(data.channels)) {
    if (c && ch !== c) continue;
    for (const [u, r] of Object.entries(users)) totals.set(u, (totals.get(u) || 0) + (all ? r.minutes : todayOf(r, day).minutes));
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
  const day = dayKey();
  const rows = [];
  for (const [ch, users] of Object.entries(data.channels)) {
    if (c && ch !== c) continue;
    for (const [u, r] of Object.entries(users)) {
      if (since && (!r.lastAt || r.lastAt < since)) continue;
      const t = todayOf(r, day);
      rows.push({ channel: ch, viewer: u, minutes: r.minutes, chatMinutes: r.chatMinutes, siteMinutes: r.siteMinutes, todayMinutes: t.minutes, todayChat: t.chat, todaySite: t.site, msgs: r.msgs || 0, todayMsgs: t.msgs || 0, lastAt: r.lastAt });
    }
  }
  return { rows, day, lastTickAt: data.lastTickAt, at: new Date().toISOString() };
}

module.exports = { noteChat, noteSiteBeat, tick, forViewer, top, totals, dayKey, CHAT_ACTIVE_MIN };
