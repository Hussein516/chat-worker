import base, { ChatRoom as BaseRoom } from "./index.js";

// يوزر وكلمة سر لكل أدمن في الموقع + رتبة (1-3)
const USERS = {
  Joy: { key: "ReplicatedStorage.RE127504827820", rank: 3 },
  H: { key: "111988512514109762737899JXWFKeBC", rank: 2 },
  General: { key: "PY-ATZK-PCKZ-IQY8-46JJASRT", rank: 1 },
};
const PAGE = 20;
const UNITS = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 };
const pad = (prefix, n) => prefix + String(n).padStart(10, "0");

function toMs(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "inf") return 0;
  const m = v.match(/^(\d+)\s*([smhdw])$/);
  return m && Number(m[1]) > 0 ? Number(m[1]) * UNITS[m[2]] : null;
}

export class ChatRoom extends BaseRoom {
  loadLog() {
    this.logReady ||= (async () => {
      await this.ready;
      this.lseq = (await this.ctx.storage.get("lseq")) || 0;
      this.muteUntil = (await this.ctx.storage.get("muteUntil")) || {};
      this.panelLogins = new Set();
    })();
    return this.logReady;
  }

  async fetch(request) {
    await this.loadLog();
    return super.fetch(request);
  }

  prune() {
    super.prune();
    for (const [name, end] of Object.entries(this.muteUntil || {})) {
      if (this.gmuted.has(name) && Date.now() < end) continue;
      if (this.gmuted.delete(name)) this.saveGmuted();
      delete this.muteUntil[name];
      this.saveKey("muteUntil", this.muteUntil);
    }
  }

  lastMessage(name) {
    const lower = String(name).toLowerCase();
    const found = [...this.messages].reverse().find((m) => m.username.toLowerCase() === lower);
    return found ? (found.message || (found.kind === "image" ? "[صورة] " + (found.url || found.assetId) : found.kind === "voice" ? "[صوتية] " + (found.url || found.assetId) : "")) : "";
  }

  async record(entry) {
    this.lseq += 1;
    await this.ctx.storage.put({ [pad("l:", this.lseq)]: { at: Date.now(), ...entry }, lseq: this.lseq });
    this.changed();
  }

  async saveReports() {
    const fresh = this.reports.filter((r) => !r.logged);
    for (const r of fresh) r.logged = true;
    await super.saveReports();
    const kindLabel = { chat: "بلاغ", profile: "بلاغ نبذة/بروفايل", image: "بلاغ صورة", voice: "بلاغ صوتية" };
    for (const r of fresh) {
      await this.record({ action: kindLabel[r.kind] || "بلاغ", target: r.target, by: r.reporter, source: "السكربت", message: r.text, kind: r.kind });
    }
  }

  handleSession(socket, ip) {
    let replies = [];
    const ws = {
      accept: () => socket.accept(),
      close: () => socket.close(),
      send: (payload) => {
        replies.push(payload);
        if (replies.length > 50) replies.shift();
        socket.send(payload);
      },
      addEventListener: (type, fn) => {
        if (type !== "message" || fn.constructor.name !== "AsyncFunction") return socket.addEventListener(type, fn);
        socket.addEventListener(type, async (event) => {
          replies = [];
          await fn(event);
          await this.logScript(event.data, replies);
        });
      },
    };
    super.handleSession(ws, ip);
  }

  async logScript(raw, replies) {
    let data;
    try { data = JSON.parse(raw); } catch (e) { return; }
    let cmd = data && data.type;
    let args = [data && data.target, data && data.reason];
    if (cmd === "message" && String(data.message || "").startsWith("/")) {
      const [head, ...rest] = data.message.trim().split(/\s+/);
      cmd = head.slice(1).toLowerCase();
      args = [rest[0], rest.slice(1).join(" ")];
    }
    const kinds = {
      kick: ["طرد", "تم طرد"],
      kickall: ["طرد الجميع", "تم إرسال أمر الطرد"],
      ban: ["حظر دائم", "تم حظر"],
      unban: ["فك الحظر", "تم فك الحظر"],
      gmute: ["كتم دائم", "تم كتم"],
      gunmute: ["فك الكتم", "تم إلغاء الكتم"],
      makeadmin: ["تعيين أدمن", "تم تعيين"],
      demote: ["إزالة أدمن", "تمت إزالة"],
    };
    if (!Object.hasOwn(kinds, cmd)) return;
    const [action, success] = kinds[cmd];
    const done = replies.some((p) => {
      try {
        const r = JSON.parse(p);
        return r.type === "system" && r.message.startsWith(success);
      } catch (e) { return false; }
    });
    if (!done) return;
    const all = cmd === "kickall";
    const target = all ? "الجميع" : String(args[0] || "");
    const reason = all ? data.message.slice(8).trim() : String(args[1] || "");
    await this.record({
      action,
      target,
      by: (data.username || this.getOwnerUsername()),
      source: "السكربت",
      reason: cmd === "makeadmin" ? "رتبة " + String(data.rank || (args[1] || "")) : reason,
      message: all ? "" : this.lastMessage(target),
    });
  }

