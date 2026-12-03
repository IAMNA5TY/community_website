/**
 * Discord subscriber-role maintenance.
 *
 * Auto-revoke is OFF by default. Instead we periodically ensure anyone with an
 * active local grant still has the Discord role (re-apply if something stripped it).
 */

const discord = require("./discord");

let lastRun = null;
let lastChatRevoke = null;
let lastReconcile = null;
let running = false;
let chatRevokeInFlight = new Set();
// Require several no-badge sightings across a delay window before any revoke.
const noBadgeRevokePending = new Map(); // discordId -> { count, firstAt, lastAt, kickUsername, kickUserId }

function getChatRevokeConfirmCount() {
  return Math.max(
    3,
    Number(process.env.DISCORD_CHAT_REVOKE_CONFIRM_COUNT || 5) || 5
  );
}

function getChatRevokeConfirmMs() {
  return Math.max(
    10 * 60 * 1000,
    Number(process.env.DISCORD_CHAT_REVOKE_CONFIRM_MS || 45 * 60 * 1000) ||
      45 * 60 * 1000
  );
}

function getRecheckIntervalMs() {
  // Faster sync so RoleLogic false removes get put back quickly.
  return Math.max(
    60 * 1000,
    Number(process.env.DISCORD_SUB_RECHECK_MS || 2 * 60 * 1000) || 2 * 60 * 1000
  );
}

function getBatchSize() {
  return Math.max(
    1,
    Math.min(50, Number(process.env.DISCORD_SUB_RECHECK_BATCH || 20) || 20)
  );
}

/** 2026-12-01: DISCORD_SUB_AUTO_REVOKE = "1" remove the role when the sub is over, "dryrun" only list who would lose it, "0" old behaviour. */
function autoRevokeMode() {
  const v = String(process.env.DISCORD_SUB_AUTO_REVOKE || "dryrun").trim().toLowerCase();
  return v === "1" || v === "true" ? "revoke" : v === "0" || v === "false" ? "off" : "dryrun";
}

/** Everyone in the server who has the Kick Supporter role (needs the bot's Server Members intent). */
async function listRoleHolders() {
  const cfg = discord.getConfig();
  if (!cfg.guildId || !cfg.subRoleId) return { ok: false, error: "guild/role not configured", ids: [] };
  const ids = []; const names = {};
  let after = "0";
  try {
    for (let page = 0; page < 50; page++) {
      // eslint-disable-next-line no-await-in-loop
      const rows = await discord.botFetch(`/guilds/${cfg.guildId}/members?limit=1000&after=${after}`);
      if (!Array.isArray(rows) || !rows.length) break;
      for (const m of rows) {
        if (Array.isArray(m.roles) && m.roles.includes(String(cfg.subRoleId)) && m.user?.id && !m.user.bot) {
          ids.push(String(m.user.id)); names[m.user.id] = m.nick || m.user.global_name || m.user.username;
        }
      }
      after = rows[rows.length - 1].user.id;
      if (rows.length < 1000) break;
    }
    return { ok: true, ids, names };
  } catch (error) {
    return { ok: false, error: error.message || String(error), ids, names };
  }
}

function reconcileEnabled() {
  return String(process.env.DISCORD_ROLE_RECONCILE || "1").trim() !== "0";
}

/**
 * For each active grant, ensure Discord still has the subscriber role.
 * Never removes roles here.
 */
