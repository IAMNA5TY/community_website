const WebSocket = require("ws");
const kickRewardsStore = require("./kick-rewards-store");
const { fetchChannelV2, slugVariants } = require("./kick-channel-client");
const { parseChatControlAction } = require("./kick-chat-actions");

const PUSHER_URL =
  process.env.KICK_PUSHER_URL ||
  "wss://ws-us2.pusher.com/app/34bf7a0ff419a2a775b9?protocol=7&client=js&version=7.6.0&flash=false";

const REFRESH_MS = Math.max(15000, Number(process.env.KICK_PUSHER_REFRESH_MS) || 30000);
const DEBUG_SLUGS = new Set(
  String(process.env.KICK_CHAT_DEBUG_SLUGS || "")
    .split(",")
    .map((slug) => slug.trim().toLowerCase())
    .filter(Boolean)
);
const DEBUG_LOG_MAX = 40;
// A socket that hasn't subscribed after this long is treated as dead and replaced.
const STUCK_SOCKET_MS = Math.max(10000, Number(process.env.KICK_PUSHER_STUCK_MS) || 30000);

// close()/terminate() while CONNECTING emits "error" on a later tick.
// Stripping the error listener makes Node raise uncaughtException, and server.js exits.
function detachAndClose(ws) {
  if (!ws) return;
  ws.removeAllListeners("close");
  ws.removeAllListeners("message");
  ws.removeAllListeners("open");
  ws.removeAllListeners("error");
  ws.on("error", () => {});
  try {
    if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
    else ws.close();
  } catch {
    // ignore
  }
}

function isKickChatMessageEvent(eventName) {
  if (!eventName) return false;
  const event = String(eventName);
  if (event === "App\\Events\\ChatMessageEvent") return true;
  if (event.includes("ChatMessageEvent")) return true;
  const lower = event.toLowerCase().replace(/\\/g, "/");
  if (
    lower.includes("livechatmessage") ||
    lower.includes("chatroommessage") ||
    lower.includes("channelchatmessage")
  ) {
    return true;
  }
  return false;
}

function extractChatPayload(messageData) {
  if (!messageData || typeof messageData !== "object") {
    return { username: "", content: "" };
  }

  const sender = messageData.sender || messageData.user || {};
  const username = String(
    sender.username || sender.slug || messageData.username || ""
  )
    .trim()
    .replace(/^@/, "");

  let content = String(
    messageData.content ||
      messageData.message ||
      messageData.text ||
      messageData.body ||
      ""
  ).trim();

  if (!content) {
    const emotes = messageData.emotes || messageData.emote || [];
    if (Array.isArray(emotes) && emotes.length) {
      content = emotes
        .map((emote) => {
          const id = emote?.id ?? emote?.emote_id ?? emote?.emoteId;
          const name = emote?.name ?? emote?.emote_name ?? emote?.emoteName;
          if (id && name) return `[emote:${id}:${name}]`;
          if (name) return `:${name}:`;
          return "";
        })
        .filter(Boolean)
        .join(" ");
    }
  }

  return { username, content };
}

class StreamMonitor {
  constructor(slug) {
    this.slug = String(slug || "").toLowerCase();
    this.ws = null;
    this.chatroomId = null;
    this.channelId = null;
    this.streamId = null;
    this.stopped = false;
    this.reconnectDelay = 5000;
    this.reconnectTimer = null;
    this.messagesRecorded = 0;
    this.lastMessageAt = null;
    this.connected = false;
    this.lastError = null;
    this.recentDebugLog = [];
  }

  clearReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  scheduleReconnect() {
    if (this.stopped) return;
    // A stale close from an old socket must not knock down the live one.
    if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) return;
    this.clearReconnect();
    this.connected = false;
    if (this.ws && this.ws.readyState !== WebSocket.OPEN) {
      const old = this.ws;
      this.ws = null;
      detachAndClose(old);
    }
    this.reconnectTimer = setTimeout(() => {
      this.start().catch((error) => {
        this.lastError = error.message;
        this.scheduleReconnect();
      });
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(Math.floor(this.reconnectDelay * 1.4), 60000);
  }

  subscribe(channel) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        event: "pusher:subscribe",
        data: { auth: "", channel },
      })
    );
  }

  onMessage(raw) {
    let packet;
    try {
      packet = JSON.parse(String(raw));
    } catch {
      return;
    }

    if (packet.event === "pusher:ping") {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ event: "pusher:pong", data: {} }));
      }
      return;
    }

    if (!isKickChatMessageEvent(packet.event)) return;

    let messageData = packet.data;
    if (typeof messageData === "string") {
      try {
        messageData = JSON.parse(messageData);
      } catch {
        return;
      }
    }

    const { username, content } = extractChatPayload(messageData);
    if (!username || !content) return;

    const messageId =
      messageData.id ||
      messageData.message_id ||
      messageData.messageId ||
      null;

    const control = parseChatControlAction(content);
    const entry = {
      at: new Date().toISOString(),
      username,
      content: content.slice(0, 200),
      keyword: control?.action || null,
    };

    if (DEBUG_SLUGS.has(this.slug)) {
      this.recentDebugLog.unshift(entry);
      if (this.recentDebugLog.length > DEBUG_LOG_MAX) {
        this.recentDebugLog.length = DEBUG_LOG_MAX;
      }
      console.log(
        `[pusher-monitor][${this.slug}] ${username}: ${content.slice(0, 120)}${control?.action ? ` → ${control.action}` : ""}`
      );
    }

    const recorded = kickRewardsStore.recordChatMessage({
      streamer: this.slug,
      username,
      content,
      createdAt: messageData.created_at || new Date().toISOString(),
      messageId,
    });
    if (recorded?.controlEvent?.action === "balance") {
      require("./kick-balance-reply")
        .maybeReplyBalance(this.slug, username, recorded.controlEvent)
        .catch((error) => {
          console.warn(`[pusher-monitor] balance reply failed: ${error.message}`);
        });
    }
    this.messagesRecorded += 1;
    this.lastMessageAt = new Date().toISOString();

    // na5ty.com watch time: the gap since this viewer's last message counts if it is 5 min or less (lib/watch-time.js).
    // Only new messages: the same chat can also arrive by the Kick webhook or a city-send echo,
    // and recordChatMessage returns null for those, so each message counts once.
    try {
      if (recorded) require("./watch-time").noteChat(this.slug, username);
    } catch (error) {
      console.warn(`[pusher-monitor] watch time: ${error.message}`);
    }

    // FiveM Kick hub: live chat panel (in memory only)
    try {
      const sender = messageData.sender || messageData.user || {};
      require("./city-chat-feed").push({
        streamer: this.slug,
        username,
        content,
        color: sender.identity?.color || sender.color || null,
        keyword: control?.action || null,
        createdAt: messageData.created_at,
      });
    } catch (error) {
      console.warn(`[pusher-monitor] city chat feed: ${error.message}`);
    }

    // Owner-channel OBS chat + commands — chat.message.sent webhook is off on purpose.
    this.forwardOwnerChat(messageData, username, content);
  }

  isOwnerChannel() {
    const ownerSlug = String(
      process.env.KICK_OWNER_SLUG ||
        process.env.DEFAULT_BROADCASTER_SLUG ||
        "na5ty"
    ).toLowerCase();
    return this.slug === ownerSlug;
  }

  ownerBroadcasterId() {
    return String(
      kickRewardsStore.getBroadcasterIdForSlug?.(this.slug) ||
        this.channelId ||
        process.env.DEFAULT_BROADCASTER_ID ||
        "1183030"
    );
  }

  buildOwnerChatPayload(messageData, username, content) {
    const sender = messageData.sender || messageData.user || {};
    const badges = sender.identity?.badges || sender.badges || [];
    return {
      message_id:
        messageData.id ||
        messageData.message_id ||
        `pusher-${this.slug}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      content,
      created_at: messageData.created_at || new Date().toISOString(),
      emotes: messageData.emotes || [],
      sender: {
        username,
        user_id: sender.id || sender.user_id || sender.userId || null,
        profile_picture:
          sender.profile_picture ||
          sender.profilePicture ||
          sender.profile_pic ||
          null,
        identity: sender.identity || { badges },
        is_broadcaster: Boolean(sender.is_broadcaster || sender.slug === this.slug),
        is_moderator: Boolean(
          sender.is_moderator ||
            badges.some?.((badge) =>
              ["moderator", "broadcaster"].includes(
                String(badge.type || badge.name || "").toLowerCase()
              )
            )
        ),
        is_subscriber: Boolean(
          sender.is_subscriber ||
            sender.isSubscriber ||
            badges.some?.((badge) =>
              String(badge.type || badge.name || "")
                .toLowerCase()
                .includes("subscriber")
            )
        ),
      },
    };
  }

  forwardOwnerChat(messageData, username, content) {
    if (!this.isOwnerChannel()) return;

    const ownerId = this.ownerBroadcasterId();
    const payload = this.buildOwnerChatPayload(messageData, username, content);
    const isWorkoutCommand =
      /^[!/](walk|start|stop|reset)\b/i.test(content) ||
      /^[!/]walk\s*[+-]/i.test(content);

    // Feed OBS / Streamlabs chat-box (/api/chat/messages + SSE).
    try {
      const eventStore = require("./event-store");
      const chatEvents = require("./chat-events");
      const message = eventStore.addChatMessage(ownerId, payload);
      chatEvents.broadcastMessage(message);
      try {
        const rawBadges =
          payload.sender?.identity?.badges ??
          messageData.sender?.identity?.badges ??
          messageData.sender?.badges;
        // undefined = Kick omitted identity (unknown). [] = confirmed no badges.
        const badges = rawBadges;
        const explicitSubscriber =
          payload.sender?.is_subscriber === true ||
          payload.sender?.isSubscriber === true
            ? true
            : payload.sender?.is_subscriber === false ||
                payload.sender?.isSubscriber === false
              ? false
              : null;
        const isSubscriber = Boolean(
          explicitSubscriber === true ||
            (Array.isArray(badges) &&
              badges.some((badge) =>
                String(badge.type || badge.name || "")
                  .toLowerCase()
                  .includes("subscriber")
              ))
        );
        const kickSubscriberStore = require("./kick-subscriber-store");
        const observed = kickSubscriberStore.observeChatSubscriberBadge({
          username,
          userId: payload.sender?.user_id || null,
          isSubscriber,
          badges,
          explicitSubscriber,
        });
        if (observed?.action === "renewed" || observed?.action === "owner") {
          const link =
            kickSubscriberStore.getLinkForKickUser?.(
              observed.kickUserId || payload.sender?.user_id || null
            ) || null;
          if (link?.discordId) {
            require("./discord-sub-role-recheck").clearChatRevokePending?.(
              link.discordId
            );
          }
        }
        if (observed?.action === "should-revoke") {
          require("./discord-sub-role-recheck")
            .revokeFromChatEvidence(kickSubscriberStore, observed)
            .catch((error) => {
              console.warn(
                `[pusher-monitor] chat badge revoke failed: ${error.message}`
              );
            });
        }
      } catch {
        /* ignore */
      }
    } catch (error) {
      console.warn(`[pusher-monitor] OBS chat store failed: ${error.message}`);
    }

    const bumpMessageCount = () => {
      try {
        require("./workout-state").incrementMessagesForBroadcaster?.(ownerId);
      } catch {
        /* ignore */
      }
    };

    try {
      const botEngine = require("./bot-engine");
      const kickConfig = {
        clientId: process.env.KICK_CLIENT_ID,
        clientSecret: process.env.KICK_CLIENT_SECRET,
        redirectUri: process.env.KICK_REDIRECT_URI,
      };

      // Workout commands: update bank first, then count the chat line.
      // Normal chat: count immediately.
      if (!isWorkoutCommand) bumpMessageCount();

      botEngine
        .handleChatMessage(ownerId, payload, kickConfig)
        .catch((error) => {
          console.warn(`[pusher-monitor] bot command failed: ${error.message}`);
        })
        .finally(() => {
          if (isWorkoutCommand) bumpMessageCount();
        });
    } catch (error) {
      console.warn(`[pusher-monitor] bot engine unavailable: ${error.message}`);
      bumpMessageCount();
    }
  }

  async connectSocket() {
    if (!this.chatroomId || this.stopped) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      // Healthy, or still in the handshake: leave it.
      if (this.connected) return;
      if (Date.now() - (this.wsStartedAt || 0) < STUCK_SOCKET_MS) return;
      // 2026-12-14: na5ty's socket sat open/connecting for days without ever subscribing
      // (no pusher:connection_established), so every retry returned here and its chat never counted.
      console.warn(`[pusher-monitor] ${this.slug}: socket stuck without subscribing, replacing it`);
    }

    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      detachAndClose(old);
    }
    this.connected = false;

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      const ws = new WebSocket(PUSHER_URL);
      this.ws = ws;
      this.wsStartedAt = Date.now();

      const subscribeNow = () => {
        if (this.ws !== ws || this.connected) return;
        this.connected = true;
        this.lastError = null;
        this.reconnectDelay = 5000;
        // Only the v2 chatroom channel — legacy + channel/livestream can echo the same event.
        this.subscribe(`chatrooms.${this.chatroomId}.v2`);
        console.log(`[pusher-monitor] connected ${this.slug} chatroom=${this.chatroomId}`);
        finish(resolve);
      };

      const handshakeTimer = setTimeout(() => {
        if (this.ws !== ws || this.connected) return;
        this.lastError = "no pusher handshake";
        finish(reject, new Error(this.lastError));
      }, STUCK_SOCKET_MS);
      if (handshakeTimer.unref) handshakeTimer.unref();

      ws.on("message", (data) => {
        let packet = null;
        try {
          packet = JSON.parse(String(data));
        } catch {
          packet = null;
        }
        // Subscribing before Pusher finishes the handshake makes it drop the socket.
        if (packet && packet.event === "pusher:connection_established") {
          subscribeNow();
        }
        this.onMessage(data);
      });
      ws.on("close", () => {
        if (this.ws !== ws) return;
        this.connected = false;
        if (!this.lastError) this.lastError = "socket closed";
        finish(reject, new Error(this.lastError));
        this.scheduleReconnect();
      });
      ws.on("error", (error) => {
        if (this.ws !== ws) return;
        this.lastError = error.message;
        this.connected = false;
        finish(reject, error);
      });
    });
  }

  async start() {
    // Allow auto-restart after a previous stop/reconnect cycle.
    this.stopped = false;
    this.clearReconnect();

    const stored = kickRewardsStore.getStoredChannelMeta(this.slug);
    if (stored?.chatroomId && !this.chatroomId) {
      this.chatroomId = stored.chatroomId;
      this.channelId = stored.channelId || null;
    }

    if (!this.chatroomId) {
      let channel = null;
      for (const variant of slugVariants(this.slug)) {
        try {
          channel = await fetchChannelV2(variant);
          if (channel?.chatroom?.id) break;
        } catch (error) {
          this.lastError = error.message;
        }
      }
      this.chatroomId = channel?.chatroom?.id || null;
      this.channelId = channel?.chatroom?.channel_id || channel?.id || null;
      this.streamId = channel?.livestream?.id || null;

      if (this.chatroomId) {
        try {
          kickRewardsStore.upsertMonitoredStreamer(this.slug, null, {
            chatroomId: this.chatroomId,
            channelId: this.channelId,
            chatPriority: true,
          });
        } catch {
          // ignore persist errors
        }
      }
    }

    if (!this.chatroomId) {
      this.lastError = this.lastError || "no chatroom id";
      // Don't self-reconnect in a tight loop — KickPusherMonitor retries slowly.
      return;
    }

    this.lastError = null;
    await this.connectSocket();
  }

  stop() {
    this.stopped = true;
    this.clearReconnect();
    this.connected = false;
    if (this.ws) {
      detachAndClose(this.ws);
      this.ws = null;
    }
  }

  status() {
    return {
      slug: this.slug,
      connected: this.connected,
      chatroomId: this.chatroomId,
      messagesRecorded: this.messagesRecorded,
      lastMessageAt: this.lastMessageAt,
      lastError: this.lastError,
      recentDebugLog: DEBUG_SLUGS.has(this.slug) ? this.recentDebugLog.slice(0, DEBUG_LOG_MAX) : undefined,
    };
  }
}

async function postChatAlert(channelId, content) {
  if (!channelId) return false;
  const token = String(process.env.TICKETS_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN || "").trim();
  if (!token) return false;
  try {
    const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: "POST",
      headers: { Authorization: "Bot " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ content: content.slice(0, 1900), allowed_mentions: { parse: [] } }),
    });
    if (!res.ok) console.warn(`[pusher-monitor] chat alert post failed: HTTP ${res.status}`);
    return res.ok;
  } catch (error) {
    console.warn("[pusher-monitor] chat alert post failed:", error.message);
    return false;
  }
}

class KickPusherMonitor {
  constructor() {
    this.monitors = new Map();
    this.refreshTimer = null;
    this.retryTimer = null;
    this.started = false;
    this.startQueue = [];
    this.startRunning = false;
    this.failedAt = new Map(); // slug -> timestamp of last failed chatroom lookup
    this.cooldownUntil = new Map();
  }

  noteStartFailure(slug, message) {
    const now = Date.now();
    this.failedAt.set(slug, now);
    // Kick 403s were reconnecting every channel and taking the API down.
    const refused = /403|Unexpected server response/.test(String(message || ""));
    this.cooldownUntil.set(slug, now + (refused ? 120000 : 20000));
  }

  isCoolingDown(slug) {
    return Date.now() < (this.cooldownUntil.get(slug) || 0);
  }

  async drainStartQueue() {
    if (this.startRunning) return;
    this.startRunning = true;
    try {
      while (this.startQueue.length) {
        const slug = this.startQueue.shift();
        if (!slug) continue;

        let monitor = this.monitors.get(slug);
        if (!monitor) {
          monitor = new StreamMonitor(slug);
          this.monitors.set(slug, monitor);
        }

        const meta = kickRewardsStore.getStoredChannelMeta?.(slug);
        const hasCache = Boolean(meta?.chatroomId || monitor.chatroomId);

        // Skip rapid re-lookup if this slug recently failed chatroom resolve.
        // Keep the monitor instance so status/debug shows it; retryOneFailed will retry.
        const failedAt = this.failedAt.get(slug) || 0;
        if (!hasCache && !monitor.chatroomId && Date.now() - failedAt < 20000) {
          continue;
        }

        try {
          // Cached chatroom connects are fast; only give long timeout to Kick lookups.
          const timeoutMs = hasCache ? 15000 : 45000;
          await Promise.race([
            monitor.start(),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error("monitor start timeout")), timeoutMs)
            ),
          ]);
          if (monitor.chatroomId && !monitor.connected) {
            this.noteStartFailure(slug, monitor.lastError || "not subscribed yet");
            console.warn(`[pusher-monitor] ${slug} chatroom=${monitor.chatroomId} not connected (${monitor.lastError || "no handshake"})`);
          } else if (monitor.chatroomId) {
            this.failedAt.delete(slug);
            this.cooldownUntil.delete(slug);
            console.log(`[pusher-monitor] started ${slug} chatroom=${monitor.chatroomId}`);
          } else {
            this.noteStartFailure(slug, "waiting for chatroom id");
            console.warn(`[pusher-monitor] ${slug} waiting for chatroom id`);
          }
        } catch (error) {
          this.noteStartFailure(slug, error.message);
          console.warn(`[pusher-monitor] ${slug} failed to start:`, error.message);
        }
        // Stagger only when we had to hit Kick/Cloudflare for a chatroom id.
        await new Promise((resolve) => setTimeout(resolve, hasCache ? 150 : 2500));
      }
    } finally {
      this.startRunning = false;
      if (this.startQueue.length) {
        this.drainStartQueue().catch((error) => {
          console.warn("[pusher-monitor] start queue error:", error.message);
        });
      }
    }
  }

  queueSlug(slug, { front = false } = {}) {
    if (!slug) return;
    if (this.startQueue.includes(slug)) {
      // Allow live partners to jump ahead even if already queued at the back.
      if (front) {
        const idx = this.startQueue.indexOf(slug);
        if (idx > 0) {
          this.startQueue.splice(idx, 1);
          this.startQueue.unshift(slug);
        }
      }
      this.drainStartQueue().catch((error) => {
        console.warn("[pusher-monitor] start queue error:", error.message);
      });
      return;
    }
    if (front) this.startQueue.unshift(slug);
    else this.startQueue.push(slug);
    this.drainStartQueue().catch((error) => {
      console.warn("[pusher-monitor] start queue error:", error.message);
    });
  }

  refreshTargets() {
    const slugs = new Set(
      typeof kickRewardsStore.getChatMonitorSlugs === "function"
        ? kickRewardsStore.getChatMonitorSlugs()
        : kickRewardsStore.getMonitoredStreamers()
    );
    const extra = String(process.env.KICK_MONITOR_EXTRA_SLUGS || "")
      .split(",")
      .map((slug) => slug.trim().toLowerCase())
      .filter(Boolean);
    for (const slug of extra) {
      // ex-partners (banned on the partner list) stay off even if KICK_MONITOR_EXTRA_SLUGS still names them
      if (!require("./partner-registry").isBanned(slug)) slugs.add(slug);
    }

    for (const [slug, monitor] of this.monitors) {
      if (!slugs.has(slug)) {
        monitor.stop();
        this.monitors.delete(slug);
        this.failedAt.delete(slug);
        this.cooldownUntil.delete(slug);
        console.log(`[pusher-monitor] stopped ${slug}`);
      }
    }

    // Prefer channels that already have a cached chatroom id (instant connect).
    const withCache = [];
    const needsLookup = [];
    for (const slug of slugs) {
      const meta = kickRewardsStore.getStoredChannelMeta?.(slug);
      const monitor = this.monitors.get(slug);
      if (monitor?.connected) continue;
      // Already queued / connecting — don't thrash.
      if (this.startQueue.includes(slug)) continue;
      if (this.isCoolingDown(slug)) continue;
      if (meta?.chatroomId || monitor?.chatroomId) withCache.push(slug);
      else needsLookup.push(slug);
    }

    for (const slug of withCache) this.queueSlug(slug);
    for (const slug of needsLookup) this.queueSlug(slug);
  }

  /** Slowly retry failed chatroom lookups AND disconnected sockets. */
  retryOneFailed() {
    const now = Date.now();
    for (const [slug, monitor] of this.monitors) {
      if (monitor.connected) continue;
      if (this.startQueue.includes(slug)) continue;
      if (this.isCoolingDown(slug)) continue;
      // Same path as the Reconnect button — don't leave chats stuck offline.
      this.forceReconnect(slug);
      this.failedAt.set(slug, now);
      this.cooldownUntil.set(slug, now + 20000);
      return;
    }
    // Also pick up priority slugs that never got a monitor instance.
    const wanted =
      typeof kickRewardsStore.getChatMonitorSlugs === "function"
        ? kickRewardsStore.getChatMonitorSlugs()
        : [];
    for (const slug of wanted) {
      if (this.monitors.has(slug) || this.startQueue.includes(slug)) continue;
      this.queueSlug(slug, { front: true });
      return;
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    console.log("[pusher-monitor] starting Kick Pusher chat monitor");
    this.refreshTargets();
    this.refreshTimer = setInterval(() => this.refreshTargets(), REFRESH_MS);
    this.retryTimer = setInterval(() => this.retryOneFailed(), 20000);
    this.healthTimer = setInterval(() => {
      this.checkHealth().catch((error) => console.warn("[pusher-monitor] health check:", error.message));
    }, 60000);
  }

  /**
   * 2026-12-15 (na5ty's chat was disconnected for 8 days and nobody knew): a streamer whose chat
   * has been disconnected for CHAT_DOWN_ALERT_MIN minutes (default 10) gets one Discord alert in
   * CHAT_DOWN_ALERT_CHANNEL_ID (staff bot-logs), and one "back" message when it reconnects.
   */
  async checkHealth() {
    const channelId = String(process.env.CHAT_DOWN_ALERT_CHANNEL_ID || "").trim();
    const alertMs = Math.max(2, Number(process.env.CHAT_DOWN_ALERT_MIN) || 10) * 60000;
    if (!this.downSince) this.downSince = new Map();
    if (!this.alerted) this.alerted = new Set();
    const wanted = new Set(
      typeof kickRewardsStore.getChatMonitorSlugs === "function" ? kickRewardsStore.getChatMonitorSlugs() : []
    );
    const now = Date.now();
    for (const slug of [...this.downSince.keys()]) {
      if (!wanted.has(slug)) { this.downSince.delete(slug); this.alerted.delete(slug); }
    }
    for (const slug of wanted) {
      const monitor = this.monitors.get(slug);
      if (monitor?.connected) {
        if (this.alerted.has(slug)) {
          const mins = Math.round((now - (this.downSince.get(slug) || now)) / 60000);
          await postChatAlert(channelId, `✅ Kick chat for **@${slug}** is connected again (was down ~${mins} min). Watch time and chat rewards are counting.`);
        }
        this.downSince.delete(slug);
        this.alerted.delete(slug);
        continue;
      }
      if (!this.downSince.has(slug)) this.downSince.set(slug, now);
      if (!this.alerted.has(slug) && now - this.downSince.get(slug) >= alertMs) {
        this.alerted.add(slug);
        const why = monitor?.lastError || (monitor ? "not subscribed" : "no monitor");
        console.warn(`[pusher-monitor] ALERT ${slug} chat disconnected ${Math.round(alertMs / 60000)}+ min (${why})`);
        await postChatAlert(channelId, `⚠️ Kick chat for **@${slug}** has been disconnected for ${Math.round(alertMs / 60000)}+ min (${why}). Their chat still earns points if Kick's webhook covers them, but watch time may not count. The site keeps retrying; if this doesn't clear, restart the site on Railway.`);
      }
    }
  }

  stop() {
    this.started = false;
    this.startQueue = [];
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
    for (const monitor of this.monitors.values()) {
      monitor.stop();
    }
    this.monitors.clear();
  }

  forceReconnect(slug) {
    const key = String(slug || "").toLowerCase();
    if (!key) return false;
    this.failedAt.delete(key);
    this.cooldownUntil.delete(key);
    const meta = kickRewardsStore.getStoredChannelMeta?.(key);
    const existing = this.monitors.get(key);
    // Already healthy on the seeded chatroom — don't thrash the start queue.
    if (
      existing?.connected &&
      existing.chatroomId &&
      meta?.chatroomId &&
      String(existing.chatroomId) === String(meta.chatroomId)
    ) {
      return true;
    }
    if (existing) {
      existing.stop();
      this.monitors.delete(key);
    }
    this.queueSlug(key, { front: true });
    return true;
  }

  getStatus() {
    return {
      enabled: this.started,
      streamers: [...this.monitors.values()].map((monitor) => monitor.status()),
      monitoredSlugs:
        typeof kickRewardsStore.getChatMonitorSlugs === "function"
          ? kickRewardsStore.getChatMonitorSlugs()
          : kickRewardsStore.getMonitoredStreamers(),
      queuedStarts: this.startQueue.length,
      failedLookups: this.failedAt.size,
    };
  }
}

module.exports = new KickPusherMonitor();
