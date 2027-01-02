import { DurableObject } from "cloudflare:workers";

export const KICK_MESSAGE = "تم طردك بسبب مخالفة قوانين الشات";
const HISTORY_LIMIT = 30;
const MAX_REPORTS = 200;
const RATE_LIMIT_PER_USER = 15;
const RATE_LIMIT_WINDOW_MS = 10000;
const PING_INTERVAL_MS = 25000;
const STALE_MS = 70000;
const MAX_NAME_LEN = 32;
const MAX_MESSAGE_LEN = 300;
const MAX_BIO_LEN = 150;
const MAX_PACKET_LEN = 4000;
const MAX_URL_LEN = 500;
const BAN_DELAY_MS = 8000;
const KICK_CLOSE_MS = 15000;
const HIDE_AFTER_REPORTS = 3;
const SONG_DAILY_LIMIT = 5;
const MAX_SONGS = 400;
const MAX_TITLE_LEN = 50;
const MAX_DESC_LEN = 200;
const FRAMES = ["ghurab", "gold", "frost"];
const NAME_RULE = /^[A-Za-z0-9_]{3,20}$/;
const MEDIA_TYPES = { image: /\.(png|jpe?g)$/i, audio: /\.(mp3|ogg|wav)$/i };
const MEDIA_HOSTS_DEFAULT = "files.catbox.moe,litter.catbox.moe,cdn.discordapp.com,media.discordapp.net,i.ibb.co,i.imgur.com";
const STATUSES = ["متصل", "مشغول", "غير ظاهر"];
const GRANTS = ["makeadmin", "demote", "vip", "unvip"];
const REPORT_KINDS = ["text", "image", "audio", "avatar", "bio", "song"];
const COMMANDS = ["help", "list", "users", "kick", "kickall", "ban", "unban", "gmute", "gunmute", "makeadmin", "makeadmin1", "makeadmin2", "makeadmin3", "demote", "vip", "unvip"];
const ADMIN_TAIL = "mamamamamammmamalllllllllllllllll";
const TOKEN_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ĵìþŵĝ";

const PANEL_PASS = "MLT15.9VersonASRT23.7719.34Galaxy";
const PAGE = 20;
const MAX_PINNED = 5;
const UNITS = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 };
const ACTIONS = {
  kick: "طرد",
  ban: "حظر",
  unban: "فك الحظر",
  mute: "كتم",
  unmute: "فك الكتم",
  delete: "حذف رسالة",
  clearprofile: "حذف صورة ونبذة",
};
export const EXTRA_ACTIONS = {
  frameban: "منع الإطارات",
  frameunban: "السماح بالإطارات",
  delsong: "حذف أغنية",
  makeadmin: "تعيين أدمن",
  demote: "إزالة أدمن",
  vip: "منح VIP",
  unvip: "إزالة VIP",
};

const SCRIPT_SOURCES = [
  "https://raw.githubusercontent.com/Hussein516/Script/main/Idk",
  "https://cdn.jsdelivr.net/gh/Hussein516/Script@main/Idk",
];

const EMBEDDED_SCRIPT_FALLBACK = "warn('[Chat] فشل تحميل السكربت من Worker')\n";

export function reply(ws, payload) {
  try {
    ws.send(JSON.stringify(payload));
  } catch (e) {}
}

function shut(ws) {
  try {
    ws.close();
  } catch (e) {}
}

function pad(prefix, n) {
  return prefix + String(n).padStart(10, "0");
}

function toMs(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "inf") return 0;
  const m = v.match(/^(\d+)\s*([smhdw])$/);
  return m && Number(m[1]) > 0 ? Number(m[1]) * UNITS[m[2]] : null;
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function maskName(name) {
  return String(name).slice(0, 3) + "***";
}

function today() {
  return new Date(Date.now() + 3 * 36e5).toISOString().slice(0, 10);
}

function shiftDigits(text) {
  return text.replace(/[0-9]/g, (d) => String((Number(d) + 1) % 10));
}

function ownerTransform(raw) {
  return shiftDigits(raw) + "NH";
}

function adminTransform(raw, rank) {
  let index = 0;
  const mixed = (shiftDigits(raw) + ADMIN_TAIL).replace(/[A-Za-z]/g, (c) => {
    if (index++ % 2 === 0) return c;
    const start = c <= "Z" ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - start + 1) % 26) + start);
  });
  return mixed + rank;
}

