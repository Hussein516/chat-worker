import { DurableObject } from "cloudflare:workers";

const KICK_MESSAGE = "تم طردك بسبب مخالفة قوانين الشات";
const HISTORY_LIMIT = 40;
const MAX_REPORTS = 300;
const RATE_LIMIT_PER_USER = 15;
const RATE_LIMIT_WINDOW_MS = 10000;
const PING_INTERVAL_MS = 25000;
const STALE_MS = 70000;
const MAX_USERNAME_LEN = 32;
const MAX_MESSAGE_LEN = 300;
const MAX_BIO_LEN = 200;
const ADMIN_SALT_FALLBACK = "mamamamamammmamalllllllllllllllll";
const ALLOWED_HOSTS = ["catbox.moe", "files.catbox.moe"];
const VIDEO_RE = /\.(mp4|webm|mov|mkv|avi|m3u8)(\?|#|$)/i;

const SCRIPT_SOURCES = [
  "https://gist.githubusercontent.com/Hussein516/639729fccb66180848cf5364ce71870f/raw/626e5f6c464b0ea79530d983cb5fd70ab8c056b1/chat.lua",
  "https://cdn.jsdelivr.net/gh/Hussein516/Script@main/Idk",
  "https://raw.githubusercontent.com/Hussein516/Script/main/Idk",
];

const EMBEDDED_SCRIPT_FALLBACK = "warn('[Chat] فشل تحميل السكربت من Worker')\n";

function reply(ws, payload) {
  try { ws.send(JSON.stringify(payload)); } catch (e) {}
}

// تحويل توكن الادمن: كل حرف +1 (الـ 0.5 طُبقت كـ +1 لأن الرموز لا تقبل كسوراً) ثم تُلحق الرتبة في السيرفر
function shiftAdminToken(raw, salt) {
  let out = "";
  for (const ch of String(raw) + salt) out += String.fromCodePoint(ch.codePointAt(0) + 1);
  return out;
}

function randomToken() {
  return crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ""; }
}

function isAllowedUrl(url) {
  if (!/^https?:\/\//i.test(url)) return false;
  if (VIDEO_RE.test(url)) return false;
  const h = hostOf(url);
  return ALLOWED_HOSTS.some((x) => h === x || h.endsWith("." + x));
}

async function serveScript() {
  for (const url of SCRIPT_SOURCES) {
    try {
      const res = await fetch(url, {
        cf: { cacheTtl: 60, cacheEverything: true },
        headers: { "User-Agent": "Cloudflare-Worker-Proxy/1.0" },
      });
      if (res.ok) {
        const text = await res.text();
        if (text && text.length > 100) {
          return new Response(text, {
            status: 200,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "public, max-age=60",
              "access-control-allow-origin": "*",
            },
          });
        }
      }
    } catch (e) {}
  }
  return new Response(EMBEDDED_SCRIPT_FALLBACK, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" },
  });
}

export class ChatRoom extends DurableObject {
  constructor(state, env) {
    super(state, env);
    this.env = env;
    this.sessions = new Map();
    this.messages = [];
    this.bannedUsers = new Set();
    this.admins = new Map();      // lower -> rank (1|2|3)
    this.adminTokens = new Map(); // lower -> { token: shift(raw)+rank, rank }
    this.gmuted = new Set();
    this.bios = new Map();        // lower -> { bio, avatar }
    this.reports = [];
    this.pingTimer = null;
    this.ready = this.loadState();
  }

  async loadState() {
    try {
      const banned = await this.ctx.storage.get("banned");
      if (Array.isArray(banned)) this.bannedUsers = new Set(banned.map((u) => String(u).toLowerCase()));
      const admins = await this.ctx.storage.get("admins");
      if (admins && typeof admins === "object") this.admins = new Map(Object.entries(admins).map(([k, v]) => [k, Number(v) || 1]));
      const tokens = await this.ctx.storage.get("adminTokens");
      if (tokens && typeof tokens === "object") this.adminTokens = new Map(Object.entries(tokens));
      const gmuted = await this.ctx.storage.get("gmuted");
      if (Array.isArray(gmuted)) this.gmuted = new Set(gmuted.map((u) => String(u).toLowerCase()));
      const reports = await this.ctx.storage.get("reports");
      if (Array.isArray(reports)) this.reports = reports;
      const bios = await this.ctx.storage.get("bios");
      if (bios && typeof bios === "object") this.bios = new Map(Object.entries(bios));
    } catch (e) {}
  }

