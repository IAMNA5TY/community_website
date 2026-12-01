// OPRP ticket panel (2026-12-01): the "Open a ticket" buttons in the Only Pixels Discord, run by the OP Ticket Support
// bot. Lives on na5ty.com (Railway) so tickets can be opened even when the city or the server box is down.
//   button -> short form (modal) -> private channel in that kind's category: staff + the person who opened it.
// The city (op_stafftickets) finds these channels by the [op-ticket <id>] mark in the topic and brings them into its
// Tickets list, so replies, close and reopen sync both ways and the person sees it in city with the same Discord.
// Railway variables: TICKETS_BOT_TOKEN (the bot's token), TICKETS_PUBLIC_KEY (Developer Portal > General Information).
// Developer Portal > OP Ticket Support > Interactions Endpoint URL = https://na5ty.com/api/tickets/interactions
"use strict";

const crypto = require("crypto");

const API = "https://discord.com/api/v10";
const env = (k, d) => String(process.env[k] || d || "").trim();

const CFG = {
  staffRole: env("TICKETS_STAFF_ROLE", "920114141430177842"),   // Moderator
  mutedRole: env("TICKETS_MUTED_ROLE", "1050099775313285141"),  // Muted
  closed: env("TICKETS_CLOSED_CATEGORY", "1009716498740285481"), // [ CLOSED TICKETS ]
  maxOpen: Number(env("TICKETS_MAX_OPEN", "2")) || 2,
};

// one button each; up to 5 questions per form (Discord's limit)
const KINDS = {
  support: {
    label: "Support", button: "Support / question", color: 0xc88cfa, category: env("TICKETS_CAT_SUPPORT", "1009716407942008922"),
    title: "Support / question",
    q: [
      { id: "name", label: "In-city name (if you have one)", style: 1, required: false, max: 60 },
      { id: "what", label: "What's going on?", style: 2, required: true, max: 1500, ph: "A bug, a question, something stuck... tell us here." },
      { id: "when", label: "When did it start?", style: 1, required: false, max: 100 },
      { id: "clip", label: "Clip or screenshot link", style: 1, required: false, max: 300 },
    ],
  },
  report: {
    label: "Player report", button: "Report a player", color: 0xff6060, category: env("TICKETS_CAT_REPORT", "1059406766389088346"),
    title: "Report a player",
    q: [
      { id: "name", label: "In-city name (if you have one)", style: 1, required: false, max: 60 },
      { id: "who", label: "Who are you reporting? (in-city name or ID)", style: 1, required: true, max: 100 },
      { id: "what", label: "What happened?", style: 2, required: true, max: 1500 },
      { id: "when", label: "When did it happen?", style: 1, required: false, max: 100 },
      { id: "clip", label: "Clip link (your POV)", style: 1, required: false, max: 300 },
    ],
  },
  business: {
    label: "Tebex / business", button: "Tebex / business", color: 0x78dcff, category: env("TICKETS_CAT_BUSINESS", "1059405258108960800"),
    title: "Tebex / business",
    q: [
      { id: "name", label: "In-city name (if you have one)", style: 1, required: false, max: 60 },
      { id: "what", label: "What is it about?", style: 1, required: true, max: 120, ph: "A Tebex purchase, a business application..." },
      { id: "details", label: "Details", style: 2, required: true, max: 1500 },
      { id: "tebex", label: "Tebex transaction ID (purchases only)", style: 1, required: false, max: 80 },
    ],
  },
  car: {
    label: "Car request", button: "Car request", color: 0xffc840, category: env("TICKETS_CAT_CAR", "1190303740448735353"),
    title: "Car request",
    q: [
      { id: "name", label: "In-city name (if you have one)", style: 1, required: false, max: 60 },
      { id: "what", label: "What car?", style: 1, required: true, max: 120 },
      { id: "details", label: "Details (colours, mods, a link)", style: 2, required: false, max: 1500 },
    ],
  },
  clothing: {
    label: "Clothing request", button: "Clothing request", color: 0xff8ad8, category: env("TICKETS_CAT_CLOTHING", "1220837631882039387"),
    title: "Clothing request",
    q: [
      { id: "name", label: "In-city name (if you have one)", style: 1, required: false, max: 60 },
      { id: "what", label: "What clothing?", style: 1, required: true, max: 120 },
      { id: "details", label: "Details (men's / women's, a reference link)", style: 2, required: false, max: 1500 },
    ],
  },
};
const ORDER = ["support", "report", "business", "car", "clothing"];

const P = { VIEW: 1024n, SEND: 2048n, EMBED: 16384n, ATTACH: 32768n, HISTORY: 65536n, ADMIN: 8n, MANAGE_CHANNELS: 16n };
const RW = (P.VIEW | P.SEND | P.EMBED | P.ATTACH | P.HISTORY).toString();
const MARK = /\[op-ticket (\d{15,22})\]/;