async function sha256(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken() {
  const values = crypto.getRandomValues(new Uint32Array(40));
  return Array.from(values, (v) => TOKEN_CHARS[v % TOKEN_CHARS.length]).join("");
}

async function serveScript() {
  const headers = {
    "content-type": "text/plain; charset=utf-8",
    "access-control-allow-origin": "*",
  };
  for (const url of SCRIPT_SOURCES) {
    try {
      const res = await fetch(url, {
        cf: { cacheTtl: 60, cacheEverything: true },
        headers: { "User-Agent": "Cloudflare-Worker-Proxy/1.0" },
      });
      if (res.ok) {
        const text = await res.text();
        if (text && text.length > 100) {
          return new Response(text, { status: 200, headers: { ...headers, "cache-control": "public, max-age=60" } });
        }
      }
    } catch (e) {}
  }
  return new Response(EMBEDDED_SCRIPT_FALLBACK, { status: 200, headers });
}

export class ChatRoom extends DurableObject {
  constructor(state, env) {
    super(state, env);
    this.env = env;
    this.sessions = new Map();
    this.messages = [];
    this.bannedUsers = new Set();
    this.gmuted = new Set();
    this.ranks = {};
    this.until = {};
    this.muteUntil = {};
    this.reports = [];
    this.pinned = [];
    this.vips = new Set();
    this.frames = {};
    this.frameBans = {};
    this.songs = new Map();
    this.songSeq = 10000;
    this.panels = new Set();
    this.seq = 0;
    this.lseq = 0;
    this.pingTimer = null;
    this.ready = this.loadState();
  }

  async loadState() {
    const get = async (key, fallback) => (await this.ctx.storage.get(key)) || fallback;
    this.bannedUsers = new Set((await get("banned", [])).map((u) => String(u).toLowerCase()));
    this.gmuted = new Set((await get("gmuted", [])).map((u) => String(u).toLowerCase()));
    this.ranks = await get("ranks", {});
    this.until = await get("until", {});
    this.muteUntil = await get("muteUntil", {});
    this.reports = await get("reports", []);
    for (const r of this.reports) r.id ||= crypto.randomUUID();
    this.pinned = await get("pinned", []);
    this.vips = new Set(await get("vips", []));
    this.frames = await get("frames", {});
    this.frameBans = await get("frameBans", {});
    this.songSeq = await get("songSeq", 10000);
    const stored = await this.ctx.storage.list({ prefix: "song:" });
    this.songs = new Map([...stored.values()].map((song) => [song.id, song]));
    this.seq = await get("seq", 0);
    this.lseq = await get("lseq", 0);
  }

  async saveKey(key, value) {
    try {
      await this.ctx.storage.put(key, value);
    } catch (e) {}
  }

  async saveBanned() {
    await this.saveKey("banned", Array.from(this.bannedUsers));
    await this.saveKey("until", this.until);
  }

  async saveMuted() {
    await this.saveKey("gmuted", Array.from(this.gmuted));
    await this.saveKey("muteUntil", this.muteUntil);
  }

  async saveReports() {
    await this.saveKey("reports", this.reports);
    this.changed();
  }

  async saveVips() {
    await this.saveKey("vips", Array.from(this.vips));
    await this.saveKey("frames", this.frames);
  }

  changed() {
    for (const ws of this.panels) reply(ws, { type: "changed" });
  }

  async persist(msg) {
    this.seq += 1;
    await this.ctx.storage.put({ [pad("m:", this.seq)]: msg, seq: this.seq });
    this.changed();
  }

  async record(entry) {
    this.lseq += 1;
    await this.ctx.storage.put({
      [pad("l:", this.lseq)]: { at: Date.now(), ...entry },
      lseq: this.lseq,
    });
    this.changed();
  }

  panelUser(d) {
    return d.key === (this.env.PANEL_PASSWORD || PANEL_PASS) ? "المالك" : null;
  }

  panelSession(ws) {
    const gone = () => this.panels.delete(ws);
    ws.addEventListener("close", gone);
    ws.addEventListener("error", gone);
    ws.addEventListener("message", async (event) => {
      let d;
      try {
        d = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      await this.ready;
      const by = d ? this.panelUser(d) : null;
      if (!by) return reply(ws, { type: "denied" });
      this.panels.add(ws);
      await this.prune();
      if (d.action === "punish") {
        reply(ws, { type: "result", ...(await this.punish(d, by)) });
      } else if (d.action === "dismiss") {
        const report = this.reports.find((r) => r.id === d.reportId);
        this.reports = this.reports.filter((r) => r.id !== d.reportId);
        await this.saveReports();
        if (report) {
          await this.record({
            action: "تجاهل بلاغ",
            target: report.target,
            by,
            source: "الموقع",
            message: report.text,
            link: report.link,
          });
        }
        reply(ws, { type: "result", ok: true, msg: "تم إغلاق البلاغ" });
      } else if (d.action === "export") {
        const messages = await this.ctx.storage.list({ prefix: "m:" });
        const log = await this.ctx.storage.list({ prefix: "l:" });
        reply(ws, {
          type: "export",
          messages: [...messages.values()],
          log: [...log.values()],
        });
      } else {
        const pages = Math.max(1, Math.ceil(this.seq / PAGE));
        const page = Math.min(pages, Math.max(1, Math.floor(Number(d.page)) || pages));
        const messages = await this.ctx.storage.list({
          start: pad("m:", (page - 1) * PAGE + 1),
          end: pad("m:", page * PAGE + 1),
        });
        const log = await this.ctx.storage.list({
          prefix: "l:",
          reverse: true,
          limit: 200,
        });
        reply(ws, {
          type: "state",
          asked: d.page,
          page,
          pages,
          messages: [...messages.values()],
          reports: [...this.reports].reverse(),
          log: [...log.values()],
        });
      }
    });
  }

  async punish(d, by) {
    const kind = d.kind;
    if (Object.hasOwn(EXTRA_ACTIONS, kind)) return this.extraAction(d, by);
    const name = String(d.target || "").trim();
    const lower = name.toLowerCase();
    const why = String(d.reason || "").trim().slice(0, 200) || KICK_MESSAGE;
    const fail = (msg) => ({ ok: false, msg });
    const timed = kind === "ban" || kind === "mute";
    const ms = timed ? toMs(d.duration) : 0;

    if (!Object.hasOwn(ACTIONS, kind)) return fail("أمر غير معروف");
    if (kind === "delete" && !d.messageId) return fail("حدد رسالة أولاً");
    if (kind !== "delete" && !name) return fail("حدد رسالة أو اكتب اسم المستخدم");
    if (this.isOwnerName(lower) && ["kick", "ban", "mute"].includes(kind)) {
      return fail("لا يمكن معاقبة المالك");
    }
    if (ms === null) return fail("مدة غير صحيحة، استخدم 1m أو 1h أو 1d أو 1w أو inf");

    const message = String(d.message || this.lastMessage(name)).slice(0, 300);
    const online = this.online(name);
    let msg;

    if (kind === "kick") {
      if (!online.length) return fail(name + " غير متصل حالياً");
      this.kickList(online, why, "kick");
      msg = "تم طرد " + name;
    } else if (kind === "ban") {
      this.bannedUsers.add(lower);
      if (ms) this.until[lower] = Date.now() + ms;
      else delete this.until[lower];
      await this.saveBanned();
      this.kickList(online, why, "ban");
      msg = "تم حظر " + name + (online.length ? "" : " (غير متصل الآن)");
    } else if (kind === "unban") {
      if (!this.bannedUsers.delete(lower)) return fail(name + " غير محظور");
      delete this.until[lower];
      await this.saveBanned();
      msg = "تم فك الحظر عن " + name;
    } else if (kind === "mute") {
      this.gmuted.add(lower);
      if (ms) this.muteUntil[lower] = Date.now() + ms;
      else delete this.muteUntil[lower];
      await this.saveMuted();
      for (const [ws] of online) {
        reply(ws, { type: "system", message: "تم كتمك، السبب: " + why });
      }
      msg = "تم كتم " + name;
    } else if (kind === "unmute") {
      if (!this.gmuted.delete(lower)) return fail(name + " غير مكتوم");
      delete this.muteUntil[lower];
      await this.saveMuted();
      msg = "تم فك الكتم عن " + name;
    } else if (kind === "delete") {
      this.removeMessage(String(d.messageId));
      msg = "تم حذف الرسالة من الشات";
    } else {
      await this.clearProfile(name);
      msg = "تم حذف صورة ونبذة " + name;
    }

    if (d.reportId && !kind.startsWith("un")) {
      this.reports = this.reports.filter((r) => r.id !== d.reportId);
      await this.saveReports();
    }

    await this.record({
      action: ACTIONS[kind],
      target: name,
      by,
      source: "الموقع",
      reason: timed || kind === "kick" ? why : "",
      duration: timed ? d.duration : "",
      message,
      link: String(d.link || "").slice(0, MAX_URL_LEN),
    });
    return { ok: true, msg };
  }

  async promote(ws, s, level) {
    const lower = s.username.toLowerCase();
    const token = randomToken();
    this.ranks[lower] = { rank: level, hash: await sha256(adminTransform(token, level)) };
    await this.saveKey("ranks", this.ranks);
    s.rank = level;
    reply(ws, { type: "admin_token", token, rank: level });
    this.pushRole(ws, s);
  }

  async demote(name) {
    delete this.ranks[name.toLowerCase()];
    await this.saveKey("ranks", this.ranks);
    for (const [ws, s] of this.online(name)) {
      s.rank = 0;
      this.pushRole(ws, s);
    }
  }

  async setVip(name, on) {
    const lower = name.toLowerCase();
    if (on) {
      this.vips.add(lower);
    } else {
      if (!this.vips.delete(lower)) return false;
      delete this.frames[lower];
    }
    await this.saveVips();
    this.pushCosmetics(this.online(name)[0]?.[1].username || name);
    for (const [ws] of this.online(name)) {
      reply(ws, { type: "system", message: on ? "تم منحك VIP." : "تمت إزالة VIP منك." });
    }
    return true;
  }

  async grant(d, by) {
    const kind = d.kind;
    const name = String(d.target || "").trim();
    const lower = name.toLowerCase();
    const fail = (msg) => ({ ok: false, msg });
    if (!NAME_RULE.test(name)) return fail("اكتب اسم المستخدم كما هو في روبلوكس");
    const online = this.online(name);
    if (this.isOwnerName(lower) || online.some(([, x]) => x.isOwner)) return fail("المالك لا يحتاج إلى هذا الأمر");
    let msg;
    let extra = "";

    if (kind === "makeadmin") {
      const level = Number(d.rank);
      if (![1, 2, 3].includes(level)) return fail("اختر رتبة من 1 إلى 3");
      if (online.length !== 1) return fail(online.length ? "أكثر من شخص متصل بالاسم نفسه" : "يجب أن يكون الشخص متصلًا ليستلم ملف الأدمن");
      await this.promote(online[0][0], online[0][1], level);
      extra = " رتبة " + level;
      msg = "تم تعيين " + name + " أدمن" + extra;
    } else if (kind === "demote") {
      if (!this.ranks[lower]) return fail(name + " ليس أدمن");
      await this.demote(name);
      msg = "تمت إزالة " + name + " من الأدمنية";
    } else if (kind === "vip") {
      await this.setVip(name, true);
      msg = "أصبح " + name + " عضو VIP";
    } else {
      if (!(await this.setVip(name, false))) return fail(name + " ليس VIP");
      msg = "تمت إزالة VIP من " + name;
    }

    await this.record({ action: EXTRA_ACTIONS[kind] + extra, target: name, by, source: "الموقع" });
    return { ok: true, msg };
  }

  async extraAction(d, by) {
    const kind = d.kind;
    if (GRANTS.includes(kind)) return this.grant(d, by);
    const name = String(d.target || "").trim();
    const lower = name.toLowerCase();
    const why = String(d.reason || "").trim().slice(0, 200);
    const fail = (msg) => ({ ok: false, msg });
    let msg;
    let message = "";

    if (kind === "delsong") {
      const song = this.songs.get(Number(d.songId));
      if (!song) return fail("حدد بلاغ أغنية أولاً");
      message = song.title;
      await this.removeSong(song.id);
      msg = "تم حذف الأغنية";
    } else {
      if (!name) return fail("حدد رسالة أو اكتب اسم المستخدم");
      if (this.isOwnerName(lower)) return fail("لا يمكن معاقبة المالك");
      if (kind === "frameban") {
        const ms = toMs(d.duration);
        if (ms === null) return fail("مدة غير صحيحة، استخدم 1m أو 1h أو 1d أو 1w أو inf");
        this.frameBans[lower] = ms ? Date.now() + ms : 0;
        delete this.frames[lower];
        for (const [ws] of this.online(name)) {
          reply(ws, { type: "system", message: "تمت إزالة إطارك ومنعك من الإطارات" + (why ? "، السبب: " + why : "") });
        }
        msg = "تم منع " + name + " من الإطارات";
      } else {
        if (this.frameBans[lower] === undefined) return fail(name + " غير ممنوع من الإطارات");
        delete this.frameBans[lower];
        msg = "تم السماح لـ " + name + " بالإطارات";
      }
      await this.saveKey("frameBans", this.frameBans);
      await this.saveKey("frames", this.frames);
      this.pushCosmetics(name);
    }

    if (d.reportId && kind !== "frameunban") {
      this.reports = this.reports.filter((r) => r.id !== d.reportId);
      await this.saveReports();
    }

    await this.record({
      action: EXTRA_ACTIONS[kind],
      target: name,
      by,
      source: "الموقع",
      reason: why,
      duration: kind === "frameban" ? d.duration : "",
      message,
      link: String(d.link || "").slice(0, MAX_URL_LEN),
    });
    return { ok: true, msg };
  }

  async prune() {
    const now = Date.now();
    for (const [name, end] of Object.entries(this.until)) {
      if (this.bannedUsers.has(name) && now < end) continue;
      this.bannedUsers.delete(name);
      delete this.until[name];
      await this.saveBanned();
    }
    for (const [name, end] of Object.entries(this.muteUntil)) {
      if (this.gmuted.has(name) && now < end) continue;
      this.gmuted.delete(name);
      delete this.muteUntil[name];
      await this.saveMuted();
    }
    for (const [name, end] of Object.entries(this.frameBans)) {
      if (end === 0 || now < end) continue;
      delete this.frameBans[name];
      await this.saveKey("frameBans", this.frameBans);
    }
  }

  isVip(name) {
    const lower = String(name || "").toLowerCase();
    return this.isOwnerName(lower) || this.vips.has(lower);
  }

  frameBlocked(lower) {
    const end = this.frameBans[lower];
    return end !== undefined && (end === 0 || Date.now() < end);
  }

  cosmetics(name) {
    const lower = String(name || "").toLowerCase();
    const vip = this.isVip(lower);
    return { vip, frame: vip && !this.frameBlocked(lower) ? this.frames[lower] || "" : "" };
  }

  pushCosmetics(name) {
    this.broadcast({ type: "cosmetics", username: name, ...this.cosmetics(name) });
  }

  containsLink(text) {
    if (!text) return false;
    return /(?:https?:\/\/|www\.)\S+|\bdiscord\.gg\/\S+|\b(?:t\.me|telegram\.me)\/\S+/i.test(text);
  }

  cleanSrc(raw, kind) {
    const value = String(raw || "").trim();
    if (/^\d{3,20}$/.test(value)) return value;
    let url;
    try {
      url = new URL(value);
    } catch (e) {
      return "";
    }
    const hosts = String(this.env.MEDIA_HOSTS || MEDIA_HOSTS_DEFAULT)
      .split(",")
      .map((h) => h.trim().toLowerCase());
    if (url.protocol !== "https:" || !hosts.includes(url.hostname)) return "";
    if (!MEDIA_TYPES[kind].test(url.pathname) || url.href.length > MAX_URL_LEN) return "";
    return url.href;
  }

  cleanMedia(media) {
    if (!media || (media.kind !== "image" && media.kind !== "audio")) return null;
    const src = this.cleanSrc(media.src, media.kind);
    if (!src) return null;
    if (media.kind === "audio") return { kind: "audio", src };
    const size = (v) => Math.min(4096, Math.max(16, Math.floor(Number(v)) || 256));
    return { kind: "image", src, w: size(media.w), h: size(media.h) };
  }

  ownerName() {
    return this.env.OWNER_USERNAME || "maalek_1234,haAaiderz";
  }

  isOwnerName(lower) {
    return this.ownerName()
      .split(",")
      .some((n) => n.trim().toLowerCase() === lower);
  }

  shownName(name) {
    return this.isOwnerName(String(name).toLowerCase()) ? maskName(name) : name;
  }

  isOwnerToken(raw) {
    const secret = String(this.env.OWNER_TOKEN || "").normalize("NFC");
    if (secret.length < 20 || typeof raw !== "string") return false;
    return ownerTransform(raw.trim()).normalize("NFC") === secret;
  }

  rankOf(session) {
    return session.isOwner ? 4 : session.rank;
  }

  roleOf(session) {
    const rank = this.rankOf(session);
    return rank === 4 ? "owner" : rank > 0 ? "admin" : "member";
  }

  canAct(actor, target) {
    const rank = this.rankOf(actor);
    return rank === 4 || rank > this.rankOf(target);
  }

  reach(a, b) {
    return a === b || (a.scope === "global" && b.scope === "global") || (a.room !== "" && a.room === b.room);
  }

  joined() {
    return [...this.sessions].filter(([, s]) => s.username);
  }

  online(name) {
    const lower = String(name || "").toLowerCase();
    return this.joined().filter(([, s]) => s.username.toLowerCase() === lower);
  }

  kickList(list, reason, style) {
    for (const [ws, s] of list) {
      reply(ws, { error: "kicked", target: s.username, reason, style });
      s.dead = true;
      setTimeout(() => {
        shut(ws);
        this.removeSession(ws);
      }, KICK_CLOSE_MS);
    }
  }

  lastMessage(name) {
    const lower = String(name || "").toLowerCase();
    const found = [...this.messages].reverse().find((m) => m.username.toLowerCase() === lower);
    return found ? found.message || found.media?.src || "" : "";
  }

  removeSession(ws) {
    const s = this.sessions.get(ws);
    if (!s) return;
    this.sessions.delete(ws);
    if (s.username) this.broadcast({ type: "leave", username: s.username }, s);
  }

  broadcast(payload, from, excludeWs) {
    const text = JSON.stringify(payload);
    for (const [ws, s] of this.joined()) {
      if (ws === excludeWs || (from && !this.reach(from, s))) continue;
      try {
        ws.send(text);
      } catch (e) {
        shut(ws);
        this.removeSession(ws);
      }
    }
  }

  pushRole(ws, s) {
    const role = this.roleOf(s);
    const rank = this.rankOf(s);
    reply(ws, { type: "role", role, rank });
    this.broadcast({ type: "role_update", username: s.username, role, rank }, s);
  }

  removeMessage(id) {
    if (!id) return;
    this.messages = this.messages.filter((m) => m.id !== id);
    if (this.pinned.some((p) => p.id === id)) {
      this.pinned = this.pinned.filter((p) => p.id !== id);
      this.saveKey("pinned", this.pinned);
      this.broadcast({ type: "pinned_update", pinned: this.pinned });
    }
    this.broadcast({ type: "delete", id });
  }

  startPing() {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => {
      if (this.sessions.size === 0) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
        return;
      }
      const now = Date.now();
      for (const [ws, s] of [...this.sessions]) {
        if (now - s.lastSeen > STALE_MS) {
          shut(ws);
          this.removeSession(ws);
        } else {
          reply(ws, { type: "ping", t: now });
        }
      }
    }, PING_INTERVAL_MS);
  }

  checkRateLimit(session) {
    const now = Date.now();
    if (now - session.rateReset > RATE_LIMIT_WINDOW_MS) {
      session.rateCount = 0;
      session.rateReset = now;
    }
    session.rateCount++;
    return session.rateCount <= RATE_LIMIT_PER_USER;
  }

  allowed(ws, s, body) {
    if (this.containsLink(body)) {
      reply(ws, { error: "links_not_allowed" });
      return false;
    }
    if (!this.checkRateLimit(s)) {
      reply(ws, { error: "rate_limited" });
      return false;
    }
    return true;
  }

  findSessionsByTarget(targetName) {
    const target = String(targetName || "").toLowerCase().trim();
    if (!target) return [];
    const matches = [];
    for (const [ws, s] of this.joined()) {
      const uname = s.username.toLowerCase();
      const dname = s.displayName.toLowerCase();
      const isExact = uname === target || s.userId === target;
      const isPartial = uname.startsWith(target) || dname.startsWith(target);
      if (isExact || isPartial) matches.push({ ws, session: s, exact: isExact });
    }
    const exact = matches.filter((m) => m.exact);
    return exact.length ? exact : matches;
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const path = url.pathname;
    const panelKey = this.env.PANEL_KEY || "";
    const keyOk = panelKey !== "" && url.searchParams.get("key") === panelKey;
    const textHeaders = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };

    if (path === "/reports") {
      if (!keyOk) return new Response("Not found", { status: 404 });
      const lines = ["Reports: " + this.reports.length, ""];
      for (const r of this.reports.slice().reverse()) {
        lines.push(
          "[" + new Date(r.at).toISOString() + "] " + r.reporter + " -> " + r.target + " : " +
            String(r.text).replace(/\s+/g, " ") + (r.reason ? " | " + String(r.reason).replace(/\s+/g, " ") : "") +
            (r.link ? " | " + r.link : "")
        );
      }
      return new Response(lines.join("\n"), { status: 200, headers: textHeaders });
    }

    if (path === "/reset-bans" || path === "/clear-banned") {
      if (!keyOk) return new Response("Not found", { status: 404 });
      const count = this.bannedUsers.size;
      this.bannedUsers.clear();
      this.until = {};
      await this.saveBanned();
      return new Response("Bans reset: " + count, { status: 200, headers: textHeaders });
    }

    if (request.headers.get("Upgrade") === "websocket" && path === "/panel-ws") {
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      this.panelSession(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.headers.get("Upgrade") === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      this.handleSession(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response(
      JSON.stringify({
        status: "active",
        online: this.joined().length,
        cachedMessages: this.messages.length,
        banned: this.bannedUsers.size,
        songs: this.songs.size,
        users: this.joined().map(([, s]) => this.shownName(s.username)),
        time: new Date().toISOString(),
      }),
      { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }
    );
  }

  handleSession(ws) {
    ws.accept();
    const session = {
      username: null,
      displayName: "",
      userId: "",
      isOwner: false,
      rank: 0,
      scope: "global",
      room: "",
      keyHash: "",
      avatar: "",
      rateCount: 0,
      rateReset: Date.now(),
      lastSeen: Date.now(),
      queue: Promise.resolve(),
      dead: false,
    };
    this.sessions.set(ws, session);
    this.startPing();

    ws.addEventListener("message", (event) => {
      session.lastSeen = Date.now();
      if (typeof event.data !== "string" || event.data.length > MAX_PACKET_LEN) return;
      let data;
      try {
        data = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      if (!data || typeof data !== "object") return;
      session.queue = session.queue
        .then(async () => {
          if (session.dead) return;
          await this.ready;
          await this.prune();
          await this.handle(ws, session, data);
        })
        .catch(() => {});
    });

    ws.addEventListener("close", () => this.removeSession(ws));
    ws.addEventListener("error", () => this.removeSession(ws));
  }

  async join(ws, s, data) {
    const name = String(data.username);
    const say = (message) => reply(ws, { type: "system", message });
    if (!NAME_RULE.test(name)) return;
    const lower = name.toLowerCase();
    if (this.isOwnerToken(data.token)) s.isOwner = true;
    if (this.isOwnerName(lower) && !s.isOwner) return say("اسم المالك محجوز. اختر اسمًا آخر.");

    if (s.isOwner && this.ranks[lower]) {
      delete this.ranks[lower];
      await this.saveKey("ranks", this.ranks);
    }

    const admin = this.ranks[lower];
    if (admin && !s.isOwner) {
      const given = typeof data.adminToken === "string" ? data.adminToken.trim() : "";
      if (!given || (await sha256(adminTransform(given, admin.rank))) !== admin.hash) {
        return say("هذا الاسم لأدمن ولا يمكن الدخول به بدون ملف الأدمن الصحيح.");
      }
      s.rank = admin.rank;
    }

    if (this.bannedUsers.has(lower) && !s.isOwner) {
      s.dead = true;
      this.sessions.delete(ws);
      setTimeout(() => {
        reply(ws, { error: "banned" });
        shut(ws);
      }, BAN_DELAY_MS);
      return;
    }

    const keyHash = data.key ? await sha256(String(data.key)) : "";
    const room = data.room ? await sha256(String(data.room)) : "";
    const profile = (await this.ctx.storage.get("p:" + lower)) || {};
    if (!this.sessions.has(ws)) return;

    Object.assign(s, {
      username: name,
      displayName: String(data.displayName || "").slice(0, MAX_NAME_LEN),
      userId: String(data.userId || "").slice(0, MAX_NAME_LEN),
      scope: data.scope === "server" ? "server" : "global",
      room,
      keyHash,
      avatar: profile.avatar || "",
    });

    const users = [];
    const roles = {};
    const ranks = {};
    const avatars = {};
    const vips = {};
    const frames = {};
    for (const owner of this.ownerName().split(",")) {
      const key = owner.trim().toLowerCase();
      roles[key] = "owner";
      ranks[key] = 4;
    }
    for (const [key, entry] of Object.entries(this.ranks)) {
      if (roles[key]) continue;
      roles[key] = "admin";
      ranks[key] = entry.rank;
    }
    const known = new Set([...Object.keys(roles), ...this.vips]);
    for (const [, x] of this.joined()) {
      if (!this.reach(s, x)) continue;
      const key = x.username.toLowerCase();
      users.push(x.username);
      known.add(key);
      if (this.rankOf(x) > 0) {
        roles[key] = this.roleOf(x);
        ranks[key] = this.rankOf(x);
      }
      if (x.avatar) avatars[key] = x.avatar;
    }
    for (const key of known) {
      const look = this.cosmetics(key);
      if (look.vip) vips[key] = true;
      if (look.frame) frames[key] = look.frame;
    }

    const history = this.messages
      .filter((m) => this.reach(m, s))
      .map(({ scope, room, ...m }) => ({ ...m, ...this.cosmetics(m.username) }));
    reply(ws, { type: "history", messages: history });
    const statuses = {};
    for (const [, x] of this.joined()) {
      if (x.status && this.reach(s, x)) statuses[x.username.toLowerCase()] = x.status;
    }
    reply(ws, { type: "presence", users, roles, ranks, avatars, vips, frames, statuses });
    reply(ws, { type: "role", role: this.roleOf(s), rank: this.rankOf(s) });
    if (this.pinned.length) reply(ws, { type: "pinned_update", pinned: this.pinned });
    this.broadcast(
      { type: "join", username: name, role: this.roleOf(s), rank: this.rankOf(s), avatar: s.avatar, ...this.cosmetics(name) },
      s,
      ws
    );
  }

  async handle(ws, s, data) {
    const say = (message) => reply(ws, { type: "system", message });

    if (data.type === "auth") {
      s.isOwner = this.isOwnerToken(data.token);
      reply(ws, { type: s.isOwner ? "auth_ok" : "auth_fail" });
      if (s.isOwner) reply(ws, { type: "role", role: "owner", rank: 4 });
      return;
    }

    if (!s.username) {
      if (typeof data.username === "string" && data.username) await this.join(ws, s, data);
      else if (data.message) reply(ws, { error: "no_username" });
      if (!s.username) return;
    }

    if (!s.isOwner && this.bannedUsers.has(s.username.toLowerCase())) {
      s.dead = true;
      this.removeSession(ws);
      setTimeout(() => {
        reply(ws, { error: "banned" });
        shut(ws);
      }, BAN_DELAY_MS);
      return;
    }

    if (data.type === "hello" || data.type === "pong") return;

    if (data.type === "announcement") {
      if (!s.isOwner) return reply(ws, { error: "not_allowed" });
      const message = String(data.message || "").slice(0, 180);
      if (!message) return;
      this.broadcast({ type: "announcement", message });
      await this.record({ action: "إعلان", target: "الجميع", by: s.username, source: "السكربت", message });
      return;
    }

    if (data.type === "pin_message") {
      if (!s.isOwner) return reply(ws, { error: "not_allowed" });
      const found = this.messages.find((m) => m.id === data.messageId);
      if (!found) return say("الرسالة لم تعد متوفرة.");
      this.pinned = this.pinned.filter((p) => p.id !== found.id);
      this.pinned.push({ id: found.id, username: found.username, message: found.message });
      if (this.pinned.length > MAX_PINNED) this.pinned.shift();
      await this.saveKey("pinned", this.pinned);
      this.broadcast({ type: "pinned_update", pinned: this.pinned });
      await this.record({ action: "تثبيت رسالة", target: found.username, by: s.username, source: "السكربت", message: found.message });
      return;
    }

    const muted = !s.isOwner && this.gmuted.has(s.username.toLowerCase());

    if (data.type === "typing") {
      if (!muted) this.broadcast({ type: "typing", username: s.username, typing: !!data.typing }, s, ws);
      return;
    }
    if (data.type === "seen") {
      this.broadcast({ type: "seen", messageId: String(data.messageId || "").slice(0, 40), username: s.username }, s, ws);
      return;
    }
    if (data.type === "status") {
      if (!STATUSES.includes(data.status) || !this.checkRateLimit(s)) return;
      s.status = data.status;
      this.broadcast({ type: "status", username: s.username, status: s.status }, s);
      return;
    }
    if (data.type === "whisper") return this.whisper(ws, s, data, muted);
    if (data.type === "report") return this.report(ws, s, data);
    if (data.type === "profile_get") return this.sendProfile(ws, data.target);
    if (data.type === "profile_set") return this.setProfile(ws, s, data, muted);
    if (data.type === "frame_set") return this.setFrame(ws, s, data);
    if (typeof data.type === "string" && data.type.startsWith("song_")) return this.handleSong(ws, s, data, muted);

    if (data.type === "delete" || data.type === "ban" || data.type === "unban") {
      if (!s.isOwner) return reply(ws, { error: "not_allowed" });
      if (data.type === "delete") {
        this.removeMessage(String(data.messageId || ""));
        await this.record({ action: "حذف رسالة", target: String(data.target || ""), by: s.username, source: "السكربت" });
        return;
      }
      const target = String(data.target || "").toLowerCase().trim();
      if (!target || this.isOwnerName(target)) return;
      const banning = data.type === "ban";
      if (banning) this.bannedUsers.add(target);
      else this.bannedUsers.delete(target);
      delete this.until[target];
      await this.saveBanned();
      if (banning) this.kickList(this.online(target), String(data.reason || "").slice(0, 200) || KICK_MESSAGE, "ban");
      await this.record({ action: banning ? "حظر دائم" : "فك الحظر", target, by: s.username, source: "السكربت", message: this.lastMessage(target) });
      return say((banning ? "تم حظر " : "تم فك الحظر عن ") + target);
    }

    const text = String(data.message || "").slice(0, MAX_MESSAGE_LEN);
    if (text.startsWith("/") && COMMANDS.includes(text.trim().split(/\s+/)[0].slice(1).toLowerCase())) {
      return this.command(ws, s, text);
    }
    return this.chat(ws, s, text, data.media, muted);
  }

  async chat(ws, s, text, rawMedia, muted) {
    const media = this.cleanMedia(rawMedia);
    if (rawMedia && !media) {
      return reply(ws, { type: "system", message: "الملف غير مقبول: صورة png/jpg أو صوت mp3/ogg/wav من catbox.moe أو Discord أو رقم من روبلوكس." });
    }
    if ((!text && !media) || !this.allowed(ws, s, text)) return;
    const msg = {
      id: newId(),
      username: s.username,
      message: text,
      role: this.roleOf(s),
      rank: this.rankOf(s),
      avatar: s.avatar,
      ...this.cosmetics(s.username),
      media,
      created_at: Date.now(),
    };
    const out = { type: "message", ...msg };
    if (muted) return reply(ws, out);
    this.messages.push({ ...msg, scope: s.scope, room: s.room });
    if (this.messages.length > HISTORY_LIMIT) this.messages.shift();
    this.broadcast(out, s);
    await this.persist(msg);
  }

  async whisper(ws, s, data, muted) {
    const body = String(data.message || "").slice(0, MAX_MESSAGE_LEN);
    const target = String(data.target || "").toLowerCase().trim();
    const media = this.cleanMedia(data.media);
    if ((!body && !media) || !target) return;
    if (target === s.username.toLowerCase() && !s.isOwner) return;
    if (!this.allowed(ws, s, body)) return;
    const targets = this.online(target).filter(([, x]) => this.reach(s, x));
    if (!targets.length) return reply(ws, { type: "system", message: "اللاعب غير متصل حاليًا." });
    const payload = {
      type: "whisper",
      id: newId(),
      from: s.username,
      to: targets[0][1].username,
      message: body,
      media,
      created_at: Date.now(),
    };
    if (!muted) for (const [t] of targets) if (t !== ws) reply(t, payload);
    reply(ws, payload);
  }

  async report(ws, s, data) {
    const say = (message) => reply(ws, { type: "system", message });
    if (!this.checkRateLimit(s)) return reply(ws, { error: "rate_limited" });
    const kind = REPORT_KINDS.includes(data.kind) ? data.kind : "text";
    const reason = String(data.reason || "").trim().slice(0, 200);
    if ((kind === "song" || data.reason !== undefined) && reason.length < 3) return say("اكتب سبب البلاغ أولاً.");
    const messageId = String(data.messageId || "").slice(0, 40);
    const found = messageId ? this.messages.find((m) => m.id === messageId) : null;
    const song = kind === "song" ? this.songs.get(Number(data.songId)) : null;
    if (kind === "song" && !song) return say("الأغنية لم تعد متوفرة.");
    const target = String(song?.maker || found?.username || data.target || "").slice(0, MAX_NAME_LEN);
    const lower = target.toLowerCase();
    let text = String(found?.message || data.text || "").slice(0, MAX_MESSAGE_LEN);
    let link = found?.media?.src || this.cleanSrc(data.link, kind === "audio" ? "audio" : "image");
    if (kind === "avatar" || kind === "bio") {
      const profile = (await this.ctx.storage.get("p:" + lower)) || {};
      text = profile.bio || "";
      link = profile.avatar || "";
    }
    if (song) {
      text = song.title;
      link = song.src;
    }
    if (!target || (!text && !link)) return;
    if (this.isOwnerName(lower)) return say("لا يمكن الإبلاغ عن هذا المستخدم.");
    if (messageId && this.reports.some((r) => r.messageId === messageId && r.reporter === s.username)) {
      return say("سبق أن أبلغت عن هذه الرسالة.");
    }
    if (song && this.reports.some((r) => r.songId === song.id && r.reporter === s.username)) {
      return say("سبق أن أبلغت عن هذه الأغنية.");
    }
    this.reports.push({ id: crypto.randomUUID(), at: Date.now(), reporter: s.username, target, kind, text, link, messageId, reason, songId: song ? song.id : 0 });
    if (this.reports.length > MAX_REPORTS) this.reports.shift();
    await this.saveReports();
    await this.record({ action: "بلاغ", target, by: s.username, source: "السكربت", reason, message: text, link });
    say("تم إرسال البلاغ.");
    if (found?.media) {
      const reporters = new Set(this.reports.filter((r) => r.messageId === messageId).map((r) => r.reporter));
      if (reporters.size >= HIDE_AFTER_REPORTS) {
        this.removeMessage(messageId);
        await this.record({ action: "إخفاء تلقائي", target, by: "النظام", source: "السكربت", link });
      }
    }
  }

  async sendProfile(ws, name) {
    const who = String(name || "");
    if (!NAME_RULE.test(who)) return;
    const lower = who.toLowerCase();
    const profile = (await this.ctx.storage.get("p:" + lower)) || {};
    const found = this.online(who)[0];
    const rank = this.isOwnerName(lower) ? 4 : found ? this.rankOf(found[1]) : this.ranks[lower]?.rank || 0;
    reply(ws, { type: "profile", username: who, avatar: profile.avatar || "", bio: profile.bio || "", rank, ...this.cosmetics(who), open: true });
  }

  async setProfile(ws, s, data, muted) {
    const say = (message) => reply(ws, { type: "system", message });
    if (muted) return say("أنت مكتوم ولا يمكنك تعديل ملفك.");
    if (!this.checkRateLimit(s)) return reply(ws, { error: "rate_limited" });
    const lower = s.username.toLowerCase();
    const old = (await this.ctx.storage.get("p:" + lower)) || {};
    if (old.owner && old.owner !== s.keyHash && !s.isOwner) return say("هذا الملف الشخصي مربوط بجهاز آخر.");
    const avatar = data.avatar ? this.cleanSrc(data.avatar, "image") : "";
    if (data.avatar && !avatar) return say("رابط الصورة غير مقبول.");
    const bio = String(data.bio || "").slice(0, MAX_BIO_LEN);
    if (this.containsLink(bio)) return reply(ws, { error: "links_not_allowed" });
    await this.saveKey("p:" + lower, { avatar, bio, owner: s.keyHash });
    s.avatar = avatar;
    this.broadcast({ type: "profile", username: s.username, avatar, bio }, s);
    say("تم حفظ ملفك.");
  }

  async clearProfile(name) {
    await this.ctx.storage.delete("p:" + name.toLowerCase());
    for (const [, s] of this.online(name)) s.avatar = "";
    this.broadcast({ type: "profile", username: name, avatar: "", bio: "" });
  }

  async setFrame(ws, s, data) {
    const say = (message) => reply(ws, { type: "system", message });
    if (!this.checkRateLimit(s)) return reply(ws, { error: "rate_limited" });
    const lower = s.username.toLowerCase();
    const frame = String(data.frame || "");
    if (!this.isVip(lower)) return say("الإطارات لأعضاء VIP فقط.");
    if (this.frameBlocked(lower)) return say("أنت ممنوع من استخدام الإطارات حاليًا.");
    if (frame && !FRAMES.includes(frame)) return;
    if (frame) this.frames[lower] = frame;
    else delete this.frames[lower];
    await this.saveKey("frames", this.frames);
    this.pushCosmetics(s.username);
    say(frame ? "تم تركيب الإطار." : "تمت إزالة الإطار.");
  }

  manages(s, song) {
    if (s.isOwner) return true;
    if (song.key) return song.key === s.keyHash;
    return song.maker.toLowerCase() === s.username.toLowerCase();
  }

  publicSong(song, s) {
    const { key, ...info } = song;
    return { ...info, maker: this.shownName(song.maker), vip: this.isVip(song.maker), mine: this.manages(s, song) };
  }

  quotaKey(s) {
    return "q:" + (s.keyHash || s.username.toLowerCase());
  }

  async songsLeft(s) {
    if (this.rankOf(s) > 0) return -1;
    const quota = await this.ctx.storage.get(this.quotaKey(s));
    return Math.max(0, SONG_DAILY_LIMIT - (quota?.day === today() ? quota.count : 0));
  }

  cleanSong(data) {
    const title = String(data.title || "").trim().slice(0, MAX_TITLE_LEN);
    const desc = String(data.desc || "").trim().slice(0, MAX_DESC_LEN);
    const src = this.cleanSrc(data.src, "audio");
    const image = data.image ? this.cleanSrc(data.image, "image") : "";
    if (!title) return { error: "اكتب اسم الأغنية." };
    if (!src) return { error: "رابط الصوت غير مقبول: رقم من روبلوكس أو رابط مباشر mp3/ogg/wav من catbox.moe أو Discord." };
    if (data.image && !image) return { error: "رابط الصورة المصغرة غير مقبول." };
    if (this.containsLink(title) || this.containsLink(desc)) return { error: "الروابط غير مسموحة في الاسم أو الوصف." };
    return { title, desc, src, image };
  }

  pushSong(song) {
    for (const [ws, s] of this.joined()) reply(ws, { type: "song_saved", song: this.publicSong(song, s) });
  }

  async removeSong(id) {
    this.songs.delete(id);
    await this.ctx.storage.delete("song:" + id);
    this.broadcast({ type: "song_removed", id });
    this.changed();
  }

  async handleSong(ws, s, data, muted) {
    const say = (message) => reply(ws, { type: "system", message });
    if (!this.checkRateLimit(s)) return reply(ws, { error: "rate_limited" });

    if (data.type === "song_list") {
      const songs = [...this.songs.values()].sort((a, b) => b.id - a.id).map((song) => this.publicSong(song, s));
      return reply(ws, { type: "song_list", songs, left: await this.songsLeft(s) });
    }

    const id = Number(data.id);
    const old = this.songs.get(id);

    if (data.type === "song_delete") {
      if (!old) return say("الأغنية لم تعد متوفرة.");
      if (!this.manages(s, old)) return reply(ws, { error: "not_allowed" });
      await this.removeSong(id);
      await this.record({ action: "حذف أغنية", target: old.maker, by: s.username, source: "السكربت", message: old.title, link: old.src });
      return say("تم حذف الأغنية.");
    }

    if (data.type !== "song_add" && data.type !== "song_edit") return;
    if (muted) return say("أنت مكتوم ولا يمكنك نشر أو تعديل الأغاني.");
    const clean = this.cleanSong(data);
    if (clean.error) return say(clean.error);

    if (data.type === "song_edit") {
      if (!old) return say("الأغنية لم تعد متوفرة.");
      if (!this.manages(s, old)) return reply(ws, { error: "not_allowed" });
      const song = { ...old, ...clean, edited: Date.now() };
      this.songs.set(id, song);
      await this.saveKey("song:" + id, song);
      this.pushSong(song);
      return say("تم حفظ تعديل الأغنية.");
    }

    const left = await this.songsLeft(s);
    if (left === 0) return say("وصلت إلى الحد اليومي: " + SONG_DAILY_LIMIT + " أغانٍ.");
    if (this.songs.size >= MAX_SONGS) return say("قائمة الأغاني ممتلئة حاليًا.");
    this.songSeq += 1;
    const song = { id: this.songSeq, ...clean, maker: s.username, key: s.keyHash, at: Date.now(), edited: 0 };
    this.songs.set(song.id, song);
    await this.ctx.storage.put({ ["song:" + song.id]: song, songSeq: this.songSeq });
    if (left > 0) await this.saveKey(this.quotaKey(s), { day: today(), count: SONG_DAILY_LIMIT - left + 1 });
    this.pushSong(song);
    reply(ws, { type: "song_quota", left: await this.songsLeft(s) });
    this.changed();
    say("تم نشر الأغنية.");
  }

  async command(ws, s, text) {
    const [head, name = "", ...rest] = text.trim().split(/\s+/);
    const cmd = head.slice(1).toLowerCase();
    const say = (message) => reply(ws, { type: "system", message });
    const rank = this.rankOf(s);

    if (cmd === "help") {
      return say(
        rank === 4
          ? "الأوامر: /kick /ban /unban /kickall /list /makeadmin الاسم 1-3 /demote /gmute /gunmute /vip /unvip"
          : rank > 0
          ? "الأمر المتاح: /kick"
          : "ليست لديك صلاحيات إدارية."
      );
    }
    if (rank < 4 && !(rank > 0 && cmd === "kick")) return reply(ws, { error: "not_allowed" });

    const log = (action, target, reason = "") =>
      this.record({ action, target, by: s.username, source: "السكربت", reason, message: this.lastMessage(target) });

    if (cmd === "list" || cmd === "users") {
      const list = this.joined().map(([, x]) => {
        let entry = this.shownName(x.username);
        if (!x.isOwner && x.displayName && x.displayName !== x.username) entry += " [" + x.displayName + "]";
        if (!x.isOwner && x.userId) entry += " #" + x.userId;
        if (this.roleOf(x) === "admin") entry += " (ادمن رتبة " + x.rank + ")";
        return entry;
      });
      return say(list.length ? "المتصلون (" + list.length + "): " + list.join(" | ") : "لا يوجد أحد متصل حالياً.");
    }

    if (cmd === "kickall") {
      const reason = [name, ...rest].join(" ").trim() || KICK_MESSAGE;
      const others = this.joined().filter(([t, x]) => t !== ws && !x.isOwner);
      this.kickList(others, reason, "kick");
      await log("طرد الجميع", "الجميع", reason);
      return say("تم إرسال أمر الطرد لـ " + others.length + " لاعب.");
    }

    if (!name) {
      return say("الصيغة: /kick أو /ban أو /unban أو /gmute أو /gunmute أو /demote أو /vip أو /unvip ثم الاسم ، /makeadmin الاسم 1-3");
    }

    const lower = name.toLowerCase();
    const reason = rest.join(" ");

    if (cmd === "unban") {
      this.bannedUsers.delete(lower);
      delete this.until[lower];
      await this.saveBanned();
      await log("فك الحظر", name);
      return say("تم فك الحظر عن " + name);
    }

    if (cmd === "kick" || cmd === "ban") {
      const isBan = cmd === "ban";
      const finalReason = reason || KICK_MESSAGE;
      const found = this.findSessionsByTarget(name).filter((m) => m.session !== s);
      if (new Set(found.map((m) => m.session.username.toLowerCase())).size > 1) {
        return say("أكثر من لاعب يبدأ بهذا الاسم، اكتب الاسم كاملًا.");
      }
      const matches = found.filter((m) => this.canAct(s, m.session) && !m.session.isOwner);
      if (found.length > 0 && matches.length === 0) return reply(ws, { error: "not_allowed" });

      if (isBan) {
        const names = matches.length
          ? matches.map((m) => m.session.username.toLowerCase())
          : !this.isOwnerName(lower) ? [lower] : [];
        if (!names.length) return say("لا يمكن تطبيق هذا الأمر على المالك.");
        for (const n of names) {
          this.bannedUsers.add(n);
          delete this.until[n];
        }
        await this.saveBanned();
      }

      if (matches.length === 0) {
        if (isBan) await log("حظر دائم", name, finalReason);
        return say(
          isBan
            ? "تم حظر " + name + " (غير متصل حاليًا)."
            : "اللاعب " + name + " غير متصل حاليًا. استخدم /list لعرض المتصلين."
        );
      }

      const style = rank === 4 ? (isBan ? "ban" : "kick") : "plain";
      for (const m of matches) {
        await log(isBan ? "حظر دائم" : "طرد", m.session.username, finalReason);
        this.kickList([[m.ws, m.session]], finalReason, style);
        if (isBan) shut(m.ws);
      }
      const names = matches.map((m) => m.session.username).join(", ");
      return say((isBan ? "تم حظر: " : "تم طرد: ") + names + (reason ? " — السبب: " + reason : ""));
    }

    if (this.isOwnerName(lower)) return say("لا يمكن تطبيق هذا الأمر على المالك.");

    if (cmd === "vip" || cmd === "unvip") {
      const real = this.online(name)[0]?.[1].username || name;
      if (!(await this.setVip(real, cmd === "vip"))) return say(name + " ليس VIP.");
      await log(cmd === "vip" ? "منح VIP" : "إزالة VIP", real);
      return say(cmd === "vip" ? "أصبح " + real + " عضو VIP." : "تمت إزالة VIP من " + real + ".");
    }

    if (cmd === "gmute") {
      this.gmuted.add(lower);
      delete this.muteUntil[lower];
      await this.saveMuted();
      await log("كتم دائم", name, reason);
      return say("تم كتم " + name + " للجميع.");
    }

    if (cmd === "gunmute") {
      this.gmuted.delete(lower);
      delete this.muteUntil[lower];
      await this.saveMuted();
      await log("فك الكتم", name);
      return say("تم إلغاء الكتم العام عن " + name + ".");
    }

    if (cmd === "demote") {
      await this.demote(name);
      await log("إزالة أدمن", name);
      return say("تمت إزالة " + name + " من الأدمنية.");
    }

    const level = Number(cmd.slice("makeadmin".length) || rest[0] || 1);
    if (![1, 2, 3].includes(level)) return say("يجب أن تكون الرتبة 1 أو 2 أو 3.");
    const found = this.online(name);
    if (found.length !== 1) {
      return say(found.length ? "أكثر من شخص متصل بالاسم نفسه، لم يتم التعيين." : "يجب أن يكون الشخص متصلاً ليستلم ملف الأدمن.");
    }
    const [target, ts] = found[0];
    if (ts.isOwner) return say("المالك لا يمكنه تعيين نفسه أدمن.");
    await this.promote(target, ts, level);
    await log("تعيين أدمن رتبة " + level, ts.username);
    return say("تم تعيين " + ts.username + " أدمن رتبة " + level + ".");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/script" || url.pathname === "/chat.lua") return serveScript();
    const id = env.CHAT_ROOM.idFromName("global-room");
    return env.CHAT_ROOM.get(id).fetch(request);
  },
};