  async saveKey(key, value) { try { await this.ctx.storage.put(key, value); } catch (e) {} }
  async saveBanned() { await this.saveKey("banned", Array.from(this.bannedUsers)); }
  async saveAdmins() { await this.saveKey("admins", Object.fromEntries(this.admins)); }
  async saveTokens() { await this.saveKey("adminTokens", Object.fromEntries(this.adminTokens)); }
  async saveGmuted() { await this.saveKey("gmuted", Array.from(this.gmuted)); }
  async saveReports() { await this.saveKey("reports", this.reports); }
  async saveBios() { await this.saveKey("bios", Object.fromEntries(this.bios)); }

  getSalt() { return (this.env && this.env.ADMIN_SALT) || ADMIN_SALT_FALLBACK; }

  containsLink(text) {
    if (!text) return false;
    return /(?:https?:\/\/|www\.)\S+|\bdiscord\.gg\/\S+|\b(?:t\.me|telegram\.me)\/\S+/i.test(text);
  }

  getOwnerUsername() { return (this.env && this.env.OWNER_USERNAME) || "maalek_1234"; }
  getOwnerToken() { return (this.env && this.env.OWNER_TOKEN) || ""; }
  normalizeToken(t) { return String(t || "").normalize("NFC"); }
  ownerLower() { return this.getOwnerUsername().toLowerCase(); }

  rankOfName(name) {
    const n = String(name || "").toLowerCase();
    if (n === this.ownerLower()) return 99;
    return this.admins.get(n) || 0;
  }
  rankOfSession(s) {
    if (s.isOwner) return 99;
    if (s.adminRank) return s.adminRank;
    return this.rankOfName(s.username);
  }
  roleLabel(s) {
    const r = this.rankOfSession(s);
    if (r === 99) return "owner";
    if (r >= 1) return "admin" + r;
    return "member";
  }
  canKick(actor, target) {
    const a = this.rankOfSession(actor);
    const t = this.rankOfSession(target);
    return a >= 1 && a > t;
  }

  // فلترة وضع السيرفر: المستلم بوضع "server" لا يرى إلا نفس سيرفره (مفروض من السيرفر نفسه)
  canDeliver(sender, recipient) {
    if (!recipient || recipient.mode !== "server") return true;
    if (sender && sender.isOwner) return true;
    const a = String((sender && sender.serverId) || "");
    const b = String((recipient && recipient.serverId) || "");
    return a !== "" && a === b;
  }
  msgVisibleToSession(msg, s) {
    if (!s || s.mode !== "server") return true;
    if (msg.role === "owner") return true;
    return msg.serverId && msg.serverId === s.serverId;
  }

  findExact(name) {
    const n = String(name || "").toLowerCase();
    for (const [, s] of this.sessions) {
      if (s.username && s.username.toLowerCase() === n) return s;
    }
    return null;
  }

  findSessionsByTarget(targetName) {
    const target = String(targetName || "").toLowerCase().trim();
    if (!target) return [];
    const matches = [];
    for (const [ws, s] of this.sessions.entries()) {
      if (!s.username) continue;
      const uname = s.username.toLowerCase();
      const dname = (s.displayName || "").toLowerCase();
      const uid = s.userId ? String(s.userId) : "";
      const isExact = uname === target || dname === target || uid === target;
      const isPartial = uname.startsWith(target) || dname.startsWith(target);
      if (isExact || isPartial) matches.push({ ws, session: s, exact: isExact });
    }
    matches.sort((a, b) => (b.exact ? 1 : 0) - (a.exact ? 1 : 0));
    return matches;
  }