async function runRecheck(kickSubscriberStore, options = {}) {
  if (running) {
    return { ok: false, skipped: true, reason: "already-running", lastRun };
  }
  if (!discord.configured()) {
    return { ok: false, skipped: true, reason: "discord-not-configured", lastRun };
  }

  running = true;
  const startedAt = new Date().toISOString();
  const results = [];
  let restored = 0;
  let okCount = 0;
  let errors = 0;

  try {
    if (!reconcileEnabled()) {
      lastRun = {
        startedAt,
        finishedAt: new Date().toISOString(),
        checked: 0,
        kept: 0,
        restored: 0,
        revoked: 0,
        errors: 0,
        mode: "reconcile-disabled",
        note: "DISCORD_ROLE_RECONCILE=0",
        lastChatRevoke,
        lastReconcile,
      };
      return { ok: true, ...lastRun };
    }

    const mode = autoRevokeMode();
    const active = kickSubscriberStore.listActiveGrants();
    let batch = options.forceAll || mode !== "off" ? active : active.slice(0, getBatchSize());
    // 2026-12-01: also check people who hold the role without an active grant (given by hand, old syncs).
    let holders = { ok: false, ids: [], names: {} };
    if (mode !== "off") {
      holders = await listRoleHolders();
      const seen = new Set(batch.map((g) => String(g.discordId || "")));
      for (const id of holders.ids) {
        if (!seen.has(id)) batch = batch.concat([{ discordId: id, kickUsername: null, kickUserId: null, holderOnly: true }]);
      }
    }
    let revoked = 0;
    const keepList = []; const removeList = [];

    // 2026-12-03: someone this loop removed for "sub over" who turns out to be a current sub (they resubbed, or
    // the check was wrong, like a renamed Kick account) gets the role back here. Staff removals are not touched.
    if (mode === "revoke" && typeof kickSubscriberStore.listGrants === "function") {
      const inBatch = new Set(batch.map((g) => String(g.discordId || "")));
      for (const g of kickSubscriberStore.listGrants(500)) {
        const gid = String(g.discordId || "");
        if (!gid || g.active || inBatch.has(gid) || !String(g.revokeReason || "").startsWith("sub-over:")) continue;
        const gev = kickSubscriberStore.currentSubEvidence(gid);
        if (!gev.ok || gev.reason === "given-by-staff") continue;
        batch = batch.concat([{ discordId: gid, kickUsername: gev.kickUsername || g.kickUsername, kickUserId: gev.kickUserId || g.kickUserId, giveBack: true }]);
        inBatch.add(gid);
        console.log(`[discord-recheck] giving Kick Supporter back to ${gev.kickUsername || gid}: ${gev.reason} (was removed as ${g.revokeReason})`);
      }
    }

    for (const grant of batch) {
      const discordId = String(grant.discordId || "").trim();
      if (!discordId) {
        results.push({ discordId: null, action: "skip", reason: "no-discord-id" });
        continue;
      }
      const ev = typeof kickSubscriberStore.currentSubEvidence === "function"
        ? kickSubscriberStore.currentSubEvidence(discordId) : { ok: true, reason: "no-check" };
      const who = `${holders.names?.[discordId] || discordId}${ev.kickUsername ? " (kick " + ev.kickUsername + ")" : ""}`;
      if (mode !== "off" && !ev.ok) {
        removeList.push(`${who} - ${ev.reason}${ev.expiresAt ? " " + ev.expiresAt.slice(0, 10) : ""}${ev.withBadgeAt ? " badge " + String(ev.withBadgeAt).slice(0, 10) : ""}`);
        if (mode === "revoke") {
          try {
            // eslint-disable-next-line no-await-in-loop
            await discord.removeSubRole(discordId);
            kickSubscriberStore.recordGrant(discordId, {
              kickUsername: ev.kickUsername || grant.kickUsername || null,
              kickUserId: ev.kickUserId || grant.kickUserId || null,
              active: false,
              lastCheckedAt: new Date().toISOString(),
              revokeReason: "sub-over:" + ev.reason,
            });
            revoked += 1;
            results.push({ discordId, kickUsername: ev.kickUsername, action: "revoked", reason: ev.reason });
          } catch (error) {
            errors += 1;
            results.push({ discordId, kickUsername: ev.kickUsername, action: "error", reason: error.message || String(error) });
          }
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, 250));
        } else {
          results.push({ discordId, kickUsername: ev.kickUsername, action: "would-revoke", reason: ev.reason });
        }
        continue;
      }
      if (mode !== "off") keepList.push(`${who} - ${ev.reason}${ev.expiresAt ? " until " + ev.expiresAt.slice(0, 10) : ""}`);
      if (grant.holderOnly) {
        // holds the role, no grant yet, but is a current sub: record it so it's tracked from now on
        kickSubscriberStore.recordGrant(discordId, { kickUsername: ev.kickUsername, kickUserId: ev.kickUserId, active: true, lastCheckedAt: new Date().toISOString(), revokeReason: null });
        okCount += 1;
        results.push({ discordId, kickUsername: ev.kickUsername, action: "ok", reason: ev.reason });
        continue;
      }

      try {
        // eslint-disable-next-line no-await-in-loop
        const ensured = await discord.ensureSubRole(discordId);
        kickSubscriberStore.recordGrant(discordId, {
          kickUsername: grant.kickUsername,
          kickUserId: grant.kickUserId,
          active: true,
          lastCheckedAt: new Date().toISOString(),
          revokeReason: null,
        });
        if (ensured.restored) {
          restored += 1;
          results.push({
            discordId,
            kickUsername: grant.kickUsername,
            action: "restored",
            reason: "missing-on-discord",
          });
          console.log(
            `[discord-recheck] re-applied sub role for ${grant.kickUsername || discordId}`
          );
        } else {
          okCount += 1;
          results.push({
            discordId,
            kickUsername: grant.kickUsername,
            action: "ok",
            reason: "already-had-role",
          });
        }
      } catch (error) {
        errors += 1;
        results.push({
          discordId,
          kickUsername: grant.kickUsername,
          action: "error",
          reason: error.message || String(error),
        });
        console.warn(
          `[discord-recheck] ensure failed for ${grant.kickUsername || discordId}:`,
          error.message || error
        );
      }

      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 200 + Math.floor(Math.random() * 200)));
    }

    if (mode !== "off") {
      console.log(
        `[discord-recheck] SUB ROLE ${mode === "revoke" ? "AUTO-REVOKE" : "DRY RUN"}: keep ${keepList.length}, ` +
        `${mode === "revoke" ? "removed" : "would remove"} ${removeList.length}` +
        `${holders.ok ? ` (role holders seen: ${holders.ids.length})` : ` (could not list role holders: ${holders.error})`}` +
        `\nKEEP:\n  ${keepList.join("\n  ")}\nREMOVE:\n  ${removeList.join("\n  ")}`
      );
    }

    lastReconcile = {
      at: new Date().toISOString(),
      checked: results.length,
      restored,
      revoked,
      mode,
      keep: keepList,
      remove: removeList,
      ok: okCount,
      errors,
    };

    lastRun = {
      startedAt,
      finishedAt: new Date().toISOString(),
      checked: results.length,
      kept: okCount,
      restored,
      revoked,
      errors,
      mode: mode === "off" ? "reconcile-ensure-role" : "auto-revoke-" + mode,
      note:
        "Re-applies Discord sub role when our grant is active but Discord is missing it. Auto-remove stays off.",
      results,
      lastChatRevoke,
      lastReconcile,
    };
    return { ok: true, ...lastRun };
  } finally {
    running = false;
  }
}