const cut = (s, n) => { s = String(s == null ? "" : s); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const slug = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);

// ---------------------------------------------------------------- setup + signature
function status() {
  const key = env("TICKETS_PUBLIC_KEY").toLowerCase();
  return {
    token: Boolean(env("TICKETS_BOT_TOKEN")),
    publicKey: /^[0-9a-f]{64}$/.test(key),
  };
}

function verify(req) {
  const key = env("TICKETS_PUBLIC_KEY").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) return false;
  const sig = req.get("x-signature-ed25519");
  const ts = req.get("x-signature-timestamp");
  const body = req.rawBody;
  if (!sig || !ts || !body || !/^[0-9a-f]{128}$/i.test(sig)) return false;
  try {
    const pub = crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(key, "hex")]), format: "der", type: "spki" });
    return crypto.verify(null, Buffer.concat([Buffer.from(String(ts), "utf8"), Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8")]), pub, Buffer.from(sig, "hex"));
  } catch (e) {
    return false;
  }
}

async function bot(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: "Bot " + env("TICKETS_BOT_TOKEN"), "Content-Type": "application/json", "X-Audit-Log-Reason": "OPRP ticket panel" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, json };
}

async function reply(it, content) {
  // edit the "thinking..." answer the person sees (only them)
  const r = await fetch(`${API}/webhooks/${it.application_id}/${it.token}/messages/@original`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: cut(content, 1900), flags: 64, allowed_mentions: { parse: [] } }),
  });
  if (!r.ok) console.warn("[ticket-panel] reply failed:", r.status);
}

// ---------------------------------------------------------------- the panel message (posted once)
function panelPayload() {
  const buttons = ORDER.map((k) => ({ type: 2, style: k === "report" ? 4 : k === "support" ? 1 : 2, label: KINDS[k].button, custom_id: "optk:new:" + k }));
  return {
    embeds: [{
      title: "Open a ticket",
      description: [
        "Pick what you need and fill in the short form. You get your own private channel with staff.",
        "",
        "You can follow and answer it here, or in city: **F1 > Help & Reports** (same Discord, nothing to link).",
        "In city already? Use **/report** there: it adds where you are and a screenshot for us.",
      ].join("\n"),
      color: 0x53fc18,
      footer: { text: "Only Pixels staff" },
    }],
    components: [{ type: 1, components: buttons }],
  };
}

// ---------------------------------------------------------------- interactions
const ack = { type: 5, data: { flags: 64 } };  // "thinking...", only they see it
const say = (content) => ({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });

function modalFor(kind) {
  const k = KINDS[kind];
  return {
    type: 9,
    data: {
      custom_id: "optk:form:" + kind,
      title: k.title,
      components: k.q.map((q) => ({
        type: 1,
        components: [{ type: 4, custom_id: q.id, label: q.label, style: q.style, required: q.required, max_length: q.max, ...(q.ph ? { placeholder: q.ph } : {}) }],
      })),
    },
  };
}