  pushRole(lowerName, shownName) {
    const role = this.roleLabel({ username: shownName, isOwner: lowerName === this.ownerLower(), adminRank: this.admins.get(lowerName) });
    for (const [ws, s] of this.sessions) {
      if (s.username && s.username.toLowerCase() === lowerName && !s.isOwner) reply(ws, { type: "role", role });
    }
    this.deliver(null, { type: "role_update", username: shownName, role }, null);
  }

  removeSession(ws) {
    const s = this.sessions.get(ws);
    if (!s) return;
    this.sessions.delete(ws);
    if (s.announced && s.username) {
      this.deliver(s, { type: "leave", username: s.username }, null);
    }
  }

  // إرسال مفلتر حسب وضع السيرفر
  deliver(senderSession, payloadObj, excludeWs) {
    const payload = JSON.stringify(payloadObj);
    const dead = [];
    for (const [ws, s] of this.sessions) {
      if (ws === excludeWs) continue;
      if (senderSession && !this.canDeliver(senderSession, s)) continue;
      try { ws.send(payload); } catch (e) { dead.push(ws); }
    }
    for (const ws of dead) { try { ws.close(); } catch (e) {} this.removeSession(ws); }
  }

  broadcast(payloadObj, excludeWs) { this.deliver(null, payloadObj, excludeWs); }