async function revokeFromChatEvidence(
  kickSubscriberStore,
  { discordId, kickUsername, kickUserId } = {}
) {
  // Off by default — Kick badge payloads are too flaky and were stripping roles
  // right after claim. Set DISCORD_CHAT_ROLE_REVOKE=1 to enable later.
  if (String(process.env.DISCORD_CHAT_ROLE_REVOKE || "0").trim() !== "1") {
    return { ok: true, skipped: true, reason: "chat-revoke-disabled" };
  }

  const id = String(discordId || "").trim();
  if (!id) return { ok: false, skipped: true, reason: "no-discord-id" };
  if (!discord.configured()) {
    return { ok: false, skipped: true, reason: "discord-not-configured" };
  }
  if (kickSubscriberStore.isChannelOwner(kickUserId, kickUsername)) {
    noBadgeRevokePending.delete(id);
    return { ok: true, skipped: true, reason: "owner" };
  }
  if (chatRevokeInFlight.has(id)) {
    return { ok: false, skipped: true, reason: "in-flight" };
  }

  const grant = kickSubscriberStore.getGrant(id);
  if (!grant?.active) {
    noBadgeRevokePending.delete(id);
    return { ok: true, skipped: true, reason: "already-inactive" };
  }

  // Debounce: badge reads flap (no badge → has badge → no badge). Require many
  // consecutive no-badge hits across a long window before removing.
  const now = Date.now();
  const needCount = getChatRevokeConfirmCount();
  const needMs = getChatRevokeConfirmMs();
  const prev = noBadgeRevokePending.get(id) || {
    count: 0,
    firstAt: now,
    lastAt: 0,
    kickUsername,
    kickUserId,
  };
  // Reset if the window expired without enough confirms.
  if (prev.lastAt && now - prev.firstAt > needMs * 2) {
    prev.count = 0;
    prev.firstAt = now;
  }
  prev.count += 1;
  prev.lastAt = now;
  prev.kickUsername = kickUsername || prev.kickUsername;
  prev.kickUserId = kickUserId || prev.kickUserId;
  noBadgeRevokePending.set(id, prev);

  const waitedMs = now - prev.firstAt;
  if (prev.count < needCount || waitedMs < needMs) {
    console.log(
      `[discord-recheck] no-badge pending for ${kickUsername || id}: ${prev.count}/${needCount} over ${Math.round(waitedMs / 1000)}s (need ${Math.round(needMs / 1000)}s)`
    );
    return {
      ok: true,
      skipped: true,
      reason: "awaiting-confirmations",
      pendingCount: prev.count,
      needCount,
      waitedMs,
      needMs,
    };
  }

  chatRevokeInFlight.add(id);
  try {
    try {
      await discord.removeSubRole(id);
    } catch (error) {
      if (error.status !== 404) {
        kickSubscriberStore.recordGrant(id, {
          kickUsername,
          kickUserId,
          active: true,
          lastCheckedAt: new Date().toISOString(),
          revokeReason: `chat-revoke-failed:${error.message}`,
        });
        return { ok: false, action: "error", reason: error.message };
      }
    }

    kickSubscriberStore.recordGrant(id, {
      kickUsername,
      kickUserId,
      active: false,
      lastCheckedAt: new Date().toISOString(),
      revokeReason: "chat-no-subscriber-badge",
    });
    noBadgeRevokePending.delete(id);

    try {
      await discord.announceSubRoleChange({
        kickName: kickUsername || id,
        action: "revoked",
        reason: "chat-no-badge",
      });
    } catch (error) {
      console.warn("[discord-recheck] chat revoke announcement failed:", error.message);
    }

    lastChatRevoke = {
      at: new Date().toISOString(),
      discordId: id,
      kickUsername: kickUsername || null,
    };

    console.log(
      `[discord-recheck] revoked sub role for ${kickUsername || id} after ${prev.count} no-badge confirms over ${Math.round(waitedMs / 1000)}s`
    );

    return {
      ok: true,
      action: "revoked",
      reason: "chat-no-subscriber-badge",
      discordId: id,
      kickUsername,
    };
  } finally {
    chatRevokeInFlight.delete(id);
  }
}

