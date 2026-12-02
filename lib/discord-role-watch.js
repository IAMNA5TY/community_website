'use strict';

/**
 * Poll Discord audit logs for subscriber-role add/remove.
 * Needs View Audit Log (no privileged Gateway intent).
 *
 * When RoleLogic (or any other bot/mod) strips Kick Supporter from someone we
 * still consider eligible, we put the role back immediately.
 *
 * Action type 25 = MEMBER_ROLE_UPDATE
 * https://discord.com/developers/docs/resources/audit-log
 */

const fs = require('fs');
const path = require('path');
const discord = require('./discord');
const { getDataDir, ensureDataDir } = require('./data-dir');

const AUDIT_ACTION_MEMBER_ROLE_UPDATE = 25;
const POLL_MS = Math.max(
  5000,
  Number(process.env.DISCORD_ROLE_WATCH_POLL_MS || 8000) || 8000
);
const CURSOR_PATH = () => path.join(getDataDir(), 'discord-role-watch-cursor.json');

let kickSubscriberStore = null;
let started = false;
let timer = null;
let lastAuditId = null;
let lastPollAt = null;
let lastError = null;
let lastEventAt = null;
let lastRestoreAt = null;
let lastRestoreCount = 0;
let pollCount = 0;
let eventsSeen = 0;
let restoresTotal = 0;
let botUserIdCache = '';
let cursorLoaded = false;
let pollInFlight = false;
let recheckQueued = false;
let roleLogicBlockQueued = false;
let lastRoleLogicBlockAt = 0;

function enabled() {
  return String(process.env.DISCORD_ROLE_WATCH || '1').trim() !== '0';
}