  startPing() {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => {
      if (this.sessions.size === 0) { clearInterval(this.pingTimer); this.pingTimer = null; return; }
      const now = Date.now();
      const stale = [];
      for (const [ws, s] of this.sessions) if (now - s.lastSeen > STALE_MS) stale.push(ws);
      for (const ws of stale) { try { ws.close(); } catch (e) {} this.removeSession(ws); }
      this.broadcast({ type: "ping", t: Date.now() }, null);
    }, PING_INTERVAL_MS);
  }

  checkRateLimit(session) {
    const now = Date.now();
    if (now - session.rateReset > RATE_LIMIT_WINDOW_MS) { session.rateCount = 0; session.rateReset = now; }
    session.rateCount++;
    return session.rateCount <= RATE_LIMIT_PER_USER;
  }

  announce(session, webSocket) {
    session.announced = true;
    const users = [];
    const roles = {};
    for (const [, s] of this.sessions.entries()) {
      if (s.username && this.canDeliver(s, session)) {
        users.push(s.username);
        const r = this.roleLabel(s);
        if (r !== "member") roles[s.username.toLowerCase()] = r;
      }
    }
    reply(webSocket, { type: "presence", users, roles });
    reply(webSocket, { type: "role", role: this.roleLabel(session) });
    this.deliver(session, { type: "join", username: session.username, role: this.roleLabel(session) }, webSocket);
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const path = url.pathname;
    const panelKey = (this.env && this.env.PANEL_KEY) || "";
    const keyOk = panelKey !== "" && url.searchParams.get("key") === panelKey;

    if (path === "/reports") {
      if (!keyOk) return new Response("Not found", { status: 404 });
      const lines = ["Reports: " + this.reports.length, ""];
      for (const r of this.reports.slice().reverse()) {
        lines.push("[" + new Date(r.at).toISOString() + "] (" + (r.kind || "chat") + ") " + r.reporter + " -> " + r.target + " : " + String(r.text).replace(/\s+/g, " "));
      }
      return new Response(lines.join("\n"), { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }

    if (path === "/reset-bans" || path === "/clear-banned") {
      if (!keyOk) return new Response("Not found", { status: 404 });
      const count = this.bannedUsers.size;
      this.bannedUsers.clear();
      await this.saveBanned();
      return new Response("Bans reset: " + count, { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }

    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      this.handleSession(server, ip);
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response(JSON.stringify({
      status: "active", online: this.sessions.size, cachedMessages: this.messages.length,
      banned: this.bannedUsers.size, admins: this.admins.size, time: new Date().toISOString(),
    }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
  }

  handleSession(webSocket, ip) {
    webSocket.accept();
    const session = {
      username: null, displayName: null, userId: null, ip,
      isOwner: false, adminRank: null,
      mode: "global", serverId: "",
      rateCount: 0, rateReset: Date.now(),
      announced: false, lastSeen: Date.now(),
    };
    this.sessions.set(webSocket, session);
    this.startPing();

    reply(webSocket, { type: "history", messages: this.messages.filter((m) => this.msgVisibleToSession(m, session)) });

    webSocket.addEventListener("message", async (event) => {
      await this.ready;
      session.lastSeen = Date.now();
      let data;
      try { data = JSON.parse(event.data); } catch (e) { return; }
      if (!data || typeof data !== "object") return;

      if (data.type === "pong" || data.type === "hello") return;

      if (data.type === "config") {
        session.mode = data.mode === "server" ? "server" : "global";
        session.serverId = String(data.serverId || "").slice(0, 64);
        reply(webSocket, { type: "history", messages: this.messages.filter((m) => this.msgVisibleToSession(m, session)) });
        return;
      }

      if (data.type === "auth") {
        const token = this.normalizeToken(this.getOwnerToken());
        if (token && typeof data.token === "string" && this.normalizeToken(data.token) === token) {
          session.isOwner = true;
          session.username = this.getOwnerUsername();
          reply(webSocket, { type: "auth_ok" });
          reply(webSocket, { type: "role", role: "owner" });
          if (!session.announced) this.announce(session, webSocket);
        } else {
          reply(webSocket, { type: "auth_fail" });
        }
        return;
      }

      if (data.type === "admin_auth") {
        const uname = String(data.username || "").slice(0, MAX_USERNAME_LEN);
        const lower = uname.toLowerCase();
        const rec = this.adminTokens.get(lower);
        const tok = this.normalizeToken(data.token);
        let ok = false, rank = 0;
        if (rec && tok && String(rec.token).slice(0, -1) === tok) {
          ok = true;
          rank = Number(String(rec.token).slice(-1)) || rec.rank || 1;
        }
        if (ok) {
          session.adminRank = rank;
          session.username = uname;
          reply(webSocket, { type: "auth_ok" });
          reply(webSocket, { type: "role", role: "admin" + rank });
          if (!session.announced) this.announce(session, webSocket);
        } else {
          session.adminRank = null;
          reply(webSocket, { type: "auth_fail" });
        }
        return;
      }

      if (typeof data.username === "string" && data.username.length > 0) {
        const uname = data.username.slice(0, MAX_USERNAME_LEN);
        const lower = uname.toLowerCase();

        if (typeof data.displayName === "string" && data.displayName.length > 0) session.displayName = data.displayName.slice(0, MAX_USERNAME_LEN);
        if (typeof data.userId === "number" || typeof data.userId === "string") session.userId = String(data.userId);

        if (this.bannedUsers.has(lower) && !session.isOwner) {
          reply(webSocket, { error: "banned" });
          try { webSocket.close(); } catch (e) {}
          return;
        }

        if (uname === this.getOwnerUsername() && !session.isOwner) {
          reply(webSocket, { type: "system", message: "اسم المالك محجوز. اختر اسمًا آخر." });
          return;
        }

        // حماية أسماء الأدمنز: لا أحد يقدر ياخذ اسم أدمن بدون التوكن
        if (this.adminTokens.has(lower) && !session.isOwner && session.adminRank == null) {
          reply(webSocket, { error: "name_locked", message: "هذا الاسم محمي ويتطلب توكن الأدمن." });
          return;
        }

        if (session.adminRank && lower !== uname.toLowerCase()) { /* no-op guard */ }
        session.username = uname;
        if (!session.announced) this.announce(session, webSocket);
      }

      if (data.type === "typing") {
        if (!session.username) return;
        if (!session.isOwner && this.gmuted.has(session.username.toLowerCase())) return;
        this.deliver(session, { type: "typing", username: session.username, typing: !!data.typing }, webSocket);
        return;
      }

      if (data.type === "seen") {
        if (!session.username) return;
        this.deliver(session, { type: "seen", messageId: String(data.messageId || ""), username: session.username }, webSocket);
        return;
      }

      if (data.type === "whisper") {
        if (!session.username) { reply(webSocket, { error: "no_username" }); return; }
        const body = String(data.message || "").slice(0, MAX_MESSAGE_LEN);
        const targetLower = String(data.target || "").toLowerCase().trim();
        if (!body || !targetLower) return;
        if (targetLower === session.username.toLowerCase() && !session.isOwner) return;
        if (this.containsLink(body)) { reply(webSocket, { error: "links_not_allowed" }); return; }
        if (!this.checkRateLimit(session)) { reply(webSocket, { error: "rate_limited" }); return; }
        const targets = [];
        for (const [ws, s] of this.sessions.entries()) {
          if (s.username && s.username.toLowerCase() === targetLower) targets.push({ ws, name: s.username });
        }
        if (targets.length === 0) { reply(webSocket, { type: "system", message: "اللاعب غير متصل حاليًا." }); return; }
        const payload = JSON.stringify({
          type: "whisper", id: Date.now().toString(36) + Math.random().toString(36).slice(2, 10),
          from: session.username, to: targets[0].name, message: body, created_at: Date.now(),
        });
        const silenced = !session.isOwner && this.gmuted.has(session.username.toLowerCase());
        let selfIncluded = false;
        for (const t of targets) {
          if (t.ws === webSocket) selfIncluded = true;
          if (!silenced) { try { t.ws.send(payload); } catch (e) {} }
        }
        if (!selfIncluded || silenced) { try { webSocket.send(payload); } catch (e) {} }
        return;
      }

      if (data.type === "bio_set") {
        if (!session.username) { reply(webSocket, { error: "no_username" }); return; }
        const bio = String(data.bio || "").slice(0, MAX_BIO_LEN);
        let avatar = String(data.avatar || "").slice(0, 300).trim();
        if (avatar && !/^\d{1,20}$/.test(avatar) && !isAllowedUrl(avatar)) {
          reply(webSocket, { type: "system", message: "صورة البروفايل يجب أن تكون ID صورة روبلوكس أو رابط catbox مباشر." });
          return;
        }
        this.bios.set(session.username.toLowerCase(), { bio, avatar });
        await this.saveBios();
        this.deliver(session, { type: "bio", username: session.username, bio, avatar }, null);
        reply(webSocket, { type: "system", message: "تم حفظ النبذة." });
        return;
      }

      if (data.type === "report") {
        if (!session.username) { reply(webSocket, { error: "no_username" }); return; }
        const target = String(data.target || "").slice(0, MAX_USERNAME_LEN);
        const text = String(data.text || "").slice(0, MAX_MESSAGE_LEN);
        const kind = ["chat", "profile", "image", "voice"].includes(data.kind) ? data.kind : "chat";
        if (!target || !text) return;
        if (target.toLowerCase() === this.ownerLower()) {
          reply(webSocket, { type: "system", message: "لا يمكن الإبلاغ عن هذا المستخدم." });
          return;
        }
        if (!this.checkRateLimit(session)) { reply(webSocket, { error: "rate_limited" }); return; }
        this.reports.push({ at: Date.now(), reporter: session.username, target, text, kind });
        if (this.reports.length > MAX_REPORTS) this.reports.shift();
        await this.saveReports();
        reply(webSocket, { type: "system", message: "تم إرسال البلاغ." });
        return;
      }

      if (data.type === "unban") {
        if (!session.isOwner) { reply(webSocket, { error: "not_allowed" }); return; }
        const target = String(data.target || "").toLowerCase().trim();
        if (!target) return;
        this.bannedUsers.delete(target);
        await this.saveBanned();
        reply(webSocket, { type: "system", message: "تم فك الحظر عن " + target });
        return;
      }

      if (data.type === "ban") {
        if (!session.isOwner) { reply(webSocket, { error: "not_allowed" }); return; }
        const target = String(data.target || "").toLowerCase().trim();
        if (!target || target === this.ownerLower()) return;
        this.bannedUsers.add(target);
        await this.saveBanned();
        reply(webSocket, { type: "system", message: "تم حظر " + target });
        return;
      }

      // تعيين / إزالة أدمن (أوامر مباشرة من أزرار السكربت)
      if (data.type === "makeadmin" || data.type === "demote") {
        if (!session.isOwner) { reply(webSocket, { error: "not_allowed" }); return; }
        const targetName = String(data.target || "").trim().slice(0, MAX_USERNAME_LEN);
        const t = targetName.toLowerCase();
        if (!targetName) return;
        if (t === this.ownerLower()) { reply(webSocket, { type: "system", message: "لا يمكن تطبيق هذا الأمر على المالك." }); return; }
        if (data.type === "makeadmin") {
          const rank = [1, 2, 3].includes(Number(data.rank)) ? Number(data.rank) : 1;
          const raw = randomToken();
          this.adminTokens.set(t, { token: shiftAdminToken(raw, this.getSalt()) + rank, rank });
          this.admins.set(t, rank);
          await this.saveTokens();
          await this.saveAdmins();
          this.pushRole(t, targetName);
          reply(webSocket, { type: "admin_token", target: targetName, rank, raw });
          reply(webSocket, { type: "system", message: "تم تعيين " + targetName + " أدمن رتبة " + rank + ". أرسل التوكن الظاهر له." });
        } else {
          this.admins.delete(t);
          this.adminTokens.delete(t);
          await this.saveTokens();
          await this.saveAdmins();
          this.pushRole(t, targetName);
          reply(webSocket, { type: "system", message: "تمت إزالة " + targetName + " من الأدمنز." });
        }
        return;
      }

      // رسائل وسائط (صورة / صوتية)
      if (data.type === "media") {
        if (!session.username) { reply(webSocket, { error: "no_username" }); return; }
        const kind = data.kind === "voice" ? "voice" : "image";
        const assetId = /^\d{1,20}$/.test(String(data.assetId || "")) ? String(data.assetId) : null;
        const url = isAllowedUrl(String(data.url || "")) ? String(data.url) : null;
        if (!assetId && !url) { reply(webSocket, { error: "media_invalid" }); return; }
        if (kind === "image" && VIDEO_RE.test(url || "")) { reply(webSocket, { error: "media_invalid" }); return; }
        if (!this.checkRateLimit(session)) { reply(webSocket, { error: "rate_limited" }); return; }
        const w = kind === "image" ? Math.min(2000, Math.max(0, Number(data.w) || 0)) : 0;
        const h = kind === "image" ? Math.min(2000, Math.max(0, Number(data.h) || 0)) : 0;
        const msg = {
          id: Date.now().toString(36) + Math.random().toString(36).slice(2, 10),
          type: "media", username: session.username, role: this.roleLabel(session),
          kind, url, assetId, w, h, created_at: Date.now(), serverId: session.serverId,
        };
        if (!session.isOwner && this.gmuted.has(session.username.toLowerCase())) {
          reply(webSocket, { ...msg });
          return;
        }
        this.messages.push(msg);
        if (this.messages.length > HISTORY_LIMIT) this.messages.shift();
        this.deliver(session, msg, null);
        return;
      }

      if (typeof data.message === "string") {
        const rawMessage = data.message.slice(0, MAX_MESSAGE_LEN);
        const lowerMsg = rawMessage.toLowerCase();

        const isKick = lowerMsg.startsWith("/kick");
        const isBan = lowerMsg.startsWith("/ban") && !lowerMsg.startsWith("/banned");
        const isUnban = lowerMsg.startsWith("/unban");
        const isList = lowerMsg.startsWith("/list") || lowerMsg.startsWith("/users");
        const isKickAll = lowerMsg.startsWith("/kickall");
        const isMakeAdmin = lowerMsg.startsWith("/makeadmin");
        const isDemote = lowerMsg.startsWith("/demote");
        const isGMute = lowerMsg.startsWith("/gmute");
        const isGUnmute = lowerMsg.startsWith("/gunmute");

        if (isMakeAdmin || isDemote || isGMute || isGUnmute) {
          if (!session.isOwner) { reply(webSocket, { error: "not_allowed" }); return; }
          if (isMakeAdmin) {
            const parts = rawMessage.slice(10).trim().split(/\s+/).filter(Boolean);
            if (!parts[0] || ![1, 2, 3].includes(Number(parts[1]))) {
              reply(webSocket, { type: "system", message: "الصيغة: /makeadmin <الاسم> <1-3>" });
              return;
            }
            data = { type: "makeadmin", target: parts[0], rank: Number(parts[1]) };
          } else if (isDemote) {
            const targetName = rawMessage.slice(7).trim().split(/\s+/).filter(Boolean)[0];
            if (!targetName) { reply(webSocket, { type: "system", message: "الصيغة: /demote <الاسم>" }); return; }
            data = { type: "demote", target: targetName };
          } else {
            const cmdLen = isGMute ? 6 : 8;
            const targetName = rawMessage.slice(cmdLen).trim().split(/\s+/).filter(Boolean)[0];
            if (!targetName) { reply(webSocket, { type: "system", message: "الصيغة: /gmute أو /gunmute <الاسم>" }); return; }
            const shownName = (this.findExact(targetName) || {}).username || targetName;
            const t = shownName.toLowerCase();
            if (t === this.ownerLower()) { reply(webSocket, { type: "system", message: "لا يمكن تطبيق هذا الأمر على المالك." }); return; }
            if (isGMute) {
              this.gmuted.add(t); await this.saveGmuted();
              reply(webSocket, { type: "system", message: "تم كتم " + shownName + " للجميع." });
            } else {
              this.gmuted.delete(t); await this.saveGmuted();
              reply(webSocket, { type: "system", message: "تم إلغاء الكتم العام عن " + shownName + "." });
            }
            return;
          }
          // إعادة التوجيه لمعالج makeadmin/demote أعلاه
          if (data.type === "makeadmin" || data.type === "demote") {
            const t = String(data.target).toLowerCase();
            if (t === this.ownerLower()) { reply(webSocket, { type: "system", message: "لا يمكن تطبيق هذا الأمر على المالك." }); return; }
            if (data.type === "makeadmin") {
              const rank = Number(data.rank);
              const raw = randomToken();
              this.adminTokens.set(t, { token: shiftAdminToken(raw, this.getSalt()) + rank, rank });
              this.admins.set(t, rank);
              await this.saveTokens(); await this.saveAdmins();
              this.pushRole(t, data.target);
              reply(webSocket, { type: "admin_token", target: data.target, rank, raw });
              reply(webSocket, { type: "system", message: "تم تعيين " + data.target + " أدمن رتبة " + rank + ". أرسل التوكن الظاهر له." });
            } else {
              this.admins.delete(t); this.adminTokens.delete(t);
              await this.saveTokens(); await this.saveAdmins();
              this.pushRole(t, data.target);
              reply(webSocket, { type: "system", message: "تمت إزالة " + data.target + " من الأدمنز." });
            }
          }
          return;
        }

        if (isList) {
          const actorRank = this.rankOfSession(session);
          if (actorRank < 1) { reply(webSocket, { error: "not_allowed" }); return; }
          const list = [];
          for (const [, s] of this.sessions.entries()) {
            if (s.username && this.canDeliver(s, session)) {
              let entry = s.username;
              if (s.displayName && s.displayName !== s.username) entry += " [" + s.displayName + "]";
              if (s.userId) entry += " #" + s.userId;
              const r = this.rankOfSession(s);
              if (r === 99) entry += " (Owner)";
              else if (r >= 1) entry += " (ادمن رتبة " + r + ")";
              list.push(entry);
            }
          }
          reply(webSocket, { type: "system", message: list.length > 0 ? "المتصلون (" + list.length + "): " + list.join(" | ") : "لا أحد متصل حاليًا." });
          return;
        }

        if (isKickAll) {
          if (!session.isOwner) { reply(webSocket, { error: "not_allowed" }); return; }
          const reason = rawMessage.slice(8).trim() || KICK_MESSAGE;
          let count = 0;
          for (const [ws, s] of this.sessions.entries()) {
            if (ws === webSocket || !s.username) continue;
            try {
              ws.send(JSON.stringify({ error: "kicked", target: s.username, reason, style: "kick" }));
              count++;
            } catch (e) {}
          }
          reply(webSocket, { type: "system", message: "تم إرسال أمر الطرد لـ " + count + " لاعب." });
          return;
        }

        if (isKick || isBan || isUnban) {
          const actorRank = this.rankOfSession(session);
          if (isBan || isUnban) {
            if (!session.isOwner) { reply(webSocket, { error: "not_allowed" }); return; }
          } else if (actorRank < 1) {
            reply(webSocket, { error: "not_allowed" });
            return;
          }

          const cmdLen = isKick ? 5 : isBan ? 4 : 6;
          const rest = rawMessage.slice(cmdLen).trim();
          const parts = rest.split(/\s+/).filter(Boolean);
          const targetName = parts[0];
          const reasonText = parts.slice(1).join(" ");
          if (!targetName) {
            reply(webSocket, { type: "system", message: "الصيغة: /kick <الاسم> <السبب اختياري> — الأدمنز يقدرون يطردون بس اللي رتبهم أقل\n/list لعرض المتصلين" });
            return;
          }

          const targetLower = targetName.toLowerCase();

          if (isUnban) {
            this.bannedUsers.delete(targetLower);
            await this.saveBanned();
            reply(webSocket, { type: "system", message: "تم فك الحظر عن " + targetName });
            return;
          }

          const finalReason = reasonText || KICK_MESSAGE;
          const found = this.findSessionsByTarget(targetName);
          const matches = found.filter((m) => m.ws !== webSocket && this.canKick(session, m.session));

          if (found.length > 0 && matches.length === 0) {
            reply(webSocket, { error: "not_allowed" });
            return;
          }

          if (isBan) {
            if (matches.length > 0) {
              for (const m of matches) if (!m.session.isOwner) this.bannedUsers.add(m.session.username.toLowerCase());
            } else if (targetLower !== this.ownerLower()) {
              this.bannedUsers.add(targetLower);
            }
            await this.saveBanned();
          }

          if (matches.length === 0) {
            reply(webSocket, { type: "system", message: isBan ? "تم حظر " + targetName + " (غير متصل حاليًا)." : "اللاعب " + targetName + " غير متصل حاليًا. استخدم /list لعرض المتصلين." });
            return;
          }

          const style = session.isOwner ? (isBan ? "ban" : "kick") : "plain";
          for (const m of matches) {
            reply(m.ws, { error: "kicked", target: m.session.username, reason: finalReason, style });
            try { m.ws.close(); } catch (e) {}
          }
          const names = matches.map((m) => m.session.username).join(", ");
          reply(webSocket, { type: "system", message: (isBan ? "تم حظر: " : "تم طرد: ") + names + (reasonText ? " — السبب: " + reasonText : "") });
          return;
        }

        if (lowerMsg.startsWith("/help")) {
          const r = this.rankOfSession(session);
          reply(webSocket, {
            type: "system",
            message: r === 99
              ? "الأوامر: /kick /ban /unban /kickall /list /makeadmin <اسم> <1-3> /demote /gmute /gunmute"
              : r >= 1
              ? "أمرك المتاح: /kick <اسم> — تقدر تطرد اللي رتبهم أقل منك بس"
              : "ما عندك صلاحيات إدارية.",
          });
          return;
        }

        if (!session.username) { reply(webSocket, { error: "no_username" }); return; }
        if (this.containsLink(rawMessage)) { reply(webSocket, { error: "links_not_allowed" }); return; }
        if (!this.checkRateLimit(session)) { reply(webSocket, { error: "rate_limited" }); return; }

        const msg = {
          id: Date.now().toString(36) + Math.random().toString(36).slice(2, 10),
          type: "message", username: session.username, message: rawMessage,
          role: this.roleLabel(session), created_at: Date.now(), serverId: session.serverId,
        };

        if (!session.isOwner && this.gmuted.has(session.username.toLowerCase())) {
          reply(webSocket, { type: "message", ...msg });
          return;
        }

        this.messages.push(msg);
        if (this.messages.length > HISTORY_LIMIT) this.messages.shift();
        this.deliver(session, { type: "message", ...msg }, null);
      }
    });

    webSocket.addEventListener("close", () => { this.removeSession(webSocket); });
    webSocket.addEventListener("error", () => { this.removeSession(webSocket); });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/script" || url.pathname === "/chat.lua") return serveScript();
    const id = env.CHAT_ROOM.idFromName("global-room");
    const stub = env.CHAT_ROOM.get(id);
    return stub.fetch(request);
  },
};