/** Clear pending no-badge revoke when we see a subscriber badge again. */
function clearChatRevokePending(discordId) {
  const id = String(discordId || "").trim();
  if (id) noBadgeRevokePending.delete(id);
}

function getLastRun() {
  return lastRun
    ? { ...lastRun, lastChatRevoke, lastReconcile }
    : lastChatRevoke || lastReconcile
      ? { lastChatRevoke, lastReconcile }
      : null;
}

function getLastChatRevoke() {
  return lastChatRevoke;
}

function startRecheckLoop(kickSubscriberStore) {
  const base = getRecheckIntervalMs();
  console.log(
    `[discord-recheck] reconciling Discord roles every ~${Math.round(base / 1000)}s (re-apply if grant active but role missing)`
  );

  const tick = () => {
    runRecheck(kickSubscriberStore).catch((error) => {
      console.warn("[discord-recheck] reconcile failed:", error.message);
    });
  };

  // First pass soon after boot so people who already "lost" the role get it back.
  const firstDelay = 15_000 + Math.floor(Math.random() * 15_000);
  setTimeout(() => {
    tick();
    const handle = setInterval(tick, base);
    if (typeof handle.unref === "function") handle.unref();
  }, firstDelay);

  lastRun = {
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    checked: 0,
    kept: 0,
    restored: 0,
    revoked: 0,
    errors: 0,
    mode: "reconcile-ensure-role",
    note:
      "Re-applies Discord sub role when our grant is active but Discord is missing it. Auto-remove stays off.",
  };
}

module.exports = {
  runRecheck,
  revokeFromChatEvidence,
  clearChatRevokePending,
  getLastRun,
  getLastChatRevoke,
  startRecheckLoop,
  getRecheckIntervalMs,
  getBatchSize,
};