function restoreExternalRemovesEnabled() {
  return String(process.env.DISCORD_RESTORE_EXTERNAL_REMOVES || '1').trim() !== '0';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function queueRoleLogicHardBlock(reason = 'rolelogic-remove', actorUserId = null) {
  if (String(process.env.DISCORD_BLOCK_ROLELOGIC || '1').trim() === '0') return;
  if (roleLogicBlockQueued) return;
  if (Date.now() - lastRoleLogicBlockAt < 30_000) return;
  roleLogicBlockQueued = true;
  setTimeout(() => {
    roleLogicBlockQueued = false;
    lastRoleLogicBlockAt = Date.now();

    // Soft demote first is useless while RoleLogic still syncs — remove it.
    const autoKick =
      String(process.env.DISCORD_KICK_ROLELOGIC || '1').trim() !== '0';
    const run = autoKick
      ? discord.removeRoleLogicPermanently({
          reason: `Auto-remove after ${reason}`,
          userId: actorUserId || discord.ROLELOGIC_BOT_USER_ID,
          ban: String(process.env.DISCORD_BAN_ROLELOGIC || '1').trim() !== '0',
        })
      : discord.blockRoleLogicFromManagingSubRole();

    Promise.resolve(run)
      .then((result) => {
        console.log(
          `[discord-role-watch] RoleLogic stop after ${reason}: ${result.message || result.error || result.reason}`
        );
      })
      .catch((error) => {
        console.warn(
          `[discord-role-watch] RoleLogic stop failed:`,
          error.message
        );
      });
  }, 400);
}

function loadCursor() {
  if (cursorLoaded) return;
  cursorLoaded = true;
  try {
    ensureDataDir();
    if (!fs.existsSync(CURSOR_PATH())) return;
    const parsed = JSON.parse(fs.readFileSync(CURSOR_PATH(), 'utf8'));
    if (parsed?.lastAuditId) lastAuditId = String(parsed.lastAuditId);
  } catch {
    /* ignore */
  }
}

function saveCursor(id) {
  if (!id) return;
  lastAuditId = String(id);
  try {
    ensureDataDir();
    fs.writeFileSync(
      CURSOR_PATH(),
      JSON.stringify(
        { lastAuditId, updatedAt: new Date().toISOString() },
        null,
        2
      )
    );
  } catch (error) {
    console.warn('[discord-role-watch] cursor save failed:', error.message);
  }
}

async function fetchAuditBundle(guildId) {
  const params = new URLSearchParams({
    action_type: String(AUDIT_ACTION_MEMBER_ROLE_UPDATE),
    limit: '50'
  });
  const data = await discord.botFetch(`/guilds/${guildId}/audit-logs?${params}`);
  const entries = Array.isArray(data?.audit_log_entries) ? data.audit_log_entries : [];
  const users = new Map(
    (Array.isArray(data?.users) ? data.users : []).map((user) => [
      String(user.id),
      user,
    ])
  );
  return { entries, users };
}

function entryTouchesRole(entry, roleId) {
  const changes = Array.isArray(entry?.changes) ? entry.changes : [];
  for (const change of changes) {
    if (change?.key !== '$add' && change?.key !== '$remove') continue;
    const list = Array.isArray(change.new_value) ? change.new_value : [];
    if (list.some((r) => String(r?.id || '') === String(roleId))) {
      return change.key === '$add' ? 'granted' : 'revoked';
    }
  }
  return null;
}

function kickNameForDiscordUser(discordUserId) {
  const link = kickSubscriberStore?.getLinkForDiscordId?.(discordUserId) || null;
  if (link?.kickUsername) return link.kickUsername;
  return discordUserId;
}

function isRoleLogicActor(entry, usersById = null) {
  const actorId = String(entry?.user_id || '');
  if (!actorId) return false;
  if (
    actorId === String(discord.ROLELOGIC_BOT_USER_ID || '1389130157427785779')
  ) {
    return true;
  }
  const user = usersById?.get?.(actorId);
  const name = String(user?.username || user?.global_name || '');
  return /role\s*logic/i.test(name);
}

function actorLabel(entry, botUserId, usersById = null) {
  const actorId = String(entry?.user_id || '');
  if (!actorId) return 'unknown';
  if (botUserId && actorId === String(botUserId)) return 'na5ty-bot';
  if (isRoleLogicActor(entry, usersById)) return 'RoleLogic';
  return actorId;
}

function resolveKeep(discordUserId) {
  if (typeof kickSubscriberStore?.resolveSubRoleKeepReason === 'function') {
    return kickSubscriberStore.resolveSubRoleKeepReason(discordUserId);
  }
  const grant = kickSubscriberStore?.getGrant?.(discordUserId);
  if (grant?.active) {
    return { keep: true, reason: 'active-grant', grant };
  }
  if (discord.peekRecentBotRoleChange(discordUserId, 'granted')) {
    return { keep: true, reason: 'recent-bot-grant' };
  }
  return { keep: false, reason: 'no-evidence', grant };
}

function queueFullRecheck() {
  if (recheckQueued || !kickSubscriberStore) return;
  recheckQueued = true;
  setTimeout(() => {
    recheckQueued = false;
    try {
      const recheck = require('./discord-sub-role-recheck');
      recheck
        .runRecheck(kickSubscriberStore, { forceAll: true })
        .catch((error) => {
          console.warn('[discord-role-watch] follow-up recheck failed:', error.message);
        });
    } catch (error) {
      console.warn('[discord-role-watch] follow-up recheck unavailable:', error.message);
    }
  }, 1500);
  // unref so this doesn't keep the process alive alone
}

async function restoreSubRole(targetId, keep, actor) {
  const kickName =
    keep.kickUsername ||
    keep.grant?.kickUsername ||
    keep.link?.kickUsername ||
    kickNameForDiscordUser(targetId);

  await discord.ensureSubRole(targetId);
  kickSubscriberStore?.recordGrant?.(targetId, {
    kickUsername: kickName,
    kickUserId: keep.kickUserId || keep.grant?.kickUserId || keep.link?.kickUserId || null,
    active: true,
    lastCheckedAt: new Date().toISOString(),
    revokeReason: null
  });
  restoresTotal += 1;
  lastRestoreAt = new Date().toISOString();
  console.log(
    `[discord-role-watch] Re-applied Kick Supporter for ${kickName} (${targetId}) after ${actor} remove — ${keep.reason}`
  );
}

async function handleEntry(entry, roleId, botUserId, usersById = null) {
  const action = entryTouchesRole(entry, roleId);
  if (!action) return { handled: false, restored: false };

  const targetId = String(entry?.target_id || '');
  if (!targetId) return { handled: false, restored: false };

  const kickName = kickNameForDiscordUser(targetId);
  const link = kickSubscriberStore?.getLinkForDiscordId?.(targetId);
  const actor = actorLabel(entry, botUserId, usersById);
  const actorUserId = String(entry?.user_id || '') || null;
  const announceRemoves =
    String(process.env.DISCORD_ROLE_WATCH_ANNOUNCE_REMOVES || '0').trim() === '1';

  if (action === 'granted') {
    // Skip bot's own grants for announce (button already thanked).
    if (botUserId && String(entry?.user_id || '') === String(botUserId)) {
      return { handled: false, restored: false };
    }
    if (discord.wasRecentBotRoleChange(targetId, 'granted')) {
      return { handled: false, restored: false };
    }
    // Don't thank RoleLogic / other bots — only human/manual adds.
    if (actor === 'RoleLogic' || actor === 'na5ty-bot') {
      return { handled: false, restored: false };
    }
    kickSubscriberStore?.recordGrant?.(targetId, {
      kickUsername: link?.kickUsername || kickName,
      kickUserId: link?.kickUserId || null,
      active: true,
      lastCheckedAt: new Date().toISOString(),
      givenByStaff: true, // 2026-12-01: given by hand = kept 31 days, then the normal sub check
      expiresAt: new Date(Date.now() + 31 * 86400000).toISOString()
    });
    await discord.announceSubRoleChange({
      kickName,
      action,
      reason: 'manual'
    });
    console.log(
      `[discord-role-watch] Manual role granted → announced for ${kickName} (${targetId})`
    );
    return { handled: true, restored: false };
  }

  // REVOKED — put the role back when we still believe they should have it.
  // This is the RoleLogic false-remove path.
  const keep = resolveKeep(targetId);
  const recentGrant = discord.peekRecentBotRoleChange(targetId, 'granted');
  // 2026-12-01: a removal by a PERSON (owner / mod) sticks. Only bot removes (RoleLogic etc.) get reversed.
  const actorUser = usersById?.get?.(actorUserId || '') || null;
  const humanRemove = actor !== 'RoleLogic' && actor !== 'na5ty-bot' && !(actorUser && actorUser.bot);
  if (humanRemove) {
    kickSubscriberStore?.recordGrant?.(targetId, {
      kickUsername: link?.kickUsername || kickName,
      kickUserId: link?.kickUserId || null,
      active: false,
      lastCheckedAt: new Date().toISOString(),
      revokeReason: 'removed-by-staff'
    });
    console.log(`[discord-role-watch] Kick Supporter removed by staff (${actorUserId}) for ${kickName} - left off`);
    return { handled: true, restored: false };
  }
  const shouldKeep =
    restoreExternalRemovesEnabled() &&
    (Boolean(keep?.keep) || Boolean(recentGrant));

  // Our own intentional revoke (unlink / explicit remove) — leave it off.
  // Do this even if they are still Kick-eligible; unlink means drop Discord role.
  if (
    botUserId &&
    String(entry?.user_id || '') === String(botUserId) &&
    discord.peekRecentBotRoleChange(targetId, 'revoked')
  ) {
    return { handled: false, restored: false };
  }

  if (shouldKeep) {
    if (actor === 'RoleLogic') {
      queueRoleLogicHardBlock('rolelogic-strip-eligible', actorUserId);
    }
    try {
      // Small delay so RoleLogic's batch finishes before we put roles back,
      // then kick/ban RoleLogic so the next ~11m cycle can't happen.
      if (actor === 'RoleLogic') {
        await sleep(800);
      }
      await restoreSubRole(
        targetId,
        keep?.keep
          ? keep
          : { keep: true, reason: 'recent-bot-grant', kickUsername: kickName },
        actor
      );
      return { handled: false, restored: true };
    } catch (error) {
      console.warn(
        `[discord-role-watch] re-apply failed for ${targetId}:`,
        error.message || error
      );
      return { handled: false, restored: false };
    }
  }

  if (botUserId && String(entry?.user_id || '') === String(botUserId)) {
    return { handled: false, restored: false };
  }
  if (discord.wasRecentBotRoleChange(targetId, 'revoked')) {
    return { handled: false, restored: false };
  }

  // Never announce RoleLogic batch removes as "you lost sub".
  if (actor === 'RoleLogic') {
    queueRoleLogicHardBlock('rolelogic-strip-no-grant', actorUserId);
    console.log(
      `[discord-role-watch] RoleLogic remove for ${kickName} (${targetId}) — removing RoleLogic from server`
    );
    return { handled: false, restored: false };
  }

  if (announceRemoves) {
    kickSubscriberStore?.recordGrant?.(targetId, {
      kickUsername: link?.kickUsername || kickName,
      kickUserId: link?.kickUserId || null,
      active: false,
      revokeReason: 'manual-discord-remove',
      lastCheckedAt: new Date().toISOString()
    });
    await discord.announceSubRoleChange({
      kickName,
      action: 'revoked',
      reason: 'manual'
    });
    console.log(
      `[discord-role-watch] Manual role removed → announced for ${kickName} (${targetId})`
    );
    return { handled: true, restored: false };
  }

  console.log(
    `[discord-role-watch] Ignoring role remove for ${kickName} (${targetId}) by ${actor} — ${keep?.reason || 'no-evidence'}`
  );
  return { handled: false, restored: false };
}

async function resolveBotUserId() {
  if (botUserIdCache) return botUserIdCache;
  try {
    const me = await discord.botFetch('/users/@me');
    botUserIdCache = String(me?.id || '');
  } catch {
    botUserIdCache = '';
  }
  return botUserIdCache;
}

async function pollOnce() {
  if (pollInFlight) return;
  const cfg = discord.getConfig();
  if (!cfg.guildId || !cfg.subRoleId || !cfg.botToken) {
    lastError = 'Missing DISCORD_GUILD_ID, DISCORD_SUB_ROLE_ID, or DISCORD_BOT_TOKEN';
    return;
  }

  pollInFlight = true;
  loadCursor();
  const botUserId = await resolveBotUserId();
  let restoredThisPoll = 0;

  try {
    const { entries, users } = await fetchAuditBundle(cfg.guildId);
    lastPollAt = new Date().toISOString();
    lastError = null;
    pollCount += 1;

    const sorted = [...entries].sort((a, b) => {
      try {
        const idA = BigInt(String(a.id || '0'));
        const idB = BigInt(String(b.id || '0'));
        return idA < idB ? -1 : idA > idB ? 1 : 0;
      } catch {
        return 0;
      }
    });

    // First boot with no saved cursor: seed to newest only — never replay history
    // (replays were re-posting "role removed" after every deploy).
    if (!lastAuditId) {
      if (sorted.length) {
        saveCursor(String(sorted[sorted.length - 1].id));
        console.log(
          `[discord-role-watch] Seeded audit cursor at ${lastAuditId} (no replay)`
        );
      }
      return;
    }

    let maxId = lastAuditId;

    for (const entry of sorted) {
      const id = String(entry?.id || '');
      if (!id) continue;

      try {
        if (BigInt(id) <= BigInt(lastAuditId)) continue;
      } catch {
        continue;
      }

      try {
        const result = await handleEntry(entry, cfg.subRoleId, botUserId, users);
        if (result?.handled) {
          eventsSeen += 1;
          lastEventAt = new Date().toISOString();
        }
        if (result?.restored) {
          restoredThisPoll += 1;
          lastEventAt = new Date().toISOString();
        }
      } catch (err) {
        console.warn('[discord-role-watch] handle entry failed:', err.message || err);
      }

      if (!maxId || BigInt(id) > BigInt(maxId)) maxId = id;
      await sleep(120);
    }

    if (maxId && String(maxId) !== String(lastAuditId)) {
      saveCursor(maxId);
    }

    lastRestoreCount = restoredThisPoll;
    if (restoredThisPoll > 0) {
      console.log(
        `[discord-role-watch] Restored Kick Supporter on ${restoredThisPoll} user(s) this poll (often RoleLogic false removes)`
      );
      queueFullRecheck();
    }
  } catch (err) {
    lastError = err.message || String(err);
    lastPollAt = new Date().toISOString();
    if (err.status === 403) {
      console.warn(
        '[discord-role-watch] Missing Access (403). Grant the bot View Audit Log, then re-invite if needed.'
      );
    } else {
      console.warn('[discord-role-watch] poll failed:', lastError);
    }
  } finally {
    pollInFlight = false;
  }
}

function getStatus() {
  return {
    enabled: enabled(),
    started,
    pollMs: POLL_MS,
    restoreExternalRemoves: restoreExternalRemovesEnabled(),
    lastPollAt,
    lastEventAt,
    lastRestoreAt,
    lastRestoreCount,
    restoresTotal,
    lastError,
    lastAuditId,
    pollCount,
    eventsSeen,
    needsViewAuditLog: true,
    roleLogicWarning:
      'RoleLogic is still removing Kick Supporter on a timer. Stop it: drag RoleLogic BELOW Kick Supporter in Server Settings → Roles, or disable the Kick rule at rolelogic.faizo.net, or kick RoleLogic. Until then it will keep fighting our restores.'
  };
}

function start(store) {
  if (started) return getStatus();
  kickSubscriberStore = store || null;
  if (!enabled()) {
    console.log('[discord-role-watch] Disabled (DISCORD_ROLE_WATCH=0)');
    return getStatus();
  }
  if (!discord.configured()) {
    console.log('[discord-role-watch] Skipped — Discord not fully configured');
    return getStatus();
  }

  loadCursor();
  started = true;
  const cfg = discord.getConfig();
  console.log(
    `[discord-role-watch] Polling audit logs every ${POLL_MS}ms for role ${cfg.subRoleId} (auto-restore external removes=${restoreExternalRemovesEnabled() ? 'on' : 'off'})`
  );
  pollOnce().catch(() => {});
  timer = setInterval(() => {
    pollOnce().catch(() => {});
  }, POLL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return getStatus();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  started = false;
}

module.exports = {
  start,
  stop,
  getStatus,
  pollOnce
};