  panelSession(ws) {
    const gone = () => this.panels.delete(ws);
    ws.addEventListener("close", gone);
    ws.addEventListener("error", gone);
    const out = (data) => { try { ws.send(JSON.stringify(data)); } catch (e) {} };
    ws.addEventListener("message", async (event) => {
      let d;
      try { d = JSON.parse(event.data); } catch (e) { return; }
      const me = Object.hasOwn(USERS, d.user) ? USERS[d.user] : null;
      if (!me || me.key !== d.key) return out({ type: "denied" });
      this.panels.add(ws);
      this.prune();
      for (const r of this.reports) r.id ||= crypto.randomUUID();
      if (d.action === "punish") {
        const timed = d.kind === "ban" || d.kind === "mute";
        const ms = timed ? toMs(d.duration) : 0;
        if (ms === null) return out({ type: "result", ok: false, msg: "مدة غير صحيحة، استخدم 1m أو 1h أو 1d أو 1w أو inf" });
        const name = String(d.target || "").trim();
        const lower = name.toLowerCase();
        const targetRank = lower === this.ownerLower() ? 99 : this.admins.get(lower) || 0;
        // صلاحيات الرتب: الطرد لمن هو أقل رتبة، الحظر/الكتم رتبة 2+، الفك رتبة 3
        if (d.kind === "kick" && (me.rank < 1 || me.rank <= targetRank)) return out({ type: "result", ok: false, msg: "صلاحية غير كافية (تحتاج رتبة أعلى من الهدف)" });
        if ((d.kind === "ban" || d.kind === "mute") && me.rank < 2) return out({ type: "result", ok: false, msg: "الحظر/الكتم من الموقع يتطلب رتبة 2 أو 3" });
        if ((d.kind === "unban" || d.kind === "unmute") && me.rank < 3) return out({ type: "result", ok: false, msg: "فك العقوبات يتطلب رتبة 3" });
        if (lower === this.ownerLower() && ["kick", "ban", "mute"].includes(d.kind)) return out({ type: "result", ok: false, msg: "لا يمكن معاقبة المالك" });
        const message = d.message || this.lastMessage(d.target);
        const result = await this.panelPunish(d);
        if (result.ok) {
          if (d.kind === "mute" || d.kind === "unmute") {
            if (d.kind === "mute" && ms) this.muteUntil[lower] = Date.now() + ms;
            else delete this.muteUntil[lower];
            await this.saveKey("muteUntil", this.muteUntil);
          }
          const actions = { kick: "طرد", ban: "حظر", unban: "فك الحظر", mute: "كتم", unmute: "فك الكتم" };
          await this.record({
            action: actions[d.kind], target: name, by: d.user + " (رتبة " + me.rank + ")",
            source: "الموقع", reason: String(d.reason || "").slice(0, 200),
            duration: timed ? d.duration : "", message: String(message || "").slice(0, 300),
          });
        }
        out({ type: "result", ...result });
      } else if (d.action === "dismiss") {
        const report = this.reports.find((r) => r.id === d.reportId);
        this.reports = this.reports.filter((r) => r.id !== d.reportId);
        await this.saveReports();
        if (report) await this.record({ action: "تجاهل بلاغ", target: report.target, by: d.user, source: "الموقع", message: report.text });
        out({ type: "result", ok: true, msg: "تم إغلاق البلاغ" });
      } else if (d.action === "export") {
        const messages = await this.ctx.storage.list({ prefix: "m:" });
        const log = await this.ctx.storage.list({ prefix: "l:" });
        out({ type: "export", messages: [...messages.values()], log: [...log.values()] });
      } else {
        const pages = Math.max(1, Math.ceil(this.seq / PAGE));
        const page = Math.min(pages, Math.max(1, Math.floor(Number(d.page)) || pages));
        const messages = await this.ctx.storage.list({ start: pad("m:", (page - 1) * PAGE + 1), end: pad("m:", page * PAGE + 1) });
        const log = await this.ctx.storage.list({ prefix: "l:", reverse: true, limit: 200 });
        out({ type: "state", asked: d.page, page, pages, messages: [...messages.values()], reports: [...this.reports].reverse(), log: [...log.values()] });
      }
    });
  }
}

export default base;
