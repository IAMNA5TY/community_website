const express = require("express");
const kickRewardsStore = require("./kick-rewards-store");
const kickApi = require("./kick");
const tokenStore = require("./token-store");
const { subscribeMonitoredStreamerWebhooks } = require("./monitored-webhooks");
const kickPusherMonitor = require("./kick-pusher-monitor");
const dashboardAccess = require("./dashboard-access");
const partnerRegistry = require("./partner-registry");
const { getChatCommandsForStreamer } = require("./kick-chat-commands");
const cityStore = require("./city-store");
const webhookSubscription = require("./webhook-subscription");

function normalizeCitySlug(value) {
  return String(value || "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
}

function attachCityViewerPoints(view, viewerUsername) {
  const viewer = normalizeCitySlug(viewerUsername);

  const decorate = (player) => {
    const slug = normalizeCitySlug(player?.kickUsername);
    if (!slug || !viewer) return player;
    if (slug === viewer) return player;
    if (!partnerRegistry.isApproved(slug)) return player;

    const row = kickRewardsStore.getViewerPointsOnChannel(slug, viewerUsername);
    const hasHistory =
      Number(row.message_count_24h) > 0 ||
      row.source === "balance" ||
      Number(row.points) > 0;
    if (!hasHistory) return player;

    return {
      ...player,
      myPoints: Number(row.points) || 0,
    };
  };

  return {
    ...view,
    viewerKickUsername: viewerUsername || null,
    me: view.me ? decorate(view.me) : view.me,
    liveStreamers: (view.liveStreamers || []).map(decorate),
    players: Array.isArray(view.players) ? view.players.map(decorate) : view.players,
  };
}

function createKickRewardsRouter(config) {
  const router = express.Router();
  const blocked = partnerRegistry.enforceBlockedPartners();
  for (const slug of blocked) {
    try {
      kickRewardsStore.removeMonitoredStreamer(slug);
    } catch {
      // Env-locked slugs stay monitored; Streamers still hides them.
    }
  }

  function optionalApiKey(req, res, next) {
    const path = String(req.path || "");

    // This router is mounted at /api, so it sees /me, /dashboard, etc. too.
    // Only gate kick-rewards surfaces — let everything else fall through to
    // the main app routes (otherwise normal Kick sign-in looks like it failed).
    const isKickRewardsSurface =
      path.startsWith("/rewards") ||
      path.startsWith("/channels") ||
      path.startsWith("/streams") ||
      path.startsWith("/monitored-streamers") ||
      path.startsWith("/monitor") ||
      path.startsWith("/city") ||
      path.startsWith("/channel_cash") ||
      path === "/test-connection";
    if (!isKickRewardsSurface) return next();

    // Public player endpoints (Only Pixels register / points lookup)
    if (
      path.startsWith("/rewards/register") ||
      path.startsWith("/rewards/summary") ||
      path.startsWith("/rewards/game-link") ||
      (path.startsWith("/rewards/city-chat") && req.session?.user) ||
      (path.startsWith("/rewards/my-points") && req.session?.user) ||
      path === "/rewards/words" ||
      path.startsWith("/rewards/overlay/") ||
      path === "/rewards/city-feed" ||
      path === "/rewards/leaderboard-week" ||
      path.startsWith("/rewards/live-partners") ||
      (path.startsWith("/rewards/partner-application") && req.session?.user) ||
      path.startsWith("/rewards/twitch-link") ||
      path === "/rewards/twitch-channels" ||
      path === "/city"
    ) {
      return next();
    }

    const required = String(process.env.KICK_REWARDS_API_KEY || "").trim();
    if (!required) return next();
    const provided = req.get("x-api-key") || req.get("X-API-Key") || "";
    if (provided === required) return next();
    // Dashboard owner / partner staff signed in with Kick can manage partners.
    if (
      req.session?.user &&
      (dashboardAccess.isDashboardOwner(req.session.user) ||
        dashboardAccess.isPartnerStaff(req.session.user))
    ) {
      return next();
    }
    return res.status(401).json({ success: false, error: "Invalid API key" });
  }

  function requireStaffOrApiKey(req, res, next) {
    const required = String(process.env.KICK_REWARDS_API_KEY || "").trim();
    const provided = req.get("x-api-key") || req.get("X-API-Key") || "";
    if (required && provided === required) return next();
    if (req.session?.user && dashboardAccess.isPartnerStaff(req.session.user)) {
      return next();
    }
    return res.status(403).json({ success: false, error: "Partner staff sign-in or API key required" });
  }

  function requireConfiguredApiKey(req, res, next) {
    const required = String(process.env.KICK_REWARDS_API_KEY || "").trim();
    if (!required) {
      return res.status(503).json({ success: false, error: "KICK_REWARDS_API_KEY is not configured" });
    }
    const provided = req.get("x-api-key") || req.get("X-API-Key") || "";
    if (provided === required) return next();
    return res.status(401).json({ success: false, error: "Invalid API key" });
  }

  function requireKickSession(req, res, next) {
    if (req.session?.user?.provider === "kick") return next();
    return res.status(401).json({ success: false, error: "Sign in with Kick first" });
  }

  function sessionProfile(req) {
    const profile = req.session?.user?.profile || {};
    return {
      username: dashboardAccess.getKickUsername(req.session?.user),
      displayName: profile.username || profile.name || "",
      broadcasterId: profile.id ? String(profile.id) : null,
    };
  }

  function parseExtraSlugs(req) {
    return String(req.query.slugs || "")
      .split(",")
      .map((slug) => slug.trim())
      .filter(Boolean);
  }

  function resolveStreamerSlugs(req) {
    return kickRewardsStore.mergeStreamerSlugs(parseExtraSlugs(req));
  }

  // viewers / thumbnail / title / category from either Kick API (developer API or public v2), keeping what we already had
  function streamDetails(channel, prev = {}) {
    const st = channel?.stream || {};
    const thumb = typeof st.thumbnail === "string" ? st.thumbnail : st.thumbnail?.url || st.thumbnail?.src || null;
    return {
      viewers: Number.isFinite(Number(st.viewer_count)) && st.is_live ? Number(st.viewer_count) : prev.viewers ?? null,
      thumbnail: (st.is_live && thumb) || prev.thumbnail || null,
      title: channel?.stream_title || prev.title || null,
      category: channel?.category?.name || prev.category || null,
      startedAt: (st.is_live && st.start_time) || prev.startedAt || null,
      avatar: channel?.profile_picture || prev.avatar || null,
    };
  }

  async function fetchChannelStatuses(slugs) {
    const uniqueSlugs = kickRewardsStore.mergeStreamerSlugs(slugs);
    const statusBySlug = new Map(
      uniqueSlugs.map((slug) => [
        slug,
        {
          username: slug,
          slug,
          display_name: slug,
          streamer_name: slug,
          is_live: false,
        },
      ])
    );

    function applyChannelStatus(channel, apiSlug) {
      const slug = String(apiSlug || channel?.slug || "").toLowerCase();
      if (!slug) return;
      const key = kickRewardsStore.resolveMonitoredSlugKey(slug, uniqueSlugs);
      if (!key || !statusBySlug.has(key)) return;
      const prev = statusBySlug.get(key);
      statusBySlug.set(key, {
        ...prev,
        ...streamDetails(channel, prev),
        username: key,
        slug: key,
        display_name: channel.slug || prev.display_name || key,
        streamer_name: channel.slug || prev.streamer_name || key,
        is_live: Boolean(channel.stream?.is_live) || prev.is_live,
      });
      return key;
    }

    const token = tokenStore.getBroadcasterToken(
      process.env.DEFAULT_BROADCASTER_ID || "1183030"
    );
    const accessToken = token?.accessToken;

    if (accessToken) {
      const ids = [];
      const slugOnly = [];
      const resolvedFromApi = new Set();

      for (const slug of uniqueSlugs) {
        const broadcasterId = kickRewardsStore.getBroadcasterIdForSlug(slug);
        if (broadcasterId) {
          ids.push(Number(broadcasterId));
        } else {
          slugOnly.push(slug);
        }
      }

      for (let i = 0; i < ids.length; i += 50) {
        const channels = await kickApi.getChannelsByBroadcasterIds(
          accessToken,
          ids.slice(i, i + 50)
        );
        for (const channel of channels) {
          const key = applyChannelStatus(channel, channel.slug);
          if (key) resolvedFromApi.add(key);
        }
      }

      for (let i = 0; i < slugOnly.length; i += 50) {
        const channels = await kickApi.getChannelsBySlugs(
          accessToken,
          slugOnly.slice(i, i + 50)
        );
        for (const channel of channels) {
          const key = applyChannelStatus(channel, channel.slug);
          if (key) resolvedFromApi.add(key);
        }
      }

      const needsFallback = uniqueSlugs.filter((slug) => !resolvedFromApi.has(slug));
      await Promise.all(
        needsFallback.map(async (slug) => {
          const channel = await kickApi.getChannelLiveBySlugV2(slug);
          if (!channel) return;
          applyChannelStatus(channel, channel.slug || slug);
        })
      );
    } else {
      await Promise.all(
        uniqueSlugs.map(async (slug) => {
          const channel = await kickApi.getChannelLiveBySlugV2(slug);
          if (!channel) return;
          applyChannelStatus(channel, channel.slug || slug);
        })
      );
    }

    // Public v2 is often more reliable than the developer API for is_live.
    await Promise.all(
      uniqueSlugs.map(async (slug) => {
        const channel = await kickApi.getChannelLiveBySlugV2(slug);
        if (!channel) return;
        const prev = statusBySlug.get(slug);
        if (!prev) return;
        const v2Live = Boolean(channel.stream?.is_live);
        statusBySlug.set(slug, {
          ...prev,
          ...streamDetails(channel, prev),
          is_live: v2Live || prev.is_live,
        });
      })
    );

    return uniqueSlugs.map((slug) => statusBySlug.get(slug));
  }

  router.use(optionalApiKey);

  function canAddTwitch(req, kickUsername) {
    if (partnerRegistry.isBanned(kickUsername)) return false;
    if (partnerRegistry.isApproved(kickUsername)) return true;
    if (kickRewardsStore.getRegistration(kickUsername)) return true;
    if (dashboardAccess.isDashboardOwner(req.session.user)) return true;
    return false;
  }

  router.get("/rewards/partner-application", requireKickSession, (req, res) => {
    const profile = sessionProfile(req);
    const registration = kickRewardsStore.getRegistration(profile.username);
    res.json({
      success: true,
      application: partnerRegistry.getApplication(profile.username),
      twitchUsername: registration?.twitchUsername || null,
      canLinkTwitch: canAddTwitch(req, profile.username),
      isStaff: dashboardAccess.isPartnerStaff(req.session.user),
    });
  });

  router.get("/rewards/twitch-link", requireKickSession, (req, res) => {
    const profile = sessionProfile(req);
    const registration = kickRewardsStore.getRegistration(profile.username);
    const application = partnerRegistry.getApplication(profile.username);
    res.json({
      success: true,
      canLink: canAddTwitch(req, profile.username),
      twitchUsername: registration?.twitchUsername || application?.twitchUsername || null,
      approved: partnerRegistry.isApproved(profile.username),
      registered: Boolean(registration),
    });
  });

  router.post("/rewards/twitch-link", requireKickSession, (req, res) => {
    try {
      const profile = sessionProfile(req);
      if (!canAddTwitch(req, profile.username)) {
        return res.status(403).json({
          success: false,
          error:
            "Add Twitch after your Kick account is already synced or approved. This does not reset Kick or /kickmenu.",
        });
      }
      const entry = kickRewardsStore.linkTwitchUsername(
        profile.username,
        req.body?.twitchUsername || req.body?.username
      );
      const application = partnerRegistry.setTwitchUsername(
        profile.username,
        entry.twitchUsername
      );
      res.json({
        success: true,
        twitchUsername: entry.twitchUsername,
        kickUsername: entry.kickUsername,
        gameLicense: entry.gameLicense || null,
        application,
        message: `Twitch @${entry.twitchUsername} saved. Kick sync and /kickmenu stay the same.`,
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.get("/rewards/twitch-channels", (_req, res) => {
    const house = String(process.env.TWITCH_CHAT_CHANNEL || "iamna5ty")
      .trim()
      .toLowerCase()
      .replace(/^#/, "") || "iamna5ty";
    const linked = kickRewardsStore.listTwitchLinks().filter(
      (row) =>
        partnerRegistry.isApproved(row.kickUsername) ||
        row.twitchUsername === house ||
        row.kickUsername === "na5ty"
    );
    const channels = [];
    const seen = new Set();
    const add = (row) => {
      const login = String(row.twitchUsername || row.login || "")
        .trim()
        .toLowerCase()
        .replace(/^#/, "");
      if (!login || seen.has(login)) return;
      seen.add(login);
      channels.push({
        login,
        displayName: row.displayName || login,
        kickUsername: row.kickUsername || null,
        isHouse: login === house,
      });
    };
    add({
      twitchUsername: house,
      displayName: "IAMNA5TY",
      kickUsername: "na5ty",
    });
    for (const row of linked) add(row);
    res.json({ success: true, channels });
  });

  let livePartnersCache = { at: 0, payload: null };

  // Shared by GET /rewards/live-partners and the watch-time ticker (one Kick lookup per 45 s at most).
  async function getLivePartnersPayload(forceRefresh = false) {
      const now = Date.now();
      if (
        !forceRefresh &&
        livePartnersCache.payload &&
        now - livePartnersCache.at < 45000
      ) {
        return livePartnersCache.payload;
      }

      const removed = kickRewardsStore.getRemovedPartnerSet();
      const approved = partnerRegistry
        .listApplications()
        .filter((row) => partnerRegistry.isApproved(row.kickUsername))
        .filter((row) => !removed.has(kickRewardsStore.normalizeStreamer(row.kickUsername)));
      const slugs = approved.map((row) => row.kickUsername);
      const statuses = await fetchChannelStatuses(slugs);
      const bySlug = new Map(
        statuses.map((row) => [
          kickRewardsStore.normalizeStreamer(row.slug || row.username),
          row,
        ])
      );

      const inCity = new Set((cityStore.getInCityStreamerSlugs().slugs || []).map((x) => kickRewardsStore.normalizeStreamer(x)));
      const partners = approved
        .map((row) => {
          const slug = row.kickUsername;
          const status = bySlug.get(slug) || {};
          const isLive = Boolean(status.is_live);
          const broadcasterId =
            row.broadcasterId ||
            kickRewardsStore.getBroadcasterIdForSlug(slug) ||
            null;
          return {
            slug,
            displayName: row.displayName || slug,
            broadcasterId,
            isLive,
            viewers: isLive ? status.viewers ?? null : null,
            thumbnail: isLive ? status.thumbnail || null : null,
            title: isLive ? status.title || null : null,
            category: isLive ? status.category || null : null,
            startedAt: isLive ? status.startedAt || null : null,
            avatar: status.avatar || null,
            inCity: inCity.has(kickRewardsStore.normalizeStreamer(slug)),
            streamUrl: `https://kick.com/${slug}`,
            chatUrl: `https://kick.com/${slug}/chatroom`,
          };
        })
        .sort(
          (a, b) =>
            Number(b.isLive) - Number(a.isLive) ||
            Number(b.isLive && b.inCity) - Number(a.isLive && a.inCity) ||
            (Number(b.viewers) || 0) - (Number(a.viewers) || 0) ||
            a.displayName.localeCompare(b.displayName, undefined, {
              sensitivity: "base",
            })
        );

      const payload = {
        success: true,
        partners,
        liveCount: partners.filter((p) => p.isLive).length,
        total: partners.length,
        updatedAt: new Date().toISOString(),
      };
      livePartnersCache = { at: now, payload };
      return payload;
  }

  router.get("/rewards/live-partners", async (req, res) => {
    try {
      const forceRefresh =
        req.query.refresh === "1" ||
        req.query.refresh === "true" ||
        Boolean(req.query.t);
      res.json(await getLivePartnersPayload(forceRefresh));
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // ---------------------------------------------------------------- watch time (lib/watch-time.js)
  // Once a minute: tells watch-time which partner channels are live and credits a minute to whoever has
  // one open on na5ty.com. Chat minutes are added per message (the gap since their last one, 5 min max).
  const watchTime = require("./watch-time");
  let watchTickBusy = false;
  const watchTimer = setInterval(async () => {
    if (watchTickBusy) return;
    watchTickBusy = true;
    try {
      const payload = await getLivePartnersPayload(false);
      const live = (payload?.partners || []).filter((p) => p.isLive).map((p) => p.slug);
      watchTime.tick(live);
    } catch (error) {
      console.warn(`[watch-time] tick failed: ${error.message}`);
    } finally {
      watchTickBusy = false;
    }
  }, 60 * 1000);
  if (typeof watchTimer.unref === "function") watchTimer.unref();

  // The na5ty.com player sends this every minute while a stream is open and the tab is visible.
  const beatAt = new Map();
  router.post("/watch/heartbeat", requireKickSession, (req, res) => {
    const viewer = sessionProfile(req).username;
    const channel = String(req.body?.channel || "").trim().toLowerCase();
    const last = beatAt.get(viewer) || 0;
    if (Date.now() - last < 20000) return res.json({ success: true, counted: false, reason: "too soon" });
    const live = (livePartnersCache.payload?.partners || []).find((p) => p.slug === channel);
    if (!live) return res.status(400).json({ success: false, error: "Not a partner channel" });
    beatAt.set(viewer, Date.now());
    const counted = live.isLive ? watchTime.noteSiteBeat(channel, viewer) : false;
    res.json({ success: true, counted, live: Boolean(live.isLive) });
  });

  router.get("/watch/me", requireKickSession, (req, res) => {
    res.json({ success: true, ...watchTime.forViewer(sessionProfile(req).username) });
  });

  router.get("/watch/top", (req, res) => {
    const period = req.query.period === "all" ? "all" : "today"; // week / month = today (only today + all-time are kept)
    res.json({ success: true, channel: req.query.channel || null, period, top: watchTime.top(req.query.channel || "", period, req.query.limit) });
  });

  // The city (op_rewards) reads running totals and pays on the difference (API key).
  router.get("/city/watch-totals", requireConfiguredApiKey, (req, res) => {
    res.json({ success: true, chatActiveMinutes: watchTime.CHAT_ACTIVE_MIN, ...watchTime.totals({ channel: req.query.channel || "", since: req.query.since || "" }) });
  });

  async function resolvePartnerBroadcasterId(slug, accessToken) {
    const key = kickRewardsStore.normalizeStreamer(slug);
    const app = partnerRegistry.getApplication(key);
    let broadcasterId =
      app?.broadcasterId || kickRewardsStore.getBroadcasterIdForSlug(key) || null;
    if (broadcasterId) return String(broadcasterId);

    if (accessToken) {
      const channels = await kickApi.getChannelsBySlugs(accessToken, [key]);
      const channel = channels?.[0];
      broadcasterId =
        channel?.broadcaster_user_id ||
        channel?.broadcaster_id ||
        channel?.user_id ||
        null;
      if (broadcasterId) {
        kickRewardsStore.upsertMonitoredStreamer(key, broadcasterId, {
          chatPriority: true,
        });
        return String(broadcasterId);
      }
    }
    return null;
  }

  router.get("/rewards/live-partners/:slug/chat", async (req, res) => {
    if (!req.session?.user) {
      return res.status(401).json({ success: false, error: "Sign in first" });
    }
    try {
      const slug = kickRewardsStore.normalizeStreamer(req.params.slug);
      if (!slug || !partnerRegistry.isApproved(slug)) {
        return res.status(404).json({ success: false, error: "Partner not found" });
      }

      // Keep Pusher feeding this channel while someone is watching.
      kickRewardsStore.markStreamerLiveChat?.(slug, true);
      kickRewardsStore.upsertMonitoredStreamer(slug, null, { chatPriority: true });
      kickPusherMonitor.queueSlug(slug, { front: true });

      const canSend = req.session.user.provider === "kick";
      const username = req.session.user.profile?.username || null;
      const messages = kickRewardsStore.getRecentMessages(slug, {
        hours: 6,
        limit: 20,
      });
      const pointsRow =
        canSend && username
          ? kickRewardsStore.getViewerPointsOnChannel(slug, username, { hours: 24 })
          : null;
      res.json({
        success: true,
        slug,
        canSend,
        provider: req.session.user.provider || "kick",
        username,
        messages: messages.slice().reverse(),
        chat_commands: getChatCommandsForStreamer(slug, { chatter: username }),
        points: pointsRow
          ? {
              value: pointsRow.points,
              earned: pointsRow.earned,
              spent: pointsRow.spent,
              source: pointsRow.source || "computed",
              syncedAt: pointsRow.syncedAt || null,
              hours: pointsRow.hours,
              label:
                pointsRow.source === "balance" || pointsRow.source === "sync"
                  ? "Kick Points"
                  : "Kick Points (est.)",
            }
          : null,
      });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  router.post("/rewards/live-partners/:slug/chat", async (req, res) => {
    if (!req.session?.user) {
      return res.status(401).json({ success: false, error: "Sign in first" });
    }
    if (req.session.user.provider !== "kick") {
      return res.status(403).json({
        success: false,
        error: "Sign in with Kick on na5ty.com to send chat",
      });
    }

    try {
      const slug = kickRewardsStore.normalizeStreamer(req.params.slug);
      if (!slug || !partnerRegistry.isApproved(slug)) {
        return res.status(404).json({ success: false, error: "Partner not found" });
      }

      const content = String(req.body?.content || req.body?.message || "").trim();
      if (!content) {
        return res.status(400).json({ success: false, error: "Message required" });
      }
      if (content.length > 500) {
        return res.status(400).json({ success: false, error: "Message too long" });
      }

      const accessToken = await kickApi.ensureAccessToken(req, config.kick);
      const broadcasterId = await resolvePartnerBroadcasterId(slug, accessToken);
      if (!broadcasterId) {
        return res.status(400).json({
          success: false,
          error: "Could not resolve this streamer's Kick channel id",
        });
      }

      await kickApi.sendChatMessage(accessToken, {
        broadcasterUserId: Number(broadcasterId),
        content,
        type: "user",
      });

      const username = req.session.user.profile?.username || "you";
      const createdAt = new Date().toISOString();
      // Kick often does not echo API-sent lines back on Pusher, so City
      // chat would never show your own message. Record here; Pusher
      // attaches a message id if the same line arrives within 5s.
      kickRewardsStore.recordChatMessage({
        streamer: slug,
        username,
        content,
        createdAt,
      });

      res.json({
        success: true,
        message: {
          username,
          content,
          createdAt,
        },
      });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  router.get("/rewards/partner-applications", requireStaffOrApiKey, (_req, res) => {
    res.json({ success: true, applications: partnerRegistry.listApplications() });
  });

  router.get("/rewards/partner-statuses", requireConfiguredApiKey, (_req, res) => {
    res.json({ success: true, applications: partnerRegistry.listApplications() });
  });

  router.get("/rewards/partner-status/:slug", requireConfiguredApiKey, (req, res) => {
    const application = partnerRegistry.getApplication(req.params.slug);
    const registration = kickRewardsStore.getRegistration(req.params.slug);
    res.json({
      success: true,
      status: application?.status || "none",
      application,
      twitchUsername: registration?.twitchUsername || application?.twitchUsername || null,
    });
  });

  router.post(
    "/rewards/partner-applications/:slug/:action",
    requireStaffOrApiKey,
    async (req, res) => {
      try {
        const slug = partnerRegistry.normalizeUsername(req.params.slug);
        const action = String(req.params.action || "").toLowerCase();
        if (!["approve", "ban", "unban", "seed", "apply"].includes(action)) {
          return res.status(400).json({ success: false, error: "Invalid moderation action" });
        }

        let broadcasterId =
          req.body?.broadcasterId ||
          req.body?.broadcaster_user_id ||
          partnerRegistry.getApplication(slug)?.broadcasterId ||
          null;

        // Staff/API can recreate a wiped pending application without approving.
        if (action === "seed" || action === "apply") {
          const application = partnerRegistry.apply({
            kickUsername: slug,
            displayName: req.body?.displayName || slug,
            broadcasterId,
          });
          // apply() never demotes approved/banned — force pending only when seeding a restore.
          if (application.status !== "pending" && req.body?.forcePending === true) {
            partnerRegistry.moderate(slug, "pending", {
              staffUsername:
                dashboardAccess.getKickUsername(req.session?.user) || "fivem-api",
              reason: req.body?.reason || "restored pending application",
              broadcasterId,
            });
          }
          return res.json({
            success: true,
            application: partnerRegistry.getApplication(slug),
            applications: partnerRegistry.listApplications(),
          });
        }

        if (partnerRegistry.isBlocked(slug) && action === "approve") {
          return res.status(400).json({
            success: false,
            error: `@${slug} is blocked and cannot be approved`,
          });
        }

        if (action === "approve" && !broadcasterId) {
          const token = tokenStore.getBroadcasterToken(
            process.env.DEFAULT_BROADCASTER_ID || "1183030"
          );
          if (token?.accessToken) {
            const channels = await kickApi.getChannelsBySlugs(token.accessToken, [slug]);
            if (channels[0]?.broadcaster_user_id) {
              broadcasterId = String(channels[0].broadcaster_user_id);
            }
          }
        }

        // Staff/API can approve a slug that never applied (e.g. after a data-volume restore).
        if (!partnerRegistry.getApplication(slug) && action === "approve") {
          partnerRegistry.apply({
            kickUsername: slug,
            displayName: req.body?.displayName || slug,
            broadcasterId,
          });
        }

        const nextStatus =
          action === "approve" ? "approved" : action === "ban" ? "banned" : "pending";
        const staffUsername =
          dashboardAccess.getKickUsername(req.session?.user) || "fivem-api";
        const application = partnerRegistry.moderate(slug, nextStatus, {
          staffUsername,
          reason: req.body?.reason,
          broadcasterId,
        });

        if (nextStatus === "banned") {
          try {
            kickRewardsStore.removeMonitoredStreamer(slug);
          } catch {
            // Ignore missing / env-locked monitor rows.
          }
        }

        if (nextStatus === "approved") {
          const entry = kickRewardsStore.upsertMonitoredStreamer(slug, broadcasterId, {
            chatPriority: true,
            ...(req.body?.chatroomId || req.body?.chatroom_id
              ? { chatroomId: String(req.body.chatroomId || req.body.chatroom_id) }
              : {}),
            ...(req.body?.channelId || req.body?.channel_id
              ? { channelId: String(req.body.channelId || req.body.channel_id) }
              : {}),
          });
          if (entry.broadcasterId) {
            subscribeMonitoredStreamerWebhooks(entry.broadcasterId, config).catch((error) => {
              console.warn("[kick-rewards] partner webhook subscribe failed:", error.message);
            });
          }
          if (typeof kickPusherMonitor.forceReconnect === "function") {
            kickPusherMonitor.forceReconnect(slug);
          } else {
            kickPusherMonitor.refreshTargets();
          }
        } else {
          kickPusherMonitor.refreshTargets();
        }

        res.json({
          success: true,
          application,
          applications: partnerRegistry.listApplications(),
        });
      } catch (error) {
        res.status(400).json({ success: false, error: error.message });
      }
    }
  );

  router.get("/test-connection", (_req, res) => {
    res.json({
      success: true,
      api_version: "na5ty.com-kick-rewards-1",
      stats: kickRewardsStore.getStats(),
      monitored: kickRewardsStore.listMonitoredChannels(),
    });
  });

  router.get("/monitored-streamers", (_req, res) => {
    res.json({
      success: true,
      streamers: kickRewardsStore.listMonitoredChannels(),
    });
  });

  // Alias for Only Pixels UI — always resolve missing Kick broadcaster IDs so new adds show fully.
  router.get("/rewards/partners", requireStaffOrApiKey, async (_req, res) => {
    try {
      await resolvePendingPartnerIds();
      res.json({
        success: true,
        streamers: kickRewardsStore.listMonitoredChannels(),
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error.message,
        streamers: kickRewardsStore.listMonitoredChannels(),
      });
    }
  });

  async function resolvePendingPartnerIds() {
    const pending = kickRewardsStore
      .listMonitoredChannels()
      .filter((row) => row.slug && !row.broadcasterId)
      .map((row) => row.slug);
    if (!pending.length) return;

    const token = tokenStore.getBroadcasterToken(
      process.env.DEFAULT_BROADCASTER_ID || "1183030"
    );
    if (!token?.accessToken) return;

    for (let i = 0; i < pending.length; i += 50) {
      const batch = pending.slice(i, i + 50);
      try {
        const channels = await kickApi.getChannelsBySlugs(token.accessToken, batch);
        for (const channel of channels || []) {
          const slug = String(channel.slug || "").toLowerCase();
          const broadcasterId = channel.broadcaster_user_id
            ? String(channel.broadcaster_user_id)
            : null;
          if (slug && broadcasterId) {
            kickRewardsStore.upsertMonitoredStreamer(slug, broadcasterId);
            subscribeMonitoredStreamerWebhooks(broadcasterId, config).catch((error) => {
              console.warn("[kick-rewards] partner webhook subscribe failed:", error.message);
            });
          }
        }
      } catch (error) {
        console.warn("[kick-rewards] resolve partner ids failed:", error.message);
      }
    }
    kickPusherMonitor.refreshTargets();
  }

  router.post("/monitored-streamers", async (req, res) => {
    try {
      const slug = req.body.slug || req.body.username;
      let broadcasterId =
        req.body.broadcasterId || req.body.broadcaster_user_id || null;

      if (!broadcasterId) {
        const token = tokenStore.getBroadcasterToken(
          process.env.DEFAULT_BROADCASTER_ID || "1183030"
        );
        if (token?.accessToken && slug) {
          const channels = await kickApi.getChannelsBySlugs(token.accessToken, [slug]);
          if (channels[0]?.broadcaster_user_id) {
            broadcasterId = String(channels[0].broadcaster_user_id);
          }
        }
      }

      const entry = kickRewardsStore.upsertMonitoredStreamer(slug, broadcasterId, {
        chatPriority: true,
      });
      if (entry.broadcasterId) {
        subscribeMonitoredStreamerWebhooks(entry.broadcasterId, config).catch((error) => {
          console.warn("[kick-rewards] partner webhook subscribe failed:", error.message);
        });
      }
      kickPusherMonitor.refreshTargets();
      res.json({
        success: true,
        streamer: entry,
        streamers: kickRewardsStore.listMonitoredChannels(),
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.post("/rewards/partners", requireStaffOrApiKey, async (req, res) => {
    try {
      const rawSlug = req.body.slug || req.body.username;
      const slug = String(rawSlug || "")
        .trim()
        .replace(/^@/, "")
        .toLowerCase();
      if (!slug || slug.length < 3) {
        return res.status(400).json({ success: false, error: "Enter a Kick username (3+ characters)" });
      }

      let broadcasterId =
        req.body.broadcasterId || req.body.broadcaster_user_id || null;

      if (!broadcasterId) {
        const token = tokenStore.getBroadcasterToken(
          process.env.DEFAULT_BROADCASTER_ID || "1183030"
        );
        if (token?.accessToken) {
          const channels = await kickApi.getChannelsBySlugs(token.accessToken, [slug]);
          if (channels[0]?.broadcaster_user_id) {
            broadcasterId = String(channels[0].broadcaster_user_id);
          }
        }
      }

      const entry = kickRewardsStore.upsertMonitoredStreamer(slug, broadcasterId, {
        chatPriority: true,
      });
      if (entry.broadcasterId) {
        subscribeMonitoredStreamerWebhooks(entry.broadcasterId, config).catch((error) => {
          console.warn("[kick-rewards] partner webhook subscribe failed:", error.message);
        });
      }
      kickPusherMonitor.refreshTargets();
      if (typeof kickPusherMonitor.forceReconnect === "function") {
        kickPusherMonitor.forceReconnect(entry.slug);
      }

      let streamers = kickRewardsStore.listMonitoredChannels();
      if (!streamers.some((row) => row.slug === entry.slug)) {
        streamers = [
          {
            slug: entry.slug,
            broadcasterId: entry.broadcasterId || null,
            inStore: true,
            locked: false,
          },
          ...streamers,
        ];
      }

      res.json({
        success: true,
        streamer: entry,
        streamers,
        message: broadcasterId
          ? `Added @${entry.slug} — connecting chat monitor…`
          : `Added @${entry.slug} (Kick id pending — hit Refresh)`,
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.post("/rewards/partners/:slug/reconnect-chat", requireStaffOrApiKey, async (req, res) => {
    try {
      const slug = String(req.params.slug || "")
        .trim()
        .replace(/^@/, "")
        .toLowerCase();
      if (!slug) {
        return res.status(400).json({ success: false, error: "Slug required" });
      }

      const chatroomId =
        req.body?.chatroomId ||
        req.body?.chatroom_id ||
        req.query?.chatroomId ||
        req.query?.chatroom_id ||
        null;
      const channelId =
        req.body?.channelId ||
        req.body?.channel_id ||
        req.query?.channelId ||
        req.query?.channel_id ||
        null;

      kickRewardsStore.upsertMonitoredStreamer(slug, null, {
        chatPriority: true,
        ...(chatroomId ? { chatroomId: String(chatroomId) } : {}),
        ...(channelId ? { channelId: String(channelId) } : {}),
      });
      const broadcasterId = kickRewardsStore.getBroadcasterIdForSlug(slug);
      if (broadcasterId) {
        await subscribeMonitoredStreamerWebhooks(broadcasterId, config);
      }
      if (typeof kickPusherMonitor.forceReconnect === "function") {
        kickPusherMonitor.forceReconnect(slug);
      } else {
        kickPusherMonitor.refreshTargets();
      }

      // Give the lookup a moment, then report status.
      await new Promise((resolve) => setTimeout(resolve, chatroomId ? 2000 : 3000));
      const status = kickPusherMonitor.getStatus();
      const row = (status.streamers || []).find((item) => item.slug === slug);
      res.json({
        success: true,
        slug,
        broadcasterId: broadcasterId || null,
        chatroomId: chatroomId ? String(chatroomId) : null,
        pusher: row || null,
        streamers: kickRewardsStore.listMonitoredChannels(),
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.delete("/monitored-streamers/:slug", requireStaffOrApiKey, (req, res) => {
    try {
      const result = kickRewardsStore.removeMonitoredStreamer(req.params.slug);
      kickPusherMonitor.refreshTargets();
      res.json({
        success: true,
        ...result,
        streamers: kickRewardsStore.listMonitoredChannels(),
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.delete("/rewards/partners/:slug", requireStaffOrApiKey, (req, res) => {
    try {
      const result = kickRewardsStore.removeMonitoredStreamer(req.params.slug);
      kickPusherMonitor.refreshTargets();
      res.json({
        success: true,
        ...result,
        streamers: kickRewardsStore.listMonitoredChannels(),
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.post("/monitored-streamers/bulk", async (req, res) => {
    try {
      const list = Array.isArray(req.body.streamers)
        ? req.body.streamers
        : String(req.body.slugs || "")
            .split(",")
            .map((slug) => slug.trim())
            .filter(Boolean);

      const added = [];
      for (const slug of list) {
        added.push(kickRewardsStore.upsertMonitoredStreamer(slug));
      }

      kickPusherMonitor.refreshTargets();
      res.json({ success: true, count: added.length, streamers: added });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.post("/monitored-streamers/sync", async (req, res) => {
    try {
      const list = Array.isArray(req.body.streamers)
        ? req.body.streamers
        : String(req.body.slugs || "")
            .split(",")
            .map((slug) => slug.trim())
            .filter(Boolean);

      const broadcasterIdsBySlug = {};
      const token = tokenStore.getBroadcasterToken(
        process.env.DEFAULT_BROADCASTER_ID || "1183030"
      );
      if (token?.accessToken) {
        for (let i = 0; i < list.length; i += 50) {
          const channels = await kickApi.getChannelsBySlugs(
            token.accessToken,
            list.slice(i, i + 50)
          );
          for (const channel of channels) {
            const slug = String(channel.slug || "").toLowerCase();
            const broadcasterId = channel.broadcaster_user_id
              ? String(channel.broadcaster_user_id)
              : null;
            if (slug && broadcasterId) {
              broadcasterIdsBySlug[slug] = broadcasterId;
            }
          }
        }
      }

      const streamers = kickRewardsStore.mergeMonitoredStreamers(
        list,
        broadcasterIdsBySlug
      );
      for (const row of streamers) {
        if (row.broadcasterId) {
          subscribeMonitoredStreamerWebhooks(row.broadcasterId, config).catch((error) => {
            console.warn("[kick-rewards] partner webhook subscribe failed:", error.message);
          });
        }
      }
      kickPusherMonitor.refreshTargets();
      res.json({ success: true, count: streamers.length, streamers });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.get("/monitor/status", (_req, res) => {
    res.json({
      success: true,
      stats: kickRewardsStore.getStats(),
      pusher: kickPusherMonitor.getStatus(),
      monitored: kickRewardsStore.listMonitoredChannels(),
    });
  });

  router.get("/monitor/chat-debug/:streamer", (req, res) => {
    const hours = Math.max(1, parseInt(req.query.hours, 10) || 24);
    const slug = String(req.params.streamer || "").trim();
    if (!slug) {
      return res.status(400).json({ success: false, error: "Streamer slug required" });
    }
    const pusherStatus = kickPusherMonitor.getStatus();
    const slugLower = slug.toLowerCase();
    const streamMonitor = (pusherStatus.streamers || []).find(
      (row) => row.slug === slugLower
    );
    res.json({
      success: true,
      ...kickRewardsStore.getChatDebug(slug, { hours }),
      pusher_connected: Boolean(streamMonitor?.connected),
      pusher_chatroom_id: streamMonitor?.chatroomId || null,
      pusher_messages_recorded: streamMonitor?.messagesRecorded || 0,
      pusher_last_message_at: streamMonitor?.lastMessageAt || null,
      pusher_last_error: streamMonitor?.lastError || null,
      pusher_recent_log: streamMonitor?.recentDebugLog || [],
      debug_slugs: String(process.env.KICK_CHAT_DEBUG_SLUGS || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    });
  });

  router.get("/channels", async (req, res) => {
    const channels = await fetchChannelStatuses(resolveStreamerSlugs(req));
    res.json({ success: true, channels, streamers: channels });
  });

  router.get("/streams/live", async (req, res) => {
    const channels = await fetchChannelStatuses(resolveStreamerSlugs(req));
    const streams = channels.filter((channel) => channel.is_live);
    // Live partners need Pusher chat for keywords — promote without waiting for manual Enable chat.
    for (const stream of streams) {
      const slug = kickRewardsStore.normalizeStreamer(
        stream.slug || stream.username || stream.streamer_name
      );
      if (!slug || !kickRewardsStore.isMonitoredStreamer(slug)) continue;
      kickRewardsStore.markStreamerLiveChat?.(slug, true);
      kickRewardsStore.upsertMonitoredStreamer(slug, stream.broadcaster_user_id || null, {
        chatPriority: true,
      });
      kickPusherMonitor.queueSlug(slug, { front: true });
    }
    res.json({ success: true, streams });
  });

  router.get("/channels/:streamer/chatters", (req, res) => {
    const hours = Math.max(0, parseInt(req.query.hours, 10) || 24);
    const limit = Math.max(1, parseInt(req.query.limit, 10) || 200);
    res.json(kickRewardsStore.getChatters(req.params.streamer, { hours, limit }));
  });

  function chatDebugForSlug(slug, row) {
    const key = normalizeCitySlug(slug);
    const owner = normalizeCitySlug(
      process.env.KICK_OWNER_SLUG || process.env.DEFAULT_BROADCASTER_SLUG || "na5ty"
    );
    const ownerId = String(process.env.DEFAULT_BROADCASTER_ID || "1183030");
    const broadcasterId = kickRewardsStore.getBroadcasterIdForSlug(key);
    let webhook = "no chat.message.sent subscription";
    if (key && key === owner) {
      const events = webhookSubscription.getCachedEvents(ownerId);
      webhook = events.includes("chat.message.sent")
        ? `owner webhook ${ownerId} includes chat.message.sent`
        : `owner webhook ${ownerId} has no chat.message.sent in the saved subscription list`;
    } else if (!broadcasterId) {
      webhook = "no broadcaster id stored, so chat webhook was never subscribed";
    } else {
      const events = webhookSubscription.getCachedEvents(String(broadcasterId));
      webhook = events.includes("chat.message.sent")
        ? `chat.message.sent subscribed for broadcaster ${broadcasterId}`
        : `broadcaster ${broadcasterId} has no chat.message.sent subscription`;
    }
    const socket = !row
      ? "not on the site watch list"
      : row.connected
        ? "pusher socket open"
        : `pusher ${row.lastError || "not connected"}`;
    return `${socket}. ${webhook}.`;
  }

  function chatLinkForSlug(slug) {
    const key = normalizeCitySlug(slug);
    const status = kickPusherMonitor.getStatus();
    const row = (status.streamers || []).find((item) => item.slug === key);
    return {
      chat_connected: Boolean(row?.connected),
      chat_monitored: Boolean(row),
      chat_error: row?.lastError || null,
      chat_last_message_at: row?.lastMessageAt || null,
      chat_debug: chatDebugForSlug(key, row),
    };
  }

  router.get("/channels/:streamer/kick_chat_controls", (req, res) => {
    const init = req.query.init === "1" || req.query.init === "true";
    const afterId = parseInt(req.query.after_id, 10) || 0;
    const limit = parseInt(req.query.limit, 10) || 20;
    res.json({
      ...kickRewardsStore.getControlEvents(req.params.streamer, { afterId, limit, init }),
      ...chatLinkForSlug(req.params.streamer),
    });
  });

  // FiveM Kick hub chat panel: recent lines for one channel (the city polls only channels a player has open)
  router.get("/channels/:streamer/city_chat", requireConfiguredApiKey, (req, res) => {
    const after = parseInt(req.query.after, 10) || 0;
    const limit = parseInt(req.query.limit, 10) || 30;
    res.json({ success: true, ...require("./city-chat-feed").since(req.params.streamer, after, limit) });
  });

  // ---------------------------------------------------------------------------
  // Chat from the city: a player linked with their na5ty.com code can post in a
  // partner's Kick chat from the FiveM Kick hub, as themselves (their own Kick login,
  // which the site already keeps for everyone who signs in with Kick).
  // ---------------------------------------------------------------------------
  const cityChatLast = new Map();   // kickUsername -> last send (ms)

  function cityChatState(entry) {
    if (!entry) return { linked: false, enabled: false, kickUsername: null };
    const tokenOk = Boolean(entry.kickUserId && tokenStore.getBroadcasterToken(entry.kickUserId)?.refreshToken);
    return { linked: true, enabled: Boolean(entry.cityChat) && tokenOk, kickUsername: entry.kickUsername, needsSignIn: Boolean(entry.cityChat) && !tokenOk };
  }

  // na5ty.com card: the signed-in player's switch + link code
  router.get("/rewards/city-chat", requireKickSession, (req, res) => {
    const profile = sessionProfile(req);
    const entry = kickRewardsStore.getRegistration(profile.username);
    const scope = String(req.session.user.scope || "");
    res.json({
      success: true,
      kickUsername: profile.username,
      enabled: Boolean(entry?.cityChat),
      linkCode: entry?.cityChat ? entry.linkCode : null,
      gameLinked: Boolean(entry?.gameLicense),
      canChat: scope.includes("chat:write"),
    });
  });

  router.post("/rewards/city-chat", requireKickSession, (req, res) => {
    try {
      const profile = sessionProfile(req);
      const enabled = Boolean(req.body?.enabled);
      if (enabled && !String(req.session.user.scope || "").includes("chat:write")) {
        return res.status(400).json({ success: false, error: "Sign out and sign in with Kick again so we can send chat for you." });
      }
      const entry = kickRewardsStore.setCityChat(profile.username, { enabled, kickUserId: profile.broadcasterId });
      res.json({ success: true, enabled: Boolean(entry.cityChat), linkCode: entry.cityChat ? entry.linkCode : null, gameLinked: Boolean(entry.gameLicense) });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  // City: what can this player do?
  router.get("/city/chat/status", requireConfiguredApiKey, (req, res) => {
    const entry = kickRewardsStore.getRegistrationByLicense(req.query.license);
    res.json({ success: true, ...cityChatState(entry) });
  });

  // City: player typed their link code in the hub
  router.post("/city/chat/link", requireConfiguredApiKey, (req, res) => {
    try {
      const entry = kickRewardsStore.linkGameLicense(req.body?.code, req.body?.license);
      res.json({ success: true, ...cityChatState(entry) });
    } catch (error) {
      res.json({ success: false, reason: "link_failed", error: error.message });
    }
  });

  // City: send one message as the linked player
  router.post("/city/chat/send", requireConfiguredApiKey, async (req, res) => {
    // Expected refusals answer 200 + success:false so the city can show the reason (its HTTP client drops error bodies)
    const fail = (_status, reason, error) => res.json({ success: false, reason, error });
    try {
      const entry = kickRewardsStore.getRegistrationByLicense(req.body?.license);
      const state = cityChatState(entry);
      if (!state.linked) return fail(403, "not_linked", "Link your Kick on na5ty.com first.");
      if (!state.enabled) return fail(403, state.needsSignIn ? "sign_in" : "not_enabled", "Turn on Chat from the city on na5ty.com.");

      const slug = kickRewardsStore.normalizeStreamer(req.body?.channel);
      if (!slug || !partnerRegistry.isApproved(slug)) return fail(404, "no_channel", "That channel isn't a partner.");
      const content = String(req.body?.content || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
      if (!content) return fail(400, "empty", "Type a message.");

      const now = Date.now();
      if (now - (cityChatLast.get(entry.kickUsername) || 0) < 1500) return fail(429, "slow_down", "Slow down a little.");
      cityChatLast.set(entry.kickUsername, now);

      let accessToken;
      try {
        accessToken = await kickApi.ensureAccessTokenForBroadcaster(entry.kickUserId, config.kick);
      } catch {
        return fail(401, "sign_in", "Sign in on na5ty.com again to keep chatting from the city.");
      }
      const broadcasterId = await resolvePartnerBroadcasterId(slug, accessToken);
      if (!broadcasterId) return fail(400, "no_channel", "Couldn't find that Kick channel.");
      try {
        await kickApi.sendChatMessage(accessToken, { broadcasterUserId: Number(broadcasterId), content, type: "user" });
      } catch (error) {
        const msg = String(error.message || "");
        if (/401|403|scope|unauthor|forbidden/i.test(msg)) return fail(403, "kick_refused", "Kick refused it (banned, timed out, or sign in on na5ty.com again).");
        return fail(502, "kick_error", msg.slice(0, 160) || "Kick didn't accept the message.");
      }

      const createdAt = new Date().toISOString();
      // Kick often doesn't echo API-sent lines on Pusher: record them so words still fire and the hub shows them
      kickRewardsStore.recordChatMessage({ streamer: slug, username: entry.kickUsername, content, createdAt });
      require("./watch-time").noteChat(slug, entry.kickUsername);
      const { parseChatControlAction } = require("./kick-chat-actions");
      require("./city-chat-feed").push({ streamer: slug, username: entry.kickUsername, content, keyword: parseChatControlAction(content)?.action || null, createdAt });
      res.json({ success: true, kickUsername: entry.kickUsername });
    } catch (error) {
      fail(500, "error", error.message);
    }
  });

  // City -> site: Kick Point balances (op_rewards pushes changes + a backfill on start)
  router.post("/city/wallets", requireConfiguredApiKey, (req, res) => {
    const n = require("./city-wallets").upsert(req.body?.rows, { cap: req.body?.cap });
    res.json({ success: true, saved: n });
  });

  // City -> site: plays / pots / tips for the partners' OBS overlay (op_rewards siteoverlay.lua)
  router.post("/city/overlay", requireConfiguredApiKey, (req, res) => {
    res.json({ success: true, saved: require("./overlay-feed").push(req.body?.events) });
  });

  // City -> site: word prices + this week's leaderboard (op_rewards sitestats.lua, every few minutes)
  router.post("/city/prices", requireConfiguredApiKey, (req, res) => {
    res.json({ success: true, saved: require("./city-board").setPrices(req.body?.rows, req.body?.season) });
  });
  router.post("/city/leaderboard", requireConfiguredApiKey, (req, res) => {
    require("./city-board").setBoard(req.body);
    res.json({ success: true });
  });
  router.get("/rewards/leaderboard-week", (_req, res) => {
    res.json({ success: true, board: require("./city-board").getBoard() });
  });

  // Home page: what chat is doing in the city right now, across every partner
  router.get("/rewards/city-feed", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ success: true, ...require("./overlay-feed").recent(req.query.after, req.query.limit) });
  });

  // OBS overlay (public: it only shows what is already on stream)
  router.get("/rewards/overlay/:channel", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ success: true, ...require("./overlay-feed").since(req.params.channel, req.query.after) });
  });

  // Player site: my Kick Points, as the city sees them
  router.get("/rewards/my-points", requireKickSession, (req, res) => {
    const profile = sessionProfile(req);
    res.json({ success: true, kickUsername: profile.username, ...require("./city-wallets").forViewer(profile.username) });
  });

  // Player site: the words chat can type right now (season packs only in their month)
  router.get("/rewards/words", (_req, res) => {
    const owner = String(process.env.KICK_OWNER_SLUG || process.env.DEFAULT_BROADCASTER_SLUG || "na5ty").toLowerCase();
    const board = require("./city-board");
    const words = getChatCommandsForStreamer(owner, {})
      .filter((c) => c.group !== "info")
      .map((c) => {
        const price = board.priceOf(c.action);
        return { word: c.chat, action: c.action, group: c.group, description: c.description,
          cost: price ? price.cost : null, pot: price ? price.pot : false };
      });
    res.json({ success: true, words });
  });

  router.get("/channels/:streamer/gift_kicks", (req, res) => {
    const donor = req.query.donor || "";
    const hours = Math.max(0, parseInt(req.query.hours, 10) || 0);
    res.json(kickRewardsStore.sumGiftKicks(req.params.streamer, donor, hours));
  });

  router.get("/channels/:streamer/viewer_earn_totals", (req, res) => {
    const donor = req.query.donor || "";
    res.json(kickRewardsStore.getViewerEarnTotals(req.params.streamer, donor));
  });

  router.get("/channels/:streamer/viewer_points", (req, res) => {
    const donor = req.query.donor || req.query.username || "";
    const hours = Math.max(0, parseInt(req.query.hours, 10) || 24);
    if (!donor) {
      return res.status(400).json({ success: false, error: "donor/username required" });
    }
    res.json({
      success: true,
      ...kickRewardsStore.getViewerPointsOnChannel(req.params.streamer, donor, { hours }),
    });
  });

  router.post("/channels/:streamer/viewer_points", (req, res) => {
    try {
      const username = req.body?.username || req.body?.donor || req.body?.kickUsername;
      const points = req.body?.points ?? req.body?.balance;
      if (!username || points == null) {
        return res.status(400).json({
          success: false,
          error: "username and points required",
        });
      }
      const entry = kickRewardsStore.setViewerBalance(
        req.params.streamer,
        username,
        points,
        { source: req.body?.source || "game" }
      );
      res.json({ success: true, balance: entry });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.post("/rewards/register", requireKickSession, (req, res) => {
    try {
      const profile = sessionProfile(req);
      const kickUsername = profile.username;
      const entry = kickRewardsStore.registerKickUsername(kickUsername, {
        displayName: profile.displayName,
      });
      const application = partnerRegistry.apply({
        kickUsername,
        displayName: profile.displayName,
        broadcasterId: profile.broadcasterId,
      });
      res.json({
        success: true,
        registration: entry,
        application,
        linkCode: entry.linkCode,
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  // Only the city may tie a license to a link code (it knows the player's real license)
  router.post("/rewards/link-game", requireConfiguredApiKey, (req, res) => {
    try {
      const entry = kickRewardsStore.linkGameLicense(
        req.body.linkCode || req.body.code,
        req.body.gameLicense || req.body.license
      );
      res.json({
        success: true,
        registration: entry,
        kickUsername: entry.kickUsername,
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.get("/rewards/game-link/:license", (req, res) => {
    const entry = kickRewardsStore.getRegistrationByLicense(req.params.license);
    if (!entry) {
      return res.status(404).json({ success: false, error: "Not linked" });
    }
    const { linkCode, linkCodeCreatedAt, ...registration } = entry;   // never hand out link codes publicly
    res.json({
      success: true,
      registration,
      kickUsername: entry.kickUsername,
      twitchUsername: entry.twitchUsername || null,
    });
  });

  router.post("/rewards/game-link/:license/twitch", (req, res) => {
    try {
      const entry = kickRewardsStore.getRegistrationByLicense(req.params.license);
      if (!entry) {
        return res.status(404).json({
          success: false,
          error: "This game account is not linked in /kickmenu yet. Kick sync stays required.",
        });
      }
      if (partnerRegistry.isBanned(entry.kickUsername)) {
        return res.status(403).json({
          success: false,
          error: "This Kick account cannot register Twitch.",
        });
      }
      const linked = kickRewardsStore.linkTwitchUsername(
        entry.kickUsername,
        req.body?.twitchUsername || req.body?.username
      );
      const application = partnerRegistry.setTwitchUsername(
        entry.kickUsername,
        linked.twitchUsername
      );
      res.json({
        success: true,
        twitchUsername: linked.twitchUsername,
        kickUsername: linked.kickUsername,
        gameLicense: linked.gameLicense || null,
        application,
        message: `Twitch @${linked.twitchUsername} saved. Kick sync and /kickmenu stay the same.`,
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.post("/rewards/twitch-by-kick", (req, res) => {
    try {
      const kickUsername = partnerRegistry.normalizeUsername(
        req.body?.kickUsername || req.body?.username
      );
      if (!kickUsername) {
        return res.status(400).json({ success: false, error: "Kick username is required" });
      }
      if (partnerRegistry.isBanned(kickUsername)) {
        return res.status(403).json({
          success: false,
          error: "This Kick account cannot register Twitch.",
        });
      }
      const linked = kickRewardsStore.linkTwitchUsername(
        kickUsername,
        req.body?.twitchUsername || req.body?.twitch
      );
      const license = req.body?.gameLicense || req.body?.license;
      if (license && !linked.gameLicense) {
        kickRewardsStore.attachGameLicenseIfEmpty(kickUsername, license);
      }
      const entry = kickRewardsStore.getRegistration(kickUsername);
      const application = partnerRegistry.setTwitchUsername(
        kickUsername,
        entry.twitchUsername
      );
      res.json({
        success: true,
        twitchUsername: entry.twitchUsername,
        kickUsername: entry.kickUsername,
        gameLicense: entry.gameLicense || null,
        application,
        message: `Twitch @${entry.twitchUsername} saved. Kick sync and /kickmenu stay the same.`,
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.get("/rewards/register/:kickUsername", (req, res) => {
    const entry = kickRewardsStore.getRegistration(req.params.kickUsername);
    if (!entry) {
      return res.status(404).json({ success: false, error: "Not registered" });
    }
    res.json({ success: true, registration: entry });
  });

  router.get("/rewards/summary/:kickUsername", (req, res) => {
    res.json({
      success: true,
      ...kickRewardsStore.getRewardsSummary(req.params.kickUsername),
    });
  });

  // Stream FX relay: the FiveM server posts a streamer's in-city kills/deaths here, and that streamer's
  // overlay PC polls them (neither side has to reach the other). Memory only - short-lived by design.
  const streamFx = new Map(); // channel -> { seq, events: [] }
  const streamFxBoot = Date.now();
  const fxChannel = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 40);
  router.post("/streamfx/event", requireConfiguredApiKey, (req, res) => {
    const b = req.body || {};
    const channel = fxChannel(b.channel);
    const ev = String(b.ev || "").toLowerCase();
    if (!channel || !["kill", "death"].includes(ev)) return res.status(400).json({ success: false, error: "channel + ev (kill|death) required" });
    const box = streamFx.get(channel) || { seq: 0, events: [] };
    box.seq += 1;
    box.events.push({ id: box.seq, ev, name: String(b.name || "").slice(0, 40), at: Date.now() });
    if (box.events.length > 50) box.events.splice(0, box.events.length - 50);
    streamFx.set(channel, box);
    res.json({ success: true, id: box.seq });
  });
  router.get("/streamfx/events", requireConfiguredApiKey, (req, res) => {
    const box = streamFx.get(fxChannel(req.query.channel)) || { seq: 0, events: [] };
    const since = Number(req.query.since) || 0;
    res.json({ success: true, boot: streamFxBoot, seq: box.seq, events: box.events.filter((e) => e.id > since) });
  });

  router.post("/city/snapshot", requireConfiguredApiKey, (req, res) => {
    const saved = cityStore.saveSnapshot(req.body || {});
    // Open Kick chat for whoever just showed up in the city, and drop the rest.
    try {
      kickPusherMonitor.refreshTargets();
    } catch (error) {
      console.warn("[pusher-monitor] city snapshot refresh failed:", error.message);
    }
    const { ensureWatchlistChatWebhooks } = require("./monitored-webhooks");
    ensureWatchlistChatWebhooks(config).catch((error) => {
      console.warn("[webhooks] watch list chat subscribe failed:", error.message);
    });
    res.json({
      success: true,
      playerCount: saved.playerCount,
      updatedAt: saved.updatedAt,
    });
  });

  // Streamer.bot Kick channel-point cash redeem → queue for FiveM (NOT free chat tip)
  router.post("/channel_cash/enqueue", requireConfiguredApiKey, (req, res) => {
    try {
      const row = kickRewardsStore.enqueueChannelCash(req.body || {});
      res.json({ success: true, item: row });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  router.get("/channel_cash/pending", requireConfiguredApiKey, (req, res) => {
    const items = kickRewardsStore.listPendingChannelCash(req.query.limit);
    res.json({ success: true, items, count: items.length });
  });

  router.post("/channel_cash/clear", requireConfiguredApiKey, (req, res) => {
    const result = kickRewardsStore.clearChannelCashQueue();
    res.json({ success: true, ...result });
  });

  router.post("/channel_cash/:id/complete", requireConfiguredApiKey, (req, res) => {
    const row = kickRewardsStore.completeChannelCash(req.params.id, req.body || {});
    if (!row) {
      return res.status(404).json({ success: false, error: "Not found" });
    }
    res.json({ success: true, item: row });
  });

  function hideBlockedCityStreamers(view) {
    const liveStreamers = (view.liveStreamers || []).filter((player) =>
      partnerRegistry.isApproved(player?.kickUsername)
    );
    return {
      ...view,
      liveStreamers,
      liveCount: liveStreamers.length,
    };
  }

  router.get("/city", (req, res) => {
    const user = req.session?.user;
    if (!user || user.provider !== "kick") {
      return res.json(hideBlockedCityStreamers(cityStore.getPublicCityView()));
    }
    const kickUsername = dashboardAccess.getKickUsername(user);
    const isStaff =
      dashboardAccess.isDashboardOwner(user) ||
      dashboardAccess.isPartnerStaff(user);
    const view = hideBlockedCityStreamers(cityStore.getCityView({ kickUsername, isStaff }));
    res.json(attachCityViewerPoints(view, kickUsername));
  });

  return router;
}

module.exports = {
  createKickRewardsRouter,
};