function answers(it) {
  const out = {};
  for (const row of (it.data && it.data.components) || []) {
    for (const c of row.components || []) out[c.custom_id] = String(c.value || "").replace(/```/g, "'''").trim();
  }
  return out;
}

const isStaff = (it) => {
  const m = it.member || {};
  const perms = BigInt(m.permissions || "0");
  return (m.roles || []).includes(CFG.staffRole) || (perms & P.ADMIN) === P.ADMIN || (perms & P.MANAGE_CHANNELS) === P.MANAGE_CHANNELS;
};

async function openTicket(it, kind) {
  const k = KINDS[kind];
  const user = (it.member && it.member.user) || it.user || {};
  const uid = String(user.id || "");
  const guild = String(it.guild_id || "");
  if (!uid || !guild) return reply(it, "Open a ticket from the Only Pixels server.");
  const a = answers(it);

  // their open tickets (ours: marked in the topic, not in the closed category, they can still see it)
  const all = await bot("GET", `/guilds/${guild}/channels`);
  if (!all.ok || !Array.isArray(all.json)) return reply(it, "Discord didn't answer. Try again in a minute.");
  const mine = all.json.filter((c) => {
    const m = String(c.topic || "").match(MARK);
    if (!m || m[1] !== uid || String(c.parent_id) === CFG.closed) return false;
    return (c.permission_overwrites || []).some((o) => o.type === 1 && String(o.id) === uid && (BigInt(o.allow) & P.VIEW));
  });
  if (mine.length >= CFG.maxOpen) {
    return reply(it, `You already have ${mine.length} open tickets: ${mine.map((c) => `<#${c.id}>`).join(" ")}. Add to one of those, or close one first.`);
  }

  const shown = user.global_name || user.username || "player";
  const overwrites = [
    { id: guild, type: 0, allow: "0", deny: P.VIEW.toString() },
    { id: CFG.staffRole, type: 0, allow: RW, deny: "0" },
    { id: CFG.mutedRole, type: 0, allow: "0", deny: P.SEND.toString() },
    { id: String(it.application_id), type: 1, allow: RW, deny: "0" },
    { id: uid, type: 1, allow: RW, deny: "0" },
  ];
  const ch = await bot("POST", `/guilds/${guild}/channels`, {
    name: `${kind}-${slug(user.username || shown) || "ticket"}`,
    type: 0,
    parent_id: k.category,
    topic: cut(`${k.label} ticket from Discord, opened by ${shown}. Staff and ${shown} answer here or in city. [op-ticket ${uid}]`, 1000),
    permission_overwrites: overwrites,
  });
  if (!ch.ok || !ch.json || !ch.json.id) {
    console.warn("[ticket-panel] could not make a channel:", ch.status, ch.json && ch.json.message);
    return reply(it, ch.json && ch.json.code === 50035
      ? "That ticket list is full right now. Ping a staff member and we'll sort it."
      : "Couldn't open your ticket. Try again in a minute, or ping a staff member.");
  }
  const id = String(ch.json.id);
  // the form, as **Question** ```answer``` (the city reads it back in this shape)
  const form = k.q.filter((q) => a[q.id]).map((q) => `**${q.label}** \`\`\`${cut(a[q.id], 1000)}\`\`\``).join("\n");
  await bot("POST", `/channels/${id}/messages`, {
    content: `<@${uid}> thanks, your ticket is open. Staff answer here. You can also see and answer it in city (F1 > Help & Reports).`,
    allowed_mentions: { users: [uid] },
    embeds: [{ title: k.title, description: cut(form || "(no details)", 4000), color: k.color, footer: { text: "Sorted? Close it with the button below." }, timestamp: new Date().toISOString() }],
    components: [{ type: 1, components: [{ type: 2, style: 4, label: "Close ticket", custom_id: "optk:close" }] }],
  });
  return reply(it, `Your ticket is open: <#${id}>`);
}

async function closeTicket(it) {
  const uid = String(((it.member && it.member.user) || it.user || {}).id || "");
  const g = await bot("GET", `/channels/${it.channel_id}`);
  if (!g.ok || !g.json) return reply(it, "Couldn't read this ticket. Try again in a minute.");
  const c = g.json;
  const m = String(c.topic || "").match(MARK);
  if (!m) return reply(it, "This isn't a ticket channel.");
  const opener = m[1];
  if (uid !== opener && !isStaff(it)) return reply(it, "Only staff or the person who opened it can close it.");
  if (String(c.parent_id) === CFG.closed) return reply(it, "It's already closed.");
  const ow = (c.permission_overwrites || []).filter((o) => !(o.type === 1 && String(o.id) === opener))
    .map((o) => ({ id: String(o.id), type: o.type, allow: String(o.allow), deny: String(o.deny) }));
  const r = await bot("PATCH", `/channels/${c.id}`, { parent_id: CFG.closed, permission_overwrites: ow });
  if (!r.ok) {
    console.warn("[ticket-panel] could not close:", r.status, r.json && r.json.message);
    return reply(it, "Couldn't close it. Try again in a minute.");
  }
  const who = ((it.member && it.member.nick) || ((it.member && it.member.user) || it.user || {}).global_name || ((it.member && it.member.user) || it.user || {}).username || "someone");
  await bot("POST", `/channels/${c.id}/messages`, { content: `*Closed by ${cut(who, 60)}.*`, allowed_mentions: { parse: [] } });
  return reply(it, "Closed. It's in closed tickets now.");
}

/** -> { response, after } : send response right away (Discord wants it within 3 s), then run after() */
function handle(it) {
  if (!it || typeof it !== "object") return { response: say("Something went wrong.") };
  if (it.type === 1) return { response: { type: 1 } };
  if (!status().token) return { response: say("Tickets are being set up. Try again soon.") };
  const id = String((it.data && it.data.custom_id) || "");
  if (it.type === 3) {
    const mNew = id.match(/^optk:new:(\w+)$/);
    if (mNew && KINDS[mNew[1]]) return { response: modalFor(mNew[1]) };
    if (id === "optk:close") return { response: ack, after: () => closeTicket(it) };
  }
  if (it.type === 5) {
    const mForm = id.match(/^optk:form:(\w+)$/);
    if (mForm && KINDS[mForm[1]]) return { response: ack, after: () => openTicket(it, mForm[1]) };
  }
  return { response: say("That button is old. Use the newest ticket panel.") };
}

module.exports = { status, verify, handle, panelPayload, KINDS, ORDER, MARK };
